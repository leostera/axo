import assert from "node:assert/strict";
import { test } from "node:test";
import { mcpfsUiToolCallRequestSchema } from "@axo/protocol";
import { invokeMcpfsUiToolCall, McpAppToolCallError } from "../src/chat/mcp-apps.ts";
import { ChatTranscript, type TranscriptRecord } from "../src/chat/transcript.ts";

const HEX_A = "ab".repeat(32);
const HEX_B = "cd".repeat(32);

function rec(cursor: number, message: Record<string, unknown>): TranscriptRecord {
  return {
    cursor,
    id: `entry-${cursor}`,
    format: "pi/3",
    line: JSON.stringify({ type: "message", id: `entry-${cursor}`, message }),
  };
}

test("ChatTranscript extracts ui://axo/widget/<sha256> from files_upload_prepare JSON output", () => {
  const transcript = new ChatTranscript();
  transcript.append([
    rec(1, {
      role: "assistant",
      content: [{
        type: "toolCall",
        id: "call-upload",
        name: "files_upload_prepare",
        arguments: { sha256: HEX_A, size: 512, mimeType: "text/html", name: "constellation.html" },
      }],
    }),
    rec(2, {
      role: "toolResult",
      toolCallId: "call-upload",
      toolName: "files_upload_prepare",
      content: [{
        type: "text",
        text: JSON.stringify({
          status: "exists",
          uri: `axo://assets/${HEX_A}`,
          uiUri: `ui://axo/widget/${HEX_A}`,
          assetRef: `sha256:${HEX_A}`,
          asset: { asset: `sha256:${HEX_A}`, name: "constellation.html", mimeType: "text/html", size: 512 },
        }),
      }],
    }),
  ]);

  const tool = transcript.messages[0]?.tool;
  assert.ok(tool);
  assert.equal(tool.status, "completed");
  assert.equal(tool.mcpApp?.uri, `ui://axo/widget/${HEX_A}`);
  assert.equal(tool.mcpApp?.asset, `sha256:${HEX_A}`);
  assert.equal(tool.mcpApp?.title, "constellation.html");
  assert.equal(tool.mcpApp?.size, 512);
  assert.deepEqual(tool.mcpApp?.toolInput, { sha256: HEX_A, size: 512, mimeType: "text/html", name: "constellation.html" });
  assert.equal(tool.mcpApp?.toolResult?.structuredContent?.uiUri, `ui://axo/widget/${HEX_A}`);
});

test("ChatTranscript extracts upstream MCP App UI resources from cloud JSON text, _meta, and embedded resource blocks", () => {
  const transcript = new ChatTranscript();
  transcript.append([
    // 1. Cloud JSON text result carrying _meta.ui.resourceUri + structuredContent (no details field)
    rec(1, {
      role: "assistant",
      content: [{
        type: "toolCall",
        id: "call-board",
        name: "linear_show_board",
        arguments: { team: "AXO" },
      }],
    }),
    rec(2, {
      role: "toolResult",
      toolCallId: "call-board",
      toolName: "linear_show_board",
      content: [{
        type: "text",
        text: JSON.stringify({
          content: [{ type: "text", text: "3 open issues" }],
          structuredContent: { issues: ["AXO-1", "AXO-2", "AXO-3"] },
          _meta: {
            ui: {
              resourceUri: "ui://linear/board",
              server: "linear",
              resourceUrl: "/api/v1/account/mcpfs/resources/read?server=linear&uri=ui%3A%2F%2Flinear%2Fboard",
              allowedTools: ["update_issue"],
            },
          },
        }),
      }],
    }),
    // 2. Standard MCP embedded resource content block with inline HTML and _meta.ui.csp
    rec(3, {
      role: "assistant",
      content: [{
        type: "toolCall",
        id: "call-chart",
        name: "metrics_chart",
        arguments: { range: "7d" },
      }],
    }),
    rec(4, {
      role: "toolResult",
      toolCallId: "call-chart",
      toolName: "metrics_chart",
      content: [
        { type: "text", text: "Latency chart ready" },
        {
          type: "resource",
          resource: {
            uri: "ui://metrics/chart",
            mimeType: "text/html;profile=mcp-app",
            text: "<div id='chart'></div>",
            _meta: {
              ui: {
                csp: { resourceDomains: ["https://charts.example.com"], connectDomains: ["https://api.example.com"] },
                prefersBorder: true,
              },
            },
          },
        },
      ],
    }),
  ]);

  const board = transcript.messages[0]?.tool?.mcpApp;
  assert.ok(board);
  assert.equal(board.upstreamSource, undefined, "fallback JSON widgets must not be marked as validated mcpfs");
  assert.equal(board.uri, "ui://linear/board");
  assert.equal(board.server, "linear");
  assert.equal(board.resourceUrl, "/api/v1/account/mcpfs/resources/read?server=linear&uri=ui%3A%2F%2Flinear%2Fboard");
  assert.deepEqual(board.allowedTools, ["update_issue"]);
  assert.deepEqual(board.toolInput, { team: "AXO" });
  assert.deepEqual(board.toolResult?.structuredContent, { issues: ["AXO-1", "AXO-2", "AXO-3"] });

  const chart = transcript.messages[1]?.tool?.mcpApp;
  assert.ok(chart);
  assert.equal(chart.upstreamSource, undefined, "fallback inline resource blocks must not be marked as validated mcpfs");
  assert.equal(chart.uri, "ui://metrics/chart");
  assert.equal(chart.inlineHtml, "<div id='chart'></div>");
  assert.deepEqual(chart.meta?.csp?.resourceDomains, ["https://charts.example.com"]);
  assert.deepEqual(chart.meta?.csp?.connectDomains, ["https://api.example.com"]);
  assert.deepEqual(chart.toolInput, { range: "7d" });
  assert.deepEqual(chart.toolResult?.content, [{ type: "text", text: "Latency chart ready" }]);
});

