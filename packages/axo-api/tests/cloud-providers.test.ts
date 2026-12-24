import assert from "node:assert/strict";
import { test } from "node:test";
import {
  cloudProviderRequestSchema, cloudProvidersSnapshotSchema, cloudProviderLoginSchema,
  cloudProviderAccountSchema, cloudFallbackPolicySchema, cloudProviderCooldownSchema,
  cloudDefaultSelectionSchema, cloudProviderTargetKey,
} from "../src/cloud-providers.ts";

test("cloud provider operations have explicit, bounded, strict inputs", () => {
  for (const input of [
    { op: "get" }, { op: "startLogin", provider: "xai" },
    { op: "connectApiKey", provider: "google", apiKey: "test-key" },
    { op: "setDefault", defaultModel: { provider: "anthropic", model: "custom/model-1", thinking: "high" } },
    { op: "setDefault", defaultModel: null },
  ]) assert.equal(cloudProviderRequestSchema.safeParse(input).success, true);
  for (const input of [
    { op: "resolveCloudProvider", provider: "openai" },
    { op: "startLogin", provider: "other" },
    { op: "connectApiKey", provider: "google", apiKey: "" },
    { op: "connectApiKey", provider: "google", apiKey: "a".repeat(8193) },
    { op: "connectApiKey", provider: "google", apiKey: "key with spaces" },
    { op: "setDefault", defaultModel: { provider: "xai", model: "../malformed model" } },
    { op: "setDefault", defaultModel: { provider: "xai", model: "grok-4", thinking: "unlimited" } },
    { op: "disconnect", provider: "openai", accessToken: "secret" },
    { op: "pollLogin", provider: "openai", flowId: "not-a-uuid" },
  ]) assert.equal(cloudProviderRequestSchema.safeParse(input).success, false);
});

test("public snapshot and login schemas reject credential-bearing values and unsafe browser links", () => {
  const provider = { id: "openai", label: "OpenAI", connected: true, authKind: "apiKey", keyHint: "••••1234", supportsDeviceLogin: true, supportsOAuthCodeLogin: false, supportsApiKey: true, models: [] };
  const snapshot = { providers: [provider], defaultModel: null };
  assert.ok(cloudProvidersSnapshotSchema.safeParse(snapshot).success);
  for (const field of ["apiKey", "accessToken", "refreshToken", "verifier", "sealed"]) {
    assert.equal(cloudProvidersSnapshotSchema.safeParse({ ...snapshot, providers: [{ ...provider, [field]: "secret" }] }).success, false);
  }
  assert.equal(cloudProviderLoginSchema.safeParse({ kind: "oauthCode", flowId: crypto.randomUUID(), authorizeUrl: "javascript:alert(1)", expiresAt: Date.now() }).success, false);
});

const personalId = "10000000-0000-4000-8000-000000000001";
const workId = "10000000-0000-4000-8000-000000000002";
const personal = { provider: "openai" as const, accountId: personalId, model: "gpt-test" };
const work = { provider: "openai" as const, accountId: workId, model: "gpt-test" };
function publicAccount(accountId = personalId) {
  return { accountId, provider: "openai", label: "Personal", connected: true, authKind: "apiKey",
    keyHint: "••••1234", baseUrl: "https://api.openai.com/v1", defaultModel: null,
    generation: 7, createdAt: 10, updatedAt: 20, models: [{ id: "gpt-test", label: "GPT Test" }] };
}

test("snapshots preserve multiple accounts of one provider and distinct per-account defaults", () => {
  const accounts = [publicAccount(), { ...publicAccount(workId), label: "Work", authKind: "deviceCode", defaultModel: { model: "gpt-test", thinking: "high" } }];
  const snapshot = cloudProvidersSnapshotSchema.parse({
    providers: [{ id: "openai", label: "OpenAI", connected: true, supportsDeviceLogin: true,
      supportsOAuthCodeLogin: false, supportsApiKey: true, models: [], accounts }], defaultModel: null,
    defaultSelection: { mode: "pinned", ...work, thinking: "high" },
    fallbackPolicy: { enabled: true, primary: personal, fallbacks: [work], thinking: "medium" },
    cooldowns: [{ targetKey: cloudProviderTargetKey(personal), reason: "provider HTTP 429", statusCode: 429, failedAt: 1000, expiresAt: 301000 }],
  });
  assert.deepEqual(snapshot.providers[0].accounts.map(a => a.accountId), [personalId, workId]);
  assert.equal(snapshot.providers[0].accounts[0].defaultModel, null);
  assert.deepEqual(snapshot.providers[0].accounts[1].defaultModel, { model: "gpt-test", thinking: "high" });
  assert.equal(snapshot.defaultSelection?.mode, "pinned");
  assert.equal(snapshot.cooldowns[0].statusCode, 429);
  assert.deepEqual(cloudDefaultSelectionSchema.parse({ mode: "auto" }), { mode: "auto" });
  assert.equal(cloudDefaultSelectionSchema.safeParse({ mode: "pinned", provider: "openai", model: "gpt-test" }).success, false);
  assert.equal(cloudDefaultSelectionSchema.safeParse({ mode: "auto", ...personal }).success, false);
});

