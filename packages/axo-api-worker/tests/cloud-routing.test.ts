import assert from "node:assert/strict";
import test from "node:test";
import { cloudProvidersSnapshotSchema, type CloudProviderTarget } from "@axo/protocol";
import { AUTO_MODEL, CloudRunRouter, CloudRoutesExhausted, cloudRouteChain, cloudTargetKey, qualifiedProvider, safeCloudFailure, targetUnavailable, type CloudRouteFailure } from "../src/cloud-agent/routing";
import type { CloudAssistantMessage } from "../src/cloud-agent/providers";
import type { ResolvedCloudProvider } from "../src/cloud-contracts/types";

const targets: CloudProviderTarget[] = ["anthropic", "xai", "openai", "google"].map((provider, i) => ({
  provider: provider as CloudProviderTarget["provider"], accountId: `00000000-0000-4000-8000-00000000000${i}`, model: `model-${i}`,
}));
function snapshot() {
  return cloudProvidersSnapshotSchema.parse({
    providers: targets.map(target => ({ id: target.provider, label: target.provider, connected: true,
      supportsDeviceLogin: false, supportsOAuthCodeLogin: false, supportsApiKey: true, models: [],
      accounts: [{ ...target, model: undefined, label: target.provider, connected: true, authKind: "apiKey", defaultModel: null,
        generation: 1, createdAt: 1, updatedAt: 1, models: [{ id: target.model, label: target.model }] }].map(({ model: _, ...a }) => a),
    })), defaultModel: null, defaultSelection: { mode: "auto" },
    fallbackPolicy: { enabled: true, primary: targets[0], fallbacks: targets.slice(1), thinking: "high" }, cooldowns: [],
  });
}
const message = (stopReason: CloudAssistantMessage["stopReason"] = "stop", statusCode?: number): CloudAssistantMessage => ({
  role: "assistant", content: [{ type: "text", text: stopReason === "stop" ? "Answer" : "failed partial" }],
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 }, timestamp: 1,
  provider: "ignored", model: "ignored", stopReason, ...(statusCode ? { statusCode } : {}),
});
function fixture() {
  const state = snapshot(), controller = new AbortController();
  const resolved: string[] = [], cooled: { target: CloudProviderTarget; failure: CloudRouteFailure }[] = [], cleared: CloudProviderTarget[] = [];
  const account = {
    async resolveCloudProvider(provider?: CloudProviderTarget["provider"], accountId?: string): Promise<ResolvedCloudProvider | null> {
      const target = targets.find(t => t.provider === provider && t.accountId === accountId)!;
      resolved.push(cloudTargetKey(target));
      return { provider: target.provider, accountId: target.accountId, baseUrl: "https://example.com", credential: { kind: "apiKey" as const, apiKey: "secret" } };
    },
    async recordCloudProviderCooldown(target: CloudProviderTarget, failure: CloudRouteFailure) {
      cooled.push({ target, failure });
      state.cooldowns.push({ targetKey: cloudTargetKey(target), ...failure, failedAt: Date.now(), expiresAt: Date.now() + 60_000 });
    },
    async clearCloudProviderCooldown(target: CloudProviderTarget) {
      cleared.push(target);
      const key = cloudTargetKey(target);
      state.cooldowns = state.cooldowns.filter(c => c.targetKey !== key);
    },
  };
  const router = () => new CloudRunRouter(cloudRouteChain(state, AUTO_MODEL), account, async () => state, controller.signal);
  return { state, controller, resolved, cooled, cleared, account, router };
}

test("explicit Auto and pinned chains preserve order and deduplicate physical targets ignoring thinking", () => {
  const f = fixture();
  f.state.fallbackPolicy.fallbacks.push({ ...targets[0]!, thinking: "low" }, targets[1]!);
  assert.deepEqual(cloudRouteChain(f.state, AUTO_MODEL).map(cloudTargetKey), targets.map(cloudTargetKey));
  const pinned = { provider: qualifiedProvider(targets[2]!), id: targets[2]!.model };
  assert.deepEqual(cloudRouteChain(f.state, pinned).map(cloudTargetKey), [targets[2], targets[1], targets[3], targets[0]].map(t => cloudTargetKey(t!)));
  f.state.fallbackPolicy.enabled = false;
  assert.deepEqual(cloudRouteChain(f.state, pinned).map(cloudTargetKey), [cloudTargetKey(targets[2]!)]);
  assert.deepEqual(cloudRouteChain(f.state, AUTO_MODEL).map(cloudTargetKey), [cloudTargetKey(targets[0]!)]);
});

