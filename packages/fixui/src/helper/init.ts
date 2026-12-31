/**
 * `fixui init`: install the `/fix` skill into a project.
 *
 * The bundle that runs this (`dist/fixui.mjs`) sits beside `page.js`, and the
 * skill source sits at `../skills/fix` from there, both in the repo and in the
 * npm tarball. Everything init writes is ours, so it overwrites freely; what it
 * finds of older fix-ui versions in the app's own files it only reports.
 */
import { constants } from "node:fs";
import { access, copyFile, cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureGitignore } from "./paths.js";

export interface InitOptions {
  project: string;
  /** Defaults to `~/.codex`; the Codex prompt is written only if it exists. */
  codexHome?: string;
  /** Where `fixui.mjs` and `page.js` live. Defaults to this bundle's directory. */
  bundleDir?: string;
  /** The PATH searched for `pi`. Defaults to the environment's. */
  path?: string;
}

export interface InitResult {
  installed: string[];
  /** Old fix-ui pieces init deleted (they are ours). */
  removed: string[];
  /** Old fix-ui wiring in the app's own files, left untouched for the human. */
  legacy: string[];
}

const SKILL_DEST = ".claude/skills/fix";
const LEGACY_SKILL = ".claude/skills/fix-ui";
const SCRIPTS = ["fixui.mjs", "page.js"];

const exists = (p: string): Promise<boolean> => stat(p).then(() => true, () => false);

async function onPath(name: string, pathEnv: string): Promise<boolean> {
  for (const dir of pathEnv.split(delimiter)) {
    if (dir === "") continue;
    try {
      await access(join(dir, name), constants.X_OK);
      return true;
    } catch {
      // not here
    }
  }
  return false;
}

/** Writes only when the bytes differ, so a rerun leaves the file alone. */
async function writeIfChanged(file: string, content: Buffer): Promise<void> {
  const current = await readFile(file).catch(() => undefined);
  if (current?.equals(content)) return;
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, content);
}

export async function runInit(opts: InitOptions): Promise<InitResult> {
  const project = resolve(opts.project);
  const bundleDir = opts.bundleDir ?? dirname(fileURLToPath(import.meta.url));
  const source = resolve(bundleDir, "..", "skills", "fix");
  if (!(await exists(join(source, "SKILL.md")))) {
    throw new Error(`fixui init: the fix skill is missing from this package (looked in ${source}); reinstall fixui`);
  }
  for (const script of SCRIPTS) {
    if (!(await exists(join(bundleDir, script)))) {
      throw new Error(`fixui init: ${script} is missing beside the skill's bundle (looked in ${bundleDir}); reinstall fixui`);
    }
  }
  const dest = join(project, SKILL_DEST);
  if (resolve(source) === resolve(dest)) throw new Error("fixui init: run it from the fixui package, not the installed skill");

  const installed: string[] = [];
  const removed: string[] = [];

  if ((await exists(dest)) && !(await isOurs(dest))) {
    throw new Error(`fixui init: ${SKILL_DEST} exists and is not fix-ui's; move it aside, then rerun init`);
  }
  await installSkill(source, bundleDir, dest);
  installed.push(`${SKILL_DEST}/`);

  if ((await exists(join(project, ".pi"))) || (await onPath("pi", opts.path ?? process.env.PATH ?? ""))) {
    await writeIfChanged(join(project, ".pi/prompts/fix.md"), await readFile(join(source, "prompts/pi-fix.md")));
    installed.push(".pi/prompts/fix.md");
  }

  const codexHome = opts.codexHome ?? join(homedir(), ".codex");
  if (await exists(codexHome)) {
    const file = join(codexHome, "prompts/fix.md");
    await writeIfChanged(file, await readFile(join(source, "prompts/codex-fix.md")));
    installed.push(file);
  }

  await ensureGitignore(project);

  if (await exists(join(project, LEGACY_SKILL))) {
    await rm(join(project, LEGACY_SKILL), { recursive: true, force: true });
    removed.push(`${LEGACY_SKILL}/`);
  }

  return { installed, removed, legacy: await findLegacy(project) };
}

/** A skill folder fix-ui installed: it carries our script, or its SKILL.md calls it. */
async function isOurs(dir: string): Promise<boolean> {
  if (await exists(join(dir, "scripts", "fixui.mjs"))) return true;
  const skill = await readFile(join(dir, "SKILL.md"), "utf8").catch(() => "");
  return skill.includes("fixui.mjs");
}

/**
 * Built beside `dest` and swapped in by rename, so a copy that fails half-way
 * leaves the previous skill in place. Replaced wholesale so files an older
 * version shipped do not linger.
 */
async function installSkill(source: string, bundleDir: string, dest: string): Promise<void> {
  const fresh = `${dest}.fixui-new`;
  const old = `${dest}.fixui-old`;
  await rm(fresh, { recursive: true, force: true });
  await rm(old, { recursive: true, force: true });
  try {
    await cp(source, fresh, { recursive: true, filter: (src) => resolve(src) !== join(source, "prompts") });
    await mkdir(join(fresh, "scripts"), { recursive: true });
    for (const script of SCRIPTS) await copyFile(join(bundleDir, script), join(fresh, "scripts", script));
  } catch (error) {
    await rm(fresh, { recursive: true, force: true });
    throw error;
  }
  const hadOld = await exists(dest);
  if (hadOld) await rename(dest, old);
  try {
    await rename(fresh, dest);
  } catch (error) {
    if (hadOld) await rename(old, dest);
    throw error;
  }
  await rm(old, { recursive: true, force: true });
}

