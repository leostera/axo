import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

export const REPO = "leostera/axo";
export const OUTPUT = "target/release-ci";
export const ARCHIVE_DIR = `${OUTPUT}/archives`;

// Every release archive is built from one canonical script per platform and is
// named by target triple, mirroring spock's release matrix naming.
export const TARGETS = {
  "aarch64-apple-darwin": [
    "axo-aarch64-apple-darwin.app.zip",
    "axo-aarch64-apple-darwin.pkg",
    "axo-aarch64-apple-darwin.dmg",
    "axo-aarch64-apple-darwin.tar.gz",
  ],
  "x86_64-apple-darwin": ["axo-x86_64-apple-darwin.tar.gz"],
  "x86_64-unknown-linux-gnu": [
    "axo-x86_64-unknown-linux-gnu.tar.gz",
    "axo-x86_64-unknown-linux-gnu.deb",
    "axo-x86_64-unknown-linux-gnu.rpm",
  ],
  "aarch64-unknown-linux-gnu": ["axo-aarch64-unknown-linux-gnu.tar.gz"],
  "x86_64-pc-windows-msvc": [
    "axo-x86_64-pc-windows-msvc.zip",
    "axo-setup-x86_64-pc-windows-gnu.exe",
  ],
};
export const EXTRA_ARCHIVES = ["axo-install-linux.sh"];
export const ARCHIVES = [...Object.values(TARGETS).flat(), ...EXTRA_ARCHIVES];
export const ARCHIVE_NAMES = [...ARCHIVES, "SHA256SUMS.txt"];

export const SIGNING = {
  "axo-aarch64-apple-darwin.app.zip": "ad-hoc (not notarized)",
  "axo-aarch64-apple-darwin.pkg": "unsigned installer package (not signed/notarized)",
  "axo-aarch64-apple-darwin.dmg": "unsigned installer disk image (not signed/notarized)",
  "axo-aarch64-apple-darwin.tar.gz": "unsigned",
  "axo-x86_64-apple-darwin.tar.gz": "unsigned",
  "axo-x86_64-unknown-linux-gnu.tar.gz": "unsigned",
  "axo-x86_64-unknown-linux-gnu.deb": "unsigned candidate (not release-eligible)",
  "axo-x86_64-unknown-linux-gnu.rpm": "unsigned candidate (not release-eligible)",
  "axo-aarch64-unknown-linux-gnu.tar.gz": "unsigned",
  "axo-install-linux.sh": "unsigned install script",
  "axo-x86_64-pc-windows-msvc.zip": "unsigned (NotSigned)",
  "axo-setup-x86_64-pc-windows-gnu.exe": "unsigned installer executable (not Authenticode signed)",
};

export function requireThat(value, message) {
  if (!value) throw new Error(message);
}

export function object(value, label) {
  requireThat(value !== null && typeof value === "object" && !Array.isArray(value), `invalid ${label}`);
  return value;
}

// axo's canonical version is MAJOR.MINOR (config.json, existing annotated tags
// v0.131, tools/release/release.sh). spock's vMAJOR.MINOR.0 does not translate.
export function parseVersion(value) {
  requireThat(/^(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value), "expected canonical MAJOR.MINOR");
  return value;
}

export function parseTag(tag) {
  requireThat(typeof tag === "string" && tag.startsWith("v"), "release tag must start with v");
  return { tag, version: parseVersion(tag.slice(1)) };
}

// GitHub's "latest" release can still carry a pre-v0.13x legacy tag such as
// mac-0.133-build402-20261231. New releases use canonical vMAJOR.MINOR tags.
const LEGACY_LATEST_TAG = /^mac-((?:0|[1-9]\d*)\.(?:0|[1-9]\d*))-build\d+-\d{8}$/;

export function parseLatestTag(tag) {
  requireThat(typeof tag === "string", "invalid current latest release tag");
  const legacy = LEGACY_LATEST_TAG.exec(tag);
  if (legacy) return { tag, version: parseVersion(legacy[1]) };
  requireThat(tag.startsWith("v"), "invalid current latest release tag");
  return parseTag(tag);
}

