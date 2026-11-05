import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const dist = (name: string): string =>
  readFileSync(fileURLToPath(new URL(`../../dist/${name}`, import.meta.url)), "utf8");

describe("bundles", () => {
  it("helper bundle has a shebang and no bare imports", () => {
    const src = dist("fixui.mjs");
    expect(src.startsWith("#!/usr/bin/env node\n")).toBe(true);
    const specifiers = [
      ...src.matchAll(/\bfrom\s*["']([^"']+)["']/g),
      ...src.matchAll(/\bimport\s*["']([^"']+)["']/g),
    ].map((m) => m[1]!);
    expect(specifiers.filter((s) => !s.startsWith("node:"))).toEqual([]);
  });

  it("dist holds only the two bundles (build cleans it first)", () => {
    expect(readdirSync(fileURLToPath(new URL("../../dist", import.meta.url))).sort()).toEqual(["fixui.mjs", "page.js"]);
  });

  it("page bundle is an IIFE", () => {
    expect(dist("page.js")).toMatch(/^(?:"use strict";)?\s*\(\(\)\s*=>/);
  });
});
