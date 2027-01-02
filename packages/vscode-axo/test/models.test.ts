import assert from "node:assert/strict";
import test from "node:test";
import { AXO_CLOUD_AUTOMODEL_ID } from "../src/constants.ts";
import { AxoCloudHttpError } from "../src/errors.ts";
import {
  ModelCatalog,
  baselineModels,
  fetchAxoCloudModels,
  mapModelToChatInformation,
  orderModels,
  parseAxoCloudModelsResponse,
} from "../src/models.ts";

const TEST_TOKEN = "axo_mp_test_secret_token_1234567890";

test("parses /models payload, orders automodel first, deduplicates, and applies defaults", () => {
  const models = parseAxoCloudModelsResponse({
    object: "list",
    data: [
      { id: "anthropic/claude-sonnet", display_name: "Claude Sonnet", context_window: 200000, max_tokens: 8192 },
      { id: "axo-auto/automodel", name: "Axo Auto (automodel)" },
      { id: "anthropic/claude-sonnet" },
      {
        id: "cloudflare/workers-ai/@cf/deepseek-ai/deepseek-v4.1-flash-1214",
        input: ["text"],
        reasoning: false,
        maxTokens: 32000,
        contextWindow: 128000,
      },
      { id: "   " },
      { id: "bad\ncontrol" },
      { id: 42 },
      null,
      "nope",
      { id: "no-modalities", input: [] },
    ],
  });

  assert.deepEqual(models.map(model => model.id), [
    AXO_CLOUD_AUTOMODEL_ID,
    "anthropic/claude-sonnet",
    "cloudflare/workers-ai/@cf/deepseek-ai/deepseek-v4.1-flash-1214",
    "no-modalities",
  ]);
  assert.equal(models[0]?.name, "Axo Auto (automodel)");
  assert.equal(models[1]?.name, "Claude Sonnet");
  assert.equal(models[1]?.contextWindow, 200_000);
  assert.equal(models[1]?.maxTokens, 8192);
  assert.deepEqual(models[2]?.input, ["text"]);
  assert.equal(models[2]?.reasoning, false);
  assert.equal(models[2]?.contextWindow, 128_000);
  assert.equal(models[2]?.maxTokens, 32_000);
  assert.deepEqual(models[3]?.input, ["text", "image"]);
  assert.equal(models[3]?.reasoning, true);
  assert.equal(models[3]?.contextWindow, 200_000);
  assert.equal(models[3]?.maxTokens, 16_384);
});

test("rejects malformed /models payloads", () => {
  assert.throws(() => parseAxoCloudModelsResponse(null));
  assert.throws(() => parseAxoCloudModelsResponse({ data: "nope" }));
  assert.deepEqual(parseAxoCloudModelsResponse({ data: [] }), []);
});

test("maps models to VS Code chat information capabilities", () => {
  const info = mapModelToChatInformation(
    {
      id: "provider/vision",
      name: "Vision",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 200_000,
      maxTokens: 16_384,
    },
    { detail: "Axo Cloud", tooltipSuffix: "ready" },
  );
  assert.equal(info.id, "provider/vision");
  assert.equal(info.name, "Vision");
  assert.equal(info.family, "provider/vision");
  assert.equal(info.version, "1");
  assert.equal(info.maxInputTokens, 183_616);
  assert.equal(info.maxOutputTokens, 16_384);
  assert.equal(info.capabilities.imageInput, true);
  assert.equal(info.capabilities.toolCalling, true);
  assert.equal(info.detail, "Axo Cloud");
  assert.match(info.tooltip ?? "", /reasoning/);
  assert.match(info.tooltip ?? "", /ready/);

  const textOnly = mapModelToChatInformation({
    id: "provider/text",
    name: "Text",
    reasoning: false,
    input: ["text"],
    contextWindow: 32_000,
    maxTokens: 32_000,
  });
  assert.equal(textOnly.capabilities.imageInput, false);
  assert.equal(textOnly.maxInputTokens, 1);
  assert.equal(textOnly.maxOutputTokens, 32_000);
});

test("orders the configured default model first and builds baseline models", () => {
  const models = parseAxoCloudModelsResponse({
    data: [{ id: "a" }, { id: "b" }, { id: "c" }],
  });
  assert.deepEqual(orderModels(models, "b").map(model => model.id), ["b", "a", "c"]);
  assert.deepEqual(orderModels(models, "missing").map(model => model.id), ["a", "b", "c"]);
  assert.deepEqual(baselineModels().map(model => model.id), [AXO_CLOUD_AUTOMODEL_ID]);
  assert.deepEqual(
    baselineModels("custom/model").map(model => model.id),
    ["custom/model", AXO_CLOUD_AUTOMODEL_ID],
  );
});

