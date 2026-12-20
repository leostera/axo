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

const NOW = "2026-12-15T00:00:00Z";

function stubBackend(): ManagedAgentsBackend {
  const agents = new Map([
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
    agents_create: ({ harness, name }) => {
      const agent = {
        id: "agent-2",
        name: name ?? "New Agent",
        harness,
        status: "idle" as const,
        createdAt: NOW,
        updatedAt: NOW,
      };
      agents.set(agent.id, agent);
      return { agent, created: true };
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

    const listed = await api.list();
    assert.equal(listed.agents.length, 1);
    assert.equal(listed.agents[0].id, "agent-1");

    const created = await api.create({
      harness: "pi",
      name: "Axo Web",
      idempotencyKey: "key-12345678",
      supervisor: "agent-1",
    });
    assert.equal(created.agent.id, "agent-2");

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
