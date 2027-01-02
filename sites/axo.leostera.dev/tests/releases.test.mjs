import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { parseRelease, macArtifact } from "../src/releases.ts";
import { latestReleaseResponse, releaseArtifactResponse, macAppManifestResponse, macAppResponse, installScript, linuxInstallScriptResponse, archiveCheckScript, MAC_APP_KEY, MAC_APP_MANIFEST_KEY } from "../src/install.ts";
import { checksumsResponse, classifyTarget, downloadsResponse, formatChecksums, hostDownloads } from "../src/downloads.ts";
import { LINUX_INSTALL_SCRIPT } from "../src/linux-install-script.ts";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

const commit = "0123456789abcdef0123456789abcdef01234567";
const arm = "axo-0.71-0123456789ab-aarch64-apple-darwin.zip";
const universal = "axo-0.71-0123456789ab-universal-apple-darwin.zip";
const digest = "a".repeat(64);
const release = { version: "0.71", build: 342, axodBuild: 94, commit, artifacts: { "aarch64-apple-darwin": arm }, integrity: { "aarch64-apple-darwin": { sha256: digest, size: 1024 } } };
function bucket(entries) {
  const reads = [];
  const objects = new Map(Object.entries(entries));
  const metadata = value => ({ size: new TextEncoder().encode(value).length, httpEtag: '"fixture"' });
  return { reads, objects,
    async get(key) { reads.push(key); const value = objects.get(key); return value === undefined ? null : { ...metadata(value), text: async () => value, body: new Blob([value]).stream() }; },
    async head(key) { reads.push(key); const value = objects.get(key); return value === undefined ? null : metadata(value); },
  };
}
const request = (path, method = "GET") => new Request("https://axo.test/cdn/" + path, { method });
test("release parsing binds every basename to version, full commit and target", () => {
  const parsed = parseRelease(release);
  assert.equal(macArtifact(parsed), arm);
  assert.equal(macArtifact(parsed, "x86_64-apple-darwin"), undefined);
  const intel = arm.replace("aarch64", "x86_64");
  const intelIntegrity = { "x86_64-apple-darwin": { sha256: digest, size: 1024 } };
  const universalIntegrity = { "universal-apple-darwin": { sha256: digest, size: 1024 } };
  assert.equal(macArtifact(parseRelease({ ...release, artifacts: { "x86_64-apple-darwin": intel }, integrity: intelIntegrity }), "x86_64-apple-darwin"), intel);
  assert.equal(macArtifact(parseRelease({ ...release, artifacts: { "universal-apple-darwin": universal }, integrity: universalIntegrity }), "x86_64-apple-darwin"), universal);
  for (const change of [{ build: 0 }, { commit: "short" }, { artifacts: {} }, { version: "0.72" },
    { artifacts: { "aarch64-apple-darwin": "../bad.zip" } },
    { artifacts: { "aarch64-apple-darwin": "https://evil.test/app.zip" } },
    { artifacts: { "x86_64-apple-darwin": arm } }, { ignored: true }])
    assert.throws(() => parseRelease({ ...release, ...change }));
});
test("integrity names every artifact's exact bytes, and only pointers from before it may lack it", () => {
  assert.deepEqual(JSON.parse(JSON.stringify(parseRelease(release).integrity)), release.integrity);
  const { integrity: _, ...older } = release;
  assert.equal(parseRelease(older).integrity, undefined);
  const entry = release.integrity["aarch64-apple-darwin"];
  for (const integrity of [{}, [], { "x86_64-apple-darwin": entry },
    { ...release.integrity, "x86_64-apple-darwin": entry },
    { "aarch64-apple-darwin": { ...entry, sha256: "A".repeat(64) } },
    { "aarch64-apple-darwin": { ...entry, sha256: "short" } },
    { "aarch64-apple-darwin": { ...entry, size: 0 } },
    { "aarch64-apple-darwin": { ...entry, size: "1024" } },
    { "aarch64-apple-darwin": { ...entry, extra: true } }])
    assert.throws(() => parseRelease({ ...release, integrity }), JSON.stringify(integrity));
});
// The check runs macOS's stat and shasum, as the installer does on the Mac it installs on.
test("the installer reads nothing it downloaded until its size and SHA-256 match", { skip: process.platform !== "darwin" && "the installer's archive check runs on macOS" }, () => {
  const root = mkdtempSync(join(tmpdir(), "axo-archive-check-"));
  try {
    const file = join(root, "Axo.app.zip");
    writeFileSync(file, "archive bytes");
    const sha = createHash("sha256").update("archive bytes").digest("hex");
    const check = (size, sha256) => spawnSync("sh", ["-c",
      `set -eu\nfail() { printf '%s\\n' "$*" >&2; exit 1; }\n${archiveCheckScript()}\nverify_archive "$1" "$2" "$3"\nprintf ok`,
      "sh", file, String(size), sha256], { encoding: "utf8" });
    assert.equal(check(13, sha).stdout, "ok");
    assert.match(check(14, sha).stderr, /size/);
    assert.match(check(13, "b".repeat(64)).stderr, /SHA-256/);
  } finally { rmSync(root, { recursive: true, force: true }); }
  const script = installScript("https://axo.test", null);
  assert.ok(script.indexOf('verify_archive "$stage/Axo.app.zip"') < script.indexOf('ditto -x -k "$stage/Axo.app.zip"'));
  assert.ok(script.includes('--max-filesize "$expected_size"'));
  assert.ok(script.includes('fail "This release has no integrity for $selected"'));
});
test("latest pointer is uncached and old manifest/archive views derive from it", async () => {
  const store = bucket({ "latest.json": JSON.stringify(release), ["releases/" + arm]: "archive", [MAC_APP_KEY]: "stale" });
  const latest = await latestReleaseResponse(request("latest.json"), store);
  assert.equal(latest.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await latest.json(), release);
  assert.deepEqual(await (await macAppManifestResponse(request("Axo.app.json"), store)).json(), { version: "0.71", build: 342, axodBuild: 94, commit });
  assert.equal(await (await macAppResponse(request("Axo.app.zip"), store)).text(), "archive");
  assert.ok(!store.reads.includes(MAC_APP_KEY));
  assert.equal((await latestReleaseResponse(request("latest.json", "POST"), store)).status, 405);
  assert.equal(await (await latestReleaseResponse(request("latest.json", "HEAD"), store)).text(), "");
});
test("immutable downloads do not reread latest, support HEAD and never accept paths", async () => {
  const store = bucket({ ["releases/" + arm]: "old pinned archive", "latest.json": JSON.stringify({ ...release, version: "0.72" }) });
  const response = await releaseArtifactResponse(request(arm), store, arm);
  assert.equal(await response.text(), "old pinned archive");
  assert.match(response.headers.get("Cache-Control"), /immutable/);
  assert.deepEqual(store.reads, ["releases/" + arm]);
  const head = await releaseArtifactResponse(request(arm, "HEAD"), store, arm);
  assert.equal(head.headers.get("Content-Length"), "18");
  assert.equal(await head.text(), "");
  assert.equal((await releaseArtifactResponse(request("bad"), store, "../" + arm)).status, 404);
  assert.equal((await releaseArtifactResponse(request(arm, "POST"), store, arm)).status, 405);
});
test("legacy bootstrap only applies to missing pointers, never malformed new releases", async () => {
  const store = bucket({ [MAC_APP_KEY]: "bootstrap", [MAC_APP_MANIFEST_KEY]: '{"build":328}' });
  assert.equal((await latestReleaseResponse(request("latest.json"), store)).status, 404);
  assert.equal(await (await macAppResponse(request("Axo.app.zip"), store)).text(), "bootstrap");
  assert.deepEqual(await (await macAppManifestResponse(request("Axo.app.json"), store)).json(), { build: 328 });
  store.objects.set("latest.json", '{"artifacts":{}}');
  assert.equal((await macAppResponse(request("Axo.app.zip"), store)).status, 503);
  assert.equal((await macAppManifestResponse(request("Axo.app.json"), store)).status, 503);
});
test("installer parses and selects an immutable target without executing installation", () => {
  const script = installScript("https://axo.test", null);
  assert.equal(spawnSync("sh", ["-n"], { input: script }).status, 0);
  assert.ok(script.includes("/cdn/latest.json"));
  assert.ok(script.includes('"$AXO_ORIGIN/cdn/$artifact"'));
  assert.ok(script.includes('"$build" = "$expected_build"'));
});

