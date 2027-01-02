import assert from "node:assert/strict";
import test from "node:test";
import { cloudProvidersSnapshotSchema, pi3Entry, pi3HeaderHash, pi3RecordHash, piRuntimeSchema, piModelSchema, type ClientRecord, type CloudProviderTarget } from "@axo/protocol";
import { cloudRuntimeFixture } from "./cloud-runtime-fixture";
import { cloudTargetKey, qualifiedProvider } from "../src/cloud-agent/routing";
import { CloudAgentError, type CloudRuntimeDeps } from "../src/cloud-agent/runtime";
import { CLOUD_PROVIDER_REQUIRED, CLOUD_PROVIDER_SETUP } from "../src/cloud-contracts/host";

const primary: CloudProviderTarget = { provider: "xai", accountId: "00000000-0000-4000-8000-000000000001", model: "grok-test" };
const backup: CloudProviderTarget = { ...primary, accountId: "00000000-0000-4000-8000-000000000002" };
function fixture(overrides?: Partial<CloudRuntimeDeps>) {
  const f = cloudRuntimeFixture(overrides);
  const snapshot = cloudProvidersSnapshotSchema.parse({ providers: [{ id: "xai", label: "xAI", connected: true,
    models: [{ id: primary.model, label: "Grok" }], supportsDeviceLogin: false, supportsOAuthCodeLogin: false, supportsApiKey: true,
    accounts: [primary, backup].map(target => ({ provider: target.provider, accountId: target.accountId, label: target.accountId,
      connected: true, authKind: "apiKey", generation: 1, createdAt: 1, updatedAt: 1, defaultModel: null,
      models: [{ id: target.model, label: "Grok" }] })),
  }], defaultModel: null, defaultSelection: { mode: "auto" }, fallbackPolicy: { enabled: true, primary, fallbacks: [backup] }, cooldowns: [] });
  f.deps.account.cloudProviderRequest = async () => structuredClone(snapshot);
  f.deps.account.resolveCloudProvider = async (provider, accountId) => ({ provider: provider!, accountId: accountId!,
    baseUrl: "https://api.x.ai/v1", credential: { kind: "apiKey", apiKey: accountId! } });
  f.deps.account.recordCloudProviderCooldown = async (target, failure) => {
    snapshot.cooldowns.push({ targetKey: cloudTargetKey(target), ...failure, failedAt: Date.now(), expiresAt: Date.now() + 60_000 });
  };
  const progress: unknown[] = [];
  f.deps.progress = (_id, _slot, value) => { if (value) progress.push(structuredClone(value)); };
  return { ...f, snapshot, progress };
}
const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
const text = (value: string, finish = false) => frame({ choices: [{ index: 0, delta: { content: value }, ...(finish ? { finish_reason: "stop" } : {}) }] });
const tool = (id: string, finish = false) => frame({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id, function: { name: "side_effect", arguments: "{}" } }] }, ...(finish ? { finish_reason: "tool_calls" } : {}) }] });
const sse = (source: string) => new Response(source, { headers: { "Content-Type": "text/event-stream" } });
const done = "data: [DONE]\n\n";

function assistants(f: ReturnType<typeof fixture>, id: string) {
  return f.records.get(id)!.map(r => JSON.parse(r.line).message).filter(m => m?.role === "assistant");
}

test("Auto appears first; explicit session defaults and legacy defaults select account-qualified identities", async () => {
  const f = fixture();
  const models = await f.runtime.models();
  assert.equal(models[0]!.provider, "axo-auto");
  assert.equal(models[0]!.providerLabel, "Auto · Fallback Policy");
  assert.equal(models[1]!.providerLabel, `xAI · ${primary.accountId}`);
  assert.deepEqual(models.slice(1).map(m => m.provider), [qualifiedProvider(primary), qualifiedProvider(backup)]);
  const auto = await f.runtime.create();
  assert.equal(auto.pi!.model!.provider, "axo-auto");
  f.snapshot.defaultSelection = { mode: "pinned", ...backup, thinking: "high" };
  const pinned = await f.runtime.create();
  assert.equal(pinned.pi!.model!.provider, qualifiedProvider(backup));
  assert.equal(pinned.pi!.thinkingLevel, "high");
  f.snapshot.defaultSelection = null;
  f.snapshot.defaultModel = { provider: primary.provider, model: primary.model, thinking: "low" };
  assert.equal((await f.runtime.create()).pi!.model, null, "ambiguous provider-only legacy defaults require an account choice");
  f.snapshot.providers[0]!.accounts = f.snapshot.providers[0]!.accounts.slice(0, 1);
  assert.equal((await f.runtime.create()).pi!.model!.provider, qualifiedProvider(primary));
});

