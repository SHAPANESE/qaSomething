import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { TestRunner } from "../verify.js";
import { resolveTaskSpec } from "./schema.js";

export interface PreflightResult {
  spec: string;
  passed: boolean;
  durationMs: number;
  outputFile: "preflight.log";
}

export async function runPreflight(
  repoPath: string,
  spec: string,
  runner: TestRunner,
  artifactsDir: string,
): Promise<PreflightResult> {
  const started = performance.now();
  const outputFile = "preflight.log";
  const run = await Promise.resolve()
    .then(() => {
      if (path.isAbsolute(spec)) throw new Error("preflightSpec must be repo-relative.");
      return runner(resolveTaskSpec(repoPath, spec));
    })
    .catch((error: unknown) => ({ passed: false, inconclusive: true, output: String(error) }));
  await writeFile(path.join(artifactsDir, outputFile), run.output, "utf8");
  return {
    spec,
    passed: run.passed && run.inconclusive !== true,
    durationMs: performance.now() - started,
    outputFile,
  };
}
