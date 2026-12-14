#!/usr/bin/env node
/**
 * Prepares patched third-party Rust dependencies cached under ~/.cache/axo/
 * and links them into third_party/cua/checkout for Cargo's [patch] table.
 * Idempotent and fast (<15ms once cached).
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(__dirname, "../..");
const CACHE_ROOT = process.env.AXO_CACHE_DIR || join(homedir(), ".cache", "axo");

const CUA_REPO = "https://github.com/trycua/cua.git";
const CUA_REV = "2b7bd1b9046b63079f684810e8729a84f967a128";
const CUA_PATCHES = [
  { subdir: "libs/cua-driver/rust/crates/cua-driver-core", patch: "third_party/cua/cua-driver-core-host-boundary.patch" },
  { subdir: "libs/cua-driver/rust/crates/cua-driver-core", patch: "third_party/cua/cua-driver-core-launch-command.patch" },
  { subdir: "libs/cua-driver/rust/crates/platform-linux", patch: "third_party/cua/platform-linux-launch-command.patch" },
];

function patchFingerprint() {
  const hash = createHash("sha256");
  hash.update(CUA_REV + "\n");
  for (const { subdir, patch } of CUA_PATCHES) {
    hash.update(`${subdir}:${patch}\n`);
    hash.update(readFileSync(join(REPO, patch)));
  }
  return hash.digest("hex").slice(0, 16);
}

function run(cmd, args, cwd) {
  execFileSync(cmd, args, {
    cwd,
    stdio: "inherit",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
}

function ensureCuaCheckout() {
  const fp = patchFingerprint();
  const dest = join(CACHE_ROOT, `cua-${CUA_REV.slice(0, 12)}-${fp}`);
  const readyMarker = join(dest, ".axo-ready");

  if (!existsSync(readyMarker)) {
    mkdirSync(CACHE_ROOT, { recursive: true });
    const tmp = `${dest}.tmp-${process.pid}`;
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(tmp, { recursive: true });
    console.log(`[axo] fetching trycua/cua@${CUA_REV.slice(0, 12)} into ${dest}...`);
    run("git", ["init", "-q"], tmp);
    run("git", ["remote", "add", "origin", CUA_REPO], tmp);
    run("git", ["fetch", "--depth=1", "origin", CUA_REV], tmp);
    run("git", ["checkout", "-q", "FETCH_HEAD"], tmp);
    for (const { subdir, patch } of CUA_PATCHES) {
      const patchAbs = join(REPO, patch);
      console.log(`[axo] applying ${patch} in ${subdir}...`);
      run("git", ["apply", "--directory", subdir, patchAbs], tmp);
    }
    writeFileSync(join(tmp, ".axo-ready"), `${CUA_REV}\n${fp}\n`);
    rmSync(dest, { recursive: true, force: true });
    renameSync(tmp, dest);
  }

  const linkPath = join(REPO, "third_party/cua/checkout");
  if (existsSync(linkPath)) {
    try {
      const st = lstatSync(linkPath);
      if (st.isSymbolicLink() && resolve(dirname(linkPath), readlinkSync(linkPath)) === dest) {
        return;
      }
    } catch {}
    rmSync(linkPath, { recursive: true, force: true });
  }
  symlinkSync(dest, linkPath, process.platform === "win32" ? "junction" : "dir");
}

ensureCuaCheckout();
