import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeContext,
  isContextOverflow,
  isRetryableAssistantError,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI, ProviderConfig } from "@earendil-works/pi-coding-agent";
import {
  AXO_CLOUD_PROVIDER_ID,
  computeAxoCloudRetryDelayMs,
  createAxoCloudProviderConfig,
  defaultAutomodelConfig,
  formatAxoCloudHttpFailure,
  parseAxoCloudErrorBody,
  parseRetryAfterMs,
  registerAxoCloudProvider,
  type AxoCloudHttpFailure,
  type AxoCloudRetryNotice,
  type AxoCloudRetryOptions,
} from "../src/index.js";

const BASE_URL = "http://127.0.0.1:8787/inference/v1";
const MODEL_TOKEN = "axo_mp_retry_test_token";

function testModel(overrides: Partial<Model<Api>> = {}): Model<Api> {
  return {
    ...defaultAutomodelConfig(),
    provider: AXO_CLOUD_PROVIDER_ID,
    baseUrl: BASE_URL,
    ...overrides,
  } as Model<Api>;
}

function testContext(): TranscriptContext {
  return normalizeContext({
    messages: [{ role: "user", content: "hello", timestamp: 1_700_000_000_000 }],
  });
}

function jsonError(
  status: number,
  payload: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function sseResponse(events: unknown[]): Response {
  const body = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/event-stream; charset=utf-8" },
  });
}

function completionEvents(text: string): unknown[] {
  return [
    {
      id: "chatcmpl-retry",
      object: "chat.completion.chunk",
      created: 1_700_000_000,
      model: "axo-auto/automodel",
      choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
    },
    {
      id: "chatcmpl-retry",
      object: "chat.completion.chunk",
      created: 1_700_000_000,
      model: "axo-auto/automodel",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
    },
  ];
}

async function collect(stream: AssistantMessageEventStream) {
  const events = [];
  for await (const event of stream) events.push(event);
  return events;
}

function streamFor(fetchImpl: typeof fetch, retry?: AxoCloudRetryOptions) {
  const config = createAxoCloudProviderConfig({
    baseUrl: BASE_URL,
    environment: { AXO_CLOUD_MODEL_TOKEN: MODEL_TOKEN },
    fetchImpl,
    retry,
  });
  assert.ok(config.streamSimple, "axo-cloud provider must install a custom streamSimple");
  return (model = testModel(), options: Partial<SimpleStreamOptions> = {}) =>
    config.streamSimple!(model, testContext(), { apiKey: MODEL_TOKEN, ...options });
}

const RATE_LIMITED_BODY = {
  message: "Upstream provider rate limit exceeded.",
  type: "rate_limit_error",
  code: "upstream_rate_limited",
};

const COOLDOWN_BODY = {
  message: "All configured provider routes are temporarily in cooldown. Try again later.",
  type: "service_unavailable_error",
  code: "routes_in_cooldown",
};

