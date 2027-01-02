import assert from "node:assert/strict";
import { test } from "node:test";
import { streamCloudCompletion, type CloudAssistantMessage, type CloudCompletionInput } from "../src/cloud-agent/providers";
import type { ResolvedCloudProvider } from "../src/cloud-contracts/types";
import { parseRetryAfterMs, readSSE } from "../src/cloud-agent/providers/transport";

const secret = "private-credential-do-not-reflect";
const schema = { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object",
  properties: { city: { type: "string" } }, required: ["city"], additionalProperties: false };
const tools = [{ name: "weather", description: "Get weather", inputSchema: schema }];
const variants: { name: string; resolved: ResolvedCloudProvider; model: string }[] = [
  { name: "Anthropic API key", resolved: { provider: "anthropic", accountId: "00000000-0000-4000-8000-000000000000", baseUrl: "https://api.anthropic.com", credential: { kind: "apiKey", apiKey: secret } }, model: "claude-sonnet-4-6" },
  { name: "Anthropic OAuth", resolved: { provider: "anthropic", accountId: "00000000-0000-4000-8000-000000000001", baseUrl: "https://api.anthropic.com", credential: { kind: "anthropic", accessToken: secret, refreshToken: "refresh", expiresAt: 9999999999999 } }, model: "claude-sonnet-4-6" },
  { name: "OpenAI API key", resolved: { provider: "openai", accountId: "00000000-0000-4000-8000-000000000002", baseUrl: "https://api.openai.com/v1", credential: { kind: "apiKey", apiKey: secret } }, model: "gpt-5.4" },
  { name: "OpenAI Codex OAuth", resolved: { provider: "openai", accountId: "00000000-0000-4000-8000-000000000003", baseUrl: "https://chatgpt.com/backend-api/codex/responses", credential: { kind: "openai", accessToken: secret, refreshToken: "refresh", expiresAt: null, email: null, chatgptAccountId: "acct-test", plan: null } }, model: "gpt-5.3-codex" },
  { name: "xAI API key", resolved: { provider: "xai", accountId: "00000000-0000-4000-8000-000000000004", baseUrl: "https://api.x.ai/v1", credential: { kind: "apiKey", apiKey: secret } }, model: "grok-3-mini" },
  { name: "xAI device OAuth", resolved: { provider: "xai", accountId: "00000000-0000-4000-8000-000000000005", baseUrl: "https://api.x.ai/v1", credential: { kind: "xai", accessToken: secret, refreshToken: "refresh", expiresAt: 9999999999999 } }, model: "grok-3-mini" },
  { name: "Gemini API key", resolved: { provider: "google", accountId: "00000000-0000-4000-8000-000000000006", baseUrl: "https://generativelanguage.googleapis.com/v1beta", credential: { kind: "apiKey", apiKey: secret } }, model: "gemini-2.5-flash" },
];
const frame = (value: unknown) => `data: ${JSON.stringify(value)}\r\n\r\n`;
const e = (type: string, fields: Record<string, unknown> = {}) => ({ type, ...fields });
const done = "data: [DONE]\r\n\r\n";
function sse(source: string, chunkSize = 11, cancelled?: () => void) {
  const bytes = new TextEncoder().encode(source);
  let position = 0;
  return new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      if (position >= bytes.length) { controller.close(); return; }
      controller.enqueue(bytes.slice(position, position + chunkSize)); position += chunkSize;
    },
    cancel() { cancelled?.(); },
  }), { headers: { "Content-Type": "text/event-stream" } });
}
const reasoning = { type: "reasoning", id: "rs_1", encrypted_content: "opaque-reasoning", summary: [{ type: "summary_text", text: "Plan" }] };
const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "weather", arguments: '{"city":"Malmö"}' };
function success(provider: string): string {
  if (provider === "anthropic") return [
    e("message_start", { message: { usage: { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 } } }),
    e("content_block_start", { index: 0, content_block: { type: "thinking", thinking: "" } }),
    e("content_block_delta", { index: 0, delta: { type: "thinking_delta", thinking: "Plan" } }),
    e("content_block_delta", { index: 0, delta: { type: "signature_delta", signature: "sig-" } }),
    e("content_block_delta", { index: 0, delta: { type: "signature_delta", signature: "native" } }),
    e("content_block_stop", { index: 0 }),
    e("content_block_start", { index: 1, content_block: { type: "text", text: "" } }),
    e("content_block_delta", { index: 1, delta: { type: "text_delta", text: "Hello " } }),
    e("content_block_delta", { index: 1, delta: { type: "text_delta", text: "🌍" } }),
    e("content_block_stop", { index: 1 }),
    e("content_block_start", { index: 2, content_block: { type: "tool_use", id: "call_1", name: "weather", input: {} } }),
    e("content_block_delta", { index: 2, delta: { type: "input_json_delta", partial_json: '{"city":' } }),
    e("content_block_delta", { index: 2, delta: { type: "input_json_delta", partial_json: '"Malmö"}' } }),
    e("content_block_stop", { index: 2 }),
    e("message_delta", { delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } }),
    e("message_stop"),
  ].map(frame).join("");
  if (provider === "openai") return [
    e("response.output_item.added", { output_index: 0, item: { type: "reasoning", id: "rs_1", summary: [] } }),
    e("response.reasoning_summary_text.delta", { output_index: 0, delta: "Plan" }),
    e("response.output_item.done", { output_index: 0, item: reasoning }),
    e("response.output_item.added", { output_index: 1, item: { type: "message", id: "msg_1", content: [] } }),
    e("response.output_text.delta", { output_index: 1, content_index: 0, delta: "Hello " }),
    e("response.output_text.delta", { output_index: 1, content_index: 0, delta: "🌍" }),
    e("response.output_item.added", { output_index: 2, item: { ...call, arguments: "" } }),
    e("response.function_call_arguments.delta", { output_index: 2, delta: '{"city":' }),
    e("response.function_call_arguments.delta", { output_index: 2, delta: '"Malmö"}' }),
    e("response.output_item.done", { output_index: 2, item: call }),
    e("response.completed", { response: { status: "completed", usage: { input_tokens: 13, input_tokens_details: { cached_tokens: 3 }, output_tokens: 5 }, output: [reasoning, { type: "message", id: "msg_1", content: [{ type: "output_text", text: "Hello 🌍" }] }, call] } }),
  ].map(frame).join("");
  if (provider === "xai") return [
    { choices: [{ index: 0, delta: { reasoning_content: "Plan" } }] },
    { choices: [{ index: 0, delta: { content: "Hello " } }] },
    { choices: [{ index: 0, delta: { content: "🌍", tool_calls: [{ index: 0, id: "call_1", function: { name: "weather", arguments: '{"city":' } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"Malmö"}' } }] }, finish_reason: "tool_calls" }] },
    { choices: [], usage: { prompt_tokens: 13, prompt_tokens_details: { cached_tokens: 3 }, completion_tokens: 5 } },
  ].map(frame).join("") + done;
  return [
    { candidates: [{ content: { parts: [{ text: "Plan", thought: true, thoughtSignature: "thought-sig" }] } }] },
    { candidates: [{ content: { parts: [{ text: "Hello " }] } }] },
    { candidates: [{ content: { parts: [{ text: "🌍" }, { functionCall: { id: "call_1", name: "weather", args: { city: "Malmö" } }, thoughtSignature: "tool-sig" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 13, cachedContentTokenCount: 3, candidatesTokenCount: 3, thoughtsTokenCount: 2 } },
  ].map(frame).join("");
}
function minimal(provider: string, reason = "stop"): string {
  if (provider === "anthropic") return [e("message_delta", { delta: { stop_reason: reason === "length" ? "max_tokens" : "end_turn" } }), e("message_stop")].map(frame).join("");
  if (provider === "openai") return frame(e(reason === "length" ? "response.incomplete" : "response.completed", { response: { status: reason === "length" ? "incomplete" : "completed", ...(reason === "length" ? { incomplete_details: { reason: "max_output_tokens" } } : {}) } }));
  if (provider === "xai") return frame({ choices: [{ index: 0, delta: {}, finish_reason: reason }] }) + done;
  return frame({ candidates: [{ content: { parts: [] }, finishReason: reason === "length" ? "MAX_TOKENS" : "STOP" }] });
}
function fixture(variant = variants[0]!, source = success(variant.resolved.provider)) {
  const snapshots: CloudAssistantMessage[] = [];
  const requests: { url: string; headers: Headers; body: any; signal: AbortSignal | null | undefined; redirect: RequestRedirect | undefined }[] = [];
  let response = () => sse(source);
  const fetcher = (async (url, init) => {
    requests.push({ url: String(url), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)), signal: init?.signal, redirect: init?.redirect });
    return response();
  }) as typeof fetch;
  const controller = new AbortController();
  const input: CloudCompletionInput = {
    resolved: variant.resolved, model: variant.model, thinking: "high", system: "Be helpful", tools,
    messages: [{ role: "user", content: "Weather?" }], signal: controller.signal, fetcher,
    onDelta: async message => { snapshots.push(message); },
  };
  return { input, snapshots, requests, controller, response: (fn: () => Response) => { response = fn; }, run: () => streamCloudCompletion(input) };
}

test("retired account models produce an actionable error without reflecting upstream secrets", async () => {
  const f = fixture(variants.find(value => value.name === "OpenAI Codex OAuth")!);
  f.response(() => Response.json({ error: { code: "model_not_found", message: secret,
    subreason: "model_not_in_accessible_catalog" } }, { status: 400 }));
  const message = await f.run();
  assert.equal(message.stopReason, "error");
  assert.match(message.errorMessage!, /selected model is not available.*Settings → Providers/);
  assert.ok(!JSON.stringify(message).includes(secret));
});

test("live-discovered GPT generations keep reasoning controls instead of silently ignoring thinking", async () => {
  const variant = variants.find(value => value.name === "OpenAI Codex OAuth")!;
  for (const [thinking, effort] of [["high", "high"], ["off", "low"], ["minimal", "low"]] as const) {
    const f = fixture(variant);
    f.input.model = "gpt-6.3-astra";
    f.input.thinking = thinking;
    await f.run();
    assert.equal(f.requests[0]!.body.reasoning.effort, effort);
  }
});

for (const variant of variants) {
  test(`${variant.name}: streams accumulated independent snapshots, tools, reasoning, usage and correct authenticated request`, async () => {
    const f = fixture(variant);
    const result = await f.run();
    assert.equal(result.stopReason, "toolUse", result.errorMessage);
    assert.equal(result.provider, variant.resolved.provider);
    assert.equal(result.model, variant.model);
    assert.ok(result.timestamp > 0);
    assert.equal(result.content.filter(p => p.type === "text").map(p => p.text).join(""), "Hello 🌍");
    assert.equal(result.content.filter(p => p.type === "thinking").map(p => p.thinking).join(""), "Plan");
    assert.deepEqual(result.content.find(p => p.type === "toolCall"), { type: "toolCall", id: "call_1", name: "weather", arguments: { city: "Malmö" } });
    assert.deepEqual(result.usage, { input: 10, output: 5, cacheRead: 3, cacheWrite: variant.resolved.provider === "anthropic" ? 2 : 0, totalTokens: variant.resolved.provider === "anthropic" ? 20 : 18 });
    assert.ok(f.snapshots.length > 3);
    assert.deepEqual(f.snapshots.at(-1), result);
    const earlyText = f.snapshots.find(m => m.content.some(p => p.type === "text" && p.text === "Hello "));
    assert.ok(earlyText, "progressive text, not just completed output");
    assert.equal(earlyText.content.find(p => p.type === "text")?.text, "Hello ", "later deltas do not mutate prior snapshots");
    f.snapshots.at(-1)!.content.length = 0;
    assert.ok(result.content.length > 0, "return value does not alias callback data");
    const request = f.requests[0]!;
    assert.equal(request.signal, f.controller.signal);
    assert.equal(request.redirect, "manual");
    assert.equal(request.url.includes(secret), false);
    assert.equal(JSON.stringify(request.body).includes(secret), false);
    assert.equal(request.headers.get("accept"), "text/event-stream");
    assert.equal(request.headers.get("content-type"), "application/json");
    if (variant.resolved.provider === "anthropic") {
      assert.equal(
        request.url,
        variant.resolved.credential.kind === "anthropic"
          ? "https://api.anthropic.com/v1/messages?beta=true"
          : "https://api.anthropic.com/v1/messages",
      );
      assert.equal(request.headers.get("anthropic-version"), "2023-06-01");
      assert.deepEqual(request.body.thinking, { type: "adaptive", display: "summarized" });
      assert.equal(request.body.tools[0].input_schema.type, "object");
      if (variant.resolved.credential.kind === "apiKey") {
        assert.equal(request.headers.get("x-api-key"), secret);
        assert.equal(request.headers.get("authorization"), null);
        assert.equal(request.headers.get("anthropic-beta"), null);
      } else {
        assert.equal(request.headers.get("authorization"), `Bearer ${secret}`);
        assert.equal(request.headers.get("x-api-key"), null);
        assert.equal(request.headers.get("anthropic-beta"), "claude-code-20250219,oauth-2025-04-20");
        assert.equal(request.headers.get("anthropic-dangerous-direct-browser-access"), "true");
        assert.equal(request.headers.get("x-app"), "cli");
        assert.match(request.headers.get("user-agent")!, /^claude-cli\/\d+\.\d+\.\d+$/);
        assert.equal(request.body.system[0].text, "You are Claude Code, Anthropic's official CLI for Claude.");
        assert.deepEqual(request.body.system[0].cache_control, { type: "ephemeral" });
      }
    } else if (variant.resolved.provider === "openai") {
      assert.equal(request.url, variant.resolved.credential.kind === "openai" ? variant.resolved.baseUrl : "https://api.openai.com/v1/responses");
      assert.equal(request.headers.get("authorization"), `Bearer ${secret}`);
      assert.equal(request.body.store, false);
      assert.deepEqual(request.body.include, ["reasoning.encrypted_content"]);
      assert.equal(request.body.tools[0].parameters.type, "object");
      if (variant.resolved.credential.kind === "openai") { assert.equal(request.headers.get("chatgpt-account-id"), "acct-test"); assert.equal(request.body.max_output_tokens, undefined); }
    } else if (variant.resolved.provider === "xai") {
      assert.equal(request.url, "https://api.x.ai/v1/chat/completions");
      assert.equal(request.headers.get("authorization"), `Bearer ${secret}`);
      assert.equal(request.body.stream_options.include_usage, true);
      assert.equal(request.body.reasoning_effort, "high");
    } else {
      assert.equal(request.url, "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse");
      assert.equal(request.headers.get("x-goog-api-key"), secret);
      // Gemini's OpenAPI Schema rejects $schema/additionalProperties. Its JSON Schema field
      // preserves the account's actual tool schemas instead of weakening or dropping keywords.
      assert.deepEqual(request.body.tools[0].functionDeclarations[0].parametersJsonSchema, schema);
      assert.equal(request.body.tools[0].functionDeclarations[0].parameters, undefined);
    }
  });

  test(`${variant.name}: native reasoning and tool results survive serialized replay`, async () => {
    const f = fixture(variant);
    const assistant: CloudAssistantMessage = JSON.parse(JSON.stringify(await f.run()));
    const next = fixture(variant, minimal(variant.resolved.provider));
    next.input.messages = [{ role: "user", content: "Weather?" }, assistant, { role: "toolResult", toolCallId: "call_1", toolName: "weather", content: "sunny", isError: true }];
    assert.equal((await next.run()).stopReason, "stop");
    const body = next.requests[0]!.body;
    if (variant.resolved.provider === "anthropic") {
      const content = body.messages.find((m: any) => m.role === "assistant").content;
      assert.deepEqual(content[0], { type: "thinking", thinking: "Plan", signature: "sig-native" });
      assert.equal(body.messages.at(-1).content[0].tool_use_id, "call_1");
      assert.equal(body.messages.at(-1).content[0].is_error, true);
    } else if (variant.resolved.provider === "openai") {
      assert.deepEqual(body.input.find((p: any) => p.type === "reasoning"), reasoning);
      assert.equal(body.input.find((p: any) => p.type === "function_call").call_id, "call_1");
      assert.deepEqual(body.input.at(-1), { type: "function_call_output", call_id: "call_1", output: "sunny" });
    } else if (variant.resolved.provider === "xai") {
      assert.equal(body.messages.find((p: any) => p.role === "assistant").reasoning_content, "Plan");
      assert.equal(body.messages.at(-1).tool_call_id, "call_1");
    } else {
      const parts = body.contents.find((p: any) => p.role === "model").parts;
      assert.equal(parts.find((p: any) => p.thought).thoughtSignature, "thought-sig");
      assert.equal(parts.find((p: any) => p.functionCall).thoughtSignature, "tool-sig");
      assert.deepEqual(body.contents.at(-1).parts[0].functionResponse, { name: "weather", id: "call_1", response: { error: "sunny" } });
    }
  });

  test(`${variant.name}: abort after text preserves the partial accumulated message`, async () => {
    const f = fixture(variant);
    f.input.onDelta = message => {
      if (message.content.some(p => p.type === "text" && p.text)) f.controller.abort();
    };
    const result = await f.run();
    assert.equal(result.stopReason, "aborted");
    assert.ok(result.content.some(p => p.type === "text" && p.text));
  });

  test(`${variant.name}: HTTP errors are terminal and redact upstream secrets`, async () => {
    const f = fixture(variant);
    f.response(() => new Response(secret, { status: 401 }));
    const result = await f.run();
    assert.equal(result.stopReason, "error");
    assert.match(result.errorMessage!, /HTTP 401/);
    assert.equal(result.statusCode, 401);
    assert.equal(JSON.stringify(f.snapshots).includes(secret), false);
  });

  test(`${variant.name}: malformed and truncated SSE fail closed`, async () => {
    for (const source of ["data: {broken}\n\n", frame({ ignored: true }), ""]) {
      const result = await fixture(variant, source).run();
      assert.equal(result.stopReason, "error");
    }
  });

  test(`${variant.name}: provider error events do not reflect bodies`, async () => {
    const provider = variant.resolved.provider;
    const source = frame(provider === "anthropic" || provider === "openai" ? { type: "error", error: { code: 503, message: secret } } : { error: { code: 503, message: secret } });
    const result = await fixture(variant, source).run();
    assert.equal(result.stopReason, "error");
    assert.equal(JSON.stringify(result).includes(secret), false);
  });

  test(`${variant.name}: length and normal stop map consistently`, async () => {
    for (const reason of ["stop", "length"]) assert.equal((await fixture(variant, minimal(variant.resolved.provider, reason)).run()).stopReason, reason);
  });

  test(`${variant.name}: pre-abort performs no fetch and mid-read abort cancels promptly`, async () => {
    const before = fixture(variant); before.controller.abort(secret);
    assert.equal((await before.run()).stopReason, "aborted");
    assert.equal(before.requests.length, 0);
    const during = fixture(variant);
    let cancelled = false;
    during.response(() => new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(": ready\n\n")); }, cancel() { cancelled = true; } })));
    const running = during.run();
    await new Promise(resolve => setTimeout(resolve, 5));
    during.controller.abort(secret);
    const result = await running;
    assert.equal(result.stopReason, "aborted");
    assert.equal(cancelled, true);
    assert.equal(JSON.stringify(result).includes(secret), false);
  });
}

test("SSE handles UTF-8, split CRLF, comments, multiline data, lone CR and un-delimited final event", async () => {
  const response = sse(': keepalive\r\nevent: token\r\ndata: {"text":\r\ndata: "🌍"}\r\n\r\ndata: last\r\rdata: eof', 1);
  const events: unknown[] = [];
  await readSSE(response.body!, new AbortController().signal, async event => { events.push(event); return false; });
  assert.deepEqual(events, [{ event: "token", data: '{"text":\n"🌍"}' }, { event: "", data: "last" }, { event: "", data: "eof" }]);
});

test("terminal events cancel the stream instead of waiting for an upstream close", async () => {
  let cancelled = false;
  const f = fixture(variants[2]);
  f.response(() => new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(minimal("openai"))); }, cancel() { cancelled = true; } })));
  assert.equal((await f.run()).stopReason, "stop");
  assert.equal(cancelled, true);
});

