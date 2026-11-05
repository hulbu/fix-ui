# `/fix` — fix-ui as a skill, without the always-on bridge

Date: 2026-11-04 · Status: design, approved by the founder in conversation · Repo: `hulbu/fix-ui`

## Why

fix-ui works, but not consistently. The founder points at things on the website, presses Send, and the agent
often doesn't act. From the code and the handoff notes the causes are structural, not bugs in one place:

1. **Nothing forces the loop.** Live mode is an MCP call (`start_fix_ui_session`) that the agent holds open.
   It ends on submit or after `DEFAULT_TIMEOUT_SECONDS = 600` (`src/bridge/broker.ts`), and then the agent must
   *remember* to call it again. Often it doesn't, and the next Send sits in the inbox unread.
2. **The agent doesn't know you want real-time.** Live mode is entered by trigger phrases ("start a fix ui
   session") that the agent may or may not map to the tool.
3. **The bridge's lifetime is fragile.** It only exists if the dev server was started through `fixui dev`.
   Start the dev server bare and notes silently queue in the browser. This has bitten at least two agents.
4. **Too many moving parts in the user's app:** an npm dependency, an adapter line in the layout,
   `transpilePackages`, a wrapped dev script, an MCP server registration, a session restart after init.

The founder wants explicit commands instead of trigger phrases, and a live mode where **Send means the agent acts
immediately**, every time.

## The model we borrow: Impeccable's live mode

Impeccable (installed locally as the `impeccable` Claude Code plugin; see its `reference/live.md` and
`reference/live-setup.md`) solves the same problem this way, and we copy the shape:

- The skill ships its **own helper CLI**. Nothing is installed into the user's app, no MCP.
- `live` **starts a small local helper server on demand** and **temporarily injects one dev-only `<script>`**
  into the app's layout file; `stop` removes it.
- The agent waits with a **`poll` shell command that blocks until the human acts** (or a long timeout). In Claude
  Code it runs as a **background task**, so the harness wakes the agent the moment an event arrives.
- **Every CLI output carries `_instructions`**: the exact next step, with real ids substituted. The agent doesn't
  have to remember the loop; a `timeout` result literally says "poll again".
- An **append-only journal on disk** makes sessions resumable after a crash, restart or page reload.

## Goals

- **`/fix live`**: one command enters human-in-the-loop mode. The founder points, writes notes, presses **Send**;
  the agent fixes that batch immediately, reports, and waits for the next batch. Repeat until **Stop**.
- **`/fix ui`**: the agent processes notes already saved (sent while no agent was waiting), fixes them, reports.
- **`/fix` is one command with a sub-word**, so more modes can be added later one at a time (`/fix review`, …)
  without reworking anything.
- **Reliable**: no step depends on the agent's memory; a missed or interrupted poll is recoverable.
- **Claude Code first.** Pi and Codex supported with the same CLI and a copy of the instructions, if that stays
  easy (it should: everything is shell commands).
- **Nothing left behind**: after Stop, the user's source is exactly as before (no injected script, no deps).

## Non-goals (for this version)

- The Chrome extension (`extension/`) is not updated; it keeps working or not against the old bridge. Revisit later.
- No new modes beyond `live`, `ui`, `open` and `close`.
- No "approve this change" round-trip after each fix. In live mode the next Send *is* the feedback.
- No production / deployed-site use. Local dev only (same rule as Impeccable).

## Anti-goals (would make this a failure even if it technically works)

- The founder presses Send and nothing happens because the agent stopped polling.
- The agent says "done" for a fix it didn't make, or claims the loop is running when no poll is active.
- Anything stays injected in the app's source after Stop / Turn off / `/fix close`, or gets committed by accident.
  (In collect mode the injection intentionally lives on between sessions, so the skill must check `fixui status`
  and warn before any commit while the picker is injected.)
- Setup again needs edits to the user's `package.json`, dev script or framework config.

## What the founder sees

### `/fix live`
1. In the terminal, the founder types `/fix live`.
2. The agent starts the helper, injects the picker, and tells the founder the page URL in one line (opening it
   when a browser tool is available). It then waits, **with an active poll**.
3. On the page: the familiar fix-ui picker (orange chip, pick element, write note) plus a **Send** and a
   **Stop** control, and a small status: *waiting for you* / *agent working…* / *✓ done, N fixed*.
4. Founder picks elements, writes notes, presses **Send**.
5. Within a second the agent is working. When done, the terminal shows a `✓` line per thing changed and a `⚠`
   line per thing it couldn't do; the page shows *✓ done* and the dev server's hot reload shows the change.
