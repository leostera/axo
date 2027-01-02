#!/usr/bin/env node
// Promote a tag's GitHub Release to the canonical release by attaching the
// verified CDN artifacts and CDN-matching checksums (including the notarized
// macOS app). CI-built unsigned artifacts already on the release remain as
// additional assets. Production latest.json is only read, never written.
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import {
  REPO, changelogFor, checkVersions, commitsSinceTag, parseTag, readConfig, requireThat,
} from "./release/model.mjs";
import {
  checksumEntries, formatChecksums, parseLatestRelease,
} from "../../tools/release/checksums.mjs";

function arg(name) {
  const index = process.argv.indexOf(`--${name}`);
  requireThat(index !== -1 && process.argv[index + 1], `missing --${name}`);
  return process.argv[index + 1];
}

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function gh(args, allowFailure = false) {
  const result = spawnSync("gh", args, { encoding: "utf8", env: process.env });
  if (!allowFailure && result.status !== 0) {
    throw new Error(`gh ${args.slice(0, 3).join(" ")} failed: ${(result.stderr || result.stdout || "").trim()}`);
  }
  return { status: result.status, stdout: (result.stdout || "").trim(), stderr: (result.stderr || "").trim() };
}

async function download(url, cap = 512 * 1024 * 1024) {
  const response = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(120_000) });
  requireThat(response.ok, `CDN read failed for ${url}: HTTP ${response.status}`);
  const reader = response.body?.getReader();
  requireThat(reader, `CDN response has no body for ${url}`);
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      requireThat(size <= cap, `CDN artifact too large: ${url}`);
      chunks.push(chunk.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return new Uint8Array(Buffer.concat(chunks));
}

function verifyNotarizedMac(zipPath, version, builds, source, team) {
  const work = mkdtempSync(join(tmpdir(), "axo-canonical-mac-"));
  try {
    execFileSync("/usr/bin/ditto", ["-x", "-k", zipPath, work], { stdio: "inherit" });
    const app = join(work, "Axo.app");
    requireThat(existsSync(app), "canonical Mac archive has no Axo.app");
    const info = JSON.parse(execFileSync("/usr/bin/plutil", [
      "-convert", "json", "-o", "-", join(app, "Contents/Info.plist"),
    ], { encoding: "utf8" }));
    requireThat(info.CFBundleIdentifier === "dev.leostera.axo", "canonical app bundle identifier differs");
    requireThat(info.CFBundleShortVersionString === version, "canonical app version differs");
    requireThat(String(info.CFBundleVersion) === String(builds.mac), "canonical app build differs");
    requireThat(String(info.AXODBuildNumber) === String(builds.axod), "canonical app axod build differs");
    const embedded = String(info.AXOGitCommit ?? "");
    requireThat(embedded.length >= 7 && source.startsWith(embedded), "canonical app commit differs");
    execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", app], { stdio: "inherit" });
    const details = execFileSync("/usr/bin/codesign", ["-dv", "--verbose=4", app], {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    });
    const actualTeam = details.split("\n").find((line) => line.startsWith("TeamIdentifier="))?.slice("TeamIdentifier=".length);
    requireThat(actualTeam === team, `canonical app team differs: ${actualTeam}`);
    requireThat(/Authority=Developer ID Application: /.test(execFileSync("/usr/bin/codesign", ["-dvv", app], {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    })), "canonical app lacks Developer ID Application signature");
    execFileSync("/usr/sbin/spctl", ["--assess", "--type", "execute", app], { stdio: "inherit" });
    execFileSync("/usr/bin/xcrun", ["stapler", "validate", app], { stdio: "inherit" });
  } finally {
    execFileSync("/bin/chmod", ["-R", "u+w", work], { stdio: "ignore" });
    rmSync(work, { recursive: true, force: true });
  }
}

const tag = arg("tag");
const { version } = parseTag(tag);
requireThat(process.env.GITHUB_ACTIONS === "true" && process.env.GITHUB_REF === `refs/tags/${tag}`,
  "dispatch this workflow on the tag ref it publishes");
const root = process.cwd();
const source = git("rev-parse", "HEAD");
requireThat(process.env.GITHUB_SHA === source, "checked out commit differs from workflow SHA");
requireThat(git("cat-file", "-t", `refs/tags/${tag}`) === "tag", "release tag must be annotated");
requireThat(git("rev-parse", `refs/tags/${tag}^{commit}`) === source, "tag points at a different commit");
checkVersions(root, version);
const config = JSON.parse(readFileSync(join(root, "config.json"), "utf8"));
const { builds } = readConfig(root);
const latestUrl = config.publish?.url;
requireThat(typeof latestUrl === "string", "config.json publish.url is missing");
const response = await fetch(latestUrl, { redirect: "follow", signal: AbortSignal.timeout(60_000) });
requireThat(response.ok, `CDN latest.json read failed: HTTP ${response.status}`);
const release = parseLatestRelease(await response.json());
requireThat(release.version === version && release.commit === source &&
  release.build === builds.mac && release.axodBuild === builds.axod,
  `CDN latest.json does not match ${tag} at ${source}`);
