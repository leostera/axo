import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  completeAnthropicLogin,
  pollXaiLogin,
  refreshProviderGrant,
  startAnthropicLogin,
  startXaiLogin,
  type ProviderOAuthGrant,
} from "../src/cloud-provider-oauth.ts";

const NOW = 1_800_000_000_000;
const ANTHROPIC_CLIENT = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const ANTHROPIC_TOKEN = "https://platform.claude.com/v1/oauth/token";
const ANTHROPIC_REDIRECT = "https://platform.claude.com/oauth/code/callback";
const XAI_CLIENT = "b1a00492-073a-47ea-816f-4c329264a828";
const XAI_TOKEN = "https://auth.x.ai/oauth2/token";
const TOKENS = { access_token: "test-access", refresh_token: "test-refresh", expires_in: 3600 };
const DEVICE = {
  device_code: "test-device",
  user_code: "ABCD-EFGH",
  verification_uri: "https://auth.x.ai/activate",
  verification_uri_complete: "https://auth.x.ai/activate?user_code=ABCD-EFGH",
  interval: 7,
  expires_in: 900,
};
const LOGIN = { code: "test-code#test-state", state: "test-state", verifier: "v".repeat(43) };

type Call = { url: string; init: RequestInit };
function mock(body: unknown, status = 200) {
  const calls: Call[] = [];
  const fetcher = (async (url, init) => {
    calls.push({ url: String(url), init: init ?? {} });
    return Response.json(body, { status });
  }) as typeof fetch;
  return { fetcher, calls };
}

function wire(call: Call | undefined, url: string, encoding: "json" | "form", fields: Record<string, string>) {
  assert.ok(call);
  assert.equal(call.url, url);
  assert.equal(call.init.method, "POST");
  assert.equal(call.init.redirect, "manual");
  assert.ok(call.init.signal instanceof AbortSignal);
  assert.equal(call.init.signal.aborted, false);
  assert.deepEqual(call.init.headers, {
    Accept: "application/json",
    "Content-Type": encoding === "json" ? "application/json" : "application/x-www-form-urlencoded",
  });
  if (encoding === "json") {
    assert.equal(typeof call.init.body, "string");
    assert.deepEqual(JSON.parse(String(call.init.body)), fields);
  } else {
    assert.ok(call.init.body instanceof URLSearchParams);
    assert.deepEqual(Object.fromEntries(call.init.body), fields);
  }
}

function previous(kind: ProviderOAuthGrant["kind"]): ProviderOAuthGrant {
  return { kind, accessToken: "old-access", refreshToken: "old-refresh", expiresAt: NOW - 1, accountLabel: "My account" };
}

async function safeFailure(action: Promise<unknown>, message?: RegExp) {
  await assert.rejects(action, (error: unknown) => {
    assert.ok(error instanceof Error);
    const serialized = JSON.stringify(error, Object.getOwnPropertyNames(error));
    assert.doesNotMatch(serialized, /secret-sentinel|test-access|test-refresh|old-refresh|test-device|test-code/);
    assert.equal(error.cause, undefined);
    if (message) assert.match(error.message, message);
    return true;
  });
}

test("Anthropic copy-code URL uses the installed public client, exact scopes, S256, and independent random state", async () => {
  const login = await startAnthropicLogin();
  const other = await startAnthropicLogin();
  const url = new URL(login.authorizeUrl);
  assert.equal(url.origin + url.pathname, "https://claude.ai/oauth/authorize");
  assert.match(login.verifier, /^[A-Za-z0-9_-]{43}$/);
  assert.match(login.state, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(login.state, login.verifier);
  assert.notEqual(other.verifier, login.verifier);
  assert.notEqual(other.state, login.state);
  assert.ok(!login.authorizeUrl.includes(login.verifier));
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    code: "true",
    client_id: ANTHROPIC_CLIENT,
    response_type: "code",
    redirect_uri: ANTHROPIC_REDIRECT,
    scope: "org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload",
    code_challenge: createHash("sha256").update(login.verifier).digest("base64url"),
    code_challenge_method: "S256",
    state: login.state,
  });
});

