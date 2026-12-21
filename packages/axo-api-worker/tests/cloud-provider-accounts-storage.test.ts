import assert from "node:assert/strict";
import { test } from "node:test";
import {
  cloudProviderTargetKey, cloudProvidersSnapshotSchema,
  type CloudProviderId, type CloudProviderLogin, type CloudProviderTarget, type CloudProvidersSnapshot,
} from "@axo/protocol";
import { requestDeviceCode, type OpenAIGrant } from "@axo/apps";
import { CloudProviders } from "../src/cloud-providers";
import { Keyring } from "../src/auth/keys";
import { FakeOpenAI } from "./fake-openai";
import { sqlStorage } from "./sql-storage";

const OPTIONS = { timeout: 10_000 };
const accounts = (snapshot: CloudProvidersSnapshot, provider: CloudProviderId = "openai") => snapshot.providers.find(p => p.id === provider)!.accounts;
function gate<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
function appGrant(identity: string, accessToken = `access-${identity}`): OpenAIGrant {
  return { kind: "openai", accessToken, refreshToken: `refresh-${identity}`, expiresAt: null,
    email: `${identity}@example.com`, chatgptAccountId: identity, plan: null };
}
function fixture() {
  const sql = sqlStorage();
  const keys = Keyring.legacy("multi-account-storage-private-at-least-thirty-two-bytes");
  const owner = crypto.randomUUID();
  const openai = new FakeOpenAI();
  const apps = new Map<string, OpenAIGrant>();
  const calls: Request[] = [];
  const seals: string[] = [];
  const unseals: string[] = [];
  const background: Promise<unknown>[] = [];
  let now = Date.now();
  let handler: ((request: Request) => Promise<Response | undefined>) | undefined;
  const fetcher = (async (input, init) => {
    const request = new Request(input, init);
    calls.push(request);
    const intercepted = await handler?.(request);
    if (intercepted) return intercepted;
    const oauth = await openai.handle(request);
    if (oauth) return oauth;
    const identity = request.headers.get("authorization") ?? request.headers.get("x-api-key") ?? request.headers.get("x-goog-api-key") ?? "none";
    const id = identity.includes("A-private") ? "model-A" : identity.includes("B-private") ? "model-B" : "model-account";
    return Response.json(request.url.includes("googleapis")
      ? { models: [{ name: `models/${id}`, supportedGenerationMethods: ["generateContent"] }] }
      : { data: [{ id }] });
  }) as typeof fetch;
  const deps = {
    sql, accountId: owner, fetcher, now: () => now,
    keys: {
      seal: (purpose: string, value: unknown) => { seals.push(purpose); return keys.seal(purpose, value); },
      unseal: (purpose: string, sealed: string, maxBytes?: number) => { unseals.push(purpose); return keys.unseal(purpose, sealed, maxBytes); },
    },
    waitUntil: (promise: Promise<unknown>) => { background.push(promise); },
    existingChatGPT: () => [...apps.keys()],
    resolveChatGPT: async (account: string) => apps.get(account) ?? null,
  };
  const store = () => new CloudProviders(deps);
  const add = async (providers: CloudProviders, provider: CloudProviderId, label: string, apiKey = `${label.replace(/\W/g, "-")}-private-key-1234`) => {
    const snapshot = await providers.request({ op: "connectApiKey", provider, label, apiKey }) as CloudProvidersSnapshot;
    return accounts(snapshot, provider).find(a => a.label === label)!;
  };
  const start = async (providers: CloudProviders, label: string) => providers.request({ op: "startLogin", provider: "openai", label }) as Promise<Extract<CloudProviderLogin, { kind: "deviceCode" }>>;
  const finish = async (providers: CloudProviders, flow: Extract<CloudProviderLogin, { kind: "deviceCode" }>, identity: string) => {
    openai.approve(flow.userCode, `${identity}@example.com`, identity);
    now += flow.intervalMs;
    assert.deepEqual(await providers.request({ op: "pollLogin", provider: "openai", flowId: flow.flowId }), { status: "connected" });
    return accounts(await providers.snapshot()).find(a => a.label === identity)!;
  };
  return { sql, keys, owner, openai, apps, calls, seals, unseals, background, deps, store, add, start, finish,
    tick: (ms: number) => { now += ms; }, now: () => now,
    handle: (value: typeof handler) => { handler = value; } };
}
function legacyTables(f: ReturnType<typeof fixture>) {
  f.sql.exec("CREATE TABLE cloud_providers (id TEXT PRIMARY KEY, generation INTEGER NOT NULL DEFAULT 0, sealed TEXT, updated_at INTEGER NOT NULL)");
  f.sql.exec("CREATE TABLE cloud_provider_default (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), model_json TEXT)");
}
async function seedLegacy(f: ReturnType<typeof fixture>, provider: CloudProviderId, credential: unknown | null, generation = 17) {
  const purpose = `axo-cloud-provider-v1\0${f.owner}\0${provider}`;
  const sealed = credential ? await f.keys.seal(purpose, credential) : null;
  f.sql.exec("INSERT INTO cloud_providers (id, generation, sealed, updated_at) VALUES (?, ?, ?, ?)", provider, generation, sealed, f.now() - 5000);
  return { sealed, purpose };
}

