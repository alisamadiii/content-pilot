/**
 * Bundles the Gemini CLI's replace_in_files stdio MCP server
 * (src/preview/replace-mcp-server.ts) into one self-contained CommonJS file
 * at src/preview/generated/replace-mcp-server.js. The CLI spawns the server
 * on every chat message; plain `node` on a bundle starts in a fraction of the
 * time `tsx` needs to compile the TypeScript each run.
 *
 * Run: node scripts/build-replace-server.mjs  (wired into `build`, `predev`, `pretest`).
 */

import { build } from "esbuild";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

await build({
  entryPoints: [join(root, "src", "preview", "replace-mcp-server.ts")],
  outfile: join(root, "src", "preview", "generated", "replace-mcp-server.js"),
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node20",
  legalComments: "none",
  logLevel: "warning",
});
console.log("built src/preview/generated/replace-mcp-server.js");