for (const connection of ["connected", "disconnected", "missing"] as const)
  test(`unconfigured Auto distinguishes policy setup from ${connection} provider accounts without dispatch`, async () => {
    const f = fixture();
    f.snapshot.fallbackPolicy = { enabled: true, primary: null, fallbacks: [] };
    if (connection === "missing") f.snapshot.providers[0]!.accounts = [];
    if (connection === "disconnected") for (const account of f.snapshot.providers[0]!.accounts) account.connected = false;
    let resolutions = 0;
    f.deps.account.resolveCloudProvider = async () => { resolutions++; throw new Error("must not resolve or enumerate targets"); };
    const session = await f.runtime.create();
    await assert.rejects(f.runtime.prompt(session.sessionId, "Hello"), (error: unknown) => {
      assert.ok(error instanceof CloudAgentError);
      if (connection === "connected") {
        assert.equal(error.message, "Choose a primary model for Auto in Settings → Providers.");
        assert.notEqual(error.code, CLOUD_PROVIDER_REQUIRED, "do not show the missing-credentials banner");
      } else {
        assert.equal(error.message, CLOUD_PROVIDER_SETUP);
        assert.equal(error.code, CLOUD_PROVIDER_REQUIRED);
      }
      return true;
    });
    assert.equal(resolutions, 0);
    assert.equal(f.runtime.hasWork(), false);
    assert.deepEqual(f.snapshot.cooldowns, []);
    assert.equal(f.background.length, 0);
  });

test("remote model catalog and long labels remain within shared bounds; configured targets beyond display cap remain selectable", async () => {
  const f = fixture();
  const account = f.snapshot.providers[0]!.accounts[0]!;
  account.label = "A".repeat(128);
  account.models = Array.from({ length: 350 }, (_, i) => ({ id: `model-${i}`, label: "M".repeat(256) }));
  const models = await f.runtime.models();
  assert.equal(models.length, 300);
  for (const model of models) piModelSchema.parse(model);
  const session = await f.runtime.create();
  await f.runtime.setModel(session.sessionId, { provider: qualifiedProvider(primary), id: "model-349" });
  assert.equal(f.runtime.snapshot(session.sessionId).pi!.model!.id, "model-349");
  const longId = "m".repeat(256);
  account.models.push({ id: longId, label: longId });
  await f.runtime.setModel(session.sessionId, { provider: qualifiedProvider(primary), id: longId });
  const pi = f.runtime.snapshot(session.sessionId).pi!;
  assert.equal(pi.model!.provider, qualifiedProvider(primary));
  assert.equal(pi.model!.name.length, 128);
  assert.equal(pi.model!.id.length, 256);
});

test("ambiguous legacy provider-only sessions refuse prompts and model changes without cooling or choosing fallbacks", async () => {
  const f = fixture();
  const session = await f.runtime.create();
  const metadata = f.deps.metadata(session.sessionId)!;
  f.deps.update(session.sessionId, { ...metadata, pi: { ...metadata.pi!, model: { provider: "xai", id: primary.model, name: "Legacy Grok" } } });
  await assert.rejects(f.runtime.prompt(session.sessionId, "Do not choose my account"), /Choose a specific cloud provider account/);
  await assert.rejects(f.runtime.setModel(session.sessionId, { provider: "xai", id: primary.model }));
  assert.equal(f.runtime.snapshot(session.sessionId).pi!.model!.provider, "xai");
  assert.equal(f.runtime.hasWork(), false);
  assert.deepEqual(f.snapshot.cooldowns, []);
  assert.equal(f.background.length, 0);
});

test("legacy sessions bind once to an unambiguous account and never substitute a newly added sibling after removal", async t => {
  const f = fixture();
  f.snapshot.fallbackPolicy.enabled = false;
  const accounts = f.snapshot.providers[0]!.accounts;
  f.snapshot.providers[0]!.accounts = [accounts[0]!];
  const session = await f.runtime.create();
  const metadata = f.deps.metadata(session.sessionId)!;
  f.deps.update(session.sessionId, { ...metadata, pi: { ...metadata.pi!, model: { provider: "xai", id: primary.model, name: "Legacy Grok" } } });
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    requests.push(new Headers(init.headers).get("authorization")!);
    return sse(text("Answer", true) + done);
  });
  await f.runtime.prompt(session.sessionId, "First legacy prompt");
  assert.equal(f.runtime.snapshot(session.sessionId).pi!.model!.provider, qualifiedProvider(primary));
  await f.flush();
  f.snapshot.providers[0]!.accounts = accounts;
  await f.runtime.prompt(session.sessionId, "A sibling is now connected");
  await f.flush();
  f.snapshot.providers[0]!.accounts = [accounts[1]!];
  const commandId = crypto.randomUUID();
  await assert.rejects(f.runtime.prompt(session.sessionId, "The original account was removed", commandId), (error: unknown) => {
    assert.ok(error instanceof CloudAgentError);
    assert.equal(error.code, CLOUD_PROVIDER_REQUIRED);
    return true;
  });
  assert.equal(f.sql.exec("SELECT id FROM cloud_prompts WHERE id=?", commandId).toArray().length, 0);
  assert.equal(f.runtime.hasWork(), false);
  assert.deepEqual(requests, [`Bearer ${primary.accountId}`, `Bearer ${primary.accountId}`]);
  assert.equal(f.runtime.snapshot(session.sessionId).pi!.model!.provider, qualifiedProvider(primary));
  const changes = f.records.get(session.sessionId)!.map(record => JSON.parse(record.line)).filter(entry => entry.type === "model_change");
  assert.equal(changes.length, 1);
  assert.equal(changes[0].provider, qualifiedProvider(primary));
  f.snapshot.providers[0]!.accounts = accounts;
  await f.runtime.prompt(session.sessionId, "The original account was removed", commandId);
  await f.flush();
  assert.deepEqual(requests, [primary, primary, primary].map(target => `Bearer ${target.accountId}`), "rejected commands remain reusable after the same account returns");
  assert.deepEqual(f.snapshot.cooldowns, []);
});