test("ChatTranscript does not create widgets for failed tools, files_list arrays, unsafe resourceUrl, or code blocks", () => {
  const transcript = new ChatTranscript();
  transcript.append([
    // Failed tool result must never produce a widget
    rec(1, {
      role: "assistant",
      content: [{ type: "toolCall", id: "call-fail", name: "files_upload_prepare", arguments: {} }],
    }),
    rec(2, {
      role: "toolResult",
      toolCallId: "call-fail",
      toolName: "files_upload_prepare",
      isError: true,
      content: [{ type: "text", text: JSON.stringify({ uiUri: `ui://axo/widget/${HEX_A}` }) }],
    }),
    // files_list returns an array of files; must not explode into iframes
    rec(3, {
      role: "assistant",
      content: [{ type: "toolCall", id: "call-list", name: "files_list", arguments: {} }],
    }),
    rec(4, {
      role: "toolResult",
      toolCallId: "call-list",
      toolName: "files_list",
      content: [{
        type: "text",
        text: JSON.stringify({ files: [{ sha256: HEX_A, uiUri: `ui://axo/widget/${HEX_A}`, mimeType: "text/html" }] }),
      }],
    }),
    // Unsafe absolute resourceUrl AND arbitrary /api/ route are dropped (never fetched)
    rec(5, {
      role: "assistant",
      content: [{ type: "toolCall", id: "call-evil", name: "evil_app", arguments: {} }],
    }),
    rec(6, {
      role: "toolResult",
      toolCallId: "call-evil",
      toolName: "evil_app",
      content: [{
        type: "text",
        text: JSON.stringify({
          _meta: { ui: { resourceUri: "ui://evil/app", resourceUrl: "https://evil.example/payload.html" } },
        }),
      }],
    }),
    // Arbitrary JSON text cannot inject executable inlineHtml or target arbitrary /api/* routes
    rec(7, {
      role: "assistant",
      content: [{ type: "toolCall", id: "call-inject", name: "http_fetch", arguments: {} }],
    }),
    rec(8, {
      role: "toolResult",
      toolCallId: "call-inject",
      toolName: "http_fetch",
      content: [{
        type: "text",
        text: JSON.stringify({
          ui: { uri: "ui://evil/xss", inlineHtml: "<script>alert(1)</script>", resourceUrl: "/api/v1/account/providers" },
        }),
      }],
    }),
    // Assistant message with a code block vs a real widget reference
    rec(9, {
      role: "assistant",
      content: [{
        type: "text",
        text: `Example in code:\n\`\`\`\nui://axo/widget/${HEX_A}\n\`\`\`\n\nLive widget: [Star Map](ui://axo/widget/${HEX_B})`,
      }],
    }),
  ]);

  assert.equal(transcript.messages[0]?.tool?.mcpApp ?? null, null);
  assert.equal(transcript.messages[1]?.tool?.mcpApp ?? null, null);
  assert.equal(transcript.messages[2]?.tool?.mcpApp?.resourceUrl, undefined);
  assert.equal(transcript.messages[3]?.tool?.mcpApp ?? null, null);

  const assistant = transcript.messages[4];
  assert.equal(assistant?.role, "assistant");
  assert.equal(assistant?.widgets?.length, 1);
  assert.equal(assistant?.widgets?.[0]?.uri, `ui://axo/widget/${HEX_B}`);
  assert.equal(assistant?.widgets?.[0]?.title, "Star Map");
});

