import { describe, expect, it, vi } from "vitest";
import { CLAUDE_CLI_ARGS, claudeCliModel, claudeCliTextModel } from "./model.js";

const { execute } = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock("execa", () => ({ execa: execute }));

describe("CLAUDE_CLI_ARGS", () => {
  it("disables the inner CLI's tools and MCP servers", () => {
    expect(CLAUDE_CLI_ARGS).toEqual(expect.arrayContaining(["--strict-mcp-config"]));
    expect(CLAUDE_CLI_ARGS[CLAUDE_CLI_ARGS.indexOf("--tools") + 1]).toBe("");
  });
});

it("treats a provider exit as an error even when the process printed an action", async () => {
  execute.mockResolvedValue({
    exitCode: 17,
    stdout: "untrusted partial response",
    stderr: "private diagnostics",
  });
  for (const model of [claudeCliModel(), claudeCliTextModel()]) {
    await expect(model.generate("system", [])).rejects.toThrow("Claude Code exited with 17");
  }
});
