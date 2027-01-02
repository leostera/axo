import { build } from "esbuild";
import { rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("../src/extension.ts", import.meta.url));
const outfile = fileURLToPath(new URL("../dist/extension.cjs", import.meta.url));
const sourcemap = fileURLToPath(new URL("../dist/extension.cjs.map", import.meta.url));

await rm(outfile, { force: true });
await rm(sourcemap, { force: true });

await build({
  entryPoints: [entry],
  outfile,
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node20",
  external: ["vscode"],
  sourcemap: false,
  logLevel: "info",
});