test("abort during a stalled fetch returns promptly even if a fetch double ignores its signal", async () => {
  const f = fixture();
  f.input.fetcher = (() => new Promise<Response>(() => {})) as typeof fetch;
  const result = f.run(); f.controller.abort();
  assert.equal((await result).stopReason, "aborted");
});

test("network exceptions are redacted", async () => {
  const f = fixture(); f.input.fetcher = (async () => { throw new Error(secret); }) as typeof fetch;
  const result = await f.run();
  assert.equal(result.stopReason, "error");
  assert.equal(result.errorMessage, "Provider stream failed");
});

test("opaque SDK machine status is retained without its message or body", async () => {
  const f = fixture();
  f.input.fetcher = (async () => { throw { status: 503, message: secret, body: secret }; }) as typeof fetch;
  const result = await f.run();
  assert.equal(result.statusCode, 503);
  assert.equal(result.stopReason, "error");
  assert.equal(JSON.stringify(result).includes(secret), false);
});

test("HTTP Retry-After and 402 quota failures are retained as safe machine data", async () => {
  const f = fixture();
  f.response(() => new Response(JSON.stringify({ error: { message: secret } }), {
    status: 429,
    headers: { "Retry-After": "3" },
  }));
  const result = await f.run();
  assert.equal(result.stopReason, "error");
  assert.equal(result.statusCode, 429);
  assert.equal(result.retryAfterMs, 3_000);
  assert.equal(JSON.stringify(result).includes(secret), false);

  const quota = fixture();
  quota.response(() => new Response(JSON.stringify({ error: { message: secret } }), { status: 402 }));
  const quotaResult = await quota.run();
  assert.equal(quotaResult.stopReason, "error");
  assert.equal(quotaResult.statusCode, 402);
  assert.match(quotaResult.errorMessage!, /out of credits or quota/);
  assert.equal(JSON.stringify(quotaResult).includes(secret), false);

  assert.equal(parseRetryAfterMs("2"), 2_000);
  assert.equal(parseRetryAfterMs("0.5"), 500);
  assert.equal(parseRetryAfterMs(new Date(5_000).toUTCString(), 2_000), 3_000);
  assert.equal(parseRetryAfterMs("not-a-date"), undefined);
  assert.equal(parseRetryAfterMs("-1"), undefined);
  assert.equal(parseRetryAfterMs(null), undefined);
});