// --- legacy wiring (reported, never edited) ----------------------------------

const SKIP_DIRS = new Set(["node_modules", ".git", ".next", ".nuxt", ".svelte-kit", ".turbo", ".vercel", ".fix-ui", ".claude", "dist", "build", "out", "coverage"]);
const SOURCE_EXT = /\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/;
const MAX_SOURCE_BYTES = 1_000_000;
const LEGACY_IMPORT = /\bFixUiScript\b|["']fixui\/(?:next|react|vite)["']/;
const NEXT_CONFIG = /^next\.config\.[cm]?[jt]s$/;
const TRANSPILE_FIXUI = /transpilePackages\s*:\s*\[[^\]]*["']fixui["']/;

async function readJson(file: string): Promise<any> {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return undefined;
  }
}

const DEP_FIELDS = ["dependencies", "devDependencies"] as const;

/** Workspace patterns from package.json `workspaces` and pnpm-workspace.yaml `packages`. */
async function workspacePatterns(project: string, rootPkg: any): Promise<string[]> {
  const patterns: string[] = [];
  const ws = rootPkg?.workspaces;
  const list = Array.isArray(ws) ? ws : Array.isArray(ws?.packages) ? ws.packages : [];
  for (const p of list) if (typeof p === "string") patterns.push(p);
  const yaml = await readFile(join(project, "pnpm-workspace.yaml"), "utf8").catch(() => "");
  let inPackages = false;
  for (const line of yaml.split(/\r?\n/)) {
    if (/^packages\s*:/.test(line)) inPackages = true;
    else if (/^\S/.test(line)) inPackages = false;
    else if (inPackages) {
      const item = /^\s+-\s*["']?([^"'#]+?)["']?\s*(?:#.*)?$/.exec(line);
      if (item) patterns.push(item[1]!);
    }
  }
  return patterns;
}

/**
 * Every package.json worth checking: the root, each folder one level down, and
 * the workspace packages a simple pattern names (`dir`, `dir/*`). Relative paths.
 */
async function packageFiles(project: string, rootPkg: any): Promise<string[]> {
  const dirs = new Set<string>(["", "*"]);
  for (const p of await workspacePatterns(project, rootPkg)) {
    const clean = p.replace(/^\.\//, "").replace(/\/$/, "");
    if (clean.startsWith("!") || clean.includes("..")) continue;
    if (/^[^*?[\]{}]+(?:\/\*)?$/.test(clean)) dirs.add(clean);
  }
  const files = new Set<string>();
  for (const d of dirs) {
    const parent = d === "*" ? "" : d.endsWith("/*") ? d.slice(0, -2) : undefined;
    if (parent === undefined) {
      files.add(d === "" ? "package.json" : `${d}/package.json`);
      continue;
    }
    let entries;
    try {
      entries = await readdir(join(project, parent), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.isDirectory() && !SKIP_DIRS.has(e.name)) files.add(parent === "" ? `${e.name}/package.json` : `${parent}/${e.name}/package.json`);
    }
  }
  return [...files].sort();
}

async function findLegacy(project: string): Promise<string[]> {
  const found: string[] = [];

  const rootPkg = await readJson(join(project, "package.json"));
  for (const rel of await packageFiles(project, rootPkg)) {
    const pkg = rel === "package.json" ? rootPkg : await readJson(join(project, rel));
    if (!pkg || typeof pkg !== "object") continue;
    const scripts = pkg.scripts;
    if (scripts && typeof scripts === "object") {
      for (const [name, cmd] of Object.entries(scripts)) {
        if (typeof cmd === "string" && /\bfixui\s+dev\b/.test(cmd)) {
          found.push(`${rel}: script "${name}" runs "${cmd}"; change it back to the plain dev command`);
        }
      }
    }
    for (const field of DEP_FIELDS) {
      if (pkg[field]?.fixui !== undefined) {
        found.push(`${rel}: "fixui" in ${field} is no longer needed (the /fix skill carries its own copy); remove it`);
      }
    }
  }

  if ((await readJson(join(project, ".mcp.json")))?.mcpServers?.fixui !== undefined) {
    found.push(".mcp.json: the fixui MCP server entry is no longer used; remove it");
  }

  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) await walk(full);
        continue;
      }
      if (!e.isFile() || !SOURCE_EXT.test(e.name)) continue;
      if ((await stat(full)).size > MAX_SOURCE_BYTES) continue;
      const text = await readFile(full, "utf8");
      const rel = relative(project, full).split("\\").join("/");
      if (NEXT_CONFIG.test(e.name) && TRANSPILE_FIXUI.test(text)) {
        found.push(`${rel}: "fixui" in transpilePackages is no longer needed; remove it`);
      }
      if (LEGACY_IMPORT.test(text)) {
        found.push(`${rel}: imports the old fixui adapter (FixUiScript / fixui/next|react|vite); remove it`);
      }
    }
  };
  await walk(project);
  return found;
}
