# fixui

Point at any UI element in your running app and leave a note for your coding
agent. Then tell the agent `/fix`.

## Install

```sh
npx fixui@latest init
```

This installs the `/fix` skill into the project (`.claude/skills/fix`), with a
self-contained copy of the helper, and adds `.fix-ui/` handling for you. Nothing
is added to your app's dependencies and no server runs until you ask for one.

## Use

- **`/fix live`** — put the picker in the page; pick elements, write notes and
  press Send. The agent fixes each batch right away and keeps listening.
- **`/fix ui`** — fix the notes you saved earlier.
- **`/fix open`** — put the picker in the page so you can leave notes for later.
- **`/fix close`** — take the picker out of the page and stop.

Claude Code is the primary target. Pi and Codex work with the same CLI and a
copy of the instructions; `init` installs those prompt files when it finds the
tools.

**Breaking change.** 0.5.0 replaces the bridge, MCP and adapters; remove `fixui dev`, `<FixUiScript />`, `transpilePackages: ["fixui"]` and the `.mcp.json` entry. `fixui init` lists any of these it finds.

Source, design and development notes: https://github.com/hulbu/fix-ui