test("a connected configured fallback admits a missing pinned account without using its credentials", async t => {
  const f = fixture();
  f.snapshot.defaultSelection = { mode: "pinned", ...primary };
  const session = await f.runtime.create();
  f.snapshot.providers[0]!.accounts = f.snapshot.providers[0]!.accounts.slice(1);
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    requests.push(new Headers(init.headers).get("authorization")!);
    return sse(text("Fallback answer", true) + done);
  });
  await f.runtime.prompt(session.sessionId, "Use only the configured connected fallback");
  await f.flush();
  assert.deepEqual(requests, [`Bearer ${backup.accountId}`]);
  assert.equal(f.runtime.snapshot(session.sessionId).pi!.model!.provider, qualifiedProvider(primary));
  assert.equal(assistants(f, session.sessionId).at(-1).accountId, backup.accountId);
  assert.deepEqual(f.snapshot.cooldowns, []);
});

test("matching migrated pinned default disambiguates and persists a legacy session identity", async t => {
  const f = fixture();
  f.snapshot.fallbackPolicy.enabled = false;
  f.snapshot.defaultSelection = { mode: "pinned", ...backup };
  const session = await f.runtime.create();
  const metadata = f.deps.metadata(session.sessionId)!;
  f.deps.update(session.sessionId, { ...metadata, pi: { ...metadata.pi!, model: { provider: "xai", id: backup.model, name: "Legacy Grok" } } });
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    requests.push(new Headers(init.headers).get("authorization")!);
    return sse(text("Answer", true) + done);
  });
  await f.runtime.prompt(session.sessionId, "Use the migrated explicit default account");
  await f.flush();
  assert.equal(f.runtime.snapshot(session.sessionId).pi!.model!.provider, qualifiedProvider(backup));
  assert.deepEqual(requests, [`Bearer ${backup.accountId}`]);
  assert.deepEqual(f.snapshot.cooldowns, []);
});

test("legacy identity persistence errors are not provider failures and cannot queue work or cool an account", async () => {
  const f = fixture();
  f.snapshot.providers[0]!.accounts = f.snapshot.providers[0]!.accounts.slice(0, 1);
  const session = await f.runtime.create();
  const metadata = f.deps.metadata(session.sessionId)!;
  f.deps.update(session.sessionId, { ...metadata, pi: { ...metadata.pi!, model: { provider: "xai", id: primary.model, name: "Legacy Grok" } } });
  f.deps.update = () => { throw new Error("metadata persistence failed"); };
  await assert.rejects(f.runtime.prompt(session.sessionId, "Do not dispatch"), /metadata persistence failed/);
  assert.equal(f.runtime.hasWork(), false);
  assert.deepEqual(f.snapshot.cooldowns, []);
  assert.equal(f.background.length, 0);
});

test("actual cloud model metadata is strict and cannot overwrite the Auto selection", () => {
  const pi = { model: { provider: "axo-auto", id: "automodel", name: "Auto" }, thinkingLevel: "high", actualModel: {
    provider: primary.provider, accountId: primary.accountId, id: primary.model, accountLabel: "Work", thinking: "high",
  } };
  assert.equal(piRuntimeSchema.parse(pi).model!.provider, "axo-auto");
  for (const extra of [{ credential: "secret" }, { apiKey: "secret" }, { statusCode: 429 }])
    assert.equal(piRuntimeSchema.safeParse({ ...pi, actualModel: { ...pi.actualModel, ...extra } }).success, false);
  assert.equal(piRuntimeSchema.safeParse({ ...pi, actualModel: { ...pi.actualModel, accountId: "not-a-uuid" } }).success, false);
  assert.equal(piRuntimeSchema.safeParse({ ...pi, actualModel: { ...pi.actualModel, provider: "axo-auto" } }).success, false);
  const model = { ...pi.model, thinkingLevels: ["off"], providerLabel: "Auto · Fallback Policy" };
  assert.equal(piModelSchema.parse(model).providerLabel, "Auto · Fallback Policy");
  assert.equal(piModelSchema.safeParse({ ...model, providerLabel: "x".repeat(257) }).success, false);
});

test("failed partial text and tool calls never surface or execute; physical metadata retains Auto selection", async t => {
  const f = fixture();
  const requests: string[] = [];
  let tools = 0;
  f.deps.tools = async () => ({ definitions: [{ name: "side_effect", description: "Write", inputSchema: { type: "object" } }], call: async () => { tools++; return "done"; } });
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    requests.push(new Headers(init.headers).get("authorization")!);
    return requests.length === 1 ? sse(text("discard me") + tool("discard-tool")) : sse(text("Backup answer", true) + done);
  });
  const session = await f.runtime.create();
  await f.runtime.prompt(session.sessionId, "Hello");
  await f.flush();
  assert.deepEqual(requests, [`Bearer ${primary.accountId}`, `Bearer ${backup.accountId}`]);
  assert.equal(tools, 0);
  assert.doesNotMatch(JSON.stringify(f.progress), /discard me|discard-tool/);
  const messages = assistants(f, session.sessionId);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].accountId, backup.accountId);
  assert.equal(messages[0].provider, "xai");
  assert.equal(messages[0].model, backup.model);
  const pi = f.runtime.snapshot(session.sessionId).pi!;
  assert.equal(pi.model!.provider, "axo-auto");
  assert.equal(pi.actualModel!.accountId, backup.accountId);
  assert.equal(f.snapshot.cooldowns[0]!.targetKey, cloudTargetKey(primary));
});

