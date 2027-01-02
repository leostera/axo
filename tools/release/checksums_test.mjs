import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checksumEntries, formatChecksums, main, parseLatestRelease, verifyArtifacts } from "./checksums.mjs";

const commit = "0123456789abcdef0123456789abcdef01234567";
const mac = "axo-0.134-0123456789ab-aarch64-apple-darwin.zip";
const linux = "axo-0.134-0123456789ab-x86_64-unknown-linux-gnu.tar.gz";
const windows = "axo-0.134-0123456789ab-x86_64-pc-windows-gnu.zip";
const digest = "a".repeat(64);
const release = {
  version: "0.134",
  build: 403,
  axodBuild: 146,
  commit,
  artifacts: { "aarch64-apple-darwin": mac, "x86_64-unknown-linux-gnu": linux, "x86_64-pc-windows-gnu": windows },
  integrity: {
    "aarch64-apple-darwin": { sha256: digest, size: 1024 },
    "x86_64-unknown-linux-gnu": { sha256: "b".repeat(64), size: 2048 },
    "x86_64-pc-windows-gnu": { sha256: "c".repeat(64), size: 4096 },
  },
};

test("latest release parsing mirrors the Worker's strict contract", () => {
  const parsed = parseLatestRelease(release);
  assert.deepEqual({ ...parsed.artifacts }, release.artifacts);
  assert.equal(parsed.integrity["x86_64-pc-windows-gnu"].size, 4096);
  for (const bad of [
    { ...release, ignored: true },
    { ...release, build: 0 },
    { ...release, commit: "short" },
    { ...release, artifacts: {} },
    { ...release, artifacts: { ...release.artifacts, "x86_64-unknown-linux-gnu": "../bad.tar.gz" } },
    { ...release, artifacts: { "aarch64-apple-darwin": mac.replace("0.134", "0.135") } },
    { ...release, integrity: { ...release.integrity, "x86_64-unknown-linux-gnu": { sha256: "B".repeat(64), size: 1 } } },
    { ...release, integrity: { ...release.integrity, "aarch64-apple-darwin": { sha256: digest, size: 0 } } },
    { ...release, integrity: { "aarch64-apple-darwin": release.integrity["aarch64-apple-darwin"] } },
  ]) assert.throws(() => parseLatestRelease(bad));
});

test("checksums are sorted by filename in SHA256SUMS.txt format", () => {
  const parsed = parseLatestRelease(release);
  assert.deepEqual(checksumEntries(parsed).map((entry) => entry.filename), [mac, windows, linux]);
  assert.equal(formatChecksums(parsed),
    `${digest}  ${mac}\n${"c".repeat(64)}  ${windows}\n${"b".repeat(64)}  ${linux}\n`);
  const { integrity: _, ...legacy } = release;
  assert.throws(() => formatChecksums(parseLatestRelease(legacy)), /integrity/);
  const pkg = "axo-0.134-0123456789ab-aarch64-apple-darwin.pkg";
  const dmg = "axo-0.134-0123456789ab-aarch64-apple-darwin.dmg";
  const withInstallers = parseLatestRelease({
    ...release,
    installers: {
      "aarch64-apple-darwin": {
        pkg: { filename: pkg, sha256: "d".repeat(64), size: 100 },
        dmg: { filename: dmg, sha256: "e".repeat(64), size: 200 },
      },
    },
  });
  assert.equal(formatChecksums(withInstallers),
    `${"e".repeat(64)}  ${dmg}\n${"d".repeat(64)}  ${pkg}\n${digest}  ${mac}\n${"c".repeat(64)}  ${windows}\n${"b".repeat(64)}  ${linux}\n`);
  assert.throws(() => parseLatestRelease({ ...release, installers: { "x86_64-unknown-linux-gnu": { pkg: { filename: pkg, sha256: "d".repeat(64), size: 1 } } } }));
  assert.throws(() => parseLatestRelease({ ...legacy, installers: release.installers ?? { "aarch64-apple-darwin": { pkg: { filename: "axo-0.134-0123456789ab-aarch64-apple-darwin.pkg", sha256: "d".repeat(64), size: 100 } } } }));
  const exe = "axo-setup-0.134-0123456789ab-x86_64-pc-windows-gnu.exe";
  const withExe = parseLatestRelease({ ...release, installers: { "x86_64-pc-windows-gnu": { exe: { filename: exe, sha256: "f".repeat(64), size: 300 } } } });
  assert.ok(formatChecksums(withExe).includes(`${"f".repeat(64)}  ${exe}\n`));
  assert.throws(() => parseLatestRelease({ ...release, installers: { "aarch64-apple-darwin": { exe: { filename: exe, sha256: "f".repeat(64), size: 300 } } } }));
});