test("API-key accounts are additive, independent, account-qualified, redacted and stable across restart", OPTIONS, async () => {
  const f = fixture(), providers = f.store();
  assert.equal((await providers.snapshot()).fallbackPolicy.enabled, false);
  const personal = await f.add(providers, "xai", "Personal");
  const office = await f.add(providers, "xai", "Office");
  assert.notEqual(personal.accountId, office.accountId);
  const snapshot = cloudProvidersSnapshotSchema.parse(await providers.snapshot());
  assert.equal(snapshot.fallbackPolicy.enabled, true);
  assert.equal(accounts(snapshot, "xai").length, 2);
  assert.equal(JSON.stringify(snapshot).includes("private-key"), false);
  assert.equal((await providers.resolve("xai", office.accountId))?.accountId, office.accountId);
  assert.equal((await providers.resolve(undefined, personal.accountId))?.provider, "xai");
  assert.equal(await providers.resolve("google", personal.accountId), null);
  assert.equal(await providers.resolve("xai", crypto.randomUUID()), null);
  assert.equal(await providers.resolve("xai", "not-an-account"), null);
  assert.equal(await providers.resolve("xai"), null, "provider-only routing cannot choose between accounts");
  await assert.rejects(providers.request({ op: "test", provider: "xai" }), /specific/);
  await assert.rejects(providers.request({ op: "disconnect", provider: "xai" }), /specific/);
  await assert.rejects(providers.request({ op: "rename", provider: "google", accountId: office.accountId, label: "Wrong" }));
  await providers.request({ op: "setAccountDefault", provider: "xai", accountId: office.accountId, model: "office-model", thinking: "high" });
  f.tick(1);
  await providers.request({ op: "rename", provider: "xai", accountId: office.accountId, label: "Work" });
  const restarted = f.store();
  const after = accounts(await restarted.snapshot(), "xai");
  const updated = after.find(a => a.accountId === office.accountId)!;
  assert.equal(updated.label, "Work");
  assert.equal(updated.generation, office.generation);
  assert.equal(updated.createdAt, office.createdAt);
  assert.ok(updated.updatedAt > office.updatedAt);
  assert.deepEqual(updated.defaultModel, { model: "office-model", thinking: "high" });
  assert.equal(after.find(a => a.accountId === personal.accountId)!.defaultModel, null);
  await restarted.request({ op: "disconnect", provider: "xai", accountId: office.accountId });
  assert.deepEqual(accounts(await f.store().snapshot(), "xai").map(a => a.accountId), [personal.accountId]);
  assert.equal((await restarted.resolve("xai", personal.accountId))?.credential.kind, "apiKey");
  assert.equal(await restarted.resolve("xai", office.accountId), null);
});

