import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { HTML_END, HTML_START, JSX_END, JSX_START, htmlSnippet, jsxSnippet } from "../page/snippet.js";
import { stateDir } from "./paths.js";

export interface InjectConfig {
  files: string[];
  insertBefore: string;
  syntax: "html" | "jsx";
}

export class NoTargetError extends Error {
  constructor(tried: string[]) {
    super(`no injection target found; looked for: ${tried.join(", ")}`);
    this.name = "NoTargetError";
  }
}

export class AnchorNotFoundError extends Error {
  constructor(file: string, anchor: string) {
    super(`anchor ${anchor} not found in ${file}`);
    this.name = "AnchorNotFoundError";
  }
}

export class UnterminatedBlockError extends Error {
  constructor(file: string) {
    super(`fix-ui start marker without end marker in ${file}; remove the block by hand`);
    this.name = "UnterminatedBlockError";
  }
}

const EXTS = ["tsx", "jsx", "js"];
const ANCHOR = "</body>";

async function exists(file: string): Promise<boolean> {
  try {
    await readFile(file);
    return true;
  } catch {
    return false;
  }
}

async function firstExisting(appRoot: string, candidates: string[]): Promise<string | undefined> {
  for (const c of candidates) if (await exists(join(appRoot, c))) return c;
  return undefined;
}

async function hasNext(appRoot: string): Promise<boolean> {
  try {
    const pkg = JSON.parse(await readFile(join(appRoot, "package.json"), "utf8")) as {
      dependencies?: Record<string, unknown>;
      devDependencies?: Record<string, unknown>;
    };
    return pkg.dependencies?.next !== undefined || pkg.devDependencies?.next !== undefined;
  } catch {
    return false;
  }
}

export async function detectConfig(appRoot: string): Promise<InjectConfig> {
  const tried: string[] = [];
  if (await hasNext(appRoot)) {
    const app = ["src/app", "app"].flatMap((d) => EXTS.map((e) => `${d}/layout.${e}`));
    const pages = ["pages", "src/pages"].flatMap((d) => EXTS.map((e) => `${d}/_document.${e}`));
    for (const group of [app, pages]) {
      tried.push(...group);
      const found = await firstExisting(appRoot, group);
      if (found) return { files: [found], insertBefore: ANCHOR, syntax: "jsx" };
    }
  }
  tried.push("index.html");
  if (await exists(join(appRoot, "index.html"))) return { files: ["index.html"], insertBefore: ANCHOR, syntax: "html" };
  throw new NoTargetError(tried);
}

const configFile = (appRoot: string): string => join(stateDir(appRoot), "config.json");

export async function loadOrCreateConfig(appRoot: string): Promise<InjectConfig> {
  try {
    return JSON.parse(await readFile(configFile(appRoot), "utf8")) as InjectConfig;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const config = await detectConfig(appRoot);
  await mkdir(dirname(configFile(appRoot)), { recursive: true });
  await writeFile(configFile(appRoot), `${JSON.stringify(config, null, 2)}\n`);
  return config;
}

const START_RE = /fix-ui-start/;
const END_RE = /fix-ui-end/;

/** Split into lines that keep their line endings. */
const splitLines = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];

/** [first, last] line indices of the block, or undefined. Throws if unterminated. */
function findBlock(lines: string[], file: string): [number, number] | undefined {
  const start = lines.findIndex((l) => START_RE.test(l));
  if (start === -1) return undefined;
  for (let i = start; i < lines.length; i++) if (END_RE.test(lines[i]!)) return [start, i];
  throw new UnterminatedBlockError(file);
}

function stripBlock(text: string, file: string): string {
  const lines = splitLines(text);
  const block = findBlock(lines, file);
  if (!block) return text;
  return [...lines.slice(0, block[0]), ...lines.slice(block[1] + 1)].join("");
}

export async function inject(appRoot: string, port: number, token: string): Promise<string[]> {
  const config = await loadOrCreateConfig(appRoot);
  const written: string[] = [];
  for (const rel of config.files) {
    const path = join(appRoot, rel);
    const original = await readFile(path, "utf8");
    const lines = splitLines(stripBlock(original, rel));
    const at = lines.findIndex((l) => l.includes(config.insertBefore));
    if (at === -1) throw new AnchorNotFoundError(rel, config.insertBefore);
    const nl = lines[at]!.endsWith("\r\n") ? "\r\n" : "\n";
    const indent = /^[ \t]*/.exec(lines[at]!)![0];
    const inner = config.syntax === "jsx" ? `${indent}  ` : indent;
    const snippet = config.syntax === "jsx" ? jsxSnippet(port, token) : htmlSnippet(port, token);
    const block = snippet
      .split("\n")
      .map((l) => `${inner}${l}${nl}`)
      .join("");
    lines.splice(at, 0, block);
    await writeFile(path, lines.join(""));
    written.push(rel);
  }
  return written;
}

export async function remove(appRoot: string): Promise<string[]> {
  const config = await loadOrCreateConfig(appRoot);
  const changed: string[] = [];
  for (const rel of config.files) {
    const path = join(appRoot, rel);
    const text = await readFile(path, "utf8");
    const next = stripBlock(text, rel);
    if (next === text) continue;
    await writeFile(path, next);
    changed.push(rel);
  }
  return changed;
}

export async function injectedFiles(appRoot: string): Promise<string[]> {
  let config: InjectConfig;
  try {
    config = await loadOrCreateConfig(appRoot);
  } catch (error) {
    if (error instanceof NoTargetError) return [];
    throw error;
  }
  const found: string[] = [];
  for (const rel of config.files) {
    try {
      if (START_RE.test(await readFile(join(appRoot, rel), "utf8"))) found.push(rel);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return found;
}

export { HTML_START, HTML_END, JSX_START, JSX_END };
