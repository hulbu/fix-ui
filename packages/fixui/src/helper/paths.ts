import { appendFile, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

const IGNORE_LINE = ".fix-ui/";

/** Everything fix-ui keeps for an app lives under this directory. */
export function stateDir(appRoot: string): string {
  return join(appRoot, ".fix-ui");
}

/** Add `.fix-ui/` to the app's .gitignore. True if it wrote, false if already present. */
export async function ensureGitignore(appRoot: string): Promise<boolean> {
  const file = join(appRoot, ".gitignore");
  let current = "";
  try {
    current = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const present = current.split(/\r?\n/).some((line) => {
    const t = line.trim();
    return t === IGNORE_LINE || t === ".fix-ui" || t === "/.fix-ui/" || t === "/.fix-ui";
  });
  if (present) return false;
  if (current === "") await writeFile(file, `${IGNORE_LINE}\n`);
  else await appendFile(file, `${current.endsWith("\n") ? "" : "\n"}${IGNORE_LINE}\n`);
  return true;
}

async function hasDevScript(dir: string): Promise<boolean> {
  try {
    const pkg = JSON.parse(await readFile(join(dir, "package.json"), "utf8")) as { scripts?: Record<string, unknown> };
    return typeof pkg.scripts?.dev === "string";
  } catch {
    return false;
  }
}

/** `target` if given; else the nearest ancestor of `start` whose package.json has a dev script; else `start`. */
export async function findAppRoot(start: string, target?: string): Promise<string> {
  if (target !== undefined) return resolve(target);
  const from = resolve(start);
  for (let dir = from; ; dir = dirname(dir)) {
    if (await hasDevScript(dir)) return dir;
    if (dirname(dir) === dir) return from;
  }
}