test("malformed final tool arguments cannot become an executable toolUse", async () => {
  for (const variant of variants.filter(v => v.resolved.provider !== "google")) {
    const source = success(variant.resolved.provider).replaceAll('\\"Malmö\\"}', '\\"Malmö\\"');
    const result = await fixture(variant, source).run();
    assert.equal(result.stopReason, "error", variant.name);
  }
});

test("model changes omit provider-native reasoning signatures", async () => {
  for (const variant of variants) {
    const previous = await fixture(variant).run();
    const f = fixture(variant, minimal(variant.resolved.provider));
    f.input.model += "-other";
    f.input.messages = [previous, { role: "toolResult", toolCallId: "call_1", toolName: "weather", content: "sunny" }];
    await f.run();
    const body = JSON.stringify(f.requests[0]!.body);
    for (const signature of ["sig-native", "opaque-reasoning", "thought-sig", "tool-sig"]) assert.equal(body.includes(signature), false);
  }
});

test("account changes omit provider-native reasoning signatures even for the same physical model", async () => {
  for (const variant of variants) {
    const previous = await fixture(variant).run();
    const f = fixture({ ...variant, resolved: { ...variant.resolved, accountId: crypto.randomUUID() } }, minimal(variant.resolved.provider));
    f.input.messages = [previous, { role: "toolResult", toolCallId: "call_1", toolName: "weather", content: "sunny" }];
    const result = await f.run();
    assert.equal(result.accountId, f.input.resolved.accountId);
    const body = JSON.stringify(f.requests[0]!.body);
    for (const signature of ["sig-native", "opaque-reasoning", "thought-sig", "tool-sig"]) assert.equal(body.includes(signature), false);
  }
});

