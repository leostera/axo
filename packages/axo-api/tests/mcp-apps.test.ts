import assert from "node:assert/strict";
import { test } from "node:test";
import {
  handleMcpAppMessage,
  MCP_APPS_EXTENSION_ID,
  MCP_APPS_MIME_TYPE,
  MCP_APPS_PROTOCOL_VERSION,
  mcpAppHostContextNotification,
  mcpAppToolMetaSchema,
  type WebviewTheme,
} from "../src/index.ts";

const DARK_THEME: WebviewTheme = {
  scheme: "dark",
  reducedMotion: false,
  vars: {
    "--fg": "#f5f5f7",
    "--bg": "transparent",
    "--accent": "#77b9ff",
    "--font": "Inter, sans-serif",
  },
};

test("MCP Apps host bridge handles ui/initialize, size-changed, open-link, and tools/call gating", async () => {
  const posted: unknown[] = [];
  let resizedTo: number | null = null;
  let openedUrl: string | null = null;
  let initialized = false;

  const handlers = {
    reservedHeight: 320,
    getTheme: () => DARK_THEME,
    onResize: (h: number) => { resizedTo = h; },
    onOpenLink: (u: string) => { openedUrl = u; return true; },
    onInitialized: () => { initialized = true; },
    postMessage: (p: unknown) => posted.push(p),
  };

  assert.equal(MCP_APPS_EXTENSION_ID, "io.modelcontextprotocol/ui");
  assert.equal(MCP_APPS_MIME_TYPE, "text/html;profile=mcp-app");

  // 1. ui/initialize returns protocol version, hostInfo, and theme hostContext.
  assert.equal(handleMcpAppMessage({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: {} }, handlers), true);
  const initReply = posted[0] as { id: number; result: { protocolVersion: string; hostContext: { theme: string; styles: { variables: Record<string, string> } } } };
  assert.equal(initReply.id, 1);
  assert.equal(initReply.result.protocolVersion, MCP_APPS_PROTOCOL_VERSION);
  assert.equal(initReply.result.hostContext.theme, "dark");
  assert.equal(initReply.result.hostContext.styles.variables["--color-text-primary"], "#f5f5f7");

  // 2. ui/notifications/initialized triggers callback.
  assert.equal(handleMcpAppMessage({ jsonrpc: "2.0", method: "ui/notifications/initialized" }, handlers), true);
  assert.equal(initialized, true);

  // 3. ui/notifications/size-changed clamps height cleanly.
  assert.equal(handleMcpAppMessage({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: 99999 } }, handlers), true);
  assert.equal(resizedTo, 4000);

  // 4. ui/open-link allows https:// and blocks javascript:.
  assert.equal(handleMcpAppMessage({ jsonrpc: "2.0", id: 2, method: "ui/open-link", params: { url: "https://axo.leostera.dev/docs" } }, handlers), true);
  assert.equal(openedUrl, "https://axo.leostera.dev/docs");
  assert.deepEqual(posted[1], { jsonrpc: "2.0", id: 2, result: {} });

  assert.equal(handleMcpAppMessage({ jsonrpc: "2.0", id: 3, method: "ui/open-link", params: { url: "javascript:alert(1)" } }, handlers), true);
  assert.deepEqual(posted[2], { jsonrpc: "2.0", id: 3, result: { isError: true } });

  // 5. tools/call is refused when no tool bridge is wired (public/static widgets).
  assert.equal(handleMcpAppMessage({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "danger" } }, handlers), true);
  assert.equal((posted[3] as { error?: { code?: number } }).error?.code, -32601);

  // 6. Theme notification uses standard method name.
  const note = mcpAppHostContextNotification(DARK_THEME);
  assert.equal(note.method, "ui/notifications/host-context-changed");
  assert.equal(note.params.theme, "dark");

  // 7. Tool metadata schema enforces ui:// URI.
  assert.equal(mcpAppToolMetaSchema.safeParse({ resourceUri: "ui://axo/widget/abc" }).success, true);
  assert.equal(mcpAppToolMetaSchema.safeParse({ resourceUri: "https://evil.example/app" }).success, false);
});
