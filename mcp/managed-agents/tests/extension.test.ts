import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { McpExtensionError } from "../../shared/extension.ts";
import {
  EXTENSION_ID,
  ManagedAgentsError,
  createManagedAgentsClient,
  managedAgentsClientExtension,
  managedAgentsExtension,
  type ManagedAgentsBackend,
} from "../extension.ts";

import type { Agent } from "../schema/draft/schema.ts";

const NOW = "2026-12-15T00:00:00Z";

function stubBackend(): ManagedAgentsBackend {
  const agents = new Map<string, Agent>([
    [
      "agent-1",
      {
        id: "agent-1",
        name: "Builder",
        harness: "pi",
        status: "idle" as const,
        createdAt: NOW,
        updatedAt: NOW,
      },
    ],
  ]);
  return {
    agents_list: () => ({ agents: [...agents.values()] }),
    agents_get: ({ agentId }) => {
      const agent = agents.get(agentId);
      if (!agent) {
        throw new ManagedAgentsError({
          code: "unknownAgent",
          message: `Unknown agent: ${agentId}`,
          retry: "never",
        });
      }
      return { agent };
    },
    agents_create: ({ harness, name, purpose, statusText }) => {
      const agent = {
        id: "agent-2",
        name: name ?? "New Agent",
        ...(purpose !== undefined ? { purpose } : {}),
        ...(statusText !== undefined ? { statusText } : {}),
        harness,
        status: "idle" as const,
        createdAt: NOW,
        updatedAt: NOW,
      };
      agents.set(agent.id, agent);
      return { agent, created: true };
    },
    agents_update: ({ agentId, name, purpose, statusText }) => {
      const agent = agents.get(agentId);
      if (!agent) {
        throw new ManagedAgentsError({ code: "unknownAgent", message: `Unknown agent: ${agentId}`, retry: "never" });
      }
      if (name !== undefined) agent.name = name;
      if (purpose === null) delete agent.purpose;
      else if (purpose !== undefined) agent.purpose = purpose;
      if (statusText === null) delete agent.statusText;
      else if (statusText !== undefined) agent.statusText = statusText;
      agent.updatedAt = "2026-12-21T00:00:00Z";
      return { agent };
    },
    agents_prompt: ({ agentId, requestId, delivery }) => ({
      submission: {
        id: "sub-1",
        agentId,
        requestId,
        delivery: delivery ?? "followUp",
        state: "completed",
        createdAt: NOW,
        updatedAt: NOW,
        reply: { text: "ok" },
      },
    }),
    agents_submission: ({ submissionId }) => ({
      submission: {
        id: submissionId,
        agentId: "agent-1",
        requestId: "req-12345678",
        delivery: "followUp",
        state: "completed",
        createdAt: NOW,
        updatedAt: NOW,
      },
    }),
    agents_history: () => ({ items: [] }),
    agents_cancel: () => ({ stopped: true }),
    agents_delete: ({ agentId }) => {
      const agent = agents.get(agentId);
      agents.delete(agentId);
      return { agent };
    },
    agents_supervise: ({ supervisor, worker, on, delivery, once }) => ({
      supervision: {
        id: "sup-1",
        supervisor,
        worker,
        on: on ?? ["completed", "blocked", "failed"],
        delivery: delivery ?? "followUp",
        once: once ?? false,
        createdAt: NOW,
        updatedAt: NOW,
      },
      created: true,
    }),
    agents_unsupervise: ({ supervisionId }) => ({
      removed: true,
      supervisionId: supervisionId ?? "sup-1",
    }),
    agents_supervisions: () => ({
      supervisions: [
        {
          id: "sup-1",
          supervisor: "agent-1",
          worker: "agent-2",
          on: ["completed", "blocked", "failed"],
          delivery: "followUp",
          once: false,
          createdAt: NOW,
          updatedAt: NOW,
        },
      ],
    }),
  };
}

const VALID_CAPS = {
  harnesses: [{ id: "pi", deliveries: ["followUp" as const] }],
  isolation: "none" as const,
  delete: ["archive" as const, "erase" as const],
  history: ["messages"],
  supervision: true,
};

