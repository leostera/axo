import assert from "node:assert/strict";
import { test } from "node:test";
import { cloudProviderRequestSchema, cloudProvidersSnapshotSchema, cloudProviderLoginSchema } from "../src/cloud-providers.ts";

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
