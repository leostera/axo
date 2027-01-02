import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  ARCHIVES, ARCHIVE_NAMES, ARCHIVE_DIR, SIGNING, checkVersions, latestDecision, parseLatestTag, parseManifest,
  parseSha, parseTag, parseVersion, reconcileBytes, releaseNotes,
} from "./model.mjs";
import { assertReleaseEnvironment, assertSourceCi } from "./environment.mjs";

test("release tags and versions are canonical MAJOR.MINOR", () => {
  for (const version of ["0.0", "0.133", "1.0", "21.92"]) {
    assert.equal(parseVersion(version), version);
    assert.deepEqual(parseTag(`v${version}`), { tag: `v${version}`, version });
  }
  for (const invalid of ["0.133.0", "0.133.1", "01.2", "1.02", "1.2.0-rc", "", "1.2\n", "v1.2"]) {
    assert.throws(() => parseVersion(invalid));
  }
  assert.throws(() => parseTag("0.133"));
});

test("source SHAs are full lowercase hashes", () => {
  const source = "a".repeat(40);
  assert.equal(parseSha(source), source);
  for (const invalid of ["abc", "A".repeat(40), "a".repeat(39), `${source}\n`]) {
    assert.throws(() => parseSha(invalid));
  }
});

test("release inventory matches the native target matrix", () => {
  assert.equal(ARCHIVES.length, 12);
  assert.deepEqual([...ARCHIVE_NAMES].sort(), [...ARCHIVES, "SHA256SUMS.txt"].sort());
  assert.equal(new Set(ARCHIVE_NAMES).size, ARCHIVE_NAMES.length);
});

test("manifest parser accepts the frozen archive inventory and rejects drift", () => {
  const source = "b".repeat(40);
  const archives = Object.fromEntries(ARCHIVE_NAMES.map((name) => [name, {
    path: `${ARCHIVE_DIR}/${name}`, size: 10, sha256: "c".repeat(64),
  }]));
  const base = {
    schema: 1, productionCdnUntouched: true, tag: "v0.133", version: "0.133", source,
    runId: "41", stagingAttempt: "1",
    builds: { mac: 402, phone: 110, axod: 145 },
    signing: Object.fromEntries(ARCHIVES.map((name) => [name, SIGNING[name]])),
    archives,
  };
  const manifest = parseManifest(base);
  assert.equal(manifest.source, source);
  assert.equal(manifest.builds.axod, 145);
  assert.equal(manifest.signing[ARCHIVES[0]], SIGNING[ARCHIVES[0]]);
  assert.throws(() => parseManifest({
    ...base, archives: Object.fromEntries(Object.entries(archives).slice(1)),
  }));
  assert.throws(() => parseManifest({ ...base, version: "0.134" }));
  assert.throws(() => parseManifest({ ...base, productionCdnUntouched: false }));
});

test("latest release never moves backwards", () => {
  assert.equal(latestDecision("0.134", undefined), "advance");
  assert.equal(latestDecision("0.134", "v0.133"), "advance");
  assert.equal(latestDecision("0.133", "v0.133"), "keep");
  assert.equal(latestDecision("0.135", "v0.134"), "advance");
  assert.equal(latestDecision("0.134", "v0.134"), "keep");
  assert.throws(() => latestDecision("0.132", "v0.133"));
  assert.throws(() => latestDecision("0.134", "v0.135"));
});

test("legacy mac-* latest tags parse to their MAJOR.MINOR version", () => {
  assert.deepEqual(parseLatestTag("mac-0.133-build402-20261231"), {
    tag: "mac-0.133-build402-20261231", version: "0.133",
  });
  assert.deepEqual(parseLatestTag("v0.134"), { tag: "v0.134", version: "0.134" });
  for (const invalid of [
    "mac-0.133-build402", "mac-0.133-20261231", "mac-0.133.0-build1-20261231",
    "mac-0.133-build0x1-20261231", "mac-0.133-build1-2026123", "v0.133.0", "0.133", "", null,
  ]) {
    assert.throws(() => parseLatestTag(invalid), `expected rejection: ${String(invalid)}`);
  }
});

test("legacy latest release tags decide like canonical tags", () => {
  // Live GitHub latest release is the legacy mac-0.133 build tag.
  assert.equal(latestDecision("0.134", "mac-0.133-build402-20261231"), "advance");
  assert.equal(latestDecision("0.134", "mac-0.134-build403-20261231"), "keep");
  assert.throws(() => latestDecision("0.134", "mac-0.135-build404-20261231"));
  assert.throws(() => latestDecision("0.134", "mac-0.135-build1-20260101"));
  assert.equal(latestDecision("0.135", "mac-0.134-build403-20261231"), "advance");
  assert.throws(() => latestDecision("0.134", "latest"), /invalid current latest release tag/);
});

test("published byte reconciliation fails closed on conflict", () => {
  const expected = { path: "x", size: 1, sha256: "d".repeat(64) };
  assert.equal(reconcileBytes(expected, { kind: "absent" }, () => ""), "publish");
  assert.throws(() => reconcileBytes(expected, { kind: "present", bytes: new Uint8Array([1, 2]) }, () => "d".repeat(64)));
});

test("repository versions agree with config.json", () => {
  const version = JSON.parse(readFileSync("config.json", "utf8")).version;
  const result = checkVersions(process.cwd(), version);
  assert.equal(result.version, version);
});

test("generated notes warn about unsigned CI artifacts", () => {
  const notes = releaseNotes({
    version: "0.133", source: "e".repeat(40), runId: "99",
  });
  assert.match(notes, /NOT notarized/);
  assert.match(notes, /cdn\/latest\.json/);
  assert.match(notes, /tools\/release\/publish\.sh/);
});

test("release environment must allow only tag policies v*", () => {
  const env = {
    name: "release",
    protection_rules: [{}],
    deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
  };
  const policies = { total_count: 1, branch_policies: [{ type: "tag", name: "v*" }] };
  assertReleaseEnvironment(env, policies);
  assert.throws(() => assertReleaseEnvironment(env, {
    total_count: 1, branch_policies: [{ type: "branch", name: "main" }],
  }));
  assert.throws(() => assertReleaseEnvironment({ ...env, deployment_branch_policy: null }, policies));
});

test("release requires successful main CI on the exact source", () => {
  const source = "f".repeat(40);
  const run = {
    head_sha: source, head_branch: "main", event: "push",
    path: ".github/workflows/ci.yml", status: "completed", conclusion: "success",
    repository: { full_name: "leostera/axo" }, head_repository: { full_name: "leostera/axo" },
  };
  assertSourceCi({ workflow_runs: [run] }, source);
  assert.throws(() => assertSourceCi({ workflow_runs: [{ ...run, conclusion: "failure" }] }, source));
  assert.throws(() => assertSourceCi({ workflow_runs: [{ ...run, head_sha: "a".repeat(40) }] }, source));
});