test("release parsing accepts Linux tarballs and Windows zips alongside Mac archives", () => {
  const linux = "axo-0.71-0123456789ab-x86_64-unknown-linux-gnu.tar.gz";
  const windows = "axo-0.71-0123456789ab-x86_64-pc-windows-gnu.zip";
  const multi = {
    ...release,
    artifacts: { ...release.artifacts, "x86_64-unknown-linux-gnu": linux, "x86_64-pc-windows-gnu": windows },
    integrity: {
      ...release.integrity,
      "x86_64-unknown-linux-gnu": { sha256: digest, size: 2048 },
      "x86_64-pc-windows-gnu": { sha256: digest, size: 4096 },
    },
  };
  const parsed = parseRelease(multi);
  assert.equal(parsed.artifacts["x86_64-unknown-linux-gnu"], linux);
  assert.equal(parsed.artifacts["x86_64-pc-windows-gnu"], windows);
  assert.throws(() => parseRelease({ ...release, artifacts: { "aarch64-apple-darwin": "axo-0.71-0123456789ab-aarch64-apple-darwin.tar.gz" }, integrity: { "aarch64-apple-darwin": { sha256: digest, size: 1 } } }));
});

test("downloads API exposes Mac, Linux and Windows in stable order with integrity", async () => {
  const linux = "axo-0.71-0123456789ab-x86_64-unknown-linux-gnu.tar.gz";
  const windows = "axo-0.71-0123456789ab-x86_64-pc-windows-gnu.zip";
  const multi = {
    ...release,
    artifacts: { ...release.artifacts, "x86_64-unknown-linux-gnu": linux, "x86_64-pc-windows-gnu": windows },
    integrity: {
      ...release.integrity,
      "x86_64-unknown-linux-gnu": { sha256: digest, size: 2048 },
      "x86_64-pc-windows-gnu": { sha256: digest, size: 4096 },
    },
  };
  const store = bucket({ "latest.json": JSON.stringify(multi), ["releases/" + arm]: "archive" });
  const response = await downloadsResponse(request("latest.json"), store);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  const payload = await response.json();
  assert.deepEqual(payload.downloads.map((entry) => entry.target), ["aarch64-apple-darwin", "x86_64-unknown-linux-gnu", "x86_64-pc-windows-gnu"]);
  assert.deepEqual(payload.downloads.map((entry) => entry.url), ["/cdn/" + arm, "/cdn/" + linux, "/cdn/" + windows]);
  assert.deepEqual(payload.downloads.map((entry) => entry.format), ["zip", "tar.gz", "zip"]);
  assert.deepEqual(payload.downloads.map((entry) => entry.size), [1024, 2048, 4096]);
  assert.equal(payload.downloads[0].sha256, digest);
  const head = await downloadsResponse(request("latest.json", "HEAD"), store);
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
  assert.equal((await downloadsResponse(request("latest.json", "POST"), store)).status, 405);
});

