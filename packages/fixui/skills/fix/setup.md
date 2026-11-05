# fix-ui setup

## First-time install

In the project root:

```bash
npx fixui@latest init
```

It copies this skill into `.claude/skills/fix/` (with the `fixui.mjs` and
`page.js` scripts), adds `.fix-ui/` to `.gitignore`, and writes the pi and Codex
prompt files when those tools are present. Rerun it to upgrade. A new Claude
Code session may be needed before `/fix` appears.

If `init` lists legacy wiring from older fix-ui versions (`fixui dev` in a
script, `FixUiScript` or `fixui/next|react|vite` imports, a `fixui` entry in
`.mcp.json`, `"fixui"` in `transpilePackages`), tell the human. Those are no
longer needed; remove them only if the human agrees.

## The picker has nowhere to go

`fixui open` or `fixui live` returns `ok: false` with an error such as
"no injection target found" or "anchor … not found". fix-ui looks for a Next
`app/layout.*` or `pages/_document.*`, or an `index.html`, and inserts the picker
before `</body>`. When the app is laid out differently:

1. Ask the human which file is the app's root layout or HTML page. Look for it
   yourself first and propose a path, but let them confirm.
2. Write `.fix-ui/config.json` in the app:

   ```json
   {
     "files": ["src/root.tsx"],
     "insertBefore": "</body>",
     "syntax": "jsx"
   }
   ```

   - `files`: paths relative to the app root.
   - `insertBefore`: text of a line in that file; the picker goes on the line
     before it. Usually `</body>`.
   - `syntax`: `"jsx"` for JSX/TSX files, `"html"` for plain HTML.
3. Run the same command (`fixui open` or `fixui live`) again.

Never paste the picker block into the file yourself; only the CLI writes it, so
`fixui stop` can take it out again.
