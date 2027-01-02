import assert from "node:assert/strict";
import { test } from "node:test";
import { cloudProvidersSnapshotSchema, cloudProviderTargetKey, type CloudProviderTarget } from "@axo/protocol";
import { CloudProviders } from "../src/cloud-providers";
import { Keyring } from "../src/auth/keys";
import { cloudRuntimeFixture } from "./cloud-runtime-fixture";
import { testSessionSecret } from "./harness";

/** Crosses the real SQLite provider store and runtime: not an in-memory cooldown stub. */
test("persisted physical cooldowns survive provider-store restart, skip next turn, and clear immediately", async t => {
  const f = cloudRuntimeFixture();
  const keys = Keyring.parse({ SESSION_SECRET: testSessionSecret })!;
  // Seals must remain bound to the same Axo account through a storage-owner restart.
  const accountId = crypto.randomUUID();
  const deps = { sql: f.sql, keys, accountId, waitUntil: (promise: Promise<unknown>) => { f.background.push(promise); },
    fetcher: (async () => Response.json({ data: [{ id: "grok-test", display_name: "Grok Test" }] })) as typeof fetch };
  let store = new CloudProviders(deps);
  const snapshot = async () => cloudProvidersSnapshotSchema.parse(await store.request({ op: "get" }));
  await store.request({ op: "connectApiKey", provider: "xai", label: "Primary", apiKey: "primary-test-key" });
  await store.request({ op: "connectApiKey", provider: "xai", label: "Backup", apiKey: "backup-test-key" });
  const accounts = (await snapshot()).providers.find(provider => provider.id === "xai")!.accounts;
  const target = (label: string): CloudProviderTarget => ({ provider: "xai", accountId: accounts.find(account => account.label === label)!.accountId, model: "grok-test" });
  const primary = target("Primary"), backup = target("Backup");
  await store.request({ op: "setFallbackPolicy", fallbackPolicy: { enabled: true, primary, fallbacks: [backup] } });
  await store.request({ op: "setDefaultSelection", defaultSelection: { mode: "auto" } });
  f.deps.account.cloudProviderRequest = request => store.request(request);
  f.deps.account.resolveCloudProvider = (provider, id) => store.resolve(provider, id);
  f.deps.account.recordCloudProviderCooldown = (route, failure) => store.recordCooldown(route, failure);
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    requests.push(new Headers(init.headers).get("authorization")!);
    if (requests.length <= 3) return new Response("opaque provider body", { status: 429 });
    return new Response('data: {"choices":[{"index":0,"delta":{"content":"Answered"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { "Content-Type": "text/event-stream" } });
  });
  const session = await f.runtime.create();
  await f.runtime.prompt(session.sessionId, "First turn");
  await f.flush();
  const cooled = (await snapshot()).cooldowns;
  assert.equal(cooled.length, 1);
  assert.equal(cooled[0].targetKey, cloudProviderTargetKey(primary));
  assert.equal(cooled[0].statusCode, 429);
  assert.equal(cooled[0].expiresAt - cooled[0].failedAt, 5000);
  assert.deepEqual(requests, ["Bearer primary-test-key", "Bearer primary-test-key", "Bearer primary-test-key", "Bearer backup-test-key"]);

  store = new CloudProviders(deps);
  assert.deepEqual((await snapshot()).cooldowns, cooled);
  await f.runtime.prompt(session.sessionId, "Second turn after store restart");
  await f.flush();
  assert.deepEqual(requests, ["Bearer primary-test-key", "Bearer primary-test-key", "Bearer primary-test-key", "Bearer backup-test-key", "Bearer backup-test-key"]);
  assert.equal(f.runtime.snapshot(session.sessionId).pi!.actualModel!.accountId, backup.accountId);

  await store.request({ op: "clearCooldowns", target: primary });
  assert.deepEqual((await snapshot()).cooldowns, []);
  await f.runtime.prompt(session.sessionId, "Third turn after explicit clear");
  await f.flush();
  assert.equal(requests.at(-1), "Bearer primary-test-key");
  assert.equal(f.runtime.snapshot(session.sessionId).pi!.actualModel!.accountId, primary.accountId);
  assert.equal(f.runtime.snapshot(session.sessionId).pi!.model!.provider, "axo-auto");
});