test("downloads API reports missing/malformed pointers and unknown targets cleanly", async () => {
  const missing = await downloadsResponse(request("latest.json"), bucket({}));
  assert.equal(missing.status, 404);
  const missingHead = await downloadsResponse(request("latest.json", "HEAD"), bucket({}));
  assert.equal(missingHead.status, 404);
  assert.equal(await missingHead.text(), "");
  const malformed = await downloadsResponse(request("latest.json"), bucket({ "latest.json": '{"artifacts":{}}' }));
  assert.equal(malformed.status, 503);
  assert.deepEqual(await malformed.json(), { error: "Invalid release manifest" });
  const malformedHead = await downloadsResponse(request("latest.json", "HEAD"), bucket({ "latest.json": '{"artifacts":{}}' }));
  assert.equal(malformedHead.status, 503);
  assert.equal(await malformedHead.text(), "");
  assert.deepEqual(classifyTarget("x86_64-unknown-linux-gnu"), { platform: "linux", arch: "x86_64" });
  assert.deepEqual(classifyTarget("aarch64-apple-darwin"), { platform: "macos", arch: "arm64" });
  assert.deepEqual(classifyTarget("x86_64-pc-windows-gnu"), { platform: "windows", arch: "x86_64" });
  assert.equal(classifyTarget("weird"), null);
  const legacy = parseRelease({ ...release, integrity: undefined });
  assert.equal(hostDownloads(legacy)[0].sha256, null);
  assert.equal(hostDownloads(legacy)[0].size, null);
});

