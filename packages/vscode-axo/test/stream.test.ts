import assert from "node:assert/strict";
import test from "node:test";
import { AxoCloudError, AxoCloudHttpError } from "../src/errors.ts";
import { TOOL_MODE_REQUIRED, convertTools } from "../src/messages.ts";
import {
  buildChatRequestBody,
  streamChatCompletion,
  type StreamChatOptions,
  type StreamedToolCall,
} from "../src/stream.ts";
import type { ChatUsage } from "../src/status.ts";

const TEST_TOKEN = "axo_mp_test_secret_token_1234567890";
const BASE_URL = "https://axo.leostera.dev/inference/v1";

function sseResponse(events: unknown[], options: { chunkSize?: number; status?: number; headers?: Record<string, string> } = {}): Response {
  const encoder = new TextEncoder();
  const frames = events.map(event => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`).join("");
  const bytes = encoder.encode(frames);
  const chunkSize = options.chunkSize ?? bytes.length;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        controller.enqueue(bytes.slice(offset, offset + chunkSize));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: options.status ?? 200,
    headers: { "content-type": "text/event-stream; charset=utf-8", ...options.headers },
  });
}

function jsonResponse(payload: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function recorder() {
  const text: string[] = [];
  const thinking: string[] = [];
  const toolCalls: StreamedToolCall[] = [];
  const usage: ChatUsage[] = [];
  const logs: string[] = [];
  return {
    text,
    thinking,
    toolCalls,
    usage,
    logs,
    callbacks: {
      onText: (chunk: string) => {
        text.push(chunk);
      },
      onThinking: (chunk: string) => {
        thinking.push(chunk);
      },
      onToolCall: (call: StreamedToolCall) => {
        toolCalls.push(call);
      },
      onUsage: (value: ChatUsage) => {
        usage.push(value);
      },
      logger: (message: string) => {
        logs.push(message);
      },
    },
  };
}

test("buildChatRequestBody includes streaming usage, tools, tool_choice, and max_tokens", () => {
  const tools = convertTools([{ name: "read", description: "Read", inputSchema: { type: "object" } }]);
  const body = buildChatRequestBody({
    model: "axo-auto/automodel",
    messages: [{ role: "user", content: "hello" }],
    tools,
    toolMode: TOOL_MODE_REQUIRED,
    maxTokens: 2048,
  });
  assert.deepEqual(body, {
    model: "axo-auto/automodel",
    messages: [{ role: "user", content: "hello" }],
    stream: true,
    stream_options: { include_usage: true },
    tools,
    tool_choice: "required",
    max_tokens: 2048,
  });

  const minimal = buildChatRequestBody({ model: "m", messages: [{ role: "user", content: "x" }] });
  assert.deepEqual(minimal, {
    model: "m",
    messages: [{ role: "user", content: "x" }],
    stream: true,
    stream_options: { include_usage: true },
  });
});

test("streams text, reasoning, usage, and accumulates streamed tool calls", async () => {
  const events = [
    { id: "chatcmpl-1", model: "anthropic/claude", choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { reasoning_content: "thinking " }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { reasoning_content: "hard" }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { content: "Hel" }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { content: "lo!" }, finish_reason: null }] },
    {
      choices: [{
        index: 0,
        delta: {
          tool_calls: [
            { index: 0, id: "call_a", type: "function", function: { name: "read_file", arguments: "{\"path\":" } },
            { index: 1, id: "call_b", type: "function", function: { name: "list_dir", arguments: "" } },
          ],
        },
        finish_reason: null,
      }],
    },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "\"a.txt\"}" } }] }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 1, function: { arguments: "{\"dir\":\".\"}" } }] }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
    { choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } },
    "[DONE]",
  ];
  let capturedBody: Record<string, unknown> | undefined;
  let capturedUrl = "";
  let capturedAuth = "";
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    capturedUrl = String(input);
    capturedAuth = new Headers(init?.headers).get("authorization") ?? "";
    capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return sseResponse(events, { chunkSize: 17 });
  }) as typeof fetch;

  const rec = recorder();
  const result = await streamChatCompletion({
    baseUrl: `${BASE_URL}/`,
    token: TEST_TOKEN,
    body: buildChatRequestBody({ model: "axo-auto/automodel", messages: [{ role: "user", content: "hi" }] }),
    fetchImpl,
    ...rec.callbacks,
  });

  assert.equal(capturedUrl, `${BASE_URL}/chat/completions`);
  assert.equal(capturedAuth, `Bearer ${TEST_TOKEN}`);
  assert.equal(capturedBody?.stream, true);
  assert.deepEqual(capturedBody?.stream_options, { include_usage: true });
  assert.equal(rec.text.join(""), "Hello!");
  assert.equal(rec.thinking.join(""), "thinking hard");
  assert.deepEqual(rec.toolCalls, [
    { id: "call_a", name: "read_file", input: { path: "a.txt" } },
    { id: "call_b", name: "list_dir", input: { dir: "." } },
  ]);
  assert.deepEqual(rec.usage, [{ promptTokens: 100, completionTokens: 20, totalTokens: 120 }]);
  assert.deepEqual(result, {
    finishReason: "tool_calls",
    usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
    responseModel: "anthropic/claude",
  });
});

test("handles legacy reasoning and thinking deltas and malformed frames", async () => {
  const fetchImpl = (async () =>
    sseResponse([
      { choices: [{ index: 0, delta: { reasoning: "r1" } }] },
      { choices: [{ index: 0, delta: { thinking: "r2" } }] },
      "not json",
      { choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] },
      "[DONE]",
    ])) as typeof fetch;
  const rec = recorder();
  await streamChatCompletion({
    baseUrl: BASE_URL,
    token: TEST_TOKEN,
    body: {},
    fetchImpl,
    ...rec.callbacks,
  });
  assert.equal(rec.thinking.join(""), "r1r2");
  assert.equal(rec.text.join(""), "ok");
  assert.equal(rec.logs.filter(line => line.includes("malformed")).length, 1);
});

test("handles non-streaming JSON completions with text, reasoning, and tool calls", async () => {
  const fetchImpl = (async () =>
    jsonResponse({
      model: "p/m",
      choices: [{
        finish_reason: "tool_calls",
        message: {
          content: "hello",
          reasoning_content: "why",
          tool_calls: [
            { id: "call_1", type: "function", function: { name: "do_it", arguments: "{\"x\":1}" } },
          ],
        },
      }],
      usage: { prompt_tokens: 5, completion_tokens: 6, total_tokens: 11 },
    })) as typeof fetch;
  const rec = recorder();
  const result = await streamChatCompletion({
    baseUrl: BASE_URL,
    token: TEST_TOKEN,
    body: {},
    fetchImpl,
    ...rec.callbacks,
  });
  assert.equal(rec.text.join(""), "hello");
  assert.equal(rec.thinking.join(""), "why");
  assert.deepEqual(rec.toolCalls, [{ id: "call_1", name: "do_it", input: { x: 1 } }]);
  assert.equal(result.finishReason, "tool_calls");
  assert.deepEqual(result.usage, { promptTokens: 5, completionTokens: 6, totalTokens: 11 });
});

test("maps 401/403 to auth errors with re-auth guidance and redacts the token", async () => {
  for (const status of [401, 403]) {
    const fetchImpl = (async () =>
      jsonResponse(
        { error: { message: `token ${TEST_TOKEN} rejected`, type: "auth_error", code: "invalid_token" } },
        status,
      )) as typeof fetch;
    await assert.rejects(
      streamChatCompletion({
        baseUrl: BASE_URL,
        token: TEST_TOKEN,
        body: {},
        fetchImpl,
        ...recorder().callbacks,
      }),
      (error: unknown) => {
        assert.ok(error instanceof AxoCloudHttpError);
        assert.equal(error.status, status);
        assert.equal(error.isAuthError, true);
        assert.equal(error.code, "invalid_token");
        assert.match(error.message, /Set Model Token/);
        assert.ok(!error.message.includes(TEST_TOKEN));
        return true;
      },
    );
  }
});

test("maps 429 upstream_rate_limited with retry-after", async () => {
  const fetchImpl = (async () =>
    jsonResponse(
      {
        error: {
          message: "upstream provider returned 429",
          type: "rate_limit_error",
          code: "upstream_rate_limited",
        },
      },
      429,
      { "retry-after": "12" },
    )) as typeof fetch;
  await assert.rejects(
    streamChatCompletion({
      baseUrl: BASE_URL,
      token: TEST_TOKEN,
      body: {},
      fetchImpl,
      ...recorder().callbacks,
    }),
    (error: unknown) => {
      assert.ok(error instanceof AxoCloudHttpError);
      assert.equal(error.status, 429);
      assert.equal(error.isRateLimited, true);
      assert.equal(error.code, "upstream_rate_limited");
      assert.equal(error.retryAfterSeconds, 12);
      assert.match(error.message, /upstream_rate_limited/);
      assert.match(error.message, /Retry after 12s/);
      return true;
    },
  );
});

test("surfaces mid-stream error envelopes and aborts cleanly", async () => {
  const errorFetch = (async () =>
    sseResponse([
      { choices: [{ index: 0, delta: { content: "partial" } }] },
      { error: { message: "upstream died", code: "upstream_error", type: "api_error" } },
    ])) as typeof fetch;
  const rec = recorder();
  await assert.rejects(
    streamChatCompletion({
      baseUrl: BASE_URL,
      token: TEST_TOKEN,
      body: {},
      fetchImpl: errorFetch,
      ...rec.callbacks,
    }),
    (error: unknown) => {
      assert.ok(error instanceof AxoCloudError);
      assert.equal(error.code, "upstream_error");
      assert.match(error.message, /upstream died/);
      return true;
    },
  );
  assert.equal(rec.text.join(""), "partial");

  const controller = new AbortController();
  controller.abort();
  const abortFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    if (init?.signal?.aborted) throw new DOMException("aborted", "AbortError");
    return sseResponse([]);
  }) as typeof fetch;
  await assert.rejects(
    streamChatCompletion({
      baseUrl: BASE_URL,
      token: TEST_TOKEN,
      body: {},
      fetchImpl: abortFetch,
      signal: controller.signal,
      ...recorder().callbacks,
    }),
    (error: unknown) => error instanceof Error && error.name === "AbortError",
  );
});

test("rejects truncated SSE streams but accepts finish_reason without [DONE]", async () => {
  const truncatedFetch = (async () =>
    sseResponse([{ choices: [{ index: 0, delta: { content: "partial" }, finish_reason: null }] }])) as typeof fetch;
  await assert.rejects(
    streamChatCompletion({
      baseUrl: BASE_URL,
      token: TEST_TOKEN,
      body: {},
      fetchImpl: truncatedFetch,
      ...recorder().callbacks,
    }),
    (error: unknown) => {
      assert.ok(error instanceof AxoCloudError);
      assert.match(error.message, /ended before completion/);
      return true;
    },
  );

  const finishOnlyFetch = (async () =>
    sseResponse([{ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] }])) as typeof fetch;
  const rec = recorder();
  const result = await streamChatCompletion({
    baseUrl: BASE_URL,
    token: TEST_TOKEN,
    body: {},
    fetchImpl: finishOnlyFetch,
    ...rec.callbacks,
  });
  assert.equal(rec.text.join(""), "ok");
  assert.equal(result.finishReason, "stop");
});

test("handles JSON responses without an application/json content type", async () => {
  const fetchImpl = (async () =>
    new Response(JSON.stringify({
      choices: [{ finish_reason: "stop", message: { content: "plain json" } }],
      usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
    }), { status: 200 })) as typeof fetch;
  const rec = recorder();
  const result = await streamChatCompletion({
    baseUrl: BASE_URL,
    token: TEST_TOKEN,
    body: {},
    fetchImpl,
    ...rec.callbacks,
  });
  assert.equal(rec.text.join(""), "plain json");
  assert.equal(result.finishReason, "stop");
  assert.deepEqual(result.usage, { promptTokens: 1, completionTokens: 2, totalTokens: 3 });
});

test("times out stalled response headers and idle streams", async () => {
  const headerTimeoutFetch = (async (_input: string | URL | Request, init?: RequestInit) =>
    await new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
    })) as typeof fetch;
  await assert.rejects(
    streamChatCompletion({
      baseUrl: BASE_URL,
      token: TEST_TOKEN,
      body: {},
      fetchImpl: headerTimeoutFetch,
      headersTimeoutMs: 15,
      ...recorder().callbacks,
    }),
    (error: unknown) => {
      assert.ok(error instanceof AxoCloudError);
      assert.match(error.message, /timed out waiting for response headers/);
      return true;
    },
  );

  const idleTimeoutFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"x\"}}]}\n\n"));
        init?.signal?.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")), { once: true });
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  await assert.rejects(
    streamChatCompletion({
      baseUrl: BASE_URL,
      token: TEST_TOKEN,
      body: {},
      fetchImpl: idleTimeoutFetch,
      idleTimeoutMs: 25,
      ...recorder().callbacks,
    }),
    (error: unknown) => {
      assert.ok(error instanceof AxoCloudError);
      assert.match(error.message, /stream stalled/);
      return true;
    },
  );
});

test("redacts tokens from mid-stream error envelopes", async () => {
  const fetchImpl = (async () =>
    sseResponse([
      { error: { message: `upstream failed with ${TEST_TOKEN}`, code: "upstream_error" } },
    ])) as typeof fetch;
  await assert.rejects(
    streamChatCompletion({
      baseUrl: BASE_URL,
      token: TEST_TOKEN,
      body: {},
      fetchImpl,
      ...recorder().callbacks,
    }),
    (error: unknown) => {
      assert.ok(error instanceof AxoCloudError);
      assert.equal(error.code, "upstream_error");
      assert.ok(!error.message.includes(TEST_TOKEN));
      assert.match(error.message, /\[redacted\]/);
      return true;
    },
  );
});

test("redacts token from network errors and defaults bad tool arguments to {}", async () => {
  const networkFetch = (async () => {
    throw new Error(`connect failed with ${TEST_TOKEN}`);
  }) as typeof fetch;
  await assert.rejects(
    streamChatCompletion({
      baseUrl: BASE_URL,
      token: TEST_TOKEN,
      body: {},
      fetchImpl: networkFetch,
      ...recorder().callbacks,
    }),
    (error: unknown) => {
      assert.ok(error instanceof AxoCloudError);
      assert.ok(!error.message.includes(TEST_TOKEN));
      assert.match(error.message, /Failed to reach Axo Cloud/);
      return true;
    },
  );

  const badArgsFetch = (async () =>
    sseResponse([
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_x", function: { name: "broken", arguments: "{not json" } }] } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
      "[DONE]",
    ])) as typeof fetch;
  const rec = recorder();
  await streamChatCompletion({
    baseUrl: BASE_URL,
    token: TEST_TOKEN,
    body: {},
    fetchImpl: badArgsFetch,
    ...rec.callbacks,
  });
  assert.deepEqual(rec.toolCalls, [{ id: "call_x", name: "broken", input: {} }]);
  assert.ok(rec.logs.some(line => line.includes("not valid JSON")));
});