test("completed tool side effects survive failover without replay, and fallback stays sticky", async t => {
  const f = fixture();
  let tools = 0, calls = 0;
  const bodies: any[] = [], accounts: string[] = [];
  f.deps.tools = async () => ({ definitions: [{ name: "side_effect", description: "Write", inputSchema: { type: "object" } }], call: async () => { tools++; return "saved once"; } });
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    accounts.push(new Headers(init.headers).get("authorization")!);
    bodies.push(JSON.parse(init.body as string));
    switch (++calls) {
      case 1: return sse(tool("first", true) + done);
      case 2:
      case 3:
      case 4: return new Response("private upstream token/body", { status: 503 });
      case 5: return sse(tool("second", true) + done);
      default: return sse(text("Finished", true) + done);
    }
  });
  const session = await f.runtime.create();
  await f.runtime.prompt(session.sessionId, "Do work");
  await f.flush();
  assert.equal(tools, 2, "each successfully committed tool call executes once");
  assert.deepEqual(accounts, [primary, primary, primary, primary, backup, backup].map(target => `Bearer ${target.accountId}`));
  assert.ok(bodies[4].messages.some((m: any) => m.role === "tool" && m.tool_call_id === "first" && m.content === "saved once"));
  assert.equal(f.snapshot.cooldowns[0]!.statusCode, 503);
  assert.deepEqual(assistants(f, session.sessionId).map(m => m.accountId), [primary.accountId, backup.accountId, backup.accountId]);
});

test("exhaustion produces one safe error with tried-target summary and last physical identity", async t => {
  const f = fixture();
  t.mock.method(globalThis, "fetch", async () => new Response("secret upstream token/body", { status: 429 }));
  const session = await f.runtime.create();
  await f.runtime.prompt(session.sessionId, "Hello");
  await f.flush();
  const messages = assistants(f, session.sessionId);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].stopReason, "error");
  assert.equal(messages[0].accountId, backup.accountId);
  assert.match(messages[0].errorMessage, /routes exhausted.*Tried.*429.*Tried.*429/);
  assert.doesNotMatch(JSON.stringify(messages), /secret upstream|token\/body/);
});

test("stopping a live stream does not cool or try another account", async t => {
  const f = fixture();
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => { calls++; started(); return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(text("partial"))); } })); });
  const session = await f.runtime.create();
  await f.runtime.prompt(session.sessionId, "Hello");
  await ready;
  await f.runtime.stop(session.sessionId, {}, true);
  await f.flush();
  assert.equal(calls, 1);
  assert.deepEqual(f.snapshot.cooldowns, []);
  assert.equal(assistants(f, session.sessionId).at(-1).stopReason, "aborted");
  assert.doesNotMatch(JSON.stringify(f.progress), /partial/);
});

test("pinned cloud session still completes when connected account catalog transiently fails empty", async t => {
  const f = fixture();
  f.snapshot.defaultSelection = { mode: "pinned", ...primary };
  f.snapshot.fallbackPolicy.enabled = false;
  const session = await f.runtime.create();
  f.snapshot.providers[0]!.accounts[0]!.models = [];
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    requests.push(new Headers(init.headers).get("authorization")!);
    return sse(text("Still works", true) + done);
  });
  await f.runtime.prompt(session.sessionId, "Hello despite empty catalog");
  await f.flush();
  assert.deepEqual(requests, [`Bearer ${primary.accountId}`]);
  assert.equal(assistants(f, session.sessionId).at(-1).stopReason, "stop");
  assert.equal(assistants(f, session.sessionId).at(-1).content[0].text, "Still works");
});

