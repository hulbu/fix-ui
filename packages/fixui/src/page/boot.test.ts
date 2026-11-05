import { afterEach, describe, expect, it, vi } from "vitest";

import { boot, type Booted, type EventSourceLike } from "./boot.js";

const NS = "data-uifb";
const PORT = 4567;
const TOKEN = "t0k/en";
const BASE = `http://127.0.0.1:${PORT}`;

/** jsdom has no EventSource; this one is driven by the test. */
class FakeEventSource implements EventSourceLike {
  static instances: FakeEventSource[] = [];
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  /** 0 connecting, 1 open, 2 closed — what a browser reports after an error it will not retry. */
  readyState = 0;
  closed = false;
  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }
  close(): void {
    this.closed = true;
    this.readyState = 2;
  }
  emit(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
  fail(): void {
    this.onerror?.();
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response;
}

/** The helper, as far as the page can tell: answers each route the way server.ts does. */
function fakeHelper(listed: unknown[] = [], down: string[] = []) {
  return vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    if (down.includes(url.pathname)) throw new TypeError("Failed to fetch");
    if (method === "GET" && url.pathname === "/notes") return jsonResponse({ notes: listed });
    if (method === "POST" && url.pathname === "/notes") return jsonResponse({ ok: true, added: 1 });
    if (method === "POST" && url.pathname === "/send") return jsonResponse({ ok: true, mode: "collect" });
    if (method === "POST" && url.pathname === "/stop") return jsonResponse({ ok: true });
    return jsonResponse({ ok: false }, 404);
  });
}

function script(src = `${BASE}/page.js?token=${encodeURIComponent(TOKEN)}`): HTMLScriptElement {
  const el = document.createElement("script");
  el.src = src;
  return el;
}

const unsent = (id: string) => ({
  v: 1,
  id,
  note: `note ${id}`,
  selector: `#${id}`,
  url: "http://localhost:3000/",
  viewport: { width: 1000, height: 800 },
  userAgent: "test",
  createdAt: "2026-01-01T00:00:00.000Z",
  status: "unsent",
});

/** Event loop turns, so fetches and repaints land. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** jsdom's own event object, marked trusted — see picker.test.ts `trusted`. */
function humanClick(el: Element): void {
  const event = new MouseEvent("click", { bubbles: true, cancelable: true });
  for (const symbol of Object.getOwnPropertySymbols(event)) {
    const impl = (event as unknown as Record<symbol, object>)[symbol];
    if (!impl || typeof impl !== "object" || !("isTrusted" in impl)) continue;
    Object.defineProperty(impl, "isTrusted", { get: () => true, set: () => undefined, configurable: true });
  }
  if (!event.isTrusted) throw new Error("could not forge isTrusted — jsdom internals moved");
  el.dispatchEvent(event);
}

function query(selector: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(selector);
}

async function openPanel(): Promise<HTMLElement> {
  query(`[${NS}-chip]`)!.click();
  await settle();
  return query(`[${NS}-panel]`)!;
}

function lastToast(): string {
  const all = document.querySelectorAll(`[${NS}-toast]`);
  return all[all.length - 1]?.textContent ?? "";
}

function callsTo(fetchImpl: ReturnType<typeof fakeHelper>, method: string, path: string) {
  return fetchImpl.mock.calls.filter(
    ([input, init]) => (init?.method ?? "GET") === method && new URL(String(input)).pathname === path,
  );
}

const booted: Booted[] = [];
function start(listed: unknown[] = [], el: HTMLScriptElement | null = script(), down: string[] = []) {
  const fetchImpl = fakeHelper(listed, down);
  const handle = boot(el, { fetch: fetchImpl, EventSource: FakeEventSource });
  if (handle) booted.push(handle);
  return { fetchImpl, handle, events: FakeEventSource.instances.at(-1)! };
}

afterEach(() => {
  while (booted.length > 0) booted.pop()!.close();
  FakeEventSource.instances = [];
  document.body.innerHTML = "";
  localStorage.clear();
});

