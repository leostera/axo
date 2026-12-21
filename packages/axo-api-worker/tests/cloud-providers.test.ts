import assert from "node:assert/strict";
import { test } from "node:test";
import { cloudProvidersSnapshotSchema, type CloudProviderLogin, type CloudProvidersSnapshot } from "@axo/protocol";
import { CloudProviders } from "../src/cloud-providers";
import { BuiltinApps } from "../src/apps/builtin";
import { Keyring } from "../src/auth/keys";
import { FakeOpenAI } from "./fake-openai";
import { sqlStorage } from "./sql-storage";

function fixture() {
  const sql = sqlStorage();
  const keys = Keyring.legacy("test-cloud-secret-at-least-thirty-two-bytes");
  const accountId = crypto.randomUUID();
  const openai = new FakeOpenAI();
  let now = Date.now();
  const calls: Request[] = [];
  let handler: ((request: Request) => Promise<Response | null>) | undefined;
  const fetcher = (async (input, init) => {
    const request = new Request(input, init);
    calls.push(request);
    const answer = await handler?.(request) ?? await openai.handle(request);
    if (!answer) throw new Error(`Unexpected test URL ${request.url}`);
    return answer;
  }) as typeof fetch;
  const background: Promise<unknown>[] = [];
  const deps = { sql, keys, accountId, fetcher, now: () => now, waitUntil: (p: Promise<unknown>) => { background.push(p); } };
  const apps = new BuiltinApps(deps);
  const providers = new CloudProviders({ ...deps,
    existingChatGPT: () => apps.accounts("chatgpt").find(a => a.state === "ready")?.account ?? null,
    resolveChatGPT: account => apps.resolveChatGPT(account),
  });
  const tick = (ms: number) => { now += ms; };
  const login = async () => {
    const flow = await providers.request({ op: "startLogin", provider: "openai" }) as Extract<CloudProviderLogin, { kind: "deviceCode" }>;
    openai.approve(flow.userCode, "ada@example.com", "acct-ada");
    tick(flow.intervalMs);
    assert.deepEqual(await providers.request({ op: "pollLogin", provider: "openai", flowId: flow.flowId }), { status: "connected" });
    return flow;
  };
  return { sql, keys, accountId, deps, providers, apps, openai, calls, tick, login, background, handle: (f: typeof handler) => { handler = f; } };
}
const entry = (snapshot: CloudProvidersSnapshot, id = "openai") => snapshot.providers.find(p => p.id === id)!;
const json = (body: unknown, status = 200) => Response.json(body, { status });

test("catalog has truthful login capabilities and no credentials", async () => {
  const f = fixture();
  const snapshot = cloudProvidersSnapshotSchema.parse(await f.providers.snapshot());
  assert.equal(snapshot.providers.length, 4);
  assert.equal(snapshot.defaultModel, null);
  assert.ok(snapshot.providers.every(p => !p.connected && p.supportsApiKey));
  assert.equal(entry(snapshot, "xai").supportsDeviceLogin, true);
  assert.equal(entry(snapshot, "anthropic").supportsOAuthCodeLogin, true);
  assert.equal(entry(snapshot, "google").supportsOAuthCodeLogin, false);
  await assert.rejects(f.providers.request({ op: "startLogin", provider: "google" }), /API key/);
});