test("Cloudflare AI Gateway session e2e: streams compat reasoning + tool loop and records terminal 402/403 errors", async t => {
  const f = cloudRuntimeFixture();
  const cfAccountId = "00000000-0000-4000-8000-0000000000cf";
  const workersAiTarget: CloudProviderTarget = { provider: "cloudflare", accountId: cfAccountId, model: "workers-ai/@cf/openai/gpt-oss-120b" };
  const geminiTarget: CloudProviderTarget = { provider: "cloudflare", accountId: cfAccountId, model: "google-ai-studio/gemini-4-neon" };
  const snapshot = cloudProvidersSnapshotSchema.parse({
    providers: [{
      id: "cloudflare",
      label: "Cloudflare AI Gateway",
      connected: true,
      models: [
        { id: workersAiTarget.model, label: workersAiTarget.model },
        { id: geminiTarget.model, label: geminiTarget.model },
      ],
      supportsDeviceLogin: false,
      supportsOAuthCodeLogin: false,
      supportsApiKey: true,
      accounts: [{
        provider: "cloudflare",
        accountId: cfAccountId,
        label: "Cloudflare Work",
        connected: true,
        authKind: "apiKey",
        generation: 1,
        createdAt: 1,
        updatedAt: 1,
        defaultModel: null,
        models: [
          { id: workersAiTarget.model, label: workersAiTarget.model },
          { id: geminiTarget.model, label: geminiTarget.model },
        ],
      }],
    }],
    defaultModel: null,
    defaultSelection: { mode: "pinned", ...workersAiTarget, thinking: "low" },
    fallbackPolicy: { enabled: false, primary: workersAiTarget, fallbacks: [] },
    cooldowns: [],
  });
  f.deps.account.cloudProviderRequest = async () => structuredClone(snapshot);
  f.deps.account.resolveCloudProvider = async (provider, accountId) => ({
    provider: provider!,
    accountId: accountId!,
    baseUrl: "https://gateway.ai.cloudflare.com/v1/776b37f0f2474156eb01cf93c764b2e9/default",
    credential: { kind: "apiKey", apiKey: "cfat-e2e-secret" },
  });
  f.deps.account.recordCloudProviderCooldown = async (target, failure) => {
    snapshot.cooldowns.push({ targetKey: cloudTargetKey(target), ...failure, failedAt: Date.now(), expiresAt: Date.now() + 60_000 });
  };
  let toolCalls = 0;
  f.deps.tools = async () => ({
    definitions: [{ name: "side_effect", description: "Test tool", inputSchema: { type: "object", properties: {} } }],
    call: async name => { toolCalls++; return `ran:${name}`; },
  });

  const seenRequests: Array<{ url: string; auth: string | null; cfAuth: string | null; model: string }> = [];
  let turn = 0;
  t.mock.method(globalThis, "fetch", async (url: unknown, init: RequestInit) => {
    const headers = new Headers(init.headers);
    const body = JSON.parse(String(init.body));
    seenRequests.push({ url: String(url), auth: headers.get("authorization"), cfAuth: headers.get("cf-aig-authorization"), model: body.model });
    turn++;
    if (turn === 1) {
      // Workers AI compat stream emitting delta.reasoning + tool call
      return sse(
        frame({ choices: [{ index: 0, delta: { reasoning: "Need tool" } }] }) +
        tool("call_cf_1", true) +
        done,
      );
    }
    if (turn === 2) {
      return sse(text("Cloudflare tool complete!", true) + done);
    }
    return new Response(JSON.stringify({ error: [{ code: 2049, message: "No BYOK key" }] }), { status: 403 });
  });

  // 1. Start a Cloud session, send prompt, verify thinking + tool execution + final text reply.
  const session = await f.runtime.create("CF E2E");
  await f.runtime.prompt(session.sessionId, "Run the tool");
  await f.flush();

  assert.equal(toolCalls, 1);
  assert.equal(seenRequests.length, 2);
  assert.equal(seenRequests[0]!.url, "https://gateway.ai.cloudflare.com/v1/776b37f0f2474156eb01cf93c764b2e9/default/compat/chat/completions");
  assert.equal(seenRequests[0]!.auth, null, "never send Authorization header alongside cf-aig-authorization");
  assert.equal(seenRequests[0]!.cfAuth, "Bearer cfat-e2e-secret");
  assert.equal(seenRequests[0]!.model, workersAiTarget.model);
  const replyMsgs = f.records.get(session.sessionId)!.map(r => JSON.parse(r.line).message).filter(m => m?.role === "assistant");
  assert.equal(replyMsgs[0].content[0].type, "thinking");
  assert.equal(replyMsgs[0].content[0].thinking, "Need tool");
  assert.equal(replyMsgs.at(-1).stopReason, "stop");
  assert.equal(replyMsgs.at(-1).content[0].text, "Cloudflare tool complete!");

  // 2. Switch to an unconfigured BYOK model -> HTTP 403 records a sanitized terminal error on api: "axo-cloud" + cooldown.
  await f.runtime.setModel(session.sessionId, { provider: qualifiedProvider(geminiTarget), id: geminiTarget.model });
  await f.runtime.prompt(session.sessionId, "Try Gemini");
  await f.flush();

  const failed = f.records.get(session.sessionId)!.map(r => JSON.parse(r.line).message).filter(m => m?.role === "assistant").at(-1);
  assert.equal(failed.api, "axo-cloud");
  assert.equal(failed.stopReason, "error");
  assert.match(failed.errorMessage, /provider HTTP 403/);
  assert.equal(failed.errorMessage.includes("cfat-e2e-secret"), false);
  assert.equal(snapshot.cooldowns.length, 1);
  assert.equal(snapshot.cooldowns[0]!.statusCode, 403);
});

