import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEVICE_CODE_LIFETIME_MS,
  DEVICE_VERIFICATION_URL,
  GrantRefused,
  pkceChallenge,
  pkceVerifier,
  pollDeviceCode,
  randomState,
  refreshOpenAIGrant,
  requestDeviceCode,
  revokeOpenAIGrant,
} from "../src/index";

function jwt(payload: Record<string, unknown>): string {
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "none", typ: "JWT" })}.${encode(payload)}.sig`;
}

test("PKCE verifier, S256 challenge, and state helpers generate valid RFC 7636 values", async () => {
  const verifier = pkceVerifier();
  const challenge = await pkceChallenge(verifier);
  const state = randomState();
  assert.ok(verifier.length >= 43);
  assert.ok(challenge.length >= 43);
  assert.notEqual(verifier, challenge);
  assert.ok(state.length >= 32);
});

test("OpenAI device-code flow starts, polls, refreshes rotating tokens, and revokes cleanly", async () => {
  assert.equal(DEVICE_VERIFICATION_URL, "https://auth.openai.com/codex/device");
  assert.equal(DEVICE_CODE_LIFETIME_MS, 15 * 60_000);

  let approved = false;
  let revokedToken: string | null = null;
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.pathname === "/api/accounts/deviceauth/usercode") {
      return Response.json({ device_auth_id: "dev-1", user_code: "ABCD-1234", interval: 5 });
    }
    if (url.pathname === "/api/accounts/deviceauth/token") {
      if (!approved) return new Response("pending", { status: 403 });
      return Response.json({ authorization_code: "code-1", code_verifier: "verifier-1" });
    }
    if (url.pathname === "/oauth/token") {
      const form = new URLSearchParams(String(init?.body ?? ""));
      if (form.get("grant_type") === "authorization_code") {
        return Response.json({
          access_token: "access-1",
          refresh_token: "refresh-1",
          expires_in: 3600,
          id_token: jwt({
            email: "ada@example.com",
            "https://api.openai.com/auth": { chatgpt_account_id: "acct-1", chatgpt_plan_type: "plus" },
          }),
        });
      }
      if (form.get("refresh_token") === "refresh-1") {
        return Response.json({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600 });
      }
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }
    if (url.pathname === "/oauth/revoke") {
      const form = new URLSearchParams(String(init?.body ?? ""));
      revokedToken = form.get("token");
      return new Response(null, { status: 200 });
    }
    throw new Error(`Unexpected URL ${url}`);
  }) as typeof fetch;

  const device = await requestDeviceCode(fetcher);
  assert.deepEqual(device, { deviceAuthId: "dev-1", userCode: "ABCD-1234", intervalSeconds: 5 });
  assert.equal(await pollDeviceCode(device, fetcher, 1_000), null);

  approved = true;
  const grant = await pollDeviceCode(device, fetcher, 1_000);
  assert.deepEqual(grant, {
    kind: "openai",
    accessToken: "access-1",
    refreshToken: "refresh-1",
    expiresAt: 3_601_000,
    email: "ada@example.com",
    chatgptAccountId: "acct-1",
    plan: "plus",
  });

  const refreshed = await refreshOpenAIGrant(grant!, fetcher, 2_000);
  assert.equal(refreshed.accessToken, "access-2");
  assert.equal(refreshed.refreshToken, "refresh-2");
  assert.equal(refreshed.email, "ada@example.com");
  assert.equal(refreshed.chatgptAccountId, "acct-1");

  await assert.rejects(refreshOpenAIGrant(refreshed, fetcher, 3_000), GrantRefused);
  await revokeOpenAIGrant(refreshed, fetcher);
  assert.equal(revokedToken, "refresh-2");
});
