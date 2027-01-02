import assert from "node:assert/strict";
import test from "node:test";
import { cloudProvidersSnapshotSchema } from "@axo/protocol";
import { CloudAgentRuntime } from "../src/cloud-agent/runtime";
import { cloudMcpCall, type CloudCaller } from "../src/cloud-agent/mcp";
import { cloudRuntimeFixture as fixture } from "./cloud-runtime-fixture";

type CallResult = {
  isError?: boolean;
  structuredContent?: Record<string, any>;
  content?: Array<{ type: string; text: string }>;
};

async function callRaw(
  runtime: CloudAgentRuntime,
  name: string,
  args: Record<string, unknown>,
  caller?: CloudCaller,
): Promise<CallResult> {
  const outcome = await cloudMcpCall(
    runtime,
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    undefined,
    () => true,
    undefined,
    caller,
  );
  assert.ok("result" in outcome, JSON.stringify(outcome));
  return (outcome.result as any).response.result as CallResult;
}

async function call(
  runtime: CloudAgentRuntime,
  name: string,
  args: Record<string, unknown>,
  caller?: CloudCaller,
): Promise<Record<string, any>> {
  const reply = await callRaw(runtime, name, args, caller);
  assert.notEqual(reply.isError, true, JSON.stringify(reply));
  return reply.structuredContent!;
}

async function callError(
  runtime: CloudAgentRuntime,
  name: string,
  args: Record<string, unknown>,
  caller?: CloudCaller,
): Promise<Record<string, any>> {
  const reply = await callRaw(runtime, name, args, caller);
  assert.equal(reply.isError, true, JSON.stringify(reply));
  return reply.structuredContent!;
}

