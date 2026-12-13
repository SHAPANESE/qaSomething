import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveConfig } from "../config.js";
import { ModelProviderError, type Model } from "../model.js";
import type { RuntimeEvidence, TestRunResult, TestRunner } from "../verify.js";
import { runTaskAgent } from "./agent.js";
import type { QATask } from "./schema.js";

class DoneModel implements Model {
  readonly id = "done";
  calls = 0;
  constructor(private readonly prepare?: () => Promise<void>) {}
  async generate(): Promise<string> {
    this.calls++;
    if (this.calls === 1) await this.prepare?.();
    return "```done\nfinished\n```";
  }
}

const task: QATask = {
  version: 1,
  id: "create-task",
  goal: "Create a task",
  oracle: "Exactly one task is created",
  attempts: 2,
};

async function writeSequence(
  workDir: string,
  actions: Array<{ id: string; intent: string; code: string; required: boolean }> = [
    { id: "navigate", intent: "Open tasks", code: 'await page.goto("/tasks")', required: true },
  ],
): Promise<void> {
  await mkdir(workDir, { recursive: true });
  await writeFile(
    path.join(workDir, "sequence.json"),
    JSON.stringify({
      version: 1,
      taskId: "create-task",
      title: "creates one task",
      actions,
      assertion: { intent: "One task exists", code: "await expect(page).toHaveURL(/tasks/)" },
      mutation: {
        intent: "Reject task creation",
        code: 'await page.route("**/api/tasks", route => route.fulfill({ status: 500 }))',
        risk: "read",
      },
    }),
  );
}

function explorationModel(repoPath: string, actions?: Parameters<typeof writeSequence>[1]): DoneModel {
  return new DoneModel(async () => {
    const parent = path.join(repoPath, ".qa-agent", "task-work", task.id);
    const runDir = (await readdir(parent)).find((entry) => entry.startsWith("run-"))!;
    await writeSequence(path.join(parent, runDir, "probes"), actions);
  });
}

function run(passed: boolean, inconclusive = false): TestRunResult {
  return {
    passed,
    exitCode: inconclusive ? null : passed ? 0 : 1,
    passedCount: passed ? 1 : 0,
    failedCount: passed || inconclusive ? 0 : 1,
    output: passed ? "pass" : "failure",
    ...(inconclusive ? { inconclusive: true } : {}),
    ...(!inconclusive
      ? {
          evidence: {
            channels: ["ui", "network", "console", "screenshot"] as RuntimeEvidence["channels"],
            oracleReached: true,
            oracleStatus: passed ? "passed" : "failed",
            ...(passed ? {} : { failedCheck: "assertion" }),
            responses: [],
            console: [],
            pageErrors: [],
          },
        }
      : {}),
  };
}

