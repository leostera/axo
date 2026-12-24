import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildWebviewCsp,
  handleMcpAppMessage,
  MCP_APPS_EXTENSION_ID,
  MCP_APPS_MIME_TYPE,
  MCP_APPS_PROTOCOL_VERSION,
  mcpAppHostContext,
  mcpAppHostContextNotification,
  mcpAppToolInputNotification,
  mcpAppToolMetaSchema,
  mcpAppToolResultNotification,
  parseAxoWidgetUri,
  sanitizeMcpAppResourceUrl,
  sanitizeWebviewCspDomain,
  webviewDocument,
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

test("MCP Apps host bridge delivers tool-input/tool-result on initialized, enforces tool allowlist, and handles ping + ui/* methods", async () => {
  const posted: unknown[] = [];
  let displayMode: "inline" | "fullscreen" | "pip" = "inline";
  const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const messages: string[] = [];
  const contextUpdates: unknown[] = [];

  const handlers = {
    reservedHeight: 320,
    getTheme: () => DARK_THEME,
    getDisplayMode: () => displayMode,
    availableDisplayModes: ["inline", "fullscreen"] as Array<"inline" | "fullscreen">,
    toolInfo: { id: "call-1", tool: { name: "show_weather" } },
    getToolInput: () => ({ city: "Lisbon" }),
    getToolResult: () => ({
      content: [{ type: "text", text: "22C sunny" }],
      structuredContent: { tempC: 22 },
    }),
    allowedTools: new Set(["refresh_weather"]),
    onToolCall: async (name: string, args: Record<string, unknown>) => {
      toolCalls.push({ name, args });
      return { content: [{ type: "text", text: `refreshed ${String(args.city)}` }] };
    },
    onRequestDisplayMode: (mode: "inline" | "fullscreen" | "pip") => {
      if (mode === "inline" || mode === "fullscreen") displayMode = mode;
      return displayMode;
    },
    onMessage: (msg: { role: "user"; text: string }) => {
      messages.push(msg.text);
      return true;
    },
    onUpdateModelContext: (ctx: unknown) => {
      contextUpdates.push(ctx);
    },
    postMessage: (p: unknown) => posted.push(p),
  };

  // Fullscreen hostContext honors displayMode in availableDisplayModes even when omitted.
  const fullCtx = mcpAppHostContext(DARK_THEME, { displayMode: "fullscreen" });
  assert.equal(fullCtx.displayMode, "fullscreen");
  assert.deepEqual(fullCtx.availableDisplayModes, ["fullscreen"]);

  // ui/initialize advertises availableDisplayModes and toolInfo.
  assert.equal(handleMcpAppMessage({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: {} }, handlers), true);
  const initRes = (posted.shift() as { result: Record<string, unknown> }).result;
  assert.deepEqual((initRes.hostContext as { availableDisplayModes: string[] }).availableDisplayModes, ["inline", "fullscreen"]);
  assert.deepEqual((initRes.hostContext as { toolInfo?: unknown }).toolInfo, { id: "call-1", tool: { name: "show_weather" } });

  // ui/notifications/initialized posts tool-input then tool-result.
  assert.equal(handleMcpAppMessage({ jsonrpc: "2.0", method: "ui/notifications/initialized" }, handlers), true);
  assert.deepEqual(posted.shift(), mcpAppToolInputNotification({ city: "Lisbon" }));
  assert.deepEqual(posted.shift(), mcpAppToolResultNotification({
    content: [{ type: "text", text: "22C sunny" }],
    structuredContent: { tempC: 22 },
  }));

  // ping returns empty result object.
  assert.equal(handleMcpAppMessage({ jsonrpc: "2.0", id: 2, method: "ping" }, handlers), true);
  assert.deepEqual(posted.shift(), { jsonrpc: "2.0", id: 2, result: {} });

  // ui/request-display-mode switches to fullscreen and rejects unsupported pip by returning current mode.
  assert.equal(handleMcpAppMessage({ jsonrpc: "2.0", id: 3, method: "ui/request-display-mode", params: { mode: "fullscreen" } }, handlers), true);
  assert.deepEqual(posted.shift(), { jsonrpc: "2.0", id: 3, result: { mode: "fullscreen" } });
  assert.equal(handleMcpAppMessage({ jsonrpc: "2.0", id: 4, method: "ui/request-display-mode", params: { mode: "pip" } }, handlers), true);
  assert.deepEqual(posted.shift(), { jsonrpc: "2.0", id: 4, result: { mode: "fullscreen" } });

  // ui/message forwards user text and rejects non-user role.
  assert.equal(handleMcpAppMessage({
    jsonrpc: "2.0",
    id: 5,
    method: "ui/message",
    params: { role: "user", content: [{ type: "text", text: "Show 5-day forecast" }] },
  }, handlers), true);
  assert.deepEqual(posted.shift(), { jsonrpc: "2.0", id: 5, result: {} });
  assert.deepEqual(messages, ["Show 5-day forecast"]);

  assert.equal(handleMcpAppMessage({
    jsonrpc: "2.0",
    id: 6,
    method: "ui/message",
    params: { role: "assistant", content: [{ type: "text", text: "spoof" }] },
  }, handlers), true);
  assert.equal((posted.shift() as { error?: { code?: number } }).error?.code, -32602);

  // ui/update-model-context accepts structured context.
  assert.equal(handleMcpAppMessage({
    jsonrpc: "2.0",
    id: 7,
    method: "ui/update-model-context",
    params: { structuredContent: { selectedDay: "Friday" } },
  }, handlers), true);
  assert.deepEqual(posted.shift(), { jsonrpc: "2.0", id: 7, result: {} });
  assert.equal(contextUpdates.length, 1);

  // tools/call allows allowlisted tool and rejects non-allowlisted tool before invoking callback.
  assert.equal(handleMcpAppMessage({
    jsonrpc: "2.0",
    id: 8,
    method: "tools/call",
    params: { name: "refresh_weather", arguments: { city: "Lisbon" } },
  }, handlers), true);
  await Promise.resolve();
  assert.deepEqual(toolCalls, [{ name: "refresh_weather", args: { city: "Lisbon" } }]);
  assert.deepEqual(posted.shift(), {
    jsonrpc: "2.0",
    id: 8,
    result: { content: [{ type: "text", text: "refreshed Lisbon" }] },
  });

  assert.equal(handleMcpAppMessage({
    jsonrpc: "2.0",
    id: 9,
    method: "tools/call",
    params: { name: "delete_everything", arguments: {} },
  }, handlers), true);
  assert.equal((posted.shift() as { error?: { code?: number } }).error?.code, -32602);
  assert.equal(toolCalls.length, 1);

  // tools/call rejects non-object arguments and whitespace-only names with -32602.
  assert.equal(handleMcpAppMessage({
    jsonrpc: "2.0",
    id: 10,
    method: "tools/call",
    params: { name: "refresh_weather", arguments: ["not-an-object"] as unknown as Record<string, unknown> },
  }, handlers), true);
  assert.equal((posted.shift() as { error?: { code?: number } }).error?.code, -32602);

  assert.equal(handleMcpAppMessage({
    jsonrpc: "2.0",
    id: 11,
    method: "tools/call",
    params: { name: "   ", arguments: {} },
  }, handlers), true);
  assert.equal((posted.shift() as { error?: { code?: number } }).error?.code, -32602);

  // tools/call propagates structured error.code when onToolCall rejects.
  const typedErrHandlers = {
    ...handlers,
    allowedTools: undefined,
    onToolCall: async () => {
      const err = new Error("Unsupported tool calls") as Error & { code: number };
      err.code = -32601;
      throw err;
    },
  };
  assert.equal(handleMcpAppMessage({
    jsonrpc: "2.0",
    id: 12,
    method: "tools/call",
    params: { name: "refresh_weather", arguments: {} },
  }, typedErrHandlers), true);
  await Promise.resolve();
  assert.deepEqual(posted.shift(), {
    jsonrpc: "2.0",
    id: 12,
    error: { code: -32601, message: "Unsupported tool calls" },
  });
});

