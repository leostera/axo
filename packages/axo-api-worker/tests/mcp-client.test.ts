import assert from "node:assert/strict";
import { test } from "node:test";
import { callTool, initialize, listResources, listTools, McpAuthRequired, McpError, McpOutcomeUnknown, readResource } from "../src/apps/mcp-client";

/**
 * RFD0016, third-party apps: the MCP client is the official SDK's, with Axo's fetch around
 * it. These pin what that fetch adds: the credential, no held-open stream, no redirects, a bounded
 * answer, and which failures leave a call's outcome unknown.
 */

const URL_ = "https://mcp.example.com/mcp";
type Seen = { method: string; headers: Headers; body: { id?: number; method?: string; params?: unknown } | null };

function server(answer: (message: { id?: number; method?: string; params?: unknown }, request: Request) => Response | Promise<Response> | null = () => null) {
  const seen: Seen[] = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const text = request.method === "POST" ? await request.text() : "";
    const body = text ? (JSON.parse(text) as { id?: number; method?: string; params?: unknown }) : null;
    seen.push({ method: request.method, headers: request.headers, body });
    if (request.method !== "POST" || !body) return new Response(null, { status: 405 });
    const custom = await answer(body, request);
    if (custom) return custom;
    if (body.id === undefined) return new Response(null, { status: 202 });
    const json = (result: unknown, headers: Record<string, string> = {}) =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), { headers: { "Content-Type": "application/json", ...headers } });
    if (body.method === "initialize") return json({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1", icons: [{ src: "https://mcp.example.com/icon.png" }] } }, { "Mcp-Session-Id": "s-1" });
    // A tool without an input schema, as some servers send, is still listed.
    if (body.method === "tools/list") return json({ tools: [{ name: "search", inputSchema: { type: "object" } }, { name: "loose" }] });
    if (body.method === "tools/call" && (body.params as { name?: string }).name === "missing") {
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32602, message: "Unknown tool: missing" } }), { headers: { "Content-Type": "application/json" } });
    }
    if (body.method === "tools/call") return json({ content: [{ type: "text", text: "{\"ok\":true}" }] });
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "Method not found" } }), { headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return { seen, fetcher };
}

test("a session negotiates the version, keeps the server's session and token on every request, and holds no stream open", async () => {
  const { seen, fetcher } = server();
  const session = await initialize(URL_, "token-1", fetcher);
  assert.deepEqual(session.icons, ["https://mcp.example.com/icon.png"]);
  assert.deepEqual((await listTools(session)).map((t) => t.name), ["search", "loose"]);
  assert.deepEqual(await callTool(session, "search", { q: "x" }), { content: [{ type: "text", text: "{\"ok\":true}" }] });
  const posts = seen.filter((s) => s.method === "POST");
  assert.deepEqual(posts.map((s) => s.body?.method), ["initialize", "notifications/initialized", "tools/list", "tools/call"]);
  assert.ok(posts.every((s) => s.headers.get("Authorization") === "Bearer token-1"));
  assert.ok(posts.slice(1).every((s) => s.headers.get("Mcp-Session-Id") === "s-1" && s.headers.get("MCP-Protocol-Version") === "2025-06-18"));
  // The SDK's GET for server notifications never leaves the Worker.
  assert.equal(seen.some((s) => s.method === "GET"), false);
});

test("cancelling one MCP request aborts its HTTP fetch, not a different run on the shared session", async () => {
  let ready!: () => void;
  const started = new Promise<void>(resolve => { ready = resolve; });
  let aborted = false;
  const fake = server((message, request) => {
    if (message.method !== "tools/call" || (message.params as { name?: string }).name !== "slow") return null;
    return new Promise<Response>((_resolve, reject) => {
      request.signal.addEventListener("abort", () => { aborted = true; reject(request.signal.reason); }, { once: true });
      ready();
    });
  });
  const session = await initialize(URL_, "token", fake.fetcher);
  const first = new AbortController();
  const second = new AbortController();
  const pending = assert.rejects(callTool(session, "slow", {}, undefined, first.signal), McpOutcomeUnknown);
  await started;
  const independent = callTool(session, "search", {}, undefined, second.signal);
  first.abort(new Error("run ended"));
  await pending;
  assert.equal(aborted, true, "the transport's fetch, not just the SDK response wait, was cancelled");
  assert.deepEqual(await independent, { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] });
  assert.equal(second.signal.aborted, false);
  assert.equal(session.requests.size, 0);
  for (const sent of fake.seen.filter(item => item.body?.method === "tools/call")) {
    assert.equal((sent.body?.params as { _meta?: unknown })._meta, undefined, "private scope IDs never reach the provider");
  }
  await session.client.close();
});

