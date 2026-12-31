/**
 * The helper: a loopback HTTP server the injected page and the agent share.
 *
 * The page posts notes, Send and Stop and listens on `/events`; the agent
 * long-polls `/poll` and answers on `/reply/:id`. Delivery goes through the
 * on-disk journal, not memory, so a batch is never lost or claimed twice and an
 * agent that dies before replying gets the same batch on its next poll.
 */
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { FeedbackEntry } from "../core/entry.js";
import {
  CORS_HEADERS,
  createRouteTable,
  fail,
  hasToken,
  HOST,
  loopbackHost,
  readJsonRecord,
  sendJson,
  sendPreflight,
} from "./http.js";
import { NoTargetError, remove } from "./inject.js";
import { ack, appendEvent, markDelivered, nextUnacked, skipUnansweredStops, type AckResult } from "./journal.js";
import { addNotes, claim, deleteNote, InvalidNoteError, listNotes, markSent, settle, type Note } from "./notes.js";
import { stateDir } from "./paths.js";

export type HelperMode = "live" | "collect";

export interface HelperOptions {
  appRoot: string;
  token: string;
  /** 0 or omitted lets the OS pick. */
  port?: number;
  /** Path to the built page bundle served at `/page.js`. */
  pageBundle: string;
  /** Live-mode idle shutdown delay. */
  idleMs?: number;
  mode?: HelperMode;
}

export interface Helper {
  port: number;
  close(): Promise<void>;
}

const DEFAULT_IDLE_MS = 2 * 60 * 60 * 1000;
const DEFAULT_POLL_TIMEOUT_MS = 600_000;
/** The longest delay setTimeout honours; anything longer fires at once. */
export const MAX_TIMER_MS = 2 ** 31 - 1;
/** SSE comment keep-alive, so idle-socket timers don't drop a quiet page. */
const HEARTBEAT_MS = 25_000;

type Status =
  | { state: "waiting" | "working" | "off" }
  | { state: "done"; fixed: number; notFixed: number };

interface Ctx {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  params: Record<string, string>;
}

type Handler = (ctx: Ctx) => void | Promise<void>;

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((v) => typeof v === "string");

