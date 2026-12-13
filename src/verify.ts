import { execa } from "execa";
import path from "node:path";
import { agentEnv } from "./shell.js";
import { runSandboxed, SANDBOX_PLAYWRIGHT_OUTPUT, type Sandbox } from "./sandbox.js";

/**
 * Harness-enforced trust gates. The agent's word is not evidence — these run
 * the produced tests and decide, mechanically, whether a test is trustworthy.
 *
 * Two gates:
 *  - Quarantine: run the test N times; it must pass every time (no flake).
 *  - Mutation polarity: a sibling `*.mutation.spec.ts` breaks the behavior via
 *    Playwright network interception (no app-source edit). The real test must
 *    PASS and the mutation test must FAIL. If the mutation still passes, the
 *    assertions don't verify real behavior → reject.
 */

export interface TestRunResult {
  passed: boolean;
  exitCode: number | null;
  passedCount: number;
  failedCount: number;
  output: string;
  /**
   * The test failure messages, ANSI-stripped, extracted from the structured JSON
   * report when available. Cleaner than scraping `output` — triage classifies on
   * this. Undefined when there was no JSON report (env failure / older path).
   */
  errorText?: string;
  /** True when the run couldn't execute (app/Playwright not runnable) — NOT a test failure. */
  inconclusive?: boolean;
  /** Runtime observations emitted by instrumented QA task specs. */
  evidence?: RuntimeEvidence;
}

export interface RuntimeEvidence {
  channels: Array<"ui" | "network" | "console" | "screenshot">;
  oracleReached: boolean;
  oracleStatus?: "not_reached" | "passed" | "failed" | "error";
  failedCheck?: string;
  lastAction?: string;
  networkBlocked?: boolean;
  finalUrl?: string;
  pageTitle?: string;
  responses: Array<{ method: string; url: string; status: number; actionId?: string }>;
  console: Array<{ type: string; text: string }>;
  pageErrors: string[];
  cleanupErrors?: string[];
  requestCount?: number;
}

const EVIDENCE_MARKER = "__QA_EVIDENCE__";

/** Read the last complete evidence marker from Playwright's stdout/JSON report. */
export function parseRuntimeEvidence(output: string): RuntimeEvidence | undefined {
  const fromText = (text: string): RuntimeEvidence | undefined => {
    const marker = text.indexOf(EVIDENCE_MARKER);
    if (marker === -1) return undefined;
    try {
      return JSON.parse(text.slice(marker + EVIDENCE_MARKER.length).trim()) as RuntimeEvidence;
    } catch {
      return undefined;
    }
  };
  const fromNode = (node: unknown): RuntimeEvidence | undefined => {
    if (typeof node === "string") return fromText(node);
    if (node === null || typeof node !== "object") return undefined;
    for (const value of Object.values(node as Record<string, unknown>)) {
      if (Array.isArray(value)) {
        for (const item of value) {
          const found = fromNode(item);
          if (found !== undefined) return found;
        }
      } else {
        const found = fromNode(value);
        if (found !== undefined) return found;
      }
    }
    return undefined;
  };

  const direct = fromText(output);
  if (direct !== undefined) return direct;

  // Playwright's JSON reporter stores stdout as escaped `text` fields. Parse
  // report-shaped objects and inspect their decoded string values.
  let objectStart = output.indexOf("{");
  while (objectStart !== -1) {
    const objectText = balancedObjectFrom(output, objectStart);
    if (objectText !== null) {
      try {
        const found = fromNode(JSON.parse(objectText));
        if (found !== undefined) return found;
      } catch {
        // Keep scanning noisy output for the next candidate object.
      }
    }
    objectStart = output.indexOf("{", objectStart + 1);
  }

  let searchFrom = 0;
  let latest: RuntimeEvidence | undefined;
  while (true) {
    const index = output.indexOf(EVIDENCE_MARKER, searchFrom);
    if (index === -1) break;
    const jsonStart = output.indexOf("{", index);
    if (jsonStart === -1) break;
    const candidate = balancedObjectFrom(output, jsonStart);
    if (candidate !== null) {
      try {
        latest = JSON.parse(candidate) as RuntimeEvidence;
      } catch {
        // JSON reporter may escape the marker payload. The plain marker emitted
        // by the test is normally also present; continue scanning.
      }
    }
    searchFrom = index + EVIDENCE_MARKER.length;
  }
  return latest;
}