test("Anthropic redacted thinking is retained opaquely and replayed natively", async () => {
  const source = [e("content_block_start", { index: 0, content_block: { type: "redacted_thinking", data: "opaque-redacted" } }), e("content_block_stop", { index: 0 }), e("message_stop")].map(frame).join("");
  const first = await fixture(variants[0], source).run();
  const second = fixture(variants[0], minimal("anthropic"));
  second.input.messages = [first, { role: "user", content: "Continue" }];
  await second.run();
  assert.deepEqual(second.requests[0]!.body.messages[0].content, [{ type: "redacted_thinking", data: "opaque-redacted" }]);
});

test("multiple interleaved xAI tool calls maintain independent split argument buffers", async () => {
  const source = [
    { choices: [{ delta: { tool_calls: [{ index: 0, id: "a", function: { name: "weather", arguments: '{"city":' } }, { index: 1, id: "b", function: { name: "weather", arguments: '{"city":' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 1, function: { arguments: '"B"}' } }, { index: 0, function: { arguments: '"A"}' } }] }, finish_reason: "tool_calls" }] },
  ].map(frame).join("") + done;
  const result = await fixture(variants[4], source).run();
  assert.equal(result.stopReason, "toolUse");
  assert.deepEqual(result.content.filter(p => p.type === "toolCall").map(p => [p.id, p.arguments]), [["a", { city: "A" }], ["b", { city: "B" }]]);
});

test("asynchronous onDelta is awaited and snapshots stay accumulated", async () => {
  const f = fixture(variants[4]);
  let pending = false, count = 0;
  f.input.onDelta = async () => {
    assert.equal(pending, false); pending = true;
    await new Promise(resolve => setTimeout(resolve, 1));
    count++; pending = false;
  };
  assert.equal((await f.run()).stopReason, "toolUse");
  assert.ok(count >= 5);
});

test("non-object tool arguments and missing or duplicate identities fail closed", async () => {
  for (const value of [null, [], "not an object", 42]) {
    const nativeCall = { ...call, arguments: JSON.stringify(value) };
    const source = frame(e("response.completed", { response: { status: "completed", output: [nativeCall] } }));
    assert.equal((await fixture(variants[2], source).run()).stopReason, "error");
    const google = frame({ candidates: [{ content: { parts: [{ functionCall: { name: "weather", args: value } }] }, finishReason: "STOP" }] });
    assert.equal((await fixture(variants[6], google).run()).stopReason, "error");
  }
  for (const output of [[{ ...call, call_id: "" }], [{ ...call, name: "" }], [call, call]]) {
    const source = frame(e("response.completed", { response: { status: "completed", output } }));
    assert.equal((await fixture(variants[2], source).run()).stopReason, "error");
  }
});

test("off thinking and tool-free prompts use supported provider settings", async () => {
  for (const variant of variants) {
    const f = fixture(variant, minimal(variant.resolved.provider));
    f.input.thinking = "off"; f.input.tools = []; f.input.system = "";
    assert.equal((await f.run()).stopReason, "stop");
    const body = f.requests[0]!.body;
    assert.equal(body.tools, undefined);
    if (variant.resolved.provider === "anthropic") assert.equal(body.thinking, undefined);
    if (variant.resolved.provider === "openai") assert.equal(body.reasoning.effort, variant.resolved.credential.kind === "openai" ? "low" : "none");
    if (variant.resolved.provider === "xai") assert.equal(body.reasoning_effort, undefined);
    if (variant.resolved.provider === "google") assert.equal(body.generationConfig.thinkingConfig.thinkingBudget, 0);
  }
});

test("Anthropic OAuth vs API key framing: ?beta=true, exact betas, system prefix, tool schema sanitization and legacy bounds", async () => {
  const apiKeyVariant = variants[0]!;
  const oauthVariant = variants[1]!;

  // 1. OAuth with adaptive thinking (Claude 4.6) & real fleet-style tool with top-level anyOf + $schema.
  const fleetTool = {
    name: "agents_create",
    description: "Create an agent",
    inputSchema: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: {
        idempotencyKey: { type: "string" },
        harness: { type: "string" },
        projectId: { type: "string" },
        purpose: { anyOf: [{ type: "string" }, { type: "null" }] },
      },
      required: ["idempotencyKey"],
      anyOf: [{ required: ["harness"] }, { required: ["projectId"] }],
      additionalProperties: false,
    },
  };
  const oauthAdaptive = fixture(oauthVariant, minimal("anthropic"));
  oauthAdaptive.input.model = "claude-opus-4-6";
  oauthAdaptive.input.thinking = "high";
  oauthAdaptive.input.tools = [fleetTool];
  oauthAdaptive.input.system = "You are Axo.";
  assert.equal((await oauthAdaptive.run()).stopReason, "stop");
  const req1 = oauthAdaptive.requests[0]!;
  assert.equal(req1.url, "https://api.anthropic.com/v1/messages?beta=true");
  assert.equal(req1.headers.get("authorization"), `Bearer ${secret}`);
  assert.equal(req1.headers.get("x-api-key"), null);
  assert.equal(req1.headers.get("anthropic-version"), "2023-06-01");
  assert.equal(req1.headers.get("anthropic-beta"), "claude-code-20250219,oauth-2025-04-20");
  assert.equal(req1.headers.get("anthropic-dangerous-direct-browser-access"), "true");
  assert.equal(req1.headers.get("x-app"), "cli");
  assert.match(req1.headers.get("user-agent")!, /^claude-cli\/\d+\.\d+\.\d+$/);
  assert.deepEqual(req1.body.system, [
    { type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude.", cache_control: { type: "ephemeral" } },
    { type: "text", text: "You are Axo.", cache_control: { type: "ephemeral" } },
  ]);
  assert.deepEqual(req1.body.thinking, { type: "adaptive", display: "summarized" });
  assert.deepEqual(req1.body.output_config, { effort: "high" });
  // Top-level anyOf and $schema are stripped (Anthropic rejects top-level anyOf with HTTP 400); nested property anyOf stays intact.
  assert.equal(req1.body.tools[0].input_schema.anyOf, undefined);
  assert.equal(req1.body.tools[0].input_schema.$schema, undefined);
  assert.equal(req1.body.tools[0].input_schema.type, "object");
  assert.deepEqual(req1.body.tools[0].input_schema.required, ["idempotencyKey"]);
  assert.equal(req1.body.tools[0].input_schema.additionalProperties, false);
  assert.deepEqual(req1.body.tools[0].input_schema.properties.purpose, { anyOf: [{ type: "string" }, { type: "null" }] });

  // 2. OAuth with non-adaptive enabled thinking (Claude 4.5) adds interleaved-thinking beta.
  const oauthEnabled = fixture(oauthVariant, minimal("anthropic"));
  oauthEnabled.input.model = "claude-sonnet-4-5";
  oauthEnabled.input.thinking = "medium";
  assert.equal((await oauthEnabled.run()).stopReason, "stop");
  assert.equal(oauthEnabled.requests[0]!.url, "https://api.anthropic.com/v1/messages?beta=true");
  assert.equal(oauthEnabled.requests[0]!.headers.get("anthropic-beta"), "claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14");
  assert.deepEqual(oauthEnabled.requests[0]!.body.thinking, { type: "enabled", budget_tokens: 4096 });

  // 3. OAuth with thinking off omits interleaved-thinking beta and thinking block, keeps ?beta=true and Claude Code system prefix.
  const oauthOff = fixture(oauthVariant, minimal("anthropic"));
  oauthOff.input.model = "claude-sonnet-4-5";
  oauthOff.input.thinking = "off";
  oauthOff.input.system = "";
  assert.equal((await oauthOff.run()).stopReason, "stop");
  assert.equal(oauthOff.requests[0]!.url, "https://api.anthropic.com/v1/messages?beta=true");
  assert.equal(oauthOff.requests[0]!.headers.get("anthropic-beta"), "claude-code-20250219,oauth-2025-04-20");
  assert.equal(oauthOff.requests[0]!.body.thinking, undefined);
  assert.deepEqual(oauthOff.requests[0]!.body.system, [
    { type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude.", cache_control: { type: "ephemeral" } },
  ]);

  // 4. API key with adaptive thinking vs enabled thinking vs empty system prompt.
  const apiAdaptive = fixture(apiKeyVariant, minimal("anthropic"));
  apiAdaptive.input.model = "claude-sonnet-4-6";
  apiAdaptive.input.thinking = "high";
  apiAdaptive.input.system = "";
  apiAdaptive.input.tools = [fleetTool];
  assert.equal((await apiAdaptive.run()).stopReason, "stop");
  assert.equal(apiAdaptive.requests[0]!.url, "https://api.anthropic.com/v1/messages");
  assert.equal(apiAdaptive.requests[0]!.headers.get("x-api-key"), secret);
  assert.equal(apiAdaptive.requests[0]!.headers.get("authorization"), null);
  assert.equal(apiAdaptive.requests[0]!.headers.get("anthropic-beta"), null);
  assert.equal(apiAdaptive.requests[0]!.headers.get("x-app"), null);
  assert.equal(apiAdaptive.requests[0]!.body.system, undefined);
  assert.equal(apiAdaptive.requests[0]!.body.tools[0].input_schema.anyOf, undefined);

  const apiEnabled = fixture(apiKeyVariant, minimal("anthropic"));
  apiEnabled.input.model = "claude-sonnet-4-5";
  apiEnabled.input.thinking = "low";
  assert.equal((await apiEnabled.run()).stopReason, "stop");
  assert.equal(apiEnabled.requests[0]!.url, "https://api.anthropic.com/v1/messages");
  assert.equal(apiEnabled.requests[0]!.headers.get("anthropic-beta"), "interleaved-thinking-2025-05-14");
  assert.deepEqual(apiEnabled.requests[0]!.body.thinking, { type: "enabled", budget_tokens: 2048 });

  // 5. OAuth maps built-in Claude Code tool names out and back, normalizes tool call IDs, and skips empty user text.
  const bashToolStream = [
    e("content_block_start", { index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "Bash", input: { cmd: "ls" } } }),
    e("content_block_stop", { index: 0 }),
    e("message_delta", { delta: { stop_reason: "tool_use" }, usage: { output_tokens: 3 } }),
    e("message_stop"),
  ].map(frame).join("");
  const oauthTools = fixture(oauthVariant, bashToolStream);
  oauthTools.input.tools = [{ name: "bash", description: "Run shell", inputSchema: { type: "object", properties: { cmd: { type: "string" } } } }];
  oauthTools.input.messages = [
    { role: "user", content: "" },
    { role: "user", content: "List files" },
    { role: "assistant", content: [{ type: "toolCall", id: "bad:id.1", name: "bash", arguments: { cmd: "pwd" } }], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 }, stopReason: "toolUse", provider: "anthropic", accountId: oauthVariant.resolved.accountId, model: oauthVariant.model, timestamp: 1 },
    { role: "toolResult", toolCallId: "bad:id.1", toolName: "bash", content: "/tmp" },
  ];
  const mappedResult = await oauthTools.run();
  assert.equal(oauthTools.requests[0]!.body.tools[0].name, "Bash");
  assert.equal(oauthTools.requests[0]!.body.messages[0].content.length, 1);
  assert.equal(oauthTools.requests[0]!.body.messages[0].content[0].text, "List files");
  assert.equal(oauthTools.requests[0]!.body.messages[1].content[0].id, "bad_id_1");
  assert.equal(oauthTools.requests[0]!.body.messages[1].content[0].name, "Bash");
  assert.equal(oauthTools.requests[0]!.body.messages[2].content[0].tool_use_id, "bad_id_1");
  assert.equal(mappedResult.content[0]?.type, "toolCall");
  assert.equal(mappedResult.content[0]?.type === "toolCall" && mappedResult.content[0].name, "bash");

  // 6. Legacy Claude 3.5 Haiku clamps max_tokens to 8192 and omits thinking.
  const legacyHaiku = fixture(oauthVariant, minimal("anthropic"));
  legacyHaiku.input.model = "claude-3-5-haiku-20241022";
  legacyHaiku.input.thinking = "high";
  assert.equal((await legacyHaiku.run()).stopReason, "stop");
  assert.equal(legacyHaiku.requests[0]!.body.max_tokens, 8_192);
  assert.equal(legacyHaiku.requests[0]!.body.thinking, undefined);
});

