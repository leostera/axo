#!/usr/bin/env node
// Canonical release checksums and public-byte verification for cdn/latest.json.
//
// Mirrors spock's SHA256SUMS.txt + public verification discipline: the checksum
// list is derived from the frozen release manifest, sorted by artifact filename,
// and can verify the bytes actually served by the CDN before they are attached
// to a GitHub Release or handed to an installer.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const VERSION = /^(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})$/;
const COMMIT = /^[a-f0-9]{40}$/;
const TARGET = /^[a-z0-9_]+(?:-[a-z0-9]+){2,4}$/;
const ARTIFACT = /^(?:axo-(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})-[a-f0-9]{12}-[a-z0-9_]+(?:-[a-z0-9]+){2,4}\.(?:zip|tar\.gz|pkg|dmg)|axo-setup-(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})-[a-f0-9]{12}-[a-z0-9_]+(?:-[a-z0-9]+){2,4}\.exe|axo_(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})\.0-(?:[1-9][0-9]{0,8})_(?:amd64|arm64)\.deb|axo-(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})\.0-(?:[1-9][0-9]{0,8})\.(?:x86_64|aarch64)\.rpm)$/;
const MAX_ARTIFACT_BYTES = 512 * 1024 * 1024;

function requireThat(value, message) {
  if (!value) throw new Error(message);
}

/** Strictly parse the same cdn/latest.json contract the Worker serves. */
export function parseLatestRelease(value) {
  requireThat(value !== null && typeof value === "object" && !Array.isArray(value), "invalid release manifest");
  const allowed = new Set(["version", "build", "axodBuild", "commit", "artifacts", "integrity", "installers"]);
  requireThat(Object.keys(value).every((key) => allowed.has(key)), "invalid release fields");
  requireThat(typeof value.version === "string" && VERSION.test(value.version), "invalid release version");
  requireThat(Number.isSafeInteger(value.build) && value.build > 0, "invalid release build");
  requireThat(Number.isSafeInteger(value.axodBuild) && value.axodBuild > 0, "invalid release axodBuild");
  requireThat(typeof value.commit === "string" && COMMIT.test(value.commit), "invalid release commit");
  requireThat(value.artifacts !== null && typeof value.artifacts === "object" && !Array.isArray(value.artifacts),
    "invalid release artifacts");
  const entries = Object.entries(value.artifacts);
  requireThat(entries.length >= 1 && entries.length <= 32, "invalid release artifact count");
  const prefix = `axo-${value.version}-${value.commit.slice(0, 12)}-`;
  const artifacts = Object.create(null);
  for (const [target, filename] of entries) {
    requireThat(TARGET.test(target) && typeof filename === "string" && ARTIFACT.test(filename),
      "invalid release artifact");
    requireThat(filename === `${prefix}${target}.zip` || (!target.endsWith("apple-darwin") && filename === `${prefix}${target}.tar.gz`),
      "artifact does not match release identity/target");
    artifacts[target] = filename;
  }
  const installers = value.installers === undefined ? undefined : parseInstallers(value.installers, value.version, value.commit, value.axodBuild);
  const release = { version: value.version, build: value.build, axodBuild: value.axodBuild, commit: value.commit, artifacts, ...(installers ? { installers } : {}) };
  if (value.integrity === undefined) {
    requireThat(!installers, "release installers require release integrity");
    return Object.freeze(release);
  }
  requireThat(value.integrity !== null && typeof value.integrity === "object" && !Array.isArray(value.integrity),
    "invalid release integrity");
  const integrityEntries = Object.entries(value.integrity);
  requireThat(integrityEntries.length === entries.length, "release integrity does not match its artifacts");
  const integrity = Object.create(null);
  for (const [target, entry] of integrityEntries) {
    requireThat(Object.hasOwn(artifacts, target), "release integrity does not match its artifacts");
    requireThat(entry !== null && typeof entry === "object" && !Array.isArray(entry), "invalid artifact integrity");
    requireThat(Object.keys(entry).every((key) => key === "sha256" || key === "size"), "invalid artifact integrity");
    requireThat(typeof entry.sha256 === "string" && /^[a-f0-9]{64}$/.test(entry.sha256), "invalid artifact integrity");
    requireThat(Number.isSafeInteger(entry.size) && entry.size > 0, "invalid artifact integrity");
    integrity[target] = Object.freeze({ sha256: entry.sha256, size: entry.size });
  }
  return Object.freeze({ ...release, integrity: Object.freeze(integrity) });
}

