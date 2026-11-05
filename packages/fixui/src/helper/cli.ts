/**
 * `fixui` — the one command an agent drives. Every subcommand prints exactly
 * one JSON object; its `_instructions` say what the agent does next. Exit code
 * is 1 iff the object has `ok: false`.
 */
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { request } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { HOST } from "./http.js";
import { AnchorNotFoundError, inject, injectedFiles, NoTargetError, remove } from "./inject.js";
import * as say from "./instructions.js";
import { ack, findEvent, isAcked, skipUnansweredStops } from "./journal.js";
import { claim, listNotes, releaseBatch, settle } from "./notes.js";
import { runInit } from "./init.js";
import { ensureGitignore, findAppRoot, rememberTarget, stateDir } from "./paths.js";
import { MAX_TIMER_MS, startHelper, type HelperMode } from "./server.js";

type Output = Record<string, unknown>;

const USAGE = [
  "usage: fixui <command>",
  "  open [--target <dir>]         start the helper (collect mode) and inject the picker",
  "  live [--target <dir>]         same, in live mode",
  "  poll [--timeout <ms>]         wait for the next Send or Stop (live mode)",
  "  reply <id> done|partial|error [--fixed <id,id>] [--summary <text>]",
  "  notes                         claim every open note as a new batch",
  "  status                        helper, mode, injected files and note counts",
  "  resume                        recover batches left claimed by a crashed agent",
  "  stop [--keep-inject]          stop the helper and remove the picker",
  "  init [--project <dir>]        install the /fix skill into a project (default: here)",
].join("\n");

const START_TIMEOUT_MS = 5_000;
const STOP_TIMEOUT_MS = 3_000;
const DEFAULT_POLL_MS = 600_000;
const OPEN_STATUSES = ["unsent", "sent", "not-fixed"] as const;

const self = fileURLToPath(import.meta.url);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

class UsageError extends Error {}

// --- helper connection ------------------------------------------------------

interface ServerInfo {
  port: number;
  token: string;
  pid: number;
  mode: HelperMode;
}

const serverFile = (appRoot: string): string => join(stateDir(appRoot), "server.json");

async function readServerInfo(appRoot: string): Promise<ServerInfo | undefined> {
  try {
    return JSON.parse(await readFile(serverFile(appRoot), "utf8")) as ServerInfo;
  } catch {
    return undefined;
  }
}

interface Reply {
  status: number;
  json: any;
}

/**
 * node:http rather than fetch: undici's 300 s headers timeout would cut off a
 * 600 s poll. No agent, so no keep-alive socket holds the process open.
 */
function call(port: number, token: string | undefined, method: string, path: string, body?: unknown): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const headers: Record<string, string> = {};
    if (token !== undefined) headers["x-fixui-token"] = token;
    if (payload !== undefined) headers["content-type"] = "application/json";
    const req = request({ host: HOST, port, method, path, headers, agent: false }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (text += chunk));
      res.on("end", () => {
        try {
          resolve({ status: res.statusCode ?? 0, json: text === "" ? undefined : JSON.parse(text) });
        } catch (cause) {
          reject(cause);
        }
      });
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(payload);
  });
}

/** The helper is ours and alive: healthz answers and our token is accepted. */
async function reachable(info: ServerInfo): Promise<boolean> {
  try {
    if ((await call(info.port, undefined, "GET", "/healthz")).status !== 200) return false;
    return (await call(info.port, info.token, "GET", "/notes")).status === 200;
  } catch {
    return false;
  }
}

/** The running helper, or undefined if there is none (or only a stale server.json). */
async function liveHelper(appRoot: string): Promise<ServerInfo | undefined> {
  const info = await readServerInfo(appRoot);
  return info && (await reachable(info)) ? info : undefined;
}

async function spawnHelper(appRoot: string, mode: HelperMode): Promise<ServerInfo | undefined> {
  await rm(serverFile(appRoot), { force: true });
  await mkdir(stateDir(appRoot), { recursive: true });
  const token = randomBytes(24).toString("hex");
  const log = openSync(join(stateDir(appRoot), "helper.log"), "a");
  let exited = false;
  try {
    const child = spawn(process.execPath, [self, "serve", "--app", appRoot, "--mode", mode], {
      detached: true,
      stdio: ["ignore", log, log],
      // The token never goes on argv, where `ps` would show it.
      env: { ...process.env, FIXUI_TOKEN: token },
    });
    child.on("exit", () => (exited = true));
    child.unref();
  } finally {
    closeSync(log);
  }
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline && !exited) {
    const info = await readServerInfo(appRoot);
    if (info?.token === token && (await reachable(info))) return info;
    await sleep(50);
  }
  return undefined;
}