test("webviewDocument applies sanitized _meta.ui.csp domains and rejects CSP injection", () => {
  const csp = buildWebviewCsp({
    resourceDomains: [
      "https://charts.example.com",
      "https://*.assets.example.com",
      "http://insecure.example.com",
      "https://evil.example; script-src 'unsafe-eval'",
      "https://localhost:8443",
      "https://127.0.0.1",
      "https://*.com",
    ],
    connectDomains: [
      "https://api.example.com",
      "wss://stream.example.com",
      "javascript:alert(1)",
    ],
    frameDomains: ["https://embed.example.com", "wss://not-a-frame.example.com"],
    baseUriDomains: ["https://base.example.com"],
  });

  assert.match(csp, /script-src 'unsafe-inline' https:\/\/charts\.example\.com https:\/\/\*\.assets\.example\.com;/);
  assert.match(csp, /connect-src https:\/\/api\.example\.com wss:\/\/stream\.example\.com;/);
  assert.match(csp, /frame-src https:\/\/embed\.example\.com;/);
  assert.match(csp, /base-uri https:\/\/base\.example\.com/);
  assert.equal(csp.includes("unsafe-eval"), false);
  assert.equal(csp.includes("insecure.example.com"), false);
  assert.equal(csp.includes("localhost"), false);
  assert.equal(csp.includes("127.0.0.1"), false);
  assert.equal(csp.includes("https://*.com"), false);
  assert.equal(csp.includes("javascript:"), false);
  assert.equal(csp.includes("not-a-frame"), false);

  const doc = webviewDocument("<p>app</p>", DARK_THEME, {
    csp: { resourceDomains: ["https://charts.example.com"], connectDomains: ["https://api.example.com"] },
  });
  assert.match(doc, /content="default-src 'none'; script-src 'unsafe-inline' https:\/\/charts\.example\.com;/);
  assert.match(doc, /connect-src https:\/\/api\.example\.com;/);
  assert.match(doc, /frame-src 'none';/);

  assert.equal(sanitizeWebviewCspDomain("https://cdn.example.com/v1/"), "https://cdn.example.com/v1/");
  assert.equal(sanitizeWebviewCspDomain("https://cdn.example.com/../etc"), null);
  assert.equal(sanitizeWebviewCspDomain("wss://ws.example.com"), null);
  assert.equal(sanitizeWebviewCspDomain("wss://ws.example.com", { allowWss: true }), "wss://ws.example.com");
  // Shorthand, octal, hex, and raw IPv4/IPv6 literals are all rejected.
  for (const bad of [
    "https://127.1",
    "https://0177.0.0.1",
    "https://169.254.43518",
    "https://0x7f000001",
    "https://2130706433",
    "https://1.1.1.1",
    "https://[::1]",
    "https://foo.internal",
  ]) {
    assert.equal(sanitizeWebviewCspDomain(bad), null, `expected ${bad} to be rejected`);
  }

  // resourceUrl allowlist rejects arbitrary /api/* routes, traversal, and cross-origin URLs.
  assert.equal(
    sanitizeMcpAppResourceUrl("/api/v1/account/mcpfs/resources/read?server=linear&uri=ui%3A%2F%2Flinear%2Fboard"),
    "/api/v1/account/mcpfs/resources/read?server=linear&uri=ui%3A%2F%2Flinear%2Fboard",
  );
  for (const badUrl of [
    "/api/v1/account/providers",
    "/api/v1/account/mcpfs/resources/read/../../providers",
    "/api/v1/account/mcpfs/resources/read\\evil",
    "//evil.example/api/v1/account/mcpfs/resources/read",
    "https://evil.example/api/v1/account/mcpfs/resources/read",
    "/api/v1/account/mcpfs/resources/read#frag",
  ]) {
    assert.equal(sanitizeMcpAppResourceUrl(badUrl), null, `expected ${badUrl} to be rejected`);
  }

  const hex = "ab".repeat(32);
  assert.deepEqual(parseAxoWidgetUri(`ui://axo/widget/${hex}`), { asset: `sha256:${hex}`, hex });
  assert.equal(parseAxoWidgetUri("ui://other/widget/123"), null);
});
