import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

/**
 * Build `packages/fixui/dist` (the `fixui.mjs` CLI every test runs and the
 * `page.js` its helper serves) once, from the working tree — otherwise a green
 * run says nothing about the code under test. `pnpm --filter` from the repo
 * root, so this works however the suite was invoked.
 */
const run = promisify(execFile);
const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

export default async function globalSetup(): Promise<void> {
  await run("pnpm", ["--filter", "fixui", "build"], { cwd: repoRoot });
}