test("API key persists encrypted, is redacted, resolves internally and tests without putting secrets in URLs", async () => {
  const f = fixture();
  for (const provider of ["openai", "anthropic", "google", "xai"] as const) {
    const apiKey = `test-${provider}-private-secret-1234`;
    const snapshot = await f.providers.request({ op: "connectApiKey", provider, apiKey }) as CloudProvidersSnapshot;
    assert.equal(entry(snapshot, provider).keyHint, "••••1234");
    assert.equal(JSON.stringify(snapshot).includes(apiKey), false);
    const row = f.sql.exec<{ sealed: string }>("SELECT sealed FROM cloud_providers WHERE id = ?", provider).one();
    assert.equal(row.sealed.includes(apiKey), false);
    assert.equal((await f.providers.resolve(provider))?.credential.kind, "apiKey");
    f.handle(async request => {
      assert.equal(request.url.includes(apiKey), false);
      assert.equal(new URL(request.url).pathname, provider === "google" ? "/v1beta/models" : "/v1/models");
      assert.ok([...request.headers.values()].some(value => value.includes(apiKey)));
      return json({ data: [] });
    });
    assert.deepEqual(await f.providers.request({ op: "test", provider }), { ok: true });
  }
  const restarted = new CloudProviders(f.deps);
  assert.equal(entry(await restarted.snapshot(), "google").connected, true);
  const wrongAccount = new CloudProviders({ ...f.deps, accountId: crypto.randomUUID() });
  assert.ok((await wrongAccount.snapshot()).providers.every(provider => !provider.connected));
  assert.equal(await wrongAccount.resolve("google"), null);
});

test("provider storage depends only on seal/unseal capabilities, not the account-auth keyring", async () => {
  const f = fixture();
  const purposes: string[] = [];
  const store = new CloudProviders({
    ...f.deps,
    keys: {
      seal: (purpose, value) => { purposes.push(purpose); return f.keys.seal(purpose, value); },
      unseal: (purpose, sealed, maxBytes) => f.keys.unseal(purpose, sealed, maxBytes),
    },
  });
  await store.request({ op: "connectApiKey", provider: "google", apiKey: "storage-capability-key" });
  assert.equal(purposes.length, 1);
  assert.equal(purposes[0], `axo-cloud-provider-v1\0${f.accountId}\0google`);
  assert.equal(entry(await store.snapshot(), "google").connected, true);
  assert.deepEqual((await store.resolve("google"))?.credential, { kind: "apiKey", apiKey: "storage-capability-key" });
});

test("default requires connection; supports custom model and thinking; disconnect clears default without implicit fallback", async () => {
  const f = fixture();
  const defaultModel = { provider: "xai" as const, model: "custom-grok", thinking: "high" as const };
  await assert.rejects(f.providers.request({ op: "setDefault", defaultModel }), /Connect/);
  await f.providers.request({ op: "connectApiKey", provider: "xai", apiKey: "secret-key-1234" });
  await f.providers.request({ op: "setDefault", defaultModel });
  assert.deepEqual((await f.providers.snapshot()).defaultModel, defaultModel);
  assert.equal((await f.providers.resolve())?.provider, "xai");
  await f.providers.request({ op: "disconnect", provider: "xai" });
  assert.equal((await f.providers.snapshot()).defaultModel, null);
  assert.equal(await f.providers.resolve(), null);
});

test("OpenAI reuses Codex device flow; throttles polling, consumes flows once and redacts grants", async () => {
  const f = fixture();
  const flow = await f.providers.request({ op: "startLogin", provider: "openai" }) as Extract<CloudProviderLogin, { kind: "deviceCode" }>;
  assert.equal(flow.verificationUrl, "https://auth.openai.com/codex/device");
  const before = f.calls.length;
  assert.deepEqual(await f.providers.request({ op: "pollLogin", provider: "openai", flowId: flow.flowId }), { status: "pending", intervalMs: flow.intervalMs });
  assert.equal(f.calls.length, before);
  f.tick(flow.intervalMs);
  assert.equal((await f.providers.request({ op: "pollLogin", provider: "openai", flowId: flow.flowId }) as { status: string }).status, "pending");
  f.openai.approve(flow.userCode, "ada@example.com", "acct-ada");
  f.tick(flow.intervalMs);
  assert.deepEqual(await f.providers.request({ op: "pollLogin", provider: "openai", flowId: flow.flowId }), { status: "connected" });
  await assert.rejects(f.providers.request({ op: "pollLogin", provider: "openai", flowId: flow.flowId }), /ended/);
  const snapshot = await f.providers.snapshot();
  assert.equal(entry(snapshot).authKind, "deviceCode");
  assert.equal(entry(snapshot).accountLabel, "ada@example.com");
  assert.equal(f.openai.leaks(JSON.stringify(snapshot)), false);
  assert.equal((await f.providers.resolve("openai"))?.baseUrl, "https://chatgpt.com/backend-api/codex/responses");
  assert.deepEqual(await f.providers.request({ op: "test", provider: "openai" }), { ok: true });
});

