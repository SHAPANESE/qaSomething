import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execa } from "execa";
import { loadProjectConfig } from "../src/projectConfig.js";
import { createSandbox, runSandboxed } from "../src/sandbox.js";
import { runTask } from "../src/task/runner.js";
import { loadTask } from "../src/task/schema.js";
import { playwrightRunner } from "../src/verify.js";

const fixture = path.resolve("fixtures/task-app");
const task = await loadTask(path.join(fixture, "qa-tasks/create-task-evidence.json"));
const preflightSpec = (await loadProjectConfig(fixture))?.preflightSpec;
if (preflightSpec === undefined) throw new Error("Fixture preflight is not configured.");
const sandbox = await createSandbox(fixture, undefined, [preflightSpec]);
const check = await runSandboxed(
  sandbox,
  "node",
  [
    "-e",
    `const { networkInterfaces } = require("node:os");
     const { writeFileSync } = require("node:fs");
     if (Object.values(networkInterfaces()).flat().some(address => !address.internal)) process.exit(1);
     try { writeFileSync("server.mjs", ""); process.exit(2); } catch (error) {
       if (error.code !== "EROFS" && error.code !== "EACCES") throw error;
     }`,
  ],
  30_000,
);
if (check.exitCode !== 0) throw new Error(`Sandbox isolation check failed: ${check.stderr}`);
const result = await runTask({
  repoPath: sandbox.repoPath,
  task,
  runner: playwrightRunner(sandbox.repoPath, 60_000, undefined, sandbox),
  preflightSpec,
});
if (result.status !== "passed") {
  const reportDir = path.join(sandbox.repoPath, result.artifactsDir);
  const logs = [
    ...(result.preflight?.passed === false ? [result.preflight.outputFile] : []),
    ...result.attempts.map((attempt) => attempt.outputFile),
    ...(result.mutation?.attempts.map((attempt) => attempt.outputFile) ?? []),
  ];
  for (const file of logs) {
    console.error(`${file}:\n${await readFile(path.join(reportDir, file), "utf8")}`);
  }
  throw new Error(`${result.reason} See ${reportDir}.`);
}
console.log(`Isolated browser fixture verified in ${sandbox.repoPath}.`);

// Drive the built CLI and its approval prompts with deterministic model text.
const cli = path.resolve("dist/index.js");
const bin = await mkdtemp(path.join(os.tmpdir(), "qa-cli-smoke-"));
const fake = String.raw`#!/usr/bin/env node
const { existsSync, readFileSync } = require("node:fs");
const path = require("node:path");
const prompt = readFileSync(0, "utf8");
const probe = /Write exploratory probes under (\.qa-agent\/task-work\/[\w/-]+)\/\./.exec(prompt)?.[1];
if (!probe) process.exit(1);
const sequence = probe + "/sequence.json";
const fence = String.fromCharCode(96).repeat(3);
if (existsSync(path.join(process.env.QA_SMOKE_REPO, sequence))) {
  console.log(fence + "done\nFixture sequence ready\n" + fence);
} else {
  console.log(fence + "bash\ncp qa-tasks/create-task.sequence.json " + sequence + "\n" + fence);
}
`;
await writeFile(path.join(bin, "claude"), fake, { mode: 0o755 });
if (process.platform === "win32") await writeFile(path.join(bin, "claude.cmd"), '@node "%~dp0claude" %*\r\n');
const env = { PATH: bin + path.delimiter + process.env["PATH"], QA_SMOKE_REPO: sandbox.repoPath };
const opts = ["--repo", sandbox.repoPath, "--subscription", "--supervised", "--reviewer", "CLI smoke"];
const explore = await execa(
  process.execPath,
  [cli, "task", "explore", ...opts, "--file", "qa-tasks/create-task-evidence.json", "--json"],
  { env, reject: false, timeout: 90_000 },
);
if (explore.exitCode !== 2)
  throw new Error(`The CLI did not pause for command approval: ${explore.stderr}\n${explore.stdout}`);
const paused = JSON.parse(explore.stdout) as {
  paused: boolean;
  workspaceDir: string;
  approvalLogFile: string;
};
if (!paused.paused) throw new Error("Exploration did not return a paused workspace.");
const resumed = execa(
  process.execPath,
  [cli, "task", "resume", ...opts, "--file", `${paused.workspaceDir}/task.json`],
  {
    env,
    stdin: "pipe",
    stdout: "pipe",
    reject: false,
    timeout: 180_000,
  },
);
const approvalPrompt = "or [p]ause? ";
let output = "";
resumed.stdout?.on("data", (chunk: Buffer) => {
  output += chunk.toString();
  let cursor = output.indexOf(approvalPrompt);
  while (cursor !== -1) {
    resumed.stdin?.write("a\n");
    output = output.slice(cursor + approvalPrompt.length);
    cursor = output.indexOf(approvalPrompt);
  }
});
const resumeResult = await resumed;
if (resumeResult.exitCode !== 0 || !resumeResult.stdout.includes("(verified)")) {
  throw new Error(`CLI resume did not verify the task: ${resumeResult.stderr}\n${resumeResult.stdout}`);
}
const approvals = JSON.parse(await readFile(path.join(sandbox.repoPath, paused.approvalLogFile), "utf8")) as {
  decisions: Array<{ kind: string; outcome: string }>;
};
for (const decision of [
  { kind: "command", outcome: "pause" },
  { kind: "sequence", outcome: "approve" },
]) {
  if (
    !approvals.decisions.some((entry) => entry.kind === decision.kind && entry.outcome === decision.outcome)
  ) {
    throw new Error(`Resume did not retain the ${decision.kind} ${decision.outcome} decision.`);
  }
}
console.log("CLI explore paused and resumed with its original approval history.");