describe("runTaskAgent completion gate", () => {
  it("records a preflight failure before calling the model", async () => {
    const repoPath = await mkdtemp(path.join(os.tmpdir(), "qa-agent-preflight-"));
    const model = new DoneModel();
    const result = await runTaskAgent({
      model,
      task,
      config: resolveConfig(repoPath, { preflightSpec: "qa-tasks/preflight.spec.ts" }),
      runner: async () => ({ ...run(false), output: "Fixture unavailable" }),
    });
    expect(model.calls).toBe(0);
    expect(result).toMatchObject({ finished: false, repoPath, steps: [], preflight: { passed: false } });
    expect(await readFile(path.join(repoPath, result.workspaceDir, "preflight.log"), "utf8")).toBe(
      "Fixture unavailable",
    );
  });

  it("ignores old sequences on a fresh exploration", async () => {
    const repoPath = await mkdtemp(path.join(os.tmpdir(), "qa-agent-task-"));
    await writeSequence(path.join(repoPath, ".qa-agent", "task-work", task.id));
    const model = new DoneModel();
    let runnerCalls = 0;
    const result = await runTaskAgent({
      model,
      task,
      config: resolveConfig(repoPath, { maxSteps: 2 }),
      runner: async () => {
        runnerCalls++;
        return run(true);
      },
    });

    expect(result.finished).toBe(false);
    expect(result.stoppedReason).toContain("without a conclusive final spec");
    expect(model.calls).toBe(2);
    expect(runnerCalls).toBe(0);
  });

  it("accepts a final spec only after independent repeated verification", async () => {
    const repoPath = await mkdtemp(path.join(os.tmpdir(), "qa-agent-task-"));
    let runnerCalls = 0;
    const runner: TestRunner = async (spec) => {
      runnerCalls++;
      return run(!spec.endsWith(".mutation.spec.ts"));
    };
    const result = await runTaskAgent({
      model: explorationModel(repoPath),
      task,
      config: resolveConfig(repoPath, { maxSteps: 2 }),
      runner,
    });

    expect(result.finished).toBe(true);
    expect(result.verification?.status).toBe("passed");
    expect(runnerCalls).toBe(4);
    expect(result.mutation?.status).toBe("meaningful");
    const replayTask = JSON.parse(await readFile(path.join(repoPath, result.replayTaskFile), "utf8"));
    expect(replayTask).toMatchObject({
      spec: result.finalSpec,
      mutationSpec: result.finalSpec.replace(/\.spec\.ts$/, ".mutation.spec.ts"),
    });
  });

  it("does not finish on inconclusive verification", async () => {
    const repoPath = await mkdtemp(path.join(os.tmpdir(), "qa-agent-task-"));
    const model = explorationModel(repoPath);
    const result = await runTaskAgent({
      model,
      task: { ...task, attempts: 1 },
      config: resolveConfig(repoPath, { maxSteps: 2 }),
      runner: async () => run(false, true),
    });

    expect(result.finished).toBe(false);
    expect(model.calls).toBe(2);
  });

  it("accepts a consistently failing spec as a reproducible behavior failure", async () => {
    const repoPath = await mkdtemp(path.join(os.tmpdir(), "qa-agent-task-"));
    const result = await runTaskAgent({
      model: explorationModel(repoPath),
      task,
      config: resolveConfig(repoPath, { maxSteps: 2 }),
      runner: async () => run(false),
    });

    expect(result.finished).toBe(true);
    expect(result.verification?.status).toBe("failed");
    expect(result.verification?.attempts).toHaveLength(2);
    expect(result.mutation).toBeUndefined();
  });

  it("does not accept a passing task when its mutation also passes", async () => {
    const repoPath = await mkdtemp(path.join(os.tmpdir(), "qa-agent-task-"));
    const model = explorationModel(repoPath);
    const result = await runTaskAgent({
      model,
      task: { ...task, attempts: 1 },
      config: resolveConfig(repoPath, { maxSteps: 2 }),
      runner: async () => run(true),
    });

    expect(result.finished).toBe(false);
    expect(model.calls).toBe(2);
  });

  it("minimizes a failure and re-verifies the generated final spec", async () => {
    const repoPath = await mkdtemp(path.join(os.tmpdir(), "qa-agent-task-"));
    const model = explorationModel(repoPath, [
      { id: "navigate", intent: "Open tasks", code: 'await page.goto("/tasks")', required: true },
      {
        id: "noise",
        intent: "Open and close help",
        code: "await page.keyboard.press('Escape')",
        required: false,
      },
      {
        id: "trigger",
        intent: "Trigger duplicate",
        code: "await page.getByRole('button').dblclick()",
        required: false,
      },
    ]);
    const runner: TestRunner = async (spec) => {
      const source = await readFile(spec, "utf8");
      return source.includes("action:trigger") ? run(false) : run(true);
    };
    const result = await runTaskAgent({
      model,
      task,
      config: resolveConfig(repoPath, { maxSteps: 2 }),
      runner,
    });

    expect(result.finished).toBe(true);
    expect(result.verification?.status).toBe("failed");
    expect(result.shrink?.removedActionIds).toContain("noise");
    const finalSource = await readFile(path.join(repoPath, result.finalSpec), "utf8");
    expect(finalSource).not.toContain("action:noise");
    expect(finalSource).toContain("action:trigger");
  });

  it("pauses before executing an unapproved browser sequence", async () => {
    const repoPath = await mkdtemp(path.join(os.tmpdir(), "qa-agent-task-"));
    const supervisedTask: QATask = {
      ...task,
      supervision: {
        mode: "approve_risky",
        checkpointBeforePlan: true,
        checkpointBeforeExecution: true,
        checkpointBeforeFinding: true,
      },
    };
    const config = resolveConfig(repoPath, { maxSteps: 2 });
    let runnerCalls = 0;
    const result = await runTaskAgent({
      model: explorationModel(repoPath),
      task: supervisedTask,
      config,
      runner: async () => {
        runnerCalls++;
        return run(true);
      },
      approvalHandler: async () => ({ outcome: "pause", scope: "once" }),
    });

    expect(result.finished).toBe(false);
    expect(result.paused).toBe(true);
    expect(result.stoppedReason).toContain("before browser execution");
    expect(result.approvalLogFile).toContain("supervision.json");
    expect(runnerCalls).toBe(0);

    const resume = {
      resume: true,
      model: new DoneModel(),
      config,
      runner: async (spec: string) => run(!spec.endsWith(".mutation.spec.ts")),
      approvalHandler: async () => ({ outcome: "approve" as const, scope: "once" as const }),
    };
    await expect(
      runTaskAgent({ ...resume, task: { ...supervisedTask, goal: "A different goal" } }),
    ).rejects.toThrow("same task");
    const resumed = await runTaskAgent({ ...resume, task: supervisedTask });
    expect(resumed).toMatchObject({ finished: true, repoPath, workspaceDir: result.workspaceDir });
    expect(resume.model.calls).toBe(0);
  });

  it("approves the exact pending command and gives the next model turn all earlier observations", async () => {
    const repoPath = await mkdtemp(path.join(os.tmpdir(), "qa-agent-task-"));
    const supervisedTask: QATask = {
      ...task,
      supervision: {
        mode: "approve_all",
        checkpointBeforePlan: true,
        checkpointBeforeExecution: true,
        checkpointBeforeFinding: true,
      },
    };
    const config = resolveConfig(repoPath, { maxSteps: 3 });
    const commands = ["printf first-observation", "printf pending-observation"];
    let calls = 0;
    let approvals = 0;
    const runner = async () => run(true);
    const first = await runTaskAgent({
      task: supervisedTask,
      config,
      runner,
      model: {
        id: "scripted",
        generate: async () => "\x60\x60\x60bash\n" + commands[calls++] + "\n\x60\x60\x60",
      },
      approvalHandler: async () => ({ outcome: ++approvals === 1 ? "approve" : "pause", scope: "once" }),
    });
    expect(first.paused).toBe(true);
    let resumedCalls = 0;
    const resumed = await runTaskAgent({
      resume: true,
      task: supervisedTask,
      config,
      runner,
      model: {
        id: "scripted",
        async generate(_, messages) {
          resumedCalls++;
          const observations = messages
            .filter((message) => message.role === "user")
            .map((message) => message.content);
          expect(observations.some((line) => line.includes("stdout:\nfirst-observation"))).toBe(true);
          expect(observations.some((line) => line.includes("stdout:\npending-observation"))).toBe(true);
          return "\x60\x60\x60done\nFinished\n\x60\x60\x60";
        },
      },
      approvalHandler: async (request) => {
        expect(request.detail).toContain(commands[1]!);
        return { outcome: "approve", scope: "once" };
      },
    });
    expect(resumedCalls).toBe(1);
    expect(resumed.steps.map(({ index }) => index)).toEqual([0, 1, 2]);
    expect(resumed.stoppedReason).toContain("step limit (3)");
  });

  it("reviews a paused finding from its saved evidence without rerunning the browser or model", async () => {
    const repoPath = await mkdtemp(path.join(os.tmpdir(), "qa-agent-task-"));
    const supervisedTask: QATask = {
      ...task,
      supervision: {
        mode: "approve_risky",
        checkpointBeforePlan: true,
        checkpointBeforeExecution: true,
        checkpointBeforeFinding: true,
      },
    };
    const config = resolveConfig(repoPath, { maxSteps: 2, preflightSpec: "qa-tasks/preflight.spec.ts" });
    const paused = await runTaskAgent({
      task: supervisedTask,
      config,
      model: explorationModel(repoPath),
      runner: async (spec) => run(spec.endsWith("preflight.spec.ts")),
      approvalHandler: async (request) => ({
        outcome: request.kind === "finding" ? "pause" : "approve",
        scope: "once",
      }),
    });
    expect(paused.findingReview?.outcome).toBe("pause");
    const model = new DoneModel();
    const finished = await runTaskAgent({
      task: supervisedTask,
      config,
      model,
      resume: true,
      runner: async () => {
        throw new Error("Unexpected browser execution on finding review");
      },
      approvalHandler: async (request) => {
        expect(request.id).toBe(paused.findingReview?.id);
        expect(request.kind).toBe("finding");
        return { outcome: "approve", scope: "once" };
      },
    });
    expect(finished.verification).toEqual(paused.verification);
    expect(finished.findingReview?.outcome).toBe("approve");
    expect(model.calls).toBe(0);
  });

  it("saves the trajectory and stops after the first provider error", async () => {
    const repoPath = await mkdtemp(path.join(os.tmpdir(), "qa-agent-task-"));
    let calls = 0;
    const result = await runTaskAgent({
      task,
      config: resolveConfig(repoPath, { maxSteps: 4 }),
      runner: async () => run(false),
      model: {
        id: "scripted",
        async generate() {
          calls++;
          throw new ModelProviderError("Provider offline");
        },
      },
    });
    expect(result).toMatchObject({
      finished: false,
      modelUnavailable: true,
      stoppedReason: "Provider offline",
    });
    expect(calls).toBe(1);
    const trace = await readFile(path.join(repoPath, result.workspaceDir, "trajectory.json"), "utf8");
    expect(JSON.parse(trace)).toEqual([]);
  });

  it("keeps the technical verdict separate from human finding review", async () => {
    const repoPath = await mkdtemp(path.join(os.tmpdir(), "qa-agent-task-"));
    const result = await runTaskAgent({
      model: explorationModel(repoPath),
      task: {
        ...task,
        supervision: {
          mode: "approve_risky",
          checkpointBeforePlan: true,
          checkpointBeforeExecution: true,
          checkpointBeforeFinding: true,
        },
      },
      config: resolveConfig(repoPath, { maxSteps: 2 }),
      runner: async () => run(false),
      approvalHandler: async (request) =>
        request.kind === "finding"
          ? { outcome: "deny", scope: "once", note: "Expected behavior" }
          : { outcome: "approve", scope: "once" },
    });

    expect(result.finished).toBe(true);
    expect(result.verification?.status).toBe("failed");
    expect(result.findingReview).toMatchObject({
      kind: "finding",
      outcome: "deny",
      note: "Expected behavior",
    });
  });
});
