#!/usr/bin/env node
// CI-only helper for push-to-main builds: freeze archives + checksums + manifest.
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ARCHIVES, ARCHIVE_DIR, ARCHIVE_NAMES, OUTPUT, REPO, SIGNING, parseSha, readConfig, requireThat, sameNames,
} from "./release/model.mjs";
import { identity, inspectPayloads } from "./release/io.mjs";

const root = process.cwd();
const commit = parseSha(process.env.GITHUB_SHA || "");
const { version, builds } = readConfig(root);
const archiveDir = join(root, ARCHIVE_DIR);
const present = readdirSync(archiveDir).filter((name) => name !== "SHA256SUMS.txt").sort();
requireThat(sameNames(present, ARCHIVES), `archive inventory differs: ${present.join(", ")}`);

const sums = ARCHIVES.map((name) => {
  const file = identity(root, `${ARCHIVE_DIR}/${name}`);
  return { name, file };
}).sort((a, b) => a.name.localeCompare(b.name))
  .map(({ name, file }) => `${file.sha256}  ${name}`).join("\n") + "\n";
writeFileSync(join(archiveDir, "SHA256SUMS.txt"), sums);

const archives = Object.fromEntries(ARCHIVE_NAMES.map((name) => [name, identity(root, `${ARCHIVE_DIR}/${name}`)]));
const manifest = {
  schema: 1,
  repository: REPO,
  channel: "ci-dev",
  releaseEligible: false,
  productionCdnUntouched: true,
  source: commit,
  commit,
  shortCommit: commit.slice(0, 12),
  ref: process.env.GITHUB_REF || "",
  version,
  builds,
  runId: process.env.GITHUB_RUN_ID || "",
  runUrl: process.env.GITHUB_SERVER_URL && process.env.GITHUB_RUN_ID
    ? `${process.env.GITHUB_SERVER_URL}/${REPO}/actions/runs/${process.env.GITHUB_RUN_ID}`
    : "",
  signing: Object.fromEntries(ARCHIVES.map((name) => [name, SIGNING[name]])),
  notes: [
    "Unsigned CI development artifacts built from a push to main; not a production release.",
    "The macOS app bundle is ad-hoc signed and not notarized.",
    "Production Mac releases use the canonical notarized tools/release/publish.sh flow.",
    "CI never uploads to the production CDN or modifies cdn/latest.json.",
  ],
  archives,
};
inspectPayloads(root, manifest);
writeFileSync(join(root, OUTPUT, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`[ci-manifest] ${ARCHIVES.length} archive(s) for ${version} @ ${commit.slice(0, 12)}`);
