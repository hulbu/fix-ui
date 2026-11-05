import { request } from "node:http";
import { access, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FeedbackEntry } from "../core/entry.js";
import { inject } from "./inject.js";
import { appendEvent, nextUnacked } from "./journal.js";
import { addNotes, claim, listNotes } from "./notes.js";
import { stateDir } from "./paths.js";
import { startHelper } from "./server.js";

const TOKEN = "test-token";

const entry = (id: string): FeedbackEntry => ({
  v: 1,
  id,
  note: `note ${id}`,
  selector: "main > button",
  url: "http://localhost:3000/",
  viewport: { width: 1000, height: 800 },
  userAgent: "test",
  createdAt: "2026-01-01T00:00:00.000Z",
});

let root: string;
let helper: { port: number; close(): Promise<void> } | undefined;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "fixui-server-"));
  await writeFile(join(root, "page.js"), "console.log('page');\n");
});
afterEach(async () => {
  await helper?.close();
  helper = undefined;
  await rm(root, { recursive: true, force: true });
});

async function start(over: { mode?: "live" | "collect"; idleMs?: number } = {}): Promise<number> {
  helper = await startHelper({ appRoot: root, token: TOKEN, port: 0, pageBundle: join(root, "page.js"), ...over });
  return helper.port;
}

async function call(
  port: number,
  method: string,
  path: string,
  body?: unknown,
  token: string | null = TOKEN,
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = {};
  if (token !== null) headers["x-fixui-token"] = token;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, json: text === "" ? undefined : JSON.parse(text) };
}

const serverJson = (): string => join(stateDir(root), "server.json");
const exists = (file: string): Promise<boolean> =>
  access(file).then(
    () => true,
    () => false,
  );

async function waitFor(check: () => Promise<boolean>, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** Opens /events and collects parsed `data:` messages. */
async function subscribe(port: number): Promise<{ messages: any[]; close(): void }> {
  const controller = new AbortController();
  const res = await fetch(`http://127.0.0.1:${port}/events?token=${TOKEN}`, { signal: controller.signal });
  expect(res.status).toBe(200);
  const messages: any[] = [];
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  void (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buffer += decoder.decode(value, { stream: true });
        let cut: number;
        while ((cut = buffer.indexOf("\n\n")) !== -1) {
          const chunk = buffer.slice(0, cut);
          buffer = buffer.slice(cut + 2);
          if (chunk.startsWith("data: ")) messages.push(JSON.parse(chunk.slice(6)));
        }
      }
    } catch {
      // aborted
    }
  })();
  return { messages, close: () => controller.abort() };
}

