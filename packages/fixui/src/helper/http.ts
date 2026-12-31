/**
 * The generic HTTP plumbing shared by fix-ui's local servers: loopback binding,
 * the Host check against DNS rebinding, the token gate, CORS, capped JSON
 * bodies and a small route table. Nothing here knows about notes or reviews.
 */
import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

export const HOST = "127.0.0.1";

export const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "access-control-allow-headers": "content-type, x-fixui-token",
};

/** An entry is read by an LLM every time it is acted on, and buffered here
 *  before it is written; both are reasons a page may not send megabytes. */
export const MAX_BODY_BYTES = 256 * 1024;

export function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    ...CORS_HEADERS,
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

/** Answer a CORS preflight. */
export function sendPreflight(res: ServerResponse): void {
  res.writeHead(204, CORS_HEADERS);
  res.end();
}

/** Body over `MAX_BODY_BYTES`. Answered as 413 wherever a route reads a body. */
export class PayloadTooLargeError extends Error {
  constructor() {
    super(`request body exceeds ${MAX_BODY_BYTES} bytes`);
    this.name = "PayloadTooLargeError";
  }
}

/**
 * Read a JSON object body. `null` means "not a JSON object" — malformed,
 * a scalar, an array or empty — which is always a 400 at this boundary;
 * `PayloadTooLargeError` is a 413.
 *
 * Past the cap the chunks are dropped rather than buffered, so the memory this
 * can cost is bounded by the cap plus one chunk however much a caller sends.
 * The stream is still drained to the end: on loopback the wasted bytes are
 * nothing next to answering a caller that is still writing its body with a
 * clean 413 instead of a connection reset.
 */
export async function readJsonRecord(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  let overflowed = false;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > MAX_BODY_BYTES) {
      overflowed = true;
      chunks.length = 0;
      continue;
    }
    chunks.push(buffer);
  }
  if (overflowed) throw new PayloadTooLargeError();
  if (chunks.length === 0) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  return parsed as Record<string, unknown>;
}

export function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** Answer a failed request: 413 for an oversized body, 500 for anything else. */
export function fail(res: ServerResponse, cause: unknown): void {
  if (res.headersSent) res.end();
  else if (cause instanceof PayloadTooLargeError) {
    sendJson(res, 413, { ok: false, error: errorText(cause) });
  } else sendJson(res, 500, { ok: false, error: errorText(cause) });
}

/** Constant-time compare that tolerates unequal lengths. */
export function secretEquals(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  // timingSafeEqual throws on a length mismatch, and the length of a token is
  // not the secret — compare against a same-length buffer, then require equal
  // lengths, so a wrong guess costs the same time whatever its length.
  const padded = Buffer.alloc(b.length);
  a.copy(padded);
  return timingSafeEqual(padded, b) && a.length === b.length;
}

/**
 * The token gate: `?token=` or `x-fixui-token`. The query form exists because
 * `EventSource` and `<script src>` cannot set headers. An empty or missing
 * `expected` means the gate is open, which is only ever right in a test.
 */
export function hasToken(req: IncomingMessage, url: URL, expected: string | undefined): boolean {
  if (expected === undefined || expected === "") return true;
  const header = req.headers["x-fixui-token"];
  const provided = url.searchParams.get("token") ?? (typeof header === "string" ? header : null);
  return provided !== null && secretEquals(provided, expected);
}

/**
 * DNS rebinding is the attack this closes: a name the attacker controls that
 * resolves to 127.0.0.1 makes the browser treat the server as same-origin, and
 * every CORS decision becomes irrelevant. A browser always sends the *name it
 * dialed* as `Host`, so refusing anything but loopback refuses exactly that —
 * and costs a legitimate caller nothing.
 */
export function loopbackHost(req: IncomingMessage, port: number): boolean {
  const host = req.headers.host;
  if (typeof host !== "string") return false;
  // The port is part of the check: a rebound name on the right port is still
  // the wrong name. Port 80 is allowed to be implicit, as HTTP requires.
  const allowed =
    port === 80
      ? ["127.0.0.1", "localhost", "127.0.0.1:80", "localhost:80"]
      : [`127.0.0.1:${port}`, `localhost:${port}`];
  return allowed.includes(host.toLowerCase());
}

function normalizePath(pathname: string): string {
  return pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
}

function decodeSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value; // an undecodable escape is just an id that matches nothing
  }
}

interface Route<H> {
  method: string;
  segments: string[];
  handler: H;
}

function matchRoute<H>(route: Route<H>, segments: string[]): Record<string, string> | null {
  if (route.segments.length !== segments.length) return null;
  const params: Record<string, string> = {};
  for (const [index, expected] of route.segments.entries()) {
    const actual = segments[index]!;
    if (!expected.startsWith(":")) {
      if (expected !== actual) return null;
      continue;
    }
    if (actual === "") return null;
    params[expected.slice(1)] = decodeSegment(actual);
  }
  return params;
}

export interface RouteTable<H> {
  /** Register a route; `:name` segments become `params.name`. */
  add(method: string, pattern: string, handler: H): void;
  /** First route registered for this method and path, or null. */
  match(method: string | undefined, pathname: string): { handler: H; params: Record<string, string> } | null;
}

export function createRouteTable<H>(): RouteTable<H> {
  const routes: Route<H>[] = [];
  return {
    add(method, pattern, handler) {
      routes.push({ method, segments: normalizePath(pattern).split("/"), handler });
    },
    match(method, pathname) {
      const segments = normalizePath(pathname).split("/");
      for (const route of routes) {
        if (route.method !== method) continue;
        const params = matchRoute(route, segments);
        if (params) return { handler: route.handler, params };
      }
      return null;
    },
  };
}
