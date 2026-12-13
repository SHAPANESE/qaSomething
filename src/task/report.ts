import path from "node:path";
import type { QATask } from "./schema.js";
import type { TaskAttempt, TaskRunResult } from "./runner.js";

export interface FindingEvidenceReference {
  attempt: number;
  report: string;
  log: string;
  actionId?: string;
  checkId?: string;
  request?: string;
}

function relevantResponse(attempt: TaskAttempt) {
  const evidence = attempt.evidence;
  if (evidence?.lastAction === undefined) return;
  const index = evidence.responses.findLastIndex((response) => response.actionId === evidence.lastAction);
  if (index !== -1) return { index: index + 1, response: evidence.responses[index]! };
}

export function findingEvidenceReference(result: TaskRunResult): FindingEvidenceReference | undefined {
  if (result.status !== "failed") return;
  const attempt = result.attempts.find((entry) => entry.evidence?.oracleStatus === "failed");
  if (attempt === undefined) return;
  const report = path.posix.join(result.artifactsDir, result.reportFile);
  const response = relevantResponse(attempt);
  return {
    attempt: attempt.index,
    report: `${report}#attempt-${attempt.index}`,
    log: path.posix.join(result.artifactsDir, attempt.outputFile),
    ...(attempt.evidence?.lastAction === undefined ? {} : { actionId: attempt.evidence.lastAction }),
    ...(attempt.evidence?.failedCheck === undefined ? {} : { checkId: attempt.evidence.failedCheck }),
    ...(response === undefined
      ? {}
      : { request: `${report}#attempt-${attempt.index}-request-${response.index}` }),
  };
}

/** Render a review-ready task result without requiring an external issue tracker. */
export function renderTaskReport(task: QATask, result: TaskRunResult): string {
  const lines = [
    `# QA task: ${result.taskId}`,
    "",
    `- **Status:** ${result.status} (${result.classification})`,
    `- **Goal:** ${result.goal}`,
    `- **Oracle:** ${task.oracle ?? "Missing"}`,
    `- **Reason:** ${result.reason}`,
    `- **Spec:** \`${result.spec}\``,
    ...(result.executionProfile === undefined
      ? []
      : [`- **Execution profile:** \`${result.executionProfile}\``]),
    ...(task.business === undefined
      ? []
      : [`- **Business flow:** ${task.business.flow} — ${task.business.capability}`]),
    ...(task.risk === undefined
      ? []
      : [`- **Risk:** ${task.risk.impact}×${task.risk.probability} (${task.risk.areas.join(", ")})`]),
    `- **Run:** ${result.runId}`,
    ...(result.preflight === undefined
      ? []
      : [
          `- **Preflight:** ${result.preflight.passed ? "passed" : "failed"} — [log](${result.preflight.outputFile})`,
        ]),
    "",
    "## Attempts",
    "",
  ];
  for (const attempt of result.attempts) {
    lines.push(
      `- Attempt ${attempt.index}: ${attempt.passed ? "passed" : attempt.inconclusive ? "inconclusive" : "failed"} — [log](${attempt.outputFile})${attempt.evidence === undefined ? "" : ` · [evidence](#attempt-${attempt.index})`}`,
    );
  }
  if (result.mutation !== undefined) {
    lines.push(
      "",
      "## Mutation proof",
      "",
      `- **Status:** ${result.mutation.status}`,
      `- ${result.mutation.reason}`,
    );
    for (const attempt of result.mutation.attempts) {
      lines.push(
        `- Attempt ${attempt.index}: ${attempt.passed ? "passed" : attempt.inconclusive ? "inconclusive" : "failed"} — [log](${attempt.outputFile})`,
      );
    }
  }
  lines.push("", "## Evidence", "");
  for (const attempt of result.attempts) {
    const evidence = attempt.evidence;
    if (evidence === undefined) continue;
    lines.push(
      `### Attempt ${attempt.index}`,
      "",
      `- Channels: ${evidence.channels.join(", ")}; oracle reached=${evidence.oracleReached}; requests=${evidence.requestCount ?? "unknown"}; responses=${evidence.responses.length}; console events=${evidence.console.length}; page errors=${evidence.pageErrors.length}.`,
      ...(evidence.lastAction === undefined ? [] : [`- Last action: \`${evidence.lastAction}\``]),
      ...(evidence.failedCheck === undefined ? [] : [`- Failed check: \`${evidence.failedCheck}\``]),
    );
    const response = relevantResponse(attempt);
    if (response !== undefined) {
      const { method, url, status } = response.response;
      lines.push(
        "",
        `#### Attempt ${attempt.index} request ${response.index}`,
        "",
        `${method} ${url.split(/[?#]/, 1)[0]} → ${status}`,
      );
    }
    lines.push("");
  }
  lines.push("");
  return lines.join("\n");
}