requireThat(release.integrity, "CDN latest.json lacks integrity metadata");
requireThat(release.artifacts["aarch64-apple-darwin"], "CDN latest.json lacks the canonical macOS artifact");
const cdnBase = new URL("./", latestUrl).toString();
const entries = checksumEntries(release);
const outDir = resolve(root, "dist/canonical");
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
const files = [];
for (const entry of entries) {
  const bytes = await download(new URL(entry.filename, cdnBase).toString());
  const digest = createHash("sha256").update(bytes).digest("hex");
  requireThat(bytes.byteLength === entry.size && digest === entry.sha256,
    `CDN bytes differ from latest.json for ${entry.filename}`);
  const target = join(outDir, entry.filename);
  writeFileSync(target, bytes);
  files.push(target);
}
const sumsPath = join(outDir, "SHA256SUMS.txt");
writeFileSync(sumsPath, formatChecksums(release));
files.push(sumsPath);

const macEntry = entries.find((entry) => entry.target === "aarch64-apple-darwin");
verifyNotarizedMac(join(outDir, macEntry.filename), version, builds, source, config.apple?.team);

const notes = [
  `# Axo ${version}`,
  "",
  `Source: ${source}`,
  `Canonical CDN manifest: ${latestUrl}`,
  "",
  "## Canonical release artifacts",
  "",
  "Verified public CDN artifacts, including the notarized macOS app. `SHA256SUMS.txt` matches the CDN checksums.",
  "",
  ...entries.map((entry) => `- \`${entry.filename}\` (${entry.size} bytes, sha256 \`${entry.sha256}\`)`),
];
const changelog = changelogFor(root, version);
if (changelog) notes.push("", "## Changelog", "", changelog);
const commits = commitsSinceTag(root, tag);
if (commits) notes.push("", "## Commits since previous tag", "", commits);
notes.push(
  "",
  "## CI-built artifacts",
  "",
  "Additional CI-built artifacts attached to this release (if present) are unsigned/adhoc and NOT notarized; use the canonical CDN artifacts above for installation.",
);
const notesPath = join(outDir, "release-notes.md");
writeFileSync(notesPath, `${notes.join("\n")}\n`);

const expectedSizes = new Map(files.map((file) => [basename(file), statSync(file).size]));
let view = gh(["release", "view", tag, "--repo", REPO, "--json", "assets,isDraft,isPrerelease,url"], true);
if (view.status !== 0) {
  gh(["release", "create", tag, ...files, "--repo", REPO, "--verify-tag", "--draft",
    "--title", `Axo ${version}`, "--notes-file", notesPath]);
  view = gh(["release", "view", tag, "--repo", REPO, "--json", "assets,isDraft,isPrerelease,url"]);
} else {
  const current = JSON.parse(view.stdout);
  const existing = new Map(current.assets.map((asset) => [asset.name, asset.size]));
  for (const file of files) {
    const name = basename(file);
    if (existing.has(name)) {
      requireThat(existing.get(name) === expectedSizes.get(name), `existing release asset conflicts: ${name}`);
    } else {
      gh(["release", "upload", tag, file, "--repo", REPO]);
    }
  }
}
view = gh(["release", "view", tag, "--repo", REPO, "--json", "assets,isDraft,isPrerelease,url"]);
let current = JSON.parse(view.stdout);
for (const [name, size] of expectedSizes) {
  const asset = current.assets.find((candidate) => candidate.name === name);
  requireThat(asset && asset.size === size, `canonical release asset missing or size differs: ${name}`);
}
const editArgs = ["release", "edit", tag, "--repo", REPO, "--title", `Axo ${version}`,
  "--notes-file", notesPath, "--prerelease=false"];
if (current.isDraft) editArgs.push("--draft=false");
gh(editArgs);
view = gh(["release", "view", tag, "--repo", REPO, "--json", "assets,isDraft,isPrerelease,url"]);
current = JSON.parse(view.stdout);
requireThat(!current.isDraft && !current.isPrerelease, "canonical release was not published");
for (const [name, size] of expectedSizes) {
  const asset = current.assets.find((candidate) => candidate.name === name);
  requireThat(asset && asset.size === size, `published canonical release asset missing: ${name}`);
}
console.log(`Promoted ${tag} to canonical GitHub Release ${current.url} with ${entries.length} CDN artifacts + SHA256SUMS.txt`);
