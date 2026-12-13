import { access, mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createProjectAgents } from "./agents.js";

describe("createProjectAgents", () => {
  it("writes matching local roles in both native formats and preserves an existing profile", async () => {
    const repoPath = await mkdtemp(path.join(os.tmpdir(), "qa-project-agents-"));
    const files = await createProjectAgents({ repoPath, format: "both" });
    expect(files.map(({ file }) => file)).toEqual([
      ".claude/agents/qa-planner.md",
      ".claude/agents/qa-explorer.md",
      ".claude/agents/qa-verifier.md",
      ".codex/agents/qa-planner.toml",
      ".codex/agents/qa-explorer.toml",
      ".codex/agents/qa-verifier.toml",
    ]);
    expect(files.every(({ status }) => status === "created")).toBe(true);
    const claude = await readFile(path.join(repoPath, files[1]!.file), "utf8");
    const codex = await readFile(path.join(repoPath, files[4]!.file), "utf8");
    expect(claude).toContain("name: qa-explorer\n");
    expect(codex).toContain('name = "qa-explorer"\n');
    expect(claude).toContain("--supervised");
    expect(codex).toContain("--supervised");
    expect(codex).not.toContain(".claude/");
    const custom = path.join(repoPath, files[1]!.file);
    await writeFile(custom, "My QA explorer");
    expect(
      (await createProjectAgents({ repoPath, format: "both" })).every(({ status }) => status === "exists"),
    ).toBe(true);
    expect(await readFile(custom, "utf8")).toBe("My QA explorer");
  });

  it("creates a named specialist from a local brief without embedding its contents", async () => {
    const repoPath = await mkdtemp(path.join(os.tmpdir(), "qa-project-agents-"));
    await mkdir(path.join(repoPath, "qa docs"));
    await writeFile(path.join(repoPath, "qa docs", "permissions.md"), "Project-only QA criteria");
    const [profile] = await createProjectAgents({
      repoPath,
      format: "codex",
      role: "verifier",
      name: "qa-permissions",
      brief: "qa docs/permissions.md",
    });
    expect(profile).toEqual({ file: ".codex/agents/qa-permissions.toml", status: "created" });
    const text = await readFile(path.join(repoPath, profile!.file), "utf8");
    expect(text).toContain("qa docs/permissions.md");
    expect(text).toContain("qa-agent task run");
    expect(text).not.toContain("Project-only QA criteria");
  });

  it("keeps a project profile from writing through a linked directory", async () => {
    const repoPath = await mkdtemp(path.join(os.tmpdir(), "qa-project-agents-"));
    const outside = await mkdtemp(path.join(os.tmpdir(), "qa-other-project-"));
    await symlink(outside, path.join(repoPath, ".claude"), process.platform === "win32" ? "junction" : "dir");
    await expect(createProjectAgents({ repoPath, format: "claude" })).rejects.toThrow(
      "must be a real directory",
    );
    await expect(access(path.join(outside, "agents"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});
