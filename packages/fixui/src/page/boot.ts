/**
 * The page bundle (`dist/page.js`): the injected loader adds this script from
 * the helper as `http://127.0.0.1:<port>/page.js?token=<token>`, so the
 * script's own `src` is the whole configuration. It wires the picker to the
 * helper: notes to `POST /notes`, Send to `POST /send`, Stop / Turn off to
 * `POST /stop`, and the status line to the `GET /events` stream.
 */
import { createConsoleBuffer } from "../core/console-buffer.js";
import { createPicker, type Picker, type PickerMode, type PickerStatus } from "../core/picker.js";
import { createTransport } from "../core/transport.js";

/** The slice of `EventSource` boot uses — injectable, since jsdom has none. */
export interface EventSourceLike {
  onmessage: ((event: { data: string }) => void) | null;
  onerror: (() => void) | null;
  close(): void;
}

export interface BootDeps {
  EventSource?: new (url: string) => EventSourceLike;
  fetch?: typeof fetch;
}

export interface Booted {
  picker: Picker;
  /** Tear the whole page side down: stream, picker, console hook, retries. */
  close(): void;
}

/** Consecutive stream errors, with no message between them, that mean the helper is gone. */
const MAX_STREAM_ERRORS = 3;
const STATES = new Set<PickerStatus["state"]>(["waiting", "working", "done", "off"]);

function helperFrom(script: HTMLScriptElement | null): { base: string; token: string } | undefined {
  if (!script?.src) return undefined;
  let url: URL;
  try {
    url = new URL(script.src);
  } catch {
    return undefined;
  }
  const token = url.searchParams.get("token");
  if (!url.port || !token) return undefined;
  return { base: `http://127.0.0.1:${url.port}`, token };
}

/** Where the browser has no clipboard the transport keeps retrying instead of "delivering" to nothing. */
function defaultClipboard(): ((text: string) => Promise<void>) | undefined {
  if (typeof navigator === "undefined" || !navigator.clipboard) return undefined;
  return (text) => navigator.clipboard.writeText(text);
}

function isMode(value: unknown): value is PickerMode {
  return value === "live" || value === "collect";
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function boot(script: HTMLScriptElement | null, deps: BootDeps = {}): Booted | undefined {
  const helper = helperFrom(script);
  if (!helper) return undefined;
  const { base, token } = helper;
  const fetchImpl = deps.fetch ?? globalThis.fetch;

  const buffer = createConsoleBuffer();
  buffer.install();
  const clipboard = defaultClipboard();
  const transport = createTransport({
    endpoint: `${base}/notes`,
    token,
    fetchImpl,
    ...(clipboard ? { clipboard } : {}),
  });
  const picker = createPicker({
    transport,
    capture: { consoleErrors: () => buffer.snapshot() },
  });

  async function post(path: string, body?: unknown): Promise<Record<string, unknown> | null> {
    try {
      const res = await fetchImpl(`${base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-fixui-token": token },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (!res.ok) return null;
      const answer: unknown = await res.json().catch(() => ({}));
      return answer !== null && typeof answer === "object" ? (answer as Record<string, unknown>) : {};
    } catch {
      return null;
    }
  }

  picker.onSend(async (ids) => (await post("/send", { ids }))?.ok === true);
  picker.onTurnOff(() => void post("/stop"));

  // The stream is the only way the page hears from the agent's side; no
  // EventSource at all means no status line, not a broken page.
  const EventSourceImpl: (new (url: string) => EventSourceLike) | undefined =
    deps.EventSource ?? (globalThis.EventSource as unknown as (new (url: string) => EventSourceLike) | undefined);
  let stream: EventSourceLike | undefined;
  if (typeof EventSourceImpl === "function") {
    let errors = 0;
    const events = new EventSourceImpl(`${base}/events?token=${encodeURIComponent(token)}`);
    stream = events;
    events.onmessage = (event) => {
      errors = 0;
      let message: unknown;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (message === null || typeof message !== "object") return;
      const { mode, state, fixed, notFixed } = message as Record<string, unknown>;
      if (isMode(mode)) picker.setMode(mode);
      if (typeof state === "string" && STATES.has(state as PickerStatus["state"])) {
        const status: PickerStatus = { state: state as PickerStatus["state"] };
        const fixedCount = count(fixed);
        const notFixedCount = count(notFixed);
        if (fixedCount !== undefined) status.fixed = fixedCount;
        if (notFixedCount !== undefined) status.notFixed = notFixedCount;
        picker.setStatus(status);
        // Any state change can move notes (sent → working → fixed); re-read them.
        picker.refresh();
      }
    };
    // EventSource reconnects by itself; only an unbroken run of failures means
    // the helper is gone rather than restarting a connection.
    events.onerror = () => {
      errors += 1;
      if (errors < MAX_STREAM_ERRORS) return;
      events.close();
      picker.setStatus({ state: "off" });
    };
  }

  let closed = false;
  return {
    picker,
    close() {
      if (closed) return;
      closed = true;
      stream?.close();
      picker.destroy();
      buffer.uninstall();
      transport.destroy();
    },
  };
}

boot(typeof document === "undefined" ? null : (document.currentScript as HTMLScriptElement | null));
