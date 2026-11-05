/**
 * `pnpm test` for the e2e package.
 *
 * Playwright ships no browser and no install script, so on a fresh clone
 * without Chrome there is nothing to run. Then this says exactly what to type
 * and exits 0 — failing on a missing download would make `pnpm -r test`
 * useless as a first command. CI installs the browser, and with it this is the
 * real gate.
 */
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { pickBrowser } from "./browser.mjs";

const require = createRequire(import.meta.url);

if (!pickBrowser()) {
  console.log(
    "e2e: skipped — no Chromium is downloaded for Playwright and no Chrome is installed.\n" +
      "     Install it once, then run this suite:\n" +
      "       pnpm --filter e2e exec playwright install chromium\n" +
      "       pnpm --filter e2e test",
  );
  process.exit(0);
}

const result = spawnSync(
  process.execPath,
  [require.resolve("@playwright/test/cli"), "test", ...process.argv.slice(2)],
  { stdio: "inherit" },
);
process.exit(result.status ?? 1);
