import assert from "node:assert/strict";
import { test } from "node:test";
import type { CloudProvidersSnapshot, PiModel } from "@axo/protocol";
import { CloudProvidersClient, cloudDefault, cloudTarget, cloudProviderOrder, cloudProviderName, hasConnectedCloudModels, isAutoModel, orderedCloudModels, providerError } from "../src/chat/providers.ts";
import { parseSettingsRoute, settingsPath } from "../src/chat/route.ts";

const accountId = "00000010-0000-4000-8000-000000000010";
const secondAccountId = "00000020-0000-4000-8000-000000000020";
const snapshot: CloudProvidersSnapshot = {
  providers: cloudProviderOrder.map(id => ({
    id, label: id, connected: id !== "google", supportsApiKey: true,
    supportsDeviceLogin: id === "openai" || id === "xai", supportsOAuthCodeLogin: id === "anthropic",
    models: [{ id: "test-model", label: "Test model" }],
    accounts: [accountId, secondAccountId].map((accountId, index) => ({
      accountId, provider: id, label: index ? "Work" : "Personal", connected: id !== "google" && index === 0,
      authKind: "apiKey", defaultModel: null, modelPolicy: { allowed: [], forbidden: [] }, generation: 1, createdAt: 1, updatedAt: 1,
      models: [{ id: "test-model", label: "Test model" }],
    })),
  })), defaultModel: null, defaultSelection: null, fallbackPolicy: { enabled: false, primary: null, fallbacks: [] }, cooldowns: [],
};
const flowId = "00000001-0000-4000-8000-000000000001";

test("cloud provider settings are a sibling of Apps, including within a fixture base", () => {
  for (const base of ["/app", "/__tests__/chat"]) {
    const path = settingsPath(base, { kind: "providers" });
    assert.equal(path, `${base}/settings/providers`);
    assert.deepEqual(parseSettingsRoute(base, path + "/"), { kind: "providers" });
    assert.equal(parseSettingsRoute(base, path + "/openai"), null);
    assert.equal(parseSettingsRoute(base, path + "-other"), null);
  }
});

test("cloud defaults require a connected provider and accept catalog or custom IDs with explicit thinking", () => {
  assert.deepEqual(cloudDefault(snapshot, "anthropic", " test-model ", ""), { provider: "anthropic", model: "test-model" });
  assert.deepEqual(cloudDefault(snapshot, "openai", "org/custom-model:latest", "xhigh"), { provider: "openai", model: "org/custom-model:latest", thinking: "xhigh" });
  for (const [provider, model, thinking] of [
    ["google", "test-model", "off"], ["other", "test-model", ""], ["openai", " ", ""],
    ["openai", "bad model", ""], ["openai", "model", "invalid"], ["openai", "a".repeat(257), ""],
  ]) assert.equal(cloudDefault(snapshot, provider, model, thinking), null);
});

test("provider API sends credential operations only in uncached authenticated POST bodies", async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const client = new CloudProvidersClient("https://axo.example/api/v1/account/providers", async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return Response.json(snapshot);
  });
  assert.deepEqual(await client.get(), snapshot);
  await client.change({ op: "connectApiKey", provider: "google", apiKey: "fake-secret-key", label: "Work" });
  await client.change({ op: "completeLogin", provider: "anthropic", flowId, code: "fake-auth-code" });
  await client.change({ op: "setDefault", defaultModel: { provider: "openai", model: "custom", thinking: "off" } });
  await client.change({ op: "disconnect", provider: "google", accountId });
  await client.change({ op: "setDefault", defaultModel: null });
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[0].init.body, undefined);
  for (const { url, init } of calls) {
    assert.equal(url, client.url);
    assert.equal(init.credentials, "include");
    assert.equal(init.cache, "no-store");
    assert.equal(url.includes("fake-"), false);
  }
  for (const call of calls.slice(1)) assert.equal(call.init.method, "POST");
  assert.deepEqual(JSON.parse(String(calls[1].init.body)), { op: "connectApiKey", provider: "google", apiKey: "fake-secret-key", label: "Work" });
  assert.deepEqual(JSON.parse(String(calls[2].init.body)), { op: "completeLogin", provider: "anthropic", flowId, code: "fake-auth-code" });
});

test("provider API parses login and polling responses and refuses unsafe sign-in links", async () => {
  const device = { kind: "deviceCode", flowId, userCode: "ABCD-1234", verificationUrl: "https://provider.example/device", expiresAt: Date.now() + 60_000, intervalMs: 5000 };
  let payload: unknown = device;
  const client = new CloudProvidersClient("/api/v1/account/providers", async () => Response.json(payload));
  assert.deepEqual(await client.start("openai"), device);
  payload = { status: "pending", intervalMs: 7000 };
  assert.deepEqual(await client.poll("openai", flowId), payload);
  payload = { status: "connected" };
  assert.deepEqual(await client.poll("openai", flowId), payload);
  payload = { kind: "oauthCode", flowId, authorizeUrl: "https://provider.example/authorize", expiresAt: Date.now() + 60_000 };
  assert.deepEqual(await client.start("anthropic"), payload);
  for (const verificationUrl of ["javascript:alert(1)", "http://provider.example/device"]) {
    payload = { ...device, verificationUrl };
    await assert.rejects(client.start("openai"));
  }
  payload = { status: "pending", intervalMs: 0 };
  await assert.rejects(client.poll("openai", flowId));
  payload = { ok: true };
  await client.test("openai", accountId);
  payload = { ok: false };
  await assert.rejects(client.test("openai", accountId));
});

