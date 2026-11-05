import { appendFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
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

const pointerFile = (dir: string): string => join(stateDir(dir), "target");

/**
 * Remember that `--target` sent commands run from `dir` to `appRoot`, so the
 * follow-up commands (poll, status, stop, …) find the app without it.
 */
export async function rememberTarget(dir: string, appRoot: string): Promise<void> {
  await mkdir(stateDir(dir), { recursive: true });
  await writeFile(pointerFile(dir), `${appRoot}\n`);
  await ensureGitignore(dir);
}

/** The app root a `.fix-ui/target` in `dir` points at, if it names an existing directory. */
async function rememberedTarget(dir: string): Promise<string | undefined> {
  let target: string;
  try {
    target = (await readFile(pointerFile(dir), "utf8")).trim();
  } catch {
    return undefined;
  }
  if (target === "") return undefined;
  const isDir = await stat(target).then((s) => s.isDirectory(), () => false);
  return isDir ? target : undefined;
}

/**
 * `target` if given. Otherwise walk up from `start`; at each level a remembered
 * `--target` wins, then a package.json with a dev script. Neither anywhere: `start`.
 */
export async function findAppRoot(start: string, target?: string): Promise<string> {
  if (target !== undefined) return resolve(start, target);
  const from = resolve(start);
  for (let dir = from; ; dir = dirname(dir)) {
    const remembered = await rememberedTarget(dir);
    if (remembered !== undefined) return remembered;
    if (await hasDevScript(dir)) return dir;
    if (dirname(dir) === dir) return from;
  }
}

