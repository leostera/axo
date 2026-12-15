import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import {
  createTerminalsClient,
  terminalsClientExtension,
  terminalsExtension,
  type TerminalsBackend,
} from "../extension.ts";

const NOW = "2026-12-15T00:00:00Z";

function stubTerminalsBackend(): TerminalsBackend {
  const terminal = {
    id: "term-1",
    cols: 120,
    rows: 40,
    status: "running" as const,
    writable: true,
    createdAt: NOW,
    updatedAt: NOW,
  };
  return {
    terminals_list: () => ({ terminals: [terminal] }),
    terminals_create: () => ({ terminal }),
    terminals_write: ({ terminalId, data }) => ({
      terminalId,
      bytesWritten: Buffer.byteLength(data, "utf8"),
    }),
    terminals_read: ({ terminalId }) => ({
      terminalId,
      status: "running",
      cols: 120,
      rows: 40,
      screen: "$ echo hi\nhi\n",
      scrollbackLines: 0,
      cursor: { row: 1, col: 0 },
      seq: 1,
    }),
    terminals_resize: ({ cols, rows }) => ({ terminal: { ...terminal, cols, rows } }),
    terminals_signal: ({ terminalId }) => ({ terminalId, signaled: true }),
    terminals_close: ({ terminalId }) => ({ terminalId, closed: true }),
    readScreenResource: (terminalId) => ({ text: `screen:${terminalId}` }),
  };
}

test("terminalsExtension registers tools and terminal://{terminalId}/screen resource template", async () => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = new McpServer(
    { name: "terms-srv", version: "1.0.0" },
    {
      extensions: [
        terminalsExtension({
          capabilities: { supportsResize: true, supportsSignals: true },
          backend: stubTerminalsBackend(),
        }),
      ],
    },
  );
  const client = new Client(
    { name: "terms-cli", version: "1.0.0" },
    { extensions: [terminalsClientExtension()] },
  );

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const api = createTerminalsClient(client);
    assert.equal(api.isSupported(), true);
    assert.equal(api.serverCapabilities()?.supportsResize, true);

    const read = await api.read({ terminalId: "term-1" });
    assert.match(read.screen, /echo hi/);

    const res = await client.readResource({ uri: "terminal://term-1/screen" });
    const first = res.contents[0];
    assert.ok("text" in first);
    assert.equal(first.text, "screen:term-1");
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
});