test("canonical SHA256SUMS.txt is derived from latest.json with spock's checksum layout", async () => {
  const linux = "axo-0.71-0123456789ab-x86_64-unknown-linux-gnu.tar.gz";
  const windows = "axo-0.71-0123456789ab-x86_64-pc-windows-gnu.zip";
  const multi = {
    ...release,
    artifacts: { ...release.artifacts, "x86_64-unknown-linux-gnu": linux, "x86_64-pc-windows-gnu": windows },
    integrity: {
      ...release.integrity,
      "x86_64-unknown-linux-gnu": { sha256: "b".repeat(64), size: 2048 },
      "x86_64-pc-windows-gnu": { sha256: "c".repeat(64), size: 4096 },
    },
  };
  const expected = `${digest}  ${arm}\n${"c".repeat(64)}  ${windows}\n${"b".repeat(64)}  ${linux}\n`;
  assert.equal(formatChecksums(parseRelease(multi)), expected);
  const store = bucket({ "latest.json": JSON.stringify(multi) });
  const response = await checksumsResponse(request("latest.json"), store);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("Content-Type"), /^text\/plain/);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.equal(await response.text(), expected);
  const head = await checksumsResponse(request("latest.json", "HEAD"), store);
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("Content-Length"), String(Buffer.byteLength(expected)));
  assert.equal(await head.text(), "");
  assert.equal((await checksumsResponse(request("latest.json", "POST"), store)).status, 405);
  assert.equal((await checksumsResponse(request("latest.json"), bucket({}))).status, 404);
  const legacy = parseRelease({ ...release, integrity: undefined });
  assert.equal((await checksumsResponse(request("latest.json"), bucket({ "latest.json": JSON.stringify(legacy) }))).status, 404);
  assert.equal((await checksumsResponse(request("latest.json"), bucket({ "latest.json": '{"artifacts":{}}' }))).status, 503);
});