test("Anthropic adaptive thinking covers Opus 4.6–5.5, Claude 5/Fable/Mythos aliases without false-matching Claude 4.0 snapshots", async () => {
  const oauthVariant = variants[1]!;

  for (const model of [
    "claude-opus-4-7",
    "claude-opus-4-8",
    "claude-opus-5",
    "claude-opus-5-5",
    "claude-sonnet-5",
    "claude-sonnet-5-5",
    "claude-haiku-5-5",
    "claude-fable-5",
    "claude-fable-5-2",
    "claude-mythos-preview",
    "claude-mythos-5",
  ]) {
    const f = fixture(oauthVariant, minimal("anthropic"));
    f.input.model = model;
    f.input.thinking = "xhigh";
    assert.equal((await f.run()).stopReason, "stop", model);
    assert.deepEqual(f.requests[0]!.body.thinking, { type: "adaptive", display: "summarized" }, model);
    assert.deepEqual(f.requests[0]!.body.output_config, { effort: "xhigh" }, model);
    assert.equal(f.requests[0]!.headers.get("anthropic-beta"), "claude-code-20250219,oauth-2025-04-20", model);
  }

  // Opus 4.6 lacks native xhigh and maps xhigh -> max; Sonnet 4.6 maps xhigh -> high.
  for (const [model, effort] of [["claude-opus-4-6", "max"], ["claude-sonnet-4-6", "high"]] as const) {
    const f = fixture(oauthVariant, minimal("anthropic"));
    f.input.model = model;
    f.input.thinking = "xhigh";
    assert.equal((await f.run()).stopReason, "stop", model);
    assert.deepEqual(f.requests[0]!.body.thinking, { type: "adaptive", display: "summarized" }, model);
    assert.deepEqual(f.requests[0]!.body.output_config, { effort }, model);
    assert.equal(f.requests[0]!.headers.get("anthropic-beta"), "claude-code-20250219,oauth-2025-04-20", model);
  }

  // Claude 4.0 dated snapshots and 4.1/4.5 models keep budget-based enabled thinking + interleaved beta.
  for (const model of ["claude-opus-4-20250514", "claude-opus-4-1", "claude-opus-4-5", "claude-opus-4-5-20251101", "claude-haiku-4-5"]) {
    const f = fixture(oauthVariant, minimal("anthropic"));
    f.input.model = model;
    f.input.thinking = "high";
    assert.equal((await f.run()).stopReason, "stop", model);
    assert.deepEqual(f.requests[0]!.body.thinking, { type: "enabled", budget_tokens: 8192 }, model);
    assert.equal(f.requests[0]!.body.output_config, undefined, model);
    assert.equal(f.requests[0]!.headers.get("anthropic-beta"), "claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14", model);
  }

  // Thinking off omits thinking/output_config even on mandatory-adaptive models like claude-opus-5-5.
  const offRun = fixture(oauthVariant, minimal("anthropic"));
  offRun.input.model = "claude-opus-5-5";
  offRun.input.thinking = "off";
  assert.equal((await offRun.run()).stopReason, "stop");
  assert.equal(offRun.requests[0]!.body.thinking, undefined);
  assert.equal(offRun.requests[0]!.body.output_config, undefined);
});

