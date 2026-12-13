import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: ".",
  testMatch: ["tests/**/*.spec.ts", "qa-tasks/*.spec.ts"],
  testIgnore: "**/.qa-agent/**",
  timeout: 15_000,
  fullyParallel: true,
  use: { baseURL: "http://localhost:3200" },
  webServer: {
    command: "node server.mjs",
    url: "http://localhost:3200",
    reuseExistingServer: true,
    timeout: 20_000,
  },
});