async function ensureHelper(appRoot: string, mode: HelperMode): Promise<ServerInfo | undefined> {
  return (await liveHelper(appRoot)) ?? (await spawnHelper(appRoot, mode));
}

const CONNECTION_ERRORS = new Set(["ECONNREFUSED", "ECONNRESET", "EPIPE"]);

/** A connection error means the helper is gone; anything else is a real failure. */
function helperGone(cause: unknown): Output {
  if (!CONNECTION_ERRORS.has((cause as NodeJS.ErrnoException).code ?? "")) throw cause;
  const error = `lost the fix-ui helper: ${cause instanceof Error ? cause.message : String(cause)}`;
  return { ok: false, error, _instructions: say.helperDown() };
}

// --- commands -----------------------------------------------------------------

async function pageUrlHint(appRoot: string): Promise<string> {
  let dev = "";
  try {
    const pkg = JSON.parse(await readFile(join(appRoot, "package.json"), "utf8")) as { scripts?: Record<string, unknown> };
    if (typeof pkg.scripts?.dev === "string") dev = pkg.scripts.dev;
  } catch {
    // no package.json: fall through to the generic hint
  }
  const port = /(?:--port[= ]|(?:^|\s)-p\s*)(\d+)/.exec(dev)?.[1];
  const url = port ? `http://localhost:${port}` : "your dev server URL";
  return `Ask the human to open (or reload) the app at ${url}.`;
}

async function startSession(appRoot: string, mode: HelperMode): Promise<Output> {
  await ensureGitignore(appRoot);
  const helper = await ensureHelper(appRoot, mode);
  if (!helper) return { ok: false, error: "the fix-ui helper did not start", _instructions: say.helperFailed() };
  const switched = await call(helper.port, helper.token, "POST", "/mode", { mode }).catch(() => undefined);
  if (switched?.status !== 200) {
    return { ok: false, error: `the fix-ui helper did not switch to ${mode} mode`, _instructions: say.helperFailed() };
  }
  let injectedInto: string[];
  try {
    injectedInto = await inject(appRoot, helper.port, helper.token);
  } catch (cause) {
    const error = cause instanceof Error ? cause.message : String(cause);
    const layout = cause instanceof NoTargetError || cause instanceof AnchorNotFoundError;
    return { ok: false, error, _instructions: layout ? say.askLayout() : say.injectFailed() };
  }
  const hint = await pageUrlHint(appRoot);
  return {
    ok: true,
    appRoot,
    port: helper.port,
    injectedInto,
    pageUrlHint: hint,
    _instructions: mode === "live" ? say.afterLive(hint) : say.afterOpen(hint),
  };
}

async function poll(appRoot: string, timeout: number): Promise<Output> {
  const helper = await liveHelper(appRoot);
  if (!helper) return { ok: false, error: "the fix-ui helper is not running", _instructions: say.helperDown() };
  let res: Reply;
  try {
    res = await call(helper.port, helper.token, "GET", `/poll?timeout=${timeout}`);
  } catch (cause) {
    // The helper died between the check and the answer (crash, idle stop, kill).
    return helperGone(cause);
  }
  if (res.status === 409) return { ok: false, error: "another poll is already running", _instructions: say.pollBusy() };
  if (res.status !== 200) return { ok: false, error: res.json?.error ?? `poll failed (${res.status})`, _instructions: say.helperDown() };
  const event = res.json as { type: string; id?: string; entries?: unknown[] };
  const instructions =
    event.type === "closed"
      ? say.onClosed()
      : event.type === "send"
        ? say.onSend(event.id!, event.entries?.length ?? 0)
        : event.type === "stop"
          ? say.onStop(event.id!)
          : say.onTimeout();
  return { ...event, _instructions: instructions };
}

