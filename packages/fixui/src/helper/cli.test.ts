import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FeedbackEntry } from "../core/entry.js";
import { addNotes, listNotes } from "./notes.js";
import { stateDir } from "./paths.js";

const CLI = fileURLToPath(new URL("../../dist/fixui.mjs", import.meta.url));
const FIXTURE = fileURLToPath(new URL("./__fixtures__/vite", import.meta.url));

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

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "fixui-cli-"));
  await cp(FIXTURE, root, { recursive: true });
});
afterEach(async () => {
  await fixui("stop");
  await rm(root, { recursive: true, force: true });
});

/** Runs the built CLI in the temp app; resolves with the parsed JSON and exit code. */
function fixui(...args: string[]): Promise<{ code: number; json: any }> {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [CLI, ...args], { cwd: root }, (error, stdout) => {
      const code = error ? ((error as { code?: number }).code ?? 1) : 0;
      try {
        resolve({ code, json: JSON.parse(stdout) });
      } catch {
        reject(new Error(`not one JSON object (exit ${code}): ${stdout}`));
      }
    });
  });
}

async function serverInfo(): Promise<{ port: number; token: string; pid: number }> {
  return JSON.parse(await readFile(join(stateDir(root), "server.json"), "utf8"));
}

async function post(path: string, body: unknown): Promise<any> {
  const { port, token } = await serverInfo();
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST",
    headers: { "x-fixui-token": token, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.json();
}

describe("fixui CLI", () => {
  it("open starts one helper", async () => {
    const first = await fixui("open");
    expect(first.code).toBe(0);
    expect(first.json.ok).toBe(true);
    expect(first.json.injectedInto).toEqual(["index.html"]);
    expect(typeof first.json._instructions).toBe("string");
    const pid = (await serverInfo()).pid;
    const second = await fixui("open");
    expect(second.json.ok).toBe(true);
    expect(second.json.port).toBe(first.json.port);
    expect((await serverInfo()).pid).toBe(pid);
  });

  it("open then stop leaves source untouched", async () => {
    const before = await readFile(join(root, "index.html"));
    expect((await fixui("open")).json.ok).toBe(true);
    expect(await readFile(join(root, "index.html"))).not.toEqual(before);
    const stopped = await fixui("stop");
    expect(stopped.json).toEqual({ ok: true, removedFrom: ["index.html"] });
    expect(await readFile(join(root, "index.html"))).toEqual(before);
    expect((await fixui("status")).json.helper).toBe("down");
  });

  it("live poll reply loop", async () => {
    const live = await fixui("live");
    expect(live.json.ok).toBe(true);
    expect(live.json._instructions).toContain("fixui poll");
    await post("/notes", { entries: [entry("n1"), entry("n2")] });
    await post("/send", { ids: ["n1", "n2"] });
    const polled = await fixui("poll", "--timeout", "5000");
    expect(polled.json.type).toBe("send");
    expect(polled.json.entries.map((n: { id: string }) => n.id)).toEqual(["n1", "n2"]);
    expect(polled.json._instructions).toContain(`fixui reply ${polled.json.id}`);
    const reply = await fixui("reply", polled.json.id, "done", "--summary", "fixed both");
    expect(reply.json).toMatchObject({ ok: true, fixed: 2, notFixed: 0 });
    expect(reply.json._instructions).toContain("fixui poll");
    expect((await listNotes(root)).map((n) => n.status)).toEqual(["fixed", "fixed"]);
  });

  it("timeout says poll again", async () => {
    expect((await fixui("live")).json.ok).toBe(true);
    const polled = await fixui("poll", "--timeout", "100");
    expect(polled.code).toBe(0);
    expect(polled.json.type).toBe("timeout");
    expect(polled.json._instructions).toContain("fixui poll");
  });

  it("poll with the helper down says to start it", async () => {
    const polled = await fixui("poll", "--timeout", "100");
    expect(polled.code).toBe(1);
    expect(polled.json.ok).toBe(false);
    expect(polled.json._instructions).toContain("fixui live");
  });

  it("poll reports the helper down when it dies mid-poll", async () => {
    expect((await fixui("live")).json.ok).toBe(true);
    const { pid } = await serverInfo();
    const pending = fixui("poll", "--timeout", "5000");
    await new Promise((r) => setTimeout(r, 300)); // let the poll reach the helper
    process.kill(pid, "SIGKILL");
    const polled = await pending;
    expect(polled.code).toBe(1);
    expect(polled.json.ok).toBe(false);
    expect(polled.json._instructions).toContain("fixui live");
  });

  it("stop during a poll ends it as closed, not as helper down", async () => {
    expect((await fixui("live")).json.ok).toBe(true);
    const pending = fixui("poll", "--timeout", "5000");
    await new Promise((r) => setTimeout(r, 300)); // let the poll reach the helper
    expect((await fixui("stop")).json.ok).toBe(true);
    const polled = await pending;
    expect(polled.code).toBe(0);
    expect(polled.json.type).toBe("closed");
    expect(polled.json._instructions).toContain("do not restart it");
    expect(polled.json._instructions).not.toContain("fixui live");
  });

  it("open replaces a stale helper", async () => {
    await mkdir(stateDir(root), { recursive: true });
    // A pid that cannot be ours and a port nothing answers on.
    const stale = { v: 1, port: 1, token: "stale", pid: 2 ** 22 + 1, mode: "collect", startedAt: "2026-01-01T00:00:00.000Z" };
    await writeFile(join(stateDir(root), "server.json"), JSON.stringify(stale));
    const opened = await fixui("open");
    expect(opened.json.ok).toBe(true);
    expect(opened.json.injectedInto).toEqual(["index.html"]);
    const info = await serverInfo();
    expect(info.pid).not.toBe(stale.pid);
    expect(info.token).not.toBe("stale");
    expect((await fixui("status")).json.helper).toBe("up");
  });

  it("notes works with helper down", async () => {
    await addNotes(root, [entry("a"), entry("b")], "sent");
    const notes = await fixui("notes");
    expect(notes.json.ok).toBe(true);
    expect(notes.json.entries.map((n: { id: string }) => n.id)).toEqual(["a", "b"]);
    expect(notes.json._instructions).toContain(`fixui reply ${notes.json.batchId}`);
    const reply = await fixui("reply", notes.json.batchId, "partial", "--fixed", "a");
    expect(reply.json).toMatchObject({ ok: true, fixed: 1, notFixed: 1 });
    expect((await listNotes(root)).map((n) => n.status)).toEqual(["fixed", "not-fixed"]);
    const empty = await fixui("notes");
    expect(empty.json.entries).toHaveLength(1); // the not-fixed one is open again
  });

  it("notes with nothing open says so", async () => {
    const notes = await fixui("notes");
    expect(notes.json.ok).toBe(true);
    expect(notes.json.entries).toEqual([]);
    expect(typeof notes.json._instructions).toBe("string");
  });

  it("status warns when injected", async () => {
    expect((await fixui("open")).json.ok).toBe(true);
    const status = await fixui("status");
    expect(status.json).toMatchObject({ ok: true, helper: "up", mode: "collect", injectedFiles: ["index.html"] });
    expect(status.json._instructions).toContain("Do not commit while the picker is injected; run fixui stop first.");
  });

  it("resume releases a batch nobody will redeliver", async () => {
    await addNotes(root, [entry("a")], "sent");
    const notes = await fixui("notes");
    const resumed = await fixui("resume");
    expect(resumed.json).toMatchObject({ ok: true, released: 1, awaitingRedelivery: 0 });
    expect((await listNotes(root)).map((n) => n.status)).toEqual(["sent"]);
    expect(notes.json.batchId).toMatch(/^ui-/);
  });

  it("unknown subcommand", async () => {
    const out = await fixui("frobnicate");
    expect(out.code).toBe(1);
    expect(out.json.ok).toBe(false);
    expect(out.json.error).toContain("usage");
  });
});