test("a 401 asks for sign-in with the server's challenge, a redirect is refused, and a JSON-RPC error is the server's", async () => {
  const challenge = 'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"';
  const unauthorized = server(() => new Response(null, { status: 401, headers: { "WWW-Authenticate": challenge } }));
  const refused = await initialize(URL_, null, unauthorized.fetcher).then(() => null, (error: unknown) => error);
  assert.ok(refused instanceof McpAuthRequired);
  assert.equal(refused.wwwAuthenticate, challenge);

  const moved = server(() => new Response(null, { status: 307, headers: { Location: "https://elsewhere.example.com/mcp" } }));
  await assert.rejects(initialize(URL_, null, moved.fetcher), (error) => error instanceof McpError && /redirected \(HTTP 307\); add it at its new URL/.test(error.message));

  const session = await initialize(URL_, null, server().fetcher);
  await assert.rejects(callTool(session, "missing", {}), (error) => error instanceof McpError && error.code === -32602 && error.message === "Unknown tool: missing");
});

test("a request that may have reached the server without an answer is unknown, and an oversized answer is refused", async () => {
  // The connection drops once the call is sent.
  let drop = false;
  const flaky = server((message) => {
    if (drop && message.method === "tools/call") throw new TypeError("connection reset");
    return null;
  });
  const session = await initialize(URL_, null, flaky.fetcher);
  drop = true;
  await assert.rejects(callTool(session, "search", {}), McpOutcomeUnknown);

  // An SSE stream that ends without the call's answer does not wait for the timeout.
  const silent = server((message) => (message.method === "tools/call"
    ? new Response("event: message\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\",\"params\":{}}\n\n", { headers: { "Content-Type": "text/event-stream" } })
    : null));
  const quiet = await initialize(URL_, null, silent.fetcher);
  const started = Date.now();
  await assert.rejects(callTool(quiet, "search", {}), McpOutcomeUnknown);
  assert.ok(Date.now() - started < 5_000);

  const huge = server((message) => (message.method === "tools/list"
    ? new Response(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { tools: [{ name: "x".repeat(5 * 1_048_576) }] } }), { headers: { "Content-Type": "application/json" } })
    : null));
  const big = await initialize(URL_, null, huge.fetcher);
  await assert.rejects(listTools(big), (error) => error instanceof McpError && /larger than/.test(error.message));
});