test("legacy migration copies ciphertext losslessly, preserving purpose, generation, timestamps, selection and thinking", OPTIONS, async () => {
  const f = fixture(); legacyTables(f);
  const saved = await seedLegacy(f, "anthropic", { kind: "apiKey", apiKey: "legacy-private-key" }, 29);
  const oldDefault = { provider: "anthropic", model: "legacy-custom", thinking: "xhigh" };
  f.sql.exec("INSERT INTO cloud_provider_default (singleton, model_json) VALUES (1, ?)", JSON.stringify(oldDefault));
  let transactions = 0;
  const providers = new CloudProviders({ ...f.deps, transaction: work => { transactions++; return work(); } });
  assert.equal(f.seals.length, 0, "constructor migration never opens or reseals credentials");
  assert.equal(f.unseals.length, 0);
  const row = f.sql.exec<{ id: string; sealed: string; seal_purpose: string; generation: number; created_at: number }>("SELECT * FROM cloud_provider_accounts").one();
  assert.equal(row.sealed, saved.sealed);
  assert.equal(row.seal_purpose, saved.purpose);
  assert.equal(row.generation, 29);
  assert.equal(row.created_at, f.now() - 5000);
  const snapshot = await providers.snapshot();
  assert.deepEqual(snapshot.defaultModel, oldDefault);
  assert.deepEqual(snapshot.defaultSelection, { mode: "pinned", ...oldDefault, accountId: row.id });
  assert.deepEqual(accounts(snapshot, "anthropic")[0]!.defaultModel, { model: oldDefault.model, thinking: oldDefault.thinking });
  assert.equal((await providers.resolve())?.accountId, row.id);
  assert.ok(f.unseals.every(purpose => purpose === saved.purpose));
  assert.equal(f.seals.length, 0);
  assert.deepEqual((await f.store().snapshot()).defaultSelection, snapshot.defaultSelection);
  assert.equal(f.sql.exec<{ sealed: string }>("SELECT sealed FROM cloud_providers WHERE id = 'anthropic'").one().sealed, saved.sealed, "source bytes remain untouched throughout migration and reads");
  await providers.request({ op: "disconnect", provider: "anthropic", accountId: row.id });
  const after = await f.store().snapshot();
  assert.equal(after.defaultSelection, null);
  assert.equal(after.defaultModel, null);
  assert.equal(accounts(after, "anthropic").length, 0);
  const source = f.sql.exec<{ sealed: string | null; generation: number }>("SELECT * FROM cloud_providers WHERE id = 'anthropic'").one();
  assert.equal(source.sealed, null, "explicit removal erases the rollback runtime's credential copy");
  assert.equal(source.generation, 30);
  assert.equal(transactions, 1, "both credential copies are removed in one production transaction");
});

test("renewing migrated OAuth credentials preserves each original sealing purpose and generation", OPTIONS, async () => {
  for (const provider of ["openai", "anthropic", "xai"] as const) {
    const f = fixture(); legacyTables(f);
    const credential = provider === "openai" ? { ...appGrant("legacy"), expiresAt: f.now() - 1 }
      : { kind: provider, accessToken: "legacy-access", refreshToken: "legacy-refresh", expiresAt: f.now() - 1, accountLabel: "Legacy account" };
    const saved = await seedLegacy(f, provider, credential, 41);
    const providers = f.store();
    assert.deepEqual(f.seals, []);
    f.handle(async () => Response.json({ access_token: `${provider}-renewed-access`, refresh_token: `${provider}-renewed-refresh`, expires_in: 3600 }));
    const resolved = await providers.resolve(provider);
    assert.equal(resolved?.credential.kind, provider);
    assert.equal(resolved?.credential.accessToken, `${provider}-renewed-access`);
    assert.deepEqual(f.seals, [saved.purpose], "actual refresh, not migration, may reseal under the legacy purpose");
    const row = f.sql.exec<{ sealed: string; generation: number; seal_purpose: string }>("SELECT * FROM cloud_provider_accounts").one();
    assert.equal(row.generation, 41);
    assert.equal(row.seal_purpose, saved.purpose);
    assert.notEqual(row.sealed, saved.sealed);
    assert.deepEqual(await f.store().resolve(provider), resolved);
  }
});

test("legacy borrowed-App default waits for linked accounts and migrates once without transferring refresh ownership", OPTIONS, async () => {
  const f = fixture(); legacyTables(f);
  const oldDefault = { provider: "openai" as const, model: "legacy-codex", thinking: "medium" as const };
  f.sql.exec("INSERT INTO cloud_provider_default (singleton, model_json) VALUES (1, ?)", JSON.stringify(oldDefault));
  f.store(); // No App service is ready yet; restart must retain the pending migration.
  f.apps.set("oldest@example.com", appGrant("oldest"));
  f.apps.set("second@example.com", appGrant("second"));
  const providers = f.store(), snapshot = await providers.snapshot();
  const linked = accounts(snapshot);
  assert.equal(linked.length, 2);
  assert.ok(linked.every(a => a.authKind === "appOAuth"));
  const oldest = linked.find(a => a.label === "oldest@example.com")!;
  assert.deepEqual(snapshot.defaultSelection, { mode: "pinned", ...oldDefault, accountId: oldest.accountId });
  assert.equal((await providers.resolve())?.credential.kind, "openai");
  assert.equal(f.seals.length, 0, "borrowed App grants are never duplicated or resealed");
  assert.deepEqual(f.sql.exec<{ sealed: string | null }>("SELECT sealed FROM cloud_provider_accounts").toArray().map(r => r.sealed), [null, null]);
  await providers.request({ op: "setDefaultSelection", defaultSelection: { mode: "auto" } });
  assert.deepEqual((await f.store().snapshot()).defaultSelection, { mode: "auto" }, "restart must not reapply the legacy selection");
  await providers.request({ op: "disconnect", provider: "openai", accountId: oldest.accountId });
  assert.equal(f.apps.size, 2);
  assert.equal(f.openai.revoked.length, 0);
  assert.deepEqual(accounts(await f.store().snapshot()).map(a => a.label), ["second@example.com"]);
});

