import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { McpExtensionError } from "../../shared/extension.ts";
import {
  TimersError,
  createTimersClient,
  timersClientExtension,
  timersExtension,
  type TimersBackend,
} from "../extension.ts";

const NOW = "2026-12-15T00:00:00Z";

function stubTimersBackend(): TimersBackend {
  const timer = {
    id: "tmr-1",
    kind: "after" as const,
    status: "scheduled" as const,
    target: "agent-1",
    delivery: "followUp" as const,
    delayMs: 5_000,
    firedCount: 0,
    createdAt: NOW,
    nextFireAt: NOW,
    durable: false,
  };
  return {
    timers_create_after: () => ({ timer }),
    timers_create_interval: ({ intervalMs }) => ({
      timer: { ...timer, id: "tmr-2", kind: "interval", delayMs: undefined, intervalMs },
    }),
    timers_list: () => ({ timers: [timer] }),
    timers_get: ({ timerId }) => {
      if (timerId !== timer.id) {
        throw new TimersError({
          code: "unknown_timer",
          message: `No timer ${timerId}`,
          retry: "never",
        });
      }
      return { timer };
    },
    timers_cancel: ({ timerId }) => ({ timerId, cancelled: true, retired: true }),
  };
}

test("timersExtension works with McpServer + Client and surfaces TimersError", async () => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = new McpServer(
    { name: "timers-srv", version: "1.0.0" },
    {
      extensions: [
        timersExtension({
          capabilities: { durable: false, minIntervalMs: 1_000 },
          backend: stubTimersBackend(),
        }),
      ],
    },
  );
  const client = new Client(
    { name: "timers-cli", version: "1.0.0" },
    { extensions: [timersClientExtension()] },
  );

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const api = createTimersClient(client);
    assert.equal(api.isSupported(), true);
    assert.equal(api.serverCapabilities()?.durable, false);

    const created = await api.createAfter({
      delayMs: 5_000,
      text: "check build",
      target: "agent-1",
    });
    assert.equal(created.timer.id, "tmr-1");

    await assert.rejects(
      () => api.get({ timerId: "tmr-missing" }),
      (err: unknown) => err instanceof McpExtensionError && err.code === "unknown_timer",
    );
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
});