test("standard MCP elicitation/create (form and URL modes) advertises capability and round-trips over SSE", async () => {
  const receivedRequests: unknown[] = [];
  const elicitationReplies: unknown[] = [];
  let finishStream!: (result: unknown) => void;

  const fake = server((message) => {
    // Client sends JSON-RPC response back to server's elicitation/create request (no `method`, has `id`).
    if (!message.method && message.id !== undefined) {
      elicitationReplies.push(message);
      finishStream(message);
      return new Response(null, { status: 202 });
    }
    if (message.method === "tools/call") {
      const name = (message.params as { name?: string }).name;
      const elicitReq = name === "ask_form"
        ? {
            jsonrpc: "2.0",
            id: "srv-elicit-1",
            method: "elicitation/create",
            params: {
              mode: "form",
              message: "Select environment",
              requestedSchema: {
                type: "object",
                properties: {
                  env: { type: "string", enum: ["staging", "prod"] },
                  dryRun: { type: "boolean" },
                },
                required: ["env"],
              },
            },
          }
        : name === "ask_url"
          ? {
              jsonrpc: "2.0",
              id: "srv-elicit-2",
              method: "elicitation/create",
              params: {
                mode: "url",
                elicitationId: "11111111-1111-4111-8111-111111111111",
                message: "Sign in to GitHub",
                url: "https://github.com/login/oauth/authorize",
              },
            }
          : {
              jsonrpc: "2.0",
              id: "srv-elicit-3",
              method: "elicitation/create",
              params: {
                mode: "url",
                elicitationId: "22222222-2222-4222-8222-222222222222",
                message: "Unsafe link",
                url: "javascript:alert(1)",
              },
            };

      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(`event: message\ndata: ${JSON.stringify(elicitReq)}\n\n`));
          finishStream = (reply) => {
            controller.enqueue(
              encoder.encode(
                `event: message\ndata: ${JSON.stringify({
                  jsonrpc: "2.0",
                  id: message.id,
                  result: { content: [{ type: "text", text: JSON.stringify(reply) }] },
                })}\n\n`,
              ),
            );
            controller.close();
          };
        },
      });
      return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
    }
    return null;
  });

  const session = await initialize(URL_, "tok", fake.fetcher, {
    onElicit: async (req) => {
      receivedRequests.push(req);
      if (req.mode === "form") {
        return { action: "accept", content: { env: "staging", dryRun: true } };
      }
      return { action: "accept" };
    },
  });

  // Verify client advertised elicitation capability in initialize.
  const initMsg = fake.seen.find((s) => s.body?.method === "initialize")?.body as
    | { params?: { capabilities?: { elicitation?: unknown } } }
    | undefined;
  assert.deepEqual(initMsg?.params?.capabilities?.elicitation, { form: {}, url: {} });

  // 1. Form mode round-trip.
  await callTool(session, "ask_form", {});
  assert.equal((elicitationReplies[0] as { result?: { action?: string } }).result?.action, "accept");
  assert.deepEqual(
    (elicitationReplies[0] as { result?: { content?: unknown } }).result?.content,
    { env: "staging", dryRun: true },
  );

  // 2. URL mode round-trip.
  await callTool(session, "ask_url", {});
  assert.equal((elicitationReplies[1] as { result?: { action?: string } }).result?.action, "accept");
  assert.equal(receivedRequests.length, 2);

  // 3. Unsafe URL rejected with JSON-RPC error, never invoking onElicit.
  await callTool(session, "ask_unsafe_url", {});
  assert.equal((elicitationReplies[2] as { error?: { code?: number } }).error?.code, -32602);
  assert.equal(receivedRequests.length, 2);

  await session.client.close();
});

test("MCP Apps client advertises io.modelcontextprotocol/ui, preserves _meta.ui, and reads ui:// resources", async () => {
  const fake = server((message) => {
    const json = (result: unknown) =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }), {
        headers: { "Content-Type": "application/json" },
      });
    if (message.method === "tools/list") {
      return json({
        tools: [
          {
            name: "render_chart",
            inputSchema: { type: "object" },
            _meta: { ui: { resourceUri: "ui://charts/bar", visibility: ["model", "app"] } },
          },
        ],
      });
    }
    if (message.method === "resources/list") {
      return json({
        resources: [
          { uri: "ui://charts/bar", name: "Bar Chart", mimeType: "text/html;profile=mcp-app" },
        ],
      });
    }
    if (message.method === "resources/read") {
      return json({
        contents: [
          {
            uri: (message.params as { uri?: string }).uri,
            mimeType: "text/html;profile=mcp-app",
            text: "<h1>Bar Chart</h1>",
          },
        ],
      });
    }
    return null;
  });

  const session = await initialize(URL_, "tok", fake.fetcher, { mcpApps: true });
  const initMsg = fake.seen.find((s) => s.body?.method === "initialize")?.body as
    | { params?: { capabilities?: { extensions?: Record<string, unknown> } } }
    | undefined;
  assert.deepEqual(initMsg?.params?.capabilities?.extensions?.["io.modelcontextprotocol/ui"], {
    mimeTypes: ["text/html;profile=mcp-app"],
  });

  const tools = await listTools(session);
  assert.equal(
    (tools[0]?._meta as { ui?: { resourceUri?: string } } | undefined)?.ui?.resourceUri,
    "ui://charts/bar",
  );

  const resources = await listResources(session);
  assert.equal(resources.length, 1);
  assert.equal(resources[0]?.uri, "ui://charts/bar");

  const contents = await readResource(session, "ui://charts/bar");
  assert.equal(contents[0]?.mimeType, "text/html;profile=mcp-app");
  assert.equal(contents[0]?.text, "<h1>Bar Chart</h1>");

  await session.client.close();
});
