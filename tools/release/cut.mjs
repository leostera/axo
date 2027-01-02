#!/usr/bin/env node
// Local Axo release coordinator, adapted from spock's scripts/release.ts.
//
//   node tools/release/cut.mjs --version MAJOR.MINOR [--plan | --resume | --status]
//
// Default: require the actual clean main clone equal to origin/main, review
// scoped version edits, commit/push them, wait for main CI, then push one
// immutable annotated vMAJOR.MINOR tag. Pushing the tag starts release.yml.
// --confirm vMAJOR.MINOR is required for noninteractive mutations.
// No force operations, retagging, or alternate checkout.
import { spawn } from "node:child_process";
import { lstatSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  checkVersions, parseVersion, readConfig, requireThat, workspaceCrates,
} from "../../.github/scripts/release/model.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const REPO = "leostera/axo";
const REMOTE = `https://github.com/${REPO}.git`;

export const HELP = `Usage: node tools/release/cut.mjs --version MAJOR.MINOR [--plan | --resume | --status]

  --plan                    Read-only version edit preview (fetches main)
  --resume                  Resume prepared main, or inspect an existing tagged release
  --retry-failed            With --resume, rerun failed jobs of the existing Release run
  --status                  Read-only release and independent-verification status
  --confirm vMAJOR.MINOR    Explicit noninteractive preparation/tag approval

Default: require clean actual main == origin/main; review scoped version edits
(config.json, Cargo.toml, Cargo.lock); run release tests; commit/push main;
wait for CI on that commit; confirm and push annotated tag vMAJOR.MINOR.
Axo keeps its own version (MAJOR.MINOR) and build numbers; bump builds.axod in
its own commit before running this when the daemon changed. The tag starts the
GitHub Release workflow; the notarized Mac + CDN release remains
tools/release/publish.sh + tools/release/publish_host.sh.
`;

export function parseOptions(args) {
  const values = new Map();
  const flags = new Set(["--plan", "--resume", "--status", "--retry-failed"]);
  for (let index = 0; index < args.length; index++) {
    const key = args[index];
    requireThat(!values.has(key), `duplicate option: ${key}`);
    if (flags.has(key)) values.set(key, true);
    else {
      requireThat(key === "--version" || key === "--confirm", `unknown option: ${key}`);
      const value = args[++index];
      requireThat(value && !value.startsWith("--"), `missing value: ${key}`);
      values.set(key, value);
    }
  }
  requireThat(typeof values.get("--version") === "string", "--version is required");
  const version = parseVersion(values.get("--version"));
  const modes = ["plan", "resume", "status"];
  const selected = modes.filter((mode) => values.has(`--${mode}`));
  requireThat(selected.length <= 1, "choose only one mode");
  const mode = selected.length === 0 ? "release" : selected[0];
  const confirm = values.get("--confirm");
  requireThat(confirm === undefined || confirm === `v${version}`, "--confirm must equal the requested canonical tag");
  requireThat(confirm === undefined || mode === "release" || mode === "resume", "read-only modes cannot accept approval");
  const retryFailed = values.has("--retry-failed");
  requireThat(!retryFailed || mode === "resume", "--retry-failed requires --resume");
  return { version, mode, confirm, retryFailed };
}

