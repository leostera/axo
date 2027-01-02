#!/usr/bin/env node
// Keep the Worker-embedded Linux installer script in sync with linux/packaging/install.sh.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const sourcePath = resolve(root, "linux/packaging/install.sh");
const targetPath = resolve(root, "sites/axo.leostera.dev/src/linux-install-script.ts");
const script = readFileSync(sourcePath, "utf8");
const generated = `// Generated from linux/packaging/install.sh by tools/release/sync_linux_install.mjs.\n// Do not edit by hand; run the sync script after changing the Linux installer.\nexport const LINUX_INSTALL_SCRIPT = ${JSON.stringify(script)};\n`;
if (process.argv.includes("--check")) {
  let current = "";
  try { current = readFileSync(targetPath, "utf8"); } catch {}
  if (current !== generated) {
    console.error("linux-install-script.ts is out of sync; run node tools/release/sync_linux_install.mjs");
    process.exit(1);
  }
  console.log("linux install script module is in sync");
} else {
  writeFileSync(targetPath, generated);
  console.log(`wrote ${targetPath}`);
}
