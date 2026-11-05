# Task 9 report
- Deleted packages/fixui/src/bridge, tsconfig.browser*.json, tsconfig.node*.json; added single typecheck-only packages/fixui/tsconfig.json (node types + DOM); build is `node build.mjs` only.
- package.json: 0.5.0, bin ./dist/fixui.mjs, files per brief, dropped MCP SDK + react devDeps, new description/keywords.
- vitest: bridge project removed; global setup now only runs build.mjs.
- core comments bridge -> helper. Makefile, README (root + package), prompt.md, setup.md, HANDOFF.md, AGENTS.md, CONTRIBUTING, PR/issue templates, release.yml comment updated; docs/agent-integration.md has superseded note.
- Verified: `pnpm --filter fixui typecheck` ok; `pnpm --filter fixui test` 13 files / 231 tests pass; pack lists only dist/fixui.mjs, dist/page.js, skills/fix/*, README, LICENSE, package.json; rg bridge/|embed/|@modelcontextprotocol in src: no hits.
- `make typecheck` fails only in e2e (fixtures import 'fixui'), accepted until Task 10.
- init.ts/skills setup.md keep legacy names (FixUiScript, .mcp.json) deliberately: they detect/report legacy wiring.