test("public verification checks exact CDN bytes and fails closed", async () => {
  const payload = Buffer.from("artifact bytes");
  const sha = createHash("sha256").update(payload).digest("hex");
  const single = parseLatestRelease({
    ...release,
    artifacts: { "aarch64-apple-darwin": mac },
    integrity: { "aarch64-apple-darwin": { sha256: sha, size: payload.length } },
  });
  const fetchGood = async (url) => {
    assert.equal(url, `https://cdn.test/cdn/${mac}`);
    return new Response(payload, { status: 200 });
  };
  const entries = await verifyArtifacts(single, { cdnBase: "https://cdn.test/cdn/", fetchImpl: fetchGood });
  assert.equal(entries.length, 1);
  await assert.rejects(() => verifyArtifacts(single, {
    cdnBase: "https://cdn.test/cdn/", fetchImpl: async () => new Response("wrong", { status: 200 }),
  }), /size mismatch/);
  await assert.rejects(() => verifyArtifacts(single, {
    cdnBase: "https://cdn.test/cdn/", fetchImpl: async () => new Response("x", { status: 503 }),
  }), /HTTP 503/);
  const wrongSha = parseLatestRelease({
    ...single,
    integrity: { "aarch64-apple-darwin": { sha256: "f".repeat(64), size: payload.length } },
  });
  await assert.rejects(() => verifyArtifacts(wrongSha, {
    cdnBase: "https://cdn.test/cdn/", fetchImpl: fetchGood,
  }), /SHA-256 mismatch/);
});

test("CLI writes checksums and can verify a local manifest against a CDN base", async () => {
  const root = mkdtempSync(join(tmpdir(), "axo-checksums-"));
  try {
    const latestPath = join(root, "latest.json");
    const outPath = join(root, "SHA256SUMS.txt");
    writeFileSync(latestPath, JSON.stringify(release));
    let printed = "";
    await main(["--latest", latestPath, "--out", outPath], { stdout: { write: (text) => { printed += text; } } });
    assert.equal(readFileSync(outPath, "utf8"), formatChecksums(parseLatestRelease(release)));
    assert.match(printed, /Wrote/);

    const payloads = new Map([[mac, Buffer.from("mac")], [linux, Buffer.from("linux")], [windows, Buffer.from("windows")]]);
    const verified = parseLatestRelease({
      ...release,
      integrity: Object.fromEntries(Object.entries(release.integrity).map(([target, entry]) => {
        const filename = release.artifacts[target];
        const bytes = payloads.get(filename);
        return [target, { sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length }];
      })),
    });
    writeFileSync(latestPath, JSON.stringify(verified));
    const fetchImpl = async (url) => new Response(payloads.get(new URL(url).pathname.split("/").pop()), { status: 200 });
    let verifiedOutput = "";
    await main(["--latest", latestPath, "--cdn-base", "https://cdn.test/cdn/", "--verify"], {
      fetchImpl, stdout: { write: (text) => { verifiedOutput += text; } },
    });
    assert.match(verifiedOutput, /Verified 3 CDN artifacts for Axo 0\.134/);
    assert.equal(verifiedOutput.endsWith(formatChecksums(verified)), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