test("optional signed installer packages extend latest.json, downloads and checksums without changing ZIP selection", async () => {
  const pkg = "axo-0.71-0123456789ab-aarch64-apple-darwin.pkg";
  const dmg = "axo-0.71-0123456789ab-aarch64-apple-darwin.dmg";
  const withInstallers = {
    ...release,
    installers: {
      "aarch64-apple-darwin": {
        pkg: { filename: pkg, sha256: "b".repeat(64), size: 2048 },
        dmg: { filename: dmg, sha256: "c".repeat(64), size: 4096 },
      },
    },
  };
  const parsed = parseRelease(withInstallers);
  assert.equal(parsed.artifacts["aarch64-apple-darwin"], arm);
  assert.equal(macArtifact(parsed), arm);
  assert.deepEqual(JSON.parse(JSON.stringify(parsed.installers)), withInstallers.installers);
  assert.throws(() => parseRelease({ ...withInstallers, integrity: undefined }), /integrity/);
  for (const change of [
    { installers: [] },
    { installers: { "aarch64-apple-darwin": {} } },
    { installers: { "x86_64-unknown-linux-gnu": { pkg: { filename: pkg, sha256: "b".repeat(64), size: 1 } } } },
    { installers: { "aarch64-apple-darwin": { exe: { filename: pkg, sha256: "b".repeat(64), size: 1 } } } },
    { installers: { "aarch64-apple-darwin": { pkg: { filename: dmg, sha256: "b".repeat(64), size: 1 } } } },
    { installers: { "aarch64-apple-darwin": { pkg: { filename: pkg, sha256: "B".repeat(64), size: 1 } } } },
    { installers: { "aarch64-apple-darwin": { pkg: { filename: pkg, sha256: "b".repeat(64), size: 0 } } } },
  ]) assert.throws(() => parseRelease({ ...release, ...change }));

  const store = bucket({ "latest.json": JSON.stringify(withInstallers), ["releases/" + pkg]: "pkg bytes", ["releases/" + dmg]: "dmg bytes" });
  const downloads = await (await downloadsResponse(request("latest.json"), store)).json();
  assert.deepEqual(downloads.downloads.map((entry) => [entry.format, entry.filename]), [
    ["zip", arm], ["pkg", pkg], ["dmg", dmg],
  ]);
  assert.deepEqual(downloads.downloads.slice(1).map((entry) => [entry.sha256, entry.size]), [["b".repeat(64), 2048], ["c".repeat(64), 4096]]);
  assert.equal(await (await checksumsResponse(request("latest.json"), store)).text(),
    `${"c".repeat(64)}  ${dmg}\n${"b".repeat(64)}  ${pkg}\n${digest}  ${arm}\n`);
  const pkgResponse = await releaseArtifactResponse(request(pkg), store, pkg);
  assert.equal(pkgResponse.status, 200);
  assert.equal(pkgResponse.headers.get("Content-Type"), "application/octet-stream");
  assert.match(pkgResponse.headers.get("Cache-Control"), /immutable/);
  const dmgResponse = await releaseArtifactResponse(request(dmg), store, dmg);
  assert.equal(dmgResponse.status, 200);
  assert.equal(dmgResponse.headers.get("Content-Type"), "application/x-apple-diskimage");
});

test("optional Authenticode-signed Windows installer extends latest.json, downloads and checksums", async () => {
  const exe = "axo-setup-0.71-0123456789ab-x86_64-pc-windows-gnu.exe";
  const withExe = {
    ...release,
    installers: {
      "x86_64-pc-windows-gnu": {
        exe: { filename: exe, sha256: "d".repeat(64), size: 5120 },
      },
    },
  };
  const parsed = parseRelease(withExe);
  assert.equal(parsed.installers["x86_64-pc-windows-gnu"].exe.filename, exe);
  for (const change of [
    { installers: { "x86_64-pc-windows-gnu": { pkg: { filename: exe, sha256: "d".repeat(64), size: 1 } } } },
    { installers: { "aarch64-apple-darwin": { exe: { filename: exe, sha256: "d".repeat(64), size: 1 } } } },
    { installers: { "x86_64-pc-windows-gnu": { exe: { filename: exe.replace("axo-setup-", "axo-"), sha256: "d".repeat(64), size: 1 } } } },
    { installers: { "x86_64-pc-windows-gnu": { exe: { filename: exe, sha256: "D".repeat(64), size: 1 } } } },
  ]) assert.throws(() => parseRelease({ ...release, ...change }));
  const store = bucket({ "latest.json": JSON.stringify(withExe), ["releases/" + exe]: "MZ-exe" });
  const downloads = await (await downloadsResponse(request("latest.json"), store)).json();
  assert.deepEqual(downloads.downloads.map((entry) => [entry.platform, entry.format]), [["macos", "zip"], ["windows", "exe"]]);
  assert.equal(await (await checksumsResponse(request("latest.json"), store)).text(),
    `${digest}  ${arm}\n${"d".repeat(64)}  ${exe}\n`);
  const response = await releaseArtifactResponse(request(exe), store, exe);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Content-Type"), "application/vnd.microsoft.portable-executable");
  assert.match(response.headers.get("Cache-Control"), /immutable/);
});