test("clearing a deferred legacy App default before App synchronization cannot resurrect it", OPTIONS, async () => {
  const f = fixture(); legacyTables(f);
  f.sql.exec("INSERT INTO cloud_provider_default (singleton, model_json) VALUES (1, ?)", JSON.stringify({ provider: "openai", model: "old-model", thinking: "high" }));
  const providers = f.store();
  await providers.request({ op: "setDefaultSelection", defaultSelection: null });
  f.apps.set("later@example.com", appGrant("later"));
  const snapshot = await f.store().snapshot();
  assert.equal(accounts(snapshot).length, 1);
  assert.equal(snapshot.defaultSelection, null);
  assert.equal(snapshot.defaultModel, null);
  assert.equal(accounts(snapshot)[0]!.defaultModel, null);
});

test("a legacy explicit OpenAI opt-out suppresses App reuse without erasing App credentials or native accounts", OPTIONS, async () => {
  const f = fixture(); legacyTables(f);
  await seedLegacy(f, "openai", null, 12);
  f.apps.set("one@example.com", appGrant("one"));
  f.apps.set("two@example.com", appGrant("two"));
  const providers = f.store();
  assert.deepEqual(accounts(await providers.snapshot()), []);
  assert.equal(await providers.resolve("openai"), null);
  const native = await f.add(providers, "openai", "Explicit API");
  assert.deepEqual(accounts(await f.store().snapshot()).map(a => a.accountId), [native.accountId]);
  assert.equal(f.apps.size, 2);
  assert.equal(f.seals.length, 1, "only the explicitly added API account is sealed");
});

test("removing a migrated native OpenAI account does not create a new global App opt-out", OPTIONS, async () => {
  const f = fixture(); legacyTables(f);
  await seedLegacy(f, "openai", { kind: "apiKey", apiKey: "migrated-native-key" }, 7);
  const providers = f.store();
  const native = accounts(await providers.snapshot())[0]!;
  await providers.request({ op: "disconnect", provider: "openai", accountId: native.accountId });
  assert.equal(f.sql.exec<{ sealed: string | null }>("SELECT sealed FROM cloud_providers WHERE id = 'openai'").one().sealed, null);
  f.apps.set("later@example.com", appGrant("later"));
  const linked = accounts(await f.store().snapshot());
  assert.equal(linked.length, 1);
  assert.equal(linked[0]!.authKind, "appOAuth");
  assert.equal(linked[0]!.label, "later@example.com");
  assert.equal(await providers.resolve("openai", native.accountId), null);
});

test("legacy in-progress device flows retain their exact seal purpose and generation through migration", OPTIONS, async () => {
  const f = fixture(); legacyTables(f);
  await seedLegacy(f, "openai", null, 9);
  f.sql.exec(`CREATE TABLE cloud_provider_flows (id TEXT PRIMARY KEY, provider TEXT NOT NULL, generation INTEGER NOT NULL,
    sealed TEXT NOT NULL, expires_at INTEGER NOT NULL, next_poll INTEGER NOT NULL, interval_ms INTEGER NOT NULL, status TEXT NOT NULL)`);
  const device = await requestDeviceCode(f.deps.fetcher);
  const flowId = crypto.randomUUID();
  const purpose = `axo-cloud-provider-v1\0${f.owner}\0openai\0flow\0${flowId}`;
  const sealed = await f.keys.seal(purpose, { kind: "openai", ...device });
  f.sql.exec("INSERT INTO cloud_provider_flows VALUES (?, 'openai', 9, ?, ?, ?, 5000, 'pending')", flowId, sealed, f.now() + 60_000, f.now());
  const providers = f.store();
  assert.equal(f.seals.length, 0);
  f.openai.approve(device.userCode, "legacy@example.com", "legacy-account");
  assert.deepEqual(await providers.request({ op: "pollLogin", provider: "openai", flowId }), { status: "connected" });
  assert.ok(f.unseals.includes(purpose));
  const account = accounts(await providers.snapshot())[0]!;
  assert.equal(account.generation, 10);
  assert.equal(account.label, "legacy@example.com");
  assert.equal((await providers.resolve("openai", account.accountId))?.credential.kind, "openai");
  await assert.rejects(providers.request({ op: "pollLogin", provider: "openai", flowId }));
});