test("cooldowns skip Auto routes but explicitly pinned models bypass cooldown and clear it on recovery", async t => {
  const f = fixture();
  const clearCalls: unknown[] = [];
  f.deps.account.cloudProviderRequest = async request => {
    if (request && typeof request === "object" && "op" in request && request.op === "clearCooldowns" && "target" in request && request.target) {
      clearCalls.push(request.target);
      const key = cloudTargetKey(request.target as CloudProviderTarget);
      f.snapshot.cooldowns = f.snapshot.cooldowns.filter(c => c.targetKey !== key);
    }
    return structuredClone(f.snapshot);
  };
  // Put primary on cooldown.
  f.snapshot.cooldowns.push({
    targetKey: cloudTargetKey(primary),
    reason: "provider HTTP 403",
    statusCode: 403,
    failedAt: Date.now(),
    expiresAt: Date.now() + 600_000,
  });

  const dispatched: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const auth = new Headers(init.headers).get("authorization")!;
    dispatched.push(auth);
    return sse(text(`reply from ${auth}`, true) + done);
  });

  // 1. Auto mode respects the cooldown and routes straight to backup.
  const autoSession = await f.runtime.create("Auto Cooldown");
  await f.runtime.prompt(autoSession.sessionId, "Auto prompt");
  await f.flush();
  assert.deepEqual(dispatched, [`Bearer ${backup.accountId}`]);
  assert.equal(f.snapshot.cooldowns.length, 1, "Auto failover leaves primary cooled");

  // 2. Explicitly pinned model bypasses cooldown, succeeds, and clears the stale cooldown.
  f.snapshot.defaultSelection = { mode: "pinned", ...primary };
  const pinnedSession = await f.runtime.create("Pinned Retry");
  await f.runtime.prompt(pinnedSession.sessionId, "Direct retry");
  await f.flush();
  assert.deepEqual(dispatched, [`Bearer ${backup.accountId}`, `Bearer ${primary.accountId}`]);
  assert.equal(assistants(f, pinnedSession.sessionId).at(-1).stopReason, "stop");
  assert.equal(clearCalls.length, 1);
  assert.deepEqual(f.snapshot.cooldowns, [], "successful pinned recovery clears stale cooldown");
});

test("forking a long compacted session to Axo Cloud preserves pi3 ref hashes across 64-record batches and continues with compacted context", async t => {
  const f = fixture();
  // Enforce the exact AxoSessionDO.append pi3RecordHash invariant across all stored records.
  const headers = new Map<string, string>();
  const origCommit = f.deps.transcript.commit;
  f.deps.transcript.commit = async params => {
    const header = params.header ?? headers.get(params.sessionId)!;
    headers.set(params.sessionId, header);
    const headerHash = await pi3HeaderHash(header);
    const stored = f.records.get(params.sessionId) ?? [];
    const byId = new Map<string, string>();
    for (const r of stored) if (r.id) byId.set(r.id, r.hash);
    for (const rec of params.records) {
      const entry = pi3Entry(rec.line)!;
      const expected = await pi3RecordHash(headerHash, rec.line, entry, id => byId.get(id));
      if (expected !== rec.hash) throw new Error("Cloud append refused: conflict");
      if (entry.id) byId.set(entry.id, rec.hash);
    }
    await origCommit(params);
  };

  // Build a 150-record Mac Studio transcript with cross-batch compaction, label, and non-linear parentId refs.
  const sourceHostId = "00000000-0000-4000-8000-0000000000a1";
  const sourceSessionId = "00000000-0000-4000-8000-0000000000b1";
  const sourceRecords: ClientRecord[] = [];
  let prevId: string | null = null;
  for (let i = 1; i <= 150; i++) {
    const id = `e-${i}`;
    let entry: Record<string, unknown>;
    if (i === 120) {
      entry = { type: "compaction", id, parentId: prevId, firstKeptEntryId: "e-10", summary: "Prior Mac Studio work summarized cleanly.", timestamp: "2026-12-24T00:00:00.000Z" };
    } else if (i === 135) {
      entry = { type: "label", id, parentId: prevId, targetId: "e-5", label: "checkpoint", timestamp: "2026-12-24T00:00:00.000Z" };
    } else if (i === 140) {
      entry = { type: "message", id, parentId: "e-30", timestamp: "2026-12-24T00:00:00.000Z", message: { role: "user", content: [{ type: "text", text: "Branching turn" }], timestamp: 1 } };
    } else if (i === 150) {
      entry = { type: "message", id, parentId: prevId, timestamp: "2026-12-24T00:00:00.000Z", message: { role: "user", content: [{ type: "text", text: "Pick up from here on Cloud" }], timestamp: 2 } };
    } else {
      entry = { type: "message", id, parentId: prevId, timestamp: "2026-12-24T00:00:00.000Z", message: { role: i % 2 === 1 ? "user" : "assistant", content: [{ type: "text", text: `Turn ${i}` }], ...(i % 2 === 0 ? { stopReason: "stop" } : {}), timestamp: i } };
    }
    sourceRecords.push({
      cursor: i,
      id,
      format: "pi/3",
      hash: `sha256:${i.toString(16).padStart(64, "0")}`,
      line: JSON.stringify(entry),
    });
    prevId = id;
  }

  let readCalls = 0;
  f.deps.readSource = async (hostId, sessionId, epoch, through) => {
    readCalls++;
    assert.equal(hostId, sourceHostId);
    assert.equal(sessionId, sourceSessionId);
    assert.equal(epoch, 1);
    assert.equal(through, 150);
    return sourceRecords;
  };

  const requestId = "00000000-0000-4000-8000-0000000000f1";
  const forkParams = {
    target: { hostId: f.deps.hostId, hostGeneration: f.deps.hostId },
    sourceHostId,
    sessionId: sourceSessionId,
    epoch: 1,
    head: 150,
    requestId,
  };
  const outcome = await f.runtime.remote("axo.remote.session.fork", forkParams);
  assert.ok("result" in outcome, JSON.stringify(outcome));
  const forked = (outcome.result as { session: { sessionId: string } }).session;
  assert.equal(readCalls, 1, "fork reads the source transcript once");
  assert.equal(f.records.get(forked.sessionId)!.length, 151, "header session_info + all 150 forked records committed");

  // Retry with the same requestId is idempotent.
  const retry = await f.runtime.remote("axo.remote.session.fork", forkParams);
  assert.ok("result" in retry, JSON.stringify(retry));
  assert.equal((retry.result as { session: { sessionId: string } }).session.sessionId, forked.sessionId);

  // Continuing on Cloud includes the compaction summary + post-compaction messages.
  const sentBodies: Array<{ messages: Array<{ role: string; content: string }> }> = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    sentBodies.push(JSON.parse(String(init.body)));
    return sse(text("Continued cleanly on Cloud!", true) + done);
  });
  await f.runtime.prompt(forked.sessionId, "What did we summarize?");
  await f.flush();
  assert.equal(sentBodies.length, 1);
  assert.ok(sentBodies[0]!.messages.some(m => m.content.includes("Prior Mac Studio work summarized cleanly.")));
  assert.ok(sentBodies[0]!.messages.some(m => m.content.includes("Pick up from here on Cloud")));
  assert.equal(assistants(f, forked.sessionId).at(-1).content[0].text, "Continued cleanly on Cloud!");

  // Unsupported agent returns a specific CloudAgentError instead of generic fallback.
  const badAgent = await f.runtime.remote("axo.remote.session.fork", { ...forkParams, requestId: "00000000-0000-4000-8000-0000000000f2", agent: "claude-code" });
  assert.ok("error" in badAgent);
  assert.match(badAgent.error.message, /Pi-compatible cloud harness/);
});

