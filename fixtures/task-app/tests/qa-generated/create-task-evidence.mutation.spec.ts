import { test, expect } from "@playwright/test";

test.use({"baseURL":"http://127.0.0.1:3200"});

test.use({ serviceWorkers: "block" });

test("creates exactly one visible task [mutation]", async ({ page }, testInfo) => {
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
  });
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

    // mutation â€” Reject task creation at the API boundary
  await page.route("**/api/tasks", async route => { if (route.request().method() === "POST") await route.fulfill({ status: 500, contentType: "application/json", body: '{\"error\":\"mutated\"}' }); else await route.continue(); })

    const origin: string | undefined = "http://127.0.0.1:3200";
    const budget: number | undefined = undefined;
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
    await page.route("**/*", guard);
  // action:navigate — Open the task list
    qaEvidence.lastAction = "navigate";
  await page.goto("/")

  // action:fill-title — Enter a unique task title
    qaEvidence.lastAction = "fill-title";
  await page.getByLabel("Title").fill("Evidence task")

  // action:submit — Create the task
    qaEvidence.lastAction = "submit";
  await page.getByRole("button", { name: "Add" }).click()

    // oracle — Exactly one matching task is visible
    await checkOracle("assertion", async () => {
  await expect(page.getByText("Evidence task", { exact: true })).toHaveCount(1)
    });
    await checkOracle("text_visible:0", async () => { await expect(page.getByText("Evidence task", { exact: true })).toBeVisible(); });
    await checkOracle("network_request:1", async () => { expect(qaEvidence.responses.some(response => response.method === "POST" && new URL(response.url).pathname === "/api/tasks" && response.status === 201)).toBe(true); });
    await checkOracle("no_page_errors:2", async () => { expect(qaEvidence.pageErrors).toEqual([]); });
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
      // No cleanup actions declared.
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