const INCONCLUSIVE_SIGNALS: RegExp[] = [
  /no tests found/i,
  /Executable doesn't exist/i,
  /playwright install/i,
  /Timed out waiting \d+ms from config\.webServer/i,
  /web ?server.*exited early/i,
  /process from config\.webServer/i,
  /EADDRINUSE/i,
  /command not found/i, // POSIX shell: the runner binary is missing
  /is not recognized as an internal or external command/i, // Windows cmd: same
  /spawn \S+ ENOENT/i, // execa: the runner binary could not be spawned
  /Cannot find module/i,
];

/** Pure: does this output/exit look like an environment failure, not a test failure? */
export function looksInconclusive(output: string, exitCode: number | null): boolean {
  if (exitCode === 127) return true;
  return INCONCLUSIVE_SIGNALS.some((re) => re.test(output));
}

/** Signature so the runner can be faked in tests and swapped for CI. */
export type TestRunner = (specFile: string) => Promise<TestRunResult>;

// Match an ANSI SGR colour sequence: ESC (0x1b) built at runtime so no literal
// control char sits in the regex source (keeps eslint no-control-regex happy).
const ANSI_SGR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
const stripAnsi = (s: string): string => s.replace(ANSI_SGR, "");

/** The slice of Playwright's `--reporter=json` output the gates actually need. */
export interface PlaywrightReport {
  /** Passing tests (`stats.expected`). */
  expected: number;
  /** Failing tests (`stats.unexpected`). */
  unexpected: number;
  /** Tests that only passed on retry (`stats.flaky`). */
  flaky: number;
  /** Every failure message, ANSI-stripped. */
  errorMessages: string[];
}

/**
 * Extract the balanced JSON object that starts at `output[start]`, respecting
 * string literals, or null if it never closes. Kept small and dependency-free.
 */
function balancedObjectFrom(output: string, start: number): string | null {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < output.length; i++) {
    const ch = output[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return output.slice(start, i + 1);
    }
  }
  return null;
}

function collectErrorMessages(node: unknown, out: string[]): void {
  if (node === null || typeof node !== "object") return;
  const obj = node as Record<string, unknown>;
  const message = obj["message"];
  if (typeof message === "string" && message.length > 0) out.push(stripAnsi(message));
  for (const value of Object.values(obj)) {
    if (Array.isArray(value)) for (const item of value) collectErrorMessages(item, out);
    else if (value !== null && typeof value === "object") collectErrorMessages(value, out);
  }
}

/**
 * Pure: parse Playwright's `--reporter=json` output. The JSON is the primary,
 * stable signal — far less brittle than scraping "N passed" from human text,
 * which changes between Playwright versions. Tolerates leading noise (a web
 * server logging to stdout before the report) by scanning candidate objects
 * until one parses and carries `stats`. Returns null when no report is present
 * (a genuine environment failure), which routes callers to the text fallback.
 */
export function parsePlaywrightJson(output: string): PlaywrightReport | null {
  let from = output.indexOf("{");
  while (from !== -1) {
    const candidate = balancedObjectFrom(output, from);
    if (candidate) {
      try {
        const parsed: unknown = JSON.parse(candidate);
        if (parsed !== null && typeof parsed === "object" && "stats" in parsed) {
          const stats = (parsed as { stats: Record<string, unknown> }).stats;
          const num = (k: string): number => (typeof stats[k] === "number" ? (stats[k] as number) : 0);
          const errorMessages: string[] = [];
          collectErrorMessages(parsed, errorMessages);
          return {
            expected: num("expected"),
            unexpected: num("unexpected"),
            flaky: num("flaky"),
            errorMessages,
          };
        }
      } catch {
        /* not the report object — keep scanning */
      }
    }
    from = output.indexOf("{", from + 1);
  }
  return null;
}

/** Pure: fallback for when no JSON report exists — scrape the human line reporter. */
const COUNT_RE = (label: string) => new RegExp(`(\\d+)\\s+${label}`, "i");
function interpretLineOutput(exitCode: number | null, output: string): TestRunResult {
  const passedMatch = output.match(COUNT_RE("passed"));
  const failedMatch = output.match(COUNT_RE("failed"));
  const passedCount = passedMatch ? Number.parseInt(passedMatch[1] ?? "0", 10) : 0;
  const failedCount = failedMatch ? Number.parseInt(failedMatch[1] ?? "0", 10) : 0;
  const evidence = parseRuntimeEvidence(output);
  const inconclusive =
    exitCode === null ||
    looksInconclusive(output, exitCode) ||
    (passedCount === 0 && failedCount === 0) ||
    Number(COUNT_RE("flaky").exec(output)?.[1] ?? 0) > 0 ||
    evidence?.networkBlocked === true;
  return {
    passed: exitCode === 0 && failedCount === 0 && !inconclusive,
    exitCode,
    passedCount,
    failedCount,
    output,
    ...(inconclusive ? { inconclusive: true } : {}),
    ...(evidence === undefined ? {} : { evidence }),
  };
}