6. The agent is already polling again. Back to step 4.
7. **Stop** on the page (or the founder typing anything in the terminal) ends live mode: the helper stops and the
   injected script is removed.

### `/fix open` (collect mode — decided by the founder)
The founder wants to browse in their own time and collect notes with no agent waiting, then ask for `/fix ui`.
`/fix open` starts the helper and injects the picker, tells the founder the page URL, and **ends the agent's turn**
(no poll). The picker stays on the page — across reloads and agent sessions — until the founder presses **Turn
off** on the page or runs `/fix close`. In this mode the page's Send just saves the batch ("saved for `/fix ui`").

### `/fix ui`
Fixes every saved note not yet handled — collected in `/fix open`, sent while no agent was polling, or left over
from an interrupted session — reports `✓` / `⚠`, and marks them resolved. It does **not** turn the picker off, so
the founder can keep collecting. If there are no notes, it says so and suggests `/fix open` or `/fix live`. If the
helper isn't running, it still reads `notes.jsonl` from disk.

### `/fix close`
Stops the helper and removes the injected script. Same as **Turn off** on the page, or Stop in live mode.

## How it's built (decided)

### One CLI, shipped inside the skill
The npm package `fixui` becomes **a CLI plus the browser picker bundle**. Subcommands (names may be adjusted by the
builder, behaviour may not):

| Command | Does | Output (JSON, always with `_instructions`) |
|---|---|---|
| `fixui open [--target <app dir>]` | Resolve the app root, write/read `.fix-ui/config.json`, start the helper server if not running, inject the picker. Used by `/fix open` and as the first step of `/fix live` | `{ ok, port, token, pageUrlHint, injectedInto, _instructions }` |
| `fixui live [--target <app dir>]` | `open`, plus mark the session live so the page shows *waiting for you* and Send becomes "act now" | same as `open` |
| `fixui poll [--timeout <ms>]` | Block until the next event: `send` (a batch), `stop`, or `timeout`. Default timeout long (10 min) | `{ type, id?, entries?, _instructions }` |
| `fixui reply <id> done\|partial\|error --summary "<text>"` | Tell the page the batch result; mark entries resolved | `{ ok, _instructions }` |
| `fixui notes` | List unhandled entries (for `/fix ui`) | `{ entries, _instructions }` |
| `fixui resolve <id…>` | Mark entries handled | `{ ok }` |
| `fixui status` / `fixui resume` | Helper state, pending events, next safe action — works with the helper down | `{ …, _instructions }` |
| `fixui stop [--keep-inject]` | Stop the helper, remove the injected script | `{ ok }` |

`poll` exits on every event; the agent handles it, calls `reply`, and runs `poll` again. A `timeout` result's
`_instructions` is "run `fixui poll` again". Events not acknowledged by `reply` are re-delivered by the next `poll`
(journal), so a crash between receive and reply never loses a batch.

### The helper server (replaces the bridge)
- Started by `fixui live`, not by the dev server. Detached, bound to 127.0.0.1 on an OS-assigned port; port, token
  and pid in `.fix-ui/server.json`. Reuse the existing `src/bridge/server.ts` HTTP plumbing (loopback-only,
  token check, CORS) and `storage.ts`.
- Routes: serve the picker script, accept a batch from the page, an SSE stream for page status, and the long-poll
  endpoint `fixui poll` talks to.
- Stops on `fixui stop`, on Stop / Turn off from the page (in live mode after the agent has received the `stop`
  event). In live mode it also stops on its own after a long idle period with no poller and no page connected
  (builder picks the number, ~2 h). In collect mode it does not idle-stop. If it dies anyway (reboot), the page
  must not fail silently: the injected snippet (small and inline, so it runs without the helper) shows a
  "fix-ui is off — run `/fix open`" chip.

### Injection (replaces the npm adapters)
- Like Impeccable's `live-setup`: `.fix-ui/config.json` lists the file(s) to inject into and an anchor
  (`</body>` by default). Defaults per framework detected on first run (Next app router: `app/layout.tsx` or
  `src/app/layout.tsx`; Vite/SPA: `index.html`; etc.).
- The injected snippet is one dev-only script tag pointing at the helper, wrapped in marker comments
  (`fix-ui-start` / `fix-ui-end`) so removal is exact. Every inject/remove is recorded in an inject journal so a
  crashed session's leftovers are healed on the next `live` or `stop`.
- The injected file is a tracked source file, so the skill must tell the agent never to commit it while injected,
  and `status` must flag a live injection.

### State on disk
Everything under `.fix-ui/` in the app root (gitignored by `live` on first run): `config.json`, `server.json`,
`notes.jsonl` (all entries with their status), `journal/` (events and acknowledgements). The entry format stays
`FeedbackEntry` from `src/core/entry.ts` (selector, note, url, viewport, console errors…).