test("provider errors never reflect secret-bearing HTTP responses or parser details", async () => {
  const client = new CloudProvidersClient("/api/v1/account/providers", async () => Response.json({ error: "rejected fake-secret-key" }, { status: 400 }));
  await assert.rejects(client.change({ op: "connectApiKey", provider: "google", apiKey: "fake-secret-key" }), error => {
    assert.equal(providerError(error), "Could not update providers (400). Try again.");
    return true;
  });
  const malformed = new CloudProvidersClient("/api/v1/account/providers", async () => Response.json({ unexpected: "fake-secret-key" }));
  await assert.rejects(malformed.get(), error => {
    assert.equal(providerError(error).includes("fake-secret-key"), false);
    assert.match(providerError(error), /unexpected response/);
    return true;
  });
});

test("aborted provider responses cannot publish late snapshots", async () => {
  const controller = new AbortController();
  const client = new CloudProvidersClient("/api/v1/account/providers", async () => {
    controller.abort();
    return Response.json(snapshot);
  });
  await assert.rejects(client.get(controller.signal), { name: "AbortError" });
});

test("cloud targets require the exact connected account, not a provider-wide connected flag", () => {
  assert.deepEqual(cloudTarget(snapshot, "openai", accountId, " custom:model ", "high"), { provider: "openai", accountId, model: "custom:model", thinking: "high" });
  for (const [provider, account, model, thinking] of [
    ["openai", secondAccountId, "test-model", ""], ["google", accountId, "test-model", ""],
    ["openai", "not-an-account", "test-model", ""], ["xai", accountId, "bad model", ""],
    ["openai", accountId, "test-model", "max"],
  ]) assert.equal(cloudTarget(snapshot, provider, account, model, thinking), null);
});

test("account and routing operations keep account identity and explicit thinking in their POST bodies", async () => {
  const calls: unknown[] = [];
  const client = new CloudProvidersClient("/providers", async (_url, init) => {
    const body = JSON.parse(String(init?.body)); calls.push(body);
    return Response.json(body.op === "test" ? { ok: true } : snapshot);
  });
  const target = { provider: "openai" as const, accountId, model: "test-model", thinking: "off" as const };
  const changes = [
    { op: "rename" as const, provider: "openai" as const, accountId, label: "Work" },
    { op: "setModelPolicy" as const, provider: "openai" as const, accountId, allowed: ["gpt-5.*"], forbidden: ["gpt-5.4"] },
    { op: "setModelPolicy" as const, provider: "openai" as const, accountId, allowed: [], forbidden: [] },
    { op: "setAccountDefault" as const, ...target },
    { op: "setAccountDefault" as const, provider: "openai" as const, accountId, model: null },
    { op: "setDefaultSelection" as const, defaultSelection: { mode: "auto" as const } },
    { op: "setDefaultSelection" as const, defaultSelection: { mode: "pinned" as const, ...target } },
    { op: "setDefaultSelection" as const, defaultSelection: null },
    { op: "setFallbackPolicy" as const, fallbackPolicy: { enabled: true, thinking: "high" as const, primary: target, fallbacks: [{ ...target, accountId: secondAccountId }], cooldownMs: 30_000 } },
    { op: "clearCooldowns" as const, target }, { op: "clearCooldowns" as const },
    { op: "disconnect" as const, provider: "openai" as const, accountId: secondAccountId },
  ];
  for (const change of changes) await client.change(change);
  await client.test("openai", secondAccountId);
  assert.deepEqual(calls, [...changes, { op: "test", provider: "openai", accountId: secondAccountId }]);
});

test("login includes a trimmed optional account label, not a credential in the URL", async () => {
  let sent: unknown;
  const login = { kind: "oauthCode", flowId, authorizeUrl: "https://provider.example/authorize", expiresAt: Date.now() + 60_000 };
  const client = new CloudProvidersClient("/providers", async (_url, init) => { sent = JSON.parse(String(init?.body)); return Response.json(login); });
  await client.start("anthropic", undefined, " Work ");
  assert.deepEqual(sent, { op: "startLogin", provider: "anthropic", label: "Work" });
});

test("Auto leads cloud catalogs without making a disconnected account look connected", () => {
  const auto: PiModel = { provider: "axo-auto", id: "automodel", name: "Auto", thinkingLevels: ["off", "high"] };
  const personal: PiModel = { provider: `openai:${accountId}`, id: "gpt", name: "GPT · Personal", thinkingLevels: ["off"] };
  const work: PiModel = { ...personal, provider: `openai:${secondAccountId}`, name: "GPT · Work" };
  assert.deepEqual(orderedCloudModels([personal, work, auto]), [auto, personal, work]);
  assert.deepEqual(orderedCloudModels([personal, work]), [personal, work], "do not fabricate Auto for an old server");
  assert.equal(hasConnectedCloudModels([auto]), false);
  assert.equal(hasConnectedCloudModels([]), false);
  assert.equal(hasConnectedCloudModels([auto, work]), true);
  assert.equal(isAutoModel({ provider: "axo-auto", id: "other" }), false);
  assert.equal(cloudProviderName(work.provider), "OpenAI");
  assert.equal(cloudProviderName(auto.provider), "Auto");
});
