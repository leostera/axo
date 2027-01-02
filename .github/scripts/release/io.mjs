import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ARCHIVES, ARCHIVE_DIR, OUTPUT, REPO, readConfig, requireThat } from "./model.mjs";

export function hash(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function localFile(root, relative) {
  const path = resolve(root, relative);
  requireThat(path.startsWith(resolve(root, OUTPUT) + "/") || path.startsWith(resolve(root, OUTPUT) + "\\"),
    "artifact outside release output");
  requireThat(lstatSync(path).isFile() && !lstatSync(path).isSymbolicLink(), "artifact is not a regular file");
  return readFileSync(path);
}

export function identity(root, path) {
  const bytes = localFile(root, path);
  return { path, size: bytes.byteLength, sha256: hash(bytes) };
}

export function verifyFiles(root, manifest) {
  for (const file of Object.values(manifest.archives)) {
    const actual = identity(root, file.path);
    requireThat(actual.size === file.size && actual.sha256 === file.sha256, `local artifact changed: ${file.path}`);
  }
}

export function run(args, env = {}) {
  try {
    return execFileSync(args[0], args.slice(1), {
      stdio: ["ignore", "pipe", "inherit"],
      env: { ...process.env, ...env },
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    }).trim();
  } catch (error) {
    throw new Error(`command failed: ${args[0]} ${args[1] ?? ""}`);
  }
}

const ALLOWED_REMOTE_HOSTS = new Set(["api.github.com", "github.com"]);

export async function readRemote(url, missing = false, authToken = process.env.GH_TOKEN ?? null) {
  const parsed = new URL(url);
  requireThat(parsed.protocol === "https:" && ALLOWED_REMOTE_HOSTS.has(parsed.hostname), "unexpected remote host");
  const headers = { "User-Agent": "axo-release-ci (https://github.com/leostera/axo)" };
  if (parsed.hostname === "api.github.com" && authToken) headers.Authorization = `Bearer ${authToken}`;
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(120_000), redirect: "follow" });
  if (response.status === 404 && missing) return null;
  requireThat(response.ok, `remote read failed: ${parsed.hostname} HTTP ${response.status}`);
  const reader = response.body?.getReader();
  requireThat(reader, "remote response has no body");
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      requireThat(size <= 512 * 1024 * 1024, "remote response too large");
      chunks.push(chunk.value);
    }
  } finally {
    await reader.cancel();
  }
  return new Uint8Array(Buffer.concat(chunks));
}

export async function jsonRemote(url, missing = false) {
  const bytes = await readRemote(url, missing);
  return bytes === null ? null : JSON.parse(new TextDecoder().decode(bytes));
}

export async function sourceGuard(tag, source) {
  const git = (...args) => run(["git", ...args]);
  const origin = git("remote", "get-url", "origin");
  requireThat(origin === `https://github.com/${REPO}` || origin === `https://github.com/${REPO}.git` ||
    origin === `git@github.com:${REPO}.git`, "unexpected origin repository");
  git("fetch", "--force", "--no-tags", "origin",
    `+refs/tags/${tag}:refs/tags/${tag}`, "+refs/heads/main:refs/remotes/origin/main");
  requireThat(git("rev-parse", "HEAD") === source, "HEAD differs from release source");
  requireThat(git("cat-file", "-t", `refs/tags/${tag}`) === "tag", "release tag must be annotated");
  requireThat(git("rev-parse", `refs/tags/${tag}^{commit}`) === source, "tag source differs");
  requireThat(git("rev-parse", "refs/remotes/origin/main") === source, "upstream main differs; release freeze broken");
  requireThat(git("status", "--porcelain", "--untracked-files=all") === "", "release source is dirty");
}

export function requirePublisher(manifest, env) {
  const tagRef = `refs/tags/${manifest.tag}`;
  const eventOk = env.GITHUB_EVENT_NAME === "push" || env.GITHUB_EVENT_NAME === "workflow_dispatch";
  requireThat(env.GITHUB_ACTIONS === "true" && env.GITHUB_REPOSITORY === REPO &&
    eventOk && env.GITHUB_REF === tagRef &&
    env.GITHUB_SHA === manifest.source && env.GITHUB_RUN_ID === manifest.runId,
    "publication is restricted to the pinned release tag run");
}

