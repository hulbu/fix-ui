import { defineConfig } from "@playwright/test";
import { pickBrowser } from "./browser.mjs";

/**
 * One chromium project, one worker: every test starts a real fixui helper in
 * its own temp app and serves that app itself. Parallelism would buy seconds
 * and cost determinism.
 */
export default defineConfig({
  testDir: "./tests",
  // Builds packages/fixui/dist from source — a green run has to be about the
  // working tree, not a stale dist.
  globalSetup: "./global-setup.ts",
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  reporter: [["list"]],
  timeout: 30_000,
  expect: { timeout: 10_000 },
  use: {
    browserName: "chromium",
    channel: pickBrowser()?.channel,
    trace: "retain-on-failure",
  },
});