test("Anthropic exchanges pasted code#state as JSON at the exact copy-code endpoint", async () => {
  const { fetcher, calls } = mock(TOKENS);
  const grant = await completeAnthropicLogin({ ...LOGIN, code: ` \n${LOGIN.code} \n` }, fetcher, NOW);
  assert.deepEqual(grant, { kind: "anthropic", accessToken: TOKENS.access_token, refreshToken: TOKENS.refresh_token, expiresAt: NOW + 3600_000 });
  assert.equal(calls.length, 1);
  wire(calls[0], ANTHROPIC_TOKEN, "json", {
    grant_type: "authorization_code",
    client_id: ANTHROPIC_CLIENT,
    code: "test-code",
    state: LOGIN.state,
    redirect_uri: ANTHROPIC_REDIRECT,
    code_verifier: LOGIN.verifier,
  });
});

test("Anthropic rejects missing, mismatched, empty, or extra pasted state before fetching", async () => {
  const { fetcher, calls } = mock(TOKENS);
  for (const code of ["test-code", "test-code#wrong", "#test-state", "test-code#", "test-code#test-state#extra", "test-code#test-state extra", ""]) {
    await safeFailure(completeAnthropicLogin({ ...LOGIN, code }, fetcher, NOW));
  }
  await safeFailure(completeAnthropicLogin({ ...LOGIN, state: "" }, fetcher, NOW));
  await safeFailure(completeAnthropicLogin({ ...LOGIN, verifier: "short" }, fetcher, NOW));
  assert.equal(calls.length, 0);
});

test("xAI starts the installed public device flow with exact client, scope, and referrer", async () => {
  const { fetcher, calls } = mock(DEVICE);
  assert.deepEqual(await startXaiLogin(fetcher), {
    deviceCode: "test-device", userCode: "ABCD-EFGH", verificationUrl: DEVICE.verification_uri_complete,
    intervalMs: 7000, expiresInMs: 900_000,
  });
  wire(calls[0], "https://auth.x.ai/oauth2/device/code", "form", {
    client_id: XAI_CLIENT,
    scope: "openid profile email offline_access grok-cli:access api:access",
    referrer: "pi",
  });
});

test("xAI falls back to the base verification URI and a five-second interval", async () => {
  for (const interval of [undefined, null, 0, -1, "5", {}, Number.MAX_VALUE]) {
    const { fetcher } = mock({ ...DEVICE, interval, verification_uri_complete: undefined });
    const login = await startXaiLogin(fetcher);
    assert.equal(login.verificationUrl, DEVICE.verification_uri);
    assert.equal(login.intervalMs, 5000);
  }
  const { fetcher } = mock({ ...DEVICE, verification_uri_complete: "" });
  assert.equal((await startXaiLogin(fetcher)).verificationUrl, DEVICE.verification_uri);
});

test("xAI rejects unsafe verification URLs and malformed device responses", async () => {
  for (const body of [
    { ...DEVICE, verification_uri: "http://auth.x.ai/activate" },
    { ...DEVICE, verification_uri_complete: "javascript:secret-sentinel" },
    { ...DEVICE, verification_uri: "not a URL secret-sentinel" },
    { ...DEVICE, device_code: "" },
    { ...DEVICE, user_code: null },
    { ...DEVICE, expires_in: 0 },
    { ...DEVICE, expires_in: "900" },
    [DEVICE],
  ]) await safeFailure(startXaiLogin(mock(body).fetcher));
});

test("xAI polls once with exact device-code grant and returns a connected grant", async () => {
  const { fetcher, calls } = mock(TOKENS);
  assert.deepEqual(await pollXaiLogin("test-device", fetcher, NOW), {
    status: "connected",
    grant: { kind: "xai", accessToken: TOKENS.access_token, refreshToken: TOKENS.refresh_token, expiresAt: NOW + 3600_000 },
  });
  assert.equal(calls.length, 1);
  wire(calls[0], XAI_TOKEN, "form", {
    grant_type: "urn:ietf:params:oauth:grant-type:device_code", client_id: XAI_CLIENT, device_code: "test-device",
  });
});