test("cloud agents can exceed the old 25-round tool limit by default and complete cleanly", async t => {
  const f = fixture();
  const targetToolRounds = 40;
  let providerCalls = 0;
  let toolExecutions = 0;
  let contextChecks = 0;
  const origContext = f.deps.context;
  f.deps.context = async (sessionId, commandId) => {
    contextChecks++;
    return origContext(sessionId, commandId);
  };
  f.deps.tools = async () => ({
    definitions: [{ name: "side_effect", description: "Step", inputSchema: { type: "object" } }],
    call: async () => `step-${++toolExecutions}`,
  });
  t.mock.method(globalThis, "fetch", async () => {
    providerCalls++;
    if (providerCalls <= targetToolRounds) {
      return sse(tool(`call_${providerCalls}`, true) + done);
    }
    return sse(text(`Done after ${targetToolRounds} tool rounds`, true) + done);
  });

  const session = await f.runtime.create("Long Cloud Tool Run");
  await f.runtime.prompt(session.sessionId, "Run 40 tool steps");
  await f.flush();

  assert.equal(toolExecutions, targetToolRounds);
  assert.equal(providerCalls, targetToolRounds + 1);
  assert.ok(contextChecks >= targetToolRounds + 2, "context/role guard still runs on delivery and every provider round");
  const msgs = assistants(f, session.sessionId);
  assert.equal(msgs.length, targetToolRounds + 1);
  assert.equal(msgs.at(-1).stopReason, "stop");
  assert.equal(msgs.at(-1).content[0].text, `Done after ${targetToolRounds} tool rounds`);
  assert.deepEqual(f.events, ["started", "completed"]);
  const toolResults = f.records.get(session.sessionId)!
    .map(r => JSON.parse(r.line).message)
    .filter(m => m?.role === "toolResult");
  assert.equal(toolResults.length, targetToolRounds);
  assert.equal(toolResults.at(-1).toolCallId, `call_${targetToolRounds}`);
  assert.equal(toolResults.at(-1).content[0].text, `step-${targetToolRounds}`);
});

test("opt-in maxToolRounds still caps rounds when configured and rejects invalid values", async t => {
  for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => fixture({ maxToolRounds: invalid }), RangeError);
  }
  const f = fixture({ maxToolRounds: 3 });
  let providerCalls = 0;
  let toolExecutions = 0;
  f.deps.tools = async () => ({
    definitions: [{ name: "side_effect", description: "Step", inputSchema: { type: "object" } }],
    call: async () => `step-${++toolExecutions}`,
  });
  t.mock.method(globalThis, "fetch", async () => {
    providerCalls++;
    return sse(tool(`call_${providerCalls}`, true) + done);
  });

  const session = await f.runtime.create("Capped Cloud Run");
  await f.runtime.prompt(session.sessionId, "Keep calling tools");
  await f.flush();

  assert.equal(providerCalls, 3);
  assert.equal(toolExecutions, 3);
  const last = assistants(f, session.sessionId).at(-1);
  assert.equal(last.stopReason, "error");
  assert.match(last.errorMessage, /Reached the 3-round tool limit/);
  assert.deepEqual(f.events, ["started", "failed"]);
});

