import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { RuntimeEvidence, TestRunner, TestRunResult } from "../verify.js";
import { resolveTaskSpec, type QATask } from "./schema.js";
import { classifyFinding, type FindingClassification } from "./finding.js";
import { findingEvidenceReference, renderTaskReport, type FindingEvidenceReference } from "./report.js";
import { runPreflight, type PreflightResult } from "./preflight.js";
import { isGitRepo, listChangedPaths } from "../workspace.js";

export type TaskStatus = "passed" | "failed" | "blocked" | "inconclusive";

export interface TaskAttempt {
  index: number;
  passed: boolean;
  inconclusive: boolean;
  exitCode: number | null;
  passedCount: number;
  failedCount: number;
  durationMs: number;
  outputFile: string;
  evidence?: RuntimeEvidence;
  revertedPaths: string[];
  unexpectedPaths?: string[];
}

export interface TaskRunResult {
  schemaVersion: 1;
  runId: string;
  taskId: string;
  goal: string;
  status: TaskStatus;
  classification: FindingClassification;
  reason: string;
  failureKey?: string;
  findingEvidence?: FindingEvidenceReference;
  startedAt: string;
  finishedAt: string;
  spec: string;
  executionProfile?: string;
  preflight?: PreflightResult;
  attempts: TaskAttempt[];
  mutation?: TaskMutationProof;
  artifactsDir: string;
  reportFile: string;
}

export interface TaskMutationProof {
  spec: string;
  attempts: TaskAttempt[];
  status: "meaningful" | "not_meaningful" | "inconclusive";
  reason: string;
}

export interface TaskClock {
  now(): Date;
}

const systemClock: TaskClock = { now: () => new Date() };

function safeStamp(date: Date): string {
  return date.toISOString().replace(/[:.]/g, "-");
}

/** Only a recorded assertion failure can establish the identity of a finding. */
export function oracleFailureKey(run: TestRunResult): string | undefined {
  const evidence = run.evidence;
  if (
    run.passed ||
    run.inconclusive ||
    evidence?.oracleStatus !== "failed" ||
    !evidence.failedCheck ||
    evidence.cleanupErrors?.length ||
    evidence.networkBlocked
  )
    return undefined;
  if (evidence.failedCheck !== "assertion") return evidence.failedCheck;
  const assertion = (run.errorText ?? run.output)
    .split(/\r?\n/)
    .filter((line) => !/^\s*at\s/.test(line))
    .join("\n")
    .replace(/\d+(?:\.\d+)?(?:ms|s)\b/g, "<time>")
    .trim()
    .slice(0, 1_000);
  return assertion ? "assertion:" + createHash("sha256").update(assertion).digest("hex") : undefined;
}

export function classifyTaskRuns(
  runs: TestRunResult[],
  requiredEvidence: Array<"ui" | "network" | "console" | "screenshot"> = [],
): Pick<TaskRunResult, "status" | "reason" | "failureKey"> {
  if (runs.some((run) => run.evidence?.networkBlocked === true)) {
    return { status: "inconclusive", reason: "The browser request policy blocked an attempt." };
  }
  if (runs.length === 0 || runs.some((run) => run.inconclusive === true)) {
    return { status: "inconclusive", reason: "At least one attempt could not execute reliably." };
  }
  if (runs.some((run) => run.evidence?.cleanupErrors?.length)) {
    return {
      status: "inconclusive",
      reason: "Test cleanup failed; attempts may not have started with clean test data.",
    };
  }
  if (
    runs.some(
      (run) =>
        run.passed && run.evidence?.oracleStatus !== undefined && run.evidence.oracleStatus !== "passed",
    )
  ) {
    return { status: "inconclusive", reason: "The test finished without a completed oracle." };
  }
  for (const channel of requiredEvidence) {
    const missing = runs.some(
      (run) =>
        run.evidence === undefined ||
        !run.evidence.channels.includes(channel) ||
        (channel === "ui" && !run.evidence.oracleReached),
    );
    if (missing) {
      return {
        status: "inconclusive",
        reason: `Required ${channel} evidence was not captured in every attempt.`,
      };
    }
  }
  const passes = runs.filter((run) => run.passed).length;
  if (passes === runs.length) {
    return { status: "passed", reason: `The task passed ${passes}/${runs.length} clean attempts.` };
  }
  if (passes === 0) {
    const failureKey = oracleFailureKey(runs[0]!);
    if (failureKey === undefined || runs.some((run) => oracleFailureKey(run) !== failureKey)) {
      return { status: "inconclusive", reason: "The same oracle assertion did not fail in every attempt." };
    }
    return {
      status: "failed",
      reason: "The same oracle assertion failed in every clean attempt.",
      failureKey,
    };
  }
  return {
    status: "inconclusive",
    reason: `The result was inconsistent (${passes}/${runs.length} attempts passed); treat it as flaky, not as a pass.`,
  };
}

