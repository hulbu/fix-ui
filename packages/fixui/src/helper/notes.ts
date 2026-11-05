import { mkdir, readFile, rename, rmdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type FeedbackEntry, validateEntry } from "../core/entry.js";
import { stateDir } from "./paths.js";

export type NoteStatus = "unsent" | "sent" | "working" | "fixed" | "not-fixed";

export interface Note extends FeedbackEntry {
  status: NoteStatus;
  batchId?: string;
  updatedAt: string;
  summary?: string;
}

export class InvalidNoteError extends Error {
  constructor(message = "invalid note: entry failed validation") {
    super(message);
    this.name = "InvalidNoteError";
  }
}

const OPEN: NoteStatus[] = ["unsent", "sent", "not-fixed"];
const LOCK_STALE_MS = 5000;
const LOCK_TIMEOUT_MS = 10_000;

const notesFile = (appRoot: string): string => join(stateDir(appRoot), "notes.jsonl");
const lockDir = (appRoot: string): string => join(stateDir(appRoot), "notes.lock.d");
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function acquire(appRoot: string): Promise<void> {
  await mkdir(stateDir(appRoot), { recursive: true });
  const lock = lockDir(appRoot);
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (let attempt = 0; ; attempt++) {
    try {
      await mkdir(lock);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    try {
      if (Date.now() - (await stat(lock)).mtimeMs > LOCK_STALE_MS) {
        await rmdir(lock).catch(() => undefined);
        continue;
      }
    } catch {
      continue; // released between mkdir and stat
    }
    if (Date.now() > deadline) throw new Error("timed out waiting for the notes lock");
    await sleep(Math.min(5 + attempt * 5, 50));
  }
}

async function withLock<T>(appRoot: string, fn: () => Promise<T>): Promise<T> {
  await acquire(appRoot);
  try {
    return await fn();
  } finally {
    await rmdir(lockDir(appRoot)).catch(() => undefined);
  }
}

async function readNotes(appRoot: string): Promise<Note[]> {
  let text: string;
  try {
    text = await readFile(notesFile(appRoot), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Note);
}

async function writeNotes(appRoot: string, notes: Note[]): Promise<void> {
  const file = notesFile(appRoot);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, notes.map((n) => `${JSON.stringify(n)}\n`).join(""));
  await rename(tmp, file);
}

/** Read-modify-write under the lock; `change` mutates the notes in place. */
async function mutate<T>(appRoot: string, change: (notes: Note[], now: string) => T): Promise<T> {
  return withLock(appRoot, async () => {
    const notes = await readNotes(appRoot);
    const result = change(notes, new Date().toISOString());
    await writeNotes(appRoot, notes);
    return result;
  });
}

export async function addNotes(appRoot: string, entries: FeedbackEntry[], status: "unsent" | "sent"): Promise<Note[]> {
  for (const entry of entries) if (!validateEntry(entry)) throw new InvalidNoteError();
  return mutate(appRoot, (notes, now) => {
    const added = entries.map((entry): Note => {
      const { project: _wireOnly, ...rest } = entry;
      return { ...rest, status, updatedAt: now };
    });
    notes.push(...added);
    return added;
  });
}

export async function listNotes(appRoot: string, statuses?: NoteStatus[]): Promise<Note[]> {
  const notes = await withLock(appRoot, () => readNotes(appRoot));
  return statuses ? notes.filter((n) => statuses.includes(n.status)) : notes;
}

export async function markSent(appRoot: string, ids: string[]): Promise<Note[]> {
  return mutate(appRoot, (notes, now) => {
    const moved: Note[] = [];
    for (const note of notes) {
      if (note.status === "unsent" && ids.includes(note.id)) {
        note.status = "sent";
        note.updatedAt = now;
        moved.push({ ...note });
      }
    }
    return moved;
  });
}

export async function claim(appRoot: string, ids: string[] | "all-open", batchId: string): Promise<Note[]> {
  return mutate(appRoot, (notes, now) => {
    const claimed: Note[] = [];
    for (const note of notes) {
      if (!OPEN.includes(note.status)) continue;
      if (ids !== "all-open" && !ids.includes(note.id)) continue;
      note.status = "working";
      note.batchId = batchId;
      note.updatedAt = now;
      claimed.push({ ...note });
    }
    return claimed;
  });
}

export async function settle(
  appRoot: string,
  batchId: string,
  fixedIds: string[] | "all",
  summary?: string,
): Promise<{ fixed: number; notFixed: number }> {
  return mutate(appRoot, (notes, now) => {
    let fixed = 0;
    let notFixed = 0;
    for (const note of notes) {
      if (note.status !== "working" || note.batchId !== batchId) continue;
      const isFixed = fixedIds === "all" || fixedIds.includes(note.id);
      note.status = isFixed ? "fixed" : "not-fixed";
      note.updatedAt = now;
      if (summary !== undefined) note.summary = summary;
      if (isFixed) fixed++;
      else notFixed++;
    }
    return { fixed, notFixed };
  });
}

export async function releaseBatch(appRoot: string, batchId: string): Promise<number> {
  return mutate(appRoot, (notes, now) => {
    let released = 0;
    for (const note of notes) {
      if (note.status !== "working" || note.batchId !== batchId) continue;
      note.status = "sent";
      delete note.batchId;
      note.updatedAt = now;
      released++;
    }
    return released;
  });
}