test("same-provider OAuth flows are independent, can finish out of order and preserve custom labels", OPTIONS, async () => {
  const f = fixture(), providers = f.store();
  const one = await f.start(providers, "One");
  const two = await f.start(providers, "Two");
  const second = await f.finish(providers, two, "Two");
  const first = await f.finish(providers, one, "One");
  assert.notEqual(first.accountId, second.accountId);
  assert.equal(accounts(await providers.snapshot()).length, 2);
  const a = await providers.resolve("openai", first.accountId);
  const b = await providers.resolve("openai", second.accountId);
  assert.equal(a?.credential.kind === "openai" && a.credential.chatgptAccountId, "One");
  assert.equal(b?.credential.kind === "openai" && b.credential.chatgptAccountId, "Two");
  const third = await f.start(providers, "Three");
  await providers.request({ op: "disconnect", provider: "openai", accountId: first.accountId });
  const thirdAccount = await f.finish(providers, third, "Three");
  assert.ok(thirdAccount.connected);
  assert.equal((await providers.resolve("openai", second.accountId))?.accountId, second.accountId);
});

test("disconnecting a pending account invalidates only its flow, including an in-flight token exchange", OPTIONS, async () => {
  const f = fixture(), providers = f.store();
  const one = await f.start(providers, "One"), two = await f.start(providers, "Two");
  f.openai.approve(one.userCode, "one@example.com", "One");
  f.tick(one.intervalMs);
  const entered = gate(), release = gate();
  f.handle(async request => {
    if (!request.url.endsWith("/oauth/token")) return undefined;
    entered.resolve(); await release.promise;
    return Response.json({ access_token: "late-access", refresh_token: "late-refresh", expires_in: 3600 });
  });
  const pending = providers.request({ op: "pollLogin", provider: "openai", flowId: one.flowId });
  await entered.promise;
  const row = f.sql.exec<{ account_id: string }>("SELECT account_id FROM cloud_provider_flows WHERE id = ?", one.flowId).one();
  await providers.request({ op: "disconnect", provider: "openai", accountId: row.account_id });
  release.resolve();
  await assert.rejects(pending);
  f.handle(undefined);
  await f.finish(providers, two, "Two");
  assert.deepEqual(accounts(await f.store().snapshot()).map(a => a.label), ["Two"]);
});

test("per-account refresh is single-flight, preserves generation and cannot resurrect a removed account", OPTIONS, async () => {
  const f = fixture(), providers = f.store();
  const a = await f.finish(providers, await f.start(providers, "A"), "A");
  const b = await f.finish(providers, await f.start(providers, "B"), "B");
  f.tick(59 * 60_000);
  const before = f.calls.length;
  const resolved = await Promise.all(Array.from({ length: 10 }, () => providers.resolve("openai", a.accountId)));
  assert.ok(resolved.every(r => r?.accountId === a.accountId));
  assert.equal(f.calls.slice(before).filter(r => r.url.endsWith("/oauth/token")).length, 1);
  assert.equal(accounts(await providers.snapshot()).find(r => r.accountId === a.accountId)!.generation, a.generation);
  f.tick(59 * 60_000);
  const entered = gate(), release = gate();
  f.handle(async request => {
    if (!request.url.endsWith("/oauth/token")) return undefined;
    entered.resolve(); await release.promise;
    return Response.json({ access_token: "removed-access", refresh_token: "removed-refresh", expires_in: 3600 });
  });
  const pending = providers.resolve("openai", a.accountId);
  await entered.promise;
  // Disconnect returns a snapshot; keep B's grant out of the refresh margin during this race.
  const currentB = f.sql.exec<{ sealed: string; seal_purpose: string }>("SELECT * FROM cloud_provider_accounts WHERE id = ?", b.accountId).one();
  const grantB = await f.keys.unseal(currentB.seal_purpose, currentB.sealed) as OpenAIGrant;
  const sealedB = await f.keys.seal(currentB.seal_purpose, { ...grantB, expiresAt: f.now() + 3_600_000 });
  f.sql.exec("UPDATE cloud_provider_accounts SET sealed = ? WHERE id = ?", sealedB, b.accountId);
  await providers.request({ op: "disconnect", provider: "openai", accountId: a.accountId });
  release.resolve();
  assert.equal(await pending, null);
  f.handle(undefined);
  assert.equal(await f.store().resolve("openai", a.accountId), null);
  assert.equal((await providers.resolve("openai", b.accountId))?.accountId, b.accountId);
});