export function parseSha(value) {
  requireThat(/^[a-f0-9]{40}$/.test(value), "expected full lowercase source SHA");
  return value;
}

export function positiveId(value) {
  requireThat(typeof value === "string" && /^[1-9]\d*$/.test(value), "invalid run identity");
  return value;
}

export function sameNames(actual, expected) {
  return actual.length === expected.length &&
    [...actual].sort().join("\n") === [...expected].sort().join("\n");
}

export function readConfig(root) {
  const config = object(JSON.parse(readFileSync(join(root, "config.json"), "utf8")), "config.json");
  const version = parseVersion(config.version);
  const builds = object(config.builds, "config.json builds");
  for (const key of ["mac", "phone", "axod"]) {
    requireThat(Number.isSafeInteger(builds[key]) && builds[key] > 0, `invalid config.json builds.${key}`);
  }
  return { version, builds: { mac: builds.mac, phone: builds.phone, axod: builds.axod } };
}

export function workspaceCrates(root) {
  const names = [];
  for (const entry of readdirSync(join(root, "crates"), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const toml = readFileSync(join(root, "crates", entry.name, "Cargo.toml"), "utf8");
    const name = toml.match(/^\s*name\s*=\s*"([^"]+)"/m)?.[1];
    requireThat(typeof name === "string" && name.length > 0, `missing crate name: crates/${entry.name}`);
    // Independently versioned imported crates (e.g. atxf) keep their own version.
    if (!/^\s*version\s*=\s*\{\s*workspace\s*=\s*true\s*\}/m.test(toml) &&
        !/^\s*version\.workspace\s*=\s*true/m.test(toml)) continue;
    names.push(name);
  }
  return names;
}

/** Shared version guard used by local tests and release preflight. */
export function checkVersions(root, expected) {
  const version = parseVersion(expected);
  const { version: configVersion } = readConfig(root);
  requireThat(configVersion === version, `config.json version differs: ${configVersion} != ${version}`);

  const cargo = readFileSync(join(root, "Cargo.toml"), "utf8");
  const workspaceVersion = cargo.match(/^\[workspace\.package\][\s\S]*?^version\s*=\s*"([^"]+)"/m)?.[1];
  requireThat(workspaceVersion === `${version}.0`, `Cargo.toml workspace version differs: ${workspaceVersion}`);

  const lock = readFileSync(join(root, "Cargo.lock"), "utf8");
  const lockVersions = new Map();
  for (const block of lock.split("[[package]]").slice(1)) {
    const name = block.match(/^\s*name\s*=\s*"([^"]+)"/m)?.[1];
    const lockVersion = block.match(/^\s*version\s*=\s*"([^"]+)"/m)?.[1];
    if (name && lockVersion) lockVersions.set(name, lockVersion);
  }
  const members = workspaceCrates(root);
  requireThat(members.length > 0, "workspace crate inventory is empty");
  for (const name of members) {
    requireThat(lockVersions.get(name) === `${version}.0`, `Cargo.lock version differs for ${name}`);
  }
  return { version, builds: readConfig(root).builds };
}

export function releaseNotes(manifest, changelog = "", commits = "") {
  const lines = [
    `Axo ${manifest.version}`,
    `Source: ${manifest.source}`,
    `Build: https://github.com/${REPO}/actions/runs/${manifest.runId}`,
    "",
    "This is a CI-built GitHub prerelease. Its artifacts are unsigned/adhoc:",
    "- The macOS app bundle is ad-hoc signed and NOT notarized; launchd will not accept it.",
    "- macOS host binaries, Linux archives/packages, the Windows host package and the",
    "  Windows installer are unsigned; installer signing/notarization is a human gate.",
    "- The canonical notarized Mac release and CDN-matching artifacts are produced by the",
    "  release operator flow (tools/release/publish.sh, publish_host.sh, publish_installers.sh).",
    "- This GitHub release never updates the production CDN or cdn/latest.json.",
  ];
  const trimmed = changelog.trim();
  if (trimmed) lines.push("", "## Changelog", "", trimmed);
  const commitsText = commits.trim();
  if (commitsText) lines.push("", "## Commits since previous tag", "", commitsText);
  return lines.join("\n");
}

