import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  readAuthJsonToken,
  redactToken,
  resolveBaseUrl,
  resolvePiAgentDir,
  resolveToken,
} from "../src/config.ts";
import { DEFAULT_AXO_CLOUD_BASE_URL } from "../src/constants.ts";
import { aggregateBaseUrlFromOrigin, parseAxoCloudBaseUrl } from "../src/url.ts";

test("validates and normalizes Axo Cloud gateway URLs", () => {
  assert.equal(
    parseAxoCloudBaseUrl("https://axo.leostera.dev/inference/v1/"),
    "https://axo.leostera.dev/inference/v1",
  );
  assert.equal(
    parseAxoCloudBaseUrl("http://127.0.0.1:8787/inference/v1/"),
    "http://127.0.0.1:8787/inference/v1",
  );
  assert.equal(
    parseAxoCloudBaseUrl("http://localhost:8787/inference/v1"),
    "http://localhost:8787/inference/v1",
  );
  assert.equal(
    parseAxoCloudBaseUrl("http://[::1]:8787/inference/v1"),
    "http://[::1]:8787/inference/v1",
  );
  for (const bad of [
    "",
    "not-a-url",
    "http://axo.leostera.dev/inference/v1",
    "http://10.0.0.1:8787/inference/v1",
    "https://user:pass@axo.leostera.dev/inference/v1",
    "https://axo.leostera.dev/inference/v1?foo=bar",
    "https://axo.leostera.dev/inference/v1#frag",
    "ftp://axo.leostera.dev/inference/v1",
  ]) {
    assert.throws(() => parseAxoCloudBaseUrl(bad), `expected rejection for ${bad}`);
  }
  assert.equal(aggregateBaseUrlFromOrigin("http://127.0.0.1:8787"), "http://127.0.0.1:8787/inference/v1");
  assert.throws(() => aggregateBaseUrlFromOrigin("https://axo.leostera.dev/extra"));
});

test("resolves base URL precedence: custom setting, env, relay, models.json, default", async t => {
  const dir = await mkdtemp(join(tmpdir(), "vscode-axo-config-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  assert.equal(resolveBaseUrl({ environment: {}, agentDir: dir }), DEFAULT_AXO_CLOUD_BASE_URL);
  assert.equal(
    resolveBaseUrl({ settingBaseUrl: "http://127.0.0.1:9999/custom/", environment: {}, agentDir: dir }),
    "http://127.0.0.1:9999/custom",
  );
  assert.equal(
    resolveBaseUrl({
      settingBaseUrl: DEFAULT_AXO_CLOUD_BASE_URL,
      environment: { AXO_CLOUD_BASE_URL: "https://gateway.example.com/inference/v1/" },
      agentDir: dir,
    }),
    "https://gateway.example.com/inference/v1",
  );
  assert.equal(
    resolveBaseUrl({
      settingBaseUrl: DEFAULT_AXO_CLOUD_BASE_URL,
      environment: { AXO_RELAY_URL: "http://127.0.0.1:8787" },
      agentDir: dir,
    }),
    "http://127.0.0.1:8787/inference/v1",
  );
  await writeFile(
    join(dir, "models.json"),
    JSON.stringify({ providers: { "axo-cloud": { baseUrl: "https://models.example.com/inference/v1/" } } }),
  );
  assert.equal(
    resolveBaseUrl({ settingBaseUrl: DEFAULT_AXO_CLOUD_BASE_URL, environment: {}, agentDir: dir }),
    "https://models.example.com/inference/v1",
  );
  assert.throws(() => resolveBaseUrl({ settingBaseUrl: "not a url", environment: {}, agentDir: dir }));
});

test("rejects an invalid custom base URL setting", () => {
  assert.throws(() => resolveBaseUrl({ settingBaseUrl: "http://remote.example.com/v1", environment: {}, agentDir: "/tmp/none" }));
});

test("resolves token precedence: SecretStorage, env, auth.json", async t => {
  const dir = await mkdtemp(join(tmpdir(), "vscode-axo-auth-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await writeFile(
    join(dir, "auth.json"),
    JSON.stringify({
      "axo-cloud": { type: "api_key", key: "axo_mp_from_auth_json" },
      "axo-cloud-anthropic": { type: "api_key", key: "axo_mp_pinned" },
    }),
    { mode: 0o600 },
  );

  assert.equal(readAuthJsonToken(dir), "axo_mp_from_auth_json");
  assert.equal(readAuthJsonToken(dir, "axo-cloud-anthropic"), "axo_mp_pinned");
  assert.equal(readAuthJsonToken(dir, "missing"), null);

  assert.deepEqual(
    resolveToken({
      secretToken: "axo_mp_secret",
      environment: { AXO_CLOUD_MODEL_TOKEN: "axo_mp_env" },
      agentDir: dir,
    }),
    { token: "axo_mp_secret", source: "secret" },
  );
  assert.deepEqual(
    resolveToken({ secretToken: "  ", environment: { AXO_CLOUD_MODEL_TOKEN: "axo_mp_env" }, agentDir: dir }),
    { token: "axo_mp_env", source: "env" },
  );
  assert.deepEqual(
    resolveToken({ environment: {}, agentDir: dir }),
    { token: "axo_mp_from_auth_json", source: "auth.json" },
  );
  assert.deepEqual(
    resolveToken({ environment: {}, agentDir: join(dir, "nope") }),
    { token: null, source: "none" },
  );
});

test("reads string auth.json entries and respects PI_CODING_AGENT_DIR", async t => {
  const dir = await mkdtemp(join(tmpdir(), "vscode-axo-agentdir-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "auth.json"), JSON.stringify({ "axo-cloud": "axo_mp_plain_string" }));
  assert.equal(readAuthJsonToken(dir), "axo_mp_plain_string");
  assert.equal(resolvePiAgentDir({ PI_CODING_AGENT_DIR: dir }), dir);
  assert.equal(
    resolvePiAgentDir({ HOME: "/home/tester" }),
    join("/home/tester", ".pi", "agent"),
  );
  assert.deepEqual(
    resolveToken({ environment: { PI_CODING_AGENT_DIR: dir } }),
    { token: "axo_mp_plain_string", source: "auth.json" },
  );
});

test("redacts tokens from log/error text", () => {
  const token = "axo_mp_super_secret_token";
  assert.equal(redactToken(`failed with ${token} oops`, token), "failed with [redacted] oops");
  assert.equal(redactToken("nothing", null), "nothing");
});
