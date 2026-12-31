import { defineConfig } from "vitest/config";

/**
 * One package, two worlds — so two vitest projects rather than one.
 *
 * `src/core` and `src/page` are browser code and run in jsdom. `src/helper` is
 * the node CLI: its suites run the *built* `dist/fixui.mjs`, so the build runs
 * once in a global setup rather than in each suite's `beforeAll`.
 */
export default defineConfig({
  test: {
    projects: [
      {
        esbuild: { jsx: "automatic" },
        test: {
          name: "browser",
          include: ["src/core/**/*.test.ts", "src/page/**/*.test.ts"],
          environment: "jsdom",
        },
      },
      {
        test: {
          name: "helper",
          include: ["src/helper/**/*.test.ts"],
          environment: "node",
          globalSetup: ["./vitest.global-setup.ts"],
          testTimeout: 30_000,
        },
      },
    ],
  },
});