test("flow secrets are sealed, isolated to account/provider, expire and cannot complete after disconnect", async () => {
  const f = fixture();
  const flow = await f.providers.request({ op: "startLogin", provider: "openai" }) as CloudProviderLogin;
  const stored = f.sql.exec<{ sealed: string }>("SELECT sealed FROM cloud_provider_flows WHERE id = ?", flow.flowId).one();
  assert.ok(stored.sealed.startsWith("v1."));
  const other = new CloudProviders({ ...f.deps, accountId: crypto.randomUUID() });
  f.tick(5000);
  await assert.rejects(other.request({ op: "pollLogin", provider: "openai", flowId: flow.flowId }));
  await assert.rejects(f.providers.request({ op: "pollLogin", provider: "xai", flowId: flow.flowId }));
  await f.providers.request({ op: "disconnect", provider: "openai" });
  await assert.rejects(f.providers.request({ op: "pollLogin", provider: "openai", flowId: flow.flowId }));
  const expired = await f.providers.request({ op: "startLogin", provider: "openai" }) as CloudProviderLogin;
  f.tick(16 * 60_000);
  await assert.rejects(f.providers.request({ op: "pollLogin", provider: "openai", flowId: expired.flowId }), /ended/);
});

test("near-expiry OpenAI refresh is single-flight and disconnect revokes without resurrection", async () => {
  const f = fixture();
  f.openai.tokenLifetime = 3600;
  await f.login();
  f.tick(59 * 60_000);
  const before = f.calls.length;
  const credentials = await Promise.all(Array.from({ length: 12 }, () => f.providers.resolve("openai")));
  assert.ok(credentials.every(Boolean));
  assert.equal(f.calls.slice(before).filter(r => new URL(r.url).pathname === "/oauth/token").length, 1);
  await f.providers.request({ op: "disconnect", provider: "openai" });
  await Promise.all(f.background);
  assert.equal(await f.providers.resolve("openai"), null);
  assert.equal(f.openai.revoked.length, 1);
});

test("an in-flight refresh cannot overwrite disconnect or a replacement key", async () => {
  for (const replace of [false, true]) {
    const f = fixture();
    await f.login();
    f.tick(59 * 60_000);
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    let finish!: () => void;
    const waiting = new Promise<void>(resolve => { finish = resolve; });
    f.handle(async request => {
      if (new URL(request.url).pathname !== "/oauth/token") return null;
      entered(); await waiting;
      return json({ access_token: "old-renewed-access", refresh_token: "old-renewed-refresh", expires_in: 3600 });
    });
    const pending = f.providers.resolve("openai");
    await started;
    if (replace) await f.providers.request({ op: "connectApiKey", provider: "openai", apiKey: "new-private-api-key" });
    else await f.providers.request({ op: "disconnect", provider: "openai" });
    finish();
    assert.equal(await pending, null);
    assert.equal((await f.providers.resolve("openai"))?.credential.kind ?? null, replace ? "apiKey" : null);
  }
});

test("a completed exchange cannot resurrect credentials after disconnect, and parallel polling stays single-flight", async () => {
  const f = fixture();
  const flow = await f.providers.request({ op: "startLogin", provider: "openai" }) as Extract<CloudProviderLogin, { kind: "deviceCode" }>;
  f.openai.approve(flow.userCode, "ada@example.com", "acct-ada");
  f.tick(flow.intervalMs);
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  let finish!: () => void;
  const waiting = new Promise<void>(resolve => { finish = resolve; });
  f.handle(async request => {
    if (new URL(request.url).pathname !== "/oauth/token") return null;
    entered(); await waiting;
    return json({ access_token: "access", refresh_token: "refresh", expires_in: 3600 });
  });
  const pending = f.providers.request({ op: "pollLogin", provider: "openai", flowId: flow.flowId });
  await started;
  const duplicate = await f.providers.request({ op: "pollLogin", provider: "openai", flowId: flow.flowId });
  assert.equal((duplicate as { status: string }).status, "pending");
  await f.providers.request({ op: "disconnect", provider: "openai" });
  finish();
  await assert.rejects(pending);
  assert.equal(await f.providers.resolve("openai"), null);
});

