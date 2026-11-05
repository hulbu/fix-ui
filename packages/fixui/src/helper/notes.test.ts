import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { FeedbackEntry } from "../core/entry.js";
import { InvalidNoteError, addNotes, deleteNote, withLock, claim, listNotes, markSent, releaseBatch, settle } from "./notes.js";
import { ensureGitignore, findAppRoot, stateDir } from "./paths.js";

const entry = (id: string, over: Partial<FeedbackEntry> = {}): FeedbackEntry => ({
  v: 1,
  id,
  note: `note ${id}`,
  selector: "main > button",
  url: "http://localhost:3000/",
  viewport: { width: 1000, height: 800 },
  userAgent: "test",
  createdAt: "2026-01-01T00:00:00.000Z",
  ...over,
});

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "fixui-notes-"));
});

describe("notes store", () => {
  it("add then list keeps order", async () => {
    await addNotes(root, [entry("n1"), entry("n2")], "unsent");
    await addNotes(root, [entry("n3")], "sent");
    const all = await listNotes(root);
    expect(all.map((n) => [n.id, n.status])).toEqual([
      ["n1", "unsent"],
      ["n2", "unsent"],
      ["n3", "sent"],
    ]);
    expect((await listNotes(root, ["sent"])).map((n) => n.id)).toEqual(["n3"]);
    expect(all[0]!.updatedAt).toEqual(expect.any(String));
  });

  it("deleteNote removes an unsent or sent note, and nothing an agent has touched", async () => {
    await addNotes(root, [entry("u"), entry("w"), entry("f"), entry("x")], "unsent");
    await addNotes(root, [entry("s")], "sent");
    await claim(root, ["w", "f", "x"], "b1");
    await settle(root, "b1", ["f"]); // f fixed, w and x not-fixed
    await claim(root, ["w"], "b2"); // w working again

    expect(await deleteNote(root, "u")).toBe(true);
    expect(await deleteNote(root, "s")).toBe(true);
    expect(await deleteNote(root, "w")).toBe(false); // working
    expect(await deleteNote(root, "f")).toBe(false); // fixed
    expect(await deleteNote(root, "x")).toBe(false); // not-fixed
    expect(await deleteNote(root, "nope")).toBe(false);
    expect((await listNotes(root)).map((n) => n.id)).toEqual(["w", "f", "x"]);
  });

  it("lists nothing when no file exists", async () => {
    expect(await listNotes(root)).toEqual([]);
  });

  it("markSent moves unsent notes to sent", async () => {
    await addNotes(root, [entry("n1"), entry("n2")], "unsent");
    const moved = await markSent(root, ["n1"]);
    expect(moved.map((n) => n.id)).toEqual(["n1"]);
    expect((await listNotes(root)).map((n) => n.status)).toEqual(["sent", "unsent"]);
  });

  it("claim is exclusive", async () => {
    await addNotes(root, [entry("n1"), entry("n2"), entry("n3")], "sent");
    const [a, b] = await Promise.all([claim(root, "all-open", "A"), claim(root, "all-open", "B")]);
    const ids = [...a, ...b].map((n) => n.id).sort();
    expect(ids).toEqual(["n1", "n2", "n3"]);
    expect(a.length === 0 || b.length === 0).toBe(true);
    expect((await listNotes(root, ["working"])).length).toBe(3);
  });

  it("claim by ids skips notes that are not open", async () => {
    await addNotes(root, [entry("n1"), entry("n2")], "sent");
    await claim(root, ["n1"], "A");
    const got = await claim(root, ["n1", "n2"], "B");
    expect(got.map((n) => n.id)).toEqual(["n2"]);
    expect(got[0]!.batchId).toBe("B");
  });

  it("settle partial", async () => {
    await addNotes(root, [entry("n1"), entry("n2"), entry("n3")], "sent");
    await claim(root, ["n1", "n2"], "b");
    const res = await settle(root, "b", ["n1"], "done it");
    expect(res).toEqual({ fixed: 1, notFixed: 1 });
    const all = await listNotes(root);
    expect(all.map((n) => n.status)).toEqual(["fixed", "not-fixed", "sent"]);
    expect(all[0]!.summary).toBe("done it");
  });

  it("settle all", async () => {
    await addNotes(root, [entry("n1"), entry("n2")], "sent");
    await claim(root, "all-open", "b");
    expect(await settle(root, "b", "all")).toEqual({ fixed: 2, notFixed: 0 });
  });

  it("not-fixed notes are claimable again", async () => {
    await addNotes(root, [entry("n1")], "sent");
    await claim(root, "all-open", "b");
    await settle(root, "b", []);
    expect((await claim(root, "all-open", "c")).map((n) => n.id)).toEqual(["n1"]);
  });

  it("release stale claims", async () => {
    await addNotes(root, [entry("n1"), entry("n2")], "sent");
    await claim(root, "all-open", "b");
    expect(await releaseBatch(root, "b")).toBe(2);
    expect((await listNotes(root)).map((n) => n.status)).toEqual(["sent", "sent"]);
  });

  it("rejects invalid entry", async () => {
    await expect(addNotes(root, [entry("n1", { selector: "" })], "unsent")).rejects.toBeInstanceOf(InvalidNoteError);
    expect(await listNotes(root)).toEqual([]);
  });

  it("add is idempotent by id", async () => {
    await addNotes(root, [entry("n1")], "sent");
    await claim(root, "all-open", "b");
    const added = await addNotes(root, [entry("n1"), entry("n2"), entry("n2")], "unsent");
    expect(added.map((n) => n.id)).toEqual(["n2"]);
    expect((await listNotes(root)).map((n) => [n.id, n.status])).toEqual([
      ["n1", "working"],
      ["n2", "unsent"],
    ]);
  });

  it("concurrent waiters on a stale lock stay mutually exclusive", async () => {
    const { mkdir, utimes } = await import("node:fs/promises");
    const lock = join(stateDir(root), "notes.lock.d");
    await mkdir(lock, { recursive: true });
    const old = new Date(Date.now() - 120_000);
    await utimes(lock, old, old);
    const N = 20;
    let inside = 0;
    let maxInside = 0;
    let entered = 0;
    await Promise.all(
      Array.from({ length: N }, () =>
        withLock(root, async () => {
          inside++;
          entered++;
          maxInside = Math.max(maxInside, inside);
          await new Promise((r) => setTimeout(r, 2));
          inside--;
        }),
      ),
    );
    expect(entered).toBe(N);
    expect(maxInside).toBe(1);
    await Promise.all(Array.from({ length: N }, (_, i) => addNotes(root, [entry(`c${i}`)], "unsent")));
    expect((await listNotes(root)).length).toBe(N);
  });

  it("recovers from a stale lock", async () => {
    const { mkdir, utimes } = await import("node:fs/promises");
    const lock = join(stateDir(root), "notes.lock.d");
    await mkdir(lock, { recursive: true });
    const old = new Date(Date.now() - 120_000);
    await utimes(lock, old, old);
    await addNotes(root, [entry("n1")], "unsent");
    expect((await listNotes(root)).length).toBe(1);
  });
});

