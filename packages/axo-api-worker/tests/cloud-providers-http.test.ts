import assert from "node:assert/strict";
import { test } from "node:test";
import { cloudProvidersSnapshotSchema } from "@axo/protocol";
import { harness, signIn, APP_ORIGIN } from "./harness";
import { connectClient } from "./account-support";
import { serveCloudProviders } from "../src/http/cloud-providers";
import { newSessionToken, formatSessionToken } from "../src/auth/session";
import { testSessionSecret } from "./harness";
import { FakeOpenAI } from "./fake-openai";

test("agents:own scoped credentials cannot read or change provider settings", async () => {
  const token = newSessionToken(crypto.randomUUID());
  const env = { OAUTH_CLIENT_ID: "test-client", SESSION_SECRET: testSessionSecret };
  const exports = { AxoAccountManager: { getByName: () => ({
    verifySession: async () => ({ profile: { email: "scoped@example.com", name: null }, expiresAt: Date.now() + 60_000, digest: "test-digest", scope: "agents:own" }),
  }) } } as unknown as Parameters<typeof serveCloudProviders>[2];
  for (const method of ["GET", "POST"]) {
    const request = new Request("https://axo.leostera.dev/api/v1/account/providers", {
      method, headers: { Authorization: `Bearer ${formatSessionToken(token)}` },
      ...(method === "POST" ? { body: JSON.stringify({ op: "get" }) } : {}),
    });
    const response = await serveCloudProviders(request, env, exports, {} as ExecutionContext);
    assert.equal(response.status, 403);
  }
});

test("OpenAI device login, polling, test, default and disconnect round-trip through the real account Durable Object", async () => {
  const openai = new FakeOpenAI();
  openai.modelCatalog = { models: [{ slug: "gpt-6.3-astra", display_name: "GPT 6.3 Astra" }] };
  const h = await harness({ outbound: request => openai.handle(request) });
  try {
    const account = await signIn(h);
    const url = new URL("api/v1/account/providers", h.url);
    const post = async (body: unknown) => {
      const response = await fetch(url, { method: "POST", headers: { ...account.headers, "Content-Type": "application/json" }, body: JSON.stringify(body) });
      assert.equal(response.status, 200);
      return response.json() as Promise<Record<string, unknown>>;
    };
    const flow = await post({ op: "startLogin", provider: "openai" });
    assert.equal(flow.kind, "deviceCode");
    openai.approve(flow.userCode as string, "cloud@example.com", "acct-cloud");
    assert.equal((await post({ op: "pollLogin", provider: "openai", flowId: flow.flowId })).status, "pending");
    await new Promise(resolve => setTimeout(resolve, Number(flow.intervalMs) + 50));
    assert.equal((await post({ op: "pollLogin", provider: "openai", flowId: flow.flowId })).status, "connected");
    assert.deepEqual(await post({ op: "test", provider: "openai" }), { ok: true });
    const saved = await post({ op: "setDefault", defaultModel: { provider: "openai", model: "gpt-5.4", thinking: "high" } });
    const catalog = cloudProvidersSnapshotSchema.parse(saved);
    assert.equal(catalog.defaultModel?.thinking, "high");
    assert.equal(catalog.defaultModel?.model, "gpt-5.4", "an explicit default is preserved, not silently substituted");
    assert.deepEqual(catalog.providers.find(p => p.id === "openai")?.models, [{ id: "gpt-6.3-astra", label: "GPT 6.3 Astra" }]);
    assert.equal(openai.modelRequests.length, 1);
    assert.equal(openai.leaks(JSON.stringify(saved)), false);
    const disconnected = cloudProvidersSnapshotSchema.parse(await post({ op: "disconnect", provider: "openai" }));
    assert.equal(disconnected.defaultModel, null);
    assert.equal(disconnected.providers.find(p => p.id === "openai")?.connected, false);
  } finally { await h.close(); }
});

test("provider HTTP settings are authenticated, origin checked, isolated by account, and resolver is never client-callable", async () => {
  const catalogRequests: Request[] = [];
  const h = await harness({ outbound: async request => {
    if (request.url === "https://api.anthropic.com/v1/models") {
      catalogRequests.push(request);
      return Response.json({ data: [{ id: "claude-account-live", display_name: "Account Claude" }] });
    }
    return undefined;
  } });
  try {
    const a = await signIn(h, "providers-a");
    const b = await signIn(h, "providers-b");
    const url = new URL("api/v1/account/providers", h.url);
    const post = (headers: Record<string, string>, body: unknown) => fetch(url, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    assert.equal((await fetch(url)).status, 401);
    assert.equal((await post({}, { op: "get" })).status, 401);
    assert.equal((await post({ Cookie: a.headers.Cookie! }, { op: "get" })).status, 403);
    assert.equal((await post({ ...a.headers, Origin: "https://evil.example" }, { op: "get" })).status, 403);
    assert.equal((await fetch(url, { method: "DELETE", headers: a.headers })).status, 405);
    assert.equal((await post(a.headers, { op: "resolveCloudProvider", provider: "openai" })).status, 400);
    assert.equal((await post(a.headers, { op: "connectApiKey", provider: "other", apiKey: "private" })).status, 400);
    const connected = await post(a.headers, { op: "connectApiKey", provider: "anthropic", apiKey: "private-anthropic-api-key-1234" });
    assert.equal(connected.status, 200);
    assert.match(connected.headers.get("cache-control")!, /no-store/);
    const snapshot = cloudProvidersSnapshotSchema.parse(await connected.json());
    assert.equal(snapshot.providers.find(p => p.id === "anthropic")?.authKind, "apiKey");
    assert.deepEqual(snapshot.providers.find(p => p.id === "anthropic")?.models, [{ id: "claude-account-live", label: "Account Claude" }]);
    assert.equal(catalogRequests[0]?.headers.get("x-api-key"), "private-anthropic-api-key-1234");
    assert.equal(JSON.stringify(snapshot).includes("private-anthropic-api-key"), false);
    const other = cloudProvidersSnapshotSchema.parse(await (await fetch(url, { headers: b.headers })).json());
    assert.ok(other.providers.every(p => !p.connected));
    const own = cloudProvidersSnapshotSchema.parse(await (await fetch(url, { headers: a.headers })).json());
    assert.equal(own.providers.find(p => p.id === "anthropic")?.connected, true);
    const flow = await (await post(a.headers, { op: "startLogin", provider: "anthropic" })).json() as { flowId: string; authorizeUrl: string };
    assert.ok(flow.authorizeUrl.startsWith("https://claude.ai/oauth/authorize?"));
    const stolen = await post(b.headers, { op: "completeLogin", provider: "anthropic", flowId: flow.flowId, code: "stolen#state" });
    assert.equal(stolen.status, 400);
    const tooBig = await fetch(url, { method: "POST", headers: { ...a.headers, Origin: APP_ORIGIN }, body: "a".repeat(20_000) });
    assert.equal(tooBig.status, 400);
    const { client } = await connectClient(h, a);
    try {
      const reply = await client.call("resolveCloudProvider", { provider: "anthropic" });
      assert.ok("error" in reply);
      assert.equal(JSON.stringify(reply).includes("private-anthropic-api-key"), false);
    } finally { client.close(); }
  } finally { await h.close(); }
});
