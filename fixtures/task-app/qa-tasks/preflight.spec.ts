import { test, expect } from "@playwright/test";

test("the task form is ready for a browser run", async ({ page }) => {
  const response = await page.goto("/");
  expect(response?.status()).toBe(200);
  await expect(page.getByRole("heading", { name: "Tasks" })).toBeVisible();
  await expect(page.getByLabel("Title")).toBeEditable();
  await expect(page.getByRole("button", { name: "Add" })).toBeEnabled();
});
