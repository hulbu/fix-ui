import { appendFile, mkdir, readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { stateDir } from "./paths.js";

export type EventType = "send" | "stop";
export type AckResult = "done" | "partial" | "error" | "skipped";

export interface HelperEvent {
  id: string;
  type: EventType;
  noteIds: string[];
  mode: "live" | "collect";
  at: string;
}

type Line =
  | ({ kind: "event" } & HelperEvent)
  | { kind: "delivered"; id: string; at: string }
  | { kind: "ack"; id: string; result: AckResult; at: string };

const journalFile = (appRoot: string) => join(stateDir(appRoot), "journal.jsonl");

async function readText(file: string): Promise<string> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

/** Parsed journal lines; torn or unparseable lines are skipped. */
async function readLines(appRoot: string): Promise<Line[]> {
  const lines: Line[] = [];
  for (const raw of (await readText(journalFile(appRoot))).split("\n")) {
    if (raw.trim() === "") continue;
    try {
      const parsed = JSON.parse(raw) as Line;
      if (parsed !== null && typeof parsed === "object" && typeof parsed.id === "string") lines.push(parsed);
    } catch {
      // torn line
    }
  }
  return lines;
}

async function append(appRoot: string, line: Line): Promise<void> {
  await mkdir(stateDir(appRoot), { recursive: true });
  const file = journalFile(appRoot);
  const current = await readText(file);
  // A torn last line has no newline; start our record on its own line.
  const prefix = current !== "" && !current.endsWith("\n") ? "\n" : "";
  await appendFile(file, `${prefix}${JSON.stringify(line)}\n`);
}

export async function appendEvent(appRoot: string, e: Omit<HelperEvent, "id" | "at">): Promise<HelperEvent> {
  const event: HelperEvent = { ...e, id: randomUUID(), at: new Date().toISOString() };
  await append(appRoot, { kind: "event", ...event });
  return event;
}

/** Oldest event with no ack line, whether or not it was delivered (so a crashed agent gets it again). */
export async function nextUnacked(appRoot: string): Promise<HelperEvent | undefined> {
  const lines = await readLines(appRoot);
  const acked = new Set(lines.filter((l) => l.kind === "ack").map((l) => l.id));
  for (const l of lines) {
    if (l.kind === "event" && !acked.has(l.id)) {
      const { kind: _kind, ...event } = l;
      return event;
    }
  }
  return undefined;
}

export async function markDelivered(appRoot: string, id: string): Promise<void> {
  await append(appRoot, { kind: "delivered", id, at: new Date().toISOString() });
}

export async function ack(appRoot: string, id: string, result: AckResult): Promise<void> {
  await append(appRoot, { kind: "ack", id, result, at: new Date().toISOString() });
}

export async function delivered(appRoot: string, id: string): Promise<boolean> {
  return (await readLines(appRoot)).some((l) => l.kind === "delivered" && l.id === id);
}

/** The event with this id, or undefined if the journal never recorded one. */
export async function findEvent(appRoot: string, id: string): Promise<HelperEvent | undefined> {
  for (const l of await readLines(appRoot)) {
    if (l.kind === "event" && l.id === id) {
      const { kind: _kind, ...event } = l;
      return event;
    }
  }
  return undefined;
}

export async function isAcked(appRoot: string, id: string): Promise<boolean> {
  return (await readLines(appRoot)).some((l) => l.kind === "ack" && l.id === id);
}

/**
 * Ack every unanswered `stop` as skipped. A Stop nobody polled for belongs to a
 * session that is over; left in the journal it would end the next live session
 * on its first poll.
 */
export async function skipUnansweredStops(appRoot: string): Promise<number> {
  const lines = await readLines(appRoot);
  const acked = new Set(lines.filter((l) => l.kind === "ack").map((l) => l.id));
  let skipped = 0;
  for (const l of lines) {
    if (l.kind === "event" && l.type === "stop" && !acked.has(l.id)) {
      await ack(appRoot, l.id, "skipped");
      skipped++;
    }
  }
  return skipped;
}
