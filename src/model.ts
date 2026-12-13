import { anthropic } from "@ai-sdk/anthropic";
import { generateText, type ModelMessage } from "ai";
import { execa } from "execa";
import type { Message } from "./types.js";

/**
 * Thin, provider-agnostic model boundary. The loop only knows about this
 * interface, so swapping Claude for another backend is a one-file change —
 * the "model-agnostic" promise from the spec, kept honest.
 */
export interface Model {
  readonly id: string;
  generate(system: string, messages: Message[]): Promise<string>;
}

export class ModelProviderError extends Error {}

export function describeModelFailure(model: Model, error: unknown): string {
  return error instanceof ModelProviderError
    ? error.message
    : `Model ${model.id} could not respond. Check the provider connection and credentials.`;
}

/**
 * The prompt carries untrusted page and command output, and `claude -p` otherwise
 * inherits the user's tools, MCP servers and permission mode. Strip both so a
 * prompt injection cannot act through the inner CLI and bypass screenCommand.
 */
export const CLAUDE_CLI_ARGS = ["-p", "--output-format", "text", "--tools", "", "--strict-mcp-config"];

async function callClaude(prompt: string): Promise<string> {
  const result = await execa("claude", CLAUDE_CLI_ARGS, { input: prompt, reject: false, timeout: 300_000 });
  if (result.timedOut) throw new ModelProviderError("Claude Code timed out before returning a response.");
  if (result.exitCode !== 0) {
    throw new ModelProviderError(
      `Claude Code exited with ${result.exitCode ?? "no exit code"}. Check the CLI and its session.`,
    );
  }
  const text = String(result.stdout ?? "");
  if (!text.trim())
    throw new ModelProviderError("Claude Code returned an empty response. Check the CLI session.");
  return text;
}

/**
 * Subscription-backed model: shells out to the local Claude Code CLI (`claude -p`)
 * instead of the Anthropic API, so it needs NO ANTHROPIC_API_KEY — it uses the
 * user's Claude Code subscription. `claude -p` is stateless, so we pass the whole
 * conversation each turn and constrain it to emit only the next action.
 */
export function claudeCliModel(): Model {
  return {
    id: "claude-cli (subscription)",
    async generate(system, messages) {
      const convo = messages
        .filter((m) => m.role !== "system")
        .map((m) => `### ${m.role.toUpperCase()}\n${m.content}`)
        .join("\n\n");
      const prompt = [
        "You are a text generator inside another program. Read the INSTRUCTIONS and the CONVERSATION,",
        "then output ONLY the next single action — one ```bash block OR one ```done block — and nothing",
        "else. Never use tools; never execute anything yourself; just print the block.",
        "\n===== INSTRUCTIONS =====\n" + system,
        "\n===== CONVERSATION =====\n" + convo,
        "\n===== YOUR TURN (one action only) =====",
      ].join("\n");
      return callClaude(prompt);
    },
  };
}

/** Subscription-backed free-form model for structured planning rather than shell-agent actions. */
export function claudeCliTextModel(): Model {
  return {
    id: "claude-cli (subscription, structured text)",
    async generate(system, messages) {
      const convo = messages
        .filter((message) => message.role !== "system")
        .map((message) => `### ${message.role.toUpperCase()}\n${message.content}`)
        .join("\n\n");
      const prompt = [
        "You are a text generator inside another program.",
        "Follow the INSTRUCTIONS and return only the response requested by the conversation.",
        "Never use tools and never execute anything yourself.",
        "\n===== INSTRUCTIONS =====\n" + system,
        "\n===== CONVERSATION =====\n" + convo,
        "\n===== YOUR RESPONSE =====",
      ].join("\n");
      return callClaude(prompt);
    },
  };
}

export function createAnthropicModel(modelId: string): Model {
  const model = anthropic(modelId);
  return {
    id: modelId,
    async generate(system, messages) {
      const history: ModelMessage[] = messages
        .filter((m) => m.role !== "system")
        .map((m) => ({ role: m.role as "user" | "assistant", content: m.content }));
      const { text } = await generateText({ model, system, messages: history });
      return text;
    },
  };
}