test("a late unseal cannot spend a refresh token already rotated by another request", OPTIONS, async () => {
  const f = fixture(), providers = f.store();
  const account = await f.finish(providers, await f.start(providers, "A"), "A");
  f.tick(59 * 60_000);
  const entered = gate(), release = gate();
  const original = f.deps.keys.unseal;
  let held = false;
  f.deps.keys.unseal = async (...args) => {
    const value = await original(...args);
    if (!held) { held = true; entered.resolve(); await release.promise; }
    return value;
  };
  const late = providers.resolve("openai", account.accountId);
  await entered.promise;
  const before = f.calls.length;
  const current = await providers.resolve("openai", account.accountId);
  assert.equal(current?.accountId, account.accountId);
  release.resolve();
  assert.equal(await late, null);
  assert.equal(f.calls.slice(before).filter(r => r.url.endsWith("/oauth/token")).length, 1);
  assert.deepEqual(await providers.resolve("openai", account.accountId), current);
});

test("a failed refresh affects only its own account and does not overwrite explicit selection", OPTIONS, async () => {
  const f = fixture(), providers = f.store();
  const a = await f.finish(providers, await f.start(providers, "A"), "A");
  const b = await f.add(providers, "openai", "B");
  const target: CloudProviderTarget = { provider: "openai", accountId: a.accountId, model: "explicit-model", thinking: "high" };
  await providers.request({ op: "setDefaultSelection", defaultSelection: { mode: "pinned", ...target } });
  f.tick(59 * 60_000);
  f.handle(async request => request.url.endsWith("/oauth/token") ? Response.json({ error: "private-provider-body" }, { status: 401 }) : undefined);
  assert.equal(await providers.resolve("openai", a.accountId), null);
  assert.equal((await providers.resolve("openai", b.accountId))?.credential.kind, "apiKey");
  const snapshot = await f.store().snapshot();
  assert.deepEqual(snapshot.defaultSelection, { mode: "pinned", ...target });
  assert.equal(accounts(snapshot).find(row => row.accountId === a.accountId)!.connected, false);
  assert.equal(JSON.stringify(snapshot).includes("private-provider-body"), false);
});

test("authenticated catalogs are account-specific, single-flight and cached without leaking credential identities", OPTIONS, async () => {
  const f = fixture(), providers = f.store();
  // xAI avoids FakeOpenAI's intentionally fixed public API catalog.
  const a = await f.add(providers, "xai", "A"), b = await f.add(providers, "xai", "B");
  const before = f.calls.length;
  const snapshots = await Promise.all(Array.from({ length: 8 }, () => providers.snapshot()));
  assert.equal(f.calls.length, before);
  const entry = accounts(snapshots[0]!, "xai");
  assert.notDeepEqual(entry.find(r => r.accountId === a.accountId)!.models, entry.find(r => r.accountId === b.accountId)!.models);
  f.tick(300_000);
  const entered = gate(), release = gate();
  let requests = 0;
  f.handle(async request => {
    requests++;
    if (request.headers.get("authorization") === "Bearer A-private-key-1234") { entered.resolve(); await release.promise; }
    return Response.json({ data: [{ id: request.headers.get("authorization")?.includes("A-private") ? "A-model" : "B-model" }] });
  });
  const reads = Array.from({ length: 10 }, () => providers.snapshot());
  await entered.promise;
  release.resolve();
  const results = await Promise.all(reads);
  assert.equal(requests, 2, "one catalog request per account, not per concurrent snapshot");
  for (const snapshot of results) {
    assert.equal(accounts(snapshot, "xai").find(r => r.accountId === a.accountId)!.models[0]!.id, "A-model");
    assert.equal(accounts(snapshot, "xai").find(r => r.accountId === b.accountId)!.models[0]!.id, "B-model");
  }
  results[0]!.providers.find(p => p.id === "xai")!.accounts[0]!.models[0]!.id = "client-mutation";
  assert.equal(accounts(await providers.snapshot(), "xai")[0]!.models[0]!.id, "A-model");
});

