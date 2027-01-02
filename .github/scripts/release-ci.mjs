#!/usr/bin/env node
// CI-only release automation mirroring spock's .github/scripts/release-ci.ts:
// preflight, binary-version, manifest, reconcile and apply --channel github.
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  ARCHIVES, ARCHIVE_DIR, ARCHIVE_NAMES, OUTPUT, REPO, SIGNING, checkVersions, parseManifest, parseSha,
  parseTag, parseVersion, positiveId, readConfig, requireThat,
} from "./release/model.mjs";
import {
  identity, inspectPayloads, requirePublisher, run, sourceGuard, verifyFiles,
} from "./release/io.mjs";
import { checkReleaseEnvironment, checkSourceCi } from "./release/environment.mjs";
import { publishGithub, reconcile } from "./release/publish.mjs";

function options(args) {
  const values = new Map();
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i];
    const value = args[i + 1];
    requireThat(key !== undefined && key.startsWith("--") && value !== undefined && !value.startsWith("--") && !values.has(key),
      "invalid/duplicate CLI option");
    requireThat(["--version", "--tag", "--source", "--manifest", "--out", "--channel", "--axo", "--axod", "--axod-build"].includes(key),
      `unknown option ${key}`);
    values.set(key, value);
  }
  return values;
}

function argument(values, key) {
  const value = values.get(key);
  requireThat(value !== undefined, `missing ${key}`);
  return value;
}

export async function preflight(tag, source) {
  const { version } = parseTag(tag);
  parseSha(source);
  checkVersions(process.cwd(), version);
  await sourceGuard(tag, source);
  await checkReleaseEnvironment(tag);
  await checkSourceCi(source);
}

export async function createManifest(root, tag, source, runId, attempt) {
  const { version } = parseTag(tag);
  parseSha(source);
  const files = Object.fromEntries(ARCHIVES.map((name) => [name, identity(root, `${ARCHIVE_DIR}/${name}`)]));
  const sums = Object.entries(files)
    .map(([name, file]) => `${file.sha256}  ${name}`)
    .sort((left, right) => left.split("  ")[1].localeCompare(right.split("  ")[1]))
    .join("\n") + "\n";
  writeFileSync(resolve(root, `${ARCHIVE_DIR}/SHA256SUMS.txt`), sums, { flag: "wx" });
  const { builds } = readConfig(root);
  const manifest = parseManifest({
    schema: 1,
    repository: REPO,
    channel: "release",
    releaseEligible: false,
    productionCdnUntouched: true,
    tag,
    version,
    source,
    runId: positiveId(runId),
    stagingAttempt: positiveId(attempt),
    builds,
    signing: Object.fromEntries(ARCHIVES.map((name) => [name, SIGNING[name]])),
    notes: [
      "Unsigned CI artifacts built from the tagged commit; not a production release.",
      "macOS app bundle is ad-hoc signed and not notarized.",
      "Production Mac releases use the canonical notarized tools/release/publish.sh flow.",
      "CI never uploads to the production CDN or modifies cdn/latest.json.",
    ],
    archives: Object.fromEntries(ARCHIVE_NAMES.map((name) => [name, identity(root, `${ARCHIVE_DIR}/${name}`)])),
  });
  inspectPayloads(root, manifest);
  return manifest;
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const opts = options(args);
  const root = process.cwd();
  if (command === "check-versions") {
    checkVersions(root, parseVersion(argument(opts, "--version")));
  } else if (command === "preflight") {
    await preflight(argument(opts, "--tag"), argument(opts, "--source"));
  } else if (command === "binary-version") {
    const version = parseVersion(argument(opts, "--version"));
    if (opts.has("--axo")) {
      const axo = run([argument(opts, "--axo"), "--version"]);
      requireThat(axo === `axo ${version}.0`, `compiled axo version differs: ${axo}`);
    }
    const axod = run([argument(opts, "--axod"), "--version"]);
    const axodBuild = positiveId(argument(opts, "--axod-build"));
    requireThat(axod === `axod ${version}.0 (build ${axodBuild})` || axod === `axod ${version}.0`,
      `compiled axod version differs: ${axod}`);
  } else if (command === "manifest") {
    const tag = argument(opts, "--tag");
    const source = argument(opts, "--source");
    await preflight(tag, source);
    const manifest = await createManifest(root, tag, source,
      process.env.GITHUB_RUN_ID ?? "", process.env.GITHUB_RUN_ATTEMPT ?? "");
    writeFileSync(argument(opts, "--out"), `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });
  } else if (command === "reconcile" || command === "apply") {
    const manifest = parseManifest(JSON.parse(readFileSync(argument(opts, "--manifest"), "utf8")));
    requirePublisher(manifest, process.env);
    await preflight(manifest.tag, manifest.source);
    verifyFiles(root, manifest);
    inspectPayloads(root, manifest);
    console.log(JSON.stringify(await reconcile(manifest, root), null, 2));
    if (command === "apply") {
      const channel = argument(opts, "--channel");
      requireThat(channel === "github", "unknown publication channel; expected github");
      await publishGithub(manifest, root);
    }
  } else {
    throw new Error("expected check-versions|preflight|binary-version|manifest|reconcile|apply");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(`release-ci: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