test("parses Retry-After seconds and HTTP-date, and computes bounded exponential backoff with jitter", () => {
  const now = 1_700_000_000_000;
  assert.equal(parseRetryAfterMs("30", now), 30_000);
  assert.equal(parseRetryAfterMs("0", now), 0);
  assert.equal(parseRetryAfterMs("1.5", now), 1_500);
  assert.equal(parseRetryAfterMs(new Date(now + 45_000).toUTCString(), now), 45_000);
  assert.equal(parseRetryAfterMs(new Date(now - 5_000).toUTCString(), now), 0);
  assert.equal(parseRetryAfterMs("not-a-date", now), undefined);
  assert.equal(parseRetryAfterMs(null, now), undefined);

  // Jitter bounds: +/-25% around base * 2^(attempt-1).
  for (let attempt = 1; attempt <= 4; attempt++) {
    const base = 1_000 * 2 ** (attempt - 1);
    assert.equal(computeAxoCloudRetryDelayMs(attempt, { baseDelayMs: 1_000, maxDelayMs: 60_000, random: () => 0 }), base * 0.75);
    assert.equal(computeAxoCloudRetryDelayMs(attempt, { baseDelayMs: 1_000, maxDelayMs: 60_000, random: () => 1 }), base * 1.25);
  }
  assert.ok(
    computeAxoCloudRetryDelayMs(2, { baseDelayMs: 1_000, maxDelayMs: 60_000, random: () => 0 })
      > computeAxoCloudRetryDelayMs(1, { baseDelayMs: 1_000, maxDelayMs: 60_000, random: () => 1 }),
    "backoff should grow exponentially across attempts",
  );
  assert.equal(
    computeAxoCloudRetryDelayMs(20, { baseDelayMs: 1_000, maxDelayMs: 5_000, random: () => 1 }),
    5_000,
  );
  // Fractional base delays are clamped to maxDelayMs rather than jumping to it via isSafeInteger.
  assert.equal(
    computeAxoCloudRetryDelayMs(1, { baseDelayMs: 1.5, maxDelayMs: 60_000, random: () => 0.5 }),
    2,
  );
  // Retry-After wins over exponential backoff and is capped by maxDelayMs.
  assert.equal(
    computeAxoCloudRetryDelayMs(1, { retryAfterMs: 12_000, baseDelayMs: 1_000, maxDelayMs: 60_000, random: () => 0 }),
    12_000,
  );
  assert.equal(
    computeAxoCloudRetryDelayMs(1, { retryAfterMs: 120_000, baseDelayMs: 1_000, maxDelayMs: 60_000, random: () => 0 }),
    60_000,
  );
});

test("parses both top-level Axo Cloud and nested OpenAI error envelopes", () => {
  assert.deepEqual(
    parseAxoCloudErrorBody(JSON.stringify(RATE_LIMITED_BODY), "fallback"),
    { message: "Upstream provider rate limit exceeded.", type: "rate_limit_error", code: "upstream_rate_limited" },
  );
  assert.deepEqual(
    parseAxoCloudErrorBody(
      JSON.stringify({ error: { message: "Insufficient credits", type: "insufficient_credits", code: "out_of_credits" } }),
      "fallback",
    ),
    { message: "Insufficient credits", type: "insufficient_credits", code: "out_of_credits" },
  );
  assert.deepEqual(parseAxoCloudErrorBody("plain text failure", "fallback"), { message: "plain text failure" });
});

test("retries 429 with Retry-After seconds and succeeds through streamSimple", async () => {
  let calls = 0;
  const sleeps: number[] = [];
  const notices: AxoCloudRetryNotice[] = [];
  const fetchImpl: typeof fetch = async () => {
    calls += 1;
    if (calls === 1) return jsonError(429, RATE_LIMITED_BODY, { "Retry-After": "2" });
    return sseResponse(completionEvents("Recovered after rate limit"));
  };

  const events = await collect(streamFor(fetchImpl, {
    sleep: async ms => { sleeps.push(ms); },
    onRetry: notice => notices.push(notice),
    random: () => 0.5,
    now: () => 1_700_000_000_000,
  })());

  assert.equal(calls, 2);
  assert.deepEqual(sleeps, [2_000]);
  assert.equal(notices.length, 1);
  assert.equal(notices[0]!.status, 429);
  assert.equal(notices[0]!.delayMs, 2_000);
  assert.match(notices[0]!.message, /axo-cloud/);
  assert.match(notices[0]!.message, /\/inference\/v1/);
  assert.match(notices[0]!.message, /retrying in 2s/);
  assert.ok(events.some(event => event.type === "text_delta" && event.delta === "Recovered after rate limit"));
  assert.equal(events.at(-1)?.type, "done");
});