export function runner(root) {
  return async (argv) => {
    const child = spawn(argv[0], argv.slice(1), { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
    const stdout = [];
    const stderr = [];
    child.stdout.setEncoding("utf8").on("data", (chunk) => stdout.push(chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk) => stderr.push(chunk));
    const code = await new Promise((resolveExit, rejectExit) => {
      child.on("error", rejectExit);
      child.on("close", resolveExit);
    });
    const out = stdout.join("").trim();
    const err = stderr.join("").trim();
    requireThat(code === 0, `command failed (${code}): ${argv.slice(0, 2).join(" ")}${err ? `\n${err}` : ""}`);
    return out;
  };
}

export async function cleanMain(root, run) {
  const [gitDir, commonDir] = (await run([
    "git", "rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir",
  ])).split("\n");
  requireThat(Boolean(gitDir && commonDir) && realpathSync(gitDir) === realpathSync(commonDir),
    "release must run in the actual main clone, not a linked worktree");
  const top = await run(["git", "rev-parse", "--show-toplevel"]);
  requireThat(realpathSync(top) === realpathSync(root), "wrong release source root");
  requireThat(await run(["git", "branch", "--show-current"]) === "main", "release requires main");
  const origin = await run(["git", "remote", "get-url", "origin"]);
  requireThat([REMOTE, `https://github.com/${REPO}`, `git@github.com:${REPO}.git`].includes(origin),
    "unexpected origin; refusing another repository");
  requireThat(await run(["git", "status", "--porcelain=v1", "--untracked-files=all"]) === "",
    "main has staged, unstaged or untracked files; integrate them before releasing");
  await run(["git", "fetch", "--no-tags", "origin"]);
  const source = await run(["git", "rev-parse", "HEAD"]);
  requireThat(/^[a-f0-9]{40}$/.test(source), "invalid HEAD");
  requireThat(source === await run(["git", "rev-parse", "refs/remotes/origin/main"]),
    "HEAD differs from freshly fetched origin/main");
  return { source };
}

export function checkEnvironment(raw, policies) {
  const env = raw;
  requireThat(env?.name === "release" && Array.isArray(env.protection_rules), "missing release environment");
  requireThat(env.deployment_branch_policy?.custom_branch_policies === true
    && env.deployment_branch_policy?.protected_branches === false,
  "release must use custom tag-only policies");
  const branches = policies?.branch_policies;
  requireThat(Array.isArray(branches) && branches.length === 1
    && branches[0]?.type === "tag" && branches[0]?.name === "v*",
  "release environment must allow only tags v*");
}

export async function protectedEnvironment(run) {
  const base = `repos/${REPO}/environments/release`;
  const env = JSON.parse(await run(["gh", "api", base]));
  const policies = JSON.parse(await run(["gh", "api", `${base}/deployment-branch-policies`]));
  checkEnvironment(env, policies);
}

export function sameSource(actual, expected) {
  requireThat(actual.source === expected.source, "release freeze changed; stop and reconcile, never retag");
}

export async function remoteTag(run, tag) {
  const rows = (await run(["git", "ls-remote", "--tags", "origin", `refs/tags/${tag}`, `refs/tags/${tag}^{}`]))
    .split("\n").filter(Boolean).map((line) => line.split(/\s+/));
  if (rows.length === 0) return undefined;
  const peeled = rows.find((row) => row[1] === `refs/tags/${tag}^{}`);
  requireThat(rows.length === 2 && peeled && /^[a-f0-9]{40}$/.test(peeled[0]),
    "release tag exists but is not an annotated tag; never move it");
  return peeled[0];
}

export function currentVersion(root) {
  return readConfig(root).version;
}

function compareVersions(left, right) {
  const [lm, ln] = left.split(".").map(Number);
  const [rm, rn] = right.split(".").map(Number);
  return lm - rm || ln - rn;
}

function readRegular(root, path) {
  const file = join(root, path);
  requireThat(lstatSync(file).isFile(), `${path}: release inputs must be regular files, not symlinks`);
  return readFileSync(file, "utf8");
}

/** Plan all version edits in memory. No writes, subprocesses, or network. */
export function planVersionEdits(root, next) {
  next = parseVersion(next);
  const config = readConfig(root);
  const current = config.version;
  requireThat(compareVersions(next, current) > 0, `release version must advance from ${current} to a newer MAJOR.MINOR`);
  const changelog = readRegular(root, "CHANGELOG.md");
  const escaped = next.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  requireThat(new RegExp(`^## ${escaped}(?:[\\s(].*)?$`, "m").test(changelog),
    `CHANGELOG.md needs a "## ${next}" section before releasing; release copy is reviewed, never generated`);

  const configBefore = readRegular(root, "config.json");
  const versionPattern = /^([ \t]*"version"[ \t]*:[ \t]*")([^"]+)(")/m;
  requireThat([...configBefore.matchAll(new RegExp(versionPattern.source, "gm"))].length === 1,
    "config.json: expected one version field");
  let configAfter = configBefore.replace(versionPattern, (_, prefix, value, suffix) => {
    requireThat(value === current, `config.json version drift: ${value} != ${current}`);
    return prefix + next + suffix;
  });
  const macPattern = /^([ \t]*"mac"[ \t]*:[ \t]*)(\d+)([ \t]*,?)/m;
  requireThat([...configBefore.matchAll(new RegExp(macPattern.source, "gm"))].length === 1,
    "config.json: expected one builds.mac field");
  const nextMac = config.builds.mac + 1;
  configAfter = configAfter.replace(macPattern, (_, prefix, value, suffix) => {
    requireThat(Number(value) === config.builds.mac, `config.json builds.mac drift: ${value} != ${config.builds.mac}`);
    return prefix + nextMac + suffix;
  });
  const plannedConfig = JSON.parse(configAfter);
  requireThat(plannedConfig.version === next && plannedConfig.builds.mac === nextMac
    && plannedConfig.builds.phone === config.builds.phone && plannedConfig.builds.axod === config.builds.axod,
  "config.json plan changed unexpected fields");

  const cargoBefore = readRegular(root, "Cargo.toml");
  const cargoPattern = /(^\[workspace\.package\][\s\S]*?^version[ \t]*=[ \t]*")([^"]+)(")/m;
  const cargoMatches = [...cargoBefore.matchAll(new RegExp(cargoPattern.source, "gm"))];
  requireThat(cargoMatches.length === 1, "Cargo.toml: expected one workspace.package version");
  const cargoAfter = cargoBefore.replace(cargoPattern, (_, prefix, value, suffix) => {
    requireThat(value === `${current}.0`, `Cargo.toml workspace version drift: ${value} != ${current}.0`);
    return prefix + `${next}.0` + suffix;
  });

  const crates = workspaceCrates(root);
  requireThat(crates.length > 0, "workspace crate inventory is empty");
  const lockBefore = readRegular(root, "Cargo.lock");
  const found = new Set();
  const lockAfter = lockBefore.replace(/^\[\[package\]\][\s\S]*?(?=^\[\[package\]\]|$(?![\s\S]))/gm, (block) => {
    const name = block.match(/^\s*name\s*=\s*"([^"]+)"/m)?.[1];
    const version = block.match(/^\s*version\s*=\s*"([^"]+)"/m)?.[1];
    if (!name || !version || /^\s*source\s*=/m.test(block) || !crates.includes(name)) return block;
    requireThat(!found.has(name), `Cargo.lock: duplicate workspace package ${name}`);
    requireThat(version === `${current}.0`, `Cargo.lock version drift for ${name}: ${version} != ${current}.0`);
    found.add(name);
    return block.replace(/^(\s*version\s*=\s*")[^"]+(".*)$/m, (_, prefix, suffix) => prefix + `${next}.0` + suffix);
  });
  requireThat(found.size === crates.length, `Cargo.lock is missing workspace crates: ${crates.filter((name) => !found.has(name)).join(", ")}`);

  return [
    { path: "config.json", before: configBefore, after: configAfter },
    { path: "Cargo.toml", before: cargoBefore, after: cargoAfter },
    { path: "Cargo.lock", before: lockBefore, after: lockAfter },
  ];
}

/** Compare-and-swap every planned file; never overwrite another session's edits. */
export function applyEdits(root, edits) {
  requireThat(edits.length > 0, "invalid version edit inventory");
  const paths = edits.map((edit) => resolve(root, edit.path));
  requireThat(new Set(paths).size === paths.length, "duplicate version edit path");
  for (const [index, file] of paths.entries()) {
    requireThat(lstatSync(file).isFile() && readFileSync(file, "utf8") === edits[index].before,
      `source changed: ${edits[index].path}`);
  }
  // Leave partial preparation visible after I/O failure. Never reset/stash/restore to conceal it.
  for (const [index, file] of paths.entries()) writeFileSync(file, edits[index].after);
}

export async function approve(options, action, io = process) {
  const tag = `v${options.version}`;
  if (options.confirm === tag) return;
  requireThat(io.stdin.isTTY && io.stdout.isTTY,
    "interactive approval required; use --confirm <exact-tag> only after explicit release approval");
  const terminal = createInterface({ input: io.stdin, output: io.stdout });
  try {
    requireThat(await terminal.question(`${action}\nType ${tag} to approve: `) === tag, "release not approved; stopped");
  } finally {
    terminal.close();
  }
}

export function parseRuns(raw, source, expectedEvent = "push") {
  requireThat(Array.isArray(raw), "invalid workflow run response");
  return raw.map((row) => {
    requireThat(row && typeof row === "object", "invalid workflow run");
    const { databaseId, headSha, event, status, conclusion, url } = row;
    requireThat(Number.isSafeInteger(databaseId) && databaseId > 0 && headSha === source && event === expectedEvent
      && typeof status === "string" && (conclusion === null || typeof conclusion === "string")
      && typeof url === "string" && url === `https://github.com/${REPO}/actions/runs/${databaseId}`,
    "workflow run identity differs");
    return { databaseId, headSha, event, status, conclusion, url };
  });
}

export async function runs(run, workflow, source, branch, event = "push") {
  const args = ["gh", "run", "list", "--repo", REPO, "--workflow", workflow,
    "--commit", source, "--event", event, "--limit", "100", "--json",
    "databaseId,headSha,event,status,conclusion,url"];
  if (branch) args.push("--branch", branch);
  return parseRuns(JSON.parse(await run(args)), source, event);
}

export async function waitForCI(run, source, sleep = (ms) => new Promise((done) => setTimeout(done, ms)), timeoutMs = 3 * 60 * 60 * 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = await runs(run, "ci.yml", source, "main");
    requireThat(found.length <= 1, "ambiguous main CI runs; inspect before tagging");
    if (found.length === 1) {
      const check = found[0];
      console.log(`CI: ${check.url} (${check.status})`);
      if (check.status === "completed") {
        requireThat(check.conclusion === "success", "main CI did not pass; no tag created; repair main, then --resume");
        return;
      }
    }
    await sleep(15_000);
  }
  throw new Error("main CI timed out; no tag created; inspect checks, then --resume");
}

export async function printReleaseStatus(run, source, tag) {
  const producer = await runs(run, "release.yml", source, tag);
  const verifier = await runs(run, "verify-release.yml", source, undefined, "workflow_run");
  for (const [label, entries] of [["Release", producer], ["Public verification", verifier]]) {
    if (entries.length === 0) console.log(`${label}: not started`);
    for (const item of entries) console.log(`${label}: ${item.conclusion || item.status} ${item.url}`);
  }
  console.log("Only a successful independent public-verification run establishes a complete GitHub Release.");
  return producer;
}

async function prepare(root, run, options) {
  const before = await cleanMain(root, run);
  const edits = planVersionEdits(root, options.version);
  console.log(`Prepare ${currentVersion(root)} -> ${options.version} on ${before.source}:`);
  for (const edit of edits) console.log(`  ${edit.path}`);
  if (options.mode === "plan") return;
  await protectedEnvironment(run);
  await approve(options, "Prepare and push ONLY these version files to main. Publication tag follows only after passing CI and a final freeze check.");
  sameSource(await cleanMain(root, run), before);
  requireThat(await remoteTag(run, `v${options.version}`) === undefined, "tag already exists; use --status or --resume");
  applyEdits(root, edits);
  checkVersions(root, options.version);
  await run(["npm", "run", "test:release"]);
  const changed = (await run(["git", "diff", "--name-only"])).split("\n").filter(Boolean).sort();
  requireThat(JSON.stringify(changed) === JSON.stringify(edits.map((edit) => edit.path).sort()),
    "unexpected preparation changes; retained for inspection, no commit created");
  requireThat(await run(["git", "diff", "--cached", "--name-only"]) === ""
    && await run(["git", "ls-files", "--others", "--exclude-standard"]) === "",
  "index or untracked files changed during preparation");
  for (const edit of edits) {
    requireThat(readFileSync(join(root, edit.path), "utf8") === edit.after, `prepared bytes changed: ${edit.path}`);
  }
  requireThat(await run(["git", "rev-parse", "HEAD"]) === before.source, "HEAD moved during preparation");
  await run(["git", "fetch", "--no-tags", "origin"]);
  requireThat(await run(["git", "rev-parse", "origin/main"]) === before.source, "main advanced during preparation; stop and reconcile");
  await run(["git", "add", "--", ...edits.map((edit) => edit.path)]);
  console.log(await run(["git", "diff", "--cached", "--stat"]));
  const builds = readConfig(root).builds;
  await run(["git", "commit", "-m",
    `chore(release): prepare Axo ${options.version} (mac ${builds.mac}, axod ${builds.axod})`,
    "--", ...edits.map((edit) => edit.path)]);
  await run(["git", "push", "origin", "main"]);
}

async function tagPrepared(root, run, options, { sleep } = {}) {
  const frozen = await cleanMain(root, run);
  checkVersions(root, options.version);
  await waitForCI(run, frozen.source, sleep);
  await protectedEnvironment(run);
  await approve(options, `Create and push immutable annotated tag v${options.version} at ${frozen.source}. This starts the GitHub Release workflow with no further approval. The CDN/Mac release is published separately by tools/release/publish.sh.`);
  sameSource(await cleanMain(root, run), frozen);
  const tag = `v${options.version}`;
  requireThat(await remoteTag(run, tag) === undefined, "remote tag appeared; inspect instead of creating another release");
  requireThat(await run(["git", "tag", "--list", tag]) === "", "local tag exists; inspect it and explicitly push the verified original, never recreate it");
  await run(["git", "tag", "--annotate", tag, frozen.source, "--message",
    `Axo ${options.version}\n\nSource: ${frozen.source}`]);
  sameSource(await cleanMain(root, run), frozen);
  await run(["git", "push", "origin", `refs/tags/${tag}`]);
  requireThat(await remoteTag(run, tag) === frozen.source, "remote tag identity differs; stop and reconcile");
  console.log(`Frozen ${tag} at ${frozen.source}. Keep main unchanged until every channel is verified.`);
  await printReleaseStatus(run, frozen.source, tag);
}

async function resumeExisting(root, run, options, source) {
  const tag = `v${options.version}`;
  const producer = await printReleaseStatus(run, source, tag);
  if (!options.retryFailed) return;
  sameSource(await cleanMain(root, run), { source });
  await protectedEnvironment(run);
  requireThat(producer.length === 1, "ambiguous/missing producer; never create a replacement run");
  const original = producer[0];
  requireThat(original.status === "completed" && original.conclusion === "failure",
    "producer is not a completed failed run");
  await approve(options, `Retry only failed jobs of ORIGINAL run ${original.databaseId} at ${source}. Public bytes are reconciled; conflicts stop.`);
  sameSource(await cleanMain(root, run), { source });
  requireThat(await remoteTag(run, tag) === source, "immutable tag moved; refusing recovery");
  await run(["gh", "run", "rerun", String(original.databaseId), "--failed", "--repo", REPO]);
}

export async function execute(root, run, options, { sleep } = {}) {
  const tag = `v${options.version}`;
  const publishedSource = await remoteTag(run, tag);
  if (options.mode === "status") {
    requireThat(publishedSource, "release tag does not exist");
    await printReleaseStatus(run, publishedSource, tag);
    return;
  }
  if (options.mode === "resume" && publishedSource) {
    if (options.retryFailed) requireThat(!process.env.CI, "run operator recovery outside CI");
    await resumeExisting(root, run, options, publishedSource);
    return;
  }
  requireThat(!process.env.CI || options.mode === "plan", "operator release command cannot mutate from CI");
  requireThat(publishedSource === undefined, "release tag already exists; use --status or --resume");
  requireThat(!options.retryFailed, "there is no original run to retry");
  if (options.mode === "resume") {
    requireThat(currentVersion(root) === options.version, "no prepared version; omit --resume");
  } else {
    await prepare(root, run, options);
  }
  if (options.mode !== "plan") await tagPrepared(root, run, options, { sleep });
}

export async function main(args = process.argv.slice(2)) {
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    console.log(HELP);
    return;
  }
  const options = parseOptions(args);
  const root = ROOT;
  await execute(root, runner(root), options);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(`release: ${error instanceof Error ? error.message : String(error)}`);
    console.error("Stopped without rollback. Preserve the checkout and inspect before retrying.");
    process.exitCode = 1;
  });
}