describe("paths", () => {
  it("ensureGitignore is idempotent", async () => {
    expect(await ensureGitignore(root)).toBe(true);
    expect(await ensureGitignore(root)).toBe(false);
    const lines = (await readFile(join(root, ".gitignore"), "utf8")).split("\n").filter((l) => l === ".fix-ui/");
    expect(lines).toHaveLength(1);
  });

  it("ensureGitignore appends to an existing file without trailing newline", async () => {
    await writeFile(join(root, ".gitignore"), "node_modules");
    await ensureGitignore(root);
    expect(await readFile(join(root, ".gitignore"), "utf8")).toBe("node_modules\n.fix-ui/\n");
  });

  it("findAppRoot walks up to the dev-script package", async () => {
    const { mkdir } = await import("node:fs/promises");
    await writeFile(join(root, "package.json"), JSON.stringify({ scripts: { dev: "x" } }));
    const deep = join(root, "src", "a");
    await mkdir(deep, { recursive: true });
    await writeFile(join(root, "src", "package.json"), JSON.stringify({ scripts: {} }));
    expect(await findAppRoot(deep)).toBe(root);
    expect(await findAppRoot(deep, root)).toBe(root);
  });

  it("findAppRoot falls back to start", async () => {
    expect(await findAppRoot(root)).toBe(root);
  });
});