test("an in-flight removed account catalog cannot enter a snapshot or cache, while its sibling remains usable", OPTIONS, async () => {
  const f = fixture(), providers = f.store();
  const a = await f.add(providers, "xai", "A"), b = await f.add(providers, "xai", "B");
  f.tick(300_000);
  const entered = gate(), release = gate();
  f.handle(async request => {
    if (request.headers.get("authorization")?.includes("A-private")) { entered.resolve(); await release.promise; return Response.json({ data: [{ id: "removed-catalog" }] }); }
    return Response.json({ data: [{ id: "sibling-catalog" }] });
  });
  const pending = providers.snapshot();
  await entered.promise;
  await providers.request({ op: "disconnect", provider: "xai", accountId: a.accountId });
  release.resolve();
  const snapshot = await pending;
  assert.deepEqual(accounts(snapshot, "xai").map(r => r.accountId), [b.accountId]);
  assert.equal(JSON.stringify(snapshot).includes("removed-catalog"), false);
  assert.equal(accounts(await providers.snapshot(), "xai")[0]!.models[0]!.id, "sibling-catalog");
});

test("each borrowed App account keeps independent identity and rejects a catalog from an older grant", OPTIONS, async () => {
  const f = fixture();
  f.apps.set("one@example.com", appGrant("one"));
  f.apps.set("two@example.com", appGrant("two"));
  f.handle(async request => Response.json({ models: [{ slug: request.headers.get("authorization")?.includes("one") ? "one-model" : "two-model" }] }));
  const providers = f.store(), initial = accounts(await providers.snapshot());
  const one = initial.find(a => a.label === "one@example.com")!, two = initial.find(a => a.label === "two@example.com")!;
  assert.equal(one.models[0]!.id, "one-model"); assert.equal(two.models[0]!.id, "two-model");
  f.tick(300_000);
  const entered = gate(), release = gate();
  f.handle(async request => {
    if (request.headers.get("authorization") === "Bearer access-one") { entered.resolve(); await release.promise; return Response.json({ models: [{ slug: "old-one-model" }] }); }
    return Response.json({ models: [{ slug: "current-model" }] });
  });
  const pending = providers.snapshot();
  await entered.promise;
  f.apps.set("one@example.com", appGrant("one", "replacement-access"));
  assert.equal(accounts(await providers.snapshot()).find(a => a.accountId === one.accountId)!.models[0]!.id, "current-model");
  release.resolve();
  const stale = accounts(await pending).find(a => a.accountId === one.accountId)!;
  assert.equal(stale.connected, false);
  assert.deepEqual(stale.models, []);
  assert.equal(accounts(await providers.snapshot()).find(a => a.accountId === two.accountId)!.models[0]!.id, "current-model");
  assert.equal(f.seals.length, 0);
});

test("final aggregate validation rechecks all account generations after another account yields", OPTIONS, async () => {
  const f = fixture(), initial = f.store();
  const native = await f.add(initial, "xai", "Native");
  f.apps.set("borrowed@example.com", appGrant("borrowed"));
  f.handle(async request => Response.json(request.url.includes("/codex/") ? { models: [{ slug: "borrowed-model" }] } : { data: [{ id: "native-model" }] }));
  const entered = gate(), release = gate();
  let resolves = 0;
  const providers = new CloudProviders({ ...f.deps, resolveChatGPT: async account => {
    if (++resolves === 3) { entered.resolve(); await release.promise; }
    return f.apps.get(account) ?? null;
  } });
  const pending = providers.snapshot();
  await entered.promise;
  await initial.request({ op: "disconnect", provider: "xai", accountId: native.accountId });
  release.resolve();
  const snapshot = await pending;
  assert.deepEqual(accounts(snapshot, "xai"), []);
  assert.equal(snapshot.providers.find(p => p.id === "xai")!.connected, false);
  assert.deepEqual(snapshot.providers.find(p => p.id === "xai")!.models, []);
});

test("policy validation rechecks every account after asynchronous target resolution", OPTIONS, async () => {
  const f = fixture(), providers = f.store();
  const a = await f.add(providers, "xai", "A"), b = await f.add(providers, "xai", "B");
  const primary: CloudProviderTarget = { provider: "xai", accountId: a.accountId, model: "first" };
  const fallback: CloudProviderTarget = { provider: "xai", accountId: b.accountId, model: "second" };
  const entered = gate(), release = gate();
  const original = f.deps.keys.unseal;
  let held = false;
  f.deps.keys.unseal = async (...args) => {
    if (!held && args[0].endsWith(b.accountId)) { held = true; entered.resolve(); await release.promise; }
    return original(...args);
  };
  const pending = providers.request({ op: "setFallbackPolicy", fallbackPolicy: { enabled: true, primary, fallbacks: [fallback] } });
  const rejected = assert.rejects(pending, /Connect/);
  await entered.promise;
  await providers.request({ op: "disconnect", provider: "xai", accountId: a.accountId });
  release.resolve();
  await rejected;
  assert.equal((await providers.snapshot()).fallbackPolicy.primary, null);
});

