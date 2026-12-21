import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import {
  COMPUTER_USE_EXTENSION_ID,
  MANAGED_AGENTS_EXTENSION_ID,
  SESSIONS_EXTENSION_ID,
  TERMINALS_EXTENSION_ID,
  TIMERS_EXTENSION_ID,
  computerUseClientExtension,
  computerUseExtension,
  createComputerUseClient,
  managedAgentsClientExtension,
  managedAgentsExtension,
  sessionsClientExtension,
  sessionsExtension,
  terminalsClientExtension,
  terminalsExtension,
  timersClientExtension,
  timersExtension,
  type ComputerUseBackend,
} from "../../index.ts";

const NOW = "2026-12-15T00:00:00Z";

function stubComputerUseBackend(): ComputerUseBackend {
  const caps = {
    platform: "macos" as const,
    backgroundExecution: true,
    accessibility: true,
    screenCapture: true,
    inputSideChannel: true,
    sudoSideChannel: true,
    supportedActions: ["click" as const, "type_text" as const],
  };
  return {
    computer_capabilities: () => ({
      capabilities: caps,
      permissions: { accessibility: "granted", screenCapture: "granted" },
    }),
    computer_list_apps: () => ({ apps: [] }),
    computer_list_windows: () => ({ windows: [] }),
    computer_get_window_state: ({ windowId }) => ({
      snapshotId: "snap-1",
      pid: 1,
      windowId,
      appName: "Finder",
      title: "Desktop",
      elements: [],
      truncated: false,
    }),
    computer_screenshot: () => ({
      screenshot: { mimeType: "image/png", dataBase64: "AA==", width: 1, height: 1 },
    }),
    computer_act: () => ({ applied: true, gateDecision: "approved", summary: "clicked" }),
    computer_run_steps: () => ({ completedSteps: 0, results: [] }),
    computer_request_input: () => ({
      filled: true,
      fieldsFilled: ["password"],
    }),
  };
}

test("computerUseExtension composes cleanly with all 4 other dev.leostera.mcp extensions on one McpServer", async () => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const noop = () => {
    throw new Error("not called in composition smoke");
  };

  const server = new McpServer(
    { name: "axo-hub", version: "1.0.0" },
    {
      extensions: [
        managedAgentsExtension({
          capabilities: {
            harnesses: [{ id: "pi", deliveries: ["followUp"] }],
            isolation: "none",
            delete: ["archive"],
            history: ["messages"],
          },
          backend: {
            agents_list: () => ({ agents: [] }),
            agents_get: noop,
            agents_create: noop,
            agents_update: noop,
            agents_prompt: noop,
            agents_submission: noop,
            agents_history: noop,
            agents_cancel: noop,
            agents_delete: noop,
          },
        }),
        sessionsExtension({
          capabilities: { formats: ["canonical"], delete: ["archive"] },
          backend: {
            sessions_list: () => ({ sessions: [] }),
            sessions_get: noop,
            sessions_create: noop,
            sessions_read: noop,
            sessions_append: noop,
            sessions_delete: noop,
          },
        }),
        timersExtension({
          capabilities: { durable: false },
          backend: {
            timers_create_after: noop,
            timers_create_interval: noop,
            timers_list: () => ({ timers: [] }),
            timers_get: noop,
            timers_cancel: noop,
          },
        }),
        terminalsExtension({
          capabilities: { supportsResize: true },
          backend: {
            terminals_list: () => ({ terminals: [] }),
            terminals_create: noop,
            terminals_write: noop,
            terminals_read: noop,
            terminals_resize: noop,
            terminals_signal: noop,
            terminals_close: noop,
          },
        }),
        computerUseExtension({
          capabilities: {
            platform: "macos",
            backgroundExecution: true,
            accessibility: true,
            screenCapture: true,
            inputSideChannel: true,
            supportedActions: ["click", "type_text"],
          },
          backend: stubComputerUseBackend(),
        }),
      ],
    },
  );

  const client = new Client(
    { name: "axo-client", version: "1.0.0" },
    {
      extensions: [
        managedAgentsClientExtension(),
        sessionsClientExtension(),
        timersClientExtension(),
        terminalsClientExtension(),
        computerUseClientExtension(),
      ],
    },
  );

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const exts = client.getServerCapabilities()?.extensions as Record<string, unknown>;
    for (const id of [
      MANAGED_AGENTS_EXTENSION_ID,
      SESSIONS_EXTENSION_ID,
      TIMERS_EXTENSION_ID,
      TERMINALS_EXTENSION_ID,
      COMPUTER_USE_EXTENSION_ID,
    ]) {
      assert.ok(id in exts, `Expected server to advertise ${id}`);
    }

    const { tools } = await client.listTools();
    // 9 managed-agents + 6 core sessions + 5 timers + 7 terminals + 8 computer-use = 35 tools
    assert.equal(tools.length, 35);

    const cu = createComputerUseClient(client);
    assert.equal(cu.isSupported(), true);
    const caps = await cu.capabilities();
    assert.equal(caps.capabilities.platform, "macos");
    assert.equal(caps.permissions.accessibility, "granted");
    void NOW;
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
});
