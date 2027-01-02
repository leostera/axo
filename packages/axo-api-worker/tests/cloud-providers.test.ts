import assert from "node:assert/strict";
import { test } from "node:test";
import { cloudProvidersSnapshotSchema, type CloudProviderLogin, type CloudProvidersSnapshot } from "@axo/protocol";
import { pollDeviceCode, requestDeviceCode } from "@axo/apps";
import { CATALOG_TIMEOUT_MS, CloudProviderRefused, CloudProviders } from "../src/cloud-providers";
import { Keyring } from "../src/auth/keys";
import { FakeOpenAI } from "./fake-openai";
import { sqlStorage } from "./sql-storage";

function fixture(extraDeps: { catalogTimeoutMs?: number } = {}) {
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
  const deps = { sql, keys, accountId, fetcher, now: () => now, waitUntil: (p: Promise<unknown>) => { background.push(p); }, ...extraDeps };
  const providers = new CloudProviders(deps);
  const tick = (ms: number) => { now += ms; };
  const login = async () => {
    const flow = await providers.request({ op: "startLogin", provider: "openai" }) as Extract<CloudProviderLogin, { kind: "deviceCode" }>;
    openai.approve(flow.userCode, "ada@example.com", "acct-ada");
    tick(flow.intervalMs);
    assert.deepEqual(await providers.request({ op: "pollLogin", provider: "openai", flowId: flow.flowId }), { status: "connected" });
    return flow;
  };
  return { sql, keys, accountId, deps, providers, openai, calls, tick, login, background, handle: (f: typeof handler) => { handler = f; } };
}
const entry = (snapshot: CloudProvidersSnapshot, id = "openai") => snapshot.providers.find(p => p.id === id)!;
const json = (body: unknown, status = 200) => Response.json(body, { status });

test("catalog has truthful login capabilities and no credentials", async () => {
  const f = fixture();
  const snapshot = cloudProvidersSnapshotSchema.parse(await f.providers.snapshot());
  assert.equal(snapshot.providers.length, 5);
  assert.equal(snapshot.defaultModel, null);
  assert.ok(snapshot.providers.every(p => !p.connected && p.supportsApiKey));
  assert.equal(entry(snapshot, "xai").supportsDeviceLogin, true);
  assert.equal(entry(snapshot, "anthropic").supportsOAuthCodeLogin, true);
  assert.equal(entry(snapshot, "google").supportsOAuthCodeLogin, false);
  assert.equal(entry(snapshot, "cloudflare").supportsDeviceLogin, false);
  assert.equal(entry(snapshot, "cloudflare").supportsOAuthCodeLogin, false);
  await assert.rejects(f.providers.request({ op: "startLogin", provider: "google" }), /API key/);
  await assert.rejects(f.providers.request({ op: "startLogin", provider: "cloudflare" }), /API token/);
});