/**
 * Pure: turn a raw Playwright process result into a structured verdict. Prefers
 * the machine-readable JSON report; falls back to scraping the line reporter
 * when no JSON is present (e.g. Playwright crashed before producing a report).
 */
export function interpretRun(exitCode: number | null, output: string): TestRunResult {
  const report = parsePlaywrightJson(output);
  if (report === null) return interpretLineOutput(exitCode, output);

  // An env failure can still emit a (near-empty) report; the text signals on the
  // full output — which includes stderr like "Executable doesn't exist" — remain
  // the authority on "couldn't run", so we keep checking them alongside the JSON.
  const errorText = report.errorMessages.join("\n\n");
  const evidence = parseRuntimeEvidence(output);
  const inconclusive =
    exitCode === null ||
    looksInconclusive(output, exitCode) ||
    report.flaky > 0 ||
    report.expected + report.unexpected === 0 ||
    evidence?.networkBlocked === true;
  return {
    passed: exitCode === 0 && report.unexpected === 0 && !inconclusive,
    exitCode,
    passedCount: report.expected,
    failedCount: report.unexpected,
    output,
    ...(errorText ? { errorText } : {}),
    ...(inconclusive ? { inconclusive: true } : {}),
    ...(evidence === undefined ? {} : { evidence }),
  };
}

export type Stability =
  | { kind: "stable-pass" }
  | { kind: "failing" }
  | { kind: "flaky"; passes: number; runs: number }
  | { kind: "inconclusive" };

/** Pure: aggregate N quarantine runs into a stability verdict. */
export function aggregateStability(runs: TestRunResult[]): Stability {
  // An environment failure isn't a test failure — surface it distinctly so the
  // gate doesn't blame the test (and the user) for a broken setup.
  if (runs.some((r) => r.inconclusive === true)) return { kind: "inconclusive" };
  const passes = runs.filter((r) => r.passed).length;
  if (passes === runs.length) return { kind: "stable-pass" };
  if (passes === 0) return { kind: "failing" };
  return { kind: "flaky", passes, runs: runs.length };
}

export type MutationVerdict =
  | { kind: "meaningful" }
  | { kind: "baseline-broken" }
  | { kind: "not-meaningful" }
  | { kind: "unproven" }
  | { kind: "no-mutation-proof" };

/**
 * Pure: a mutation run's failure proves the oracle only when the run executed and,
 * for instrumented specs, reached the oracle. A mutation that breaks navigation
 * fails before any assertion runs and proves nothing about the assertion.
 */
export function mutationFailureProvesOracle(run: TestRunResult): boolean {
  const evidence = run.evidence;
  return (
    !run.passed &&
    run.inconclusive !== true &&
    evidence?.networkBlocked !== true &&
    !evidence?.cleanupErrors?.length &&
    (evidence?.oracleStatus === undefined
      ? evidence?.oracleReached !== false
      : evidence.oracleStatus === "failed" && evidence.failedCheck !== undefined)
  );
}

/** Pure: check real→pass / mutation→fail polarity. */
export function checkMutationPolarity(real: Stability, mutation: TestRunResult | null): MutationVerdict {
  if (real.kind !== "stable-pass") return { kind: "baseline-broken" };
  if (mutation === null) return { kind: "no-mutation-proof" };
  if (mutation.passed) return { kind: "not-meaningful" };
  return mutationFailureProvesOracle(mutation) ? { kind: "meaningful" } : { kind: "unproven" };
}

export interface TestVerdict {
  spec: string;
  stability: Stability;
  mutation: MutationVerdict;
  /** True only when the test is stable-pass AND its mutation proof goes red. */
  trusted: boolean;
  reasons: string[];
}

export function decideVerdict(spec: string, stability: Stability, mutation: MutationVerdict): TestVerdict {
  const reasons: string[] = [];
  if (stability.kind === "inconclusive")
    reasons.push(
      "Could not run — the app or Playwright is not runnable (an environment problem, NOT a test failure). Fix the setup, then re-verify.",
    );
  if (stability.kind === "failing") reasons.push("Test fails on a clean run.");
  if (stability.kind === "flaky") reasons.push(`Flaky: passed ${stability.passes}/${stability.runs} runs.`);
  if (mutation.kind === "not-meaningful")
    reasons.push("Mutation proof still passes — assertions don't verify real behavior.");
  if (mutation.kind === "unproven")
    reasons.push(
      "Mutation proof failed before reaching the oracle (or could not run) — make the mutation change what the assertion checks, not break navigation.",
    );
  if (mutation.kind === "no-mutation-proof")
    reasons.push("No *.mutation.spec.ts sibling — cannot prove the test catches a bug.");
  const trusted = stability.kind === "stable-pass" && mutation.kind === "meaningful";
  if (trusted) reasons.push("Stable pass and the mutation proof goes red — trustworthy.");
  return { spec, stability, mutation, trusted, reasons };
}