test("retries 429 without Retry-After with exponential backoff and jitter bounds", async () => {
  let calls = 0;
  const sleeps: number[] = [];
  const notices: AxoCloudRetryNotice[] = [];
  const fetchImpl: typeof fetch = async () => {
    calls += 1;
    if (calls <= 3) return jsonError(429, RATE_LIMITED_BODY);
    return sseResponse(completionEvents("Recovered after backoff"));
  };

  const events = await collect(streamFor(fetchImpl, {
    maxRetries: 5,
    baseDelayMs: 1_000,
    maxDelayMs: 60_000,
    random: () => 0.5,
    sleep: async ms => { sleeps.push(ms); },
    onRetry: notice => notices.push(notice),
  })());

  assert.equal(calls, 4);
  assert.deepEqual(sleeps, [1_000, 2_000, 4_000]);
  assert.deepEqual(notices.map(notice => notice.attempt), [1, 2, 3]);
  assert.equal(events.at(-1)?.type, "done");
});

test("retries 503 routes_in_cooldown honoring an HTTP-date Retry-After", async () => {
  const now = 1_700_000_000_000;
  let calls = 0;
  const sleeps: number[] = [];
  const notices: AxoCloudRetryNotice[] = [];
  const fetchImpl: typeof fetch = async () => {
    calls += 1;
    if (calls === 1) {
      return jsonError(503, COOLDOWN_BODY, { "Retry-After": new Date(now + 45_000).toUTCString() });
    }
    return sseResponse(completionEvents("Recovered after cooldown"));
  };

  const events = await collect(streamFor(fetchImpl, {
    now: () => now,
    sleep: async ms => { sleeps.push(ms); },
    onRetry: notice => notices.push(notice),
  })());

  assert.equal(calls, 2);
  assert.deepEqual(sleeps, [45_000]);
  assert.equal(notices[0]!.status, 503);
  assert.match(notices[0]!.message, /cooling down/);
  assert.equal(events.at(-1)?.type, "done");
});

test("retries transient 503 upstream_unavailable", async () => {
  let calls = 0;
  const sleeps: number[] = [];
  const notices: AxoCloudRetryNotice[] = [];
  const fetchImpl: typeof fetch = async () => {
    calls += 1;
    if (calls === 1) {
      return jsonError(503, {
        message: "Upstream provider failed to complete the request.",
        type: "upstream_error",
        code: "upstream_unavailable",
      });
    }
    return sseResponse(completionEvents("Recovered after upstream failure"));
  };

  const events = await collect(streamFor(fetchImpl, {
    sleep: async ms => { sleeps.push(ms); },
    onRetry: notice => notices.push(notice),
    random: () => 0.5,
  })());

  assert.equal(calls, 2);
  assert.deepEqual(sleeps, [1_000]);
  assert.equal(notices[0]!.status, 503);
  assert.match(notices[0]!.message, /temporarily unavailable/);
  assert.equal(events.at(-1)?.type, "done");
});

test("does not retry 400/401/402/403/404 and fails fast", async () => {
  for (const status of [400, 401, 402, 403, 404]) {
    let calls = 0;
    const sleeps: number[] = [];
    const notices: AxoCloudRetryNotice[] = [];
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return jsonError(status, {
        message: `HTTP ${status} failure with 50000 and Provider returned error`,
        type: status === 402 ? "insufficient_credits" : "request_error",
        code: status === 402 ? "out_of_credits" : "error",
      });
    };

    const events = await collect(streamFor(fetchImpl, {
      maxRetries: 5,
      sleep: async ms => { sleeps.push(ms); },
      onRetry: notice => notices.push(notice),
    })());

    assert.equal(calls, 1, `HTTP ${status} must not be retried`);
    assert.deepEqual(sleeps, []);
    assert.deepEqual(notices, []);
    const last = events.at(-1);
    assert.equal(last?.type, "error");
    if (last?.type !== "error") continue;
    assert.match(last.error.errorMessage ?? "", new RegExp(`HTTP ${status}`));
    assert.ok(!(last.error.errorMessage ?? "").includes('{"message"'), "must not expose raw JSON");
    assert.equal(
      isRetryableAssistantError(last.error),
      false,
      `HTTP ${status} error must not trigger Pi's outer retry loop`,
    );
  }
});