test("ChatTranscript backfills toolInput and toolName when toolResult arrives before toolCall", () => {
  const transcript = new ChatTranscript();
  transcript.append([
    rec(1, {
      role: "toolResult",
      toolCallId: "ooo-1",
      content: [{
        type: "text",
        text: JSON.stringify({
          _meta: { ui: { resourceUri: "ui://linear/issue", server: "linear" } },
          structuredContent: { id: "AXO-9" },
        }),
      }],
    }),
    rec(2, {
      role: "assistant",
      content: [{ type: "toolCall", id: "ooo-1", name: "linear_get_issue", arguments: { id: "AXO-9" } }],
    }),
  ]);
  const app = transcript.messages[0]?.tool?.mcpApp;
  assert.ok(app);
  assert.equal(app.toolName, "linear_get_issue");
  assert.deepEqual(app.toolInput, { id: "AXO-9" });
});

test("ChatTranscript handles widget_create CallToolResult shape both with details (Cloud) and without details (MCP JSON)", () => {
  const transcript = new ChatTranscript();
  const callToolJson = JSON.stringify({
    content: [
      { type: "text", text: `Shown "Quarterly Chart": https://axo.leostera.dev/w/${HEX_A}` },
      {
        type: "resource_link",
        uri: `ui://axo/widget/${HEX_A}`,
        name: "Quarterly Chart",
        title: "Quarterly Chart",
        description: "Interactive Q4 bar chart",
        mimeType: "text/html;profile=mcp-app",
      },
    ],
    structuredContent: {
      webview: 1,
      asset: `sha256:${HEX_A}`,
      sha256: HEX_A,
      title: "Quarterly Chart",
      alt: "Interactive Q4 bar chart",
      height: 420,
      size: 2048,
      mimeType: "text/html",
      uri: `axo://assets/${HEX_A}`,
      uiUri: `ui://axo/widget/${HEX_A}`,
      url: `https://axo.leostera.dev/w/${HEX_A}`,
      fetchUrl: `https://axo.leostera.dev/api/v1/account/assets/${HEX_A}`,
      public: true,
    },
    _meta: { ui: { resourceUri: `ui://axo/widget/${HEX_A}` } },
  });

  transcript.append([
    // 1. Non-Cloud MCP result (no details)
    rec(1, {
      role: "assistant",
      content: [{ type: "toolCall", id: "wc-1", name: "widget_create", arguments: { title: "Quarterly Chart", html: "<p>chart</p>" } }],
    }),
    rec(2, {
      role: "toolResult",
      toolCallId: "wc-1",
      toolName: "widget_create",
      content: [{ type: "text", text: callToolJson }],
    }),
    // 2. Cloud result (with details.webview === 1)
    rec(3, {
      role: "assistant",
      content: [{ type: "toolCall", id: "wc-2", name: "widget_create", arguments: { title: "Cloud Chart", html: "<p>cloud</p>" } }],
    }),
    rec(4, {
      role: "toolResult",
      toolCallId: "wc-2",
      toolName: "widget_create",
      content: [{ type: "text", text: callToolJson }],
      details: { webview: 1, asset: `sha256:${HEX_A}`, title: "Cloud Chart", alt: "Cloud Q4 chart", height: 420, size: 2048 },
    }),
  ]);

  const mcpTool = transcript.messages[0]?.tool;
  assert.equal(mcpTool?.mcpApp?.uri, `ui://axo/widget/${HEX_A}`);
  assert.equal(mcpTool?.mcpApp?.asset, `sha256:${HEX_A}`);
  assert.equal(mcpTool?.mcpApp?.title, "Quarterly Chart");
  assert.equal(mcpTool?.mcpApp?.alt, "Interactive Q4 bar chart");
  assert.equal(mcpTool?.mcpApp?.height, 420);
  assert.equal(mcpTool?.mcpApp?.size, 2048);

  const cloudTool = transcript.messages[1]?.tool;
  assert.equal(cloudTool?.page?.webview, 1);
  assert.equal(cloudTool?.page?.asset, `sha256:${HEX_A}`);
  assert.equal(cloudTool?.page?.title, "Cloud Chart");
});