async function reply(appRoot: string, id: string, result: string, fixed: string[] | undefined, summary?: string): Promise<Output> {
  if (result !== "done" && result !== "partial" && result !== "error") {
    throw new UsageError(`reply result must be done, partial or error, not "${result}"`);
  }
  const event = await findEvent(appRoot, id);
  if (!event) {
    // A batch from `fixui notes`: settled straight on the files, no journal.
    const counts = await settle(appRoot, id, result === "done" ? "all" : (fixed ?? []), summary);
    if (counts.fixed + counts.notFixed === 0) {
      return { ok: false, error: `no claimed notes in batch ${id}`, _instructions: say.unknownBatch() };
    }
    return { ok: true, ...counts, _instructions: say.afterReply("notes", counts.fixed, counts.notFixed) };
  }
  const helper = await liveHelper(appRoot);
  if (!helper) return { ok: false, error: "the fix-ui helper is not running", _instructions: say.helperDown() };
  let res: Reply;
  try {
    res = await call(helper.port, helper.token, "POST", `/reply/${encodeURIComponent(id)}`, {
      result,
      ...(fixed === undefined ? {} : { fixedIds: fixed }),
      ...(summary === undefined ? {} : { summary }),
    });
  } catch (cause) {
    return helperGone(cause);
  }
  if (res.status !== 200) {
    return {
      ok: false,
      error: res.json?.error ?? `event ${id} is already answered or is not the next one to answer`,
      _instructions: say.replyRejected(),
    };
  }
  const counts = { fixed: res.json?.fixed ?? 0, notFixed: res.json?.notFixed ?? 0 };
  return { ok: true, ...counts, _instructions: say.afterReply(event.type, counts.fixed, counts.notFixed) };
}

/**
 * Release live batches nobody will answer. A batch stays claimed for
 * redelivery only while a reachable helper is in live mode; otherwise its notes
 * go back to open and its event is acked as skipped, so no later poll hands
 * them out again. With `includeNotesBatches`, `fixui notes` batches (no event)
 * are released too.
 */
async function releaseStale(appRoot: string, includeNotesBatches: boolean): Promise<{ released: number; awaitingRedelivery: number }> {
  const working = await listNotes(appRoot, ["working"]);
  const batches = new Map<string, number>();
  for (const n of working) if (n.batchId) batches.set(n.batchId, (batches.get(n.batchId) ?? 0) + 1);
  let released = 0;
  let awaitingRedelivery = 0;
  if (batches.size === 0) return { released, awaitingRedelivery };
  const liveSession = (await liveHelper(appRoot))?.mode === "live";
  for (const [batchId, count] of batches) {
    const event = await findEvent(appRoot, batchId);
    if (!event && !includeNotesBatches) continue;
    const answered = event ? await isAcked(appRoot, batchId) : true;
    if (event && !answered && liveSession) {
      awaitingRedelivery += count;
      continue;
    }
    released += await releaseBatch(appRoot, batchId);
    if (event && !answered) await ack(appRoot, batchId, "skipped");
  }
  return { released, awaitingRedelivery };
}

async function notes(appRoot: string): Promise<Output> {
  await releaseStale(appRoot, false);
  const batchId = `ui-${randomUUID()}`;
  const entries = await claim(appRoot, "all-open", batchId);
  if (entries.length === 0) return { ok: true, batchId: null, entries: [], _instructions: say.noNotes() };
  return { ok: true, batchId, entries, _instructions: say.afterNotes(batchId, entries.length) };
}

async function status(appRoot: string): Promise<Output> {
  const helper = await liveHelper(appRoot);
  const injected = await injectedFiles(appRoot);
  const all = await listNotes(appRoot);
  const open = all.filter((n) => (OPEN_STATUSES as readonly string[]).includes(n.status)).length;
  const working = all.filter((n) => n.status === "working").length;
  const state = helper ? "up" : "down";
  return {
    ok: true,
    helper: state,
    mode: helper?.mode ?? null,
    port: helper?.port ?? null,
    injectedFiles: injected,
    open,
    working,
    _instructions: say.afterStatus(state, injected.length > 0, open, working),
  };
}