test("402 out of credits produces a clear fail-fast error without raw JSON", async () => {
  let calls = 0;
  const sleeps: number[] = [];
  const fetchImpl: typeof fetch = async () => {
    calls += 1;
    return jsonError(402, {
      message: "Out of credits: 50000 tokens needed; Provider returned error",
      type: "insufficient_credits",
      code: "out_of_credits",
    });
  };
  const events = await collect(streamFor(fetchImpl, {
    sleep: async ms => { sleeps.push(ms); },
  })());

  assert.equal(calls, 1);
  assert.deepEqual(sleeps, []);
  const last = events.at(-1);
  assert.equal(last?.type, "error");
  if (last?.type !== "error") return;
  const message = last.error.errorMessage ?? "";
  assert.match(message, /no credits available/);
  assert.match(message, /HTTP 402/);
  assert.match(message, /axo-cloud/);
  assert.match(message, /\/inference\/v1/);
  assert.ok(!message.includes('{"message"'), "must not expose raw JSON");
  assert.equal(isRetryableAssistantError(last.error), false);
});

test("401/403 fail fast with clear auth or policy errors", async () => {
  for (const status of [401, 403]) {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return jsonError(status, { message: "Invalid model token", type: "authentication_error", code: "invalid_api_key" });
    };
    const events = await collect(streamFor(fetchImpl, { sleep: async () => undefined })());
    assert.equal(calls, 1);
    const last = events.at(-1);
    assert.equal(last?.type, "error");
    if (last?.type !== "error") continue;
    assert.match(last.error.errorMessage ?? "", /model token/);
    assert.match(last.error.errorMessage ?? "", new RegExp(`HTTP ${status}`));
    assert.equal(isRetryableAssistantError(last.error), false);
  }

  let calls = 0;
  const events = await collect(streamFor(async () => {
    calls += 1;
    return jsonError(403, {
      message: "Model \"foo/bar\" is forbidden by the provider model policy.",
      type: "permission_error",
      code: "model_not_allowed",
    });
  }, { sleep: async () => undefined })());
  assert.equal(calls, 1);
  const last = events.at(-1);
  assert.equal(last?.type, "error");
  if (last?.type === "error") {
    const message = last.error.errorMessage ?? "";
    assert.match(message, /blocked this model by provider policy/);
    assert.match(message, /HTTP 403/);
    assert.ok(!/rejected the model token/.test(message));
    assert.equal(isRetryableAssistantError(last.error), false);
  }
});

test("permanent 503 configuration errors fail fast instead of retrying for minutes", async () => {
  for (const code of ["no_routes_configured", "no_routes_available", "service_unavailable"]) {
    let calls = 0;
    const sleeps: number[] = [];
    const notices: AxoCloudRetryNotice[] = [];
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return jsonError(503, {
        message: code === "no_routes_configured"
          ? "No primary route is configured for axo-auto/automodel."
          : code === "no_routes_available"
            ? "No configured provider route is currently available."
            : "Gateway authentication is unavailable.",
        type: "service_unavailable_error",
        code,
      });
    };
    const events = await collect(streamFor(fetchImpl, {
      maxRetries: 5,
      sleep: async ms => { sleeps.push(ms); },
      onRetry: notice => notices.push(notice),
    })());
    assert.equal(calls, 1, `${code} must not be retried`);
    assert.deepEqual(sleeps, []);
    assert.deepEqual(notices, []);
    const last = events.at(-1);
    assert.equal(last?.type, "error");
    if (last?.type !== "error") continue;
    const message = last.error.errorMessage ?? "";
    assert.match(message, /unavailable|no provider route/);
    assert.ok(!/cooling down/.test(message));
    assert.equal(isRetryableAssistantError(last.error), false);
  }
});