/**
 * Orchestrate the gates for one spec. `runner` is injected so this is testable
 * without a browser and swappable for a CI runner.
 */
export async function verifySpec(
  spec: string,
  mutationSpec: string | null,
  reruns: number,
  runner: TestRunner,
): Promise<TestVerdict> {
  const runs: TestRunResult[] = [];
  for (let i = 0; i < reruns; i++) {
    runs.push(await runner(spec));
  }
  const stability = aggregateStability(runs);

  let mutation: TestRunResult | null = null;
  // Only spend a mutation run if the baseline is solid.
  if (stability.kind === "stable-pass" && mutationSpec !== null) {
    mutation = await runner(mutationSpec);
  }
  const mutationVerdict = checkMutationPolarity(stability, mutationSpec === null ? null : mutation);
  return decideVerdict(spec, stability, mutationVerdict);
}

export interface VerdictJson {
  spec: string;
  trusted: boolean;
  stability: string;
  mutation: string;
  reasons: string[];
}

/** Pure: a machine-readable shape for CI to consume. */
export function verdictToJson(v: TestVerdict): VerdictJson {
  return {
    spec: v.spec,
    trusted: v.trusted,
    stability: v.stability.kind,
    mutation: v.mutation.kind,
    reasons: v.reasons,
  };
}

export interface SpecPair {
  spec: string;
  mutation: string | null;
}

const MUTATION_SUFFIX = ".mutation.spec.ts";
const SPEC_SUFFIX = ".spec.ts";

/** Pure: pair each real spec with its `*.mutation.spec.ts` sibling, if present. */
export function pairSpecs(paths: string[]): SpecPair[] {
  const set = new Set(paths.map((p) => p.split("\\").join("/")));
  const pairs: SpecPair[] = [];
  for (const p of set) {
    if (p.endsWith(MUTATION_SUFFIX)) continue;
    if (!p.endsWith(SPEC_SUFFIX)) continue;
    const sibling = p.slice(0, -SPEC_SUFFIX.length) + MUTATION_SUFFIX;
    pairs.push({ spec: p, mutation: set.has(sibling) ? sibling : null });
  }
  return pairs;
}

/** Verify every produced real spec, pairing each with its mutation proof. */
export async function verifyAll(
  specFiles: string[],
  reruns: number,
  runner: TestRunner,
): Promise<TestVerdict[]> {
  const pairs = pairSpecs(specFiles);
  const verdicts: TestVerdict[] = [];
  for (const pair of pairs) {
    verdicts.push(await verifySpec(pair.spec, pair.mutation, reruns, runner));
  }
  return verdicts;
}

/**
 * Default runner: run the repo's local Playwright CLI as `playwright test <spec>`.
 *
 * Uses `--reporter=json` for a stable, machine-readable result rather than
 * scraping human text (see interpretRun). The spec path is passed as a SEPARATE
 * ARGV, never interpolated into a shell string — a test filename with shell
 * metacharacters (from an untrusted repo) cannot inject commands. `preferLocal`
 * resolves the repo's own Playwright binary and handles Windows `.cmd`
 * resolution, so no shell is needed at all.
 */
export function playwrightRunner(
  repoPath: string,
  timeoutMs: number,
  project?: string,
  sandbox?: Sandbox,
): TestRunner {
  return async (specFile) => {
    const rel = path.relative(repoPath, specFile).split(path.sep).join("/") || specFile;
    const args = [
      "test",
      rel,
      "--reporter=json",
      "--retries=0",
      ...(project === undefined ? [] : ["--project", project]),
    ];
    const res =
      sandbox === undefined
        ? await execa("playwright", args, {
            cwd: repoPath,
            timeout: timeoutMs,
            reject: false,
            preferLocal: true,
            localDir: repoPath,
            // Specs are model-authored Node code; keep the user's secrets out of reach.
            env: agentEnv(),
            extendEnv: false,
            // Keep the JSON report on stdout even if it's large.
            maxBuffer: 64 * 1024 * 1024,
          })
        : await runSandboxed(
            sandbox,
            "playwright",
            [...args, "--output", SANDBOX_PLAYWRIGHT_OUTPUT],
            timeoutMs,
          );
    const output = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
    return interpretRun(typeof res.exitCode === "number" ? res.exitCode : null, output);
  };
}