test("defaults, explicit policy, cooldown duration/minimum, expiry and scoped clears survive restart", OPTIONS, async () => {
  const f = fixture(), providers = f.store();
  const a = await f.add(providers, "xai", "A"), b = await f.add(providers, "xai", "B");
  const primary: CloudProviderTarget = { provider: "xai", accountId: a.accountId, model: "primary", thinking: "low" };
  const fallback: CloudProviderTarget = { provider: "xai", accountId: b.accountId, model: "fallback" };
  await providers.recordCooldown(primary, { reason: "rate_limit", statusCode: 429 });
  assert.equal((await providers.snapshot()).cooldowns[0]!.expiresAt - f.now(), 300_000);
  await providers.request({ op: "clearCooldowns" });
  const policy = { enabled: false, primary, fallbacks: [fallback], thinking: "high" as const, cooldownMs: 2000 };
  await providers.request({ op: "setFallbackPolicy", fallbackPolicy: policy });
  await providers.request({ op: "setDefaultSelection", defaultSelection: { mode: "pinned", ...primary } });
  const restarted = f.store();
  const initial = await restarted.snapshot();
  assert.deepEqual(initial.fallbackPolicy, policy);
  assert.deepEqual(initial.defaultSelection, { mode: "pinned", ...primary });
  assert.equal((await restarted.resolve())?.accountId, a.accountId);
  await restarted.recordCooldown(primary, { reason: "authentication", statusCode: 401 });
  await restarted.recordCooldown(fallback, { reason: "unavailable", statusCode: 503 });
  let snapshot = await f.store().snapshot();
  assert.equal(snapshot.cooldowns.find(c => c.targetKey === cloudProviderTargetKey(primary))!.expiresAt - f.now(), 900_000);
  assert.equal(snapshot.cooldowns.find(c => c.targetKey === cloudProviderTargetKey(fallback))!.expiresAt - f.now(), 2000);
  await restarted.request({ op: "clearCooldowns", target: { ...primary, thinking: "xhigh" } });
  snapshot = await restarted.snapshot();
  assert.deepEqual(snapshot.cooldowns.map(c => c.targetKey), [cloudProviderTargetKey(fallback)]);
  f.tick(2000);
  assert.deepEqual((await restarted.snapshot()).cooldowns, []);
  await restarted.recordCooldown({ ...primary, model: "one" }, { reason: "auth", statusCode: 403 });
  await restarted.recordCooldown({ ...primary, model: "two" }, { reason: "auth", statusCode: 403 });
  await restarted.recordCooldown(fallback, { reason: "unavailable" });
  assert.deepEqual(await restarted.request({ op: "test", provider: "xai", accountId: a.accountId }), { ok: true });
  assert.deepEqual((await restarted.snapshot()).cooldowns.map(c => c.targetKey), [cloudProviderTargetKey(fallback)]);
  await restarted.request({ op: "setDefaultSelection", defaultSelection: { mode: "auto" } });
  assert.deepEqual((await f.store().snapshot()).defaultSelection, { mode: "auto" });
  await restarted.request({ op: "disconnect", provider: "xai", accountId: b.accountId });
  assert.deepEqual((await restarted.snapshot()).fallbackPolicy.fallbacks, []);
  assert.deepEqual((await restarted.snapshot()).cooldowns, []);
  await restarted.recordCooldown(fallback, { reason: "late_failure" });
  assert.deepEqual((await restarted.snapshot()).cooldowns, [], "removed accounts cannot receive late cooldown records");
  assert.equal((await f.store().snapshot()).fallbackPolicy.enabled, false, "explicit disabled policy stays disabled");
});

test("cross-owner ciphertext fails closed and per-account model tests never reveal provider response bodies", OPTIONS, async () => {
  const f = fixture(), providers = f.store();
  const a = await f.add(providers, "xai", "A");
  const other = new CloudProviders({ ...f.deps, accountId: crypto.randomUUID() });
  assert.equal(await other.resolve("xai", a.accountId), null);
  assert.equal(accounts(await other.snapshot(), "xai")[0]!.connected, false);
  f.handle(async () => Response.json({ error: "A-private-key-1234" }, { status: 401 }));
  await assert.rejects(providers.request({ op: "test", provider: "xai", accountId: a.accountId }), error => !String(error).includes("private-key"));
  assert.equal(accounts(await providers.snapshot(), "xai")[0]!.connected, true);
});
