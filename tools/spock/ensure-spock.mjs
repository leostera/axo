#!/usr/bin/env node
// Downloads and caches the checksum-pinned Spock CLI binary (v0.20.0) for this host.
// Prints the absolute path to the binary when run directly.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const VERSION = "v0.20.0";
const ARCHIVES = {
  "darwin-arm64": ["aarch64-apple-darwin.tar.gz", "3de22befdc92687bcd90a7bc61b884babae7e89f07fba2b0e5b7a50f7125d84b"],
  "darwin-x64": ["x86_64-apple-darwin.tar.gz", "3a9839ef5301e7b1cee0e3086492eef687cde2a7380cf34c754323db06cae3bd"],
  "linux-arm64": ["aarch64-unknown-linux-musl.tar.gz", "910fc671e42103ea1623d83df58a1ee0df08b1677aef2236a6e3f6d60daf9fc0"],
  "linux-x64": ["x86_64-unknown-linux-musl.tar.gz", "1a340d6e62b2861c67018a0dba00c7e1afe1aaca6a65d5e81927e3b14e1d0151"],
  "win32-x64": ["x86_64-pc-windows-msvc.zip", "50fbcdb867ef691fa8dfe3b62bb2f96d3e36e2517d047434e4133f1ea3f8b186"],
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
