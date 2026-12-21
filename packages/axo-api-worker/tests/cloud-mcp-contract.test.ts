import assert from "node:assert/strict";
import test from "node:test";
import { cloudProvidersSnapshotSchema } from "@axo/protocol";
import { AgentsCreateOutputSchema, AgentsListOutputSchema, AgentsSubmissionOutputSchema,
  AgentsCancelOutputSchema, AgentsHistoryOutputSchema } from "../../../mcp/managed-agents/schema/draft/schema";
import { cloudMcpCall } from "../src/cloud-agent/mcp";
import { cloudRuntimeFixture } from "./cloud-runtime-fixture";

async function call(f: ReturnType<typeof cloudRuntimeFixture>, name: string, args: Record<string, unknown>) {
  const outcome = await cloudMcpCall(f.runtime, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  assert.ok("result" in outcome, JSON.stringify(outcome));
  const reply = (outcome.result as any).response.result;
  assert.notEqual(reply.isError, true, JSON.stringify(reply));
  return reply.structuredContent;
}

test("cloud creation/listing obey the managed-agents schemas, status arrays and nextCursor contract", async () => {
  const f = cloudRuntimeFixture();
  const created = await call(f, "agents_create", { idempotencyKey: "first-cloud-agent", name: "First" });
  AgentsCreateOutputSchema.parse(created);
  for (let i = 0; i < 54; i++) await f.runtime.create(`Agent ${i}`);
  const ids = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await call(f, "agents_list", { limit: 20, status: ["idle"], ...(cursor ? { cursor } : {}) });
    AgentsListOutputSchema.parse(page);
    for (const agent of page.agents) { assert.ok(!ids.has(agent.id)); ids.add(agent.id); }
    cursor = page.nextCursor;
  } while (cursor);
  assert.equal(ids.size, 55);
  f.deps.currentStatus = () => "needsAttention";
  const waiting = await call(f, "agents_list", { status: ["input_required"] });
  assert.equal(waiting.agents.length, 50);
  assert.equal(waiting.agents[0].status, "input_required");
});

test("cloud model configuration uses modelId, and every submission lifecycle state satisfies the shared schema", async () => {
  const f = cloudRuntimeFixture();
  const session = await f.runtime.create();
  const accountId = crypto.randomUUID();
  f.deps.account.cloudProviderRequest = async () => cloudProvidersSnapshotSchema.parse({ providers: [{ id: "openai", label: "OpenAI", connected: true,
    supportsDeviceLogin: true, supportsOAuthCodeLogin: false, supportsApiKey: true,
    models: [{ id: "live-model", label: "Live model" }], accounts: [{ provider: "openai", accountId, label: "Personal",
      connected: true, authKind: "apiKey", generation: 1, createdAt: 1, updatedAt: 1, defaultModel: null,
      models: [{ id: "live-model", label: "Live model" }] }], }], defaultModel: null });
  const configured = await call(f, "agents_configure", { agentId: session.sessionId, provider: `openai:${accountId}`, modelId: "live-model", thinkingLevel: "low" });
  assert.equal(configured.agent.model, `openai:${accountId}/live-model`);
  assert.equal(configured.agent.thinkingLevel, "low");
  for (const state of ["queued", "running", "completed", "failed", "cancelled"]) {
    const requestId = crypto.randomUUID();
    f.sql.exec("INSERT INTO cloud_prompts VALUES(?,?,?,?,?,?,?)", requestId, session.sessionId, "Prompt", "followUp", state, crypto.randomUUID(), Date.now());
    const result = await call(f, "agents_submission", { agentId: session.sessionId, submissionId: `sub_${requestId}` });
    AgentsSubmissionOutputSchema.parse(result);
    assert.equal(result.submission.state, state);
  }
});

test("cloud cancel without a submission targets the active turn, while a named cancellation stays scoped", async () => {
  const f = cloudRuntimeFixture();
  const session = await f.runtime.create();
  const calls: unknown[][] = [];
  f.runtime.stop = async (...args) => { calls.push(args); return true; };
  AgentsCancelOutputSchema.parse(await call(f, "agents_cancel", { agentId: session.sessionId }));
  assert.deepEqual(calls[0], [session.sessionId, {}, true]);
  const commandId = crypto.randomUUID();
  await call(f, "agents_cancel", { agentId: session.sessionId, submissionId: `sub_${commandId}` });
  assert.deepEqual(calls[1], [session.sessionId, { commandIds: [commandId] }]);
});

test("cloud history returns normalized latest items and reverse cursors, not raw Pi records", async () => {
  const f = cloudRuntimeFixture();
  const session = await f.runtime.create();
  await f.runtime.transcripts.append(session.sessionId, [
    { type: "message", message: { role: "user", content: [{ type: "text", text: "First prompt" }], timestamp: Date.now() } },
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: "First answer" }], timestamp: Date.now(), stopReason: "stop" } },
    { type: "message", message: { role: "assistant", content: [], timestamp: Date.now(), stopReason: "error", errorMessage: "Provider unavailable" } },
  ]);
  const latest = await call(f, "agents_history", { agentId: session.sessionId, from: "end", limit: 1 });
  AgentsHistoryOutputSchema.parse(latest);
  assert.equal(latest.items[0].text, "Provider unavailable");
  assert.equal(latest.entries, undefined);
  assert.ok(latest.nextCursor);
  const older = await call(f, "agents_history", { agentId: session.sessionId, cursor: latest.nextCursor, limit: 1 });
  assert.equal(older.items[0].text, "First answer");
});
