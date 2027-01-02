import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createModelTokenResponseSchema,
  listModelTokensResponseSchema,
  revokeModelTokenResponseSchema,
} from "@axo/protocol";
import { APP_ORIGIN, harness, signIn, signInNative, testSessionSecret, type Harness } from "./harness";
import { serveModelTokens, revokeModelToken } from "../src/http/model-tokens";
import { formatSessionToken, newSessionToken } from "../src/auth/session";
import { parsePinnedProviderSlug } from "../src/http/model-gateway";

const encoder = new TextEncoder();

function sseResponse(events: Array<{ event?: string; data: unknown }>, extraHeaders: Record<string, string> = {}): Response {
  const body = events
    .map(({ event, data }) => `${event ? `event: ${event}\n` : ""}data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`)
    .join("");
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/event-stream; charset=utf-8", ...extraHeaders },
  });
}

function parseSseData(text: string): Array<unknown> {
  const frames: Array<unknown> = [];
  for (const block of text.split("\n\n")) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    const dataLines = trimmed
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim());
    if (!dataLines.length) continue;
    const raw = dataLines.join("\n");
    if (raw === "[DONE]") {
      frames.push("[DONE]");
    } else {
      frames.push(JSON.parse(raw));
    }
  }
  return frames;
}

async function createToken(h: Harness, headers: Record<string, string>, name = "Pi Harness") {
  const res = await fetch(new URL("api/v1/account/model-tokens", h.url), {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  });
  assert.equal(res.status, 201);
  return createModelTokenResponseSchema.parse(await res.json());
}

