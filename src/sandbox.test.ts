import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSandbox, existingSandbox, runSandboxed } from "./sandbox.js";

const { execute } = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock("execa", () => ({ execa: execute }));

afterEach(() => {
  vi.unstubAllEnvs();
  execute.mockReset();
});

describe("isolated execution", () => {
  it("requires a local Docker image and never falls back to host execution", async () => {
    vi.stubEnv("QA_AGENT_SANDBOX_IMAGE", "");
    await expect(createSandbox("unused")).rejects.toThrow("QA_AGENT_SANDBOX_IMAGE");
    expect(execute).not.toHaveBeenCalled();
    vi.stubEnv("QA_AGENT_SANDBOX_IMAGE", "qa-agent-ci");
    execute.mockRejectedValueOnce(new Error("Docker not available"));
    await expect(createSandbox("unused")).rejects.toThrow("Exploration did not run");
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("copies tracked regular files and only the explicitly selected test session", async () => {
    vi.stubEnv("QA_AGENT_SANDBOX_IMAGE", "qa-agent-ci");
    execute.mockResolvedValueOnce({}).mockResolvedValueOnce({ stdout: "server.mjs\0.env\0deleted.txt\0" });
    const repo = await mkdtemp(path.join(os.tmpdir(), "qa-sandbox-test-"));
    await mkdir(path.join(repo, ".qa-agent", "auth"), { recursive: true });
    await writeFile(path.join(repo, "server.mjs"), "tracked");
    await writeFile(path.join(repo, ".env"), "fake setting");
    await writeFile(path.join(repo, "untracked.txt"), "not selected");
    const auth = ".qa-agent/auth/test-session.json";
    await writeFile(path.join(repo, auth), "{}");
    const sandbox = await createSandbox(repo, auth);
    expect(await existingSandbox(sandbox.repoPath)).toEqual(sandbox);
    expect(await existingSandbox(repo)).toBeUndefined();
    expect(await readFile(path.join(sandbox.repoPath, "server.mjs"), "utf8")).toBe("tracked");
    expect(await readFile(path.join(sandbox.repoPath, auth), "utf8")).toBe("{}");
    await expect(readFile(path.join(sandbox.repoPath, ".env"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(path.join(sandbox.repoPath, "untracked.txt"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("runs with no external network and a read-only source bind, and cleans up the container", async () => {
    const repoPath = await mkdtemp(path.join(os.tmpdir(), "qa-sandbox-test-"));
    execute.mockResolvedValue({ exitCode: 0 });
    const sandbox = { repoPath, image: "qa-agent-ci" };
    await expect(runSandboxed(sandbox, "node", [], 1_000, ["../other"])).rejects.toThrow("inside");
    await expect(runSandboxed(sandbox, "node", [], 1_000, [".qa-agent/auth"])).rejects.toThrow("credentials");
    expect(execute).not.toHaveBeenCalled();
    await runSandboxed(sandbox, "bash", ["-c", "pwd"], 1_000, ["tests"]);
    const [program, args] = execute.mock.calls[0]!;
    expect(program).toBe("docker");
    expect(args).toContain("--network=none");
    const ownership = `uid=${process.getuid?.() ?? 1000},gid=${process.getgid?.() ?? 1000},mode=0755`;
    expect(args).toContain(`/workspace/node_modules:exec,${ownership}`);
    expect(args).toContain(`/workspace/test-results:${ownership}`);
    expect(args).toContain(`type=bind,source=${repoPath},target=/workspace,readonly`);
    expect(args).toContain(`type=bind,source=${path.join(repoPath, "tests")},target=/workspace/tests`);
    expect(args.slice(-3)).toEqual(["bash", "-c", "pwd"]);
    expect(execute.mock.calls[1]?.[1]).toEqual(["rm", "-f", args[args.indexOf("--name") + 1]]);
  });
});
