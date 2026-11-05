import { cp, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AnchorNotFoundError, NoTargetError, UnterminatedBlockError, detectConfig, inject, injectedFiles, remove } from "./inject.js";

const fixtures = join(dirname(fileURLToPath(import.meta.url)), "__fixtures__");

async function copy(name: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "fixui-inject-"));
  await cp(join(fixtures, name), dir, { recursive: true });
  return dir;
}
const count = (s: string, sub: string): number => s.split(sub).length - 1;

describe("inject", () => {
  it("detects next app router under src", async () => {
    const dir = await copy("next-app");
    expect(await detectConfig(dir)).toEqual({ files: ["src/app/layout.tsx"], insertBefore: "</body>", syntax: "jsx" });
  });

  it("detects next app router at root and vite html", async () => {
    expect((await detectConfig(await copy("next-app-root"))).files).toEqual(["app/layout.tsx"]);
    expect(await detectConfig(await copy("vite"))).toMatchObject({ files: ["index.html"], syntax: "html" });
  });

  it("lists every path tried when nothing matches", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fixui-inject-"));
    await expect(detectConfig(dir)).rejects.toThrow(NoTargetError);
    await expect(detectConfig(dir)).rejects.toThrow("index.html");
  });

  it("inject jsx before </body>", async () => {
    const dir = await copy("next-app");
    expect(await inject(dir, 4000, "tok")).toEqual(["src/app/layout.tsx"]);
    const text = await readFile(join(dir, "src/app/layout.tsx"), "utf8");
    expect(text).toContain("{/* fix-ui-start */}");
    expect(text).toContain('process.env.NODE_ENV === "development"');
    expect(text).toContain("127.0.0.1:4000/page.js?token=tok");
    expect(text).toContain("fix-ui is off — run /fix open");
    expect(text.indexOf("fix-ui-end")).toBeLessThan(text.indexOf("</body>"));
  });

  it("inject html before </body>", async () => {
    const dir = await copy("vite");
    await inject(dir, 4000, "tok");
    const text = await readFile(join(dir, "index.html"), "utf8");
    expect(text).toContain("<!-- fix-ui-start -->");
    expect(text.indexOf("<!-- fix-ui-end -->")).toBeLessThan(text.indexOf("</body>"));
  });

  it("reinject replaces existing block", async () => {
    const dir = await copy("next-app");
    await inject(dir, 1, "a");
    await inject(dir, 2, "b");
    const text = await readFile(join(dir, "src/app/layout.tsx"), "utf8");
    expect(count(text, "fix-ui-start")).toBe(1);
    expect(text).toContain("127.0.0.1:2/page.js");
    expect(text).not.toContain("127.0.0.1:1/page.js");
  });

  it("remove restores original bytes", async () => {
    for (const name of ["next-app", "vite"]) {
      const dir = await copy(name);
      const file = name === "vite" ? "index.html" : "src/app/layout.tsx";
      const before = await readFile(join(dir, file), "utf8");
      await inject(dir, 4000, "tok");
      expect(await remove(dir)).toEqual([file]);
      expect(await readFile(join(dir, file), "utf8")).toBe(before);
    }
  });

  it("remove after user edits", async () => {
    const dir = await copy("next-app");
    const file = join(dir, "src/app/layout.tsx");
    await inject(dir, 4000, "tok");
    const edited = (await readFile(file, "utf8")).replace("{children}", "<Header />\n        {children}");
    await writeFile(file, edited);
    await remove(dir);
    const after = await readFile(file, "utf8");
    expect(after).toContain("<Header />");
    expect(after).not.toContain("fix-ui");
  });

  it("missing anchor", async () => {
    const dir = await copy("no-anchor");
    await expect(inject(dir, 1, "t")).rejects.toThrow(AnchorNotFoundError);
    await expect(inject(dir, 1, "t")).rejects.toThrow("index.html");
  });

  it("start marker without end marker is an error naming the file", async () => {
    const dir = await copy("vite");
    await writeFile(join(dir, "index.html"), "<body>\n<!-- fix-ui-start -->\n</body>\n");
    await expect(remove(dir)).rejects.toThrow(UnterminatedBlockError);
    await expect(remove(dir)).rejects.toThrow("index.html");
  });

  it("injectedFiles finds markers", async () => {
    const dir = await copy("vite");
    expect(await injectedFiles(dir)).toEqual([]);
    await inject(dir, 4000, "tok");
    expect(await injectedFiles(dir)).toEqual(["index.html"]);
    await remove(dir);
    expect(await injectedFiles(dir)).toEqual([]);
  });
});
