# /fix open

Collect mode: the picker goes into the page, the human leaves notes at their own
pace, and nothing waits for them. No agent loop.

`fixui` below means `node "<skill-dir>/scripts/fixui.mjs"` (see SKILL.md).

1. From the project root, run `fixui open` (add `--target <app dir>` when the app
   is not the project root, as in a monorepo).
   - `ok: false` about the layout (no target, anchor not found): follow
     [setup.md](setup.md), then run `fixui open` again.
   - Any other `ok: false`: do what `_instructions` says and stop.
2. Tell the human in one line, using `pageUrlHint`: open or reload the app, pick
   elements, write notes, press Send to save them; then say `/fix ui` when they
   want them fixed.
3. End the turn. Do not run `fixui poll`; collect mode has nothing to poll.

The picker stays in the page between sessions. Before any commit, `fixui stop`
or `/fix close` (SKILL.md).