### The picker
Keep `src/core` (picker, selector building, entry schema, console buffer, offline queue). Replace the
review/session channel UI with: **Send** (submit the batch), **Stop**, and the status line. Notes picked while no
agent is polling are still accepted and stored (that is what `/fix ui` processes).

### The skill and the `/fix` command
- One skill, `fix`, in `packages/fixui/skills/fix/` (`SKILL.md` + `live.md` + `ui.md` + `setup.md`), modelled on
  Impeccable's: a short "contract" of numbered steps, harness policy, and recovery.
- **Claude Code:** the skill is user-invocable as **`/fix`**; the word after it selects the mode (`ui`, `live`).
  Poll policy: run `fixui poll` as a **background task**, never with a short timeout; handle the event when the
  harness notifies; `reply`; poll again.
- **Codex:** same CLI; a custom prompt file (`fix.md`) with the same contract; poll in the foreground and keep
  servicing it (Impeccable's Codex policy).
- **Pi:** same CLI; a prompt template `/fix` with the same contract; poll in the foreground.
- `fixui init` installs the skill (and the Codex/pi prompt files when those tools are present), adds `.fix-ui/` to
  `.gitignore`, and nothing else. No dependency, no dev-script wrap, no MCP.

### Removed
`fixui dev`, the MCP server (`src/bridge/mcp.ts`) and its tools, `discovery.ts` / `find-discovery.ts`, the npm
adapters (`fixui/react`, `fixui/next`, `fixui/vite`, `initFixUi`), `.fix-ui.json` discovery, and the
`request_review` / `start_fix_ui_session` flow. The old trigger phrases in the skill go too.

## Calls made by the designer (not discussed with the founder; check these)

- **How the CLI ships:** `fixui init` copies a **self-contained bundled Node script** (one esbuild bundle: CLI,
  helper server, picker) into the skill folder, Impeccable-style. The skill calls it by path. No `npx` per call, no
  global install, no dependency in the app. The npm package exists to deliver that bundle and `init`. Upgrading =
  rerun `fixui init`.
- **Where things install:** Claude skill project-level in `.claude/skills/fix/` (committed with the project, like
  other project skills). Pi prompt in `.pi/prompts/fix.md` (project). Codex prompt in `~/.codex/prompts/fix.md`
  (Codex only reads user-level prompts), invoked as `/prompts:fix`.
- **Chrome extension:** removed from the pnpm workspace and CI for this version (code kept in `extension/`, frozen).
  CI stays green without keeping the old review/session APIs alive.
- **One owner for notes:** `notes.jsonl` is the single source of truth, each entry with a status
  (`unsent` → `sent` → `working` → `fixed` | `not-fixed`). The journal only records delivery/acknowledgement of
  events so `poll` can re-deliver; it never holds notes of its own.
  - A batch sent while no agent was polling: the next `poll` (live) delivers it first. `/fix ui` also picks it up.
    Whichever claims it first marks it `working`, so nothing is fixed twice.
  - Notes picked but never sent (tab closed, or Stop with notes pending) are saved as `unsent` and shown to
    `/fix ui`.
  - After `reply … partial`, the entries not fixed are marked `not-fixed` and stay visible to `/fix ui`.
- **A Send while the agent is still working** is accepted and queued; it becomes the next `poll` event.

## Repo conventions
Same as the hulbu monorepo: `AGENTS.md` as the agent rules with `CLAUDE.md` a symlink to it; pnpm; strict
TypeScript; tests next to code. The release flow in `HANDOFF.md` (development → PR → main, publish on new version)
stays. This is a breaking change: bump to `0.5.0` and say so in the README.

## Left to the builder
- Exact CLI flag names, JSON field names beyond those listed, and the idle-shutdown time.
- How much of `server.ts` / `broker.ts` to keep vs rewrite, as long as the behaviour above holds.
- Framework detection details and the default-file table (start from Impeccable's `live-setup.md` table).
- Picker visuals for Send / Stop / status (match the existing chip style).
- Test strategy (unit + the existing Playwright e2e harness, rewritten for the new loop).

## Follow-up outside this repo (not part of this work)
Once released, the hulbu monorepo drops its old wiring: `fixui dev` in `.superset/run.sh` and the root `dev`
script, `<FixUiScript />` in `website/src/app/layout.tsx`, `fixui` in `transpilePackages`, the `fixui` devDependencies,
`.mcp.json`'s `fixui` entry and the old `.claude/skills/fix-ui/`. Then `fixui init` there.