function connectProvider(f: ReturnType<typeof fixture>) {
  const accountId = crypto.randomUUID();
  const models = [{ id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" }];
  const now = Date.now();
  f.deps.account.cloudProviderRequest = async () => cloudProvidersSnapshotSchema.parse({
    providers: [{
      id: "anthropic",
      label: "Anthropic",
      connected: true,
      supportsDeviceLogin: false,
      supportsOAuthCodeLogin: true,
      supportsApiKey: true,
      models,
      accounts: [{
        provider: "anthropic",
        accountId,
        label: "Test",
        authKind: "apiKey",
        connected: true,
        generation: 1,
        createdAt: now,
        updatedAt: now,
        models,
        defaultModel: { model: "claude-sonnet-4-6", thinking: "off" },
      }],
    }],
    defaultModel: null,
  });
  return accountId;
}

function prepareFiring(f: ReturnType<typeof fixture>) {
  connectProvider(f);
  // Do not call the external model provider while inspecting timer delivery.
  (f.runtime as any).run = async () => "completed";
}

const callerFor = (f: ReturnType<typeof fixture>, sessionId: string): CloudCaller => ({
  hostId: f.hostId,
  sessionId,
});

test("cloud timers schedule, inspect, list, cancel, validate and isolate owners", async () => {
  const f = fixture();
  const a = await f.runtime.create("Timer A");
  const b = await f.runtime.create("Timer B");
  const ownerA = callerFor(f, a.sessionId);
  const ownerB = callerFor(f, b.sessionId);

  const created = await call(f.runtime, "timers_create_after", {
    text: "secret timer payload",
    delayMs: 60_000,
    target: "self",
    delivery: "steer",
    idempotencyKey: "timer-key-0001",
    metadata: { label: "Check CI", tag: "x" },
  }, ownerA);
  const timer = created.timer;
  assert.equal(timer.kind, "after");
  assert.equal(timer.status, "scheduled");
  assert.equal(timer.target, a.sessionId);
  assert.equal(timer.delivery, "steer");
  assert.equal(timer.delayMs, 60_000);
  assert.equal(timer.firedCount, 0);
  assert.equal(timer.durable, true);
  assert.equal(timer.text, undefined);
  assert.deepEqual(timer.metadata, { label: "Check CI", tag: "x" });
  assert.ok(timer.id);
  assert.ok(timer.createdAt);
  assert.ok(timer.nextFireAt);

  const repeated = await call(f.runtime, "timers_create_after", {
    text: "secret timer payload",
    delayMs: 60_000,
    target: "self",
    delivery: "steer",
    idempotencyKey: "timer-key-0001",
    metadata: { label: "Check CI", tag: "x" },
  }, ownerA);
  assert.equal(repeated.timer.id, timer.id);
  const conflict = await callError(f.runtime, "timers_create_after", {
    text: "different payload",
    delayMs: 60_000,
    target: "self",
    delivery: "steer",
    idempotencyKey: "timer-key-0001",
  }, ownerA);
  assert.equal(conflict.error.code, "idempotency_conflict");

  assert.equal((await call(f.runtime, "timers_list", {}, ownerA)).timers.length, 1);
  assert.equal((await call(f.runtime, "timers_list", {}, ownerB)).timers.length, 0);
  assert.equal((await call(f.runtime, "timers_list", { target: a.sessionId }, ownerB)).timers.length, 0);
  assert.equal((await callError(f.runtime, "timers_get", { timerId: timer.id }, ownerB)).error.code, "unknown_timer");
  assert.equal((await callError(f.runtime, "timers_cancel", { timerId: timer.id }, ownerB)).error.code, "unknown_timer");

  const fetched = await call(f.runtime, "timers_get", { timerId: timer.id }, ownerA);
  assert.equal(fetched.timer.id, timer.id);
  assert.equal(fetched.timer.text, undefined);

  const cancelled = await call(f.runtime, "timers_cancel", { timerId: timer.id }, ownerA);
  assert.deepEqual(cancelled, { timerId: timer.id, cancelled: true, retired: true });
  assert.equal((await call(f.runtime, "timers_list", {}, ownerA)).timers.length, 0);
  const retired = await call(f.runtime, "timers_list", { includeRetired: true }, ownerA);
  assert.equal(retired.timers.length, 1);
  assert.equal(retired.timers[0].status, "cancelled");
  assert.ok(retired.timers[0].retiredAt);
  assert.equal((await call(f.runtime, "timers_get", { timerId: timer.id }, ownerA)).timer.status, "cancelled");
  assert.deepEqual(await call(f.runtime, "timers_cancel", { timerId: timer.id }, ownerA), {
    timerId: timer.id, cancelled: true, retired: true,
  });

  assert.equal((await callError(f.runtime, "timers_create_after", { text: "x", delayMs: 0 }, ownerA)).error.code, "invalid_delay");
  assert.equal((await callError(f.runtime, "timers_create_interval", { text: "x", intervalMs: 999 }, ownerA)).error.code, "invalid_interval");
  assert.equal((await callError(f.runtime, "timers_create_interval", { text: "x", intervalMs: 1_000, maxFirings: 0 }, ownerA)).error.code, "invalid_argument");
  assert.equal((await callError(f.runtime, "timers_create_after", { text: "  ", delayMs: 1 }, ownerA)).error.code, "invalid_argument");
  assert.equal((await callError(f.runtime, "timers_create_after", { text: "x", delayMs: 1, bogus: true }, ownerA)).error.code, "invalid_argument");
  assert.equal((await callError(f.runtime, "timers_create_after", { text: "x", delayMs: 1, target: crypto.randomUUID() }, ownerA)).error.code, "target_unavailable");
  assert.equal((await callError(f.runtime, "timers_create_after", { text: "x", delayMs: 1, target: "self" })).error.code, "invalid_argument");
  assert.equal((await callError(f.runtime, "timers_create_after", { text: "x", delayMs: 1, target: "not-a-session" }, ownerA)).error.code, "invalid_argument");

  const init = await cloudMcpCall(f.runtime, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  assert.ok("result" in init);
  const capabilities = (init.result as any).response.result.capabilities;
  assert.equal(capabilities.extensions["dev.leostera.mcp/timers"].durable, true);
});

test("one-shot timers fire once through the prompt path with timer origin and idempotent request id", async () => {
  const f = fixture();
  prepareFiring(f);
  const session = await f.runtime.create("Timer target");
  const owner = callerFor(f, session.sessionId);
  const created = await call(f.runtime, "timers_create_after", {
    text: "Fire once",
    delayMs: 1,
    target: "self",
    delivery: "followUp",
    metadata: { label: "Release check" },
  }, owner);
  const timer = created.timer;
  const due = Date.parse(timer.nextFireAt);

  await f.runtime.runDueTimers(due);
  await f.flush();
  const after = await call(f.runtime, "timers_get", { timerId: timer.id }, owner);
  assert.equal(after.timer.status, "completed");
  assert.equal(after.timer.firedCount, 1);
  assert.ok(after.timer.retiredAt);
  assert.equal(after.timer.nextFireAt, undefined);

  const prompts = f.sql.exec<{ id: string; delivery: string; state: string }>(
    "SELECT id, delivery, state FROM cloud_prompts WHERE session_id=?", session.sessionId,
  ).toArray();
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0]!.id, `timer:${timer.id}:1`);
  assert.equal(prompts[0]!.delivery, "followUp");
  assert.equal(prompts[0]!.state, "completed");

  const entries = (await f.runtime.transcripts.records(session.sessionId)).map(record => JSON.parse(record.line));
  const user = entries.find(entry => entry.type === "message" && entry.message?.role === "user");
  assert.equal(user.message.content[0].text, "Fire once");
  assert.deepEqual(user.axoOrigin, { kind: "timer", timerId: timer.id, label: "Release check" });

  await f.runtime.runDueTimers(due + 60_000);
  await f.flush();
  assert.equal(f.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM cloud_prompts WHERE session_id=?", session.sessionId).one().n, 1);
});

test("interval timers skip missed ticks, honor maxFirings and stop when cancelled", async () => {
  const f = fixture();
  prepareFiring(f);
  const session = await f.runtime.create("Interval target");
  const owner = callerFor(f, session.sessionId);
  const created = await call(f.runtime, "timers_create_interval", {
    text: "Tick",
    intervalMs: 1_000,
    maxFirings: 3,
    target: "self",
    delivery: "steer",
  }, owner);
  const timer = created.timer;
  assert.equal(timer.kind, "interval");
  assert.equal(timer.intervalMs, 1_000);
  assert.equal(timer.maxFirings, 3);
  const firstDue = Date.parse(timer.nextFireAt);

  await f.runtime.runDueTimers(firstDue);
  await f.flush();
  let state = (await call(f.runtime, "timers_get", { timerId: timer.id }, owner)).timer;
  assert.equal(state.firedCount, 1);
  assert.equal(state.status, "scheduled");
  assert.equal(Date.parse(state.nextFireAt), firstDue + 1_000);

  // A long missed window advances to one future deadline, never a burst of missed ticks.
  const missedNow = firstDue + 10_000;
  await f.runtime.runDueTimers(missedNow);
  await f.flush();
  state = (await call(f.runtime, "timers_get", { timerId: timer.id }, owner)).timer;
  assert.equal(state.firedCount, 2);
  assert.equal(state.status, "scheduled");
  assert.equal(Date.parse(state.nextFireAt), missedNow + 1_000);

  await f.runtime.runDueTimers(missedNow + 1_000);
  await f.flush();
  state = (await call(f.runtime, "timers_get", { timerId: timer.id }, owner)).timer;
  assert.equal(state.firedCount, 3);
  assert.equal(state.status, "completed");
  assert.ok(state.retiredAt);
  assert.equal(state.nextFireAt, undefined);
  assert.equal(f.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM cloud_prompts WHERE session_id=?", session.sessionId).one().n, 3);

  await f.runtime.runDueTimers(missedNow + 60_000);
  await f.flush();
  assert.equal(f.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM cloud_prompts WHERE session_id=?", session.sessionId).one().n, 3);

  const second = await call(f.runtime, "timers_create_interval", {
    text: "Cancel me", intervalMs: 1_000, target: "self",
  }, owner);
  await call(f.runtime, "timers_cancel", { timerId: second.timer.id }, owner);
  await f.runtime.runDueTimers(Date.parse(second.timer.nextFireAt) + 5_000);
  await f.flush();
  assert.equal(f.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM cloud_prompts WHERE session_id=?", session.sessionId).one().n, 3);
  assert.equal((await call(f.runtime, "timers_get", { timerId: second.timer.id }, owner)).timer.status, "cancelled");
});

test("timers persist across DO restart and mid-firing recovery neither loses nor duplicates delivery", async () => {
  const f = fixture();
  prepareFiring(f);
  const session = await f.runtime.create("Restart target");
  const owner = callerFor(f, session.sessionId);
  const created = await call(f.runtime, "timers_create_after", {
    text: "Survive restart", delayMs: 60_000, target: "self",
  }, owner);
  const timer = created.timer;
  const due = Date.parse(timer.nextFireAt);

  const restarted = new CloudAgentRuntime(f.deps);
  (restarted as any).run = async () => "completed";
  await restarted.recover();
  const listed = await call(restarted, "timers_list", {}, owner);
  assert.equal(listed.timers.length, 1);
  assert.equal(listed.timers[0].id, timer.id);
  await restarted.runDueTimers(due);
  for (let i = 0; i < f.background.length; i++) await f.background[i];
  const delivered = await call(restarted, "timers_get", { timerId: timer.id }, owner);
  assert.equal(delivered.timer.status, "completed");
  assert.equal(delivered.timer.firedCount, 1);
  assert.equal(f.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM cloud_prompts WHERE session_id=?", session.sessionId).one().n, 1);

  // Crash before the prompt was admitted: recover reschedules and delivers exactly once.
  const beforePrompt = await call(restarted, "timers_create_after", {
    text: "Retry me", delayMs: 60_000, target: "self",
  }, owner);
  const beforeId = beforePrompt.timer.id;
  f.sql.exec(
    `UPDATE cloud_timers SET status='firing', next_fire_at=NULL, scheduled_for=?, last_request_id=? WHERE id=?`,
    Date.parse(beforePrompt.timer.nextFireAt), `timer:${beforeId}:1`, beforeId,
  );
  const afterCrash = new CloudAgentRuntime(f.deps);
  (afterCrash as any).run = async () => "completed";
  await afterCrash.recover();
  const reset = await call(afterCrash, "timers_get", { timerId: beforeId }, owner);
  assert.equal(reset.timer.status, "scheduled");
  await afterCrash.runDueTimers(Date.now() + 1);
  for (let i = 0; i < f.background.length; i++) await f.background[i];
  const retried = await call(afterCrash, "timers_get", { timerId: beforeId }, owner);
  assert.equal(retried.timer.status, "completed");
  assert.equal(retried.timer.firedCount, 1);
  assert.equal(f.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM cloud_prompts WHERE session_id=?", session.sessionId).one().n, 2);

  // Crash after the prompt was durably admitted: recover finalizes without re-delivering.
  const afterAdmit = await call(afterCrash, "timers_create_after", {
    text: "Already admitted", delayMs: 60_000, target: "self",
  }, owner);
  const admitId = afterAdmit.timer.id;
  const requestId = `timer:${admitId}:1`;
  f.sql.exec(
    `UPDATE cloud_timers SET status='firing', next_fire_at=NULL, scheduled_for=?, last_request_id=? WHERE id=?`,
    Date.parse(afterAdmit.timer.nextFireAt), requestId, admitId,
  );
  f.sql.exec(
    "INSERT INTO cloud_prompts (id, session_id, text, delivery, state, entry_id, created_at) VALUES (?,?,?,?,?,?,?)",
    requestId, session.sessionId, "Already admitted", "followUp", "completed", crypto.randomUUID(), Date.now(),
  );
  const afterAdmitRestart = new CloudAgentRuntime(f.deps);
  (afterAdmitRestart as any).run = async () => "completed";
  await afterAdmitRestart.recover();
  const finalized = await call(afterAdmitRestart, "timers_get", { timerId: admitId }, owner);
  assert.equal(finalized.timer.status, "completed");
  assert.equal(finalized.timer.firedCount, 1);
  await afterAdmitRestart.runDueTimers(Date.now() + 60_000);
  for (let i = 0; i < f.background.length; i++) await f.background[i];
  assert.equal(f.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM cloud_prompts WHERE id=?", requestId).one().n, 1);
});

test("cloud timers paginate with cursor and enforce owner quota", async () => {
  const f = fixture();
  const session = await f.runtime.create("Paged timers");
  const owner = callerFor(f, session.sessionId);
  const ids = new Set<string>();
  for (let i = 0; i < 5; i++) {
    const created = await call(f.runtime, "timers_create_after", {
      text: `Timer ${i}`, delayMs: 60_000, target: "self",
    }, owner);
    ids.add(created.timer.id);
  }
  const seen = new Set<string>();
  let cursor: string | undefined;
  let pages = 0;
  do {
    const page = await call(f.runtime, "timers_list", { limit: 2, ...(cursor ? { cursor } : {}) }, owner);
    assert.ok(page.timers.length <= 2);
    for (const timer of page.timers) {
      assert.ok(!seen.has(timer.id));
      seen.add(timer.id);
    }
    cursor = page.nextCursor;
    pages++;
  } while (cursor);
  assert.deepEqual(seen, ids);
  assert.equal(pages, 3);
  assert.equal((await callError(f.runtime, "timers_list", { cursor: "bad" }, owner)).error.code, "invalid_argument");
  const encoded = btoa(JSON.stringify({ v: 1, createdAt: "1970-01-01T00:00:00.000Z", id: "a_b-c:d" })).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  assert.equal((await call(f.runtime, "timers_list", { cursor: `tmrc:${encoded}` }, owner)).timers.length, 5);

  for (let i = 5; i < 32; i++) {
    await call(f.runtime, "timers_create_after", { text: `Timer ${i}`, delayMs: 60_000, target: "self" }, owner);
  }
  const quota = await callError(f.runtime, "timers_create_after", {
    text: "One too many", delayMs: 60_000, target: "self",
  }, owner);
  assert.equal(quota.error.code, "quota_exceeded");
});

test("closing a cloud session retires timers it owns or targets", async () => {
  const f = fixture();
  const a = await f.runtime.create("Closing owner");
  const b = await f.runtime.create("Closing target");
  const ownerA = callerFor(f, a.sessionId);
  const ownerB = callerFor(f, b.sessionId);
  const own = await call(f.runtime, "timers_create_after", { text: "Own", delayMs: 60_000, target: "self" }, ownerA);
  const targeted = await call(f.runtime, "timers_create_after", { text: "Target", delayMs: 60_000, target: b.sessionId }, ownerA);
  const fromB = await call(f.runtime, "timers_create_after", { text: "From B", delayMs: 60_000, target: b.sessionId }, ownerB);
  await f.runtime.close(a.sessionId);
  await f.runtime.close(b.sessionId);
  assert.equal((await call(f.runtime, "timers_get", { timerId: own.timer.id }, ownerA)).timer.status, "cancelled");
  assert.equal((await call(f.runtime, "timers_get", { timerId: targeted.timer.id }, ownerA)).timer.status, "cancelled");
  assert.equal((await call(f.runtime, "timers_get", { timerId: fromB.timer.id }, ownerB)).timer.status, "cancelled");
});