export async function startHelper(opts: HelperOptions): Promise<Helper> {
  const { appRoot, token } = opts;
  const idleMs = Math.min(opts.idleMs ?? DEFAULT_IDLE_MS, MAX_TIMER_MS);
  const serverFile = join(stateDir(appRoot), "server.json");
  const startedAt = new Date().toISOString();
  let mode: HelperMode = opts.mode ?? "collect";
  let port = 0;
  let closing: Promise<void> | undefined;

  const sseClients = new Set<ServerResponse>();
  let pollActive = false;
  /** The waiting poll's response, answered `closed` on shutdown so the agent knows it was a stop, not a crash. */
  let pollRes: ServerResponse | undefined;
  let shuttingDown = false;
  let idleTimer: NodeJS.Timeout | undefined;

  // Wake-ups carry a sequence number so a send that lands between a poller's
  // journal read and its wait is never missed.
  let wakeSeq = 0;
  const waiters = new Set<() => void>();
  function wake(): void {
    wakeSeq++;
    for (const waiter of [...waiters]) waiter();
  }
  function waitForWake(seq: number, ms: number): Promise<void> {
    if (seq !== wakeSeq) return Promise.resolve();
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        waiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      waiters.add(done);
    });
  }

  // Replies are serialized so two answers to one batch cannot both settle it.
  let replyChain: Promise<unknown> = Promise.resolve();
  function serialized<T>(fn: () => Promise<T>): Promise<T> {
    const run = replyChain.then(fn, fn);
    replyChain = run.catch(() => undefined);
    return run;
  }

  async function writeServerFile(): Promise<void> {
    await mkdir(stateDir(appRoot), { recursive: true });
    const info = { v: 1, port, token, pid: process.pid, mode, startedAt };
    const tmp = `${serverFile}.${process.pid}.tmp`;
    // It holds the token: owner-only.
    await writeFile(tmp, `${JSON.stringify(info, null, 2)}\n`, { mode: 0o600 });
    await rename(tmp, serverFile);
  }

  /** Every page message names the mode, so a page can relabel its controls on any of them. */
  function message(status: Status | undefined): string {
    return `data: ${JSON.stringify({ mode, ...status })}\n\n`;
  }

  function broadcast(status: Status | undefined): void {
    const chunk = message(status);
    for (const client of sseClients) {
      if (!client.writableEnded && !client.destroyed) client.write(chunk);
    }
  }

  /** What a page should show right now; undefined when there is nothing to say. */
  async function currentStatus(): Promise<Status | undefined> {
    if ((await listNotes(appRoot, ["working"])).length > 0) return { state: "working" };
    return mode === "live" ? { state: "waiting" } : undefined;
  }

  /** Idle means no poll in flight and no page connected; only live mode stops on it. */
  function refreshIdle(): void {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = undefined;
    if (closing || mode !== "live" || pollActive || sseClients.size > 0) return;
    idleTimer = setTimeout(() => void close(), idleMs);
  }

  if (mode === "live") await skipUnansweredStops(appRoot);

  const routes = createRouteTable<Handler>();

  routes.add("GET", "/page.js", async ({ res }) => {
    const body = await readFile(opts.pageBundle);
    res.writeHead(200, {
      ...CORS_HEADERS,
      "content-type": "text/javascript",
      "cache-control": "no-store",
      "content-length": body.length,
    });
    res.end(body);
  });

  routes.add("GET", "/notes", async ({ res }) => {
    sendJson(res, 200, { notes: await listNotes(appRoot, ["unsent", "sent", "not-fixed"]) });
  });

  routes.add("POST", "/notes", async ({ req, res }) => {
    const body = await readJsonRecord(req);
    if (!body || !Array.isArray(body.entries)) {
      return sendJson(res, 400, { ok: false, error: "expected { entries: [...] }" });
    }
    try {
      const added = await addNotes(appRoot, body.entries as FeedbackEntry[], "unsent");
      sendJson(res, 200, { ok: true, added: added.length });
    } catch (cause) {
      if (!(cause instanceof InvalidNoteError)) throw cause;
      sendJson(res, 400, { ok: false, error: cause.message });
    }
  });

  routes.add("DELETE", "/notes", async ({ req, res }) => {
    const body = await readJsonRecord(req);
    if (typeof body?.id !== "string") return sendJson(res, 400, { ok: false, error: "expected { id }" });
    if (!(await deleteNote(appRoot, body.id))) {
      return sendJson(res, 404, { ok: false, error: "no unsent or sent note with that id" });
    }
    sendJson(res, 200, { ok: true });
  });

  routes.add("POST", "/send", async ({ req, res }) => {
    const body = await readJsonRecord(req);
    if (!body || !isStringArray(body.ids) || body.ids.length === 0) {
      return sendJson(res, 400, { ok: false, error: "expected { ids: [...] } with at least one id" });
    }
    const ids = body.ids;
    await markSent(appRoot, ids);
    if (mode === "live") {
      await appendEvent(appRoot, { type: "send", noteIds: ids, mode: "live" });
      wake();
    }
    sendJson(res, 200, { ok: true, mode });
  });

  routes.add("POST", "/stop", async ({ res }) => {
    if (mode === "live") {
      await appendEvent(appRoot, { type: "stop", noteIds: [], mode: "live" });
      wake();
      broadcast({ state: "off" });
      return sendJson(res, 200, { ok: true });
    }
    try {
      await remove(appRoot);
    } catch (cause) {
      // Nothing was ever injected; still a clean stop.
      if (!(cause instanceof NoTargetError)) throw cause;
    }
    broadcast({ state: "off" });
    sendJson(res, 200, { ok: true });
    void close();
  });

  routes.add("POST", "/mode", async ({ req, res }) => {
    const body = await readJsonRecord(req);
    if (body?.mode !== "live" && body?.mode !== "collect") {
      return sendJson(res, 400, { ok: false, error: 'mode must be "live" or "collect"' });
    }
    mode = body.mode;
    // A new live session starts clean: a Stop from an earlier one must not end it.
    if (mode === "live") await skipUnansweredStops(appRoot);
    await writeServerFile();
    refreshIdle();
    broadcast(await currentStatus());
    sendJson(res, 200, { ok: true, mode });
  });

  routes.add("GET", "/events", async ({ res }) => {
    res.writeHead(200, {
      ...CORS_HEADERS,
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
    });
    res.write(": connected\n\n");
    sseClients.add(res);
    refreshIdle();
    const heartbeat = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) res.write(": heartbeat\n\n");
    }, HEARTBEAT_MS);
    res.on("close", () => {
      clearInterval(heartbeat);
      sseClients.delete(res);
      refreshIdle();
    });
    // Always one message on connect: a page learns the mode even when there is no state to show.
    const status = await currentStatus();
    if (!res.writableEnded && !res.destroyed) res.write(message(status));
  });

  routes.add("GET", "/poll", async ({ url, res }) => {
    if (pollActive) return sendJson(res, 409, { ok: false, error: "another poll is active" });
    pollActive = true;
    pollRes = res;
    refreshIdle();

    let gone = false;
    res.on("close", () => {
      gone = true;
      wake();
    });
    const requested = Number(url.searchParams.get("timeout"));
    const timeout = Number.isFinite(requested) && requested > 0 ? Math.min(requested, MAX_TIMER_MS) : DEFAULT_POLL_TIMEOUT_MS;
    const deadline = Date.now() + timeout;

    try {
      while (!gone && !shuttingDown) {
        const seq = wakeSeq;
        const event = await nextUnacked(appRoot);
        if (shuttingDown) return; // close() has answered this poll
        if (event?.type === "stop") {
          await markDelivered(appRoot, event.id);
          if (res.headersSent) return; // answered closed meanwhile; the journal redelivers
          return sendJson(res, 200, { type: "stop", id: event.id });
        }
        if (event?.type === "send") {
          await markDelivered(appRoot, event.id);
          let notes: Note[] = await claim(appRoot, event.noteIds, event.id);
          if (notes.length === 0) {
            // Redelivery: an earlier poll claimed these and its agent never replied.
            notes = (await listNotes(appRoot, ["working"])).filter((n) => n.batchId === event.id);
          }
          if (notes.length === 0) {
            // Everything in it was already taken (e.g. by `/fix ui`); nothing to do.
            await ack(appRoot, event.id, "skipped");
            continue;
          }
          if (res.headersSent) return; // answered closed meanwhile; the journal redelivers
          broadcast({ state: "working" });
          return sendJson(res, 200, { type: "send", id: event.id, entries: notes });
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) return sendJson(res, 200, { type: "timeout" });
        await waitForWake(seq, remaining);
      }
    } finally {
      pollActive = false;
      if (pollRes === res) pollRes = undefined;
      refreshIdle();
    }
  });

  routes.add("POST", "/reply/:id", async ({ req, res, params }) => {
    const body = await readJsonRecord(req);
    const result = body?.result;
    if (result !== "done" && result !== "partial" && result !== "error") {
      return sendJson(res, 400, { ok: false, error: 'result must be "done", "partial" or "error"' });
    }
    const fixedIds = body?.fixedIds;
    if (fixedIds !== undefined && !isStringArray(fixedIds)) {
      return sendJson(res, 400, { ok: false, error: "fixedIds must be an array of note ids" });
    }
    const summary = body?.summary;
    if (summary !== undefined && typeof summary !== "string") {
      return sendJson(res, 400, { ok: false, error: "summary must be a string" });
    }
    const id = params.id!;

    await serialized(async () => {
      // Events are delivered strictly oldest-first and the oldest blocks the
      // rest, so the only event a reply can legitimately answer is the oldest
      // unacked one; anything else is unknown or already answered.
      const event = await nextUnacked(appRoot);
      if (!event || event.id !== id) return sendJson(res, 404, { ok: false });
      if (event.type === "stop") {
        await ack(appRoot, id, result as AckResult);
        return sendJson(res, 200, { ok: true });
      }
      const counts = await settle(appRoot, id, result === "done" ? "all" : (fixedIds ?? []), summary);
      await ack(appRoot, id, result);
      broadcast({ state: "done", ...counts });
      sendJson(res, 200, { ok: true, ...counts });
    });
  });

  async function dispatch(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", `http://${HOST}:${port}`);
    if (!loopbackHost(req, port)) {
      return sendJson(res, 403, { ok: false, error: "fixui serves 127.0.0.1 and localhost only" });
    }
    if (req.method === "OPTIONS") return sendPreflight(res);
    if (req.method === "GET" && url.pathname === "/healthz") return sendJson(res, 200, { ok: true, v: 1 });
    if (!hasToken(req, url, token)) {
      return sendJson(res, 401, { ok: false, error: "fix-ui token required (?token= or x-fixui-token)" });
    }
    const matched = routes.match(req.method, url.pathname);
    if (!matched) return sendJson(res, 404, { ok: false, error: `no route for ${req.method} ${url.pathname}` });
    await matched.handler({ req, res, url, params: matched.params });
  }

  const server = createServer((req, res) => {
    dispatch(req, res).catch((cause: unknown) => fail(res, cause));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 0, HOST, () => {
      server.removeListener("error", reject);
      port = (server.address() as AddressInfo).port;
      resolve();
    });
  });
  await writeServerFile();
  refreshIdle();

  function close(): Promise<void> {
    closing ??= (async () => {
      if (idleTimer) clearTimeout(idleTimer);
      shuttingDown = true;
      const waiting = pollRes;
      if (waiting && !waiting.headersSent && !waiting.destroyed) {
        await new Promise<void>((resolve) => {
          waiting.once("finish", resolve);
          waiting.once("close", resolve);
          sendJson(waiting, 200, { type: "closed" });
        });
      }
      for (const client of sseClients) client.end();
      sseClients.clear();
      wake(); // release a waiting poll so its socket can close
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      await rm(serverFile, { force: true });
    })();
    return closing;
  }

  return { port, close };
}