async function resume(appRoot: string): Promise<Output> {
  const { released, awaitingRedelivery } = await releaseStale(appRoot, true);
  return { ok: true, released, awaitingRedelivery, _instructions: say.afterResume(released, awaitingRedelivery) };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function stop(appRoot: string, keepInject: boolean): Promise<Output> {
  // Only a helper that answers is signalled: after a reboot a stale server.json's pid
  // may belong to some unrelated process.
  const helper = await liveHelper(appRoot);
  if (helper) {
    try {
      process.kill(helper.pid, "SIGTERM");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
    const deadline = Date.now() + STOP_TIMEOUT_MS;
    while (alive(helper.pid) && Date.now() < deadline) await sleep(25);
  } else {
    // Nobody is polling: a Stop pressed with no agent listening is moot.
    await skipUnansweredStops(appRoot);
  }
  await rm(serverFile(appRoot), { force: true });
  let removedFrom: string[] = [];
  if (!keepInject) {
    try {
      removedFrom = await remove(appRoot);
    } catch (error) {
      if (!(error instanceof NoTargetError)) throw error;
    }
  }
  return { ok: true, removedFrom };
}

async function serve(appRoot: string, mode: HelperMode): Promise<void> {
  const token = process.env.FIXUI_TOKEN;
  if (!token) throw new UsageError("serve needs FIXUI_TOKEN in the environment");
  const helper = await startHelper({ appRoot, token, mode, pageBundle: join(dirname(self), "page.js") });
  const shutdown = (): void => {
    void helper.close().finally(() => process.exit(0));
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  process.stdout.write(`fixui helper ${process.pid} listening on ${HOST}:${helper.port} (${mode})\n`);
}

// --- entry ------------------------------------------------------------------

async function run(argv: string[]): Promise<Output | undefined> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      target: { type: "string" },
      timeout: { type: "string" },
      fixed: { type: "string" },
      summary: { type: "string" },
      "keep-inject": { type: "boolean" },
      app: { type: "string" },
      mode: { type: "string" },
      project: { type: "string" },
    },
  });
  const [command, ...rest] = positionals;
  if (command === "serve") {
    if (!values.app) throw new UsageError("serve needs --app <dir>");
    await serve(values.app, values.mode === "live" ? "live" : "collect");
    return undefined;
  }
  if (command === "init") {
    const result = await runInit({ project: resolve(values.project ?? process.cwd()) });
    return { ok: true, ...result, _instructions: say.afterInit(result.installed, result.removed, result.legacy) };
  }
  const appRoot = await findAppRoot(process.cwd(), values.target);
  const out = await runCommand(command, rest, values, appRoot);
  // A second safety net beside the remembered target: follow-ups name the app outright.
  if (typeof out._instructions === "string" && appRoot !== process.cwd()) {
    out._instructions = say.withTarget(out._instructions, appRoot);
  }
  return out;
}

async function runCommand(
  command: string | undefined,
  rest: string[],
  values: { target?: string; timeout?: string; fixed?: string; summary?: string; "keep-inject"?: boolean },
  appRoot: string,
): Promise<Output> {
  switch (command) {
    case "open":
    case "live":
      if (values.target !== undefined) await rememberTarget(process.cwd(), appRoot);
      return startSession(appRoot, command === "live" ? "live" : "collect");
    case "poll": {
      const timeout = values.timeout === undefined ? DEFAULT_POLL_MS : Number(values.timeout);
      if (!Number.isFinite(timeout) || timeout <= 0) throw new UsageError("--timeout must be a positive number of ms");
      return poll(appRoot, Math.min(timeout, MAX_TIMER_MS));
    }
    case "reply": {
      const [id, result] = rest;
      if (!id || !result) throw new UsageError("reply needs <id> and done|partial|error");
      const fixed = values.fixed?.split(",").map((s) => s.trim()).filter((s) => s !== "");
      return reply(appRoot, id, result, fixed, values.summary);
    }
    case "notes":
      return notes(appRoot);
    case "status":
      return status(appRoot);
    case "resume":
      return resume(appRoot);
    case "stop":
      return stop(appRoot, values["keep-inject"] === true);
    default:
      throw new UsageError(command ? `unknown command "${command}"` : "no command given");
  }
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  let out: Output | undefined;
  try {
    out = await run(argv);
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    const usage = cause instanceof UsageError || (cause as { code?: string }).code?.startsWith("ERR_PARSE_ARGS");
    out = usage
      ? { ok: false, error: `${message}\n${USAGE}`, _instructions: say.usageError() }
      : { ok: false, error: message, _instructions: say.unexpectedError() };
  }
  if (out === undefined) return; // `serve` keeps running
  process.stdout.write(`${JSON.stringify(out)}\n`);
  process.exitCode = out.ok === false ? 1 : 0;
}

void main();