test("xAI returns pending and slowDown without leaking provider text", async () => {
  assert.deepEqual(await pollXaiLogin("test-device", mock({ error: "authorization_pending", error_description: "secret-sentinel" }, 400).fetcher, NOW), { status: "pending" });
  assert.deepEqual(await pollXaiLogin("test-device", mock({ error: "slow_down", interval: 12 }, 400).fetcher, NOW), { status: "slowDown", intervalMs: 12_000 });
  for (const interval of [undefined, 0, -2, "secret-sentinel"]) {
    assert.deepEqual(await pollXaiLogin("test-device", mock({ error: "slow_down", interval }, 400).fetcher, NOW), { status: "slowDown" });
  }
});

test("xAI denial, expiry, unknown errors, redirects, and server failures are terminal and sanitized", async () => {
  for (const error of ["access_denied", "authorization_denied"]) {
    await safeFailure(pollXaiLogin("test-device", mock({ error, error_description: "secret-sentinel" }, 403).fetcher, NOW), /denied/);
  }
  await safeFailure(pollXaiLogin("test-device", mock({ error: "expired_token" }, 400).fetcher, NOW), /expired/);
  for (const [body, status] of [
    [{ error: "secret-sentinel", error_description: "test-access" }, 400],
    [{ error: "authorization_pending" }, 302],
    [{ error: "authorization_pending" }, 500],
    [{ error: { detail: "secret-sentinel" } }, 400],
  ] as const) await safeFailure(pollXaiLogin("test-device", mock(body, status).fetcher, NOW));
});

for (const kind of ["anthropic", "xai"] as const) {
  test(`${kind} refresh retains an omitted refresh token and preserves account label`, async () => {
    const prior = previous(kind);
    const { fetcher, calls } = mock({ access_token: "new-access", expires_in: 7200 });
    assert.deepEqual(await refreshProviderGrant(prior, fetcher, NOW), {
      kind, accessToken: "new-access", refreshToken: "old-refresh", expiresAt: NOW + 7200_000, accountLabel: "My account",
    });
    assert.deepEqual(prior, previous(kind), "does not mutate the stored grant");
    wire(calls[0], kind === "anthropic" ? ANTHROPIC_TOKEN : XAI_TOKEN, kind === "anthropic" ? "json" : "form", {
      grant_type: "refresh_token", client_id: kind === "anthropic" ? ANTHROPIC_CLIENT : XAI_CLIENT, refresh_token: "old-refresh",
    });
  });

  test(`${kind} refresh rotates the token when present`, async () => {
    const grant = await refreshProviderGrant(previous(kind), mock(TOKENS).fetcher, NOW);
    assert.equal(grant.refreshToken, TOKENS.refresh_token);
    assert.equal(grant.accessToken, TOKENS.access_token);
  });

  test(`${kind} rejects malformed token responses and refused refreshes safely`, async () => {
    for (const body of [
      { ...TOKENS, access_token: "" },
      { ...TOKENS, access_token: { secret: "secret-sentinel" } },
      { ...TOKENS, refresh_token: "" },
      { ...TOKENS, refresh_token: null },
      { ...TOKENS, expires_in: 0 },
      { ...TOKENS, expires_in: -1 },
      { ...TOKENS, expires_in: "3600" },
      { ...TOKENS, expires_in: Number.MAX_VALUE },
      { error: "secret-sentinel" },
    ]) await safeFailure(refreshProviderGrant(previous(kind), mock(body).fetcher, NOW));
    for (const status of [302, 400, 401, 500]) {
      await safeFailure(refreshProviderGrant(previous(kind), mock({ error: "secret-sentinel", access_token: "test-access" }, status).fetcher, NOW));
    }
  });
}

