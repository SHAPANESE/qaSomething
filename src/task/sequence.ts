import { readFile } from "node:fs/promises";
import { z } from "zod";
import type { OracleCheck } from "./schema.js";

const codeBlock = z
  .string()
  .min(1)
  .refine((value) => !value.includes("```"), "Code must not contain fences.");

export const semanticActionSchema = z.object({
  id: z
    .string()
    .min(1)
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/),
  intent: z.string().min(1),
  code: codeBlock,
  required: z.boolean().default(false),
  risk: z
    .enum([
      "read",
      "create_test_data",
      "modify_test_data",
      "delete_test_data",
      "external_message",
      "payment",
      "user_admin",
    ])
    .default("read"),
});

export const mutationSchema = z.object({
  intent: z.string().min(1),
  /** Runs before the semantic actions only in the generated mutation spec. */
  code: codeBlock,
  risk: semanticActionSchema.shape.risk,
});

export const taskSequenceSchema = z.object({
  version: z.literal(1),
  taskId: z.string().min(1),
  title: z.string().min(1),
  actions: z.array(semanticActionSchema).min(1),
  assertion: z.object({
    intent: z.string().min(1),
    code: codeBlock,
  }),
  /** Best-effort teardown after evidence capture, even when the oracle fails. */
  cleanup: z.array(semanticActionSchema).default([]),
  // Optional for backwards-compatible manual `task compile`; `task explore`
  // requires it before accepting a passing generated test.
  mutation: mutationSchema.optional(),
});

export type SemanticAction = z.infer<typeof semanticActionSchema>;
export type TaskMutation = z.infer<typeof mutationSchema>;
export type TaskSequence = z.infer<typeof taskSequenceSchema>;

export async function loadTaskSequence(file: string): Promise<TaskSequence> {
  let input: unknown;
  try {
    input = JSON.parse(await readFile(file, "utf8"));
  } catch {
    throw new Error(`Sequence file is not valid JSON: ${file}`);
  }
  const sequence = taskSequenceSchema.parse(input);
  const ids = [...sequence.actions, ...sequence.cleanup].map((action) => action.id);
  if (new Set(ids).size !== ids.length) throw new Error(`Sequence action ids must be unique: ${file}`);
  return sequence;
}

function indent(code: string): string {
  return code
    .trim()
    .split("\n")
    .map((line) => `  ${line}`)
    .join("\n");
}