test("Anthropic SSE tolerates nullable message_delta usage, unknown content blocks, null tool input, and typed stream errors", async () => {
  const oauthVariant = variants[1]!;
  const streamWithNullUsageAndUnknownBlock = [
    e("message_start", { message: { usage: { input_tokens: 42, output_tokens: 1, cache_read_input_tokens: 10, cache_creation_input_tokens: 5 } } }),
    e("content_block_start", { index: 0, content_block: { type: "fallback" } }),
    e("content_block_delta", { index: 0, delta: { type: "unknown_delta", text: "ignored" } }),
    e("content_block_stop", { index: 0 }),
    e("content_block_start", { index: 1, content_block: { type: "text", text: "Hello" } }),
    e("content_block_stop", { index: 1 }),
    e("content_block_start", { index: 2, content_block: { type: "tool_use", id: "toolu_1", name: "weather", input: null } }),
    e("content_block_delta", { index: 2, delta: { type: "input_json_delta", partial_json: '{"city":"Oslo"}' } }),
    e("content_block_stop", { index: 2 }),
    e("message_delta", {
      delta: { stop_reason: "tool_use" },
      usage: { input_tokens: null, cache_read_input_tokens: null, cache_creation_input_tokens: null, output_tokens: 12 },
    }),
    e("message_stop"),
  ].map(frame).join("");

  const f = fixture(oauthVariant, streamWithNullUsageAndUnknownBlock);
  f.input.model = "claude-opus-5";
  f.input.messages = [{ role: "user", content: "   " }, { role: "user", content: "Check Oslo" }];
  const result = await f.run();
  assert.equal(result.stopReason, "toolUse", result.errorMessage);
  assert.deepEqual(result.usage, { input: 42, output: 12, cacheRead: 10, cacheWrite: 5, totalTokens: 69 });
  assert.deepEqual(result.content.find(p => p.type === "toolCall"), { type: "toolCall", id: "toolu_1", name: "weather", arguments: { city: "Oslo" } });
  assert.equal(f.requests[0]!.body.messages.length, 1);
  assert.equal(f.requests[0]!.body.messages[0].content[0].text, "Check Oslo");

  // Typed Anthropic stream error maps to machine status code without leaking upstream message.
  const overloaded = fixture(oauthVariant, frame(e("error", { error: { type: "overloaded_error", message: secret } })));
  const errResult = await overloaded.run();
  assert.equal(errResult.stopReason, "error");
  assert.equal(errResult.statusCode, 529);
  assert.equal(JSON.stringify(errResult).includes(secret), false);
});