export function commitsSinceTag(root, tag) {
  try {
    const previous = runGit(root, ["describe", "--tags", "--abbrev=0", `${tag}^`]);
    return runGit(root, ["log", "--no-merges", "--pretty=format:- %h %s", `${previous}..${tag}`]);
  } catch {
    try {
      return runGit(root, ["log", "--no-merges", "--pretty=format:- %h %s", "-30", tag]);
    } catch {
      return "";
    }
  }
}

function runGit(root, args) {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

export function changelogFor(root, version) {
  let text;
  try {
    text = readFileSync(join(root, "CHANGELOG.md"), "utf8");
  } catch {
    return "";
  }
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`^## ${escaped}(?:[\\s(].*)?$`, "m").exec(text);
  if (!match) return "";
  const rest = text.slice(match.index + match[0].length);
  const next = rest.search(/^## /m);
  return (next === -1 ? rest : rest.slice(0, next)).trim();
}

export function latestDecision(version, latestTag) {
  if (latestTag === undefined || latestTag === null) return "advance";
  const latest = parseLatestTag(latestTag).version;
  const left = version.split(".").map(Number);
  const right = latest.split(".").map(Number);
  const index = left.findIndex((n, i) => n !== right[i]);
  if (index < 0) return "keep";
  requireThat(left[index] > right[index], "a later version already exists; never downgrade latest");
  return "advance";
}

export function reconcileBytes(expected, result, hash) {
  if (result.kind === "absent") return "publish";
  requireThat(result.bytes.byteLength === expected.size && hash(result.bytes) === expected.sha256,
    `published artifact conflicts: ${expected.path}`);
  return "verified";
}

function parseFile(raw, expected) {
  const data = object(raw, "file identity");
  requireThat(data.path === expected, `unexpected artifact path: ${String(data.path)}`);
  requireThat(typeof data.size === "number" && Number.isSafeInteger(data.size) && data.size > 0 && data.size <= 512 * 1024 * 1024,
    "invalid artifact size");
  requireThat(typeof data.sha256 === "string" && /^[a-f0-9]{64}$/.test(data.sha256), "invalid artifact digest");
  return { path: expected, size: data.size, sha256: data.sha256 };
}

function parseInventory(raw, names, path) {
  const entries = object(raw, "inventory");
  requireThat(sameNames(Object.keys(entries), names), "artifact inventory differs");
  return Object.fromEntries(names.map((name) => [name, parseFile(entries[name], path(name))]));
}

export function parseManifest(raw) {
  const data = object(raw, "release manifest");
  requireThat(data.schema === 1 && typeof data.tag === "string", "unknown manifest schema");
  const { tag, version } = parseTag(data.tag);
  requireThat(data.version === version && typeof data.source === "string", "manifest version/source differs");
  requireThat(data.productionCdnUntouched === true, "manifest must declare production CDN untouched");
  const builds = object(data.builds, "manifest builds");
  for (const key of ["mac", "phone", "axod"]) {
    requireThat(Number.isSafeInteger(builds[key]) && builds[key] > 0, `invalid manifest builds.${key}`);
  }
  const signing = object(data.signing, "manifest signing");
  for (const name of ARCHIVES) {
    requireThat(typeof signing[name] === "string" && signing[name].length > 0, `missing signing label: ${name}`);
  }
  return {
    schema: 1,
    repository: typeof data.repository === "string" ? data.repository : REPO,
    channel: typeof data.channel === "string" ? data.channel : "release",
    releaseEligible: data.releaseEligible === true,
    productionCdnUntouched: true,
    tag,
    version,
    source: parseSha(data.source),
    runId: positiveId(data.runId),
    stagingAttempt: positiveId(data.stagingAttempt),
    builds: { mac: builds.mac, phone: builds.phone, axod: builds.axod },
    signing: Object.fromEntries(ARCHIVES.map((name) => [name, signing[name]])),
    notes: Array.isArray(data.notes) ? data.notes.filter((note) => typeof note === "string") : [],
    archives: parseInventory(data.archives, ARCHIVE_NAMES, (name) => `${ARCHIVE_DIR}/${name}`),
  };
}