test("fetches models with bearer auth and surfaces structured HTTP errors", async () => {
  let seenUrl = "";
  let seenAuth = "";
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    seenUrl = String(input);
    seenAuth = new Headers(init?.headers).get("authorization") ?? "";
    return new Response(
      JSON.stringify({ object: "list", data: [{ id: "axo-auto/automodel" }, { id: "p/m" }] }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  const models = await fetchAxoCloudModels({
    baseUrl: "https://axo.leostera.dev/inference/v1/",
    token: TEST_TOKEN,
    fetchImpl,
  });
  assert.equal(seenUrl, "https://axo.leostera.dev/inference/v1/models");
  assert.equal(seenAuth, `Bearer ${TEST_TOKEN}`);
  assert.deepEqual(models.map(model => model.id), ["axo-auto/automodel", "p/m"]);

  const unauthorizedFetch = (async () =>
    new Response(JSON.stringify({ error: { message: "invalid token", type: "auth_error", code: "invalid_api_key" } }), {
      status: 401,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;
  await assert.rejects(
    fetchAxoCloudModels({ baseUrl: "https://axo.leostera.dev/inference/v1", token: TEST_TOKEN, fetchImpl: unauthorizedFetch }),
    (error: unknown) => {
      assert.ok(error instanceof AxoCloudHttpError);
      assert.equal(error.status, 401);
      assert.equal(error.code, "invalid_api_key");
      assert.equal(error.isAuthError, true);
      assert.match(error.message, /invalid token/);
      return true;
    },
  );
});

test("ModelCatalog caches, force refreshes, falls back offline, and redacts tokens", async t => {
  let calls = 0;
  let now = 1_000;
  let fail = false;
  const fetchImpl = (async () => {
    calls += 1;
    if (fail) throw new Error(`network exploded for ${TEST_TOKEN}`);
    return new Response(
      JSON.stringify({ object: "list", data: [{ id: "p/one" }, { id: AXO_CLOUD_AUTOMODEL_ID }] }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  const catalog = new ModelCatalog({
    fetchImpl,
    now: () => now,
    cacheTtlMs: 5 * 60_000,
    defaultModelId: () => "custom/default",
  });

  const first = await catalog.load({ baseUrl: "https://axo.leostera.dev/inference/v1", token: TEST_TOKEN });
  assert.equal(first.source, "network");
  assert.deepEqual(first.models.map(model => model.id), [AXO_CLOUD_AUTOMODEL_ID, "p/one"]);
  assert.equal(calls, 1);

  const second = await catalog.load({ baseUrl: "https://axo.leostera.dev/inference/v1", token: TEST_TOKEN });
  assert.equal(second.source, "cache");
  assert.equal(calls, 1);

  now += 6 * 60_000;
  fail = true;
  const staleFailure = await catalog.load({ baseUrl: "https://axo.leostera.dev/inference/v1", token: TEST_TOKEN });
  assert.equal(staleFailure.source, "cache");
  assert.ok(staleFailure.error);
  assert.ok(!staleFailure.error?.message.includes(TEST_TOKEN));
  assert.equal(calls, 2);

  fail = false;
  const forced = await catalog.load({
    baseUrl: "https://axo.leostera.dev/inference/v1",
    token: TEST_TOKEN,
    force: true,
  });
  assert.equal(forced.source, "network");
  assert.equal(calls, 3);

  const noToken = await new ModelCatalog({ fetchImpl, defaultModelId: () => "custom/default" }).load({
    baseUrl: "https://axo.leostera.dev/inference/v1",
    token: null,
  });
  assert.equal(noToken.source, "fallback");
  assert.deepEqual(noToken.models.map(model => model.id), ["custom/default", AXO_CLOUD_AUTOMODEL_ID]);
});

test("ModelCatalog returns auth errors with fallback models", async () => {
  const fetchImpl = (async () =>
    new Response(JSON.stringify({ error: { message: "bad token" } }), {
      status: 401,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;
  const catalog = new ModelCatalog({ fetchImpl });
  const result = await catalog.load({ baseUrl: "https://axo.leostera.dev/inference/v1", token: TEST_TOKEN });
  assert.equal(result.source, "fallback");
  assert.ok(result.error instanceof AxoCloudHttpError);
  assert.equal((result.error as AxoCloudHttpError).isAuthError, true);
  assert.deepEqual(result.models.map(model => model.id), [AXO_CLOUD_AUTOMODEL_ID]);
});

test("ModelCatalog backs off failed catalog fetches until forced or token changes", async () => {
  let calls = 0;
  let now = 1_000;
  const fetchImpl = (async () => {
    calls += 1;
    throw new Error("offline");
  }) as typeof fetch;
  const catalog = new ModelCatalog({ fetchImpl, now: () => now, failureBackoffMs: 30_000 });

  const first = await catalog.load({ baseUrl: "https://axo.leostera.dev/inference/v1", token: TEST_TOKEN });
  assert.equal(first.source, "fallback");
  assert.equal(calls, 1);

  now += 5_000;
  const backedOff = await catalog.load({ baseUrl: "https://axo.leostera.dev/inference/v1", token: TEST_TOKEN });
  assert.equal(backedOff.source, "fallback");
  assert.ok(backedOff.error);
  assert.equal(calls, 1);

  const newToken = await catalog.load({ baseUrl: "https://axo.leostera.dev/inference/v1", token: "axo_mp_other" });
  assert.equal(newToken.source, "fallback");
  assert.equal(calls, 2);

  const forced = await catalog.load({ baseUrl: "https://axo.leostera.dev/inference/v1", token: TEST_TOKEN, force: true });
  assert.equal(forced.source, "fallback");
  assert.equal(calls, 3);
});

test("ModelCatalog does not cache caller cancellation as a failure backoff", async () => {
  let calls = 0;
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
    calls += 1;
    if (init?.signal?.aborted) throw new DOMException("aborted", "AbortError");
    return new Response(JSON.stringify({ object: "list", data: [{ id: AXO_CLOUD_AUTOMODEL_ID }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  const catalog = new ModelCatalog({ fetchImpl, failureBackoffMs: 30_000 });
  const controller = new AbortController();
  controller.abort();
  const aborted = await catalog.load({
    baseUrl: "https://axo.leostera.dev/inference/v1",
    token: TEST_TOKEN,
    signal: controller.signal,
  });
  assert.equal(aborted.source, "fallback");
  assert.ok(aborted.error);
  assert.equal(calls, 1);

  const retry = await catalog.load({ baseUrl: "https://axo.leostera.dev/inference/v1", token: TEST_TOKEN });
  assert.equal(retry.source, "network");
  assert.equal(calls, 2);
});