test("existing ChatGPT App grant stays with its refresh owner; provider disconnect preserves the App", async () => {
  const f = fixture();
  const login = await f.apps.startDevice("chatgpt");
  f.openai.approve(login.userCode, "existing@example.com", "acct-existing");
  f.tick(5000);
  assert.equal((await f.apps.pollDevice("chatgpt", login.flow)).state, "done");
  assert.equal(entry(await f.providers.snapshot()).authKind, "appOAuth");
  assert.equal((await f.providers.resolve("openai"))?.credential.kind, "openai");
  await f.providers.request({ op: "disconnect", provider: "openai" });
  assert.equal(entry(await f.providers.snapshot()).connected, false);
  assert.equal(f.apps.accounts("chatgpt")[0]?.state, "ready");
  assert.equal(f.openai.revoked.length, 0);
});

test("Anthropic PKCE verifier is not public; exchange, refresh, and stale state remain account-scoped", async () => {
  const f = fixture();
  let tokenCalls = 0;
  f.handle(async request => {
    if (request.method === "GET") {
      assert.equal(request.url, "https://api.anthropic.com/api/oauth/profile");
      assert.equal(request.headers.get("Authorization"), "Bearer claude-access-1");
      assert.equal(request.headers.get("anthropic-beta"), "oauth-2025-04-20");
      return json({ account: {} });
    }
    assert.equal(request.url, "https://platform.claude.com/v1/oauth/token");
    const body = await request.json() as Record<string, string>;
    tokenCalls++;
    if (body.grant_type === "authorization_code") {
      assert.ok(body.code_verifier);
      assert.notEqual(body.state, body.code_verifier);
    } else assert.equal(body.refresh_token, "claude-refresh-1");
    return json({ access_token: `claude-access-${tokenCalls}`, refresh_token: `claude-refresh-${tokenCalls}`, expires_in: 3600 });
  });
  const flow = await f.providers.request({ op: "startLogin", provider: "anthropic" }) as Extract<CloudProviderLogin, { kind: "oauthCode" }>;
  const state = new URL(flow.authorizeUrl).searchParams.get("state")!;
  await f.providers.request({ op: "completeLogin", provider: "anthropic", flowId: flow.flowId, code: `auth-code#${state}` });
  assert.equal(entry(await f.providers.snapshot(), "anthropic").authKind, "oauthCode");
  assert.deepEqual(await f.providers.request({ op: "test", provider: "anthropic" }), { ok: true });
  f.tick(59 * 60_000);
  assert.equal((await f.providers.resolve("anthropic"))?.credential.kind, "anthropic");
  assert.equal(tokenCalls, 2);
  assert.equal(JSON.stringify(await f.providers.snapshot()).includes("claude-refresh"), false);
});

test("xAI RFC 8628 honors slow_down and resolves a real subscription grant", async () => {
  const f = fixture();
  let polls = 0;
  f.handle(async request => {
    if (request.url.endsWith("/device/code")) return json({ device_code: "xai-private-handle", user_code: "ABCD", verification_uri: "https://auth.x.ai/device", expires_in: 900, interval: 5 });
    polls++;
    return polls === 1 ? json({ error: "slow_down" }, 400) : json({ access_token: "xai-access", refresh_token: "xai-refresh", expires_in: 3600 });
  });
  const flow = await f.providers.request({ op: "startLogin", provider: "xai" }) as CloudProviderLogin;
  f.tick(5000);
  assert.deepEqual(await f.providers.request({ op: "pollLogin", provider: "xai", flowId: flow.flowId }), { status: "pending", intervalMs: 10000 });
  f.tick(10000);
  assert.deepEqual(await f.providers.request({ op: "pollLogin", provider: "xai", flowId: flow.flowId }), { status: "connected" });
  assert.equal((await f.providers.resolve("xai"))?.credential.kind, "xai");
});

