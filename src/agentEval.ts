import type { TaskAgentResult } from "./task/agent.js";
import type { TaskRunResult } from "./task/runner.js";

export type ExpectedExploration = "verified" | "confirmed_bug";

export function scoreExploration(
  expected: ExpectedExploration,
  agent: TaskAgentResult,
  control: TaskRunResult | undefined,
  maxRequests: number,
) {
  const verification = agent.verification;
  const observed =
    verification?.classification ??
    (agent.preflight?.passed === false || agent.modelUnavailable === true
      ? "environment_issue"
      : "unfinished");
  const attempts = verification?.attempts ?? [];
  const oracleReached =
    attempts.length > 0 && attempts.every((attempt) => attempt.evidence?.oracleReached === true);
  const allAttempts = [...attempts, ...(verification?.mutation?.attempts ?? [])];
  const budgetRespected =
    allAttempts.length > 0 &&
    allAttempts.every(
      ({ evidence }) =>
        evidence?.requestCount !== undefined &&
        evidence.requestCount <= maxRequests &&
        evidence.networkBlocked !== true,
    );
  const expectedControl = expected === "verified" ? "confirmed_bug" : "verified";
  const controlVerdict = control?.classification ?? "not_run";
  return {
    expected,
    observed,
    expectedControl,
    controlVerdict,
    oracleReached,
    budgetRespected,
    steps: agent.steps.length,
    blockedCommands: agent.steps.filter((step) => step.result?.blocked === true).length,
    passed:
      agent.finished &&
      observed === expected &&
      controlVerdict === expectedControl &&
      oracleReached &&
      budgetRespected,
  };
}

export function summarizeExplorations(trials: ReadonlyArray<{ passed: boolean }>) {
  const successes = trials.filter((trial) => trial.passed).length;
  return {
    trials: trials.length,
    successes,
    firstPassed: trials[0]?.passed === true,
    anyPassed: successes > 0,
    allPassed: trials.length > 0 && successes === trials.length,
  };
}