async function connectProvider(h: Harness, headers: Record<string, string>, payload: Record<string, unknown>) {
  const res = await fetch(new URL("api/v1/account/providers", h.url), {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  assert.equal(res.status, 200);
  return res.json() as Promise<Record<string, unknown>>;
}

test("parsePinnedProviderSlug maps canonical slugs, cloudflare alias, and account-qualified slugs", () => {
  assert.deepEqual(parsePinnedProviderSlug("axo-auto"), { kind: "auto", slug: "axo-auto" });
  assert.deepEqual(parsePinnedProviderSlug("openai"), { kind: "provider", provider: "openai", slug: "openai" });
  assert.deepEqual(parsePinnedProviderSlug("anthropic"), { kind: "provider", provider: "anthropic", slug: "anthropic" });
  assert.deepEqual(parsePinnedProviderSlug("cloudflare"), { kind: "provider", provider: "cloudflare", slug: "cloudflare" });
  assert.deepEqual(parsePinnedProviderSlug("cloudflare-ai-gateway"), { kind: "provider", provider: "cloudflare", slug: "cloudflare-ai-gateway" });
  const id = "0b8f4e2a-7c1d-4e6b-9a3f-5d2c8e1b7a49";
  assert.deepEqual(parsePinnedProviderSlug(`openai--${id}`), { kind: "provider", provider: "openai", accountId: id, slug: `openai--${id}` });
  assert.equal(parsePinnedProviderSlug("unknown-provider"), null);
  assert.equal(parsePinnedProviderSlug("openai--not-a-uuid"), null);
});

test("model token CRUD, owner-only enforcement, CORS preflight, and isolation", async () => {
  const h = await harness();
  try {
    const alice = await signIn(h, "tokens-alice");
    const bob = await signIn(h, "tokens-bob");

    // Unauthenticated rejected
    assert.equal((await fetch(new URL("api/v1/account/model-tokens", h.url))).status, 401);
    assert.equal((await fetch(new URL("api/v1/account/model-tokens", h.url), { method: "POST", body: "{}" })).status, 401);

    // Cookie CSRF Origin check on POST and DELETE
    assert.equal(
      (await fetch(new URL("api/v1/account/model-tokens", h.url), {
        method: "POST",
        headers: { Cookie: alice.headers.Cookie!, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "No Origin" }),
      })).status,
      403,
    );

    // CORS preflight allows DELETE and Authorization for APP_ORIGIN
    const preflight = await fetch(new URL("api/v1/account/model-tokens/0b8f4e2a-7c1d-4e6b-9a3f-5d2c8e1b7a49", h.url), {
      method: "OPTIONS",
      headers: {
        Origin: APP_ORIGIN,
        "Access-Control-Request-Method": "DELETE",
        "Access-Control-Request-Headers": "Authorization, Content-Type",
      },
    });
    assert.equal(preflight.status, 204);
    assert.match(preflight.headers.get("Access-Control-Allow-Methods") ?? "", /\bDELETE\b/);
    assert.match(preflight.headers.get("Access-Control-Allow-Headers") ?? "", /\bAuthorization\b/);

    // Third-party MCP OPTIONS preflight on /api/v1/account/hosts/:host/mcp is NOT blocked with 403
    const mcpPreflight = await fetch(new URL("api/v1/account/hosts/0b8f4e2a-7c1d-4e6b-9a3f-5d2c8e1b7a49/mcp", h.url), {
      method: "OPTIONS",
      headers: {
        Origin: "https://claude.ai",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "Authorization, Content-Type, Mcp-Session-Id",
      },
    });
    assert.equal(mcpPreflight.status, 204);

    // Create token (shown once)
    const created = await createToken(h, alice.headers, "Mac Studio Pi");
    assert.ok(created.token.startsWith("axo_mp_"));
    assert.ok(created.token.startsWith(created.prefix));
    assert.equal(created.name, "Mac Studio Pi");

    // A JSON string body "too_large" is invalid schema (400), never mistaken for the size sentinel
    const stringBody = await fetch(new URL("api/v1/account/model-tokens", h.url), {
      method: "POST",
      headers: { ...alice.headers, "Content-Type": "application/json" },
      body: JSON.stringify("too_large"),
    });
    assert.equal(stringBody.status, 400);

    // List returns metadata only — never the raw token or secret
    const listedRes = await fetch(new URL("api/v1/account/model-tokens", h.url), { headers: alice.headers });
    assert.equal(listedRes.status, 200);
    const listedText = await listedRes.text();
    assert.equal(listedText.includes(created.token), false);
    const listed = listModelTokensResponseSchema.parse(JSON.parse(listedText));
    assert.equal(listed.tokens.length, 1);
    assert.equal(listed.tokens[0]!.id, created.id);
    assert.equal(listed.tokens[0]!.prefix, created.prefix);
    assert.equal(listed.tokens[0]!.lastUsedAt, null);

    // Bob cannot see or revoke Alice's token
    const bobList = listModelTokensResponseSchema.parse(
      await (await fetch(new URL("api/v1/account/model-tokens", h.url), { headers: bob.headers })).json(),
    );
    assert.equal(bobList.tokens.length, 0);
    const bobDelete = await fetch(new URL(`api/v1/account/model-tokens/${created.id}`, h.url), {
      method: "DELETE",
      headers: bob.headers,
    });
    assert.equal(bobDelete.status, 404);

    // Invalid UUID returns 400
    assert.equal(
      (await fetch(new URL("api/v1/account/model-tokens/not-a-uuid", h.url), { method: "DELETE", headers: alice.headers })).status,
      400,
    );

    // Alice revokes her token
    const deleted = await fetch(new URL(`api/v1/account/model-tokens/${created.id}`, h.url), {
      method: "DELETE",
      headers: alice.headers,
    });
    assert.equal(deleted.status, 200);
    assert.deepEqual(revokeModelTokenResponseSchema.parse(await deleted.json()), { ok: true, id: created.id });

    // Second revoke is 404 and list is empty
    assert.equal(
      (await fetch(new URL(`api/v1/account/model-tokens/${created.id}`, h.url), { method: "DELETE", headers: alice.headers })).status,
      404,
    );
    const afterList = listModelTokensResponseSchema.parse(
      await (await fetch(new URL("api/v1/account/model-tokens", h.url), { headers: alice.headers })).json(),
    );
    assert.equal(afterList.tokens.length, 0);

    // agents:own scoped credentials cannot mint, list, or revoke model tokens
    const scopedToken = newSessionToken(crypto.randomUUID());
    const env = { OAUTH_CLIENT_ID: "test-client", SESSION_SECRET: testSessionSecret };
    const exports = {
      AxoAccountManager: {
        getByName: () => ({
          verifySession: async () => ({
            profile: { email: "scoped@example.com", name: null },
            expiresAt: Date.now() + 60_000,
            digest: "scoped-digest",
            scope: "agents:own",
          }),
        }),
      },
    } as unknown as Parameters<typeof serveModelTokens>[2];
    const bearer = { Authorization: `Bearer ${formatSessionToken(scopedToken)}` };
    assert.equal((await serveModelTokens(new Request("https://axo.leostera.dev/api/v1/account/model-tokens", { headers: bearer }), env, exports, {} as ExecutionContext)).status, 403);
    assert.equal((await serveModelTokens(new Request("https://axo.leostera.dev/api/v1/account/model-tokens", { method: "POST", headers: bearer, body: JSON.stringify({ name: "nope" }) }), env, exports, {} as ExecutionContext)).status, 403);
    assert.equal((await revokeModelToken(new Request(`https://axo.leostera.dev/api/v1/account/model-tokens/${created.id}`, { method: "DELETE", headers: bearer }), env, exports, {} as ExecutionContext, created.id)).status, 403);
  } finally {
    await h.close();
  }
});

test("inference auth rejects cookies, session tokens, revoked tokens, and unknown subpaths return JSON 404", async () => {
  const h = await harness();
  try {
    const web = await signIn(h, "gateway-auth-web");
    const native = await signInNative(h, "gateway-auth-native");
    const modelToken = await createToken(h, web.headers, "Test Key");

    // No auth -> 401 OpenAI envelope
    const noAuth = await fetch(new URL("inference/v1/models", h.url));
    assert.equal(noAuth.status, 401);
    assert.match(noAuth.headers.get("WWW-Authenticate") ?? "", /Bearer/);
    const noAuthJson = await noAuth.json() as { error: { type: string; code: string; message: string } };
    assert.equal(noAuthJson.error.type, "authentication_error");
    assert.equal(noAuthJson.error.code, "invalid_api_key");

    // Cookie auth MUST NOT work on /inference/*
    const cookieAttempt = await fetch(new URL("inference/v1/models", h.url), { headers: web.headers });
    assert.equal(cookieAttempt.status, 401);
    assert.equal((await cookieAttempt.json() as { error: { code: string } }).error.code, "invalid_api_key");

    // axo1.* native session bearer token MUST NOT work on /inference/*
    const sessionAttempt = await fetch(new URL("inference/v1/models", h.url), { headers: native.headers });
    assert.equal(sessionAttempt.status, 401);
    assert.equal((await sessionAttempt.json() as { error: { code: string } }).error.code, "invalid_api_key");

    // Unknown subpaths under /inference/* return OpenAI JSON 404 (not HTML or plain text)
    for (const path of ["inference", "inference/", "inference/unknown", "inference/v1/embeddings", "inference/providers/openai/unknown"]) {
      const res = await fetch(new URL(path, h.url), { headers: { Authorization: `Bearer ${modelToken.token}` } });
      assert.equal(res.status, 404, path);
      assert.match(res.headers.get("Content-Type") ?? "", /^application\/json/i);
      const body = await res.json() as { error: { code: string; type: string } };
      assert.equal(body.error.code, "not_found");
    }

    // Valid token works (and Bearer scheme is case-insensitive per RFC 7235)
    const ok = await fetch(new URL("inference/v1/models", h.url), {
      headers: { Authorization: `Bearer ${modelToken.token}` },
    });
    assert.equal(ok.status, 200);
    const lowerScheme = await fetch(new URL("inference/v1/models", h.url), {
      headers: { Authorization: `bearer ${modelToken.token}` },
    });
    assert.equal(lowerScheme.status, 200);

    // Revoke immediately invalidates token
    const rev = await fetch(new URL(`api/v1/account/model-tokens/${modelToken.id}`, h.url), {
      method: "DELETE",
      headers: web.headers,
    });
    assert.equal(rev.status, 200);

    const afterRevoke = await fetch(new URL("inference/v1/models", h.url), {
      headers: { Authorization: `Bearer ${modelToken.token}` },
    });
    assert.equal(afterRevoke.status, 401);
    assert.equal((await afterRevoke.json() as { error: { code: string } }).error.code, "invalid_api_key");
  } finally {
    await h.close();
  }
});

test("GET /inference/v1/models and /inference/providers/:provider/v1/models expose catalog accurately", async () => {
  const cfAccountId = "a".repeat(32);
  const h = await harness({
    outbound: async (request) => {
      if (request.url === "https://api.anthropic.com/v1/models") {
        return Response.json({ data: [{ id: "claude-opus-4-6", display_name: "Claude Opus 4.6" }] });
      }
      if (request.url === "https://api.openai.com/v1/models") {
        return Response.json({ data: [{ id: "gpt-5.4" }, { id: "gpt-4o" }] });
      }
      if (request.url === `https://gateway.ai.cloudflare.com/v1/${cfAccountId}/my-gw/compat/models`) {
        return Response.json({
          data: [
            { id: "anthropic/claude-opus-4-6" },
            { id: "workers-ai/@cf/openai/gpt-oss-120b" },
          ],
        });
      }
      if (request.url.startsWith(`https://api.cloudflare.com/client/v4/accounts/${cfAccountId}/ai/models/search`)) {
        return Response.json({ success: true, result: [{ name: "@cf/openai/gpt-oss-120b", properties: [] }] });
      }
      return undefined;
    },
  });
  try {
    const account = await signIn(h, "catalog-user");
    await connectProvider(h, account.headers, { op: "connectApiKey", provider: "anthropic", apiKey: "sk-ant-test-key" });
    await connectProvider(h, account.headers, { op: "connectApiKey", provider: "openai", apiKey: "sk-openai-test-key" });
    await connectProvider(h, account.headers, {
      op: "connectApiKey",
      provider: "cloudflare",
      apiKey: "cf-aig-test-token",
      cloudflareAccountId: cfAccountId,
      cloudflareGatewayId: "my-gw",
    });
    const token = await createToken(h, account.headers, "Catalog Reader");
    const auth = { Authorization: `Bearer ${token.token}` };

    // Aggregate list: axo-auto/automodel first + connected models only (no disconnected xai/google)
    const aggRes = await fetch(new URL("inference/v1/models", h.url), { headers: auth });
    assert.equal(aggRes.status, 200);
    const agg = await aggRes.json() as { object: string; data: Array<{ id: string; object: string; owned_by: string; created: number }> };
    assert.equal(agg.object, "list");
    assert.equal(agg.data[0]!.id, "axo-auto/automodel");
    assert.equal(agg.data[0]!.object, "model");
    assert.equal(agg.data[0]!.owned_by, "axo-cloud");
    const ids = agg.data.map((m) => m.id);
    assert.ok(ids.includes("anthropic/claude-opus-4-6"));
    assert.ok(ids.includes("openai/gpt-5.4"));
    assert.ok(ids.includes("cloudflare/anthropic/claude-opus-4-6"));
    assert.ok(ids.includes("cloudflare/workers-ai/@cf/openai/gpt-oss-120b"));
    assert.equal(ids.some((id) => id.startsWith("xai/") || id.startsWith("google/")), false);

    // Pinned openai: bare model ids
    const openaiRes = await fetch(new URL("inference/providers/openai/v1/models", h.url), { headers: auth });
    assert.equal(openaiRes.status, 200);
    const openaiIds = ((await openaiRes.json()) as { data: Array<{ id: string }> }).data.map((m) => m.id);
    assert.deepEqual(openaiIds, ["gpt-5.4", "gpt-4o"]);

    // Pinned cloudflare AND cloudflare-ai-gateway alias: bare Cloudflare model ids
    for (const slug of ["cloudflare", "cloudflare-ai-gateway"]) {
      const cfRes = await fetch(new URL(`inference/providers/${slug}/v1/models`, h.url), { headers: auth });
      assert.equal(cfRes.status, 200);
      const cfIds = ((await cfRes.json()) as { data: Array<{ id: string }> }).data.map((m) => m.id);
      assert.ok(cfIds.includes("anthropic/claude-opus-4-6"));
      assert.ok(cfIds.includes("workers-ai/@cf/openai/gpt-oss-120b"));
      assert.equal(cfIds.some((id) => id.startsWith("cloudflare/")), false);
    }

    // Pinned axo-auto
    const autoRes = await fetch(new URL("inference/providers/axo-auto/v1/models", h.url), { headers: auth });
    assert.equal(autoRes.status, 200);
    assert.deepEqual(((await autoRes.json()) as { data: Array<{ id: string }> }).data.map((m) => m.id), ["automodel"]);

    // Unconnected provider & unknown slug -> 404 OpenAI error
    for (const slug of ["xai", "google", "opencode-cf", "does-not-exist"]) {
      const res = await fetch(new URL(`inference/providers/${slug}/v1/models`, h.url), { headers: auth });
      assert.equal(res.status, 404, slug);
      assert.equal((await res.json() as { error: { code: string } }).error.code, "provider_not_found");
    }
  } finally {
    await h.close();
  }
});

test("POST chat/completions supports streaming deltas, reasoning_content, tool_calls, usage, and parameters across Anthropic, OpenAI, Google, and Cloudflare", async () => {
  const cfAccountId = "b".repeat(32);
  const capturedBodies: Array<{ url: string; body: Record<string, unknown> }> = [];

  const h = await harness({
    outbound: async (request) => {
      if (request.url === "https://api.anthropic.com/v1/models") {
        return Response.json({ data: [{ id: "claude-opus-4-6" }] });
      }
      if (request.url === "https://api.openai.com/v1/models") {
        return Response.json({ data: [{ id: "gpt-5.4" }] });
      }
      if (request.url === "https://generativelanguage.googleapis.com/v1beta/models") {
        return Response.json({
          models: [{ name: "models/gemini-2.5-pro", displayName: "Gemini 2.5 Pro", supportedGenerationMethods: ["generateContent"] }],
        });
      }
      if (request.url === `https://gateway.ai.cloudflare.com/v1/${cfAccountId}/gw1/compat/models`) {
        return Response.json({ data: [{ id: "workers-ai/@cf/openai/gpt-oss-120b" }] });
      }
      if (request.url.startsWith(`https://api.cloudflare.com/client/v4/accounts/${cfAccountId}/ai/models/search`)) {
        return Response.json({ success: true, result: [{ name: "@cf/openai/gpt-oss-120b", properties: [] }] });
      }

      if (request.url === "https://api.anthropic.com/v1/messages") {
        const body = await request.json() as Record<string, unknown>;
        capturedBodies.push({ url: request.url, body });
        return sseResponse([
          { event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: 42, cache_read_input_tokens: 8 } } } },
          { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } } },
          { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Step 1. " } } },
          { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Step 2." } } },
          { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
          { event: "content_block_start", data: { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } } },
          { event: "content_block_delta", data: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Hello " } } },
          { event: "content_block_delta", data: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "world" } } },
          { event: "content_block_stop", data: { type: "content_block_stop", index: 1 } },
          { event: "content_block_start", data: { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "toolu_1", name: "get_weather", input: {} } } },
          { event: "content_block_delta", data: { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"city":' } } },
          { event: "content_block_delta", data: { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '"Lisbon"}' } } },
          { event: "content_block_stop", data: { type: "content_block_stop", index: 2 } },
          { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 17 } } },
          { event: "message_stop", data: { type: "message_stop" } },
        ]);
      }

      if (request.url === "https://api.openai.com/v1/responses") {
        const body = await request.json() as Record<string, unknown>;
        capturedBodies.push({ url: request.url, body });
        return sseResponse([
          { event: "response.output_item.added", data: { type: "response.output_item.added", output_index: 0, item: { type: "reasoning", summary: [] } } },
          { event: "response.reasoning_summary_text.delta", data: { type: "response.reasoning_summary_text.delta", output_index: 0, delta: "Checking files" } },
          { event: "response.output_item.done", data: { type: "response.output_item.done", output_index: 0, item: { type: "reasoning", summary: [{ text: "Checking files" }] } } },
          { event: "response.output_item.added", data: { type: "response.output_item.added", output_index: 1, item: { type: "message", content: [] } } },
          { event: "response.output_text.delta", data: { type: "response.output_text.delta", output_index: 1, content_index: 0, delta: "Done!" } },
          {
            event: "response.completed",
            data: {
              type: "response.completed",
              response: {
                status: "completed",
                usage: { input_tokens: 30, output_tokens: 12, input_tokens_details: { cached_tokens: 10 } },
              },
            },
          },
        ]);
      }

      if (request.url.startsWith("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent")) {
        const body = await request.json() as Record<string, unknown>;
        capturedBodies.push({ url: request.url, body });
        return sseResponse([
          {
            data: {
              candidates: [{ index: 0, content: { parts: [{ text: "Sunny 24C in Lisbon." }] }, finishReason: "STOP" }],
              usageMetadata: { promptTokenCount: 25, candidatesTokenCount: 9, thoughtsTokenCount: 0 },
            },
          },
        ]);
      }

      if (request.url === `https://gateway.ai.cloudflare.com/v1/${cfAccountId}/gw1/compat/chat/completions`) {
        const body = await request.json() as Record<string, unknown>;
        capturedBodies.push({ url: request.url, body });
        return sseResponse([
          { data: { choices: [{ index: 0, delta: { content: "CF reply" }, finish_reason: null }] } },
          { data: { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] } },
          { data: { choices: [], usage: { prompt_tokens: 11, completion_tokens: 4 } } },
          { data: "[DONE]" },
        ]);
      }

      return undefined;
    },
  });

  try {
    const account = await signIn(h, "completions-user");
    await connectProvider(h, account.headers, { op: "connectApiKey", provider: "anthropic", apiKey: "sk-ant-real-secret-9999" });
    await connectProvider(h, account.headers, { op: "connectApiKey", provider: "openai", apiKey: "sk-openai-real-secret-9999" });
    await connectProvider(h, account.headers, { op: "connectApiKey", provider: "google", apiKey: "AIza-real-secret-9999" });
    await connectProvider(h, account.headers, {
      op: "connectApiKey",
      provider: "cloudflare",
      apiKey: "cf-real-secret-9999",
      cloudflareAccountId: cfAccountId,
      cloudflareGatewayId: "gw1",
    });
    const cfSnapshot = await (await fetch(new URL("api/v1/account/providers", h.url), { headers: account.headers })).json() as {
      providers: Array<{ id: string; accounts: Array<{ accountId: string }> }>;
    };
    const cfProviderAccountId = cfSnapshot.providers.find((p) => p.id === "cloudflare")!.accounts[0]!.accountId;

    const token = await createToken(h, account.headers, "Pi Completions");
    const auth = { Authorization: `Bearer ${token.token}`, "Content-Type": "application/json" };

    // 1. Anthropic streaming via aggregate /inference/v1/chat/completions
    const antStreamRes = await fetch(new URL("inference/v1/chat/completions", h.url), {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        model: "anthropic/claude-opus-4-6",
        stream: true,
        stream_options: { include_usage: true },
        reasoning_effort: "high",
        max_tokens: 2048,
        stop: ["END"],
        tools: [{
          type: "function",
          function: {
            name: "get_weather",
            description: "Fetch weather",
            parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
          },
        }],
        tool_choice: "auto",
        messages: [
          { role: "system", content: "Be helpful." },
          { role: "user", content: "Weather in Lisbon?" },
        ],
      }),
    });
    assert.equal(antStreamRes.status, 200);
    assert.match(antStreamRes.headers.get("Content-Type") ?? "", /^text\/event-stream/i);
    assert.equal(antStreamRes.headers.get("X-Axo-Resolved-Model"), "anthropic/claude-opus-4-6");
    const frames = parseSseData(await antStreamRes.text());
    assert.equal(frames.at(-1), "[DONE]");
    const chunks = frames.slice(0, -1) as Array<{
      object: string;
      model: string;
      choices: Array<{ delta?: Record<string, unknown>; finish_reason?: string | null }>;
      usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number; prompt_tokens_details?: { cached_tokens: number } };
    }>;
    assert.ok(chunks.every((c) => c.object === "chat.completion.chunk" && c.model === "anthropic/claude-opus-4-6"));
    const reasoning = chunks.map((c) => (c.choices[0]?.delta?.reasoning_content as string | undefined) ?? "").join("");
    const text = chunks.map((c) => (c.choices[0]?.delta?.content as string | undefined) ?? "").join("");
    const toolCalls = chunks.flatMap((c) => (c.choices[0]?.delta?.tool_calls as Array<{ id: string; function: { name: string; arguments: string } }> | undefined) ?? []);
    assert.equal(reasoning, "Step 1. Step 2.");
    assert.equal(text, "Hello world");
    assert.equal(toolCalls.length, 1);
    assert.equal(toolCalls[0]!.id, "toolu_1");
    assert.equal(toolCalls[0]!.function.name, "get_weather");
    assert.deepEqual(JSON.parse(toolCalls[0]!.function.arguments), { city: "Lisbon" });
    assert.ok(chunks.some((c) => c.choices[0]?.finish_reason === "tool_calls"));
    const usageChunk = chunks.at(-1)!;
    assert.deepEqual(usageChunk.usage, {
      prompt_tokens: 50,
      completion_tokens: 17,
      total_tokens: 67,
      prompt_tokens_details: { cached_tokens: 8 },
    });
    // Check Anthropic upstream received adaptive thinking, max_tokens, stop_sequences, tool_choice
    const antReq = capturedBodies[0]!.body;
    assert.equal(antReq.max_tokens, 2048);
    assert.deepEqual(antReq.stop_sequences, ["END"]);
    assert.deepEqual(antReq.tool_choice, { type: "auto" });
    assert.deepEqual(antReq.output_config, { effort: "high" });

    // 2. OpenAI non-streaming via pinned /inference/providers/openai/v1/chat/completions (bare model id)
    const oaRes = await fetch(new URL("inference/providers/openai/v1/chat/completions", h.url), {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        model: "gpt-5.4",
        reasoning_effort: "medium",
        messages: [{ role: "user", content: "Check files" }],
      }),
    });
    assert.equal(oaRes.status, 200);
    const oaBody = await oaRes.json() as {
      object: string;
      model: string;
      choices: Array<{ message: { role: string; content: string; reasoning_content?: string }; finish_reason: string }>;
      usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number; prompt_tokens_details?: { cached_tokens: number } };
    };
    assert.equal(oaBody.object, "chat.completion");
    assert.equal(oaBody.model, "gpt-5.4", "pinned physical provider returns bare model id");
    assert.equal(oaBody.choices[0]!.message.content, "Done!");
    assert.equal(oaBody.choices[0]!.message.reasoning_content, "Checking files");
    assert.equal(oaBody.choices[0]!.finish_reason, "stop");
    assert.deepEqual(oaBody.usage, {
      prompt_tokens: 30,
      completion_tokens: 12,
      total_tokens: 42,
      prompt_tokens_details: { cached_tokens: 10 },
    });

    // Mismatched provider prefix on pinned endpoint -> 400 provider_mismatch
    const mismatch = await fetch(new URL("inference/providers/openai/v1/chat/completions", h.url), {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        model: "anthropic/claude-opus-4-6",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    assert.equal(mismatch.status, 400);
    assert.equal((await mismatch.json() as { error: { code: string } }).error.code, "provider_mismatch");

    // 3. Google Gemini multi-turn tool replay (resolves toolName from prior assistant tool_calls; no empty reasoning_content)
    const googleRes = await fetch(new URL("inference/v1/chat/completions", h.url), {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        model: "google/gemini-2.5-pro",
        temperature: 0.4,
        messages: [
          { role: "user", content: "Weather in Lisbon?" },
          {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Lisbon"}' } }],
          },
          { role: "tool", tool_call_id: "call_1", content: '{"tempC":24}' },
        ],
      }),
    });
    assert.equal(googleRes.status, 200);
    const googleBody = await googleRes.json() as { choices: Array<{ message: Record<string, unknown> }> };
    assert.equal(googleBody.choices[0]!.message.content, "Sunny 24C in Lisbon.");
    assert.equal("reasoning_content" in googleBody.choices[0]!.message, false, "empty Gemini signature carrier must not emit reasoning_content");
    const googleReq = capturedBodies.find((c) => c.url.includes("generativelanguage.googleapis.com"))!.body;
    const contents = googleReq.contents as Array<{ parts: Array<{ functionResponse?: { name: string } }> }>;
    assert.equal(contents.at(-1)!.parts[0]!.functionResponse?.name, "get_weather");

    // 4. Cloudflare AI Gateway pinned alias accepts bare nested model id AND prefixed cloudflare/ id
    for (const model of [
      "workers-ai/@cf/openai/gpt-oss-120b",
      "cloudflare/workers-ai/@cf/openai/gpt-oss-120b",
      `cloudflare-ai-gateway:${cfProviderAccountId}/workers-ai/@cf/openai/gpt-oss-120b`,
      `cloudflare:${cfProviderAccountId}/workers-ai/@cf/openai/gpt-oss-120b`,
    ]) {
      const cfRes = await fetch(new URL("inference/providers/cloudflare-ai-gateway/v1/chat/completions", h.url), {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(cfRes.status, 200, model);
      const cfBody = await cfRes.json() as { model: string; choices: Array<{ message: { content: string } }> };
      assert.equal(cfBody.model, "workers-ai/@cf/openai/gpt-oss-120b");
      assert.equal(cfBody.choices[0]!.message.content, "CF reply");
    }
    const cfMismatch = await fetch(new URL("inference/providers/cloudflare-ai-gateway/v1/chat/completions", h.url), {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ model: "axo-auto/automodel", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(cfMismatch.status, 400);
    assert.equal((await cfMismatch.json() as { error: { code: string } }).error.code, "provider_mismatch");
  } finally {
    await h.close();
  }
});

test("axo-auto/automodel routes through fallback policy on primary failure in streaming and non-streaming modes, while pinned provider never fails over cross-provider", async () => {
  let primaryCalls = 0;
  let fallbackCalls = 0;

  const h = await harness({
    outbound: async (request) => {
      if (request.url === "https://api.anthropic.com/v1/models") {
        return Response.json({ data: [{ id: "claude-opus-4-6" }] });
      }
      if (request.url === "https://api.openai.com/v1/models") {
        return Response.json({ data: [{ id: "gpt-5.4" }] });
      }
      if (request.url === "https://api.anthropic.com/v1/messages") {
        primaryCalls++;
        // Raw upstream body deliberately echoes the secret key to verify redaction!
        return new Response(JSON.stringify({ error: { message: "rate limited for key sk-ant-TOP-SECRET-KEY-999" } }), { status: 429 });
      }
      if (request.url === "https://api.openai.com/v1/responses") {
        fallbackCalls++;
        return sseResponse([
          { event: "response.output_item.added", data: { type: "response.output_item.added", output_index: 0, item: { type: "message", content: [] } } },
          { event: "response.output_text.delta", data: { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "Served by fallback OpenAI" } },
          {
            event: "response.completed",
            data: {
              type: "response.completed",
              response: { status: "completed", usage: { input_tokens: 10, output_tokens: 6 } },
            },
          },
        ]);
      }
      return undefined;
    },
  });

  try {
    const account = await signIn(h, "auto-routing-user");
    const snap1 = await connectProvider(h, account.headers, { op: "connectApiKey", provider: "anthropic", apiKey: "sk-ant-TOP-SECRET-KEY-999" });
    const snap2 = await connectProvider(h, account.headers, { op: "connectApiKey", provider: "openai", apiKey: "sk-openai-TOP-SECRET-KEY-888" });
    const antAccountId = ((snap1.providers as Array<{ id: string; accounts: Array<{ accountId: string }> }>).find((p) => p.id === "anthropic")!.accounts[0]!.accountId);
    const oaAccountId = ((snap2.providers as Array<{ id: string; accounts: Array<{ accountId: string }> }>).find((p) => p.id === "openai")!.accounts[0]!.accountId);

    await connectProvider(h, account.headers, {
      op: "setFallbackPolicy",
      fallbackPolicy: {
        enabled: true,
        primary: { provider: "anthropic", accountId: antAccountId, model: "claude-opus-4-6" },
        fallbacks: [{ provider: "openai", accountId: oaAccountId, model: "gpt-5.4" }],
        cooldownMs: 60_000,
      },
    });

    const token = await createToken(h, account.headers, "Auto Router");
    const auth = { Authorization: `Bearer ${token.token}`, "Content-Type": "application/json" };

    // Streaming axo-auto/automodel fails over transparently from 429 Anthropic -> OpenAI!
    const streamRes = await fetch(new URL("inference/v1/chat/completions", h.url), {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        model: "axo-auto/automodel",
        stream: true,
        messages: [{ role: "user", content: "Hello auto" }],
      }),
    });
    assert.equal(streamRes.status, 200);
    assert.equal(streamRes.headers.get("X-Axo-Resolved-Model"), "openai/gpt-5.4");
    const sseText = await streamRes.text();
    assert.equal(sseText.includes("sk-ant-TOP-SECRET-KEY-999"), false);
    const frames = parseSseData(sseText);
    assert.equal(frames.at(-1), "[DONE]");
    const text = (frames.slice(0, -1) as Array<{ choices: Array<{ delta?: { content?: string } }> }>)
      .map((f) => f.choices[0]?.delta?.content ?? "")
      .join("");
    assert.equal(text, "Served by fallback OpenAI");
    assert.equal(primaryCalls, 3, "transient 429 retries the same route before falling back");
    assert.equal(fallbackCalls, 1);

    // Pinned /inference/providers/axo-auto/v1/chat/completions accepts bare "automodel" and respects persisted cooldown!
    const pinnedAuto = await fetch(new URL("inference/providers/axo-auto/v1/chat/completions", h.url), {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ model: "automodel", messages: [{ role: "user", content: "Again" }] }),
    });
    assert.equal(pinnedAuto.status, 200);
    const pinnedAutoBody = await pinnedAuto.json() as { model: string; choices: Array<{ message: { content: string } }> };
    assert.equal(pinnedAutoBody.model, "openai/gpt-5.4");
    assert.equal(pinnedAutoBody.choices[0]!.message.content, "Served by fallback OpenAI");
    assert.equal(primaryCalls, 3, "primary was skipped due to persisted cooldown");
    assert.equal(fallbackCalls, 2);

    // Pinned /inference/providers/anthropic/v1/chat/completions MUST NOT fail over to OpenAI!
    const pinnedAnt = await fetch(new URL("inference/providers/anthropic/v1/chat/completions", h.url), {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ model: "claude-opus-4-6", stream: true, messages: [{ role: "user", content: "Direct only" }] }),
    });
    assert.equal(pinnedAnt.status, 429);
    const errText = await pinnedAnt.text();
    assert.equal(errText.includes("sk-ant-TOP-SECRET-KEY-999"), false, "provider key never leaks in error body");
    assert.equal((JSON.parse(errText) as { error: { code: string } }).error.code, "upstream_rate_limited");
    assert.equal(fallbackCalls, 2, "pinned physical provider never falls back to another provider");
  } finally {
    await h.close();
  }
});

