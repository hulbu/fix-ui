import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test as base, type Page } from "@playwright/test";

/**
 * The shared vocabulary of the suite: a per-test app driven by the real
 * `fixui` CLI, the picker's own selectors, and the flows every spec repeats.
 * Anything a spec asserts stays in the spec.
 *
 * Each test gets a throwaway copy of `fixtures/app/` (a `package.json` with a
 * `dev` script and an `index.html` with `</body>`), runs the built
 * `packages/fixui/dist/fixui.mjs` in it exactly as an agent would — cwd is the
 * app — and serves that directory over loopback HTTP, so the browser loads the
 * index.html the CLI injected. Teardown always runs `fixui stop`: no helper
 * outlives its test, pass or fail.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(here, "..", "fixtures");
const repoRoot = path.join(here, "..", "..");
export const CLI = path.join(repoRoot, "packages", "fixui", "dist", "fixui.mjs");

/** Core stamps its UI with `data-uifb-*` attributes; these are the handles. */
export const CHIP = "[data-uifb-chip]";
export const PANEL = "[data-uifb-panel]";
export const PICK = "[data-uifb-pick]";
export const POP = "[data-uifb-pop]";
export const NOTE = "[data-uifb-pop] textarea";
export const SAVE = "[data-uifb-save]";
export const BOX = "[data-uifb-box]";
export const TOAST = "[data-uifb-toast]";
/** Hands the unsent notes to the helper. */
export const SEND = "[data-uifb-send]";
/** "Stop" in live mode, "Turn off" in collect mode. */
export const STOP = "[data-uifb-stop]";
/** The helper's account of the agent's side, inside the panel. */
export const STATUS = "[data-uifb-status]";
/** Fold the panel to its header bar. */
export const MINIMIZE = "[data-uifb-min]";
/** The note count on the chip. Absent entirely when the inbox is empty. */
export const BADGE = "[data-uifb-badge]";
/** The per-note delete button — one per row in the panel. */
export const DEL = "[data-uifb-del]";
/** The per-note copy button, beside it: selector and note onto the clipboard. */
export const COPY = "[data-uifb-copy]";
/** The chip's glyph, in its own element so the armed pulse can target it. */
export const GLYPH = "[data-uifb-glyph]";
/** The panel's header bar, and the dotted grip that says it can be dragged. */
export const HEAD = "[data-uifb-head]";
export const GRIP = "[data-uifb-grip]";
/** Any mark the picker draws for itself — an inline SVG path, never a glyph. */
export const MARK = "[data-uifb-mark]";

export type Json = Record<string, any>;

/** The one JSON object a `fixui` command prints, plus when the process exited. */
export interface CliResult {
  json: Json;
  exitCode: number;
  /** `Date.now()` when the process exited. */
  at: number;
}

/** Run `fixui <args>` with the app as cwd; resolves when the process exits. */
export function runCli(cwd: string, args: string[]): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      const at = Date.now();
      try {
        resolve({ json: JSON.parse(stdout) as Json, exitCode: code ?? -1, at });
      } catch {
        reject(new Error(`fixui ${args.join(" ")} printed no JSON (exit ${code}):\n${stdout}\n${stderr}`));
      }
    });
  });
}

export interface App {
  /** The temp app root — the CLI's cwd and the static server's root. */
  readonly dir: string;
  /** `index.html` on the static server. */
  readonly url: string;
  /** `index.html` as it was before any `fixui` command touched it. */
  readonly original: Buffer;
  /** `fixui <args>` in this app. */
  cli(...args: string[]): Promise<CliResult>;
  /** The app's `index.html`, as it is on disk now. */
  index(): Promise<Buffer>;
}

/** Static files from `root`, loopback only, never cached. */
async function serveDir(root: string): Promise<{ url: string; server: Server }> {
  const types: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
  };
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    const rel = pathname === "/" ? "index.html" : path.normalize(pathname).replace(/^([/\\]|\.\.[/\\])+/, "");
    const file = path.join(root, rel);
    if (!file.startsWith(root)) {
      res.writeHead(403).end("forbidden");
      return;
    }
    readFile(file).then(
      (body) => {
        res.writeHead(200, {
          "content-type": types[path.extname(file)] ?? "application/octet-stream",
          "cache-control": "no-store",
        });
        res.end(body);
      },
      () => res.writeHead(404).end(`nothing at ${pathname}`),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, server };
}

export const test = base.extend<{ appHtml: string; app: App }>({
  /** Which fixture page becomes the app's `index.html`. */
  appHtml: ["app/index.html", { option: true }],
  app: async ({ appHtml }, use) => {
    const dir = await mkdtemp(path.join(tmpdir(), "fixui-e2e-"));
    await copyFile(path.join(fixtures, "app", "package.json"), path.join(dir, "package.json"));
    await copyFile(path.join(fixtures, appHtml), path.join(dir, "index.html"));
    const original = await readFile(path.join(dir, "index.html"));
    const { url, server } = await serveDir(dir);
    const app: App = {
      dir,
      url: `${url}/index.html`,
      original,
      cli: (...args) => runCli(dir, args),
      index: () => readFile(path.join(dir, "index.html")),
    };
    try {
      await use(app);
    } finally {
      await runCli(dir, ["stop"]).catch(() => undefined);
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  },
});

export { expect } from "@playwright/test";

/** `fixui open` (collect) or `fixui live`, asserting the picker went in. */
export async function startHelper(app: App, command: "open" | "live"): Promise<Json> {
  const { json } = await app.cli(command);
  expect(json).toMatchObject({ ok: true, injectedInto: ["index.html"] });
  return json;
}

/**
 * Load the app and wait until the picker's status stream is connected — the
 * stream's first message is what tells the page its mode, so nothing a spec
 * does before then is in a known state.
 */
export async function openApp(page: Page, app: App): Promise<void> {
  const connected = page.waitForResponse((res) => res.url().includes("/events"));
  await page.goto(app.url);
  await connected;
  await expect(page.locator(CHIP)).toBeVisible();
}

/** The user's route into picking: chip → notes panel → "Pick an element". */
export async function armPicker(page: Page): Promise<void> {
  await page.locator(CHIP).click();
  await page.locator(PICK).click();
}

/**
 * Pick `selector` and save `note` — the whole point of the product.
 *
 * Waits for the "Saved" toast, which is the only signal that the POST came
 * back `ok` ("fix-ui unreachable — queued" is what broken wiring produces, and
 * it fails this wait).
 */
export async function pickAndNote(page: Page, selector: string, note: string): Promise<void> {
  await page.locator(selector).click();
  await expect(page.locator(POP)).toBeVisible();
  await page.locator(NOTE).fill(note);
  await page.locator(SAVE).click();
  await expect(page.locator(POP)).toHaveCount(0);
  // `.last()`: toasts stack for a couple of seconds.
  await expect(page.locator(TOAST).filter({ hasText: "Saved" }).last()).toBeVisible();
}
