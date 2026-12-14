#!/usr/bin/env node
// Downloads and caches the checksum-pinned Spock CLI binary (v0.17.0) for this host.
// Prints the absolute path to the binary when run directly.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const VERSION = "v0.17.0";
const ARCHIVES = {
  "darwin-arm64": ["aarch64-apple-darwin.tar.gz", "12c13aac7c4b18f425ce9a47bf92a8a1def9c8650ec7e8726ff0f99a064a6b4a"],
  "darwin-x64": ["x86_64-apple-darwin.tar.gz", "7e7fcb9389d6be071cc030da89c5d76e806f4d8900893c99fc1724eafff3070c"],
  "linux-arm64": ["aarch64-unknown-linux-musl.tar.gz", "382fa79e240a6dbb99a0d6f525ba18fca232b80d0c6cc45562a3863aa36dd9d4"],
  "linux-x64": ["x86_64-unknown-linux-musl.tar.gz", "aca0698b14b9d3db33cedf60f9babd191cc1ec5ba91b149e6b2bdf4467de8cdf"],
  "win32-x64": ["x86_64-pc-windows-msvc.zip", "0d0963687269e748a05c7da1183f5081db65a91eb0f4d9055657bd39ba7bd532"],
};

export function ensureSpock() {
  if (process.env.SPOCK_BIN && existsSync(process.env.SPOCK_BIN)) {
    return process.env.SPOCK_BIN;
  }
  const key = `${process.platform}-${process.arch}`;
  const entry = ARCHIVES[key];
  if (!entry) {
    throw new Error(`Unsupported host platform for pinned Spock ${VERSION}: ${key}`);
  }
  const [asset, expectedSha] = entry;
  const binaryName = process.platform === "win32" ? "spock.exe" : "spock";
  const cacheRoot = process.env.AXO_CACHE_DIR || join(homedir(), ".cache", "axo");
  const installDir = join(cacheRoot, "spock", VERSION, key);
  const binPath = join(installDir, binaryName);
  if (existsSync(binPath)) {
    return binPath;
  }

  const url = `https://github.com/leostera/spock/releases/download/${VERSION}/spock-${asset}`;
  const workDir = join(tmpdir(), `axo-spock-${process.pid}-${Date.now()}`);
  mkdirSync(workDir, { recursive: true });
  mkdirSync(installDir, { recursive: true });
  try {
    const archivePath = join(workDir, `spock-${asset}`);
    execFileSync("curl", ["-fsSL", "--retry", "3", "-o", archivePath, url], { stdio: "inherit" });
    const actualSha = createHash("sha256").update(readFileSync(archivePath)).digest("hex");
    if (actualSha !== expectedSha) {
      throw new Error(`Spock checksum mismatch for ${asset}: expected ${expectedSha}, got ${actualSha}`);
    }
    if (asset.endsWith(".zip")) {
      execFileSync("unzip", ["-oq", archivePath, "-d", installDir], { stdio: "inherit" });
    } else {
      execFileSync("tar", ["-xzf", archivePath, "-C", installDir], { stdio: "inherit" });
    }
    if (process.platform !== "win32") {
      chmodSync(binPath, 0o755);
    }
    if (!existsSync(binPath)) {
      throw new Error(`Spock binary missing after extracting ${asset} into ${installDir}`);
    }
    return binPath;
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.stdout.write(`${ensureSpock()}\n`);
}