test("legacy provider-only routes require an unambiguous account or matching explicit migrated default", () => {
  const f = fixture();
  const account = f.state.providers[0]!.accounts[0]!;
  f.state.providers[0]!.accounts.push({ ...account, accountId: crypto.randomUUID() });
  const legacy = { provider: targets[0]!.provider, id: targets[0]!.model };
  assert.deepEqual(cloudRouteChain(f.state, legacy), [], "configured fallbacks do not authorize an ambiguous legacy identity");
  f.state.defaultSelection = { mode: "pinned", ...targets[0]! };
  assert.equal(cloudTargetKey(cloudRouteChain(f.state, legacy)[0]!), cloudTargetKey(targets[0]!));
  f.state.providers[0]!.accounts[0]!.connected = false;
  assert.equal(cloudTargetKey(cloudRouteChain(f.state, legacy)[0]!), cloudTargetKey(targets[0]!), "a removed/disconnected explicit default never selects its sole remaining sibling");
  f.state.defaultSelection.model = "another-model";
  f.state.providers[0]!.accounts[0]!.connected = true;
  assert.deepEqual(cloudRouteChain(f.state, legacy), [], "a default for another model does not disambiguate this selection");
});

test("unconfigured Auto never silently enumerates the model catalog", () => {
  const f = fixture();
  f.state.fallbackPolicy = { enabled: false, primary: null, fallbacks: [] };
  assert.deepEqual(cloudRouteChain(f.state, AUTO_MODEL), []);
});

for (const status of [400, 401, 403, 404, 408, 429, 500, 502, 503, 504, 529])
  test(`every provider HTTP ${status} advances and persists only safe status data`, async () => {
    const f = fixture();
    let calls = 0;
    const result = await f.router().complete(async () => ++calls === 1 ? message("error", status) : message());
    assert.equal(result.accountId, targets[1]!.accountId);
    assert.equal(result.provider, targets[1]!.provider);
    assert.equal(result.model, targets[1]!.model);
    assert.deepEqual(f.cooled[0]!.failure, { reason: `provider HTTP ${status}`, statusCode: status });
    assert.equal(calls, 2);
  });

test("opaque SDK exceptions, provider-local aborts and malformed streams exhaust each target once", async () => {
  const f = fixture(), router = f.router();
  let calls = 0;
  await assert.rejects(router.complete(async () => {
    calls++;
    if (calls === 1) throw new Error("secret token upstream body");
    if (calls === 2) return message("aborted");
    if (calls === 3) throw { status: 503, body: "secret" };
    return message("error");
  }), (error: unknown) => {
    assert.ok(error instanceof CloudRoutesExhausted);
    assert.equal(error.lastTarget?.accountId, targets[3]!.accountId);
    assert.equal(error.attempts.length, 4);
    for (const target of targets) assert.ok(error.message.includes(cloudTargetKey(target)));
    assert.match(error.message, /503/);
    assert.doesNotMatch(error.message, /secret|token|upstream body/);
    return true;
  });
  assert.equal(new Set(f.resolved).size, 4);
  assert.equal(f.cooled.length, 4);
  await assert.rejects(router.complete(async () => { throw new Error("never"); }), CloudRoutesExhausted);
  assert.equal(calls, 4);
});

test("missing models, disconnected accounts and cooldowns are skipped; expiry is honored", async () => {
  const f = fixture();
  f.state.providers[0]!.accounts[0]!.connected = false;
  f.state.providers[1]!.accounts[0]!.models = [];
  f.state.cooldowns.push({ targetKey: cloudTargetKey(targets[2]!), reason: "rate limited", failedAt: Date.now(), expiresAt: Date.now() + 1000 });
  f.state.cooldowns.push({ targetKey: cloudTargetKey(targets[3]!), reason: "expired", failedAt: 1, expiresAt: 2 });
  await f.router().complete(async () => message());
  assert.deepEqual(f.resolved, [cloudTargetKey(targets[3]!)]);
  assert.equal(f.cooled.length, 0);
});