describe("boot", () => {
  it("does nothing without its script, a port or a token", () => {
    expect(boot(null, { fetch: fakeHelper(), EventSource: FakeEventSource })).toBeUndefined();
    expect(boot(script(`${BASE}/page.js`), { fetch: fakeHelper(), EventSource: FakeEventSource })).toBeUndefined();
    expect(
      boot(script(`http://127.0.0.1/page.js?token=x`), { fetch: fakeHelper(), EventSource: FakeEventSource }),
    ).toBeUndefined();
    expect(query(`[${NS}-chip]`)).toBeNull();
    expect(FakeEventSource.instances).toHaveLength(0);
  });

  it("subscribes to the helper's events with its token", () => {
    const { events } = start();
    expect(events.url).toBe(`${BASE}/events?token=${encodeURIComponent(TOKEN)}`);
  });

  it("posts a saved note to /notes with the token header", async () => {
    document.body.innerHTML = `<button id="cta">Continue</button>`;
    const { fetchImpl, handle } = start();

    handle!.picker.enable();
    clickSequence(query("#cta")!);
    const pop = query(`[${NS}-pop]`)!;
    const textarea = pop.querySelector("textarea")!;
    textarea.value = "make this bigger";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    humanClick(pop.querySelector(`[${NS}-save]`)!);
    await settle();

    const [post] = callsTo(fetchImpl, "POST", "/notes");
    expect(post).toBeDefined();
    expect((post![1]!.headers as Record<string, string>)["x-fixui-token"]).toBe(TOKEN);
    const body = JSON.parse(String(post![1]!.body)) as { entries: { note: string }[] };
    expect(body.entries.map((e) => e.note)).toEqual(["make this bigger"]);
  });

  it("send posts selected ids", async () => {
    const { fetchImpl } = start([unsent("u1"), unsent("u2")]);
    const open = await openPanel();

    humanClick(open.querySelector(`[${NS}-send]`)!);
    await settle();

    const [send] = callsTo(fetchImpl, "POST", "/send");
    expect(String(send![0])).toBe(`${BASE}/send`);
    expect((send![1]!.headers as Record<string, string>)["x-fixui-token"]).toBe(TOKEN);
    expect(JSON.parse(String(send![1]!.body))).toEqual({ ids: ["u1", "u2"] });
  });

  it("status texts", async () => {
    const { events } = start();
    const open = await openPanel();
    const line = (): string | undefined => open.querySelector(`[${NS}-status]`)?.textContent ?? undefined;

    // A mode-only message (collect, nothing working) says no state.
    events.emit({ mode: "collect" });
    expect(line()).toBeUndefined();

    events.emit({ mode: "live", state: "waiting" });
    expect(line()).toBe("waiting for you");
    events.emit({ mode: "live", state: "working" });
    expect(line()).toBe("agent working…");
    events.emit({ mode: "live", state: "done", fixed: 2, notFixed: 1 });
    expect(line()).toBe("✓ done, 2 fixed");
    events.emit({ mode: "live", state: "off" });
    expect(line()).toBe("fix-ui is off — run /fix open");
  });

  it("labels Stop in live mode and Turn off in collect mode from the stream", async () => {
    const { events } = start();
    const open = await openPanel();

    events.emit({ mode: "live", state: "waiting" });
    expect(open.querySelector(`[${NS}-stop]`)!.textContent).toBe("Stop");
    events.emit({ mode: "collect" });
    expect(open.querySelector(`[${NS}-stop]`)!.textContent).toBe("Turn off");
  });

  it("collect send says saved for /fix ui", async () => {
    const { events } = start([unsent("u1")]);
    events.emit({ mode: "collect" });
    const open = await openPanel();

    humanClick(open.querySelector(`[${NS}-send]`)!);
    await settle();

    expect(lastToast()).toBe("saved for /fix ui");
  });

  it("turn off posts stop", async () => {
    const { fetchImpl, events } = start();
    events.emit({ mode: "collect" });
    const open = await openPanel();

    const off = open.querySelector(`[${NS}-stop]`)!;
    expect(off.textContent).toBe("Turn off");
    humanClick(off);
    await settle();

    const [stop] = callsTo(fetchImpl, "POST", "/stop");
    expect(String(stop![0])).toBe(`${BASE}/stop`);
    expect((stop![1]!.headers as Record<string, string>)["x-fixui-token"]).toBe(TOKEN);
  });

  it("off state after event source fails", async () => {
    const { events } = start();
    const open = await openPanel();
    const line = (): string | undefined => open.querySelector(`[${NS}-status]`)?.textContent ?? undefined;

    // Errors interrupted by a message are a reconnect that worked, not a dead helper.
    events.fail();
    events.fail();
    events.emit({ mode: "live", state: "waiting" });
    events.fail();
    events.fail();
    expect(line()).toBe("waiting for you");
    expect(events.closed).toBe(false);

    events.fail(); // the third in a row
    expect(line()).toBe("fix-ui is off — run /fix open");
    expect(events.closed).toBe(true);
  });

  it("a message without a state clears a stale status line", async () => {
    const { events } = start();
    const open = await openPanel();

    events.emit({ mode: "live", state: "waiting" });
    expect(open.querySelector(`[${NS}-status]`)!.textContent).toBe("waiting for you");

    // POST /mode collect broadcasts the mode alone: nobody is waiting any more.
    events.emit({ mode: "collect" });
    expect(open.querySelector(`[${NS}-status]`)).toBeNull();
  });

  it("goes off at once when the browser closes the stream itself (401, 403, not SSE)", async () => {
    const { events } = start();
    const open = await openPanel();

    events.readyState = 2; // CLOSED: the browser will not reconnect
    events.fail();

    expect(open.querySelector(`[${NS}-status]`)!.textContent).toBe("fix-ui is off — run /fix open");
    expect(events.closed).toBe(true);
  });

  it("says so when Stop cannot reach the helper", async () => {
    const { events } = start([], script(), ["/stop"]);
    events.emit({ mode: "live", state: "waiting" });
    const open = await openPanel();

    humanClick(open.querySelector(`[${NS}-stop]`)!);
    await settle();

    expect(lastToast()).toBe("Could not stop — is fix-ui running?");
  });

  it("ignores malformed stream messages", async () => {
    const { events } = start();
    const open = await openPanel();
    events.onmessage?.({ data: "not json" });
    events.emit({ mode: "sideways", state: "exploded" });
    expect(open.querySelector(`[${NS}-status]`)).toBeNull();
    expect(open.querySelector(`[${NS}-stop]`)!.textContent).toBe("Turn off");
  });
});

/** The pointer sequence a real click on a page element produces (picking needs no trust). */
function clickSequence(el: Element): void {
  for (const type of ["pointerdown", "mousedown", "mouseup", "pointerup", "click"]) {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, composed: true, clientX: 5, clientY: 5 });
    el.dispatchEvent(event);
  }
}