test("managedAgentsExtension wires into McpServer, advertises capabilities, and round-trips typed calls & errors", async () => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = new McpServer(
    { name: "test-server", version: "1.0.0" },
    {
      extensions: [
        managedAgentsExtension({
          capabilities: VALID_CAPS,
          backend: stubBackend(),
        }),
      ],
    },
  );
  const client = new Client(
    { name: "test-client", version: "1.0.0" },
    { extensions: [managedAgentsClientExtension()] },
  );

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const api = createManagedAgentsClient(client);
    assert.equal(api.isSupported(), true);
    assert.deepEqual(api.serverCapabilities()?.harnesses, [{ id: "pi", deliveries: ["followUp"] }]);

    const { tools } = await client.listTools();
    assert.ok(tools.some((t) => t.name === "agents_list"));
    assert.ok(tools.some((t) => t.name === "agents_create"));
    assert.ok(tools.some((t) => t.name === "agents_prompt"));
    const updateTool = tools.find((t) => t.name === "agents_update");
    assert.ok(updateTool);
    assert.equal(updateTool.annotations?.readOnlyHint, false);
    assert.equal(updateTool.annotations?.destructiveHint, false);
    assert.equal(updateTool.annotations?.idempotentHint, true);
    assert.equal(updateTool.inputSchema.additionalProperties, false);
    assert.deepEqual(updateTool.inputSchema.anyOf, [{ required: ["name"] }, { required: ["purpose"] }, { required: ["statusText"] }]);

    const listed = await api.list();
    assert.equal(listed.agents.length, 1);
    assert.equal(listed.agents[0].id, "agent-1");

    const created = await api.create({
      harness: "pi",
      name: "Axo Web",
      idempotencyKey: "key-12345678",
      supervisor: "agent-1",
      purpose: "  Build the frontend  ",
      statusText: "  Reading code  ",
    });
    assert.equal(created.agent.id, "agent-2");
    assert.equal(created.agent.purpose, "Build the frontend");
    assert.equal(created.agent.statusText, "Reading code");

    const updated = await api.update({ agentId: created.agent.id, name: "Frontend", statusText: "  Running tests  " });
    assert.equal(updated.agent.name, "Frontend");
    assert.equal(updated.agent.purpose, created.agent.purpose);
    assert.equal(updated.agent.statusText, "Running tests");
    assert.equal(updated.agent.status, "idle");
    assert.equal(updated.agent.createdAt, NOW);
    assert.equal(updated.agent.updatedAt, "2026-12-21T00:00:00Z");
    assert.deepEqual((await api.get({ agentId: created.agent.id })).agent, updated.agent);
    assert.deepEqual((await api.list()).agents.find((a) => a.id === created.agent.id), updated.agent);

    const cleared = await api.update({ agentId: created.agent.id, purpose: null, statusText: null });
    assert.equal("purpose" in cleared.agent, false);
    assert.equal("statusText" in cleared.agent, false);
    assert.equal(cleared.agent.name, "Frontend");
    assert.deepEqual((await api.update({ agentId: created.agent.id, purpose: null })).agent, cleared.agent);
    await assert.rejects(() => api.update({ agentId: "missing", purpose: "Help" }),
      (err: unknown) => err instanceof McpExtensionError && err.code === "unknownAgent" && err.retry === "never");

    const sup = await api.supervise({
      supervisor: "agent-1",
      worker: "agent-2",
      on: ["completed", "failed"],
      once: true,
    });
    assert.equal(sup.created, true);
    assert.equal(sup.supervision.once, true);

    const sups = await api.supervisions({ supervisor: "agent-1" });
    assert.equal(sups.supervisions.length, 1);

    const unsup = await api.unsupervise({ supervisionId: sup.supervision.id });
    assert.equal(unsup.removed, true);

    await assert.rejects(
      () => api.get({ agentId: "missing" }),
      (err: unknown) =>
        err instanceof McpExtensionError &&
        err.code === "unknownAgent" &&
        err.retry === "never" &&
        err.message.includes("missing"),
    );
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
});

test("metadata validation rejects invalid typed and raw calls before invoking the backend", async () => {
  const backend = stubBackend();
  const received: Array<Parameters<ManagedAgentsBackend["agents_update"]>[0]> = [];
  const originalUpdate = backend.agents_update;
  backend.agents_update = (input, ctx) => {
    received.push(input);
    return originalUpdate(input, ctx);
  };
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = new McpServer({ name: "validation-server", version: "1.0.0" }, {
    extensions: [managedAgentsExtension({ capabilities: VALID_CAPS, backend })],
  });
  const client = new Client({ name: "validation-client", version: "1.0.0" }, {
    extensions: [managedAgentsClientExtension()],
  });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const api = createManagedAgentsClient(client);
    const before = await api.get({ agentId: "agent-1" });
    for (const patch of [
      {}, { name: null }, { purpose: "" }, { purpose: " \t\n " },
      { purpose: "x".repeat(201) }, { statusText: "x".repeat(201) },
      { statusText: 1 }, { name: "should-not-change", purpose: " " },
      { purpose: null, status: "working" }, { name: "No", unknown: true },
    ]) {
      const input = { agentId: "agent-1", ...patch };
      await assert.rejects(() => api.update(input as Parameters<typeof api.update>[0]));
      // Bypass the typed client's parser to exercise server-side validation too.
      const result = await client.callTool({ name: "agents_update", arguments: input }).catch(() => null);
      assert.ok(result === null || result.isError === true, `server accepted ${JSON.stringify(input)}`);
      assert.equal(received.length, 0);
      assert.deepEqual(await api.get({ agentId: "agent-1" }), before);
    }
    const result = await client.callTool({ name: "agents_update", arguments: {
      agentId: "agent-1", purpose: "  Ship safely  ", statusText: "  Testing  ",
    } });
    assert.ok(!result.isError);
    assert.deepEqual(received, [{ agentId: "agent-1", purpose: "Ship safely", statusText: "Testing" }]);
    assert.equal((result.structuredContent as { agent: Agent }).agent.purpose, "Ship safely");
    assert.equal((result.structuredContent as { agent: Agent }).agent.statusText, "Testing");
    await api.update({ agentId: "agent-1", purpose: null });
    assert.deepEqual(received[1], { agentId: "agent-1", purpose: null });
    assert.equal((await api.get({ agentId: "agent-1" })).agent.statusText, "Testing");
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
});

test("managedAgentsExtension rejects invalid capabilities and duplicate registration", () => {
  assert.throws(
    () =>
      new McpServer(
        { name: "bad", version: "1.0.0" },
        {
          extensions: [
            managedAgentsExtension({
              capabilities: { ...VALID_CAPS, harnesses: [] },
              backend: stubBackend(),
            }),
          ],
        },
      ),
  );

  assert.throws(
    () =>
      new McpServer(
        { name: "dup", version: "1.0.0" },
        {
          extensions: [
            managedAgentsExtension({ capabilities: VALID_CAPS, backend: stubBackend() }),
            managedAgentsExtension({ capabilities: VALID_CAPS, backend: stubBackend() }),
          ],
        },
      ),
    new RegExp(EXTENSION_ID),
  );
});
