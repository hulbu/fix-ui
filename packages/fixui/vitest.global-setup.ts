/**
 * The bridge suites spawn the *built* `dist/bridge/cli.js`, and the helper
 * suites run the bundled `dist/fixui.mjs` and `dist/page.js`, so both builds
 * run once here rather than in each suite's `beforeAll` — parallel writers to
 * one `dist/` can hand a spawned node a half-written file. They run in series.
 * A failing build fails the whole run.
 */
import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const packageDir = fileURLToPath(new URL(".", import.meta.url));

export async function setup(): Promise<void> {
  await execFileAsync(
    path.join(packageDir, "node_modules", ".bin", "tsc"),
    ["-p", "tsconfig.node.json"],
    { cwd: packageDir },
  );
  await execFileAsync(process.execPath, ["build.mjs"], { cwd: packageDir });
}
