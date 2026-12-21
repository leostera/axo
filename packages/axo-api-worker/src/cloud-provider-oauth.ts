import { z } from "zod";

export type ProviderOAuthGrant = {
  kind: "anthropic" | "xai";
  accessToken: string;
  refreshToken: string;
  /** Absolute expiry in Unix milliseconds; callers may refresh before this time. */
  expiresAt: number;
  accountLabel?: string;
};

export type AnthropicLogin = { authorizeUrl: string; verifier: string; state: string };
export type XaiLogin = {
  deviceCode: string;
  userCode: string;
  verificationUrl: string;
  intervalMs: number;
  expiresInMs: number;
};
export type XaiLoginResult =
  | { status: "pending" }
  | { status: "slowDown"; intervalMs?: number }
  | { status: "connected"; grant: ProviderOAuthGrant };

// Public clients and wire formats from the installed Pi OAuth adapters. No client secrets.
const ANTHROPIC_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const ANTHROPIC_TOKEN_URL = "https://platform.claude.com/v1/oauth/token";
const ANTHROPIC_REDIRECT_URI = "https://platform.claude.com/oauth/code/callback";
const ANTHROPIC_SCOPES = "org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload";
const XAI_CLIENT_ID = "b1a00492-073a-47ea-816f-4c329264a828";
const XAI_TOKEN_URL = "https://auth.x.ai/oauth2/token";
const XAI_SCOPES = "openid profile email offline_access grok-cli:access api:access";
const TIMEOUT_MS = 15_000;

