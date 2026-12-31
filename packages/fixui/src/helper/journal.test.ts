import { appendFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ack, appendEvent, delivered, findEvent, isAcked, markDelivered, nextUnacked } from "./journal.js";
import { stateDir } from "./paths.js";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "fixui-journal-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const send = { type: "send" as const, noteIds: ["a"], mode: "live" as const };

describe("journal", () => {
  it("events come out oldest first", async () => {
    const first = await appendEvent(root, send);
    const second = await appendEvent(root, { ...send, type: "stop", noteIds: [] });
    expect(first.id).not.toBe(second.id);
    expect((await nextUnacked(root))?.id).toBe(first.id);
    await ack(root, first.id, "done");
    expect((await nextUnacked(root))?.id).toBe(second.id);
  });

  it("acked event is not returned", async () => {
    const e = await appendEvent(root, send);
    await ack(root, e.id, "done");
    expect(await nextUnacked(root)).toBeUndefined();
  });

  it("delivered but unacked is returned again", async () => {
    const e = await appendEvent(root, send);
    expect(await delivered(root, e.id)).toBe(false);
    await markDelivered(root, e.id);
    expect(await delivered(root, e.id)).toBe(true);
    expect((await nextUnacked(root))?.id).toBe(e.id);
  });

  it("finds an event by id and tells whether it was acked", async () => {
    const e = await appendEvent(root, send);
    expect(await findEvent(root, e.id)).toEqual(e);
    expect(await findEvent(root, "nope")).toBeUndefined();
    expect(await isAcked(root, e.id)).toBe(false);
    await ack(root, e.id, "done");
    expect(await isAcked(root, e.id)).toBe(true);
  });

  it("returns undefined when there is no journal", async () => {
    expect(await nextUnacked(root)).toBeUndefined();
  });

  it("survives a torn last line", async () => {
    const e = await appendEvent(root, send);
    await appendFile(join(stateDir(root), "journal.jsonl"), '{"kind":"event","id":"x","ty');
    expect((await nextUnacked(root))?.id).toBe(e.id);
    const later = await appendEvent(root, send);
    await ack(root, e.id, "done");
    expect((await nextUnacked(root))?.id).toBe(later.id);
    const lines = (await readFile(join(stateDir(root), "journal.jsonl"), "utf8")).split("\n");
    expect(lines.some((l) => l.startsWith('{"kind":"event","id":"x","ty'))).toBe(true);
  });
});