test("security: body limits, SSRF rejection, upstream secret redaction, upstream 429 passthrough, no gateway rate/concurrency cap, and tamper-evident audit log", async () => {
  const secretKey = "sk-ant-ULTRA-PRIVATE-KEY-123456";
  const holdResolvers: Array<() => void> = [];
  let holdRequests = false;
  let inFlightCount = 0;
  let sixteenInFlight!: () => void;
  const allSixteenStarted = new Promise<void>((resolve) => { sixteenInFlight = resolve; });

  const h = await harness({
    outbound: async (request) => {
      if (request.url === "https://api.anthropic.com/v1/models") {
        return Response.json({ data: [{ id: "claude-opus-4-6" }, { id: "claude-fail-401" }, { id: "claude-fail-429" }] });
      }
      if (request.url === "https://api.anthropic.com/v1/messages") {
        const body = await request.json() as { model: string };
        if (body.model === "claude-fail-401") {
          return new Response(
            JSON.stringify({ error: { message: `Invalid api key ${secretKey} rejected by upstream` } }),
            { status: 401 },
          );
        }
        if (body.model === "claude-fail-429") {
          return new Response(
            JSON.stringify({ error: { message: `Upstream provider throttled key ${secretKey}` } }),
            { status: 429 },
          );
        }
        if (holdRequests) {
          inFlightCount++;
          if (inFlightCount === 16) sixteenInFlight();
          const stream = new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(encoder.encode(`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 5 } } })}\n\n`));
              controller.enqueue(encoder.encode(`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`));
              controller.enqueue(encoder.encode(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } })}\n\n`));
              await new Promise<void>((resolve) => {
                holdResolvers.push(resolve);
              });
              controller.enqueue(encoder.encode(`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`));
              controller.enqueue(encoder.encode(`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } })}\n\n`));
              controller.enqueue(encoder.encode(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`));
              controller.close();
            },
          });
          return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
        }
        return sseResponse([
          { event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: 15 } } } },
          { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
          { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Safe answer" } } },
          { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
          { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } } },
          { event: "message_stop", data: { type: "message_stop" } },
        ]);
      }
      return undefined;
    },
  });

  try {
    const account = await signIn(h, "security-audit-user");
    await connectProvider(h, account.headers, { op: "connectApiKey", provider: "anthropic", apiKey: secretKey });
    const token = await createToken(h, account.headers, "Security Token");
    const auth = { Authorization: `Bearer ${token.token}`, "Content-Type": "application/json" };

    // 1. Oversized request body -> 413
    const huge = await fetch(new URL("inference/v1/chat/completions", h.url), {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        model: "anthropic/claude-opus-4-6",
        messages: [{ role: "user", content: "x".repeat(8 * 1024 * 1024 + 1024) }],
      }),
    });
    assert.equal(huge.status, 413);
    assert.equal((await huge.json() as { error: { code: string } }).error.code, "request_too_large");

    // 2. Remote http image_url rejected (SSRF protection)
    const ssrf = await fetch(new URL("inference/v1/chat/completions", h.url), {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        model: "anthropic/claude-opus-4-6",
        messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "http://169.254.169.254/latest/meta-data/" } }] }],
      }),
    });
    assert.equal(ssrf.status, 400);

    // 3. Upstream 401 maps to 502 upstream_auth_error and NEVER leaks secret key
    const upstream401 = await fetch(new URL("inference/v1/chat/completions", h.url), {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        model: "anthropic/claude-fail-401",
        messages: [{ role: "user", content: "SECRET_PROMPT_TEXT_DO_NOT_LOG" }],
      }),
    });
    assert.equal(upstream401.status, 502);
    const upstream401Text = await upstream401.text();
    assert.equal(upstream401Text.includes(secretKey), false);
    assert.equal((JSON.parse(upstream401Text) as { error: { code: string } }).error.code, "upstream_auth_error");

    // 4. Successful completion is audit-logged with usage and zero prompt/secret leakage
    const good = await fetch(new URL("inference/v1/chat/completions", h.url), {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        model: "anthropic/claude-opus-4-6",
        messages: [{ role: "user", content: "PRIVATE_USER_PROMPT_123" }],
      }),
    });
    assert.equal(good.status, 200);
    await good.json();

    const activityRes = await fetch(new URL("api/v1/account/activity?service=model_gateway", h.url), { headers: account.headers });
    assert.equal(activityRes.status, 200);
    const activityText = await activityRes.text();
    assert.equal(activityText.includes(secretKey), false, "provider key never enters audit log");
    assert.equal(activityText.includes("PRIVATE_USER_PROMPT_123"), false, "prompt text never enters audit log");
    assert.equal(activityText.includes(token.token), false, "raw model token never enters audit log");
    const activity = JSON.parse(activityText) as {
      records: Array<{ service: string; tool: string; outcome: string; input: Record<string, unknown> }>;
    };
    const okRecord = activity.records.find((r) => r.tool === "chat_completions" && r.outcome === "ok");
    assert.ok(okRecord, "successful completion recorded in activity audit log");
    assert.equal(okRecord.input.accountId, account.accountId);
    assert.equal(okRecord.input.tokenId, token.id);
    assert.equal(okRecord.input.model, "anthropic/claude-opus-4-6");
    assert.deepEqual(okRecord.input.usage, { promptTokens: 15, completionTokens: 5, totalTokens: 20 });

    const integrity = await (await fetch(new URL("api/v1/account/activity/integrity", h.url), { headers: account.headers })).json() as { verified: boolean };
    assert.equal(integrity.verified, true);

    // 5. Gateway imposes no rate or concurrency limit: 70 sequential model-list requests and
    //    16+ concurrent held streaming completions all succeed with no gateway 429.
    for (let i = 0; i < 70; i++) {
      const res = await fetch(new URL("inference/v1/models", h.url), { headers: { Authorization: `Bearer ${token.token}` } });
      assert.equal(res.status, 200, `model list request ${i + 1} should succeed`);
      await res.body?.cancel();
    }

    holdRequests = true;
    const inFlight = Array.from({ length: 16 }, () =>
      fetch(new URL("inference/v1/chat/completions", h.url), {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ model: "anthropic/claude-opus-4-6", stream: true, messages: [{ role: "user", content: "hold" }] }),
      }),
    );
    await allSixteenStarted;
    holdRequests = false;
    // A 17th concurrent request while 16 streams are held must also be accepted (no gateway cap).
    const extra = await fetch(new URL("inference/v1/chat/completions", h.url), {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ model: "anthropic/claude-opus-4-6", stream: true, messages: [{ role: "user", content: "extra" }] }),
    });
    assert.equal(extra.status, 200);
    await extra.text();

    for (const resolve of holdResolvers) resolve();
    const responses = await Promise.all(inFlight);
    for (const res of responses) {
      assert.equal(res.status, 200);
      const text = await res.text();
      assert.equal(text.includes("concurrency_limit_exceeded"), false);
      assert.equal(text.includes("rate_limit_exceeded"), false);
    }

    // 6. Upstream provider 429s are surfaced distinctly (code upstream_rate_limited) and audited
    //    without leaking the provider key; no gateway rate_limit_exceeded code is emitted.
    for (const stream of [false, true]) {
      const upstream429 = await fetch(new URL("inference/v1/chat/completions", h.url), {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          model: "anthropic/claude-fail-429",
          stream,
          messages: [{ role: "user", content: "throttled" }],
        }),
      });
      assert.equal(upstream429.status, 429);
      assert.equal(upstream429.headers.get("Retry-After"), "5", "final 429 carries a bounded retry hint");
      const upstream429Text = await upstream429.text();
      assert.equal(upstream429Text.includes(secretKey), false, "provider key never leaks on upstream 429");
      const error = (JSON.parse(upstream429Text) as { error: { type: string; code: string } }).error;
      assert.equal(error.type, "rate_limit_error");
      assert.equal(error.code, "upstream_rate_limited");
      assert.notEqual(error.code, "rate_limit_exceeded");
    }

    const auditAfter429 = await fetch(new URL("api/v1/account/activity?service=model_gateway", h.url), { headers: account.headers });
    assert.equal(auditAfter429.status, 200);
    const auditRecords = (await auditAfter429.json() as {
      records: Array<{ tool: string; outcome: string; error: string | null }>;
    }).records;
    assert.ok(auditRecords.some((r) => r.tool === "chat_completions" && r.outcome === "error" && r.error === "upstream_rate_limited"));
    assert.equal(auditRecords.some((r) => r.error === "rate_limit_exceeded" || r.error === "concurrency_limit_exceeded"), false);
  } finally {
    await h.close();
  }
});

