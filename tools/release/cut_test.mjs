import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  applyEdits, approve, checkEnvironment, parseOptions, parseRuns, planVersionEdits, remoteTag, waitForCI,
} from "./cut.mjs";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "axo-release-cut-"));
  mkdirSync(join(root, "crates/axo-agent"), { recursive: true });
  mkdirSync(join(root, "crates/axod"), { recursive: true });
  writeFileSync(join(root, "config.json"), JSON.stringify({
    version: "0.133",
    builds: { mac: 402, phone: 110, axod: 145 },
    publish: { bucket: "axo-cdn", url: "https://axo.leostera.dev/cdn/latest.json" },
  }, null, 2) + "\n");
  writeFileSync(join(root, "Cargo.toml"), "[workspace.package]\nversion = \"0.133.0\"\nedition = \"2024\"\n");
  writeFileSync(join(root, "crates/axo-agent/Cargo.toml"), "[package]\nname = \"axo-agent\"\nversion.workspace = true\n");
  writeFileSync(join(root, "crates/axod/Cargo.toml"), "[package]\nname = \"axod\"\nversion.workspace = true\n");
  writeFileSync(join(root, "Cargo.lock"), [
    "version = 4",
    "",
    "[[package]]",
    "name = \"axo-agent\"",
    "version = \"0.133.0\"",
    "dependencies = [",
    " \"axo-protocol\",",
    "]",
    "",
    "[[package]]",
    "name = \"axod\"",
    "version = \"0.133.0\"",
    "",
    "[[package]]",
    "name = \"third-party\"",
    "version = \"0.1.0\"",
    "source = \"registry+https://github.com/rust-lang/crates.io-index\"",
    "",
  ].join("\n"));
  writeFileSync(join(root, "CHANGELOG.md"), [
    "# Changelog",
    "",
    "## 0.134 (Mac app build 403, axod 146)",
    "",
    "- Next release notes.",
    "",
    "## 0.133 (Mac app build 402, axod 145, phone build 110 unchanged)",
    "",
    "- Previous release notes.",
    "",
  ].join("\n"));
  return root;
}

test("options require canonical two-part versions and exact tag approval", () => {
  assert.deepEqual(parseOptions(["--version", "0.134", "--plan"]), {
    version: "0.134", mode: "plan", confirm: undefined, retryFailed: false,
  });
  assert.deepEqual(parseOptions(["--version", "0.134", "--resume", "--retry-failed", "--confirm", "v0.134"]), {
    version: "0.134", mode: "resume", confirm: "v0.134", retryFailed: true,
  });
  for (const args of [
    [], ["--version", "0.134.0"], ["--version", "v0.134"], ["--version", "0.134", "--plan", "--status"],
    ["--version", "0.134", "--confirm", "0.134"], ["--version", "0.134", "--plan", "--confirm", "v0.134"],
    ["--version", "0.134", "--retry-failed"], ["--version", "0.134", "--unknown", "x"],
  ]) assert.throws(() => parseOptions(args));
});

test("version planner edits config, Cargo workspace and lockfile only", () => {
  const root = fixture();
  try {
    const edits = planVersionEdits(root, "0.134");
    assert.deepEqual(edits.map((edit) => edit.path), ["config.json", "Cargo.toml", "Cargo.lock"]);
    assert.deepEqual(JSON.parse(edits[0].after), {
      version: "0.134",
      builds: { mac: 403, phone: 110, axod: 145 },
      publish: { bucket: "axo-cdn", url: "https://axo.leostera.dev/cdn/latest.json" },
    });
    assert.match(edits[1].after, /version = "0\.134\.0"/);
    assert.match(edits[2].after, /name = "axo-agent"\nversion = "0\.134\.0"/);
    assert.match(edits[2].after, /name = "third-party"\nversion = "0\.1\.0"/);
    assert.throws(() => planVersionEdits(root, "0.133"), /must advance/);
    assert.throws(() => planVersionEdits(root, "0.135"), /CHANGELOG/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("applyEdits is compare-and-swap and planned versions pass the shared guard", () => {
  const root = fixture();
  try {
    const edits = planVersionEdits(root, "0.134");
    writeFileSync(join(root, "Cargo.toml"), readFileSync(join(root, "Cargo.toml"), "utf8") + "\n# concurrent edit\n");
    assert.throws(() => applyEdits(root, edits), /source changed/);
    writeFileSync(join(root, "Cargo.toml"), edits[1].before);
    applyEdits(root, edits);
    assert.equal(JSON.parse(readFileSync(join(root, "config.json"), "utf8")).version, "0.134");
    assert.match(readFileSync(join(root, "Cargo.toml"), "utf8"), /version = "0\.134\.0"/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("release environment must allow only tag policy v*", () => {
  const env = {
    name: "release",
    protection_rules: [{}],
    deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
  };
  const policies = { total_count: 1, branch_policies: [{ type: "tag", name: "v*" }] };
  checkEnvironment(env, policies);
  assert.throws(() => checkEnvironment({ ...env, deployment_branch_policy: null }, policies));
  assert.throws(() => checkEnvironment(env, { total_count: 1, branch_policies: [{ type: "branch", name: "main" }] }));
  assert.throws(() => checkEnvironment({ ...env, name: "other" }, policies));
});

test("remoteTag accepts only annotated tags and waitForCI requires exact success", async () => {
  const source = "a".repeat(40);
  assert.equal(await remoteTag(async () => "", "v0.134"), undefined);
  assert.equal(await remoteTag(async () => [
    `${"b".repeat(40)}\trefs/tags/v0.134`,
    `${source}\trefs/tags/v0.134^{}`,
  ].join("\n"), "v0.134"), source);
  await assert.rejects(() => remoteTag(async () => `${source}\trefs/tags/v0.134`, "v0.134"), /annotated/);

  const runUrl = "https://github.com/leostera/axo/actions/runs/42";
  let calls = 0;
  const run = async () => {
    calls += 1;
    const row = { databaseId: 42, headSha: source, event: "push", status: calls === 1 ? "in_progress" : "completed", conclusion: calls === 1 ? null : "success", url: runUrl };
    return JSON.stringify([row]);
  };
  await waitForCI(run, source, async () => {}, 1000);
  assert.equal(calls, 2);
  await assert.rejects(() => waitForCI(async () => JSON.stringify([{
    databaseId: 42, headSha: source, event: "push", status: "completed", conclusion: "failure", url: runUrl,
  }]), source, async () => {}, 1000), /main CI did not pass/);
  assert.throws(() => parseRuns([{ databaseId: 42, headSha: "b".repeat(40), event: "push", status: "completed", conclusion: "success", url: runUrl }], source), /identity/);
});

test("noninteractive approval requires the exact tag", async () => {
  const options = { version: "0.134", confirm: "v0.134" };
  await approve(options, "publish", { stdin: { isTTY: false }, stdout: { isTTY: false } });
  await assert.rejects(() => approve({ version: "0.134" }, "publish", { stdin: { isTTY: false }, stdout: { isTTY: false } }), /interactive approval/);
});