test("Gemini 4 uses thinkingLevel and clamps minimal to low", async () => {
  const gemini = variants[6]!;
  const f = fixture(gemini, minimal("google"));
  f.input.model = "gemini-4-neon";
  f.input.thinking = "minimal";
  assert.equal((await f.run()).stopReason, "stop");
  assert.deepEqual(f.requests[0]!.body.generationConfig.thinkingConfig, { includeThoughts: true, thinkingLevel: "low" });
});

test("Cloudflare AI Gateway routes Anthropic, OpenAI, and unified compat models with cf-aig-authorization", async () => {
  const cfBase = "https://gateway.ai.cloudflare.com/v1/0f436d2aabf1f872be90b8dd9d5715e6/work-gw";
  const cfVariant = {
    name: "cloudflare-ai-gateway",
    resolved: {
      provider: "cloudflare" as const,
      accountId: "cf-account",
      baseUrl: cfBase,
      credential: { kind: "apiKey" as const, apiKey: "cf-secret-token" },
    },
    model: "anthropic/claude-opus-4-6",
  };

  // Anthropic passthrough strips prefix, uses /anthropic/v1/messages, swaps auth to cf-aig-authorization, preserves thinking replay.
  const claude = fixture(cfVariant, minimal("anthropic"));
  claude.input.thinking = "high";
  claude.input.messages = [
    { role: "user", content: "First" },
    {
      role: "assistant",
      content: [{ type: "thinking", thinking: "prior", thinkingSignature: "sig_cf_1" }, { type: "text", text: "Done" }],
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
      stopReason: "stop",
      provider: "cloudflare",
      accountId: "cf-account",
      model: "anthropic/claude-opus-4-6",
      timestamp: 1,
    },
    { role: "user", content: "Second" },
  ];
  const claudeResult = await claude.run();
  assert.equal(claudeResult.stopReason, "stop", claudeResult.errorMessage);
  assert.equal(claudeResult.model, "anthropic/claude-opus-4-6");
  assert.equal(claude.requests[0]!.url, `${cfBase}/anthropic/v1/messages`);
  assert.equal(claude.requests[0]!.headers.get("cf-aig-authorization"), "Bearer cf-secret-token");
  assert.equal(claude.requests[0]!.headers.get("x-api-key"), null);
  assert.equal(claude.requests[0]!.headers.get("authorization"), null);
  assert.equal(claude.requests[0]!.body.model, "claude-opus-4-6");
  assert.deepEqual(claude.requests[0]!.body.thinking, { type: "adaptive", display: "summarized" });
  assert.equal(claude.requests[0]!.body.messages[1].content[0].signature, "sig_cf_1");

  // OpenAI passthrough strips prefix, uses /openai/responses, swaps auth to cf-aig-authorization.
  const openai = fixture({ ...cfVariant, model: "openai/gpt-5.4" }, minimal("openai"));
  openai.input.thinking = "high";
  const openaiResult = await openai.run();
  assert.equal(openaiResult.stopReason, "stop", openaiResult.errorMessage);
  assert.equal(openai.requests[0]!.url, `${cfBase}/openai/responses`);
  assert.equal(openai.requests[0]!.headers.get("cf-aig-authorization"), "Bearer cf-secret-token");
  assert.equal(openai.requests[0]!.headers.get("authorization"), null);
  assert.equal(openai.requests[0]!.body.model, "gpt-5.4");
  assert.deepEqual(openai.requests[0]!.body.reasoning, { effort: "high", summary: "auto" });

  // Workers AI / third-party unified models route through /compat/chat/completions preserving full model ID.
  const compat = fixture({ ...cfVariant, model: "workers-ai/@cf/openai/gpt-oss-120b" }, minimal("xai"));
  const compatResult = await compat.run();
  assert.equal(compatResult.stopReason, "stop", compatResult.errorMessage);
  assert.equal(compat.requests[0]!.url, `${cfBase}/compat/chat/completions`);
  assert.equal(compat.requests[0]!.headers.get("cf-aig-authorization"), "Bearer cf-secret-token");
  assert.equal(compat.requests[0]!.headers.get("authorization"), null);
  assert.equal(compat.requests[0]!.body.model, "workers-ai/@cf/openai/gpt-oss-120b");
});

test("Anthropic dotted and version-first Claude 4.6/4.7 IDs use adaptive thinking", async () => {
  for (const model of ["claude-opus-4.6", "claude-sonnet-4.6", "claude-4.6-opus-20260205", "claude-4.6-sonnet-20260217"]) {
    const f = fixture(variants[0], minimal("anthropic"));
    f.input.model = model;
    f.input.thinking = "high";
    await f.run();
    assert.deepEqual(f.requests[0]!.body.thinking, { type: "adaptive", display: "summarized" }, model);
    assert.deepEqual(f.requests[0]!.body.output_config, { effort: "high" }, model);
  }
  const opus47 = fixture(variants[0], minimal("anthropic"));
  opus47.input.model = "claude-opus-4.7";
  opus47.input.thinking = "xhigh";
  await opus47.run();
  assert.deepEqual(opus47.requests[0]!.body.output_config, { effort: "xhigh" });
});

test("OpenAI non-reasoning models omit unsupported effort settings", async () => {
  const f = fixture(variants[2], minimal("openai")); f.input.model = "gpt-4.1";
  await f.run();
  assert.equal(f.requests[0]!.body.reasoning, undefined);
});

test("Gemini signature-only chunks retain the signature on the preceding native tool part", async () => {
  const source = [
    { candidates: [{ content: { parts: [{ functionCall: { name: "weather", args: { city: "A" } } }] } }] },
    { candidates: [{ content: { parts: [{ thoughtSignature: "late-signature" }] }, finishReason: "STOP" }] },
  ].map(frame).join("");
  const first = await fixture(variants[6], source).run();
  assert.equal(first.stopReason, "toolUse");
  const tool = first.content.find(p => p.type === "toolCall")!;
  const next = fixture(variants[6], minimal("google"));
  next.input.messages = [JSON.parse(JSON.stringify(first)), { role: "toolResult", toolCallId: tool.id, toolName: tool.name, content: "sunny" }];
  await next.run();
  const body = next.requests[0]!.body;
  assert.equal(body.contents[0].parts[0].thoughtSignature, "late-signature");
  assert.equal(body.contents[1].parts[0].functionResponse.id, undefined, "locally generated tool IDs are not sent as native Gemini IDs");
});