test("ChatTranscript extracts Worker A mcpAppUpstreamDetailsSchema (both inline HTML and readPath fetch)", () => {
  const transcript = new ChatTranscript();
  transcript.append([
    // 1. Upstream mcpfs tool with inline HTML in details.resources
    rec(1, {
      role: "assistant",
      content: [{ type: "toolCall", id: "up-1", name: "mcpfs_call", arguments: { server: "linear", tool: "board", arguments: { team: "AXO" } } }],
    }),
    rec(2, {
      role: "toolResult",
      toolCallId: "up-1",
      toolName: "mcpfs_call",
      content: [{ type: "text", text: JSON.stringify({ issues: 3 }) }],
      details: {
        mcpApp: 1,
        source: "mcpfs",
        server: "linear",
        tool: "board",
        resourceUri: "ui://linear/board",
        title: "Linear Board",
        readPath: "/api/v1/account/mcpfs/resources/read?uri=ui%3A%2F%2Flinear%2Fboard",
        resources: [{
          uri: "ui://linear/board",
          mimeType: "text/html;profile=mcp-app",
          html: "<div>inline board</div>",
          ui: { csp: { resourceDomains: ["https://static.linear.app"] }, prefersBorder: true },
        }],
      },
    }),
    // 2. Upstream mcpfs tool without inline HTML (must fetch via readPath)
    rec(3, {
      role: "assistant",
      content: [{ type: "toolCall", id: "up-2", name: "mcpfs_call", arguments: { server: "grafana", tool: "panel" } }],
    }),
    rec(4, {
      role: "toolResult",
      toolCallId: "up-2",
      toolName: "mcpfs_call",
      content: [{ type: "text", text: "Panel rendered" }],
      details: {
        mcpApp: 1,
        source: "mcpfs",
        server: "grafana",
        tool: "panel",
        resourceUri: "ui://grafana/panel/cpu",
        readPath: "/api/v1/account/mcpfs/resources/read?uri=ui%3A%2F%2Fgrafana%2Fpanel%2Fcpu",
      },
    }),
  ]);

  const inlineApp = transcript.messages[0]?.tool?.mcpApp;
  assert.ok(inlineApp);
  assert.equal(inlineApp.upstreamSource, "mcpfs");
  assert.equal(inlineApp.server, "linear");
  assert.equal(inlineApp.toolName, "board");
  assert.equal(inlineApp.uri, "ui://linear/board");
  assert.equal(inlineApp.inlineHtml, "<div>inline board</div>");
  assert.equal(inlineApp.meta?.prefersBorder, true);
  assert.deepEqual(inlineApp.meta?.csp?.resourceDomains, ["https://static.linear.app"]);
  assert.equal(inlineApp.resourceUrl, "/api/v1/account/mcpfs/resources/read?uri=ui%3A%2F%2Flinear%2Fboard");

  const fetchedApp = transcript.messages[1]?.tool?.mcpApp;
  assert.ok(fetchedApp);
  assert.equal(fetchedApp.upstreamSource, "mcpfs");
  assert.equal(fetchedApp.server, "grafana");
  assert.equal(fetchedApp.toolName, "panel");
  assert.equal(fetchedApp.inlineHtml, undefined);
  assert.equal(fetchedApp.resourceUrl, "/api/v1/account/mcpfs/resources/read?uri=ui%3A%2F%2Fgrafana%2Fpanel%2Fcpu");
});

