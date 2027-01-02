#!/usr/bin/env node
// Downloads and caches the checksum-pinned Spock CLI binary (v0.22.0) for this host.
// Prints the absolute path to the binary when run directly.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const VERSION = "v0.22.0";
const VERSION_NUMBER = VERSION.slice(1);
const ARCHIVES = {
  "darwin-arm64": ["aarch64-apple-darwin.tar.gz", "cb58dde2b754d54b3ef20402a30f5d6d0300daa993e6a028bc938d2b41148fa0"],
  "darwin-x64": ["x86_64-apple-darwin.tar.gz", "e35221e5e6fb1318311ce0ac087ed11340989dcf2ba9f49d5c59747245591226"],
  "linux-arm64": ["aarch64-unknown-linux-musl.tar.gz", "aa1bdf397fd90bfd64edc14882d3ad339587e8e14dc606731ad4890c09cc4aed"],
  "linux-x64": ["x86_64-unknown-linux-musl.tar.gz", "2b94efb4002632d8218c001de8b9f19d88dcb10ae608737872704992b59caa01"],
  "win32-x64": ["x86_64-pc-windows-msvc.zip", "0abfa380c63533bc07ad3a44740efd2e615d95491ed8b00a31e438c860f113be"],
};

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function checkVersion(binary, label) {
  let output;
  try {
    output = execFileSync(binary, ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch (error) {
    throw new Error(`${label} is not an executable Spock ${VERSION} binary: ${error.message}`);
  }
  if (!output.includes(VERSION_NUMBER)) {
    throw new Error(`${label} reported "${output}", expected Spock ${VERSION_NUMBER}`);
  }
}

function validCached(installDir, binaryName) {
  const binPath = join(installDir, binaryName);
  const markerPath = join(installDir, "spock.sha256");
  if (!existsSync(binPath) || !existsSync(markerPath)) return null;
  const expected = readFileSync(markerPath, "utf8").trim();
  if (!/^[0-9a-f]{64}$/.test(expected)) return null;
  if (sha256File(binPath) !== expected) return null;
  return binPath;
}

export function ensureSpock() {
  if (process.env.SPOCK_BIN && existsSync(process.env.SPOCK_BIN)) {
    checkVersion(process.env.SPOCK_BIN, "SPOCK_BIN");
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
  const cached = validCached(installDir, binaryName);
  if (cached) {
    checkVersion(cached, `cached Spock at ${cached}`);
    return cached;
  }
  if (existsSync(installDir)) rmSync(installDir, { recursive: true, force: true });

  const url = `https://github.com/leostera/spock/releases/download/${VERSION}/spock-${asset}`;
  const parentDir = dirname(installDir);
  mkdirSync(parentDir, { recursive: true });
  const workDir = join(parentDir, `.tmp-${process.pid}-${Date.now()}`);
  mkdirSync(workDir, { recursive: true });
  try {
    const archivePath = join(workDir, `spock-${asset}`);
    execFileSync("curl", ["-fsSL", "--retry", "3", "-o", archivePath, url], { stdio: "inherit" });
    const actualSha = sha256File(archivePath);
    if (actualSha !== expectedSha) {
      throw new Error(`Spock checksum mismatch for ${asset}: expected ${expectedSha}, got ${actualSha}`);
    }
    if (asset.endsWith(".zip")) {
      execFileSync("unzip", ["-oq", archivePath, "-d", workDir], { stdio: "inherit" });
    } else {
      execFileSync("tar", ["-xzf", archivePath, "-C", workDir], { stdio: "inherit" });
    }
    const stagedBin = join(workDir, binaryName);
    if (!existsSync(stagedBin)) {
      throw new Error(`Spock binary missing after extracting ${asset} into ${workDir}`);
    }
    if (process.platform !== "win32") chmodSync(stagedBin, 0o755);
    writeFileSync(join(workDir, "spock.sha256"), `${sha256File(stagedBin)}\n`);
    try {
      renameSync(workDir, installDir);
    } catch (error) {
      const raced = validCached(installDir, binaryName);
      if (!raced) throw error;
      rmSync(workDir, { recursive: true, force: true });
      return raced;
    }
    const binPath = join(installDir, binaryName);
    if (!validCached(installDir, binaryName)) {
      throw new Error(`Spock binary failed post-install verification in ${installDir}`);
    }
    return binPath;
  } catch (error) {
    rmSync(workDir, { recursive: true, force: true });
    throw error;
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.stdout.write(`${ensureSpock()}\n`);
}