test("SSE rejects unbounded events and releases its reader", async () => {
  let cancelled = false;
  const source = "data: " + "x".repeat(4_194_305);
  const response = new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(source)); },
    cancel() { cancelled = true; },
  }));
  await assert.rejects(readSSE(response.body!, new AbortController().signal, async () => false), /size limit/);
  assert.equal(response.body!.locked, false);
  assert.equal(cancelled, true);
});

test("multimodal user payloads (images and PDFs) map cleanly across all 5 providers including Cloudflare AI Gateway routes", async () => {
  const pngB64 = "iVBORw0KGgo=";
  const pdfB64 = "JVBERi0xLjQK";
  const multimodalMessages: CloudCompletionInput["messages"] = [{
    role: "user",
    content: [
      { type: "text", text: "Inspect these files" },
      { type: "image", mimeType: "image/png", data: pngB64 },
      { type: "file", mimeType: "application/pdf", data: pdfB64, name: "invoice.pdf" },
    ],
  }];

  // 1. Anthropic (both API key and OAuth)
  for (const variant of [variants[0]!, variants[1]!]) {
    const f = fixture(variant, minimal("anthropic"));
    f.input.messages = multimodalMessages;
    const result = await f.run();
    assert.equal(result.stopReason, "stop", result.errorMessage);
    assert.deepEqual(f.requests[0]!.body.messages, [{
      role: "user",
      content: [
        { type: "text", text: "Inspect these files" },
        { type: "image", source: { type: "base64", media_type: "image/png", data: pngB64 } },
        { type: "document", source: { type: "base64", media_type: "application/pdf", data: pdfB64 }, title: "invoice.pdf" },
      ],
    }]);
  }

  // 2. OpenAI (both API key and Codex OAuth)
  for (const variant of [variants[2]!, variants[3]!]) {
    const f = fixture(variant, minimal("openai"));
    f.input.messages = multimodalMessages;
    const result = await f.run();
    assert.equal(result.stopReason, "stop", result.errorMessage);
    assert.deepEqual(f.requests[0]!.body.input, [{
      role: "user",
      content: [
        { type: "input_text", text: "Inspect these files" },
        { type: "input_image", image_url: `data:image/png;base64,${pngB64}` },
        { type: "input_file", filename: "invoice.pdf", file_data: `data:application/pdf;base64,${pdfB64}` },
      ],
    }]);
  }

  // 3. Google Gemini
  {
    const f = fixture(variants[6]!, minimal("google"));
    f.input.messages = multimodalMessages;
    const result = await f.run();
    assert.equal(result.stopReason, "stop", result.errorMessage);
    assert.deepEqual(f.requests[0]!.body.contents, [{
      role: "user",
      parts: [
        { text: "Inspect these files" },
        { inlineData: { mimeType: "image/png", data: pngB64 } },
        { inlineData: { mimeType: "application/pdf", data: pdfB64 } },
      ],
    }]);
  }

  // 4. xAI: images map to image_url, PDF degrades to text (never sent as binary file block)
  for (const variant of [variants[4]!, variants[5]!]) {
    const f = fixture(variant, minimal("xai"));
    f.input.messages = multimodalMessages;
    const result = await f.run();
    assert.equal(result.stopReason, "stop", result.errorMessage);
    const userMsg = f.requests[0]!.body.messages.find((m: any) => m.role === "user");
    assert.equal(Array.isArray(userMsg.content), true);
    assert.deepEqual(userMsg.content[0], { type: "text", text: "Inspect these files" });
    assert.deepEqual(userMsg.content[1], { type: "image_url", image_url: { url: `data:image/png;base64,${pngB64}` } });
    assert.equal(userMsg.content[2].type, "text");
    assert.match(userMsg.content[2].text, /invoice\.pdf.*application\/pdf/);
    assert.equal(JSON.stringify(userMsg).includes(pdfB64), false, "xAI never forwards raw PDF base64");

    // PDF-only message collapses to plain string content for text-only Chat Completions models
    const pdfOnly = fixture(variant, minimal("xai"));
    pdfOnly.input.messages = [{
      role: "user",
      content: [
        { type: "text", text: "Read this" },
        { type: "file", mimeType: "application/pdf", data: pdfB64, name: "invoice.pdf" },
      ],
    }];
    await pdfOnly.run();
    const pdfOnlyUser = pdfOnly.requests[0]!.body.messages.find((m: any) => m.role === "user");
    assert.equal(typeof pdfOnlyUser.content, "string");
    assert.match(pdfOnlyUser.content, /Read this/);
    assert.match(pdfOnlyUser.content, /invoice\.pdf/);
  }

  // 5. Cloudflare AI Gateway: Anthropic, OpenAI, and /compat routes
  const cfBase = "https://gateway.ai.cloudflare.com/v1/acct-123/axo-gw";
  const cfVariant = {
    name: "Cloudflare AI Gateway",
    resolved: {
      provider: "cloudflare" as const,
      accountId: "00000000-0000-4000-8000-000000000099",
      baseUrl: cfBase,
      credential: { kind: "apiKey" as const, apiKey: "cf-secret-token" },
    },
    model: "anthropic/claude-sonnet-4-6",
  };
  const cfClaude = fixture(cfVariant, minimal("anthropic"));
  cfClaude.input.messages = multimodalMessages;
  await cfClaude.run();
  assert.equal(cfClaude.requests[0]!.url, `${cfBase}/anthropic/v1/messages`);
  assert.equal(cfClaude.requests[0]!.body.messages[0].content[1].type, "image");
  assert.equal(cfClaude.requests[0]!.body.messages[0].content[2].type, "document");

  const cfOpenai = fixture({ ...cfVariant, model: "openai/gpt-5.4" }, minimal("openai"));
  cfOpenai.input.messages = multimodalMessages;
  await cfOpenai.run();
  assert.equal(cfOpenai.requests[0]!.url, `${cfBase}/openai/responses`);
  assert.equal(cfOpenai.requests[0]!.body.input[0].content[1].type, "input_image");
  assert.equal(cfOpenai.requests[0]!.body.input[0].content[2].type, "input_file");

  const cfCompat = fixture({ ...cfVariant, model: "workers-ai/@cf/meta/llama-4-scout-17b-16e-instruct" }, minimal("xai"));
  cfCompat.input.messages = multimodalMessages;
  await cfCompat.run();
  assert.equal(cfCompat.requests[0]!.url, `${cfBase}/compat/chat/completions`);
  const compatUser = cfCompat.requests[0]!.body.messages.find((m: any) => m.role === "user");
  assert.equal(compatUser.content[1].type, "image_url");
  assert.equal(compatUser.content[2].type, "text");
  assert.equal(JSON.stringify(compatUser).includes(pdfB64), false, "Cloudflare /compat degrades PDF to text");
});