test("API key persists encrypted, is redacted, resolves internally and tests without putting secrets in URLs", async () => {
  const f = fixture();
  for (const provider of ["openai", "anthropic", "google", "xai"] as const) {
    const apiKey = `test-${provider}-private-secret-1234`;
    const snapshot = await f.providers.request({ op: "connectApiKey", provider, apiKey }) as CloudProvidersSnapshot;
    assert.equal(entry(snapshot, provider).keyHint, "••••1234");
    assert.equal(JSON.stringify(snapshot).includes(apiKey), false);
    const accountId = entry(snapshot, provider).accounts[0]!.accountId;
    const row = f.sql.exec<{ sealed: string }>("SELECT sealed FROM cloud_provider_accounts WHERE id = ? AND provider = ?", accountId, provider).one();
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
  const accountId = entry(await store.snapshot(), "google").accounts[0]!.accountId;
  assert.equal(purposes[0], `axo-cloud-provider-v2\0${f.accountId}\0google\0${accountId}`);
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
    const oldAccountId = entry(await f.providers.snapshot()).accounts[0]!.accountId;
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
    const pending = f.providers.resolve("openai", oldAccountId);
    await started;
    // Replacement is explicitly remove + add; linking a sibling must never overwrite an account.
    await f.providers.request({ op: "disconnect", provider: "openai", accountId: oldAccountId });
    if (replace) await f.providers.request({ op: "connectApiKey", provider: "openai", apiKey: "new-private-api-key" });
    finish();
    assert.equal(await pending, null);
    assert.equal(await f.providers.resolve("openai", oldAccountId), null);
    const current = await f.providers.resolve("openai");
    assert.equal(current?.credential.kind ?? null, replace ? "apiKey" : null);
    if (replace) {
      assert.notEqual(current?.accountId, oldAccountId);
      assert.deepEqual(current?.credential, { kind: "apiKey", apiKey: "new-private-api-key" });
    }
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

test("existing ChatGPT App grant migrates losslessly into an owned deviceCode credential and survives app_accounts removal", async () => {
  const f = fixture();
  const device = await requestDeviceCode(f.deps.fetcher);
  f.openai.approve(device.userCode, "existing@example.com", "acct-existing");
  f.tick(5000);
  const grant = await pollDeviceCode(device, f.deps.fetcher, Date.now());
  assert.ok(grant);
  f.sql.exec(`CREATE TABLE IF NOT EXISTS app_accounts (
    app TEXT NOT NULL, account TEXT NOT NULL, grant_sealed TEXT, grant_generation INTEGER NOT NULL DEFAULT 1,
    last_error TEXT, created_at REAL NOT NULL, PRIMARY KEY (app, account))`);
  const legacySealed = await f.keys.seal(`apps-grant\0${f.accountId}`, grant);
  f.sql.exec(
    "INSERT INTO app_accounts (app, account, grant_sealed, grant_generation, last_error, created_at) VALUES ('chatgpt', ?, ?, 1, NULL, ?)",
    "existing@example.com", legacySealed, Date.now(),
  );

  const snap = await f.providers.snapshot();
  assert.equal(entry(snap).authKind, "deviceCode");
  assert.equal(entry(snap).connected, true);
  assert.equal(entry(snap).accountLabel, "existing@example.com");
  const migratedAccountId = entry(snap).accounts[0]!.accountId;
  const row = f.sql.exec<{ sealed: string | null; auth_kind: string; app_account: string | null }>(
    "SELECT sealed, auth_kind, app_account FROM cloud_provider_accounts WHERE id = ?",
    migratedAccountId,
  ).one();
  assert.ok(row.sealed, "migrated credential is sealed directly in cloud_provider_accounts");
  assert.equal(row.auth_kind, "deviceCode");
  assert.equal(row.app_account, null);

  // Idempotent re-run does not duplicate or re-seal.
  assert.deepEqual(await f.providers.migrateChatGPTApps(), { migrated: 0, imported: 0, cleared: 0 });
  const rowAfter = f.sql.exec<{ sealed: string | null }>("SELECT sealed FROM cloud_provider_accounts WHERE id = ?", migratedAccountId).one();
  assert.equal(rowAfter.sealed, row.sealed);

  // Retiring app_accounts (Phase 3 simulation) must not break OpenAI Codex / Cloud Ask Axo.
  f.sql.exec("DROP TABLE app_accounts");
  const resolved = await f.providers.resolve("openai");
  assert.ok(resolved);
  assert.equal(resolved.accountId, migratedAccountId);
  assert.equal(resolved.credential.kind, "openai");
  assert.equal(resolved.credential.email, "existing@example.com");
  assert.equal(resolved.credential.chatgptAccountId, "acct-existing");

  // Disconnecting in CloudProviders removes and revokes the owned credential.
  await f.providers.request({ op: "disconnect", provider: "openai" });
  await Promise.all(f.background);
  assert.equal(entry(await f.providers.snapshot()).connected, false);
  assert.equal(f.openai.revoked.length, 1);
});

test("Anthropic PKCE verifier is not public; exchange, refresh, and stale state remain account-scoped", async () => {
  const f = fixture();
  let tokenCalls = 0;
  f.handle(async request => {
    if (request.url === "https://api.anthropic.com/v1/models") return json({ data: [{ id: "claude-current", display_name: "Current Claude" }] });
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
    if (request.url === "https://api.x.ai/v1/models") return json({ data: [{ id: "grok-current" }] });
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

test("default write rechecks the selected account after an overlapping unseal/disconnect", { timeout: 10_000 }, async () => {
  const f = fixture();
  for (const provider of ["openai", "google"] as const) await f.providers.request({ op: "connectApiKey", provider, apiKey: `key-${provider}` });
  const accountId = entry(await f.providers.snapshot()).accounts[0]!.accountId;
  const original = f.keys.unseal.bind(f.keys);
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  let hold = true;
  f.keys.unseal = async (...args) => {
    if (hold && args[0].endsWith(accountId)) { hold = false; entered(); await waiting; }
    return original(...args);
  };
  const pending = f.providers.request({ op: "setDefault", defaultModel: { provider: "openai", model: "gpt-5.4" } });
  const rejected = assert.rejects(pending, /Connect/);
  await started;
  await f.providers.request({ op: "disconnect", provider: "openai", accountId });
  release();
  await rejected;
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

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
const liveCodex = { models: [{ slug: "gpt-6.3-astra", display_name: "GPT 6.3 Astra" }, { slug: "gpt-6.2-astra", display_name: "GPT 6.2 Astra" }] };

test("disconnected previews do not perform catalog requests", async () => {
  const f = fixture();
  await f.providers.snapshot();
  assert.equal(f.calls.length, 0);
});

test("all API-key providers use authenticated live catalogs, not curated previews", async () => {
  const f = fixture();
  f.handle(async request => {
    if (request.url.startsWith("https://generativelanguage.googleapis.com/")) return json({ models: [
      { name: "models/gemini-live-pro", displayName: "Live Gemini", supportedGenerationMethods: ["generateContent", "countTokens"] },
      { name: "models/text-embedding", supportedGenerationMethods: ["embedContent"] },
    ] });
    const id = request.url.includes("anthropic") ? "claude-live" : request.url.includes("x.ai") ? "grok-live" : "gpt-live";
    return json({ data: [{ id, display_name: `${id} label` }] });
  });
  for (const provider of ["openai", "anthropic", "xai", "google"] as const) {
    const snapshot = await f.providers.request({ op: "connectApiKey", provider, apiKey: `catalog-${provider}-secret` }) as CloudProvidersSnapshot;
    const actual = entry(snapshot, provider);
    assert.equal(actual.connected, true);
    const id = provider === "google" ? "gemini-live-pro" : provider === "anthropic" ? "claude-live" : provider === "xai" ? "grok-live" : "gpt-live";
    assert.deepEqual(actual.models, [{ id, label: provider === "google" ? "Live Gemini" : `${id} label` }]);
    const request = f.calls.find(r => r.headers.get(provider === "google" ? "x-goog-api-key" : provider === "anthropic" ? "x-api-key" : "Authorization")?.includes(`catalog-${provider}-secret`))!;
    assert.ok(request);
    assert.equal(new URL(request.url).pathname, provider === "google" ? "/v1beta/models" : "/v1/models");
    assert.equal(request.redirect, "manual");
    assert.equal(request.signal.aborted, false);
    assert.equal(request.url.includes("secret"), false);
    if (provider === "anthropic") assert.equal(request.headers.get("anthropic-version"), "2023-06-01");
  }
});

test("Codex live ordered catalog is account authenticated, five-minute cached and does not rewrite an explicit default", async () => {
  const f = fixture();
  f.openai.modelCatalog = liveCodex;
  await f.login();
  const snapshot = await f.providers.snapshot();
  assert.deepEqual(entry(snapshot).models, [{ id: "gpt-6.3-astra", label: "GPT 6.3 Astra" }, { id: "gpt-6.2-astra", label: "GPT 6.2 Astra" }]);
  const request = f.openai.modelRequests[0]!;
  assert.equal(request.url, "https://chatgpt.com/backend-api/codex/models?client_version=1.0.0");
  assert.equal(request.headers.get("chatgpt-account-id"), "acct-ada");
  assert.equal(request.headers.get("originator"), "axo");
  assert.match(request.headers.get("Authorization")!, /^Bearer /);
  assert.equal(f.openai.modelRequests.length, 1);
  entry(snapshot).models[0]!.id = "mutated-by-client";
  assert.equal(entry(await f.providers.snapshot()).models[0]!.id, "gpt-6.3-astra");
  const defaultModel = { provider: "openai" as const, model: "retired-but-explicit", thinking: "high" as const };
  await f.providers.request({ op: "setDefault", defaultModel });
  assert.deepEqual((await f.providers.snapshot()).defaultModel, defaultModel);
  f.tick(299_999);
  await f.providers.snapshot();
  assert.equal(f.openai.modelRequests.length, 1);
  f.openai.modelCatalog = { models: [{ slug: "gpt-future" }] };
  f.tick(1);
  assert.deepEqual(entry(await f.providers.snapshot()).models, [{ id: "gpt-future", label: "gpt-future" }]);
  assert.equal(f.openai.modelRequests.length, 2);
});

test("OAuth Anthropic and xAI catalogs use their own bearer grants and wire formats", async () => {
  for (const provider of ["anthropic", "xai"] as const) {
    const f = fixture();
    const saved = { kind: provider, accessToken: `${provider}-access`, refreshToken: "refresh", expiresAt: Date.now() + 3_600_000 };
    const sealed = await f.keys.seal(`axo-cloud-provider-v1\0${f.accountId}\0${provider}`, saved);
    f.sql.exec("INSERT INTO cloud_providers (id, generation, sealed, updated_at) VALUES (?, 1, ?, ?)", provider, sealed, Date.now());
    // Migration runs once when the store starts, not on every account resolution.
    const providers = new CloudProviders(f.deps);
    f.handle(async () => json({ data: [{ id: `${provider}-live`, display_name: "Current subscription model" }] }));
    assert.deepEqual(entry(await providers.snapshot(), provider).models, [{ id: `${provider}-live`, label: "Current subscription model" }]);
    const request = f.calls[0]!;
    assert.equal(request.headers.get("Authorization"), `Bearer ${provider}-access`);
    if (provider === "anthropic") {
      assert.equal(request.headers.get("anthropic-beta"), "oauth-2025-04-20");
      assert.equal(request.headers.get("anthropic-version"), "2023-06-01");
    }
  }
});

test("concurrent catalog reads are single-flight", async () => {
  const f = fixture();
  f.openai.modelCatalog = liveCodex;
  await f.login();
  const gate = deferred<Response>();
  const entered = deferred<void>();
  f.handle(async request => {
    if (request.url.includes("/codex/models")) { entered.resolve(); return gate.promise; }
    return null;
  });
  const reads = Array.from({ length: 12 }, () => f.providers.snapshot());
  await entered.promise;
  gate.resolve(json(liveCodex));
  const results = await Promise.all(reads);
  assert.equal(f.calls.filter(r => r.url.includes("/codex/models")).length, 1);
  assert.ok(results.every(s => entry(s).models[0]?.id === "gpt-6.3-astra"));
});

test("failure and invalid catalogs are empty for connected accounts, never stale previews or leaked bodies", async () => {
  const f = fixture();
  for (const response of [
    () => json({ error: "catalog-private-key" }, 401),
    () => json({ unrelated: [] }),
    () => new Response("invalid-json catalog-private-key"),
    () => json({ data: Array.from({ length: 2049 }, () => ({ id: "too-many" })) }),
    () => new Response("x".repeat(1_048_577)),
  ]) {
    f.handle(async () => response());
    const snapshot = await f.providers.request({ op: "connectApiKey", provider: "openai", apiKey: "catalog-private-key" }) as CloudProvidersSnapshot;
    assert.equal(entry(snapshot).connected, true);
    assert.deepEqual(entry(snapshot).models, []);
    assert.equal(JSON.stringify(snapshot).includes("catalog-private-key"), false);
  }
  f.handle(async () => json({ data: [{ id: "recovered" }] }));
  assert.deepEqual(entry(await f.providers.snapshot()).models, [{ id: "recovered", label: "recovered" }], "failed catalogs do not get a five-minute negative cache");
});

test("catalog identifiers/names are bounded and parsed, duplicate IDs retain provider order", async () => {
  const f = fixture();
  f.handle(async () => json({ data: [
    { id: "valid:first", display_name: " First model " }, { id: "valid:first", display_name: "Duplicate" },
    { id: "bad space" }, { id: "x".repeat(257) }, { id: 42 },
    { id: "bad-label", display_name: "x".repeat(257) }, { id: "bad-control", display_name: "line\nbreak" },
    { id: "valid-second" },
  ] }));
  const snapshot = await f.providers.request({ op: "connectApiKey", provider: "openai", apiKey: "parse-test-key" }) as CloudProvidersSnapshot;
  assert.deepEqual(entry(snapshot).models, [{ id: "valid:first", label: "First model" }, { id: "valid-second", label: "valid-second" }]);
});

test("catalog requests page Anthropic and Gemini and filter non-generative Gemini models", async () => {
  for (const provider of ["anthropic", "google"] as const) {
    const f = fixture();
    f.handle(async request => {
      const second = new URL(request.url).searchParams.get(provider === "google" ? "pageToken" : "after_id");
      if (provider === "google") return json({ models: [{ name: `models/gemini-${second ? "second" : "first"}`, supportedGenerationMethods: ["generateContent"] }], ...(!second ? { nextPageToken: "page-2" } : {}) });
      return json({ data: [{ id: second ? "claude-second" : "claude-first" }], has_more: !second, ...(!second ? { last_id: "page-2" } : {}) });
    });
    const snapshot = await f.providers.request({ op: "connectApiKey", provider, apiKey: "pages-key" }) as CloudProvidersSnapshot;
    assert.deepEqual(entry(snapshot, provider).models.map(m => m.id), provider === "google" ? ["gemini-first", "gemini-second"] : ["claude-first", "claude-second"]);
    assert.equal(f.calls.length, 2);
  }
});

test("disconnect/reconnect invalidates cached and in-flight catalogs, even reusing the same API key", async () => {
  const f = fixture();
  f.handle(async () => json({ data: [{ id: "old-model" }] }));
  await f.providers.request({ op: "connectApiKey", provider: "openai", apiKey: "same-key" });
  f.tick(300_000);
  const gate = deferred<Response>(), entered = deferred<void>();
  f.handle(async () => { entered.resolve(); return gate.promise; });
  const old = f.providers.snapshot();
  await entered.promise;
  await f.providers.request({ op: "disconnect", provider: "openai" });
  f.handle(async () => json({ data: [{ id: "new-model" }] }));
  const fresh = await f.providers.request({ op: "connectApiKey", provider: "openai", apiKey: "same-key" }) as CloudProvidersSnapshot;
  assert.equal(entry(fresh).models[0]?.id, "new-model");
  gate.resolve(json({ data: [{ id: "old-inflight-model" }] }));
  const stale = await old;
  assert.equal(entry(stale).connected, false);
  assert.deepEqual(entry(stale).models, []);
  const count = f.calls.length;
  assert.equal(entry(await f.providers.snapshot()).models[0]?.id, "new-model");
  assert.equal(f.calls.length, count);
});

test("different accounts and replaced owned OpenAI credentials never share model caches", async () => {
  const a = fixture(), b = fixture();
  for (const [f, id] of [[a, "account-a-model"], [b, "account-b-model"]] as const) {
    f.handle(async () => json({ data: [{ id }] }));
    await f.providers.request({ op: "connectApiKey", provider: "openai", apiKey: "same-api-key" });
  }
  assert.equal(entry(await a.providers.snapshot()).models[0]?.id, "account-a-model");
  assert.equal(entry(await b.providers.snapshot()).models[0]?.id, "account-b-model");

  const f = fixture();
  f.handle(async request => json({ data: [{ id: request.headers.get("Authorization") === "Bearer key-v1" ? "model-v1" : "model-v2" }] }));
  await f.providers.request({ op: "connectApiKey", provider: "openai", apiKey: "key-v1" });
  assert.equal(entry(await f.providers.snapshot()).models[0]?.id, "model-v1");
  await f.providers.request({ op: "disconnect", provider: "openai" });
  await f.providers.request({ op: "connectApiKey", provider: "openai", apiKey: "key-v2" });
  assert.equal(entry(await f.providers.snapshot()).models[0]?.id, "model-v2");
  assert.equal(f.calls.length, 2);
});

test("reconnecting OpenAI during an in-flight catalog request cannot return or cache the prior grant", async () => {
  const f = fixture();
  await f.providers.request({ op: "connectApiKey", provider: "openai", apiKey: "old-key" });
  const gate = deferred<Response>(), entered = deferred<void>();
  f.handle(async () => { entered.resolve(); return gate.promise; });
  const pending = f.providers.snapshot();
  await entered.promise;
  await f.providers.request({ op: "disconnect", provider: "openai" });
  await f.providers.request({ op: "connectApiKey", provider: "openai", apiKey: "new-key" });
  f.handle(async () => json({ data: [{ id: "new-owned-model" }] }));
  assert.equal(entry(await f.providers.snapshot()).models[0]?.id, "new-owned-model");
  gate.resolve(json({ data: [{ id: "old-owned-model" }] }));
  assert.deepEqual(entry(await pending).models, []);
  assert.equal(entry(await f.providers.snapshot()).models[0]?.id, "new-owned-model");
});

test("all four stalled providers run in parallel under one bounded deadline, including non-cooperative fetches", async () => {
  assert.equal(CATALOG_TIMEOUT_MS, 8_000);
  const f = fixture({ catalogTimeoutMs: 250 });
  f.handle(async request => json(request.url.includes("googleapis") ? { models: [] } : { data: [] }));
  for (const provider of ["openai", "anthropic", "xai", "google"] as const) await f.providers.request({ op: "connectApiKey", provider, apiKey: "deadline-key" });
  await f.providers.request({ op: "connectApiKey", provider: "cloudflare", apiKey: "deadline-key", cloudflareAccountId: "0f436d2aabf1f872be90b8dd9d5715e6" });
  f.tick(300_000);
  const started: Request[] = [];
  f.handle(async request => { started.push(request); return new Promise<Response>(() => {}); });
  const keepAlive = setTimeout(() => {}, 1000);
  const start = Date.now();
  try {
    const pending = f.providers.snapshot();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(started.length, 6, "one slow provider must not serialize the other requests (Cloudflare starts compat and Workers AI in parallel)");
    const snapshot = await pending;
    assert.ok(Date.now() - start < 750, "total catalog wait is bounded, not 4 x timeout");
    assert.ok(snapshot.providers.every(p => p.connected && p.models.length === 0));
    assert.ok(started.every(r => r.signal.aborted));
    for (const provider of snapshot.providers) {
      assert.equal(f.providers.catalogDiagnostic(provider.accounts[0]!.accountId), "timeout");
    }
  } finally { clearTimeout(keepAlive); }
});

test("OAuth token refresh is decoupled from the catalog fetch deadline", async () => {
  const f = fixture({ catalogTimeoutMs: 180 });
  f.openai.tokenLifetime = 3600;
  f.openai.modelCatalog = liveCodex;
  await f.login();
  f.tick(59 * 60_000);
  f.handle(async request => {
    if (new URL(request.url).pathname === "/oauth/token") {
      // Deliberately slower than catalogTimeoutMs (180ms) to prove refresh does not starve catalog fetch.
      await new Promise(resolve => setTimeout(resolve, 260));
      return (await f.openai.handle(request)) ?? null;
    }
    return null;
  });
  const snapshot = await f.providers.snapshot();
  assert.equal(entry(snapshot).connected, true);
  assert.deepEqual(entry(snapshot).models, [{ id: "gpt-6.3-astra", label: "GPT 6.3 Astra" }, { id: "gpt-6.2-astra", label: "GPT 6.2 Astra" }]);
  assert.equal(f.providers.catalogDiagnostic(entry(snapshot).accounts[0]!.accountId), null);
});

test("OAuth catalog HTTP 401 retries ONCE after a forced token refresh without looping or leaking secrets", async () => {
  const f = fixture({ catalogTimeoutMs: 1000 });
  f.openai.tokenLifetime = 3600;
  f.openai.modelCatalog = liveCodex;
  await f.login();
  // Token still looks fresh (only 10 min elapsed), but upstream revoked the access token early.
  f.tick(10 * 60_000);
  const accountId = entry(await f.providers.snapshot()).accounts[0]!.accountId;
  // Advance past catalog TTL (still well before token expiry margin).
  f.tick(5 * 60_000);
  let catalogAttempts = 0;
  let refreshCalls = 0;
  f.handle(async request => {
    if (new URL(request.url).pathname === "/oauth/token") {
      refreshCalls++;
      return (await f.openai.handle(request)) ?? null;
    }
    if (request.url.includes("/codex/models")) {
      catalogAttempts++;
      if (catalogAttempts === 1) return json({ error: "early-revoked-secret-token" }, 401);
      return json({ models: [{ slug: "gpt-6.1-sol", display_name: "GPT 6.1 Sol" }] });
    }
    return null;
  });
  const recovered = await f.providers.snapshot();
  assert.equal(refreshCalls, 1);
  assert.equal(catalogAttempts, 2);
  assert.equal(entry(recovered).connected, true);
  assert.deepEqual(entry(recovered).models, [{ id: "gpt-6.1-sol", label: "GPT 6.1 Sol" }]);
  assert.equal(f.providers.catalogDiagnostic(accountId), null);

  // If the retried catalog ALSO returns 401, stop after ONE retry and expose safe diagnostic only.
  f.tick(5 * 60_000);
  catalogAttempts = 0;
  refreshCalls = 0;
  f.handle(async request => {
    if (new URL(request.url).pathname === "/oauth/token") {
      refreshCalls++;
      return (await f.openai.handle(request)) ?? null;
    }
    if (request.url.includes("/codex/models")) {
      catalogAttempts++;
      return json({ error: "upstream-secret-body" }, 401);
    }
    return null;
  });
  const still401 = await f.providers.snapshot();
  assert.equal(refreshCalls, 1, "must retry forced refresh at most once");
  assert.equal(catalogAttempts, 2, "must retry catalog fetch at most once");
  assert.equal(entry(still401).connected, true);
  assert.deepEqual(entry(still401).models, []);
  assert.equal(f.providers.catalogDiagnostic(accountId), "HTTP 401");
  assert.equal(JSON.stringify(still401).includes("upstream-secret-body"), false);
});

test("transient catalog failures serve last-known-good models in memory and across restart without leaking across reconnect", async () => {
  const f = fixture({ catalogTimeoutMs: 120 });
  f.openai.modelCatalog = { models: [{ slug: "gpt-6.1-sol", display_name: "GPT 6.1 Sol" }] };
  await f.login();
  const initial = await f.providers.snapshot();
  const accountId = entry(initial).accounts[0]!.accountId;
  assert.deepEqual(entry(initial).models, [{ id: "gpt-6.1-sol", label: "GPT 6.1 Sol" }]);

  for (const failure of [
    () => json({ error: "upstream-503-secret" }, 503),
    () => json({ error: "upstream-429-secret" }, 429),
    () => { throw new Error("ECONNRESET secret-token"); },
    () => new Promise<Response>(() => {}),
  ]) {
    f.tick(300_000);
    f.handle(async request => request.url.includes("/codex/models") ? failure() : null);
    const snap = await f.providers.snapshot();
    assert.equal(entry(snap).connected, true);
    assert.deepEqual(entry(snap).models, [{ id: "gpt-6.1-sol", label: "GPT 6.1 Sol" }]);
    assert.equal(f.providers.catalogDiagnostic(accountId), null);
  }

  // Cold Durable Object restart with empty in-memory cache still falls back to persisted last_catalog_json on transient error.
  const restarted = new CloudProviders(f.deps);
  f.handle(async request => request.url.includes("/codex/models") ? json({ error: "cold-start-502" }, 502) : null);
  const coldFallback = await restarted.snapshot();
  assert.equal(entry(coldFallback).connected, true);
  assert.deepEqual(entry(coldFallback).models, [{ id: "gpt-6.1-sol", label: "GPT 6.1 Sol" }]);

  // Stale fallback is not cached for 5 minutes: the next healthy catalog immediately replaces it.
  f.handle(async request => request.url.includes("/codex/models") ? json({ models: [{ slug: "gpt-6.2-sol", display_name: "GPT 6.2 Sol" }] }) : null);
  assert.deepEqual(entry(await restarted.snapshot()).models, [{ id: "gpt-6.2-sol", label: "GPT 6.2 Sol" }]);

  // Disconnect + reconnect must never inherit prior last_catalog_json.
  await restarted.request({ op: "disconnect", provider: "openai", accountId });
  f.handle(async () => json({ error: "transient-on-brand-new-account" }, 503));
  const brandNew = await restarted.request({ op: "connectApiKey", provider: "openai", apiKey: "brand-new-secret-key" }) as CloudProvidersSnapshot;
  assert.equal(entry(brandNew).connected, true);
  assert.deepEqual(entry(brandNew).models, []);
  const newAccountId = entry(brandNew).accounts[0]!.accountId;
  assert.equal(restarted.catalogDiagnostic(newAccountId), "HTTP 503");
});

test("failed catalogs with no fallback expose safe non-secret diagnostics and clear on recovery", async () => {
  const f = fixture({ catalogTimeoutMs: 120 });
  const cases: Array<[string, () => Promise<Response> | Response]> = [
    ["HTTP 401", () => json({ error: "secret-401-body" }, 401)],
    ["HTTP 503", () => json({ error: "secret-503-body" }, 503)],
    ["unavailable", () => { throw new Error("network secret-token"); }],
    ["timeout", () => new Promise<Response>(() => {})],
    ["invalid catalog", () => new Response("not-json secret-body")],
  ];
  for (const [expected, responder] of cases) {
    f.handle(async () => responder());
    const snap = await f.providers.request({ op: "connectApiKey", provider: "xai", apiKey: `diag-secret-${expected.replace(/\s+/g, "-")}` }) as CloudProvidersSnapshot;
    const accountId = entry(snap, "xai").accounts.at(-1)!.accountId;
    assert.equal(f.providers.catalogDiagnostic(accountId), expected);
    assert.equal(JSON.stringify(snap).includes("secret"), false);
  }
  f.handle(async () => json({ data: [{ id: "grok-recovered" }] }));
  const recovered = await f.providers.snapshot();
  for (const account of entry(recovered, "xai").accounts) {
    assert.equal(f.providers.catalogDiagnostic(account.accountId), null);
    assert.deepEqual(account.models, [{ id: "grok-recovered", label: "grok-recovered" }]);
  }
});

test("a saved provider disconnected during another provider's final async validation cannot escape in the aggregate snapshot", async () => {
  const f = fixture();
  f.handle(async request => json(request.url.includes("openai") ? { data: [{ id: "openai-current" }] } : { data: [{ id: "grok-current" }] }));
  await f.providers.request({ op: "connectApiKey", provider: "xai", apiKey: "aggregate-race-key" });
  await f.providers.request({ op: "connectApiKey", provider: "openai", apiKey: "openai-race-key" });
  f.tick(300_000);
  const entered = deferred<void>(), gate = deferred<void>();
  f.handle(async request => {
    if (request.url.includes("openai")) { entered.resolve(); await gate.promise; return json({ data: [{ id: "openai-current" }] }); }
    return json({ data: [{ id: "grok-current" }] });
  });
  const pending = f.providers.snapshot();
  await entered.promise;
  await f.providers.request({ op: "disconnect", provider: "xai" });
  gate.resolve();
  const result = entry(await pending, "xai");
  assert.equal(result.connected, false);
  assert.deepEqual(result.models, []);
});

test("Cloudflare AI Gateway connects with API token, auto-discovers single account, filters compat catalog, and tests via cf-aig-authorization", async () => {
  const f = fixture();
  const cfAccount = "0f436d2aabf1f872be90b8dd9d5715e6";
  const token = "cf-work-secret-token-9876";
  f.handle(async request => {
    const url = new URL(request.url);
    if (url.hostname === "api.cloudflare.com" && url.pathname === "/client/v4/accounts") {
      assert.equal(request.headers.get("Authorization"), `Bearer ${token}`);
      return json({ success: true, result: [{ id: cfAccount.toUpperCase() }] });
    }
    if (url.hostname === "gateway.ai.cloudflare.com" && url.pathname === `/v1/${cfAccount}/default/compat/models`) {
      assert.equal(request.headers.get("cf-aig-authorization"), `Bearer ${token}`);
      assert.equal(request.headers.get("Authorization"), null);
      return json({
        object: "list",
        data: [
          { id: "workers-ai/neurons" },
          { id: "workers-ai/@cf/openai/gpt-oss-120b" },
          { id: "anthropic/anthropic/claude-opus-4-6" },
          { id: "anthropic/claude-opus-4-6:batch" },
          { id: "anthropic/claude-opus-4-6" },
          { id: "openai/gpt-5.4" },
          { id: "black-forest-labs/flux-3.1-image" },
        ],
      });
    }
    return new Response("not found", { status: 404 });
  });

  // Non-cloudflare provider rejects Cloudflare-specific IDs.
  await assert.rejects(
    () => f.providers.request({ op: "connectApiKey", provider: "openai", apiKey: "openai-key", cloudflareAccountId: cfAccount }),
    CloudProviderRefused,
  );
  // startLogin is not supported for Cloudflare yet.
  await assert.rejects(() => f.providers.request({ op: "startLogin", provider: "cloudflare" }), CloudProviderRefused);

  // Auto-discovers single account and defaults gateway to "default".
  const snap = await f.providers.request({ op: "connectApiKey", provider: "cloudflare", label: "Work CF", apiKey: token }) as CloudProvidersSnapshot;
  assert.equal(JSON.stringify(snap).includes(token), false);
  const cf = entry(snap, "cloudflare");
  assert.equal(cf.connected, true);
  assert.equal(cf.accounts.length, 1);
  assert.equal(cf.accounts[0]!.label, "Work CF");
  assert.equal(cf.accounts[0]!.baseUrl, `https://gateway.ai.cloudflare.com/v1/${cfAccount}/default`);
  const discoveredIds = cf.accounts[0]!.models.map(m => m.id);
  assert.ok(discoveredIds.includes("anthropic/claude-opus-4-6"));
  assert.ok(discoveredIds.includes("openai/gpt-5.4"));
  assert.ok(discoveredIds.includes("workers-ai/@cf/openai/gpt-oss-120b"));
  assert.ok(discoveredIds.includes("workers-ai/@cf/deepseek-ai/deepseek-v4.1-flash-1214"), "fallback supplemental Workers AI models appear even when /ai/models/search is 404/403");
  assert.equal(discoveredIds.includes("workers-ai/neurons"), false);
  assert.equal(discoveredIds.includes("anthropic/anthropic/claude-opus-4-6"), false);
  assert.equal(discoveredIds.includes("anthropic/claude-opus-4-6:batch"), false);
  assert.equal(discoveredIds.includes("black-forest-labs/flux-3.1-image"), false);

  // Resolved provider passes exact gateway baseUrl and apiKey.
  const resolved = await f.providers.resolve("cloudflare", cf.accounts[0]!.accountId);
  assert.deepEqual(resolved, {
    provider: "cloudflare",
    accountId: cf.accounts[0]!.accountId,
    baseUrl: `https://gateway.ai.cloudflare.com/v1/${cfAccount}/default`,
    credential: { kind: "apiKey", apiKey: token },
  });

  // Test endpoint uses cf-aig-authorization against /compat/models.
  assert.deepEqual(await f.providers.request({ op: "test", provider: "cloudflare", accountId: cf.accounts[0]!.accountId }), { ok: true });

  // Explicit account ID + custom gateway ID works without calling /client/v4/accounts.
  const customAccount = "11111111111111111111111111111111";
  f.handle(async request => {
    const url = new URL(request.url);
    assert.notEqual(url.pathname, "/client/v4/accounts");
    if (url.pathname === `/client/v4/accounts/${customAccount}/ai/models/search`) {
      return new Response("forbidden", { status: 403 });
    }
    assert.equal(url.pathname, `/v1/${customAccount}/prod-gw/compat/models`);
    return json({ object: "list", data: [{ id: "anthropic/claude-sonnet-4-6" }] });
  });
  const snap2 = await f.providers.request({
    op: "connectApiKey",
    provider: "cloudflare",
    label: "Explicit CF",
    apiKey: "cf-explicit-token",
    cloudflareAccountId: customAccount,
    cloudflareGatewayId: "prod-gw",
  }) as CloudProvidersSnapshot;
  assert.equal(entry(snap2, "cloudflare").accounts.length, 2);
  assert.equal(entry(snap2, "cloudflare").accounts[1]!.baseUrl, `https://gateway.ai.cloudflare.com/v1/${customAccount}/prod-gw`);
});

test("Cloudflare AI Gateway catalog preserves Gemini, DeepSeek, Grok, and Workers AI alongside large Anthropic/OpenAI catalogs", async () => {
  const f = fixture();
  const cfAccount = "22222222222222222222222222222222";
  const largeCatalog = [
    ...Array.from({ length: 180 }, (_, i) => ({ id: `anthropic/claude-model-${i}` })),
    ...Array.from({ length: 220 }, (_, i) => ({ id: `openai/gpt-model-${i}` })),
    { id: "google-ai-studio/gemini-3-pro" },
    { id: "google-ai-studio/gemini-2.5-flash" },
    { id: "deepseek/deepseek-v4.1-flash" },
    { id: "deepseek/deepseek-r1" },
    { id: "grok/grok-4.7" },
    { id: "workers-ai/@cf/meta/llama-3.3-70b-instruct-fp8-fast" },
  ];
  f.handle(async () => json({ object: "list", data: largeCatalog }));
  const snap = await f.providers.request({
    op: "connectApiKey",
    provider: "cloudflare",
    label: "Large CF",
    apiKey: "cf-large-token",
    cloudflareAccountId: cfAccount,
  }) as CloudProvidersSnapshot;
  const ids = entry(snap, "cloudflare").accounts[0]!.models.map(m => m.id);
  assert.ok(ids.length <= 260, `expected Cloudflare catalog <= 260, got ${ids.length}`);
  assert.ok(ids.includes("google-ai-studio/gemini-3-pro"), "Gemini models must not be crowded out");
  assert.ok(ids.includes("deepseek/deepseek-v4.1-flash"), "DeepSeek models must not be crowded out");
  assert.ok(ids.includes("grok/grok-4.7"), "Grok models must not be crowded out");
  assert.ok(ids.includes("workers-ai/@cf/meta/llama-3.3-70b-instruct-fp8-fast"), "Workers AI models must not be crowded out");
});

test("Cloudflare AI Gateway merges live Workers AI /ai/models/search models and drops deprecated 410 models", async () => {
  const f = fixture();
  const cfAccount = "33333333333333333333333333333333";
  f.handle(async request => {
    const url = new URL(request.url);
    if (url.pathname === `/client/v4/accounts/${cfAccount}/ai/models/search`) {
      assert.equal(url.searchParams.get("task"), "Text Generation");
      return json({
        success: true,
        result: [
          { name: "@cf/deepseek-ai/deepseek-v4.1-flash-1214", properties: [{ property_id: "function_calling", value: "true" }] },
          { name: "@cf/thinkingmachines/inkling-2-small", properties: [{ property_id: "function_calling", value: "true" }] },
          { name: "@cf/zai-org/glm-5.3", properties: [{ property_id: "function_calling", value: "true" }] },
          { name: "@cf/zai-org/glm-5.2", properties: [{ property_id: "planned_deprecation_date", value: "2026-11-20" }] },
          { name: "@cf/deepseek-ai/deepseek-r1-distill-qwen-32b", properties: [{ property_id: "planned_deprecation_date", value: "2026-11-20" }] },
        ],
      });
    }
    return json({
      object: "list",
      data: [
        { id: "workers-ai/@cf/zai-org/glm-5.2" },
        { id: "workers-ai/@cf/deepseek-ai/deepseek-r1-distill-qwen-32b" },
        { id: "anthropic/claude-opus-4-6" },
      ],
    });
  });
  const snap = await f.providers.request({
    op: "connectApiKey",
    provider: "cloudflare",
    label: "Workers AI Live",
    apiKey: "cf-workers-ai-token",
    cloudflareAccountId: cfAccount,
  }) as CloudProvidersSnapshot;
  const ids = entry(snap, "cloudflare").accounts[0]!.models.map(m => m.id);
  assert.ok(ids.includes("workers-ai/@cf/deepseek-ai/deepseek-v4.1-flash-1214"));
  assert.ok(ids.includes("workers-ai/@cf/thinkingmachines/inkling-2-small"));
  assert.ok(ids.includes("workers-ai/@cf/zai-org/glm-5.3"));
  assert.ok(ids.includes("anthropic/claude-opus-4-6"));
  assert.equal(ids.includes("workers-ai/@cf/zai-org/glm-5.2"), false, "deprecated 410 models are dropped");
  assert.equal(ids.includes("workers-ai/@cf/deepseek-ai/deepseek-r1-distill-qwen-32b"), false, "deprecated 410 models are dropped");
});

test("model policy persists per account, normalizes, clears, and enforces account selection", async () => {
  const f = fixture();
  f.handle(async request => {
    if (new URL(request.url).pathname === "/v1/models") return json({ data: [{ id: "gpt-5.4" }, { id: "gpt-5.3-codex" }] });
    return null;
  });
  const connected = await f.providers.request({ op: "connectApiKey", provider: "openai", apiKey: "sk-policy-test" }) as CloudProvidersSnapshot;
  const accountId = entry(connected).accounts[0]!.accountId;
  assert.deepEqual(entry(connected).accounts[0]!.modelPolicy, { allowed: [], forbidden: [] });

  const updated = await f.providers.request({
    op: "setModelPolicy",
    provider: "openai",
    accountId,
    allowed: [" gpt-5.* ", "gpt-5.*", ""],
    forbidden: [" gpt-5.4 "],
  }) as CloudProvidersSnapshot;
  assert.deepEqual(entry(updated).accounts[0]!.modelPolicy, { allowed: ["gpt-5.*"], forbidden: ["gpt-5.4"] });

  const restarted = new CloudProviders(f.deps);
  assert.deepEqual(entry(await restarted.snapshot()).accounts[0]!.modelPolicy, { allowed: ["gpt-5.*"], forbidden: ["gpt-5.4"] });

  const cleared = await restarted.request({ op: "setModelPolicy", provider: "openai", allowed: [], forbidden: [] }) as CloudProvidersSnapshot;
  assert.deepEqual(entry(cleared).accounts[0]!.modelPolicy, { allowed: [], forbidden: [] });

  await assert.rejects(
    restarted.request({ op: "setModelPolicy", provider: "anthropic", accountId, allowed: [] }),
    CloudProviderRefused,
  );
  await restarted.request({ op: "connectApiKey", provider: "openai", apiKey: "sk-policy-test-2" });
  await assert.rejects(
    restarted.request({ op: "setModelPolicy", provider: "openai", allowed: [] }),
    /Choose a specific connected account/,
  );
});

test("existing cloud provider account rows migrate to an empty model policy", async () => {
  const sql = sqlStorage();
  sql.exec(`CREATE TABLE cloud_provider_accounts (
    id TEXT PRIMARY KEY, provider TEXT NOT NULL, generation INTEGER NOT NULL DEFAULT 0,
    sealed TEXT, seal_purpose TEXT NOT NULL, label TEXT NOT NULL, custom_label INTEGER NOT NULL DEFAULT 0,
    auth_kind TEXT NOT NULL, source_key TEXT UNIQUE, app_account TEXT, active INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, default_model_json TEXT, last_catalog_json TEXT)`);
  const id = crypto.randomUUID();
  sql.exec(`INSERT INTO cloud_provider_accounts
    (id, provider, generation, sealed, seal_purpose, label, custom_label, auth_kind, source_key, app_account, active, created_at, updated_at, default_model_json, last_catalog_json)
    VALUES (?, 'openai', 1, NULL, 'legacy-purpose', 'Legacy account', 0, 'apiKey', NULL, NULL, 1, 1, 1, NULL, NULL)`, id);
  const keys = Keyring.legacy("test-cloud-secret-at-least-thirty-two-bytes");
  const store = new CloudProviders({
    sql,
    keys,
    accountId: crypto.randomUUID(),
    fetcher: (async () => { throw new Error("unexpected fetch"); }) as typeof fetch,
    waitUntil: () => {},
  });
  const columns = sql.exec<{ name: string }>("PRAGMA table_info(cloud_provider_accounts)").toArray().map(c => c.name);
  assert.ok(columns.includes("model_policy_json"));
  const snapshot = cloudProvidersSnapshotSchema.parse(await store.snapshot());
  const account = entry(snapshot).accounts.find(a => a.accountId === id)!;
  assert.deepEqual(account.modelPolicy, { allowed: [], forbidden: [] });
});

test("GET provider snapshot serves persisted catalog immediately and refreshes in the background", async () => {
  const f = fixture({ catalogTimeoutMs: 2_000 });
  f.openai.modelCatalog = { models: [{ slug: "gpt-6.1-sol", display_name: "GPT 6.1 Sol" }] };
  await f.login();
  const initial = await f.providers.request({ op: "get" }) as CloudProvidersSnapshot;
  assert.deepEqual(entry(initial).models, [{ id: "gpt-6.1-sol", label: "GPT 6.1 Sol" }]);

  // Cold Durable Object: empty in-memory cache, persisted last_catalog_json available.
  const restarted = new CloudProviders(f.deps);
  const gate = deferred<Response>();
  const entered = deferred<void>();
  f.handle(async request => {
    if (request.url.includes("/codex/models")) { entered.resolve(); return gate.promise; }
    return null;
  });
  const backgroundBefore = f.background.length;
  const started = Date.now();
  const fast = await Promise.race([
    restarted.request({ op: "get" }) as Promise<CloudProvidersSnapshot>,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("GET providers blocked on upstream catalog")), 300)),
  ]);
  assert.ok(Date.now() - started < 300);
  assert.deepEqual(entry(fast).models, [{ id: "gpt-6.1-sol", label: "GPT 6.1 Sol" }]);
  await entered.promise;
  assert.ok(f.background.length > backgroundBefore, "a background refresh was scheduled");
  gate.resolve(json({ models: [{ slug: "gpt-6.2-sol", display_name: "GPT 6.2 Sol" }] }));
  await Promise.all(f.background.slice(backgroundBefore));
  const refreshed = await restarted.request({ op: "get" }) as CloudProvidersSnapshot;
  assert.deepEqual(entry(refreshed).models, [{ id: "gpt-6.2-sol", label: "GPT 6.2 Sol" }]);
});

test("Cloudflare compat and Workers AI catalog requests run in parallel", async () => {
  const cfAccount = "0f436d2aabf1f872be90b8dd9d5715e6";
  const f = fixture({ catalogTimeoutMs: 500 });
  const compatGate = deferred<void>();
  let workersAiStarted = false;
  f.handle(async request => {
    const url = new URL(request.url);
    if (url.pathname === `/v1/${cfAccount}/default/compat/models`) {
      await compatGate.promise;
      return json({ object: "list", data: [{ id: "anthropic/claude-opus-4-6" }] });
    }
    if (url.pathname === `/client/v4/accounts/${cfAccount}/ai/models/search`) {
      workersAiStarted = true;
      compatGate.resolve();
      return json({ success: true, result: [{ name: "@cf/openai/gpt-oss-120b", properties: [] }] });
    }
    return null;
  });
  const snapshot = await f.providers.request({
    op: "connectApiKey",
    provider: "cloudflare",
    apiKey: "cf-parallel-token",
    cloudflareAccountId: cfAccount,
  }) as CloudProvidersSnapshot;
  assert.equal(workersAiStarted, true, "Workers AI catalog request starts before compat catalog resolves");
  const ids = entry(snapshot, "cloudflare").accounts[0]!.models.map(m => m.id);
  assert.ok(ids.includes("anthropic/claude-opus-4-6"));
  assert.ok(ids.includes("workers-ai/@cf/openai/gpt-oss-120b"));
});

test("GET provider snapshot does not block on a failing catalog with no last-known-good and backs off", async () => {
  const f = fixture({ catalogTimeoutMs: 250 });
  const gate = deferred<Response>();
  f.handle(async () => gate.promise);
  const connected = await f.providers.request({ op: "connectApiKey", provider: "xai", apiKey: "failing-catalog-key" }) as CloudProvidersSnapshot;
  assert.equal(entry(connected, "xai").connected, true);
  assert.deepEqual(entry(connected, "xai").models, []);
  const callsBefore = f.calls.length;
  const started = Date.now();
  const fast = await f.providers.request({ op: "get" }) as CloudProvidersSnapshot;
  assert.ok(Date.now() - started < 150, "GET must not block on the known failing catalog");
  assert.deepEqual(entry(fast, "xai").models, []);
  assert.equal(f.calls.length, callsBefore, "backoff suppresses repeated background catalog requests");
});

test("stale GET does not block on OAuth refresh for a near-expiry grant", async () => {
  const f = fixture();
  f.openai.tokenLifetime = 3600;
  f.openai.modelCatalog = { models: [{ slug: "gpt-6.1-sol", display_name: "GPT 6.1 Sol" }] };
  await f.login();
  const initial = await f.providers.snapshot();
  assert.deepEqual(entry(initial).models, [{ id: "gpt-6.1-sol", label: "GPT 6.1 Sol" }]);
  f.tick(59 * 60_000); // Within the 5-minute refresh margin.
  let refreshCalls = 0;
  const gate = deferred<Response>();
  f.handle(async request => {
    if (new URL(request.url).pathname === "/oauth/token") {
      refreshCalls++;
      return (await f.openai.handle(request)) ?? null;
    }
    if (request.url.includes("/codex/models")) return gate.promise;
    return null;
  });
  const started = Date.now();
  const fast = await Promise.race([
    f.providers.request({ op: "get" }) as Promise<CloudProvidersSnapshot>,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("stale GET blocked on OAuth refresh")), 300)),
  ]);
  assert.ok(Date.now() - started < 300);
  assert.equal(refreshCalls, 0, "stale GET must not block on OAuth refresh");
  assert.deepEqual(entry(fast).models, [{ id: "gpt-6.1-sol", label: "GPT 6.1 Sol" }]);
  gate.resolve(json({ models: [{ slug: "gpt-6.2-sol" }] }));
  await Promise.all(f.background);
});
