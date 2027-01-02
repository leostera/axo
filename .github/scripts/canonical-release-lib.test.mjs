import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  parseCodesignDetails, requireAppleTeam, verifyCodesignIdentity,
} from "./canonical-release-lib.mjs";

// Real shape of `codesign -dv --verbose=4 Axo.app` output: codesign prints
// all of it to stderr on macOS, leaving stdout empty.
const CODESIGN_STDERR = `Executable=/tmp/Axo.app/Contents/MacOS/Axo
Identifier=dev.leostera.axo
Format=app bundle with Mach-O thin (arm64)
CodeDirectory v=20400 size=1234 flags=0x10000(runtime) hashes=1+7 location=embedded
Hash type=sha256 size=32
CandidateCDHash sha256=abc
Signature size=9012
Authority=Developer ID Application: Leostera LLC (TEAM123456)
Authority=Developer ID Certification Authority
Authority=Apple Root CA
Timestamp=Dec 31, 2026 at 12:00:00
Info.plist entries=32
TeamIdentifier=TEAM123456
Runtime Version=14.0
Sealed Resources version=2 rules=13 files=200
Internal requirements count=1 size=180
`;

test("codesign details parse from stderr output", () => {
  const details = parseCodesignDetails(CODESIGN_STDERR);
  assert.equal(details.team, "TEAM123456");
  assert.equal(details.developerIdApplication, true);
});

test("codesign details reject ad-hoc or teamless signatures", () => {
  const adHoc = parseCodesignDetails("Identifier=dev.leostera.axo\nSignature=adhoc\nTeamIdentifier=not set\n");
  assert.equal(adHoc.developerIdApplication, false);
  assert.equal(adHoc.team, undefined);
  const empty = parseCodesignDetails("");
  assert.equal(empty.team, undefined);
  assert.equal(empty.developerIdApplication, false);
  // `TeamIdentifier=not set` is codesign's ad-hoc placeholder, never a real team.
  assert.throws(() => verifyCodesignIdentity("/tmp/Axo.app", "not set",
    () => ({ status: 0, stdout: "", stderr: "TeamIdentifier=not set\nAuthority=Developer ID Application: X (not set)\n" })),
  /canonical app has no signing team/);
});

test("codesign identity reads stderr, not stdout, with one call", () => {
  const calls = [];
  const run = (...args) => {
    calls.push(args);
    return { status: 0, stdout: "", stderr: CODESIGN_STDERR };
  };
  const details = verifyCodesignIdentity("/tmp/Axo.app", "TEAM123456", run);
  assert.equal(details.team, "TEAM123456");
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0][1], ["-dv", "--verbose=4", "/tmp/Axo.app"]);
});

test("codesign identity fails closed on mismatched team, missing authority, or bad status", () => {
  const runWith = (result) => () => result;
  assert.throws(
    () => verifyCodesignIdentity("/tmp/Axo.app", "OTHERTEAM", runWith({ status: 0, stdout: "", stderr: CODESIGN_STDERR })),
    /canonical app team differs: TEAM123456/,
  );
  assert.throws(
    () => verifyCodesignIdentity("/tmp/Axo.app", "TEAM123456",
      runWith({ status: 0, stdout: "", stderr: "TeamIdentifier=TEAM123456\n" })),
    /lacks Developer ID Application signature/,
  );
  assert.throws(
    () => verifyCodesignIdentity("/tmp/Axo.app", "TEAM123456",
      runWith({ status: 1, stdout: "", stderr: "code object is not signed at all" })),
    /codesign details failed/,
  );
  assert.throws(
    () => verifyCodesignIdentity("/tmp/Axo.app", "TEAM123456",
      runWith({ status: 0, stdout: CODESIGN_STDERR, stderr: "" })),
    /no signing team/,
  );
});

test("missing config apple.team fails closed", () => {
  assert.throws(() => requireAppleTeam(undefined), /config\.json apple\.team is missing/);
  assert.throws(() => requireAppleTeam(""), /config\.json apple\.team is missing/);
  assert.throws(() => requireAppleTeam(null), /config\.json apple\.team is missing/);
  assert.equal(requireAppleTeam("TEAM123456"), "TEAM123456");
  // A config without apple.team must not reach verifyCodesignIdentity.
  assert.throws(() => verifyCodesignIdentity("/tmp/Axo.app", undefined, () => {
    throw new Error("must not shell out when team is missing");
  }), /config\.json apple\.team is missing/);
});

test("config.json carries a non-empty apple.team", () => {
  const config = JSON.parse(readFileSync("config.json", "utf8"));
  assert.equal(typeof config.apple?.team, "string");
  assert.ok(config.apple.team.length > 0);
});

test("publish-canonical-release passes the tag through env, not shell interpolation", () => {
  const workflow = readFileSync(".github/workflows/publish-canonical-release.yml", "utf8");
  assert.doesNotMatch(workflow, /--tag "\$\{\{\s*inputs\.tag\s*\}\}"/);
  assert.match(workflow, /RELEASE_TAG:\s*\$\{\{\s*inputs\.tag\s*\}\}/);
  assert.match(workflow, /--tag "\$RELEASE_TAG"/);
});
