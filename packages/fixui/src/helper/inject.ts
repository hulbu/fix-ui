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

/** The start marker of a block split out of a one-line anchor; remove rejoins that line. */
const INLINE = "fix-ui-start inline";
const inlineStart = (marker: string): string => marker.replace("fix-ui-start", INLINE);

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A whole line that is exactly one of `markers`, give or take surrounding whitespace. */
const markerLine = (markers: string[]): RegExp => new RegExp(`^\\s*(?:${markers.map(escapeRe).join("|")})\\s*$`);
const START_RE = markerLine([HTML_START, JSX_START, inlineStart(HTML_START), inlineStart(JSX_START)]);
const END_RE = markerLine([HTML_END, JSX_END]);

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
  const before = lines.slice(0, block[0]);
  const after = lines.slice(block[1] + 1);
  const prev = before[before.length - 1];
  const next = after[0];
  if (lines[block[0]]!.includes(INLINE) && prev !== undefined && next !== undefined) {
    // Undo the split: the anchor goes back on the end of the line it came from,
    // without the indentation inject gave it.
    const indent = /^[ \t]*/.exec(prev)![0];
    before[before.length - 1] = prev.replace(/\r?\n$/, "");
    after[0] = next.startsWith(indent) ? next.slice(indent.length) : next;
  }
  return [...before, ...after].join("");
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
    const line = lines[at]!;
    const nl = line.endsWith("\r\n") ? "\r\n" : "\n";
    const indent = /^[ \t]*/.exec(line)![0];
    const inner = config.syntax === "jsx" ? `${indent}  ` : indent;
    const column = line.indexOf(config.insertBefore);
    // `<body …>{children}</body>` on one line: the block must go inside the
    // body, so split the line at the anchor rather than insert above it.
    const inline = line.slice(0, column).trim() !== "";
    let snippet = config.syntax === "jsx" ? jsxSnippet(port, token) : htmlSnippet(port, token);
    if (inline) snippet = inlineStart(snippet.slice(0, snippet.indexOf("\n"))) + snippet.slice(snippet.indexOf("\n"));
    const block = snippet
      .split("\n")
      .map((l) => `${inner}${l}${nl}`)
      .join("");
    if (inline) {
      lines.splice(at, 1, `${line.slice(0, column)}${nl}`, block, `${indent}${line.slice(column)}`);
    } else {
      lines.splice(at, 0, block);
    }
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
      if (splitLines(await readFile(join(appRoot, rel), "utf8")).some((l) => START_RE.test(l))) found.push(rel);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return found;
}

export { HTML_START, HTML_END, JSX_START, JSX_END };
