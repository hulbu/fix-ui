import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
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

const ownerFile = (appRoot: string): string => join(lockDir(appRoot), "owner");

/** Take the lock; returns the owner token that proves it is still ours on release. */
async function acquire(appRoot: string): Promise<string> {
  await mkdir(stateDir(appRoot), { recursive: true });
  const lock = lockDir(appRoot);
  const token = `${process.pid}.${randomUUID()}`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (let attempt = 0; ; attempt++) {
    try {
      await mkdir(lock);
      await writeFile(ownerFile(appRoot), token);
      // A stale-breaker that raced our mkdir may have moved the directory we just made.
      if ((await readFile(ownerFile(appRoot), "utf8")) === token) return token;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // ENOENT/EINVAL/ENOTDIR: the directory was renamed away under us mid-write.
      if (code === "ENOENT" || code === "EINVAL" || code === "ENOTDIR") continue;
      if (code !== "EEXIST") throw error;
    }
    try {
      const seen = await stat(lock);
      if (Date.now() - seen.mtimeMs > LOCK_STALE_MS) {
        // Rename, never rmdir in place: rename is atomic, so exactly one waiter wins the
        // stale lock and the rest get ENOENT instead of deleting a lock someone just took.
        const moved = `${lock}.stale.${process.pid}.${randomUUID()}`;
        try {
          await rename(lock, moved);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw error;
        }
        // The path may have been re-created between our stat and rename; if what we moved
        // is not the directory we judged stale it was a live lock, so put it back.
        if ((await stat(moved)).ino !== seen.ino) {
          await rename(moved, lock).catch(() => undefined);
        } else {
          await rm(moved, { recursive: true, force: true });
        }
        continue;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; // released between mkdir and stat
      throw error;
    }
    if (Date.now() > deadline) throw new Error("timed out waiting for the notes lock");
    await sleep(Math.min(5 + attempt * 5, 50));
  }
}

async function release(appRoot: string, token: string): Promise<void> {
  // Only remove the lock if it is still ours; a stalled holder must not delete its successor's.
  const current = await readFile(ownerFile(appRoot), "utf8").catch(() => undefined);
  if (current !== token) return;
  const moved = `${lockDir(appRoot)}.done.${process.pid}.${randomUUID()}`;
  try {
    await rename(lockDir(appRoot), moved);
  } catch {
    return;
  }
  await rm(moved, { recursive: true, force: true });
}

async function withLock<T>(appRoot: string, fn: () => Promise<T>): Promise<T> {
  const token = await acquire(appRoot);
  try {
    return await fn();
  } finally {
    await release(appRoot, token);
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
    // Idempotent by id: a re-sent entry (transport retry) is skipped, its status untouched.
    const seen = new Set(notes.map((n) => n.id));
    const added: Note[] = [];
    for (const entry of entries) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      const { project: _wireOnly, ...rest } = entry;
      added.push({ ...rest, status, updatedAt: now });
    }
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
