/**
 * Which Chromium the suite drives, decided once for the runner and the config.
 *
 * Playwright's own download first. Without it, the system Chrome (the `chrome`
 * channel) when one is installed: a machine with Chrome but no Playwright
 * download can still run the suite instead of skipping it.
 * `FIXUI_E2E_CHANNEL=chrome` (or `chromium`) forces the choice.
 */
import { existsSync } from "node:fs";
import { chromium } from "@playwright/test";

const SYSTEM_CHROME = {
  darwin: ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"],
  linux: ["/opt/google/chrome/chrome"],
  win32: [`${process.env.PROGRAMFILES ?? "C:\\Program Files"}\\Google\\Chrome\\Application\\chrome.exe`],
};

function bundledChromium() {
  try {
    const exe = chromium.executablePath();
    return Boolean(exe) && existsSync(exe);
  } catch {
    return false; // a Playwright that refuses to guess
  }
}

/** `{ channel }` for the config, or `null` when there is no browser to run. */
export function pickBrowser() {
  const forced = process.env.FIXUI_E2E_CHANNEL;
  if (forced === "chrome") return { channel: "chrome" };
  if (forced === "chromium") return { channel: undefined };
  if (bundledChromium()) return { channel: undefined };
  if ((SYSTEM_CHROME[process.platform] ?? []).some((p) => existsSync(p))) return { channel: "chrome" };
  return null;
}