test("preserves context overflow classification for 413 request_too_large and 400 overflow errors", async () => {
  const cases = [
    {
      status: 413,
      body: {
        message: "Request body exceeds 1048576 byte limit.",
        type: "invalid_request_error",
        code: "request_too_large",
      },
    },
    {
      status: 400,
      body: {
        message: "prompt is too long: 250000 tokens > 200000 maximum",
        type: "invalid_request_error",
        code: "context_length_exceeded",
      },
    },
  ];
  for (const entry of cases) {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return jsonError(entry.status, entry.body);
    };
    const events = await collect(streamFor(fetchImpl, {
      sleep: async () => undefined,
    })());
    assert.equal(calls, 1);
    const last = events.at(-1);
    assert.equal(last?.type, "error");
    if (last?.type !== "error") continue;
    assert.equal(isContextOverflow(last.error), true);
    assert.match(last.error.errorMessage ?? "", /too large/);
  }
});

test("caps retries, per-attempt delay, and total wait budget", async () => {
  let calls = 0;
  const sleeps: number[] = [];
  const fetchImpl: typeof fetch = async () => {
    calls += 1;
    return jsonError(429, RATE_LIMITED_BODY);
  };
  const events = await collect(streamFor(fetchImpl, {
    maxRetries: 2,
    baseDelayMs: 1_000,
    maxDelayMs: 1_000,
    maxTotalDelayMs: 60_000,
    random: () => 0.5,
    sleep: async ms => { sleeps.push(ms); },
    onRetry: () => undefined,
  })());
  assert.equal(calls, 3, "initial attempt plus two retries");
  assert.deepEqual(sleeps, [1_000, 1_000]);
  const capped = events.at(-1);
  assert.equal(capped?.type, "error");
  if (capped?.type === "error") {
    assert.match(capped.error.errorMessage ?? "", /3 attempts/);
    assert.match(capped.error.errorMessage ?? "", /waiting 2s/);
  }

  // Total delay budget stops before sleeping past the cap.
  calls = 0;
  sleeps.length = 0;
  const budgetEvents = await collect(streamFor(fetchImpl, {
    maxRetries: 10,
    baseDelayMs: 1_000,
    maxDelayMs: 1_000,
    maxTotalDelayMs: 2_500,
    random: () => 0.5,
    sleep: async ms => { sleeps.push(ms); },
    onRetry: () => undefined,
  })());
  assert.equal(calls, 3, "two retries fit the 2.5s budget; the third would exceed it");
  assert.deepEqual(sleeps, [1_000, 1_000]);
  const budgetLast = budgetEvents.at(-1);
  assert.equal(budgetLast?.type, "error");
  if (budgetLast?.type === "error") {
    assert.match(budgetLast.error.errorMessage ?? "", /3 attempts/);
    assert.match(budgetLast.error.errorMessage ?? "", /waiting 2s/);
  }
});

test("exhausted 429 emits a clear non-retryable error naming provider, route, and wait time", async () => {
  const sleeps: number[] = [];
  let calls = 0;
  const fetchImpl: typeof fetch = async () => {
    calls += 1;
    return jsonError(429, RATE_LIMITED_BODY);
  };
  const events = await collect(streamFor(fetchImpl, {
    maxRetries: 2,
    baseDelayMs: 1_000,
    maxDelayMs: 1_000,
    random: () => 0.5,
    sleep: async ms => { sleeps.push(ms); },
    onRetry: () => undefined,
  })());

  assert.equal(calls, 3);
  assert.deepEqual(sleeps, [1_000, 1_000]);
  const last = events.at(-1);
  assert.equal(last?.type, "error");
  if (last?.type !== "error") return;
  const message = last.error.errorMessage ?? "";
  assert.match(message, /axo-cloud/);
  assert.match(message, /\/inference\/v1/);
  assert.match(message, /waiting 2s/);
  assert.match(message, /3 attempts/);
  assert.ok(!message.includes('{"message"'), "must not expose raw JSON");
  assert.equal(isRetryableAssistantError(last.error), false);

  const formatted = formatAxoCloudHttpFailure(
    {
      status: 429,
      statusText: "Too Many Requests",
      message: "Upstream provider rate limit exceeded.",
      attempts: 3,
      waitedMs: 2_000,
      exhausted: true,
    },
    { provider: AXO_CLOUD_PROVIDER_ID, route: "/inference/v1" },
  );
  assert.match(formatted, /still throttling requests/);
});

