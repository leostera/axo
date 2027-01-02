import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { basename } from "node:path";
import { ARCHIVE_NAMES, ARCHIVE_DIR } from "./model.mjs";
import { githubState, publishGithub } from "./publish.mjs";

const bytes = new Uint8Array([120]);
const sha256 = createHash("sha256").update(bytes).digest("hex");

function manifest() {
  return {
    schema: 1,
    tag: "v0.133",
    version: "0.133",
    source: "a".repeat(40),
    runId: "77",
    stagingAttempt: "1",
    archives: Object.fromEntries(ARCHIVE_NAMES.map((name) => [name, {
      path: `${ARCHIVE_DIR}/${name}`, size: bytes.length, sha256,
    }])),
  };
}

function fakeGithub() {
  let state = null;
  let prerelease = false;
  const calls = [];
  const asset = (name) => ({
    name,
    state: "uploaded",
    size: bytes.length,
    digest: `sha256:${sha256}`,
    browser_download_url: `https://github.com/leostera/axo/releases/download/v0.133/${name}`,
  });
  const io = {
    env: { GH_TOKEN: "fixture-only" },
    async read(url) {
      const encoded = (value) => new TextEncoder().encode(JSON.stringify(value));
      if (url.startsWith("https://api.github.com/repos/leostera/axo/releases?per_page=100&page=")) {
        return encoded(state === null ? [] : [{
          id: 123,
          tag_name: "v0.133",
          draft: state === "draft",
          prerelease,
          assets: state === "none" ? [] : ARCHIVE_NAMES.map(asset),
        }]);
      }
      if (url.startsWith("https://github.com/leostera/axo/releases/download/v0.133/")) return bytes;
      throw new Error(`unmocked URL: ${url}`);
    },
    run(args) {
      calls.push(args);
      if (args[0] === "gh" && args[1] === "release" && args[2] === "create") {
        state = "draft";
        prerelease = args.includes("--prerelease");
      }
      if (args[0] === "gh" && args[1] === "release" && args[2] === "edit") state = "published";
      return "";
    },
  };
  return { io, calls, setState: (value) => { state = value; } };
}

test("GitHub publication attaches every asset to a draft before publishing", async () => {
  const { io, calls } = fakeGithub();
  await publishGithub(manifest(), null, io);
  const create = calls.find((args) => args[1] === "release" && args[2] === "create");
  assert.ok(create);
  assert.ok(create.includes("--draft"));
  assert.ok(create.includes("--prerelease"));
  assert.ok(create.includes("--verify-tag"));
  assert.ok(create.includes("--notes"));
  assert.ok(!create.includes("--clobber"));
  const edit = calls.find((args) => args[1] === "release" && args[2] === "edit");
  assert.ok(edit.includes("--draft=false"));
});

test("a published release missing assets is never modified", async () => {
  const { io, setState } = fakeGithub();
  setState("none");
  await assert.rejects(() => publishGithub(manifest(), null, io),
    /published without all assets/);
});

test("existing draft assets are verified against the manifest", async () => {
  const { io, setState } = fakeGithub();
  setState("draft");
  const state = await githubState(manifest(), io);
  assert.equal(state.draft, true);
  assert.equal(state.assets.length, ARCHIVE_NAMES.length);
});
