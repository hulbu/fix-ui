// Emits the two bundles that replace the bridge: the node helper CLI and the
// browser page script. Everything is bundled so `dist/fixui.mjs` imports only
// `node:` builtins and runs without an install.
import { rm } from "node:fs/promises";
import { build } from "esbuild";

// Start from an empty dist/ so nothing from an older layout ships or gets tested.
await rm("dist", { recursive: true, force: true });

await build({
  entryPoints: ["src/helper/cli.ts"],
  outfile: "dist/fixui.mjs",
  bundle: true,
  packages: "bundle",
  platform: "node",
  format: "esm",
  target: "node20",
  banner: { js: "#!/usr/bin/env node" },
  legalComments: "none",
});

await build({
  entryPoints: ["src/page/boot.ts"],
  outfile: "dist/page.js",
  bundle: true,
  platform: "browser",
  format: "iife",
  target: ["chrome116", "firefox115", "safari16"],
  legalComments: "none",
});
