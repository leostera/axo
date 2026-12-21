import assert from "node:assert/strict";
import test from "node:test";
import { McpClient, RpcCallError, type Transport } from "../conformance/client.ts";
import { FakeManagedAgentsServer } from "../conformance/fake-server.ts";
import { createWorkerServer } from "../reference-worker/server.ts";
import { EXTENSION_ID } from "../schema/draft/schema.ts";

function fakeClients(settings?: { sessions: boolean }) {
  const server = new FakeManagedAgentsServer(settings);
  const client = (id: string) => new McpClient({
    async request(method, params) {
      try {
        return await server.handleRequest({ id, kind: "agent" }, method, params as Record<string, unknown>);
      } catch (error) {
        const rpc = error as Error & { code?: number };
        throw new RpcCallError({ code: rpc.code ?? -32603, message: rpc.message });
      }
    },
    notify: async () => {},
    close: async () => {},
  });
  return { owner: client("owner"), stranger: client("stranger") };
}

function referenceClients() {
  const worker = createWorkerServer();
  const client = (principal: string) => {
    const transport: Transport = {
      async request(method, params) {
        const response = await worker.fetch(new Request("https://reference.test/mcp", {
          method: "POST",
          headers: { authorization: `Bearer ${principal}`, "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        }));
        const frame = await response.json() as { result?: unknown; error?: { code: number; message: string } };
        if (frame.error) throw new RpcCallError(frame.error);
        return frame.result;
      },
      notify: async () => {},
      close: async () => {},
    };
    return new McpClient(transport);
  };
  return { owner: client("owner"), stranger: client("stranger") };
}

for (const [name, clients] of [["fake", fakeClients], ["reference", referenceClients]] as const) {
  test(`${name}: distinct current session identity survives create replay, metadata, turns and archive`, async () => {
    const { owner, stranger } = clients();
    const discovered = await owner.discover();
    assert.equal(discovered.settings.sessions, true);
    const tools = await owner.listTools();
    const tool = tools.find(({ name }) => name === "agents_sessions")!;
    assert.ok(tool);
    assert.equal(tool.inputSchema?.additionalProperties, false);
    assert.deepEqual(tool.inputSchema?.required, ["agentId"]);
    const input = { idempotencyKey: "create-sessions-1", harness: "pi" };
    const { agent } = await owner.callToolOk("agents_create", input);
    const second = (await owner.callToolOk("agents_create", { ...input, idempotencyKey: "create-sessions-2" })).agent;
    assert.ok(agent.sessionId);
    assert.notEqual(agent.sessionId, agent.id);
    assert.notEqual(agent.sessionId, second.sessionId);
    assert.equal((await owner.callToolOk("agents_create", input)).agent.sessionId, agent.sessionId);
    assert.equal((await owner.callToolOk("agents_get", { agentId: agent.id })).agent.sessionId, agent.sessionId);
    assert.equal((await owner.callToolOk("agents_list", {})).agents.find(({ id }) => id === agent.id)?.sessionId, agent.sessionId);

    const page = await owner.callToolOk("agents_sessions", { agentId: agent.id, limit: 1 });
    assert.equal(page.agentId, agent.id);
    assert.equal(page.currentSessionId, agent.sessionId);
    assert.equal(page.nextCursor, undefined);
    assert.equal(page.sessions.length, 1);
    assert.deepEqual(page.sessions[0], { id: agent.sessionId, role: "current", createdAt: agent.createdAt, updatedAt: agent.updatedAt });
    assert.deepEqual(await owner.callToolOk("agents_sessions", { agentId: agent.id, limit: 100 }), page);
    assert.deepEqual(await owner.callToolErr("agents_sessions", { agentId: "missing" }),
      await stranger.callToolErr("agents_sessions", { agentId: agent.id }));
    assert.equal((await stranger.callToolErr("agents_sessions", { agentId: agent.id })).code, "unknownAgent");

    for (const arguments_ of [{}, { agentId: "" }, { agentId: "bad/id" },
      ...[0, 101, 1.5, "1", null].map((limit) => ({ agentId: agent.id, limit })),
      ...["", null, 1, "foreign-cursor"].map((cursor) => ({ agentId: agent.id, cursor })),
      { agentId: agent.id, sessionId: "no" }, { agentId: agent.id, projectId: "no" }]) {
      try {
        const result = await owner.callToolRaw("agents_sessions", arguments_);
        assert.equal(result.isError, true, JSON.stringify(arguments_));
      } catch (error) {
        if (!(error instanceof RpcCallError) || error.code !== -32602) throw error;
      }
    }
    const updated = (await owner.callToolOk("agents_update", { agentId: agent.id, name: "renamed" })).agent;
    assert.equal(updated.sessionId, agent.sessionId);
    assert.deepEqual(await owner.callToolOk("agents_sessions", { agentId: agent.id }), page);
    const { submission } = await owner.callToolOk("agents_prompt", { agentId: agent.id, requestId: "sessions-turn-1", text: "hello" });
    await owner.callToolOk("agents_submission", { agentId: agent.id, submissionId: submission.id, waitMs: 1000 });
    await owner.callToolOk("agents_delete", { agentId: agent.id, mode: "archive" });
    const archived = await owner.callToolOk("agents_sessions", { agentId: agent.id });
    assert.equal(archived.currentSessionId, agent.sessionId);
    assert.deepEqual(archived.sessions.map(({ id, role }) => ({ id, role })), [{ id: agent.sessionId, role: "current" }]);
    assert.equal((await stranger.callToolErr("agents_sessions", { agentId: agent.id })).code, "unknownAgent");
  });

  test(`${name}: create(sessionId) is explicitly unsupported with no new agent or consumed create key`, async () => {
    const { owner } = clients();
    const before = await owner.callToolOk("agents_list", {});
    const input = { harness: "pi", idempotencyKey: "unsupported-attach-1", sessionId: "existing-session" };
    assert.equal((await owner.callToolErr("agents_create", input)).code, "unsupported");
    assert.deepEqual(await owner.callToolOk("agents_list", {}), before);
    assert.equal((await owner.callToolErr("agents_create", input)).code, "unsupported");
    const retry = await owner.callToolOk("agents_create", { harness: input.harness, idempotencyKey: input.idempotencyKey });
    assert.equal(retry.created, true);
    assert.notEqual(retry.agent.sessionId, input.sessionId);
    const existing = await owner.callToolOk("agents_list", {});
    assert.equal((await owner.callToolErr("agents_create", { ...input, idempotencyKey: "unsupported-attach-2", sessionId: retry.agent.sessionId })).code, "unsupported");
    assert.deepEqual(await owner.callToolOk("agents_list", {}), existing);
  });
}

test("fake: explicit false disables sessions discovery, registration and direct calls", async () => {
  const { owner } = fakeClients({ sessions: false });
  assert.equal((await owner.discover()).settings.sessions, false);
  assert.ok(!(await owner.listTools()).some(({ name }) => name === "agents_sessions"));
  assert.equal((await owner.callToolErr("agents_sessions", { agentId: "missing" })).code, "unsupported");
  const { agent } = await owner.callToolOk("agents_create", { harness: "pi", idempotencyKey: "no-sessions-1" });
  assert.equal(agent.sessionId, undefined);
  assert.equal((await owner.callToolErr("agents_create", { harness: "pi", idempotencyKey: "no-sessions-2", sessionId: "existing-session" })).code, "unsupported");
  const init = await owner.transport.request("initialize", {}) as { capabilities: { experimental: Record<string, { sessions?: boolean }> } };
  assert.equal(init.capabilities.experimental[EXTENSION_ID]?.sessions, false);
});
