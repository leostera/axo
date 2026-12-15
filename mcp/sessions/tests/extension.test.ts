import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import {
  createSessionsClient,
  sessionsClientExtension,
  sessionsExtension,
  type SessionsBackend,
} from "../extension.ts";

const NOW = "2026-12-15T00:00:00Z";

function coreBackend(): SessionsBackend {
  const session = {
    id: "sess-1",
    name: "Main",
    status: "active" as const,
    head: 0,
    createdAt: NOW,
    updatedAt: NOW,
  };
  return {
    sessions_list: () => ({ sessions: [session] }),
    sessions_get: () => ({ session }),
    sessions_create: ({ name }) => ({
      session: { ...session, id: "sess-2", name: name ?? "New" },
    }),
    sessions_read: ({ sessionId }) => ({ sessionId, head: 0, items: [] }),
    sessions_append: ({ entries }) => ({
      session: { ...session, head: entries.length },
      appended: entries.map((e, i) => ({
        seq: i + 1,
        id: `e-${i + 1}`,
        at: NOW,
        kind: e.kind,
        text: e.text,
      })),
    }),
    sessions_delete: () => ({ session: { ...session, status: "archived" } }),
  };
}

test("sessionsExtension installs core tools and validates optional operation capabilities", async () => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = new McpServer(
    { name: "sessions-srv", version: "1.0.0" },
    {
      extensions: [
        sessionsExtension({
          capabilities: {
            formats: ["canonical"],
            delete: ["archive"],
          },
          backend: coreBackend(),
        }),
      ],
    },
  );
  const client = new Client(
    { name: "sessions-cli", version: "1.0.0" },
    { extensions: [sessionsClientExtension()] },
  );

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const api = createSessionsClient(client);
    assert.equal(api.isSupported(), true);
    assert.deepEqual(api.serverCapabilities()?.formats, ["canonical"]);

    const { tools } = await client.listTools();
    assert.equal(tools.length, 6);
    assert.ok(!tools.some((t) => t.name === "sessions_fork"));

    const listed = await api.list();
    assert.equal(listed.sessions[0].id, "sess-1");
  } finally {
    await Promise.all([client.close(), server.close()]);
  }

  // Advertising fork without providing sessions_fork fails construction immediately.
  assert.throws(
    () =>
      new McpServer(
        { name: "bad-sessions", version: "1.0.0" },
        {
          extensions: [
            sessionsExtension({
              capabilities: {
                formats: ["canonical"],
                delete: ["archive"],
                operations: { fork: true },
              },
              backend: coreBackend(),
            }),
          ],
        },
      ),
    /sessions_fork/,
  );
});
