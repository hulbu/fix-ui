/**
 * The helper suites run the bundled `dist/fixui.mjs` and `dist/page.js`, so the
 * bundle is built once here rather than in each suite's `beforeAll` — parallel
 * writers to one `dist/` can hand a spawned node a half-written file. A failing
 * build fails the whole run.
 */
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const packageDir = fileURLToPath(new URL(".", import.meta.url));

export async function setup(): Promise<void> {
  await execFileAsync(process.execPath, ["build.mjs"], { cwd: packageDir });
}