test("every account mutation carries a stable account identity and rejects invalid labels/defaults", () => {
  for (const input of [
    { op: "startLogin", provider: "openai", label: "Work" },
    { op: "connectApiKey", provider: "openai", label: "Personal", apiKey: "private-key" },
    { op: "connectApiKey", provider: "cloudflare", label: "Work CF", apiKey: "cf-token", cloudflareAccountId: "0F436D2AABF1F872BE90B8DD9D5715E6", cloudflareGatewayId: "prod-gw" },
    { op: "connectApiKey", provider: "cloudflare", apiKey: "cf-token" },
    { op: "test", provider: "openai", accountId: personalId },
    { op: "disconnect", provider: "openai", accountId: workId },
    { op: "rename", provider: "openai", accountId: workId, label: "Office" },
    { op: "setAccountDefault", provider: "openai", accountId: workId, model: "gpt-test", thinking: "low" },
    { op: "setAccountDefault", provider: "openai", accountId: workId, model: null },
    { op: "setDefaultSelection", defaultSelection: { mode: "pinned", ...personal } },
    { op: "setDefaultSelection", defaultSelection: { mode: "auto" } },
    { op: "clearCooldowns", target: personal }, { op: "clearCooldowns" },
  ]) assert.ok(cloudProviderRequestSchema.safeParse(input).success, JSON.stringify(input));
  for (const input of [
    { op: "rename", provider: "openai", accountId: workId, label: " " },
    { op: "rename", provider: "openai", accountId: workId, label: "a".repeat(129) },
    { op: "rename", provider: "openai", accountId: workId, label: "Personal\u0000Work" },
    { op: "rename", provider: "openai", label: "Work" },
    { op: "setAccountDefault", provider: "openai", accountId: "not-an-account", model: "gpt-test" },
    { op: "setAccountDefault", provider: "openai", accountId: workId, model: "model with spaces" },
    { op: "setAccountDefault", provider: "openai", accountId: workId, model: "gpt-test", thinking: "unlimited" },
    { op: "clearCooldowns", target: { provider: "openai", model: "gpt-test" } },
    { op: "connectApiKey", provider: "cloudflare", apiKey: "cf-token", cloudflareAccountId: "not-a-hex-id" },
    { op: "connectApiKey", provider: "cloudflare", apiKey: "cf-token", cloudflareGatewayId: "../escape" },
    { op: "recordCloudProviderCooldown", target: personal, reason: "opaque" },
  ]) assert.equal(cloudProviderRequestSchema.safeParse(input).success, false, JSON.stringify(input));
});

test("fallback policies reject duplicate physical targets even if thinking differs, but isolate sibling accounts", () => {
  const policy = { enabled: true, primary: personal, fallbacks: [work], cooldownMs: 300000, thinking: "high" };
  assert.ok(cloudFallbackPolicySchema.safeParse(policy).success);
  assert.notEqual(cloudProviderTargetKey(personal), cloudProviderTargetKey(work));
  assert.equal(cloudProviderTargetKey(personal), cloudProviderTargetKey({ ...personal, thinking: "low" }));
  for (const input of [
    { ...policy, fallbacks: [{ ...personal, thinking: "low" }] },
    { ...policy, primary: null, fallbacks: [work, { ...work, thinking: "high" }] },
    { ...policy, fallbacks: Array.from({ length: 65 }, (_, i) => ({ ...work, model: `model-${i}` })) },
    { ...policy, cooldownMs: -1 }, { ...policy, cooldownMs: 0 }, { ...policy, cooldownMs: 1000.5 },
    { ...policy, cooldownMs: 86400001 }, { ...policy, fallbacks: [{ ...work, accountId: "bad" }] },
  ]) {
    assert.equal(cloudFallbackPolicySchema.safeParse(input).success, false);
    assert.equal(cloudProviderRequestSchema.safeParse({ op: "setFallbackPolicy", fallbackPolicy: input }).success, false);
  }
});

test("public account and cooldown metadata cannot contain credential material", () => {
  const account = publicAccount();
  const cooldown = { targetKey: cloudProviderTargetKey(personal), reason: "provider HTTP 401", statusCode: 401, failedAt: 100, expiresAt: 900100 };
  assert.ok(cloudProviderAccountSchema.safeParse(account).success);
  assert.ok(cloudProviderCooldownSchema.safeParse(cooldown).success);
  for (const field of ["apiKey", "accessToken", "refreshToken", "verifier", "sealed", "credential"]) {
    assert.equal(cloudProviderAccountSchema.safeParse({ ...account, [field]: "secret" }).success, false);
    assert.equal(cloudProviderCooldownSchema.safeParse({ ...cooldown, [field]: "secret" }).success, false);
  }
  for (const invalid of [{ ...cooldown, statusCode: 600 }, { ...cooldown, statusCode: 429.5 }, { ...cooldown, failedAt: -1 }, { ...cooldown, expiresAt: -1 }, { ...cooldown, reason: "" }]) {
    assert.equal(cloudProviderCooldownSchema.safeParse(invalid).success, false);
  }
  for (const authKind of ["apiKey", "deviceCode", "oauthCode", "appOAuth"]) {
    assert.ok(cloudProviderAccountSchema.safeParse({ ...account, authKind }).success);
  }
});