function listTar(path) {
  return run(["tar", "-tzf", path]).split("\n").map((line) => line.replace(/^\.\//, "")).filter(Boolean);
}

function listZip(path) {
  const script = "import sys, zipfile; print('\\n'.join(zipfile.ZipFile(sys.argv[1]).namelist()))";
  return run(["python3", "-c", script, path]).split("\n").filter(Boolean);
}

function zipJson(path, member) {
  const script = "import json, sys, zipfile; print(json.dumps(json.loads(zipfile.ZipFile(sys.argv[1]).read(sys.argv[2]))))";
  return JSON.parse(run(["python3", "-c", script, path, member]));
}

function appPlist(path) {
  const script = [
    "import json, plistlib, sys, zipfile",
    "p = plistlib.loads(zipfile.ZipFile(sys.argv[1]).read('Axo.app/Contents/Info.plist'))",
    "keys = ['CFBundleIdentifier','CFBundleShortVersionString','CFBundleVersion','AXODBuildNumber','AXOGitCommit']",
    "print(json.dumps({k: p.get(k) for k in keys}))",
  ].join("; ");
  return JSON.parse(run(["python3", "-c", script, path]));
}

function requireMembers(label, actual, required) {
  const set = new Set(actual);
  for (const member of required) requireThat(set.has(member), `${label} is missing ${member}`);
}

export function inspectPayloads(root, manifest) {
  const { version, builds } = readConfig(root);
  requireThat(manifest.version === version, "manifest version differs from config.json");
  const manifestBuilds = manifest.builds ?? builds;
  requireThat(manifestBuilds.mac === builds.mac && manifestBuilds.axod === builds.axod &&
    manifestBuilds.phone === builds.phone, "manifest builds differ from config.json");

  const sums = Object.entries(manifest.archives).filter(([name]) => name !== "SHA256SUMS.txt")
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, file]) => `${file.sha256}  ${name}`).join("\n") + "\n";
  requireThat(readFileSync(resolve(root, manifest.archives["SHA256SUMS.txt"].path), "utf8") === sums,
    "checksum inventory differs");

  for (const name of ARCHIVES) {
    const path = resolve(root, manifest.archives[name].path);
    if (name.endsWith(".app.zip") || name.endsWith("-app.zip")) {
      const members = listZip(path);
      requireMembers(name, members, [
        "Axo.app/Contents/Info.plist",
        "Axo.app/Contents/MacOS/Axo",
        "Axo.app/Contents/Helpers/axod",
        "Axo.app/Contents/Helpers/axo",
        "Axo.app/Contents/Helpers/axo-askpass",
      ]);
      requireThat(members.some((m) => m.startsWith("Axo.app/Contents/Resources/AxoPi/") && m.endsWith(".js")),
        `${name} is missing the bundled Pi extension`);
      const plist = appPlist(path);
      requireThat(plist.CFBundleIdentifier === "dev.leostera.axo", "app bundle identifier differs");
      requireThat(plist.CFBundleShortVersionString === manifest.version, "app version differs");
      requireThat(String(plist.CFBundleVersion) === String(manifestBuilds.mac), "app build number differs");
      requireThat(String(plist.AXODBuildNumber) === String(manifestBuilds.axod), "app axod build number differs");
      const embedded = String(plist.AXOGitCommit ?? "");
      requireThat(embedded.length >= 7 && manifest.source.startsWith(embedded), "app embedded commit differs");
    } else if (name.endsWith(".tar.gz")) {
      requireMembers(name, listTar(path), ["axod", "axo", "axo-askpass", "AxoPi/index.js"]);
    } else if (name.endsWith(".deb")) {
      const listing = run(["dpkg-deb", "-c", path]);
      for (const member of [
        "./usr/lib/axo/axod",
        "./usr/lib/axo/axo",
        "./usr/lib/axo/axo-askpass",
        "./usr/lib/axo/AxoPi/index.js",
        "./usr/bin/axo",
        "./usr/bin/axod",
      ]) requireThat(listing.includes(member), `${name} is missing ${member}`);
    } else if (name.endsWith(".pkg")) {
      const bytes = readFileSync(path);
      requireThat(bytes.length > 1024 && bytes.subarray(0, 4).toString("ascii") === "xar!",
        `${name} is not a xar product archive`);
    } else if (name.endsWith(".dmg")) {
      const bytes = readFileSync(path);
      requireThat(bytes.length > 4096 && bytes.subarray(bytes.length - 512, bytes.length - 508).toString("ascii") === "koly",
        `${name} is not a UDIF disk image`);
    } else if (name.endsWith(".rpm")) {
      const bytes = readFileSync(path);
      requireThat(bytes.length > 1024 && bytes.subarray(0, 4).toString("hex") === "edabeedb",
        `${name} is not an RPM package`);
    } else if (name.endsWith(".sh")) {
      const bytes = readFileSync(path);
      requireThat(bytes.subarray(0, 9).toString("ascii") === "#!/bin/sh", `${name} is not a sh installer`);
    } else if (name.endsWith(".exe")) {
      const bytes = readFileSync(path);
      requireThat(bytes.length > 0x40 && bytes.subarray(0, 2).toString("ascii") === "MZ",
        `${name} is not a Windows PE executable`);
      const pe = bytes.readUInt32LE(0x3c);
      requireThat(pe + 6 <= bytes.length && bytes.subarray(pe, pe + 4).toString("hex") === "50450000" &&
        bytes.subarray(pe + 4, pe + 6).toString("hex") === "6486", `${name} is not an x64 PE executable`);
      requireThat(bytes.includes(Buffer.from("AXOSETU1")), `${name} is missing the Axo setup footer`);
    } else if (name.endsWith(".zip")) {
      const members = listZip(path);
      requireMembers(name, members, ["axod.exe", "build-manifest.json"]);
      const buildManifest = zipJson(path, "build-manifest.json");
      requireThat(buildManifest.version === `${manifest.version}.0`, "Windows package version differs");
      requireThat(buildManifest.gitCommit === manifest.source, "Windows package commit differs");
      requireThat(buildManifest.signature === "NotSigned", "Windows package signature differs");
    } else {
      throw new Error(`unexpected archive: ${name}`);
    }
  }
}
