import assert from "node:assert/strict";
import { test } from "node:test";
import { ManagedAgentMetadata } from "../src/mcp/agent-metadata";
import type { HostCommandOutcome } from "../src/host-do";
import { sqlStorage } from "./sql-storage";

const id = "00000000-0000-4000-8000-000000000001";
const agent = { id, name: "Builder", harness: "pi", status: "working", createdAt: "2026-12-21T00:00:00.000Z",
  updatedAt: "2026-12-21T00:00:00.000Z", lastActivityAt: "2026-12-21T00:00:00.000Z" };
function input(name: string, args: Record<string, unknown>) {
  return { accountId: "account", clientId: "client", access: "all" as const, deadlineMs: 1_000,
    frame: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } } };
}
function response(data: Record<string, unknown>): HostCommandOutcome {
  return { result: { response: { jsonrpc: "2.0", id: 1, result: { structuredContent: data, content: [] } } } };
}
function data(outcome: HostCommandOutcome) {
  assert.ok("result" in outcome);
  return (outcome.result as { response: { result: { structuredContent: { agent: typeof agent & { purpose?: string; statusText?: string }; error?: { code: string } } } } }).response.result.structuredContent;
}

test("SQLite overlay and clear tombstones survive re-instantiation independently of daemon metadata", async () => {
  const sql = sqlStorage();
  ManagedAgentMetadata.migrate(sql);
  const notices: string[] = [];
  let store = new ManagedAgentMetadata(sql, () => [], id => notices.push(id));
  const forward = async () => response({ agent });
  const updated = data(await store.call(input("agents_update", { agentId: id, purpose: " Ship ", statusText: " Testing " }), true, forward)).agent;
  assert.equal(updated.purpose, "Ship");
  assert.equal(updated.statusText, "Testing");
  assert.equal(updated.status, "working");
  assert.equal(updated.lastActivityAt, agent.lastActivityAt);
  store = new ManagedAgentMetadata(sql, () => [], id => notices.push(id));
  const offline = async (): Promise<HostCommandOutcome> => { throw new Error("Must not forward while offline"); };
  assert.equal(data(await store.call(input("agents_get", { agentId: id }), false, offline)).agent.purpose, "Ship");
  await store.call(input("agents_update", { agentId: id, purpose: null }), false, offline);
  store = new ManagedAgentMetadata(sql, () => [], id => notices.push(id));
  const cleared = data(await store.call(input("agents_get", { agentId: id }), true, forward)).agent;
  assert.equal(Object.hasOwn(cleared, "purpose"), false);
  assert.equal(cleared.statusText, "Testing");
  assert.deepEqual(notices, [id, id]);
  await store.call(input("agents_update", { agentId: id, statusText: "Testing" }), true, forward);
  assert.deepEqual(notices, [id, id], "unchanged metadata does not broadcast again");
});

test("create metadata idempotency rejects changed input, recovers an ambiguous create, and never resets subsequent edits", async () => {
  const sql = sqlStorage();
  ManagedAgentMetadata.migrate(sql);
  const store = new ManagedAgentMetadata(sql, () => [], () => {});
  const create = input("agents_create", { idempotencyKey: "create-key", harness: "pi", purpose: " Original ", statusText: "Starting" });
  let calls = 0;
  const unknown = async (): Promise<HostCommandOutcome> => { calls++; return { error: { code: -32004, message: "Reply lost; call may have run" } }; };
  await store.call(create, true, unknown);
  const recover = async () => { calls++; return response({ agent, created: false }); };
  assert.equal(data(await store.call(create, true, recover)).agent.purpose, "Original");
  await store.call(input("agents_update", { agentId: id, purpose: null, statusText: "Done" }), true, async () => response({ agent }));
  const replay = data(await store.call(create, true, recover)).agent;
  assert.equal(Object.hasOwn(replay, "purpose"), false);
  assert.equal(replay.statusText, "Done");
  const conflict = data(await store.call(input("agents_create", { idempotencyKey: "create-key", harness: "pi", purpose: "Different" }), true, recover));
  assert.equal(conflict.error?.code, "idempotencyConflict");
  assert.equal(calls, 3, "conflicting metadata never reaches the daemon");
});