const nonempty = z.string().min(1);
const seconds = z.number().positive().max(Number.MAX_SAFE_INTEGER / 1000);
const tokenFields = {
  access_token: nonempty,
  refresh_token: nonempty.optional(),
};
const anthropicTokenSchema = z.object({ ...tokenFields, expires_in: seconds });
const xaiTokenSchema = z.object({ ...tokenFields, expires_in: seconds.default(3600) });
const verificationUriSchema = z.url({ protocol: /^https$/ }).transform((value) => new URL(value).href);
const deviceSchema = z.object({
  device_code: nonempty,
  user_code: nonempty,
  verification_uri: verificationUriSchema,
  verification_uri_complete: z.union([verificationUriSchema, z.literal("")]).optional(),
  expires_in: seconds,
  // The installed flow falls back to five seconds for missing/non-positive/malformed intervals.
  interval: z.unknown().optional(),
});
const pollErrorSchema = z.object({ error: nonempty, interval: z.unknown().optional() });
const completionSchema = z.object({
  code: nonempty,
  verifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/),
  state: z.string().regex(/^[^#\s]+$/),
});

/** Copy-code PKCE: only the challenge, never the verifier, appears in the browser URL. */
export async function startAnthropicLogin(): Promise<AnthropicLogin> {
  const verifier = randomUrlSafe();
  const state = randomUrlSafe();
  const challenge = base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  const params = new URLSearchParams({
    code: "true",
    client_id: ANTHROPIC_CLIENT_ID,
    response_type: "code",
    redirect_uri: ANTHROPIC_REDIRECT_URI,
    scope: ANTHROPIC_SCOPES,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
  });
  return { authorizeUrl: `https://claude.ai/oauth/authorize?${params}`, verifier, state };
}

/** Accept only Anthropic's pasted code#state, bound to the stored login state. */
export async function completeAnthropicLogin(
  input: { code: string; verifier: string; state: string },
  fetcher: typeof fetch,
  now: number,
): Promise<ProviderOAuthGrant> {
  const login = parse(completionSchema, input);
  const pasted = /^([^#\s]+)#([^#\s]+)$/.exec(login.code.trim());
  if (!pasted || pasted[2] !== login.state) throw new Error("Anthropic sign-in code or state is invalid");
  const response = await post(ANTHROPIC_TOKEN_URL, {
    grant_type: "authorization_code",
    client_id: ANTHROPIC_CLIENT_ID,
    code: pasted[1],
    state: login.state,
    redirect_uri: ANTHROPIC_REDIRECT_URI,
    code_verifier: login.verifier,
  }, "json", fetcher);
  requireSuccess(response);
  return grantFromResponse("anthropic", response.body, now);
}

export async function refreshProviderGrant(grant: ProviderOAuthGrant, fetcher: typeof fetch, now: number): Promise<ProviderOAuthGrant> {
  const fields = { grant_type: "refresh_token", refresh_token: parse(nonempty, grant.refreshToken) };
  let response: ProviderResponse;
  switch (grant.kind) {
    case "anthropic":
      response = await post(ANTHROPIC_TOKEN_URL, { ...fields, client_id: ANTHROPIC_CLIENT_ID }, "json", fetcher);
      break;
    case "xai":
      response = await post(XAI_TOKEN_URL, { ...fields, client_id: XAI_CLIENT_ID }, "form", fetcher);
      break;
    default:
      throw new Error("Unsupported OAuth provider");
  }
  requireSuccess(response);
  return grantFromResponse(grant.kind, response.body, now, grant);
}

export async function startXaiLogin(fetcher: typeof fetch): Promise<XaiLogin> {
  const response = await post("https://auth.x.ai/oauth2/device/code", {
    client_id: XAI_CLIENT_ID,
    scope: XAI_SCOPES,
    referrer: "pi",
  }, "form", fetcher);
  requireSuccess(response);
  const device = parse(deviceSchema, response.body);
  return {
    deviceCode: device.device_code,
    userCode: device.user_code,
    verificationUrl: device.verification_uri_complete || device.verification_uri,
    intervalMs: intervalMs(device.interval) ?? 5000,
    expiresInMs: device.expires_in * 1000,
  };
}

/** One poll only. The caller owns the expiry deadline and waits/increases delay on slowDown. */
export async function pollXaiLogin(deviceCode: string, fetcher: typeof fetch, now: number): Promise<XaiLoginResult> {
  const response = await post(XAI_TOKEN_URL, {
    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    client_id: XAI_CLIENT_ID,
    device_code: parse(nonempty, deviceCode),
  }, "form", fetcher);
  if (response.ok) return { status: "connected", grant: grantFromResponse("xai", response.body, now) };
  // Never treat redirects or server failures as a recoverable device authorization result.
  if (response.status < 400 || response.status >= 500) requireSuccess(response);
  const error = parse(pollErrorSchema, response.body);
  switch (error.error) {
    case "authorization_pending": return { status: "pending" };
    case "slow_down": {
      const delay = intervalMs(error.interval);
      return delay === undefined ? { status: "slowDown" } : { status: "slowDown", intervalMs: delay };
    }
    case "access_denied":
    case "authorization_denied": throw new Error("xAI device authorization was denied");
    case "expired_token": throw new Error("xAI device code expired");
    default: throw new Error("Provider OAuth request failed");
  }
}

function grantFromResponse(
  kind: ProviderOAuthGrant["kind"],
  body: unknown,
  now: number,
  previous?: ProviderOAuthGrant,
): ProviderOAuthGrant {
  const token = parse(kind === "anthropic" ? anthropicTokenSchema : xaiTokenSchema, body);
  const refreshToken = token.refresh_token ?? previous?.refreshToken;
  if (!refreshToken) throw new Error("Provider OAuth returned no refresh token");
  const expiresAt = now + token.expires_in * 1000;
  if (!Number.isFinite(now) || !Number.isSafeInteger(Math.ceil(expiresAt))) throw new Error("Provider OAuth returned an invalid expiry");
  // Anthropic's installed SDK and xAI both retain an unrotated refresh token.
  return {
    kind,
    accessToken: token.access_token,
    refreshToken,
    expiresAt,
    ...(previous?.accountLabel === undefined ? {} : { accountLabel: previous.accountLabel }),
  };
}

type ProviderResponse = { ok: boolean; status: number; body: unknown };

async function post(url: string, fields: Record<string, string>, encoding: "json" | "form", fetcher: typeof fetch): Promise<ProviderResponse> {
  try {
    const response = await fetcher(url, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": encoding === "json" ? "application/json" : "application/x-www-form-urlencoded",
      },
      body: encoding === "json" ? JSON.stringify(fields) : new URLSearchParams(fields),
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return { ok: response.ok, status: response.status, body: await response.json() };
  } catch {
    // Fetch, JSON parsers and provider bodies may contain credentials. Do not attach a cause.
    throw new Error("Provider OAuth request failed");
  }
}

function requireSuccess(response: ProviderResponse): void {
  if (!response.ok) throw new Error("Provider OAuth request failed");
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new Error("Provider OAuth returned an invalid response");
  return result.data;
}

function intervalMs(value: unknown): number | undefined {
  const parsed = seconds.safeParse(value);
  return parsed.success ? parsed.data * 1000 : undefined;
}

function randomUrlSafe(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