test("non-forced stop works on turns exceeding 512 records via turnId or seen while rejecting stale prior-turn ids", async t => {
  const f = fixture();
  const session = await f.runtime.create("Very Long Stop Test");

  // Run an initial short turn to record a prior-turn entry ID.
  let phase: "first" | "long" = "first";
  let longRound = 0;
  let reachedPause!: () => void;
  const paused = new Promise<void>(resolve => { reachedPause = resolve; });
  let releaseTool!: () => void;
  const waitTool = new Promise<void>(resolve => { releaseTool = resolve; });

  f.deps.tools = async () => ({
    definitions: [{ name: "side_effect", description: "Step", inputSchema: { type: "object" } }],
    call: async () => {
      if (longRound === 270) {
        reachedPause();
        await waitTool;
      }
      return `ok-${longRound}`;
    },
  });
  t.mock.method(globalThis, "fetch", async () => {
    if (phase === "first") return sse(text("First reply", true) + done);
    longRound++;
    return sse(tool(`long_${longRound}`, true) + done);
  });

  await f.runtime.prompt(session.sessionId, "Turn 1");
  await f.flush();
  const firstTurnRecords = [...f.records.get(session.sessionId)!];
  const staleTurnId = firstTurnRecords.find(r => JSON.parse(r.line).message?.role === "user")!.id!;
  const staleSeenId = firstTurnRecords.at(-1)!.id!;

  // Start Turn 2 which appends >540 records (scrolling Turn 2's prompt entry past the 512-record tail window).
  phase = "long";
  await f.runtime.prompt(session.sessionId, "Turn 2 long run");
  await paused;

  const all = f.records.get(session.sessionId)!;
  assert.ok(all.length > 540, `expected >540 records, got ${all.length}`);
  const activeUserEntry = all.find(r => JSON.parse(r.line).message?.content?.[0]?.text === "Turn 2 long run")!.id!;
  const latestSeen = all.at(-1)!.id!;

  // Stale IDs from Turn 1 must NOT stop Turn 2.
  assert.equal(await f.runtime.stop(session.sessionId, { turnId: staleTurnId }), false);
  assert.equal(await f.runtime.stop(session.sessionId, { seen: staleSeenId }), false);
  assert.equal(await f.runtime.stop(session.sessionId, {}), false);

  // Stopping via latest seen record ID succeeds even though activeUserEntry is >512 records ago.
  assert.equal(await f.runtime.stop(session.sessionId, { seen: latestSeen }), true);
  releaseTool();
  await f.flush();
  assert.equal(assistants(f, session.sessionId).at(-1).stopReason, "aborted");

  // Also verify stopping via turnId alone succeeds past the 512-record tail window.
  longRound = 0;
  let reachedPause2!: () => void;
  const paused2 = new Promise<void>(resolve => { reachedPause2 = resolve; });
  let releaseTool2!: () => void;
  const waitTool2 = new Promise<void>(resolve => { releaseTool2 = resolve; });
  f.deps.tools = async () => ({
    definitions: [{ name: "side_effect", description: "Step", inputSchema: { type: "object" } }],
    call: async () => {
      if (longRound === 270) {
        reachedPause2();
        await waitTool2;
      }
      return `ok2-${longRound}`;
    },
  });
  await f.runtime.prompt(session.sessionId, "Turn 3 long run");
  await paused2;
  const turn3UserEntry = f.records.get(session.sessionId)!
    .find(r => JSON.parse(r.line).message?.content?.[0]?.text === "Turn 3 long run")!.id!;
  assert.notEqual(turn3UserEntry, activeUserEntry);
  assert.equal(await f.runtime.stop(session.sessionId, { turnId: turn3UserEntry }), true);
  releaseTool2();
  await f.flush();
  assert.equal(assistants(f, session.sessionId).at(-1).stopReason, "aborted");
});

test("steering injected during a long (>25-round) tool loop is delivered and completes without hitting a round cap", async t => {
  const f = fixture();
  const session = await f.runtime.create("Steered Long Run");
  let round = 0;
  let steered = false;
  const sentBodies: Array<{ messages: Array<{ role: string; content: string }> }> = [];

  f.deps.tools = async () => ({
    definitions: [{ name: "side_effect", description: "Step", inputSchema: { type: "object" } }],
    call: async () => {
      if (round === 28 && !steered) {
        steered = true;
        await f.runtime.prompt(session.sessionId, "Also include final summary", crypto.randomUUID(), "steer");
      }
      return `tool-${round}`;
    },
  });
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    sentBodies.push(JSON.parse(String(init.body)));
    round++;
    if (round <= 30) {
      return sse(tool(`steered_${round}`, true) + done);
    }
    return sse(text("Finished with steered summary", true) + done);
  });

  await f.runtime.prompt(session.sessionId, "Start long work");
  await f.flush();

  assert.equal(steered, true);
  assert.equal(round, 31);
  // Round 29's request body must contain the steered user prompt injected after round 28's tool call.
  assert.ok(sentBodies[28]!.messages.some(m => m.role === "user" && m.content === "Also include final summary"));
  assert.equal(assistants(f, session.sessionId).at(-1).stopReason, "stop");
  assert.equal(assistants(f, session.sessionId).at(-1).content[0].text, "Finished with steered summary");
});