test("a successful fallback stays sticky for tool loops, then only advances after its own error", async () => {
  const f = fixture(), router = f.router();
  const dispatched: string[] = [];
  const complete = (failed: boolean) => router.complete(async target => { dispatched.push(cloudTargetKey(target)); return message(failed ? "error" : "toolUse"); });
  let calls = 0;
  await router.complete(async target => { dispatched.push(cloudTargetKey(target)); return message(++calls === 1 ? "error" : "toolUse"); });
  await complete(false);
  let failed = false;
  await router.complete(async target => { dispatched.push(cloudTargetKey(target)); if (!failed) { failed = true; return message("error"); } return message(); });
  assert.deepEqual(dispatched, [targets[0], targets[1], targets[1], targets[1], targets[2]].map(t => cloudTargetKey(t!)));
  assert.equal(f.cooled.length, 2);
});

test("sticky tool-loop route ignores sibling cooldown/catalog failure but resolves fresh disconnection", async () => {
  const f = fixture();
  let catalogFailed = false, snapshots = 0;
  const router = new CloudRunRouter(cloudRouteChain(f.state, AUTO_MODEL), f.account, async () => {
    snapshots++;
    if (catalogFailed) throw new Error("catalog temporarily unavailable");
    return f.state;
  }, f.controller.signal);
  await router.complete(async () => message("toolUse"));
  catalogFailed = true;
  f.state.cooldowns.push({ targetKey: cloudTargetKey(targets[0]!), reason: "another run failed", failedAt: Date.now(), expiresAt: Date.now() + 60_000 });
  assert.equal((await router.complete(async () => message("toolUse"))).accountId, targets[0]!.accountId);
  assert.equal(snapshots, 1, "catalog availability is not a dependency of a successful route");
  assert.equal(f.resolved.length, 2, "credentials and disconnection still resolve every dispatch");
  const resolve = f.account.resolveCloudProvider;
  f.account.resolveCloudProvider = async (provider, accountId) => accountId === targets[0]!.accountId ? null : resolve(provider, accountId);
  catalogFailed = false;
  assert.equal((await router.complete(async () => message())).accountId, targets[1]!.accountId);
  assert.equal(f.cooled.length, 0, "disconnect is skipped, not cooled");
});

test("cooldowns survive a new router/run and a cleared cooldown restores primary", async () => {
  const f = fixture();
  let calls = 0;
  await f.router().complete(async () => ++calls === 1 ? message("error", 429) : message());
  assert.equal((await f.router().complete(async () => message())).provider, targets[1]!.provider);
  f.state.cooldowns = [];
  assert.equal((await f.router().complete(async () => message())).provider, targets[0]!.provider);
});

for (const when of ["before", "during", "returned-error", "resolution"])
  test(`user cancellation ${when} never cools or advances`, async () => {
    const f = fixture();
    if (when === "before") f.controller.abort();
    if (when === "resolution") {
      const resolve = f.account.resolveCloudProvider;
      f.account.resolveCloudProvider = async (...args) => { const result = await resolve(...args); f.controller.abort(); return result; };
    }
    await assert.rejects(f.router().complete(async () => {
      f.controller.abort();
      if (when === "returned-error") return message("error", 429);
      throw new Error("SDK failure racing user cancellation");
    }));
    assert.equal(f.cooled.length, 0);
    assert.ok(f.resolved.length <= 1);
  });

test("missing pinned account remains an explicit skipped route, rather than selecting another account", async () => {
  const f = fixture();
  const selected = { provider: qualifiedProvider(targets[0]!), id: targets[0]!.model };
  f.state.providers[0]!.accounts = [];
  const chain = cloudRouteChain(f.state, selected);
  assert.equal(cloudTargetKey(chain[0]!), cloudTargetKey(targets[0]!));
  const router = new CloudRunRouter(chain, f.account, async () => f.state, f.controller.signal);
  assert.equal((await router.complete(async () => message())).accountId, targets[1]!.accountId);
  assert.equal(f.cooled.length, 0);
});

test("session metadata errors and mismatched credential identities stop without cooling or failover", async () => {
  const f = fixture();
  let dispatched = false;
  await assert.rejects(f.router().complete(async () => { dispatched = true; return message(); }, () => { throw new Error("session storage failed"); }), /session storage failed/);
  assert.equal(dispatched, false);
  assert.equal(f.cooled.length, 0);
  const resolve = f.account.resolveCloudProvider;
  f.account.resolveCloudProvider = async (...args) => ({ ...(await resolve(...args))!, accountId: targets[1]!.accountId });
  await assert.rejects(f.router().complete(async () => { dispatched = true; return message(); }), /different account identity/);
  assert.equal(dispatched, false);
  assert.equal(f.cooled.length, 0);
});