test("exhausted 503 routes_in_cooldown emits a clear non-retryable cooldown error", async () => {
  const sleeps: number[] = [];
  let calls = 0;
  const fetchImpl: typeof fetch = async () => {
    calls += 1;
    return jsonError(503, COOLDOWN_BODY);
  };
  const events = await collect(streamFor(fetchImpl, {
    maxRetries: 1,
    baseDelayMs: 1_000,
    maxDelayMs: 1_000,
    random: () => 0.5,
    sleep: async ms => { sleeps.push(ms); },
    onRetry: () => undefined,
  })());

  assert.equal(calls, 2);
  assert.deepEqual(sleeps, [1_000]);
  const last = events.at(-1);
  assert.equal(last?.type, "error");
  if (last?.type !== "error") return;
  const message = last.error.errorMessage ?? "";
  assert.match(message, /axo-cloud/);
  assert.match(message, /\/inference\/v1/);
  assert.match(message, /cooling down/);
  assert.match(message, /waiting 1s/);
  assert.match(message, /2 attempts/);
  assert.ok(!message.includes('{"message"'));
  assert.equal(isRetryableAssistantError(last.error), false);
});

test("backoff sleep does not consume the provider request timeout", async () => {
  let calls = 0;
  const fetchImpl: typeof fetch = async () => {
    calls += 1;
    if (calls === 1) return jsonError(429, RATE_LIMITED_BODY, { "Retry-After": "0.03" });
    return sseResponse(completionEvents("Recovered after sleep"));
  };
  const events = await collect(streamFor(fetchImpl, {
    onRetry: () => undefined,
  })(testModel(), { timeoutMs: 20 }));

  assert.equal(calls, 2);
  assert.equal(events.at(-1)?.type, "done");
  assert.ok(events.some(event => event.type === "text_delta" && event.delta === "Recovered after sleep"));
});

test("abort stops retries cleanly before fetch, during error-body read, and during backoff sleep", async () => {
  // Pre-aborted signal: no fetch at all.
  {
    const controller = new AbortController();
    controller.abort();
    let calls = 0;
    const events = await collect(streamFor(async () => {
      calls += 1;
      return sseResponse(completionEvents("should not run"));
    }, { onRetry: () => undefined })(testModel(), { signal: controller.signal }));
    assert.equal(calls, 0);
    const last = events.at(-1);
    assert.equal(last?.type, "error");
    if (last?.type === "error") {
      assert.equal(last.reason, "aborted");
      assert.equal(last.error.stopReason, "aborted");
    }
  }

  // Abort while reading a 429 error body: no retry notice, no second fetch.
  {
    const controller = new AbortController();
    let calls = 0;
    const notices: AxoCloudRetryNotice[] = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      calls += 1;
      const body = new ReadableStream({
        start(streamController) {
          const signal = init?.signal;
          const fail = () => streamController.error(new DOMException("Aborted", "AbortError"));
          if (signal?.aborted) fail();
          else signal?.addEventListener("abort", fail, { once: true });
          setTimeout(() => controller.abort(), 10);
        },
      });
      return new Response(body, {
        status: 429,
        headers: { "Content-Type": "application/json", "Retry-After": "10" },
      });
    };
    const events = await collect(streamFor(fetchImpl, {
      onRetry: notice => notices.push(notice),
    })(testModel(), { signal: controller.signal }));
    assert.equal(calls, 1);
    assert.deepEqual(notices, []);
    const last = events.at(-1);
    assert.equal(last?.type, "error");
    if (last?.type === "error") {
      assert.equal(last.reason, "aborted");
      assert.equal(last.error.stopReason, "aborted");
    }
  }

  // Abort during the default backoff sleep.
  {
    const controller = new AbortController();
    let calls = 0;
    const notices: AxoCloudRetryNotice[] = [];
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return jsonError(429, RATE_LIMITED_BODY, { "Retry-After": "0.05" });
    };
    setTimeout(() => controller.abort(), 10);
    const events = await collect(streamFor(fetchImpl, {
      onRetry: notice => notices.push(notice),
    })(testModel(), { signal: controller.signal }));
    assert.equal(calls, 1);
    assert.equal(notices.length, 1);
    const last = events.at(-1);
    assert.equal(last?.type, "error");
    if (last?.type === "error") {
      assert.equal(last.reason, "aborted");
      assert.equal(last.error.stopReason, "aborted");
    }
  }
});