export async function runTask(args: {
  repoPath: string;
  task: QATask;
  runner: TestRunner;
  clock?: TaskClock;
  allowedWriteDirs?: string[];
  executionProfile?: string;
  preflightSpec?: string;
}): Promise<TaskRunResult> {
  const { repoPath, task, runner, clock = systemClock } = args;
  const allowedWriteDirs = [...new Set([...(args.allowedWriteDirs ?? ["tests", "reports"]), ".qa-agent"])];
  const gitBacked = await isGitRepo(repoPath);
  const preexistingDirty: ReadonlySet<string> = gitBacked
    ? new Set(await listChangedPaths(repoPath))
    : new Set();
  const started = clock.now();
  const runId = `${safeStamp(started)}-${task.id}`;
  const artifactsDir = path.join(repoPath, ".qa-agent", "task-runs", runId);
  await mkdir(artifactsDir, { recursive: true });
  await writeFile(path.join(artifactsDir, "task.json"), JSON.stringify(task, null, 2) + "\n", "utf8");

  if (task.spec === undefined) {
    throw new Error(`Task ${task.id} has no spec. Use task explore to author one first.`);
  }
  const spec = resolveTaskSpec(repoPath, task.spec);
  const preflight =
    task.blockedReason === undefined && args.preflightSpec !== undefined
      ? await runPreflight(repoPath, args.preflightSpec, runner, artifactsDir)
      : undefined;
  const executeAttempts = async (file: string, prefix: string) => {
    const runs: TestRunResult[] = [];
    const attempts: TaskAttempt[] = [];
    for (let index = 1; index <= task.attempts; index++) {
      const attemptStarted = process.hrtime.bigint();
      let run: TestRunResult;
      try {
        run = await runner(file);
      } catch (error) {
        run = {
          passed: false,
          exitCode: null,
          passedCount: 0,
          failedCount: 0,
          output: error instanceof Error ? (error.stack ?? error.message) : String(error),
          inconclusive: true,
        };
      }
      const unexpectedPaths = gitBacked
        ? (await listChangedPaths(repoPath)).filter(
            (file) =>
              !preexistingDirty.has(file) &&
              !allowedWriteDirs.some((dir) => file === dir || file.startsWith(dir + "/")),
          )
        : [];
      if (unexpectedPaths.length > 0) {
        run = {
          ...run,
          passed: false,
          inconclusive: true,
          output: run.output + "\nUnexpected source changes: " + unexpectedPaths.join(", "),
        };
      }
      const durationMs = Number(process.hrtime.bigint() - attemptStarted) / 1e6;
      runs.push(run);
      const outputFile = prefix + index + ".log";
      await writeFile(path.join(artifactsDir, outputFile), run.output, "utf8");
      attempts.push({
        index,
        passed: run.passed,
        inconclusive: run.inconclusive === true,
        exitCode: run.exitCode,
        passedCount: run.passedCount,
        failedCount: run.failedCount,
        durationMs,
        outputFile,
        ...(run.evidence === undefined ? {} : { evidence: run.evidence }),
        revertedPaths: [],
        ...(unexpectedPaths.length === 0 ? {} : { unexpectedPaths }),
      });
    }
    return { runs, attempts };
  };
  const { runs, attempts } =
    task.blockedReason === undefined && preflight?.passed !== false
      ? await executeAttempts(spec, "attempt-")
      : { runs: [], attempts: [] };

  let verdict =
    task.blockedReason !== undefined
      ? { status: "blocked" as const, reason: task.blockedReason }
      : preflight?.passed === false
        ? { status: "inconclusive" as const, reason: "Project preflight failed. See preflight.log." }
        : classifyTaskRuns(runs, task.evidence?.required);
  let mutation: TaskMutationProof | undefined;
  if (verdict.status === "passed" && task.oracle === undefined) {
    verdict = {
      status: "inconclusive",
      reason: "No explicit oracle was supplied, so a passing run cannot be verified.",
    };
  } else if (verdict.status === "passed" && task.mutationSpec === undefined) {
    verdict = {
      status: "inconclusive",
      reason: "No mutationSpec was supplied, so the passing oracle has no behavior-change proof.",
    };
  }
  if (verdict.status === "passed" && task.mutationSpec !== undefined) {
    const mutationSpec = resolveTaskSpec(repoPath, task.mutationSpec);
    const { runs: mutationRuns, attempts: mutationAttempts } = await executeAttempts(
      mutationSpec,
      "mutation-attempt-",
    );
    const relativeSpec = path.relative(repoPath, mutationSpec).split(path.sep).join("/");
    const mutationFailures = new Set(mutationRuns.map(oracleFailureKey));
    if (mutationRuns.some((run) => run.inconclusive === true)) {
      mutation = {
        spec: relativeSpec,
        attempts: mutationAttempts,
        status: "inconclusive",
        reason: "The mutation proof could not execute reliably.",
      };
      verdict = { status: "inconclusive", reason: mutation.reason };
    } else if (mutationRuns.some((run) => run.passed)) {
      mutation = {
        spec: relativeSpec,
        attempts: mutationAttempts,
        status: "not_meaningful",
        reason: "The mutated behavior still passed the original oracle.",
      };
      verdict = { status: "inconclusive", reason: mutation.reason };
    } else if (mutationFailures.size !== 1 || mutationFailures.has(undefined)) {
      mutation = {
        spec: relativeSpec,
        attempts: mutationAttempts,
        status: "not_meaningful",
        reason: "The mutation spec did not fail the same oracle assertion in every attempt.",
      };
      verdict = { status: "inconclusive", reason: mutation.reason };
    } else {
      mutation = {
        spec: relativeSpec,
        attempts: mutationAttempts,
        status: "meaningful",
        reason: `The mutation spec failed ${mutationRuns.length}/${mutationRuns.length} clean attempts.`,
      };
    }
  }
  const reportFile = "report.md";
  const result: TaskRunResult = {
    schemaVersion: 1,
    runId,
    taskId: task.id,
    goal: task.goal,
    ...verdict,
    classification: classifyFinding(task, verdict.status, verdict.reason),
    startedAt: started.toISOString(),
    finishedAt: clock.now().toISOString(),
    spec: path.relative(repoPath, spec).split(path.sep).join("/"),
    ...(args.executionProfile === undefined ? {} : { executionProfile: args.executionProfile }),
    ...(preflight === undefined ? {} : { preflight }),
    attempts,
    ...(mutation === undefined ? {} : { mutation }),
    artifactsDir: path.relative(repoPath, artifactsDir).split(path.sep).join("/"),
    reportFile,
  };
  const findingEvidence = findingEvidenceReference(result);
  if (findingEvidence !== undefined) result.findingEvidence = findingEvidence;
  await writeFile(path.join(artifactsDir, "result.json"), JSON.stringify(result, null, 2) + "\n", "utf8");
  await writeFile(path.join(artifactsDir, reportFile), renderTaskReport(task, result), "utf8");
  return result;
}