test("status extraction cannot reflect messages, headers, malformed codes or throwing accessors", () => {
  for (const error of [null, "secret", { statusCode: "429" }, { status: 999 }, { statusCode: NaN }, { get statusCode() { throw new Error("secret"); } }])
    assert.deepEqual(safeCloudFailure(error), { reason: "provider completion failed" });
  assert.deepEqual(safeCloudFailure({ status: 401, message: "secret" }), { reason: "provider HTTP 401", statusCode: 401 });
});

test("explicitly pinned target is still attempted when connected account has transiently empty catalog", async () => {
  const f = fixture();
  const pinnedTarget = targets[2]!;
  f.state.providers[2]!.accounts[0]!.models = [];
  const chain = cloudRouteChain(f.state, { provider: qualifiedProvider(pinnedTarget), id: pinnedTarget.model });
  const router = new CloudRunRouter(chain, f.account, async () => f.state, f.controller.signal, { pinned: true });
  const result = await router.complete(async () => message());
  assert.equal(result.accountId, pinnedTarget.accountId);
  assert.equal(result.model, pinnedTarget.model);
  assert.deepEqual(f.resolved, [cloudTargetKey(pinnedTarget)]);
  assert.equal(f.cooled.length, 0);
});

test("explicitly pinned target bypasses cooldowns and clears on recovery, while honoring disconnection, non-empty catalog mismatch and fallback cooldowns", async () => {
  const pinnedTarget = targets[2]!;

  // Non-empty catalog that excludes the pinned model still skips as model unavailable.
  const f1 = fixture();
  f1.state.providers[2]!.accounts[0]!.models = [{ id: "different-model", label: "Different" }];
  const chain1 = cloudRouteChain(f1.state, { provider: qualifiedProvider(pinnedTarget), id: pinnedTarget.model });
  const result1 = await new CloudRunRouter(chain1, f1.account, async () => f1.state, f1.controller.signal, { pinned: true }).complete(async () => message());
  assert.notEqual(result1.accountId, pinnedTarget.accountId);
  assert.equal(f1.resolved.includes(cloudTargetKey(pinnedTarget)), false);

  // Disconnected pinned account still skips without dispatch.
  const f1b = fixture();
  f1b.state.providers[2]!.accounts[0]!.connected = false;
  const chain1b = cloudRouteChain(f1b.state, { provider: qualifiedProvider(pinnedTarget), id: pinnedTarget.model });
  const result1b = await new CloudRunRouter(chain1b, f1b.account, async () => f1b.state, f1b.controller.signal, { pinned: true }).complete(async () => message());
  assert.notEqual(result1b.accountId, pinnedTarget.accountId);
  assert.equal(f1b.resolved.includes(cloudTargetKey(pinnedTarget)), false);

  // Explicitly pinned primary target bypasses active cooldown (including with empty catalog) and clears it on recovery.
  const f2 = fixture();
  f2.state.providers[2]!.accounts[0]!.models = [];
  f2.state.cooldowns.push({ targetKey: cloudTargetKey(pinnedTarget), reason: "provider HTTP 429", statusCode: 429, failedAt: Date.now(), expiresAt: Date.now() + 60_000 });
  const chain2 = cloudRouteChain(f2.state, { provider: qualifiedProvider(pinnedTarget), id: pinnedTarget.model });
  const result2 = await new CloudRunRouter(chain2, f2.account, async () => f2.state, f2.controller.signal, { pinned: true }).complete(async () => message());
  assert.equal(result2.accountId, pinnedTarget.accountId);
  assert.deepEqual(f2.resolved, [cloudTargetKey(pinnedTarget)]);
  assert.equal(f2.cleared.length, 1);
  assert.equal(f2.cleared[0]!.accountId, pinnedTarget.accountId);
  assert.deepEqual(f2.state.cooldowns, []);

  // Non-pinned (Auto) route still honors active cooldowns without dispatching to the cooled target.
  const f2b = fixture();
  f2b.state.cooldowns.push({ targetKey: cloudTargetKey(targets[0]!), reason: "provider HTTP 429", statusCode: 429, failedAt: Date.now(), expiresAt: Date.now() + 60_000 });
  const result2b = await f2b.router().complete(async () => message());
  assert.equal(result2b.accountId, targets[1]!.accountId);
  assert.equal(f2b.resolved.includes(cloudTargetKey(targets[0]!)), false);
  assert.equal(f2b.cleared.length, 0);

  // If the pinned empty-catalog attempt actually returns HTTP 400, it cools and falls back cleanly, honoring cooldowns on fallback routes.
  const f3 = fixture();
  f3.state.providers[2]!.accounts[0]!.models = [];
  const chain3 = cloudRouteChain(f3.state, { provider: qualifiedProvider(pinnedTarget), id: pinnedTarget.model });
  const firstFallback = chain3[1]!;
  f3.state.cooldowns.push({ targetKey: cloudTargetKey(firstFallback), reason: "provider HTTP 503", statusCode: 503, failedAt: Date.now(), expiresAt: Date.now() + 60_000 });
  let calls = 0;
  const result3 = await new CloudRunRouter(chain3, f3.account, async () => f3.state, f3.controller.signal, { pinned: true }).complete(async () => ++calls === 1 ? message("error", 400) : message());
  assert.equal(calls, 2);
  assert.equal(f3.cooled[0]!.target.accountId, pinnedTarget.accountId);
  assert.equal(f3.cooled[0]!.failure.statusCode, 400);
  assert.equal(f3.resolved.includes(cloudTargetKey(firstFallback)), false);
  assert.equal(result3.accountId, chain3[2]!.accountId);
});