describe("helper server", () => {
  it("writes server.json and answers healthz without a token", async () => {
    const port = await start({ mode: "live" });
    const info = JSON.parse(await readFile(serverJson(), "utf8"));
    expect(info).toMatchObject({ v: 1, port, token: TOKEN, pid: process.pid, mode: "live" });
    expect(info.startedAt).toEqual(expect.any(String));
    expect(await call(port, "GET", "/healthz", undefined, null)).toEqual({ status: 200, json: { ok: true, v: 1 } });
  });

  it("send then poll returns the batch", async () => {
    const port = await start({ mode: "live" });
    expect((await call(port, "POST", "/notes", { entries: [entry("n1"), entry("n2")] })).json).toEqual({
      ok: true,
      added: 2,
    });
    expect((await call(port, "POST", "/send", { ids: ["n1"] })).json).toEqual({ ok: true, mode: "live" });
    const polled = await call(port, "GET", "/poll?timeout=1000");
    expect(polled.json.type).toBe("send");
    expect(polled.json.entries.map((n: any) => [n.id, n.status])).toEqual([["n1", "working"]]);
  });

  it("a waiting poll wakes on send", async () => {
    const port = await start({ mode: "live" });
    await call(port, "POST", "/notes", { entries: [entry("n1")] });
    const pending = call(port, "GET", "/poll?timeout=5000");
    await new Promise((r) => setTimeout(r, 50));
    await call(port, "POST", "/send", { ids: ["n1"] });
    const polled = await pending;
    expect(polled.json.type).toBe("send");
    expect(polled.json.entries.map((n: any) => n.id)).toEqual(["n1"]);
  });

  it("poll times out", async () => {
    const port = await start({ mode: "live" });
    expect((await call(port, "GET", "/poll?timeout=30")).json).toEqual({ type: "timeout" });
  });

  it("a pending poll is answered closed when the helper closes", async () => {
    const port = await start({ mode: "live" });
    const pending = call(port, "GET", "/poll?timeout=5000");
    await new Promise((r) => setTimeout(r, 50));
    await helper!.close();
    helper = undefined;
    expect(await pending).toEqual({ status: 200, json: { type: "closed" } });
  });

  it("a second concurrent poll is refused", async () => {
    const port = await start({ mode: "live" });
    const first = call(port, "GET", "/poll?timeout=300");
    await new Promise((r) => setTimeout(r, 30));
    expect(await call(port, "GET", "/poll?timeout=300")).toEqual({
      status: 409,
      json: { ok: false, error: "another poll is active" },
    });
    expect((await first).json.type).toBe("timeout");
  });

  it("a poll whose client went away stops waiting", async () => {
    const port = await start({ mode: "live" });
    const controller = new AbortController();
    const abandoned = fetch(`http://127.0.0.1:${port}/poll?timeout=5000&token=${TOKEN}`, {
      signal: controller.signal,
    }).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 30));
    controller.abort();
    await abandoned;
    await new Promise((r) => setTimeout(r, 30));
    expect((await call(port, "GET", "/poll?timeout=20")).json).toEqual({ type: "timeout" });
  });

  it("poll redelivers unreplied event", async () => {
    const port = await start({ mode: "live" });
    await call(port, "POST", "/notes", { entries: [entry("n1")] });
    await call(port, "POST", "/send", { ids: ["n1"] });
    const first = (await call(port, "GET", "/poll?timeout=1000")).json;
    const second = (await call(port, "GET", "/poll?timeout=1000")).json;
    expect(second.type).toBe("send");
    expect(second.id).toBe(first.id);
    expect(second.entries.map((n: any) => [n.id, n.status])).toEqual([["n1", "working"]]);
    expect((await listNotes(root)).map((n) => [n.id, n.status, n.batchId])).toEqual([["n1", "working", first.id]]);
  });

  it("second send queues", async () => {
    const port = await start({ mode: "live" });
    await call(port, "POST", "/notes", { entries: [entry("a"), entry("b")] });
    await call(port, "POST", "/send", { ids: ["a"] });
    const batchA = (await call(port, "GET", "/poll?timeout=1000")).json;
    await call(port, "POST", "/send", { ids: ["b"] });
    expect((await call(port, "POST", `/reply/${batchA.id}`, { result: "done" })).json).toEqual({
      ok: true,
      fixed: 1,
      notFixed: 0,
    });
    const batchB = (await call(port, "GET", "/poll?timeout=1000")).json;
    expect(batchB.type).toBe("send");
    expect(batchB.id).not.toBe(batchA.id);
    expect(batchB.entries.map((n: any) => n.id)).toEqual(["b"]);
  });

  it("send with already-claimed notes is skipped", async () => {
    const port = await start({ mode: "live" });
    await call(port, "POST", "/notes", { entries: [entry("n1")] });
    await call(port, "POST", "/send", { ids: ["n1"] });
    await claim(root, "all-open", "fix-ui-batch"); // `/fix ui` got there first
    expect((await call(port, "GET", "/poll?timeout=50")).json).toEqual({ type: "timeout" });
    expect(await nextUnacked(root)).toBeUndefined();
  });

  it("partial reply settles only the fixed ids", async () => {
    const port = await start({ mode: "live" });
    await call(port, "POST", "/notes", { entries: [entry("a"), entry("b")] });
    await call(port, "POST", "/send", { ids: ["a", "b"] });
    const batch = (await call(port, "GET", "/poll?timeout=1000")).json;
    const reply = await call(port, "POST", `/reply/${batch.id}`, { result: "partial", fixedIds: ["a"], summary: "s" });
    expect(reply.json).toEqual({ ok: true, fixed: 1, notFixed: 1 });
    expect((await call(port, "POST", `/reply/${batch.id}`, { result: "done" })).status).toBe(404);
    expect((await call(port, "GET", "/notes")).json.notes.map((n: any) => [n.id, n.status])).toEqual([
      ["b", "not-fixed"],
    ]);
  });

  it("collect-mode send only marks sent", async () => {
    const port = await start();
    await call(port, "POST", "/notes", { entries: [entry("n1")] });
    expect((await call(port, "POST", "/send", { ids: ["n1"] })).json).toEqual({ ok: true, mode: "collect" });
    expect((await listNotes(root)).map((n) => n.status)).toEqual(["sent"]);
    expect(await nextUnacked(root)).toBeUndefined();
  });

  it("DELETE /notes removes an unsent or sent note by id, and 404s anything else", async () => {
    const port = await start();
    await call(port, "POST", "/notes", { entries: [entry("u1"), entry("s1"), entry("w1")] });
    await call(port, "POST", "/send", { ids: ["s1", "w1"] });
    await claim(root, ["w1"], "b1");

    expect(await call(port, "DELETE", "/notes", { id: "u1" })).toEqual({ status: 200, json: { ok: true } });
    expect(await call(port, "DELETE", "/notes", { id: "s1" })).toEqual({ status: 200, json: { ok: true } });
    expect((await call(port, "DELETE", "/notes", { id: "w1" })).status).toBe(404);
    expect((await call(port, "DELETE", "/notes", { id: "ghost" })).status).toBe(404);
    expect((await call(port, "DELETE", "/notes", { nope: 1 })).status).toBe(400);
    expect((await call(port, "DELETE", "/notes", { id: "w1" }, null)).status).toBe(401);
    expect((await listNotes(root)).map((n) => n.id)).toEqual(["w1"]);
  });

  it("rejects an invalid note", async () => {
    const port = await start();
    expect((await call(port, "POST", "/notes", { entries: [{ id: "x" }] })).status).toBe(400);
  });

  it("rejects wrong token", async () => {
    const port = await start();
    expect((await call(port, "GET", "/notes", undefined, "nope")).status).toBe(401);
    expect((await call(port, "GET", "/notes", undefined, null)).status).toBe(401);
    expect((await call(port, "GET", `/notes?token=${TOKEN}`, undefined, null)).status).toBe(200);
  });

  it("rejects non-loopback host header", async () => {
    const port = await start();
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(
        { host: "127.0.0.1", port, path: "/healthz", headers: { host: `evil.example:${port}` } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(status).toBe(403);
  });

  it("answers preflight with CORS headers", async () => {
    const port = await start();
    const res = await fetch(`http://127.0.0.1:${port}/notes`, { method: "OPTIONS" });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("serves the page bundle", async () => {
    const port = await start();
    const res = await fetch(`http://127.0.0.1:${port}/page.js?token=${TOKEN}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/javascript");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.text()).toBe("console.log('page');\n");
  });

  it("reply broadcasts done to SSE", async () => {
    const port = await start({ mode: "live" });
    const sse = await subscribe(port);
    try {
      await waitFor(async () => sse.messages.length > 0);
      expect(sse.messages[0]).toEqual({ mode: "live", state: "waiting" });
      await call(port, "POST", "/notes", { entries: [entry("n1")] });
      await call(port, "POST", "/send", { ids: ["n1"] });
      const batch = (await call(port, "GET", "/poll?timeout=1000")).json;
      await waitFor(async () => sse.messages.some((m) => m.state === "working"));
      await call(port, "POST", `/reply/${batch.id}`, { result: "done" });
      await waitFor(async () => sse.messages.some((m) => m.state === "done"));
      expect(sse.messages.at(-1)).toEqual({ mode: "live", state: "done", fixed: 1, notFixed: 0 });
    } finally {
      sse.close();
    }
  });

  it("live stop is delivered to the poller and the helper keeps running", async () => {
    const port = await start({ mode: "live" });
    const sse = await subscribe(port);
    try {
      await call(port, "POST", "/stop");
      const polled = (await call(port, "GET", "/poll?timeout=1000")).json;
      expect(polled.type).toBe("stop");
      await waitFor(async () => sse.messages.some((m) => m.state === "off"));
      expect((await call(port, "POST", `/reply/${polled.id}`, { result: "done" })).json).toEqual({ ok: true });
      expect(await nextUnacked(root)).toBeUndefined();
      expect(await exists(serverJson())).toBe(true);
    } finally {
      sse.close();
    }
  });

  it("collect stop removes the injection and shuts down", async () => {
    await writeFile(join(root, "index.html"), "<html><body>\n</body></html>\n");
    const port = await start();
    await inject(root, port, TOKEN);
    expect(await readFile(join(root, "index.html"), "utf8")).toContain("fix-ui-start");
    expect((await call(port, "POST", "/stop")).json).toEqual({ ok: true });
    expect(await readFile(join(root, "index.html"), "utf8")).not.toContain("fix-ui-start");
    await waitFor(async () => !(await exists(serverJson())));
    await expect(fetch(`http://127.0.0.1:${port}/healthz`)).rejects.toThrow();
  });

  it("mode switch rewrites server.json", async () => {
    const port = await start();
    expect((await call(port, "POST", "/mode", { mode: "live" })).json).toEqual({ ok: true, mode: "live" });
    expect(JSON.parse(await readFile(serverJson(), "utf8")).mode).toBe("live");
    expect((await call(port, "POST", "/mode", { mode: "bogus" })).status).toBe(400);
  });

  it("every SSE message carries the mode, and connecting always sends one", async () => {
    const port = await start();
    const sse = await subscribe(port);
    try {
      await waitFor(async () => sse.messages.length > 0);
      // Collect mode with nothing working: the mode alone, no state.
      expect(sse.messages[0]).toEqual({ mode: "collect" });

      await call(port, "POST", "/mode", { mode: "live" });
      await waitFor(async () => sse.messages.length > 1);
      expect(sse.messages[1]).toEqual({ mode: "live", state: "waiting" });

      await call(port, "POST", "/mode", { mode: "collect" });
      await waitFor(async () => sse.messages.length > 2);
      expect(sse.messages[2]).toEqual({ mode: "collect" });

      await call(port, "POST", "/stop");
      await waitFor(async () => sse.messages.length > 3);
      expect(sse.messages[3]).toEqual({ mode: "collect", state: "off" });
    } finally {
      sse.close();
    }
  });

  it("server.json is readable by its owner only", async () => {
    await start();
    expect((await stat(serverJson())).mode & 0o777).toBe(0o600);
  });

  it("switching to live skips stops nobody answered", async () => {
    const port = await start();
    await appendEvent(root, { type: "stop", noteIds: [], mode: "live" });
    await call(port, "POST", "/mode", { mode: "live" });
    expect(await nextUnacked(root)).toBeUndefined();
    expect((await call(port, "GET", "/poll?timeout=50")).json.type).toBe("timeout");
  });

  it("starting in live mode skips stops nobody answered", async () => {
    await appendEvent(root, { type: "stop", noteIds: [], mode: "live" });
    await start({ mode: "live" });
    expect(await nextUnacked(root)).toBeUndefined();
  });

  it("clamps huge poll timeouts and idle delays to what setTimeout can hold", async () => {
    const warnings: string[] = [];
    const onWarning = (w: Error): void => void warnings.push(w.name);
    process.on("warning", onWarning);
    try {
      const port = await start({ mode: "live", idleMs: 2 ** 31 });
      const pending = call(port, "GET", `/poll?timeout=${2 ** 40}`);
      await new Promise((r) => setTimeout(r, 100));
      await call(port, "POST", "/notes", { entries: [entry("a")] });
      await call(port, "POST", "/send", { ids: ["a"] });
      expect((await pending).json.type).toBe("send");
      await new Promise((r) => setTimeout(r, 50));
      expect(await exists(serverJson())).toBe(true);
      expect(warnings).not.toContain("TimeoutOverflowWarning");
    } finally {
      process.off("warning", onWarning);
    }
  });

  it("live idle shutdown", async () => {
    await start({ mode: "live", idleMs: 50 });
    await waitFor(async () => !(await exists(serverJson())));
  });

  it("collect mode never idle-stops", async () => {
    await start({ idleMs: 30 });
    await new Promise((r) => setTimeout(r, 120));
    expect(await exists(serverJson())).toBe(true);
  });

  it("an SSE client keeps a live helper up", async () => {
    const port = await start({ mode: "live", idleMs: 80 });
    const sse = await subscribe(port);
    try {
      await new Promise((r) => setTimeout(r, 200));
      expect(await exists(serverJson())).toBe(true);
    } finally {
      sse.close();
    }
    await waitFor(async () => !(await exists(serverJson())));
  });
});
