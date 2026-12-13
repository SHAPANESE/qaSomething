import { test, expect } from "@playwright/test";

test("a single transient failure can be retried without duplicating a task", async ({ page }) => {
  await page.route(
    "**/api/tasks",
    (route) => route.fulfill({ status: 503, json: { ok: false, error: "Try again" } }),
    { times: 1 },
  );
  await page.goto("/");
  await page.getByLabel("Title").fill("One task after retry");
  const submit = page.getByRole("button", { name: "Add" });
  await submit.click();
  await expect(page.getByRole("status")).toHaveText("Try again");
  await expect(page.getByRole("listitem")).toHaveCount(0);
  const response = page.waitForResponse((item) => new URL(item.url()).pathname === "/api/tasks");
  await submit.click();
  expect((await response).status()).toBe(201);
  await expect(page.getByRole("listitem")).toHaveText(["One task after retry"]);
  await expect(page.getByRole("status")).toBeEmpty();
});
