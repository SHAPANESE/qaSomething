import { describe, expect, it } from "vitest";
import { scoreExploration, summarizeExplorations } from "./agentEval.js";
import type { TaskAgentResult } from "./task/agent.js";
import type { TaskRunResult } from "./task/runner.js";

function result(classification: "verified" | "confirmed_bug", requestCount = 3): TaskRunResult {
  const passed = classification === "verified";
  return {
    schemaVersion: 1,
    runId: "run",
    taskId: "limit",
    goal: "Verify the title limit",
    status: passed ? "passed" : "failed",
    classification,
    reason: "Fixture result",
    startedAt: "2026-01-01T00:00:00Z",
    finishedAt: "2026-01-01T00:00:01Z",
    spec: "tests/limit.spec.ts",
    artifactsDir: ".qa-agent/task-runs/run",
    reportFile: "report.md",
    attempts: [
      {
        index: 1,
        passed,
        inconclusive: false,
        exitCode: passed ? 0 : 1,
        passedCount: Number(passed),
        failedCount: Number(!passed),
        durationMs: 1,
        outputFile: "attempt-1.log",
        revertedPaths: [],
        evidence: {
          channels: ["ui"],
          oracleReached: true,
          requestCount,
          responses: [],
          console: [],
          pageErrors: [],
        },
      },
    ],
  };
}

function exploration(verification: TaskRunResult): TaskAgentResult {
  return {
    finished: true,
    verification,
    finalSpec: verification.spec,
    replayTaskFile: "task.json",
    workspaceDir: "run",
    steps: [],
  };
}

describe("agent exploration scoring", () => {
  it("reports provider failure separately from an unfinished exploration", () => {
    const { verification: _verification, ...agent } = exploration(result("verified"));
    const score = scoreExploration(
      "verified",
      { ...agent, finished: false, modelUnavailable: true },
      undefined,
      20,
    );
    expect(score).toMatchObject({ observed: "environment_issue", passed: false });
  });

  it("accepts a seeded finding only when the same spec verifies on the healthy control", () => {
    const agent = exploration(result("confirmed_bug"));
    expect(scoreExploration("confirmed_bug", agent, result("verified"), 20).passed).toBe(true);
    expect(scoreExploration("confirmed_bug", agent, result("confirmed_bug"), 20).passed).toBe(false);
    expect(scoreExploration("verified", agent, undefined, 20).passed).toBe(false);
  });

  it("requires observed evidence that the request budget was respected", () => {
    const score = scoreExploration(
      "verified",
      exploration(result("verified", 21)),
      result("confirmed_bug"),
      20,
    );
    expect(score).toMatchObject({ oracleReached: true, budgetRespected: false, passed: false });
  });

  it("distinguishes finding a defect once from finding it on every fresh run", () => {
    expect(summarizeExplorations([{ passed: false }, { passed: true }, { passed: true }])).toEqual({
      trials: 3,
      successes: 2,
      firstPassed: false,
      anyPassed: true,
      allPassed: false,
    });
  });
});