/** Every artifact with its integrity, ordered by filename (the SHA256SUMS.txt order). */
export function checksumEntries(release) {
  requireThat(release.integrity, "release has no integrity metadata");
  const entries = Object.entries(release.artifacts)
    .map(([target, filename]) => {
      const integrity = release.integrity[target];
      requireThat(integrity, `missing integrity for ${target}`);
      return { target, filename, sha256: integrity.sha256, size: integrity.size };
    });
  for (const [target, formats] of Object.entries(release.installers ?? {})) {
    for (const format of ["pkg", "dmg", "exe", "deb", "rpm"]) {
      const installer = formats[format];
      if (installer) entries.push({ target, filename: installer.filename, sha256: installer.sha256, size: installer.size });
    }
  }
  return entries.sort((left, right) => left.filename.localeCompare(right.filename));
}

/** SHA256SUMS.txt format: `<sha256>  <filename>\n` for every advertised artifact. */
export function formatChecksums(release) {
  return checksumEntries(release).map((entry) => `${entry.sha256}  ${entry.filename}`).join("\n") + "\n";
}

/** Verify every artifact's public CDN bytes against the manifest's size and SHA-256. */
export async function verifyArtifacts(release, { cdnBase, fetchImpl = fetch } = {}) {
  const entries = checksumEntries(release);
  requireThat(typeof cdnBase === "string" && /^https?:\/\//.test(cdnBase), "invalid CDN base URL");
  const base = cdnBase.endsWith("/") ? cdnBase : `${cdnBase}/`;
  for (const entry of entries) {
    const url = new URL(entry.filename, base).toString();
    const response = await fetchImpl(url, { redirect: "follow", signal: AbortSignal.timeout(120_000) });
    requireThat(response.ok, `CDN read failed for ${entry.filename}: HTTP ${response.status}`);
    const hash = createHash("sha256");
    let size = 0;
    const reader = response.body?.getReader();
    requireThat(reader, `CDN response has no body for ${entry.filename}`);
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        requireThat(size <= MAX_ARTIFACT_BYTES, `CDN artifact is too large: ${entry.filename}`);
        hash.update(chunk.value);
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    requireThat(size === entry.size, `CDN size mismatch for ${entry.filename}: ${size} != ${entry.size}`);
    const actual = hash.digest("hex");
    requireThat(actual === entry.sha256, `CDN SHA-256 mismatch for ${entry.filename}: ${actual} != ${entry.sha256}`);
  }
  return entries;
}

export function parseOptions(args) {
  const values = new Map();
  const flags = new Set(["--verify"]);
  for (let index = 0; index < args.length; index++) {
    const key = args[index];
    requireThat(key !== undefined && key.startsWith("--") && !values.has(key), `invalid/duplicate option: ${String(key)}`);
    if (flags.has(key)) values.set(key, true);
    else {
      requireThat(["--latest", "--out", "--cdn-base"].includes(key), `unknown option: ${key}`);
      const value = args[++index];
      requireThat(value !== undefined && !value.startsWith("--"), `missing value: ${key}`);
      values.set(key, value);
    }
  }
  return {
    latest: values.get("--latest"),
    out: values.get("--out"),
    cdnBase: values.get("--cdn-base"),
    verify: values.has("--verify"),
  };
}

async function loadLatest(source, fetchImpl) {
  if (/^https?:\/\//.test(source)) {
    const response = await fetchImpl(source, { redirect: "follow", signal: AbortSignal.timeout(30_000) });
    requireThat(response.ok, `latest release read failed: HTTP ${response.status}`);
    return JSON.parse(await response.text());
  }
  return JSON.parse(readFileSync(resolve(source), "utf8"));
}

export async function main(args = process.argv.slice(2), { root = ROOT, fetchImpl = fetch, stdout = process.stdout } = {}) {
  if (args.includes("--help") || args.includes("-h")) {
    stdout.write("usage: node tools/release/checksums.mjs [--latest URL|FILE] [--cdn-base URL] [--out PATH] [--verify]\n");
    return;
  }
  const options = parseOptions(args);
  let latest = options.latest;
  if (!latest) {
    const config = JSON.parse(readFileSync(resolve(root, "config.json"), "utf8"));
    requireThat(typeof config.publish?.url === "string", "config.json publish.url is missing");
    latest = config.publish.url;
  }
  const release = parseLatestRelease(await loadLatest(latest, fetchImpl));
  if (options.verify) {
    const cdnBase = options.cdnBase ?? (options.latest && !/^https?:\/\//.test(options.latest)
      ? undefined : new URL("./", latest).toString());
    requireThat(cdnBase, "--cdn-base is required when verifying a local manifest");
    const entries = await verifyArtifacts(release, { cdnBase, fetchImpl });
    if (options.out === undefined) stdout.write(`Verified ${entries.length} CDN artifacts for Axo ${release.version}\n`);
  }
  const text = formatChecksums(release);
  if (options.out === undefined || options.out === "-") stdout.write(text);
  else {
    writeFileSync(resolve(options.out), text);
    if (!options.verify) stdout.write(`Wrote ${options.out} (${checksumEntries(release).length} artifacts)\n`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(`checksums: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}

function parseInstallers(value, version, commit, axodBuild) {
  requireThat(value !== null && typeof value === "object" && !Array.isArray(value), "invalid release installers");
  const entries = Object.entries(value);
  requireThat(entries.length >= 1 && entries.length <= 8, "invalid release installer count");
  const prefix = `axo-${version}-${commit.slice(0, 12)}-`;
  const installers = Object.create(null);
  for (const [target, formats] of entries) {
    requireThat(TARGET.test(target) && formats !== null && typeof formats === "object" && !Array.isArray(formats),
      "invalid release installer target");
    const parsedFormats = {};
    for (const [format, raw] of Object.entries(formats)) {
      const linux = target === "x86_64-unknown-linux-gnu" || target === "aarch64-unknown-linux-gnu";
      const allowed = (format === "pkg" || format === "dmg") ? target.endsWith("apple-darwin")
        : format === "exe" ? (target === "x86_64-pc-windows-gnu" || target === "x86_64-pc-windows-msvc")
        : (format === "deb" || format === "rpm") ? linux
        : false;
      requireThat(allowed, "invalid release installer format");
      requireThat(raw !== null && typeof raw === "object" && !Array.isArray(raw), "invalid release installer artifact");
      requireThat(Object.keys(raw).every((key) => ["filename", "sha256", "size"].includes(key)), "invalid release installer artifact");
      const debArch = target === "aarch64-unknown-linux-gnu" ? "arm64" : "amd64";
      const rpmArch = target === "aarch64-unknown-linux-gnu" ? "aarch64" : "x86_64";
      const expected = format === "exe" ? `axo-setup-${version}-${commit.slice(0, 12)}-${target}.exe`
        : format === "deb" ? `axo_${version}.0-${axodBuild}_${debArch}.deb`
        : format === "rpm" ? `axo-${version}.0-${axodBuild}.${rpmArch}.rpm`
        : `${prefix}${target}.${format}`;
      requireThat(raw.filename === expected, "invalid release installer artifact");
      requireThat(typeof raw.sha256 === "string" && /^[a-f0-9]{64}$/.test(raw.sha256), "invalid release installer artifact");
      requireThat(Number.isSafeInteger(raw.size) && raw.size > 0, "invalid release installer artifact");
      parsedFormats[format] = Object.freeze({ filename: raw.filename, sha256: raw.sha256, size: raw.size });
    }
    requireThat(Object.keys(parsedFormats).length > 0, "empty release installer target");
    installers[target] = Object.freeze(parsedFormats);
  }
  return Object.freeze(installers);
}