test("a throwing retry notice handler does not abort the retry", async () => {
  let calls = 0;
  const fetchImpl: typeof fetch = async () => {
    calls += 1;
    if (calls === 1) return jsonError(429, RATE_LIMITED_BODY, { "Retry-After": "1" });
    return sseResponse(completionEvents("Recovered despite broken UI"));
  };
  const events = await collect(streamFor(fetchImpl, {
    sleep: async () => undefined,
    onRetry: () => { throw new Error("ui context gone"); },
  })());
  assert.equal(calls, 2);
  assert.equal(events.at(-1)?.type, "done");
  assert.ok(events.some(event => event.type === "text_delta" && event.delta === "Recovered despite broken UI"));
});

test("registerAxoCloudProvider routes retry notices to the bound Pi UI in standalone sessions", async () => {
  const providers = new Map<string, ProviderConfig>();
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const fakePi = {
    registerProvider: (id: string, config: ProviderConfig) => { providers.set(id, config); },
    registerCommand: () => undefined,
    on: (event: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(event, handler);
      return () => undefined;
    },
  } as unknown as ExtensionAPI;
  let calls = 0;
  const fetchImpl: typeof fetch = async () => {
    calls += 1;
    if (calls === 1) return jsonError(429, RATE_LIMITED_BODY, { "Retry-After": "1" });
    return sseResponse(completionEvents("ok"));
  };
  registerAxoCloudProvider(fakePi, {
    baseUrl: BASE_URL,
    environment: { AXO_CLOUD_MODEL_TOKEN: MODEL_TOKEN },
    fetchImpl,
    retry: { sleep: async () => undefined },
  });
  const notices: string[] = [];
  handlers.get("session_start")?.({}, {
    hasUI: true,
    ui: { notify: (message: string) => notices.push(message) },
  });
  const config = providers.get(AXO_CLOUD_PROVIDER_ID);
  assert.ok(config?.streamSimple);
  const events = await collect(config.streamSimple!(testModel(), testContext(), { apiKey: MODEL_TOKEN }));
  assert.equal(calls, 2);
  assert.equal(notices.length, 1);
  assert.match(notices[0]!, /retrying in 1s/);
  assert.equal(events.at(-1)?.type, "done");
  handlers.get("session_shutdown")?.({});
});

test("mid-stream failure after partial content is not retried and does not duplicate output", async () => {
  let calls = 0;
  const sleeps: number[] = [];
  const notices: AxoCloudRetryNotice[] = [];
  const fetchImpl: typeof fetch = async () => {
    calls += 1;
    // A 200 SSE stream with partial content, then ends without finish_reason.
    return sseResponse([
      {
        id: "chatcmpl-partial",
        object: "chat.completion.chunk",
        created: 1_700_000_000,
        model: "axo-auto/automodel",
        choices: [{ index: 0, delta: { role: "assistant", content: "partial output" }, finish_reason: null }],
      },
    ]);
  };

  const events = await collect(streamFor(fetchImpl, {
    sleep: async ms => { sleeps.push(ms); },
    onRetry: notice => notices.push(notice),
  })());

  assert.equal(calls, 1, "a response that already started streaming must not be retried");
  assert.deepEqual(sleeps, []);
  assert.deepEqual(notices, []);
  const deltas = events.filter(event => event.type === "text_delta" && event.delta === "partial output");
  assert.equal(deltas.length, 1, "partial content must be emitted exactly once");
  assert.equal(events.at(-1)?.type, "error");
});
