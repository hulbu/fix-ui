import { cp, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { transform } from "esbuild";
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

  it("one-line jsx body: block goes inside <body>, parses as TSX, and remove restores the bytes", async () => {
    const dir = await copy("next-app");
    const file = join(dir, "src/app/layout.tsx");
    const before = [
      "export default function RootLayout({ children }: { children: React.ReactNode }) {",
      "  return (",
      '    <html lang="en">',
      "      <body className={inter.className}>{children}</body>",
      "    </html>",
      "  );",
      "}",
      "",
    ].join("\n");
    await writeFile(file, before);
    await inject(dir, 4000, "tok");
    const text = await readFile(file, "utf8");
    expect(text.indexOf("fix-ui-start")).toBeGreaterThan(text.indexOf("<body"));
    expect(text.indexOf("fix-ui-end")).toBeLessThan(text.indexOf("</body>"));
    expect(text).toContain("      <body className={inter.className}>{children}\n");
    expect(text).toContain("\n      </body>\n");
    await expect(transform(text, { loader: "tsx" })).resolves.toBeDefined();
    expect(await injectedFiles(dir)).toEqual(["src/app/layout.tsx"]);
    await inject(dir, 4001, "tok"); // reinject over an inline block
    expect(count(await readFile(file, "utf8"), "fix-ui-start")).toBe(1);
    expect(await remove(dir)).toEqual(["src/app/layout.tsx"]);
    expect(await readFile(file, "utf8")).toBe(before);
  });

  it("one-line html page: block goes inside <body> and remove restores the bytes", async () => {
    const dir = await copy("vite");
    const file = join(dir, "index.html");
    const before = '<!doctype html><html><head><title>x</title></head><body><div id="root"></div></body></html>\r\n';
    await writeFile(file, before);
    await inject(dir, 4000, "tok");
    const text = await readFile(file, "utf8");
    expect(text.indexOf("<!-- fix-ui-start")).toBeGreaterThan(text.indexOf("<body>"));
    expect(text.indexOf("<!-- fix-ui-end -->")).toBeLessThan(text.indexOf("</body>"));
    expect(await remove(dir)).toEqual(["index.html"]);
    expect(await readFile(file, "utf8")).toBe(before);
  });

  it("lines that only mention the marker words are never removed", async () => {
    const dir = await copy("vite");
    const file = join(dir, "index.html");
    const before = "<body>\n<p>see fix-ui-start in the docs</p>\n<p>and fix-ui-end too</p>\n</body>\n";
    await writeFile(file, before);
    expect(await injectedFiles(dir)).toEqual([]);
    await inject(dir, 4000, "tok");
    expect(await remove(dir)).toEqual(["index.html"]);
    expect(await readFile(file, "utf8")).toBe(before);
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