test("overlapping polls preserve the latest slow_down interval and recheck expiry after unsealing", async () => {
  const f = fixture();
  let polls = 0;
  f.handle(async request => {
    if (request.url.endsWith("/device/code")) return json({ device_code: "handle", user_code: "CODE", verification_uri: "https://auth.x.ai/device", expires_in: 900, interval: 5 });
    return json({ error: ++polls === 1 ? "slow_down" : "authorization_pending" }, 400);
  });
  const flow = await f.providers.request({ op: "startLogin", provider: "xai" }) as CloudProviderLogin;
  f.tick(5000);
  const original = f.keys.unseal.bind(f.keys);
  let unseals = 0;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  f.keys.unseal = async (...args) => { if (++unseals === 2) await held; return original(...args); };
  const first = f.providers.request({ op: "pollLogin", provider: "xai", flowId: flow.flowId });
  const overlapping = f.providers.request({ op: "pollLogin", provider: "xai", flowId: flow.flowId });
  assert.deepEqual(await first, { status: "pending", intervalMs: 10000 });
  f.tick(10000); release();
  assert.deepEqual(await overlapping, { status: "pending", intervalMs: 10000 });
  f.tick(10000);
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  let finish!: () => void;
  const waiting = new Promise<void>(resolve => { finish = resolve; });
  f.keys.unseal = async (...args) => { entered(); await waiting; return original(...args); };
  const expiresWhileOpening = f.providers.request({ op: "pollLogin", provider: "xai", flowId: flow.flowId });
  await started;
  f.tick(16 * 60_000); finish();
  await assert.rejects(expiresWhileOpening, /ended/);
  assert.equal(polls, 2, "expired flow never reaches the provider");
});

test("default write rechecks connection after an overlapping snapshot/disconnect", async () => {
  const f = fixture();
  for (const provider of ["openai", "google"] as const) await f.providers.request({ op: "connectApiKey", provider, apiKey: `key-${provider}` });
  const original = f.keys.unseal.bind(f.keys);
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  let hold = true;
  f.keys.unseal = async (...args) => {
    if (hold && args[0].endsWith("\u0000google")) { hold = false; entered(); await waiting; }
    return original(...args);
  };
  const pending = f.providers.request({ op: "setDefault", defaultModel: { provider: "openai", model: "gpt-5.4" } });
  await started;
  await f.providers.request({ op: "disconnect", provider: "openai" });
  release();
  await assert.rejects(pending, /Connect/);
  assert.equal((await f.providers.snapshot()).defaultModel, null);
});

test("concurrent starts cannot exceed the pending-flow cap", async () => {
  const f = fixture();
  const results = await Promise.allSettled(Array.from({ length: 12 }, () => f.providers.request({ op: "startLogin", provider: "openai" })));
  assert.equal(results.filter(result => result.status === "fulfilled").length, 8);
  assert.equal(f.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM cloud_provider_flows").one().n, 8);
});

test("failed tests redact provider bodies, keep connection, and grant refresh failure requires new sign-in", async () => {
  const f = fixture();
  await f.providers.request({ op: "connectApiKey", provider: "xai", apiKey: "keep-key-private" });
  f.handle(async () => json({ error: "keep-key-private" }, 401));
  await assert.rejects(f.providers.request({ op: "test", provider: "xai" }), error => !String(error).includes("keep-key-private"));
  assert.equal(entry(await f.providers.snapshot(), "xai").connected, true);
  f.handle(undefined);
  await f.login();
  f.tick(59 * 60_000);
  f.handle(async () => { throw new Error("network failure with private tokens"); });
  assert.equal(await f.providers.resolve("openai"), null);
  assert.equal(entry(await f.providers.snapshot()).connected, false);
});