/** Compile the semantic sequence into the only Playwright artifact that is verified. */
export function compileSequence(
  sequence: TaskSequence,
  options: {
    baseUrl?: string;
    storageState?: string;
    oracleChecks?: OracleCheck[];
    maxRequests?: number;
  } = {},
  mutation = false,
): string {
  const actions = sequence.actions
    .map(
      (action) =>
        `  // action:${action.id} — ${action.intent}\n    qaEvidence.lastAction = ${JSON.stringify(action.id)};\n${indent(action.code)}`,
    )
    .join("\n\n");
  const cleanup = (sequence.cleanup ?? [])
    .map((action) => `    // cleanup:${action.id} â€” ${action.intent}\n${indent(action.code)}`)
    .join("\n\n");
  const useOptions = {
    ...(options.baseUrl === undefined ? {} : { baseURL: options.baseUrl }),
    ...(options.storageState === undefined ? {} : { storageState: options.storageState }),
  };
  const useLine = Object.keys(useOptions).length > 0 ? `\ntest.use(${JSON.stringify(useOptions)});\n` : "";
  if (mutation && sequence.mutation === undefined) {
    throw new Error("A mutation spec requires sequence.mutation.");
  }
  const mutationSetup = mutation
    ? `\n    // mutation â€” ${sequence.mutation!.intent}\n${indent(sequence.mutation!.code)}\n`
    : "";
  const title = mutation ? `${sequence.title} [mutation]` : sequence.title;
  const guarded = options.baseUrl !== undefined || options.maxRequests !== undefined;
  const targetOrigin =
    options.baseUrl === undefined ? "undefined" : JSON.stringify(new URL(options.baseUrl).origin);
  const structuredChecks = (options.oracleChecks ?? [])
    .map((check, index) => {
      const checked = (statement: string) =>
        `    await checkOracle(${JSON.stringify(`${check.kind}:${index}`)}, async () => { ${statement} });`;
      if (check.kind === "url_matches")
        return checked(`await expect(page).toHaveURL(new RegExp(${JSON.stringify(check.pattern)}));`);
      if (check.kind === "text_visible")
        return checked(
          `await expect(page.getByText(${JSON.stringify(check.text)}, { exact: ${check.exact} })).toBeVisible();`,
        );
      if (check.kind === "input_value")
        return checked(
          `await expect(page.locator(${JSON.stringify(check.selector)})).toHaveValue(${JSON.stringify(check.value)});`,
        );
      if (check.kind === "visual_snapshot")
        return checked(
          `await expect(page).toHaveScreenshot(${JSON.stringify(check.name)}, { maxDiffPixels: ${check.maxDiffPixels} });`,
        );
      if (check.kind === "network_request")
        return checked(
          `expect(qaEvidence.responses.some(response => response.method === ${JSON.stringify(check.method)} && new URL(response.url).pathname === ${JSON.stringify(check.path)} && response.status === ${check.status})).toBe(true);`,
        );
      return checked("expect(qaEvidence.pageErrors).toEqual([]);");
    })
    .join("\n");
  return `import { test, expect } from "@playwright/test";
${useLine}
${guarded ? 'test.use({ serviceWorkers: "block" });' : ""}

test(${JSON.stringify(title)}, async ({ page }, testInfo) => {
  const qaEvidence = {
    channels: ["ui", "network", "console"] as Array<"ui" | "network" | "console" | "screenshot">,
    oracleReached: false,
    oracleStatus: "not_reached" as "not_reached" | "passed" | "failed" | "error",
    failedCheck: undefined as string | undefined,
    lastAction: undefined as string | undefined,
    networkBlocked: false,
    responses: [] as Array<{ method: string; url: string; status: number; actionId?: string }>,
    console: [] as Array<{ type: string; text: string }>,
    pageErrors: [] as string[],
    cleanupErrors: [] as string[],
    requestCount: 0,
    finalUrl: undefined as string | undefined,
    pageTitle: undefined as string | undefined,
  };
  const requestActions = new WeakMap<import("@playwright/test").Request, string>();
  let captureActionRequests = true;
  page.on("request", request => {
    if (captureActionRequests && qaEvidence.lastAction !== undefined) requestActions.set(request, qaEvidence.lastAction);
${guarded ? "" : "    qaEvidence.requestCount++;\n"}  });
  page.on("response", response => {
    const actionId = requestActions.get(response.request());
    qaEvidence.responses.push({ method: response.request().method(), url: response.url(), status: response.status(), ...(actionId === undefined ? {} : { actionId }) });
  });
  page.on("console", message => {
    if (["error", "warning"].includes(message.type())) qaEvidence.console.push({ type: message.type(), text: message.text() });
  });
  page.on("pageerror", error => qaEvidence.pageErrors.push(error.message));
  const checkOracle = async (id: string, check: () => Promise<void>) => {
    qaEvidence.oracleReached = true;
    try {
      await check();
    } catch (error) {
      qaEvidence.oracleStatus = error instanceof Error && "matcherResult" in error ? "failed" : "error";
      qaEvidence.failedCheck = id;
      throw error;
    }
  };
  try {
${mutationSetup}
${
  guarded
    ? `    const origin: string | undefined = ${targetOrigin};
    const budget: number | undefined = ${options.maxRequests ?? "undefined"};
    const context = page.context();
    const seen = new WeakSet<import("@playwright/test").Request>();
    const guard = async (route: import("@playwright/test").Route) => {
      const request = route.request();
      if (seen.has(request)) return route.fallback();
      seen.add(request);
      const url = new URL(request.url());
      if ((origin !== undefined && url.origin !== origin) ||
          (budget !== undefined && qaEvidence.requestCount >= budget)) {
        qaEvidence.networkBlocked = true;
        await route.abort("blockedbyclient");
        return;
      }
      qaEvidence.requestCount++;
      await route.fallback();
    };
    await context.route("**/*", guard);
    await page.route("**/*", guard);`
    : ""
}
${actions}

    // oracle — ${sequence.assertion.intent}
    await checkOracle("assertion", async () => {
${indent(sequence.assertion.code)}
    });
${structuredChecks}
    qaEvidence.oracleStatus = "passed";
  } finally {
    qaEvidence.finalUrl = page.url();
    qaEvidence.pageTitle = await page.title().catch(() => undefined);
    const screenshot = await page.screenshot({ fullPage: true }).catch(() => undefined);
    if (screenshot !== undefined) {
      qaEvidence.channels.push("screenshot");
      await testInfo.attach("qa-final-page", { body: screenshot, contentType: "image/png" });
    }
    let cleanupError: unknown;
    captureActionRequests = false;
    try {
${cleanup || "      // No cleanup actions declared."}
    } catch (error) {
      cleanupError = error;
      qaEvidence.cleanupErrors.push(error instanceof Error ? error.message : String(error));
    }
    console.log("__QA_EVIDENCE__" + JSON.stringify(qaEvidence));
    await testInfo.attach("qa-evidence", { body: JSON.stringify(qaEvidence, null, 2), contentType: "application/json" });
    if (cleanupError !== undefined && qaEvidence.oracleStatus === "passed") throw cleanupError;
    if (qaEvidence.networkBlocked && qaEvidence.oracleStatus === "passed") throw new Error("Browser request blocked by task policy");
  }
});
`;
}
