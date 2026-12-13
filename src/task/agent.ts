import { access, mkdir, mkdtemp, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { RunConfig } from "../config.js";
import { describeModelFailure, type Model } from "../model.js";
import { formatObservation } from "../loop.js";
import { parseAction } from "../parse.js";
import { runCommand } from "../shell.js";
import type { Message, Step } from "../types.js";
import type { TestRunner } from "../verify.js";
import { isGitRepo, listChangedPaths, revertDisallowedChanges } from "../workspace.js";
import { SANDBOX_PLAYWRIGHT_OUTPUT } from "../sandbox.js";
import { oracleFailureKey, runTask, type TaskMutationProof, type TaskRunResult } from "./runner.js";
import { runPreflight, type PreflightResult } from "./preflight.js";
import type { QATask } from "./schema.js";
import { compileSequence, loadTaskSequence, type TaskSequence } from "./sequence.js";
import { shrinkSequence, type ShrinkResult } from "./shrinker.js";
import { evaluateSafety } from "./safety.js";
import {
  createSupervisionController,
  type ApprovalDecision,
  type ApprovalHandler,
  type SupervisionController,
} from "./supervision.js";

export interface TaskAgentResult {
  finished: boolean;
  repoPath?: string;
  finalSpec: string;
  replayTaskFile: string;
  preflight?: PreflightResult;
  steps: Step[];
  verification?: TaskRunResult;
  mutation?: TaskMutationProof;
  shrink?: ShrinkResult;
  paused?: boolean;
  approvalLogFile?: string;
  findingReview?: ApprovalDecision;
  stoppedReason?: string;
  modelUnavailable?: true;
  workspaceDir: string;
}

type PendingCheckpoint =
  | { kind: "turn"; assistant: string }
  | { kind: "finding"; verification: TaskRunResult; shrink?: ShrinkResult };

interface TaskCheckpoint {
  version: 1;
  messages: Message[];
  next: PendingCheckpoint;
  preflight?: PreflightResult;
}

function taskSystemPrompt(config: RunConfig): string {
  return `You are a focused exploratory QA coding agent. You receive ONE QA task and work like a Webwright-style coding agent: write Playwright code, execute it, inspect its output, and refine it.

Protocol: emit exactly one fenced bash block per turn, or one fenced done block. Commands run from the repository root.

Rules:
- Application source is read-only. Write only under ${config.allowedWriteDirs.join(", ")}.
- Use Playwright code as your browser action. Probes are disposable; the final artifact is a deterministic Playwright test.${config.sandbox === undefined ? "" : `\n- Use --output ${SANDBOX_PLAYWRIGHT_OUTPUT} when running Playwright tests.`}
- Observe behavior through assertions, network, console, DOM, and screenshots where useful.
- Use semantic locators and Playwright auto-waiting; never use arbitrary sleeps.
- Do not invent expected behavior. Use the task oracle when present; otherwise only assert objective consistency.
- A finding must be reproducible. A failing final test is valid when it expresses a clear oracle violation.
- Never claim completion until the required final spec exists. The harness will run it independently after your done signal.
- Never perform payments, invitations, external messages, account deletion, or destructive administration unless explicitly authorized by the task.`;
}

function taskPrompt(task: QATask, repoPath: string, finalSpec: string, workspaceDir: string): string {
  const target = task.target?.baseUrl ?? "Read the repository configuration to find the local target.";
  return `TASK ${task.id}
Goal: ${task.goal}
Oracle: ${task.oracle ?? "No explicit oracle. Restrict conclusions to objective technical or consistency failures."}
Target: ${target}
Actor: ${task.target?.actor ?? "default"}
Repository: ${repoPath}

Write exploratory probes under ${workspaceDir}/. Before finishing, write ${workspaceDir}/sequence.json with this shape:
{"version":1,"taskId":"${task.id}","title":"...","actions":[{"id":"navigate","intent":"...","code":"await page.goto(...)","required":true,"risk":"read"}],"assertion":{"intent":"...","code":"await expect(...)"},"cleanup":[{"id":"remove-test-data","intent":"Remove only data created by this task","code":"await ...","required":true,"risk":"delete_test_data"}],"mutation":{"intent":"Break the behavior through the app boundary","code":"await page.route('**/api/example', route => route.fulfill({status:500}))","risk":"read"}}
Use one semantic user action per entry and classify its risk. When the task creates or changes test data, add cleanup actions that remove only that data; cleanup runs after evidence capture even when the oracle fails. The mutation must alter the app behavior (normally with a local Playwright route) before the same actions and oracle run; it must not throw a synthetic failure or weaken the assertion. Mark only indispensable setup as required. The harness enforces the safety policy, compiles a normal and a mutation spec, verifies them independently, and minimizes a reproducible finding. Begin by orienting yourself and inspecting the app/test configuration.`;
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

async function resumeWorkspace(parent: string, task: QATask) {
  const paused: string[] = [];
  for (const entry of await readdir(parent, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^run-[a-z0-9]+$/i.test(entry.name)) continue;
    const directory = path.join(parent, entry.name);
    if (!(await exists(path.join(directory, "paused")))) continue;
    const original: unknown = JSON.parse(await readFile(path.join(directory, "task.json"), "utf8"));
    if (isDeepStrictEqual(original, JSON.parse(JSON.stringify(task)))) paused.push(directory);
  }
  if (paused.length !== 1)
    throw new Error("Resume needs exactly one paused run with the same task and supervision settings.");
  const directory = paused[0]!;
  const marker = path.join(directory, "paused");
  const saved = await readFile(marker, "utf8");
  // Empty markers were written by earlier versions and keep their workspace-only resume.
  const checkpoint = saved === "" ? undefined : (JSON.parse(saved) as TaskCheckpoint);
  if (checkpoint !== undefined && checkpoint.version !== 1)
    throw new Error("Unsupported task checkpoint version.");
  const steps =
    checkpoint === undefined
      ? []
      : (JSON.parse(await readFile(path.join(directory, "trajectory.json"), "utf8")) as Step[]);
  await unlink(marker);
  return { directory, saved, checkpoint, steps };
}

async function savePaused(directory: string, contents: string): Promise<void> {
  const temporary = path.join(directory, "paused.next");
  await writeFile(temporary, contents, "utf8");
  await rename(temporary, path.join(directory, "paused"));
}

export async function runTaskAgent(args: {
  model: Model;
  task: QATask;
  config: RunConfig;
  runner: TestRunner;
  resume?: boolean;
  onStep?: (step: Step) => void;
  approvalHandler?: ApprovalHandler;
}): Promise<TaskAgentResult> {
  const { model, task, config, runner, onStep, approvalHandler } = args;
  const parent = path.join(config.repoPath, ".qa-agent", "task-work", task.id);
  await mkdir(parent, { recursive: true });
  const resumed = args.resume === true ? await resumeWorkspace(parent, task) : undefined;
  const workspaceAbs = resumed?.directory ?? (await mkdtemp(path.join(parent, "run-")));
  const pending = resumed?.checkpoint?.next;
  const workspaceDir = path.relative(config.repoPath, workspaceAbs).split(path.sep).join("/");
  const specDir = `tests/qa-generated/${task.id}/${path.basename(workspaceAbs)}`;
  const finalSpec = `${specDir}/${task.id}.spec.ts`;
  const finalSpecAbs = path.join(config.repoPath, finalSpec);
  const mutationSpec = `${specDir}/${task.id}.mutation.spec.ts`;
  const mutationSpecAbs = path.join(config.repoPath, mutationSpec);
  const probeDir = `${workspaceDir}/probes`;
  const sequenceFile = path.join(config.repoPath, probeDir, "sequence.json");
  const replayTaskFile = path.join(workspaceAbs, "task.generated.json");
  await mkdir(path.dirname(sequenceFile), { recursive: true });
  await writeFile(path.join(workspaceAbs, "task.json"), JSON.stringify(task, null, 2) + "\n", "utf8");
  const preflight =
    pending?.kind === "finding"
      ? resumed?.checkpoint?.preflight
      : config.preflightSpec === undefined
        ? undefined
        : await runPreflight(config.repoPath, config.preflightSpec, runner, workspaceAbs);
  if (preflight?.passed === false) {
    if (resumed !== undefined) await savePaused(workspaceAbs, resumed.saved);
    return {
      finished: false,
      repoPath: config.repoPath,
      finalSpec,
      replayTaskFile: path.relative(config.repoPath, replayTaskFile).split(path.sep).join("/"),
      steps: resumed?.steps ?? [],
      ...(resumed === undefined ? {} : { paused: true }),
      preflight,
      stoppedReason: "Project preflight failed. See preflight.log.",
      workspaceDir,
    };
  }

  let supervision: SupervisionController | undefined;
  if (task.supervision !== undefined) {
    supervision = await createSupervisionController({
      repoPath: config.repoPath,
      taskId: task.id,
      policy: task.supervision,
      directory: workspaceAbs,
      ...(approvalHandler === undefined ? {} : { handler: approvalHandler }),
    });
  }

  const messages: Message[] = resumed?.checkpoint?.messages ?? [
    {
      role: "user",
      content: taskPrompt(
        task,
        config.sandbox === undefined ? config.repoPath : "/workspace",
        finalSpec,
        probeDir,
      ),
    },
  ];
  const steps = resumed?.steps ?? [];
  let pendingAssistant = pending?.kind === "turn" ? pending.assistant : undefined;
  if (pendingAssistant !== undefined) {
    // The waiting turn already appears in the saved trace. Continue it once.
    messages.pop();
    steps.pop();
  }
  const gitBacked = await isGitRepo(config.repoPath);
  const preexistingDirty: ReadonlySet<string> = gitBacked
    ? new Set(await listChangedPaths(config.repoPath))
    : new Set();

  const baseResult = {
    repoPath: config.repoPath,
    finalSpec,
    steps,
    workspaceDir,
    replayTaskFile: path.relative(config.repoPath, replayTaskFile).split(path.sep).join("/"),
    ...(preflight === undefined ? {} : { preflight }),
    ...(supervision === undefined
      ? {}
      : { approvalLogFile: path.relative(config.repoPath, supervision.auditFile).split(path.sep).join("/") }),
  };
  const saveTrace = () =>
    writeFile(path.join(workspaceAbs, "trajectory.json"), JSON.stringify(steps, null, 2) + "\n", "utf8");
  const stopForApproval = async (
    next: PendingCheckpoint,
    reason: string,
    extra: Partial<Pick<TaskAgentResult, "verification" | "mutation" | "findingReview">> = {},
  ): Promise<TaskAgentResult> => {
    const checkpoint: TaskCheckpoint = {
      version: 1,
      messages,
      next,
      ...(preflight === undefined ? {} : { preflight }),
    };
    await saveTrace();
    await savePaused(workspaceAbs, JSON.stringify(checkpoint, null, 2) + "\n");
    return { ...baseResult, finished: false, paused: true, stoppedReason: reason, ...extra };
  };

  const finishVerification = async (
    verification: TaskRunResult,
    shrink?: ShrinkResult,
  ): Promise<TaskAgentResult> => {
    let findingReview: ApprovalDecision | undefined;
    if (verification.status === "failed" && supervision !== undefined) {
      findingReview = await supervision.requestFinding(
        JSON.stringify(
          {
            taskId: task.id,
            classification: verification.classification,
            reason: verification.reason,
            artifactsDir: verification.artifactsDir,
            evidence: verification.findingEvidence,
          },
          null,
          2,
        ),
      );
      if (findingReview.outcome === "pause") {
        return stopForApproval(
          { kind: "finding", verification, ...(shrink === undefined ? {} : { shrink }) },
          `Paused with a technically verified finding awaiting human review (${findingReview.id}).`,
          { verification, findingReview },
        );
      }
    }
    await saveTrace();
    await supervision?.complete();
    return {
      ...baseResult,
      finished: true,
      verification,
      ...(verification.mutation === undefined ? {} : { mutation: verification.mutation }),
      ...(shrink === undefined ? {} : { shrink }),
      ...(findingReview === undefined ? {} : { findingReview }),
    };
  };
  if (pending?.kind === "finding") return finishVerification(pending.verification, pending.shrink);

  for (let index = steps.length; index < config.maxSteps; index++) {
    let assistant: string;
    try {
      assistant = pendingAssistant ?? (await model.generate(taskSystemPrompt(config), messages));
      pendingAssistant = undefined;
    } catch (error) {
      await saveTrace();
      return {
        ...baseResult,
        finished: false,
        modelUnavailable: true,
        stoppedReason: describeModelFailure(model, error),
      };
    }
    messages.push({ role: "assistant", content: assistant });
    const action = parseAction(assistant);

    if (action.kind === "finish") {
      const step: Step = { index, assistant, action };
      steps.push(step);
      onStep?.(step);
      if (!(await exists(sequenceFile))) {
        messages.push({
          role: "user",
          content: `[COMPLETION GATE] ${probeDir}/sequence.json does not exist. Continue working and describe the final semantic sequence before finishing.`,
        });
        continue;
      }

      let sequence: TaskSequence;
      try {
        sequence = await loadTaskSequence(sequenceFile);
        if (sequence.taskId !== task.id) {
          throw new Error(`sequence taskId ${sequence.taskId} does not match ${task.id}`);
        }
      } catch (error) {
        messages.push({
          role: "user",
          content: `[COMPLETION GATE] Invalid sequence.json: ${String(error)}. Repair it and continue.`,
        });
        continue;
      }
      const safetyViolations = evaluateSafety(task, sequence);
      if (safetyViolations.length > 0) {
        messages.push({
          role: "user",
          content: `[SAFETY GATE] Sequence blocked:\n${safetyViolations.map((item) => `- ${item.reason}`).join("\n")}\nRemove the actions or obtain an explicit task allowlist; do not execute them.`,
        });
        continue;
      }
      if (sequence.mutation === undefined) {
        messages.push({
          role: "user",
          content:
            "[COMPLETION GATE] sequence.json needs a mutation object. Describe a Playwright route or equivalent app-boundary change that should make the same oracle fail; do not use a synthetic assertion failure.",
        });
        continue;
      }
      if (supervision !== undefined) {
        const approval = await supervision.requestSequence(JSON.stringify(sequence, null, 2));
        if (approval.outcome === "pause") {
          return stopForApproval(
            { kind: "turn", assistant },
            `Paused before browser execution. Review approval ${approval.id} and resume the task.`,
          );
        }
        if (approval.outcome === "deny") {
          messages.push({
            role: "user",
            content: `[SUPERVISION GATE] The reviewer denied this browser sequence${approval.note ? `: ${approval.note}` : "."} Revise sequence.json before finishing again.`,
          });
          continue;
        }
      }
      await mkdir(path.dirname(finalSpecAbs), { recursive: true });
      await writeFile(
        path.join(workspaceAbs, "sequence.json"),
        JSON.stringify(sequence, null, 2) + "\n",
        "utf8",
      );
      const compileOptions = {
        ...(task.target?.baseUrl === undefined ? {} : { baseUrl: task.target.baseUrl }),
        ...(task.target?.storageState === undefined ? {} : { storageState: task.target.storageState }),
        ...(task.oracleChecks === undefined ? {} : { oracleChecks: task.oracleChecks }),
        ...(task.safety?.maxRequests === undefined ? {} : { maxRequests: task.safety.maxRequests }),
      };
      await writeFile(finalSpecAbs, compileSequence(sequence, compileOptions), "utf8");
      await writeFile(mutationSpecAbs, compileSequence(sequence, compileOptions, true), "utf8");
      const verificationTask: QATask = {
        ...task,
        spec: finalSpec,
        mutationSpec,
        evidence: task.evidence ?? { required: ["ui", "screenshot"] },
      };
      await writeFile(replayTaskFile, JSON.stringify(verificationTask, null, 2) + "\n", "utf8");

      let verification = await runTask({
        repoPath: config.repoPath,
        task: verificationTask,
        allowedWriteDirs: config.allowedWriteDirs,
        runner,
      });
      if (verification.status === "inconclusive") {
        messages.push({
          role: "user",
          content:
            verification.mutation?.status === "not_meaningful"
              ? `[MUTATION GATE] ${verification.reason} Strengthen the assertion or write a mutation that actually breaks the behavior, then continue.`
              : `[COMPLETION GATE] Independent verification was inconclusive: ${verification.reason}. Inspect ${verification.artifactsDir} and repair the final spec or environment.`,
        });
        continue;
      }
      let shrink: ShrinkResult | undefined;
      if (
        verification.status === "failed" &&
        verification.failureKey !== undefined &&
        sequence.actions.length > 1
      ) {
        const baseline = verification;
        shrink = await shrinkSequence(sequence, async (candidate) => {
          await writeFile(finalSpecAbs, compileSequence(candidate, compileOptions), "utf8");
          const result = await runner(finalSpecAbs);
          return oracleFailureKey(result) === baseline.failureKey;
        });
        await writeFile(finalSpecAbs, compileSequence(shrink.sequence, compileOptions), "utf8");
        if (shrink.removedActionIds.length > 0) {
          const minimized = await runTask({
            repoPath: config.repoPath,
            task: verificationTask,
            allowedWriteDirs: config.allowedWriteDirs,
            runner,
          });
          if (minimized.status === "failed" && minimized.failureKey === baseline.failureKey) {
            verification = minimized;
            await writeFile(mutationSpecAbs, compileSequence(shrink.sequence, compileOptions, true), "utf8");
            await writeFile(
              path.join(workspaceAbs, "sequence.min.json"),
              JSON.stringify(shrink.sequence, null, 2) + "\n",
              "utf8",
            );
          } else {
            await writeFile(finalSpecAbs, compileSequence(sequence, compileOptions), "utf8");
            shrink = undefined;
          }
        }
      }
      return finishVerification(verification, shrink);
    }

    if (action.kind === "none") {
      const step: Step = { index, assistant, action };
      steps.push(step);
      onStep?.(step);
      messages.push({ role: "user", content: `[PROTOCOL] ${action.reason}` });
      continue;
    }

    const approval = await supervision?.requestCommand(action.command);
    if (approval?.outcome === "pause") {
      const step: Step = {
        index,
        assistant,
        action,
        result: {
          command: action.command,
          blocked: true,
          blockReason: `Paused for human approval (${approval.id}).`,
          stdout: "",
          stderr: "",
          exitCode: null,
          timedOut: false,
          durationMs: 0,
          revertedPaths: [],
        },
      };
      steps.push(step);
      onStep?.(step);
      return stopForApproval(
        { kind: "turn", assistant },
        `Paused before command execution. Review approval ${approval.id} and resume the task.`,
      );
    }
    const result =
      approval?.outcome === "deny"
        ? {
            command: action.command,
            blocked: true,
            blockReason: `Denied by human reviewer${approval.note ? `: ${approval.note}` : "."}`,
            stdout: "",
            stderr: "",
            exitCode: null,
            timedOut: false,
            durationMs: 0,
            revertedPaths: [],
          }
        : await runCommand(action.command, {
            cwd: config.repoPath,
            timeoutMs: config.commandTimeoutMs,
            ...(config.sandbox === undefined ? {} : { sandbox: config.sandbox, writable: [probeDir] }),
          });
    if (gitBacked && !result.blocked) {
      result.revertedPaths = await revertDisallowedChanges(
        config.repoPath,
        config.allowedWriteDirs,
        preexistingDirty,
      );
    }
    const step: Step = { index, assistant, action, result };
    steps.push(step);
    onStep?.(step);
    messages.push({ role: "user", content: formatObservation(result, config.maxOutputChars) });
  }

  await saveTrace();
  return {
    ...baseResult,
    finished: false,
    stoppedReason: "Reached the step limit (" + config.maxSteps + ") without a conclusive final spec.",
  };
}
