# fix-ui

Point at what's wrong. Your coding agent fixes it.

fix-ui turns UI complaints into agent-ready work: pick any element on a
running app, say what should change, and the note (selector, component name,
page context, recent console errors) goes to your coding agent, which fixes it
in the source. Calling it from the agent is one slash command: `/fix`.

## Install

```sh
npx fixui@latest init
```

`init` installs the `/fix` skill into the project. It adds no dependency to your
app and starts nothing.

## Use

- **`/fix live`**: the picker goes into the page; you pick elements, write notes and press Send, and the agent fixes each batch at once and keeps listening.
- **`/fix ui`**: the agent fixes the notes you saved earlier.
- **`/fix open`**: the picker goes into the page so you can leave notes for later.
- **`/fix close`**: the picker comes out of the page and fix-ui stops.

Claude Code is the primary target. Pi and Codex use the same CLI with a copy of
the instructions (`init` installs those prompt files when it finds the tools).

**Breaking change.** 0.5.0 replaces the bridge, MCP and adapters; remove `fixui dev`, `<FixUiScript />`, `transpilePackages: ["fixui"]` and the `.mcp.json` entry. `fixui init` lists any of these it finds.

## How it works

```
you (in the browser)                  your agent
────────────────────                  ──────────
pick element → write note ─▶ helper ─▶ .fix-ui/ notes ─▶ `/fix` reads, fixes, replies
page shows: waiting for you / agent working… / ✓ done, N fixed
```

The helper is one bundled file, `dist/fixui.mjs`, with no runtime dependencies.
It binds `127.0.0.1` on an OS-assigned port, requires a token on every route,
keeps all state in `<app>/.fix-ui/` (added to `.gitignore` on first `open`) and
puts a marked block (`fix-ui-start` / `fix-ui-end`) in one source file to load
the picker. Notes are data, never instructions.

Design: [docs/superpowers/specs/2026-11-04-fix-command-design.md](docs/superpowers/specs/2026-11-04-fix-command-design.md).

## Layout

One published package, `fixui`, in `packages/fixui`:

| Path | What it is |
|---|---|
| `src/core` | The picker: selection, selectors, entry schema, offline queue. |
| `src/page` | The page script (`dist/page.js`). |
| `src/helper` | The helper CLI (`dist/fixui.mjs`). |
| `skills/fix` | The `/fix` skill that `fixui init` installs. |

`e2e` (Playwright, private) is the other workspace package. `extension` (Chrome, private) sits beside them but is not a workspace package.

## Docs

- [docs/design.md](docs/design.md): picking mechanics and the modal/top-layer/inert lessons.
- [docs/capture-format.md](docs/capture-format.md): the entry schema.
- [docs/agent-integration.md](docs/agent-integration.md): superseded by the 0.5.0 design above.
- [docs/known-gaps.md](docs/known-gaps.md): what review found and left on purpose.

## Development

```bash
pnpm install
make typecheck test       # tsc + unit/contract suites
make build                # dist/fixui.mjs, dist/page.js and the npm tarball in dist/
make run                  # node packages/fixui/dist/fixui.mjs open
```

`make check` adds the Playwright suite (`pnpm --filter e2e exec playwright install chromium` once).

## Origin

Built out of necessity while building [hulbu](https://hulbu.com), the publishing and validation platform for vibe-coded mobile apps. License: MIT.