test("optional unsigned Linux deb/rpm packages extend latest.json, downloads and checksums", async () => {
  const deb = "axo_0.71.0-94_amd64.deb";
  const rpm = "axo-0.71.0-94.x86_64.rpm";
  const withLinux = {
    ...release,
    installers: {
      "x86_64-unknown-linux-gnu": {
        deb: { filename: deb, sha256: "e".repeat(64), size: 6144 },
        rpm: { filename: rpm, sha256: "f".repeat(64), size: 7168 },
      },
    },
  };
  const parsed = parseRelease(withLinux);
  assert.equal(parsed.installers["x86_64-unknown-linux-gnu"].deb.filename, deb);
  for (const change of [
    { installers: { "x86_64-unknown-linux-gnu": { pkg: { filename: deb, sha256: "e".repeat(64), size: 1 } } } },
    { installers: { "aarch64-apple-darwin": { deb: { filename: deb, sha256: "e".repeat(64), size: 1 } } } },
    { installers: { "x86_64-unknown-linux-gnu": { deb: { filename: deb.replace("94", "95"), sha256: "e".repeat(64), size: 1 } } } },
    { installers: { "x86_64-unknown-linux-gnu": { rpm: { filename: rpm.replace("0.71.0", "0.72.0"), sha256: "f".repeat(64), size: 1 } } } },
  ]) assert.throws(() => parseRelease({ ...release, ...change }));
  const store = bucket({ "latest.json": JSON.stringify(withLinux), ["releases/" + deb]: "deb", ["releases/" + rpm]: "rpm" });
  const downloads = await (await downloadsResponse(request("latest.json"), store)).json();
  assert.deepEqual(downloads.downloads.map((entry) => [entry.platform, entry.format]), [["macos", "zip"], ["linux", "deb"], ["linux", "rpm"]]);
  assert.equal(await (await checksumsResponse(request("latest.json"), store)).text(),
    `${"e".repeat(64)}  ${deb}\n${digest}  ${arm}\n${"f".repeat(64)}  ${rpm}\n`);
  const debResponse = await releaseArtifactResponse(request(deb), store, deb);
  assert.equal(debResponse.status, 200);
  assert.equal(debResponse.headers.get("Content-Type"), "application/vnd.debian.binary-package");
  const rpmResponse = await releaseArtifactResponse(request(rpm), store, rpm);
  assert.equal(rpmResponse.status, 200);
  assert.equal(rpmResponse.headers.get("Content-Type"), "application/x-rpm");
});

test("Linux installer route serves the synced script with origin and optional pairing code", () => {
  assert.equal(LINUX_INSTALL_SCRIPT, readFileSync(new URL("../../../linux/packaging/install.sh", import.meta.url), "utf8"));
  const plain = linuxInstallScriptResponse(new Request("https://axo.test/install/linux"));
  assert.equal(plain.status, 200);
  assert.equal(plain.headers.get("Content-Type"), "text/x-shellscript; charset=utf-8");
  assert.equal(plain.headers.get("Cache-Control"), "no-store");
  assert.equal(plain.headers.get("X-Content-Type-Options"), "nosniff");
  const body = plain.text();
  return body.then(async (script) => {
    assert.ok(script.startsWith("#!/bin/sh\nAXO_ORIGIN='https://axo.test'\n"));
    assert.ok(script.includes("AXO_PAIRING_CODE"));
    const spawn = await import("node:child_process");
    assert.equal(spawn.spawnSync("sh", ["-n"], { input: script }).status, 0);
    const paired = linuxInstallScriptResponse(new Request("https://axo.test/install/linux?code=abcd-efgh"));
    assert.equal(paired.status, 200);
    assert.match(await paired.text(), /^#!\/bin\/sh\nAXO_ORIGIN='https:\/\/axo\.test'\nAXO_PAIRING_CODE='ABCD-EFGH'\n/);
    const invalid = linuxInstallScriptResponse(new Request("https://axo.test/install/linux?code=bad"));
    assert.equal(invalid.status, 400);
    assert.match(await invalid.text(), /pairing code/);
    const head = linuxInstallScriptResponse(new Request("https://axo.test/install/linux", { method: "HEAD" }));
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
    assert.equal(linuxInstallScriptResponse(new Request("https://axo.test/install/linux", { method: "POST" })).status, 405);
  });
});