test("initial sign-in requires refresh tokens for both providers", async () => {
  const body = { access_token: "test-access", expires_in: 3600 };
  await safeFailure(completeAnthropicLogin(LOGIN, mock(body).fetcher, NOW), /no refresh token/);
  await safeFailure(pollXaiLogin("test-device", mock(body).fetcher, NOW), /no refresh token/);
});

test("only xAI defaults missing token lifetime to one hour, matching the installed adapter", async () => {
  const { expires_in: _, ...body } = TOKENS;
  const result = await pollXaiLogin("test-device", mock(body).fetcher, NOW);
  assert.ok(result.status === "connected");
  assert.equal(result.grant.expiresAt, NOW + 3600_000);
  await safeFailure(completeAnthropicLogin(LOGIN, mock(body).fetcher, NOW));
});

test("transport, invalid JSON, and body-read failures never expose secrets or causes", async () => {
  const fetchers = [
    (async () => { throw new Error("secret-sentinel test-access old-refresh"); }) as typeof fetch,
    (async () => new Response("{secret-sentinel test-access", { status: 200 })) as typeof fetch,
    (async () => new Response(new ReadableStream({ start(controller) { controller.error(new Error("secret-sentinel")); } }))) as typeof fetch,
  ];
  for (const fetcher of fetchers) {
    await safeFailure(startXaiLogin(fetcher));
    await safeFailure(pollXaiLogin("test-device", fetcher, NOW));
    await safeFailure(completeAnthropicLogin(LOGIN, fetcher, NOW));
    await safeFailure(refreshProviderGrant(previous("anthropic"), fetcher, NOW));
    await safeFailure(refreshProviderGrant(previous("xai"), fetcher, NOW));
  }
});

test("initial login rejects redirects, failures, and successful HTTP responses containing OAuth errors", async () => {
  for (const status of [200, 302, 400, 401, 500]) {
    const body = { error: "secret-sentinel", error_description: "test-access test-refresh" };
    await safeFailure(startXaiLogin(mock(body, status).fetcher));
    await safeFailure(completeAnthropicLogin(LOGIN, mock(body, status).fetcher, NOW));
    await safeFailure(pollXaiLogin("test-device", mock(body, status).fetcher, NOW));
  }
});

test("empty device codes and empty stored refresh tokens never reach the provider", async () => {
  const { fetcher, calls } = mock(TOKENS);
  await safeFailure(pollXaiLogin("", fetcher, NOW));
  for (const kind of ["anthropic", "xai"] as const) {
    await safeFailure(refreshProviderGrant({ ...previous(kind), refreshToken: "" }, fetcher, NOW));
  }
  assert.equal(calls.length, 0);
});

test("invalid clock values cannot produce a stored expiry", async () => {
  for (const now of [NaN, Infinity, Number.MAX_SAFE_INTEGER]) {
    await safeFailure(completeAnthropicLogin(LOGIN, mock(TOKENS).fetcher, now));
    await safeFailure(pollXaiLogin("test-device", mock(TOKENS).fetcher, now));
  }
});

test("network requests carry a bounded timeout signal", async () => {
  const original = AbortSignal.timeout;
  const timeouts: number[] = [];
  try {
    AbortSignal.timeout = (ms) => { timeouts.push(ms); return original(ms); };
    await startXaiLogin(mock(DEVICE).fetcher);
    await pollXaiLogin("test-device", mock(TOKENS).fetcher, NOW);
    await completeAnthropicLogin(LOGIN, mock(TOKENS).fetcher, NOW);
    await refreshProviderGrant(previous("anthropic"), mock(TOKENS).fetcher, NOW);
    await refreshProviderGrant(previous("xai"), mock(TOKENS).fetcher, NOW);
  } finally {
    AbortSignal.timeout = original;
  }
  assert.deepEqual(timeouts, [15_000, 15_000, 15_000, 15_000, 15_000]);
});
