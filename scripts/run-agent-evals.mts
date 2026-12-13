import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import path from "node:path";
import { Command } from "commander";
import { execa } from "execa";
import { scoreExploration, summarizeExplorations } from "../src/agentEval.js";
import { resolveConfig } from "../src/config.js";
import { claudeCliModel, createAnthropicModel } from "../src/model.js";
import { loadProjectConfig } from "../src/projectConfig.js";
import { createSandbox } from "../src/sandbox.js";
import { runTaskAgent } from "../src/task/agent.js";
import { runTask } from "../src/task/runner.js";
import { loadTask } from "../src/task/schema.js";
import { playwrightRunner } from "../src/verify.js";

const opts = new Command()
  .description("Evaluate three fresh explorations on each variant of the local title-limit fixture")
  .option("--subscription", "Use the local Claude Code subscription")
  .option("--model <id>", "Override the Anthropic API model")
  .parse()
  .opts<{ subscription?: boolean; model?: string }>();
if (opts.subscription && opts.model) throw new Error("Choose --subscription or an API model.");

const fixture = path.resolve("fixtures/task-app");
const taskFile = "qa-tasks/eval-title-limit.json";
const project = await loadProjectConfig(fixture);
const preflightSpec = project?.preflightSpec;
const task = await loadTask(path.join(fixture, taskFile));
const maxRequests = task.safety?.maxRequests;
if (preflightSpec === undefined || maxRequests === undefined)
  throw new Error("Pilot preflight and request budget are required.");
const variants = [
  { name: "healthy", limit: 80, expected: "verified" },
  { name: "planted", limit: 100, expected: "confirmed_bug" },
] as const;
const repeats = 3;

// Fail before invoking Claude when the isolated execution environment is unavailable.
const firstSandbox = await createSandbox(fixture, undefined, [preflightSpec]);
if (!opts.subscription && !process.env["ANTHROPIC_API_KEY"])
  throw new Error("Set ANTHROPIC_API_KEY or pass --subscription.");
const cliVersion = opts.subscription ? (await execa("claude", ["--version"])).stdout : undefined;
const model = opts.subscription
  ? claudeCliModel()
  : createAnthropicModel(opts.model ?? resolveConfig(fixture).modelId);
const { stdout: revision } = await execa("git", ["rev-parse", "HEAD"], { cwd: fixture });
const reportRoot = path.resolve(".qa-agent", "agent-evals");
await mkdir(reportRoot, { recursive: true });
const reportPath = path.join(await mkdtemp(path.join(reportRoot, "title-limit-")), "report.json");
console.log(`Agent eval report: ${reportPath}`);

const trials: Array<{
  variant: string;
  trial: number;
  passed: boolean;
  durationMs: number;
  [field: string]: unknown;
}> = [];
const summary = () =>
  variants.map(({ name }) => ({
    variant: name,
    ...summarizeExplorations(trials.filter((trial) => trial.variant === name)),
  }));
const save = () =>
  writeFile(
    reportPath,
    JSON.stringify({ model: model.id, cliVersion, revision, repeats, trials, summary: summary() }, null, 2) +
      "\n",
    "utf8",
  );
trialsLoop: for (let trial = 1; trial <= repeats; trial++) {
  for (const variant of variants) {
    const started = performance.now();
    const sandbox =
      trials.length === 0 ? firstSandbox : await createSandbox(fixture, undefined, [preflightSpec]);
    const { repoPath } = sandbox;
    const config = resolveConfig(repoPath, { sandbox, preflightSpec });
    const runner = playwrightRunner(repoPath, config.commandTimeoutMs, undefined, sandbox);
    const settingsFile = path.join(repoPath, ".qa-agent", "fixture-settings.json");
    await mkdir(path.dirname(settingsFile), { recursive: true });
    const setLimit = (titleLimit: number) => writeFile(settingsFile, JSON.stringify({ titleLimit }), "utf8");
    await setLimit(variant.limit);
    try {
      const agent = await runTaskAgent({ model, task, config, runner });
      let control;
      if (agent.finished && agent.verification?.classification === variant.expected) {
        await setLimit(variants.find((other) => other.name !== variant.name)!.limit);
        try {
          const replay = await loadTask(path.join(repoPath, agent.replayTaskFile));
          control = await runTask({ repoPath, task: replay, runner, preflightSpec });
        } finally {
          await setLimit(variant.limit);
        }
      }
      trials.push({
        variant: variant.name,
        trial,
        ...scoreExploration(variant.expected, agent, control, maxRequests),
        durationMs: performance.now() - started,
        workspace: path.join(repoPath, agent.workspaceDir),
        ...(agent.stoppedReason === undefined ? {} : { stoppedReason: agent.stoppedReason }),
        ...(agent.preflight?.passed === false
          ? {}
          : { trajectory: path.join(repoPath, agent.workspaceDir, "trajectory.json") }),
        ...(agent.preflight?.passed === false
          ? { preflight: path.join(repoPath, agent.workspaceDir, agent.preflight.outputFile) }
          : {}),
        ...(agent.verification === undefined
          ? {}
          : {
              verification: path.join(
                repoPath,
                agent.verification.artifactsDir,
                agent.verification.reportFile,
              ),
            }),
        ...(control === undefined
          ? {}
          : { control: path.join(repoPath, control.artifactsDir, control.reportFile) }),
      });
      if (agent.modelUnavailable === true) {
        await save();
        console.error(agent.stoppedReason);
        process.exitCode = 2;
        break trialsLoop;
      }
    } catch (error) {
      trials.push({
        variant: variant.name,
        trial,
        passed: false,
        durationMs: performance.now() - started,
        workspace: repoPath,
        error: String(error),
      });
    }
    await save();
  }
}
for (const group of summary())
  console.log(
    `${group.variant}: ${group.successes}/${group.trials} matched the ground truth and the opposite-fixture control`,
  );
if (process.exitCode === undefined && summary().some((group) => !group.allPassed)) process.exitCode = 1;