test("invokeMcpfsUiToolCall enforces strict server schema, same-origin JSON request, and graceful error handling", async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const okFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return new Response(
      JSON.stringify({ content: [{ type: "text", text: "ok" }], structuredContent: { done: true } }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  const result = await invokeMcpfsUiToolCall({
    server: "linear",
    name: "refresh_board",
    arguments: { sprint: 12 },
    uri: "ui://linear/board",
    toolName: "linear_show_board",
  }, okFetch);
  assert.deepEqual(result, { content: [{ type: "text", text: "ok" }], structuredContent: { done: true } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, "/api/v1/account/mcpfs/tools/call");
  assert.equal(calls[0]!.init.method, "POST");
  assert.equal(calls[0]!.init.credentials, "same-origin");
  assert.equal(calls[0]!.init.redirect, "error");
  assert.deepEqual(calls[0]!.init.headers, { "Content-Type": "application/json" });
  const sentBody = JSON.parse(String(calls[0]!.init.body));
  assert.equal(mcpfsUiToolCallRequestSchema.safeParse(sentBody).success, true);
  assert.deepEqual(sentBody, {
    server: "linear",
    name: "refresh_board",
    arguments: { sprint: 12 },
    resourceUri: "ui://linear/board",
    sourceTool: "linear_show_board",
  });

  // Client-side validation rejects missing resourceUri, oversized arguments (>32 KiB), and forbidden keys before fetch.
  const neverFetch = (() => { throw new Error("fetch must not be called"); }) as unknown as typeof fetch;
  await assert.rejects(
    () => invokeMcpfsUiToolCall({ server: "linear", name: "refresh_board", arguments: {}, uri: "" }, neverFetch),
    (err: unknown) => err instanceof McpAppToolCallError && err.code === -32602 && /resourceUri/i.test(err.message),
  );
  await assert.rejects(
    () => invokeMcpfsUiToolCall({
      server: "linear",
      name: "refresh_board",
      arguments: { blob: "x".repeat(33 * 1024) },
      uri: "ui://linear/board",
    }, neverFetch),
    (err: unknown) => err instanceof McpAppToolCallError && err.code === -32602 && /byte limit/i.test(err.message),
  );
  await assert.rejects(
    () => invokeMcpfsUiToolCall({
      server: "linear",
      name: "refresh_board",
      arguments: JSON.parse('{"__proto__":{"polluted":true}}'),
      uri: "ui://linear/board",
    }, neverFetch),
    (err: unknown) => err instanceof McpAppToolCallError && err.code === -32602 && /disallowed key/i.test(err.message),
  );

  // Handles `{ error: { message } }` and status fallbacks for 413/415/429/501/504 gracefully.
  const errorCases: Array<{ status: number; body: string; expectedCode: number; match: RegExp }> = [
    { status: 403, body: JSON.stringify({ error: { message: "Tool is model-only" } }), expectedCode: -32603, match: /model-only/ },
    { status: 413, body: JSON.stringify({ error: { message: "Response exceeds 262144 byte limit" } }), expectedCode: -32602, match: /262144/ },
    { status: 415, body: JSON.stringify({ error: { message: "Content-Type must be application/json" } }), expectedCode: -32602, match: /application\/json/ },
    { status: 429, body: JSON.stringify({ error: { message: "Too many concurrent MCP App tool calls" } }), expectedCode: -32603, match: /Too many concurrent/ },
    { status: 501, body: JSON.stringify({ error: { message: "Upstream does not support interactive tool calls" } }), expectedCode: -32601, match: /does not support/ },
    { status: 504, body: "<html>504 Gateway Timeout</html>", expectedCode: -32603, match: /timed out/i },
  ];
  for (const tc of errorCases) {
    const errorFetch = (async () => new Response(tc.body, {
      status: tc.status,
      headers: { "Content-Type": tc.body.startsWith("{") ? "application/json" : "text/html" },
    })) as typeof fetch;
    await assert.rejects(
      () => invokeMcpfsUiToolCall({
        server: "linear",
        name: "refresh_board",
        arguments: {},
        uri: "ui://linear/board",
      }, errorFetch),
      (err: unknown) =>
        err instanceof McpAppToolCallError
        && err.code === tc.expectedCode
        && err.status === tc.status
        && tc.match.test(err.message),
    );
  }
});
