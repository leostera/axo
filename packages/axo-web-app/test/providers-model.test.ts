import assert from "node:assert/strict";
import { test } from "node:test";
import type { CloudProvidersSnapshot } from "@axo/protocol";
import { CloudProvidersClient, cloudDefault, cloudProviderOrder, providerError } from "../src/chat/providers.ts";
import { parseSettingsRoute, settingsPath } from "../src/chat/route.ts";

const snapshot: CloudProvidersSnapshot = {
  providers: cloudProviderOrder.map(id => ({
    id, label: id, connected: id !== "google", supportsApiKey: true,
    supportsDeviceLogin: id === "openai" || id === "xai", supportsOAuthCodeLogin: id === "anthropic",
    models: [{ id: "test-model", label: "Test model" }],
  })), defaultModel: null,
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
  await client.change({ op: "connectApiKey", provider: "google", apiKey: "fake-secret-key" });
  await client.change({ op: "completeLogin", provider: "anthropic", flowId, code: "fake-auth-code" });
  await client.change({ op: "setDefault", defaultModel: { provider: "openai", model: "custom", thinking: "off" } });
  await client.change({ op: "disconnect", provider: "google" });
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
  assert.deepEqual(JSON.parse(String(calls[1].init.body)), { op: "connectApiKey", provider: "google", apiKey: "fake-secret-key" });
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
  await client.test("openai");
  payload = { ok: false };
  await assert.rejects(client.test("openai"));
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
