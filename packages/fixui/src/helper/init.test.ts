import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runInit } from "./init.js";

const DIST = fileURLToPath(new URL("../../dist", import.meta.url));
const SKILL_SOURCE = fileURLToPath(new URL("../../skills/fix", import.meta.url));
const CLI = join(DIST, "fixui.mjs");

let project: string;
let codexHome: string;
/** A PATH with no `pi` on it, so the machine running the tests does not decide. */
let emptyPath: string;

beforeEach(async () => {
  project = await mkdtemp(join(tmpdir(), "fixui-init-"));
  codexHome = join(await mkdtemp(join(tmpdir(), "fixui-codex-")), "missing");
  emptyPath = await mkdtemp(join(tmpdir(), "fixui-path-"));
  await writeFile(join(project, "package.json"), JSON.stringify({ name: "app", scripts: { dev: "vite" } }, null, 2));
});
afterEach(async () => {
  for (const dir of [project, join(codexHome, ".."), emptyPath]) await rm(dir, { recursive: true, force: true });
});

const init = () => runInit({ project, codexHome, bundleDir: DIST, path: emptyPath });
const exists = (p: string) => stat(p).then(() => true, () => false);

/** Every file under `dir`, relative, sorted, with its bytes. */
async function snapshot(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (rel: string): Promise<void> => {
    for (const e of await readdir(join(dir, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(r);
      else out[r] = await readFile(join(dir, r), "utf8");
    }
  };
  await walk("");
  return out;
}

/** The frontmatter block as a flat map; enough YAML for `key: value` and `key: "quoted"`. */
function frontmatter(text: string): Record<string, string> {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!m) throw new Error("no frontmatter");
  const out: Record<string, string> = {};
  for (const line of m[1]!.split("\n")) {
    const kv = /^([a-z-]+):\s*(.*)$/.exec(line);
    if (!kv) throw new Error(`not a key: value line: ${line}`);
    const raw = kv[2]!;
    out[kv[1]!] = raw.startsWith('"') ? (JSON.parse(raw) as string) : raw;
  }
  return out;
}

describe("runInit", () => {
  it("installs skill and scripts", async () => {
    const result = await init();
    const skill = join(project, ".claude/skills/fix");
    for (const f of ["SKILL.md", "live.md", "ui.md", "open.md", "setup.md"]) {
      expect(await readFile(join(skill, f), "utf8")).toBe(await readFile(join(SKILL_SOURCE, f), "utf8"));
    }
    expect(await readFile(join(skill, "scripts/fixui.mjs"))).toEqual(await readFile(join(DIST, "fixui.mjs")));
    expect(await readFile(join(skill, "scripts/page.js"))).toEqual(await readFile(join(DIST, "page.js")));
    expect(await exists(join(skill, "prompts"))).toBe(false);
    expect(await readFile(join(project, ".gitignore"), "utf8")).toContain(".fix-ui/");
    expect(result.installed).toContain(".claude/skills/fix/");
    expect(await exists(join(project, ".pi"))).toBe(false);
    expect(await exists(codexHome)).toBe(false);
  });

  it("idempotent", async () => {
    const first = await init();
    const before = await snapshot(project);
    const second = await init();
    expect(await snapshot(project)).toEqual(before);
    expect(second.installed).toEqual(first.installed);
  });

  it("writes pi prompt only when pi project", async () => {
    await init();
    expect(await exists(join(project, ".pi/prompts/fix.md"))).toBe(false);
    await mkdir(join(project, ".pi"));
    const result = await init();
    expect(await readFile(join(project, ".pi/prompts/fix.md"), "utf8")).toBe(
      await readFile(join(SKILL_SOURCE, "prompts/pi-fix.md"), "utf8"),
    );
    expect(result.installed).toContain(".pi/prompts/fix.md");
  });

  it("writes pi prompt when pi is on PATH", async () => {
    await writeFile(join(emptyPath, "pi"), "#!/bin/sh\n", { mode: 0o755 });
    await init();
    expect(await exists(join(project, ".pi/prompts/fix.md"))).toBe(true);
  });

  it("writes codex prompt only when the codex home exists", async () => {
    await mkdir(codexHome);
    const result = await init();
    expect(await readFile(join(codexHome, "prompts/fix.md"), "utf8")).toBe(
      await readFile(join(SKILL_SOURCE, "prompts/codex-fix.md"), "utf8"),
    );
    expect(result.installed).toContain(join(codexHome, "prompts/fix.md"));
  });

  it("reports legacy wiring", async () => {
    const pkg = JSON.stringify({ name: "app", scripts: { dev: "fixui dev -- next dev" } }, null, 2);
    await writeFile(join(project, "package.json"), pkg);
    await mkdir(join(project, "app"));
    const layout = 'import { FixUiScript } from "fixui/next";\nexport default function L() { return <FixUiScript />; }\n';
    await writeFile(join(project, "app/layout.tsx"), layout);
    const mcp = JSON.stringify({ mcpServers: { fixui: { command: "fixui" } } });
    await writeFile(join(project, ".mcp.json"), mcp);
    const nextConfig = 'export default { transpilePackages: ["fixui"] };\n';
    await writeFile(join(project, "next.config.mjs"), nextConfig);

    const result = await init();
    const legacy = result.legacy.join("\n");
    expect(legacy).toContain("package.json");
    expect(legacy).toContain("fixui dev -- next dev");
    expect(legacy).toContain("app/layout.tsx");
    expect(legacy).toContain(".mcp.json");
    expect(legacy).toContain("next.config.mjs");
    expect(await readFile(join(project, "package.json"), "utf8")).toBe(pkg);
    expect(await readFile(join(project, "app/layout.tsx"), "utf8")).toBe(layout);
    expect(await readFile(join(project, ".mcp.json"), "utf8")).toBe(mcp);
    expect(await readFile(join(project, "next.config.mjs"), "utf8")).toBe(nextConfig);
  });

  it("reports legacy wiring in workspace packages", async () => {
    await writeFile(join(project, "pnpm-workspace.yaml"), 'packages:\n  - "apps/*"\n  - packages/ui\n');
    await mkdir(join(project, "apps/web"), { recursive: true });
    const web = JSON.stringify({ name: "web", scripts: { dev: "fixui dev -- vite" } });
    await writeFile(join(project, "apps/web/package.json"), web);
    await mkdir(join(project, "packages/ui"), { recursive: true });
    await writeFile(join(project, "packages/ui/package.json"), JSON.stringify({ name: "ui", devDependencies: { fixui: "^0.4.0" } }));
    await mkdir(join(project, "site"));
    await writeFile(join(project, "site/package.json"), JSON.stringify({ name: "site", dependencies: { fixui: "0.4.0" } }));

    const legacy = (await init()).legacy.join("\n");
    expect(legacy).toContain('apps/web/package.json: script "dev" runs "fixui dev -- vite"');
    expect(legacy).toContain("packages/ui/package.json");
    expect(legacy).toContain("site/package.json");
    expect(legacy).toContain("fixui");
    expect(await readFile(join(project, "apps/web/package.json"), "utf8")).toBe(web);
  });

  it("reports nothing legacy in a clean project", async () => {
    expect((await init()).legacy).toEqual([]);
  });

  it("removes the legacy fix-ui skill", async () => {
    await mkdir(join(project, ".claude/skills/fix-ui"), { recursive: true });
    await writeFile(join(project, ".claude/skills/fix-ui/SKILL.md"), "---\nname: fix-ui\n---\n");
    const result = await init();
    expect(await exists(join(project, ".claude/skills/fix-ui"))).toBe(false);
    expect(result.removed).toEqual([".claude/skills/fix-ui/"]);
  });

  it("refuses to replace a .claude/skills/fix that is not fix-ui's", async () => {
    const other = join(project, ".claude/skills/fix");
    await mkdir(other, { recursive: true });
    await writeFile(join(other, "SKILL.md"), "---\nname: fix\n---\nSomeone else's skill.\n");
    await expect(init()).rejects.toThrow(/not fix-ui's; move it aside/);
    expect(await readFile(join(other, "SKILL.md"), "utf8")).toContain("Someone else's skill.");
    expect(await exists(join(other, "scripts"))).toBe(false);
  });

  it("leaves no temp folders behind", async () => {
    await init();
    await init();
    expect((await readdir(join(project, ".claude/skills"))).sort()).toEqual(["fix"]);
  });

  it("drops files a previous version installed", async () => {
    await init();
    await writeFile(join(project, ".claude/skills/fix/stale.md"), "old");
    await init();
    expect(await exists(join(project, ".claude/skills/fix/stale.md"))).toBe(false);
  });

  it("fails clearly when the skill source is missing", async () => {
    const lonely = await mkdtemp(join(tmpdir(), "fixui-bundle-"));
    try {
      await expect(runInit({ project, codexHome, bundleDir: lonely, path: emptyPath })).rejects.toThrow(/skill/);
    } finally {
      await rm(lonely, { recursive: true, force: true });
    }
  });
});

describe("SKILL.md", () => {
  it("SKILL.md frontmatter parses", async () => {
    const fm = frontmatter(await readFile(join(SKILL_SOURCE, "SKILL.md"), "utf8"));
    expect(fm.name).toBe("fix");
    expect(fm.description!.length).toBeGreaterThan(0);
    expect(fm.description!.length).toBeLessThan(1024);
    expect(fm["argument-hint"]).toBe("live | ui | open | close");
  });
});

describe("fixui init (CLI)", () => {
  it("installs into --project and prints one JSON object", async () => {
    const json = await new Promise<any>((resolve, reject) => {
      execFile(
        process.execPath,
        [CLI, "init", "--project", project],
        { env: { ...process.env, PATH: emptyPath, HOME: join(codexHome, "..") } },
        (error, stdout) => {
          try {
            resolve({ code: error ? 1 : 0, ...JSON.parse(stdout) });
          } catch {
            reject(new Error(`not JSON: ${stdout}`));
          }
        },
      );
    });
    expect(json.code).toBe(0);
    expect(json.ok).toBe(true);
    expect(json.installed).toContain(".claude/skills/fix/");
    expect(json.legacy).toEqual([]);
    expect(json._instructions).toMatch(/\/fix live/);
    expect(await exists(join(project, ".claude/skills/fix/scripts/fixui.mjs"))).toBe(true);
  });

  it("prints ok:false when the skill folder is someone else's", async () => {
    await mkdir(join(project, ".claude/skills/fix"), { recursive: true });
    await writeFile(join(project, ".claude/skills/fix/SKILL.md"), "other\n");
    const json = await new Promise<any>((resolve) => {
      execFile(process.execPath, [CLI, "init", "--project", project], { env: { ...process.env, PATH: emptyPath, HOME: join(codexHome, "..") } }, (error, stdout) =>
        resolve({ code: error ? 1 : 0, ...JSON.parse(stdout) }),
      );
    });
    expect(json.code).toBe(1);
    expect(json.ok).toBe(false);
    expect(json.error).toMatch(/not fix-ui's/);
  });
});