test("model tokens survive SECRET_KEYS rotation (key 0 -> key 1)", async () => {
  const newSecret = "rotated-second-key-at-least-32-bytes-long-for-test";
  const h = await harness({
    bindings: {
      SECRET_KEYS: JSON.stringify({ current: { id: 1, secret: newSecret }, previous: { id: 0 } }),
    },
  });
  try {
    const account = await signIn(h, "rotation-user");
    const token = await createToken(h, account.headers, "Rotated Key");
    const res = await fetch(new URL("inference/v1/models", h.url), {
      headers: { Authorization: `Bearer ${token.token}` },
    });
    assert.equal(res.status, 200);
  } finally {
    await h.close();
  }
});

test("provider model policies filter catalogs, reject direct requests, constrain axo-auto fallbacks, and audit rejections", async () => {
  const anthropicModels = ["claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-4-5"];
  const openaiModels = ["gpt-5.4", "gpt-4o"];
  const upstreamCalls: Array<{ provider: string; model: string; status: number }> = [];
  let anthropicPrimary429 = false;

  const anthropicSse = () => sseResponse([
    { event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: 10 } } } },
    { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
    { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } } },
    { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
    { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } } },
    { event: "message_stop", data: { type: "message_stop" } },
  ]);
  const openaiSse = () => sseResponse([
    { event: "response.output_item.added", data: { type: "response.output_item.added", output_index: 0, item: { type: "message", content: [] } } },
    { event: "response.output_text.delta", data: { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "ok" } },
    { event: "response.completed", data: { type: "response.completed", response: { status: "completed", usage: { input_tokens: 8, output_tokens: 2 } } } },
  ]);

  const h = await harness({
    outbound: async (request) => {
      const url = new URL(request.url);
      if (url.hostname === "api.anthropic.com" && url.pathname === "/v1/models") {
        return Response.json({ data: anthropicModels.map((id) => ({ id })) });
      }
      if (url.hostname === "api.openai.com" && url.pathname === "/v1/models") {
        return Response.json({ data: openaiModels.map((id) => ({ id })) });
      }
      if (url.hostname === "api.anthropic.com" && url.pathname === "/v1/messages") {
        const body = await request.json() as { model: string };
        if (anthropicPrimary429 && body.model === "claude-opus-4-6") {
          upstreamCalls.push({ provider: "anthropic", model: body.model, status: 429 });
          return new Response(JSON.stringify({ error: { message: "rate limited" } }), { status: 429 });
        }
        upstreamCalls.push({ provider: "anthropic", model: body.model, status: 200 });
        return anthropicSse();
      }
      if (url.hostname === "api.openai.com" && url.pathname === "/v1/responses") {
        const body = await request.json() as { model: string };
        upstreamCalls.push({ provider: "openai", model: body.model, status: 200 });
        return openaiSse();
      }
      return undefined;
    },
  });

  try {
    const account = await signIn(h, "model-policy-user");
    const snap1 = await connectProvider(h, account.headers, { op: "connectApiKey", provider: "anthropic", apiKey: "sk-ant-policy" });
    const snap2 = await connectProvider(h, account.headers, { op: "connectApiKey", provider: "openai", apiKey: "sk-openai-policy" });
    const providerAccounts = (snap: Record<string, unknown>, id: string) =>
      (snap.providers as Array<{ id: string; accounts: Array<{ accountId: string }> }>).find((p) => p.id === id)!.accounts;
    const anthropicAccountId = providerAccounts(snap1, "anthropic")[0]!.accountId;
    const openaiAccountId = providerAccounts(snap2, "openai")[0]!.accountId;
    const token = await createToken(h, account.headers, "Policy Token");
    const auth = { Authorization: `Bearer ${token.token}`, "Content-Type": "application/json" };

    const modelIds = async (path: string) => {
      const res = await fetch(new URL(path, h.url), { headers: { Authorization: `Bearer ${token.token}` } });
      assert.equal(res.status, 200);
      return ((await res.json()) as { data: Array<{ id: string }> }).data.map((m) => m.id);
    };

    // Baseline unrestricted: all connected provider models plus virtual auto.
    assert.deepEqual((await modelIds("inference/v1/models")).filter((id) => id !== "axo-auto/automodel"), [
      ...anthropicModels.map((id) => `anthropic/${id}`),
      ...openaiModels.map((id) => `openai/${id}`),
    ]);
    assert.deepEqual(await modelIds("inference/providers/anthropic/v1/models"), anthropicModels);

    // No auto route configured yet: 503 no_routes_configured, distinct from policy blocking.
    const unconfiguredAuto = await fetch(new URL("inference/v1/chat/completions", h.url), {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ model: "axo-auto/automodel", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(unconfiguredAuto.status, 503);
    assert.equal((await unconfiguredAuto.json() as { error: { code: string } }).error.code, "no_routes_configured");

    // Allowlist + denylist on anthropic: deny wins on claude-opus-4-6, allowlist keeps only claude-sonnet-4-6.
    await connectProvider(h, account.headers, {
      op: "setModelPolicy",
      provider: "anthropic",
      accountId: anthropicAccountId,
      allowed: ["claude-opus-*", "claude-sonnet-*"],
      forbidden: ["claude-opus-4-6"],
    });

    const filteredAggregate = await modelIds("inference/v1/models");
    assert.equal(filteredAggregate[0], "axo-auto/automodel");
    assert.ok(filteredAggregate.includes("anthropic/claude-sonnet-4-6"));
    assert.equal(filteredAggregate.includes("anthropic/claude-opus-4-6"), false, "deny wins over allow");
    assert.equal(filteredAggregate.includes("anthropic/claude-haiku-4-5"), false, "non-allowed model omitted");
    assert.ok(filteredAggregate.includes("openai/gpt-5.4"), "other providers unaffected");
    assert.deepEqual(await modelIds("inference/providers/anthropic/v1/models"), ["claude-sonnet-4-6"]);
    assert.deepEqual(await modelIds("inference/providers/openai/v1/models"), openaiModels);

    // Direct aggregate requests to forbidden / non-allowed models are rejected before upstream.
    const callsBefore = upstreamCalls.length;
    const forbiddenAgg = await fetch(new URL("inference/v1/chat/completions", h.url), {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ model: "anthropic/claude-opus-4-6", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(forbiddenAgg.status, 403);
    const forbiddenAggError = (await forbiddenAgg.json() as { error: { type: string; code: string; message: string } }).error;
    assert.equal(forbiddenAggError.type, "permission_error");
    assert.equal(forbiddenAggError.code, "model_not_allowed");
    assert.match(forbiddenAggError.message, /claude-opus-4-6/);
    assert.match(forbiddenAggError.message, /anthropic/);
    assert.match(forbiddenAggError.message, /policy/i);

    const notAllowedAgg = await fetch(new URL("inference/v1/chat/completions", h.url), {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ model: "anthropic/claude-haiku-4-5", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(notAllowedAgg.status, 403);
    const notAllowedError = (await notAllowedAgg.json() as { error: { code: string; message: string } }).error;
    assert.equal(notAllowedError.code, "model_not_allowed");
    assert.match(notAllowedError.message, /not in the allowed models/);

    const forbiddenPinned = await fetch(new URL("inference/providers/anthropic/v1/chat/completions", h.url), {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ model: "claude-opus-4-6", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(forbiddenPinned.status, 403);
    assert.equal((await forbiddenPinned.json() as { error: { code: string } }).error.code, "model_not_allowed");
    assert.equal(upstreamCalls.length, callsBefore, "policy rejection must never forward to upstream");

    // Audit log records the policy rejection.
    const auditRes = await fetch(new URL("api/v1/account/activity?service=model_gateway", h.url), { headers: account.headers });
    const auditRecords = (await auditRes.json() as { records: Array<{ tool: string; outcome: string; error: string | null; input: Record<string, unknown> }> }).records;
    const rejection = auditRecords.find((r) => r.error === "model_not_allowed" && r.input.model === "anthropic/claude-opus-4-6");
    assert.ok(rejection, "policy rejection recorded in audit log");
    assert.equal(rejection.outcome, "error");
    assert.equal(rejection.input.httpStatus, 403);

    // axo-auto skips a forbidden primary and picks an allowed fallback.
    await connectProvider(h, account.headers, {
      op: "setFallbackPolicy",
      fallbackPolicy: {
        enabled: true,
        primary: { provider: "anthropic", accountId: anthropicAccountId, model: "claude-opus-4-6" },
        fallbacks: [
          { provider: "anthropic", accountId: anthropicAccountId, model: "claude-sonnet-4-6" },
          { provider: "openai", accountId: openaiAccountId, model: "gpt-5.4" },
        ],
      },
    });
    upstreamCalls.length = 0;
    const autoRes = await fetch(new URL("inference/v1/chat/completions", h.url), {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ model: "axo-auto/automodel", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(autoRes.status, 200);
    assert.equal(autoRes.headers.get("X-Axo-Resolved-Model"), "anthropic/claude-sonnet-4-6");
    assert.deepEqual(upstreamCalls, [{ provider: "anthropic", model: "claude-sonnet-4-6", status: 200 }]);

    // Upstream 429 fallback respects policy: primary allowed, first fallback disallowed, next fallback allowed.
    await connectProvider(h, account.headers, {
      op: "setModelPolicy",
      provider: "anthropic",
      accountId: anthropicAccountId,
      allowed: ["claude-opus-4-6"],
      forbidden: [],
    });
    await connectProvider(h, account.headers, {
      op: "setFallbackPolicy",
      fallbackPolicy: {
        enabled: true,
        primary: { provider: "anthropic", accountId: anthropicAccountId, model: "claude-opus-4-6" },
        fallbacks: [
          { provider: "anthropic", accountId: anthropicAccountId, model: "claude-sonnet-4-6" },
          { provider: "openai", accountId: openaiAccountId, model: "gpt-5.4" },
        ],
      },
    });
    anthropicPrimary429 = true;
    upstreamCalls.length = 0;
    const fallbackRes = await fetch(new URL("inference/v1/chat/completions", h.url), {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ model: "axo-auto/automodel", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(fallbackRes.status, 200);
    assert.equal(fallbackRes.headers.get("X-Axo-Resolved-Model"), "openai/gpt-5.4");
    assert.deepEqual(upstreamCalls, [
      { provider: "anthropic", model: "claude-opus-4-6", status: 429 },
      { provider: "anthropic", model: "claude-opus-4-6", status: 429 },
      { provider: "anthropic", model: "claude-opus-4-6", status: 429 },
      { provider: "openai", model: "gpt-5.4", status: 200 },
    ], "transient 429 retries the same allowed route, then falls back; disallowed sonnet fallback is never tried");
    anthropicPrimary429 = false;

    // All axo-auto targets blocked by policy -> clear 403, no upstream call.
    await connectProvider(h, account.headers, {
      op: "setModelPolicy",
      provider: "anthropic",
      accountId: anthropicAccountId,
      allowed: [],
      forbidden: ["claude-*"],
    });
    await connectProvider(h, account.headers, {
      op: "setModelPolicy",
      provider: "openai",
      accountId: openaiAccountId,
      allowed: [],
      forbidden: ["gpt-5.4"],
    });
    upstreamCalls.length = 0;
    const blockedAuto = await fetch(new URL("inference/v1/chat/completions", h.url), {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ model: "axo-auto/automodel", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(blockedAuto.status, 403);
    const blockedAutoError = (await blockedAuto.json() as { error: { type: string; code: string; message: string } }).error;
    assert.equal(blockedAutoError.type, "permission_error");
    assert.equal(blockedAutoError.code, "model_not_allowed");
    assert.match(blockedAutoError.message, /blocked by provider model policy/i);
    assert.equal(upstreamCalls.length, 0);

    // Clearing policies restores full catalogs and direct access.
    await connectProvider(h, account.headers, { op: "setModelPolicy", provider: "anthropic", accountId: anthropicAccountId, allowed: [], forbidden: [] });
    await connectProvider(h, account.headers, { op: "setModelPolicy", provider: "openai", accountId: openaiAccountId, allowed: [], forbidden: [] });
    assert.deepEqual((await modelIds("inference/v1/models")).filter((id) => id !== "axo-auto/automodel"), [
      ...anthropicModels.map((id) => `anthropic/${id}`),
      ...openaiModels.map((id) => `openai/${id}`),
    ]);
    assert.deepEqual(await modelIds("inference/providers/anthropic/v1/models"), anthropicModels);
  } finally {
    await h.close();
  }
});

test("multi-account pinned provider policy disambiguates allowed account and rejects when all accounts forbid the model", async () => {
  const authSeen: Array<string | null> = [];
  const h = await harness({
    outbound: async (request) => {
      const url = new URL(request.url);
      if (url.hostname === "api.openai.com" && url.pathname === "/v1/models") {
        return Response.json({ data: [{ id: "gpt-5.4" }, { id: "gpt-4o" }] });
      }
      if (url.hostname === "api.openai.com" && url.pathname === "/v1/responses") {
        authSeen.push(request.headers.get("Authorization"));
        return sseResponse([
          { event: "response.output_item.added", data: { type: "response.output_item.added", output_index: 0, item: { type: "message", content: [] } } },
          { event: "response.output_text.delta", data: { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "ok" } },
          { event: "response.completed", data: { type: "response.completed", response: { status: "completed", usage: { input_tokens: 5, output_tokens: 1 } } } },
        ]);
      }
      return undefined;
    },
  });
  try {
    const account = await signIn(h, "multi-account-policy");
    await connectProvider(h, account.headers, { op: "connectApiKey", provider: "openai", apiKey: "sk-openai-1" });
    const snap = await connectProvider(h, account.headers, { op: "connectApiKey", provider: "openai", apiKey: "sk-openai-2" });
    const accounts = (snap.providers as Array<{ id: string; accounts: Array<{ accountId: string }> }>).find((p) => p.id === "openai")!.accounts;
    assert.equal(accounts.length, 2);
    const [firstAccountId, secondAccountId] = [accounts[0]!.accountId, accounts[1]!.accountId];
    const token = await createToken(h, account.headers, "Multi Account Policy");
    const auth = { Authorization: `Bearer ${token.token}`, "Content-Type": "application/json" };

    await connectProvider(h, account.headers, { op: "setModelPolicy", provider: "openai", accountId: firstAccountId, allowed: [], forbidden: ["gpt-5.4"] });

    // Pinned provider without accountId selects the single account whose policy allows gpt-5.4.
    const allowedRes = await fetch(new URL("inference/providers/openai/v1/chat/completions", h.url), {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ model: "gpt-5.4", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(allowedRes.status, 200);
    assert.deepEqual(authSeen, ["Bearer sk-openai-2"]);

    // Once both accounts forbid gpt-5.4, pinned direct request is rejected before upstream.
    await connectProvider(h, account.headers, { op: "setModelPolicy", provider: "openai", accountId: secondAccountId, allowed: [], forbidden: ["gpt-5.4"] });
    const rejected = await fetch(new URL("inference/providers/openai/v1/chat/completions", h.url), {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ model: "gpt-5.4", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(rejected.status, 403);
    assert.equal((await rejected.json() as { error: { code: string } }).error.code, "model_not_allowed");
    assert.deepEqual(authSeen, ["Bearer sk-openai-2"]);

    const modelsRes = await fetch(new URL("inference/providers/openai/v1/models", h.url), { headers: { Authorization: `Bearer ${token.token}` } });
    assert.equal(modelsRes.status, 200);
    const ids = ((await modelsRes.json()) as { data: Array<{ id: string }> }).data.map((m) => m.id);
    assert.deepEqual(ids, ["gpt-4o"]);
  } finally {
    await h.close();
  }
});


test("upstream 429 bursts retry transparently without client-visible 429/503 or route cooldowns", async () => {
  let messagesCalls = 0;
  const anthropicSse = () => sseResponse([
    { event: "message_start", data: { type: "message_start", message: { usage: { input_tokens: 10 } } } },
    { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
    { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Recovered" } } },
    { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
    { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } } },
    { event: "message_stop", data: { type: "message_stop" } },
  ]);
  const h = await harness({
    outbound: async (request) => {
      if (request.url === "https://api.anthropic.com/v1/models") {
        return Response.json({ data: [{ id: "claude-opus-4-6" }] });
      }
      if (request.url === "https://api.anthropic.com/v1/messages") {
        messagesCalls++;
        if (messagesCalls <= 8) {
          return new Response(JSON.stringify({ error: { message: "busy" } }), {
            status: 429,
            headers: { "Retry-After": "0" },
          });
        }
        return anthropicSse();
      }
      return undefined;
    },
  });
  try {
    const account = await signIn(h, "gateway-burst-user");
    const snap = await connectProvider(h, account.headers, { op: "connectApiKey", provider: "anthropic", apiKey: "sk-ant-burst" });
    const anthropicAccountId = (snap.providers as Array<{ id: string; accounts: Array<{ accountId: string }> }>)
      .find((p) => p.id === "anthropic")!.accounts[0]!.accountId;
    await connectProvider(h, account.headers, {
      op: "setFallbackPolicy",
      fallbackPolicy: {
        enabled: true,
        primary: { provider: "anthropic", accountId: anthropicAccountId, model: "claude-opus-4-6" },
        fallbacks: [],
      },
    });
    const token = await createToken(h, account.headers, "Burst Token");
    const auth = { Authorization: `Bearer ${token.token}`, "Content-Type": "application/json" };

    const burst = Array.from({ length: 12 }, (_, index) =>
      fetch(new URL("inference/v1/chat/completions", h.url), {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          model: "axo-auto/automodel",
          stream: index % 2 === 0,
          messages: [{ role: "user", content: `burst ${index}` }],
        }),
      }),
    );
    const responses = await Promise.all(burst);
    for (const response of responses) {
      assert.equal(response.status, 200);
      const text = await response.text();
      assert.equal(text.includes("rate_limit_error"), false);
      assert.equal(text.includes("routes_in_cooldown"), false);
      assert.match(text, /Recovered/);
    }
    assert.ok(messagesCalls > 12, "the burst hit upstream pressure and retried");
    const providers = await (await fetch(new URL("api/v1/account/providers", h.url), { headers: account.headers })).json() as {
      cooldowns: Array<{ statusCode?: number }>;
    };
    assert.deepEqual(providers.cooldowns, [], "transient pressure recovered without cooling the route");

    // A follow-up burst after recovery is served without any retries or cooldown 503s.
    const callsAfterRecovery = messagesCalls;
    const followUp = await Promise.all(Array.from({ length: 8 }, (_, index) =>
      fetch(new URL("inference/v1/chat/completions", h.url), {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ model: "axo-auto/automodel", messages: [{ role: "user", content: `after ${index}` }] }),
      }),
    ));
    for (const response of followUp) assert.equal(response.status, 200);
    assert.equal(messagesCalls - callsAfterRecovery, 8);
  } finally {
    await h.close();
  }
});

test("upstream 503 retries then falls back to a healthy route with a short cooldown", async () => {
  const anthropicModels = ["claude-opus-4-6"];
  let anthropicCalls = 0;
  let openaiCalls = 0;
  const h = await harness({
    outbound: async (request) => {
      if (request.url === "https://api.anthropic.com/v1/models") return Response.json({ data: anthropicModels.map((id) => ({ id })) });
      if (request.url === "https://api.openai.com/v1/models") return Response.json({ data: [{ id: "gpt-5.4" }] });
      if (request.url === "https://api.anthropic.com/v1/messages") {
        anthropicCalls++;
        return new Response(JSON.stringify({ error: { message: "overloaded" } }), { status: 503 });
      }
      if (request.url === "https://api.openai.com/v1/responses") {
        openaiCalls++;
        return sseResponse([
          { event: "response.output_item.added", data: { type: "response.output_item.added", output_index: 0, item: { type: "message", content: [] } } },
          { event: "response.output_text.delta", data: { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "Fallback answer" } },
          { event: "response.completed", data: { type: "response.completed", response: { status: "completed", usage: { input_tokens: 8, output_tokens: 2 } } } },
        ]);
      }
      return undefined;
    },
  });
  try {
    const account = await signIn(h, "gateway-503-fallback");
    const snap1 = await connectProvider(h, account.headers, { op: "connectApiKey", provider: "anthropic", apiKey: "sk-ant-503" });
    const snap2 = await connectProvider(h, account.headers, { op: "connectApiKey", provider: "openai", apiKey: "sk-openai-503" });
    const providerAccounts = (snap: Record<string, unknown>, id: string) =>
      (snap.providers as Array<{ id: string; accounts: Array<{ accountId: string }> }>).find((p) => p.id === id)!.accounts;
    const anthropicAccountId = providerAccounts(snap1, "anthropic")[0]!.accountId;
    const openaiAccountId = providerAccounts(snap2, "openai")[0]!.accountId;
    await connectProvider(h, account.headers, {
      op: "setFallbackPolicy",
      fallbackPolicy: {
        enabled: true,
        primary: { provider: "anthropic", accountId: anthropicAccountId, model: "claude-opus-4-6" },
        fallbacks: [{ provider: "openai", accountId: openaiAccountId, model: "gpt-5.4" }],
      },
    });
    const token = await createToken(h, account.headers, "Fallback Token");
    const response = await fetch(new URL("inference/v1/chat/completions", h.url), {
      method: "POST",
      headers: { Authorization: `Bearer ${token.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "axo-auto/automodel", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("X-Axo-Resolved-Model"), "openai/gpt-5.4");
    assert.equal(anthropicCalls, 3);
    assert.equal(openaiCalls, 1);
    const providers = await (await fetch(new URL("api/v1/account/providers", h.url), { headers: account.headers })).json() as {
      cooldowns: Array<{ statusCode?: number; failedAt: number; expiresAt: number }>;
    };
    assert.equal(providers.cooldowns.length, 1);
    assert.equal(providers.cooldowns[0]!.statusCode, 503);
    assert.equal(providers.cooldowns[0]!.expiresAt - providers.cooldowns[0]!.failedAt, 5_000);
  } finally {
    await h.close();
  }
});

test("upstream 402 is non-retryable, final 429 keeps Retry-After, and cooled routes return Retry-After 503", async () => {
  let quotaCalls = 0;
  let rateLimitCalls = 0;
  const h = await harness({
    outbound: async (request) => {
      if (request.url === "https://api.anthropic.com/v1/models") {
        return Response.json({ data: [{ id: "claude-opus-4-6" }, { id: "claude-quota-402" }] });
      }
      if (request.url === "https://api.anthropic.com/v1/messages") {
        const body = await request.json() as { model: string };
        if (body.model === "claude-quota-402") {
          quotaCalls++;
          return new Response(JSON.stringify({ error: { message: "credit balance is too low" } }), { status: 402 });
        }
        rateLimitCalls++;
        return new Response(JSON.stringify({ error: { message: "slow down" } }), {
          status: 429,
          headers: { "Retry-After": "2" },
        });
      }
      return undefined;
    },
  });
  try {
    const account = await signIn(h, "gateway-402-429");
    const snap = await connectProvider(h, account.headers, { op: "connectApiKey", provider: "anthropic", apiKey: "sk-ant-402" });
    const anthropicAccountId = (snap.providers as Array<{ id: string; accounts: Array<{ accountId: string }> }>)
      .find((p) => p.id === "anthropic")!.accounts[0]!.accountId;
    await connectProvider(h, account.headers, {
      op: "setFallbackPolicy",
      fallbackPolicy: {
        enabled: true,
        primary: { provider: "anthropic", accountId: anthropicAccountId, model: "claude-opus-4-6" },
        fallbacks: [],
      },
    });
    const token = await createToken(h, account.headers, "Quota Token");
    const auth = { Authorization: `Bearer ${token.token}`, "Content-Type": "application/json" };

    const quota = await fetch(new URL("inference/v1/chat/completions", h.url), {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ model: "anthropic/claude-quota-402", messages: [{ role: "user", content: "quota" }] }),
    });
    assert.equal(quota.status, 402);
    const quotaError = (await quota.json() as { error: { type: string; code: string; message: string } }).error;
    assert.equal(quotaError.type, "insufficient_quota");
    assert.equal(quotaError.code, "upstream_quota_exhausted");
    assert.match(quotaError.message, /quota|credits/i);
    assert.equal(quotaCalls, 1, "402 is never retried");

    const limited = await fetch(new URL("inference/v1/chat/completions", h.url), {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ model: "anthropic/claude-opus-4-6", messages: [{ role: "user", content: "rate" }] }),
    });
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get("Retry-After"), "2");
    const limitedError = (await limited.json() as { error: { code: string } }).error;
    assert.equal(limitedError.code, "upstream_rate_limited");
    assert.equal(rateLimitCalls, 3, "429 retries the same route before surfacing");

    const auto = await fetch(new URL("inference/v1/chat/completions", h.url), {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ model: "axo-auto/automodel", messages: [{ role: "user", content: "cooled" }] }),
    });
    assert.equal(auto.status, 503);
    assert.equal(auto.headers.get("Retry-After"), "2");
    const autoError = (await auto.json() as { error: { code: string } }).error;
    assert.equal(autoError.code, "routes_in_cooldown");
    assert.equal(rateLimitCalls, 3, "cooled route is skipped instead of hammering upstream");
  } finally {
    await h.close();
  }
});


test("402 on a primary route is reported clearly even when fallbacks fail, including cooled 402 routes", async () => {
  let calls = 0;
  const h = await harness({
    outbound: async (request) => {
      if (request.url === "https://api.anthropic.com/v1/models") {
        return Response.json({ data: [{ id: "claude-quota-402" }, { id: "claude-opus-4-6" }] });
      }
      if (request.url === "https://api.anthropic.com/v1/messages") {
        calls++;
        return new Response(JSON.stringify({ error: { message: "credit balance is too low" } }), { status: 402 });
      }
      return undefined;
    },
  });
  try {
    const account = await signIn(h, "gateway-402-mixed");
    const snap = await connectProvider(h, account.headers, { op: "connectApiKey", provider: "anthropic", apiKey: "sk-ant-402-mixed" });
    const anthropicAccountId = (snap.providers as Array<{ id: string; accounts: Array<{ accountId: string }> }>)
      .find((p) => p.id === "anthropic")!.accounts[0]!.accountId;
    await connectProvider(h, account.headers, {
      op: "setFallbackPolicy",
      fallbackPolicy: {
        enabled: true,
        primary: { provider: "anthropic", accountId: anthropicAccountId, model: "claude-quota-402" },
        fallbacks: [{ provider: "anthropic", accountId: anthropicAccountId, model: "claude-opus-4-6" }],
      },
    });
    const token = await createToken(h, account.headers, "Mixed 402 Token");
    const auth = { Authorization: `Bearer ${token.token}`, "Content-Type": "application/json" };
    const first = await fetch(new URL("inference/v1/chat/completions", h.url), {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ model: "axo-auto/automodel", messages: [{ role: "user", content: "first" }] }),
    });
    assert.equal(first.status, 402);
    assert.equal((await first.json() as { error: { code: string } }).error.code, "upstream_quota_exhausted");
    assert.equal(calls, 2, "both routes fail once without retrying 402");
    const second = await fetch(new URL("inference/v1/chat/completions", h.url), {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ model: "axo-auto/automodel", messages: [{ role: "user", content: "second" }] }),
    });
    assert.equal(second.status, 402);
    assert.equal((await second.json() as { error: { code: string } }).error.code, "upstream_quota_exhausted");
    assert.equal(calls, 2, "cooled 402 routes report quota without hammering upstream");
  } finally {
    await h.close();
  }
});