test("model policy filters auto/fallback chains, blocks explicit disallowed selections, and targetUnavailable reports policy", () => {
  const anthropicId = "00000000-0000-4000-8000-000000000010";
  const openaiId = "00000000-0000-4000-8000-000000000011";
  const snapshot = cloudProvidersSnapshotSchema.parse({
    providers: [
      {
        id: "anthropic", label: "Anthropic", connected: true, supportsDeviceLogin: false, supportsOAuthCodeLogin: false, supportsApiKey: true,
        models: [{ id: "claude-opus-4-6", label: "opus" }, { id: "claude-sonnet-4-6", label: "sonnet" }],
        accounts: [{
          provider: "anthropic", accountId: anthropicId, label: "Anthropic", connected: true, authKind: "apiKey", defaultModel: null,
          modelPolicy: { allowed: ["claude-*"], forbidden: ["claude-opus-4-6"] },
          generation: 1, createdAt: 1, updatedAt: 1,
          models: [{ id: "claude-opus-4-6", label: "opus" }, { id: "claude-sonnet-4-6", label: "sonnet" }],
        }],
      },
      {
        id: "openai", label: "OpenAI", connected: true, supportsDeviceLogin: true, supportsOAuthCodeLogin: false, supportsApiKey: true,
        models: [{ id: "gpt-5.4", label: "gpt" }],
        accounts: [{
          provider: "openai", accountId: openaiId, label: "OpenAI", connected: true, authKind: "apiKey", defaultModel: null,
          modelPolicy: { allowed: [], forbidden: ["gpt-5.4"] },
          generation: 1, createdAt: 1, updatedAt: 1,
          models: [{ id: "gpt-5.4", label: "gpt" }],
        }],
      },
    ],
    defaultModel: null,
    defaultSelection: { mode: "auto" },
    fallbackPolicy: {
      enabled: true,
      primary: { provider: "anthropic", accountId: anthropicId, model: "claude-opus-4-6" },
      fallbacks: [
        { provider: "openai", accountId: openaiId, model: "gpt-5.4" },
        { provider: "anthropic", accountId: anthropicId, model: "claude-sonnet-4-6" },
      ],
    },
    cooldowns: [],
  });
  assert.deepEqual(cloudRouteChain(snapshot, AUTO_MODEL).map(t => `${t.provider}/${t.model}`), ["anthropic/claude-sonnet-4-6"]);
  assert.deepEqual(cloudRouteChain(snapshot, { provider: "anthropic", id: "claude-opus-4-6" }), []);
  assert.equal(
    targetUnavailable(snapshot, { provider: "anthropic", accountId: anthropicId, model: "claude-opus-4-6" }),
    "model not allowed by policy (forbidden)",
  );
  assert.equal(
    targetUnavailable(snapshot, { provider: "openai", accountId: openaiId, model: "gpt-5.4" }),
    "model not allowed by policy (forbidden)",
  );
  assert.equal(
    targetUnavailable(snapshot, { provider: "anthropic", accountId: anthropicId, model: "claude-sonnet-4-6" }),
    null,
  );
});
