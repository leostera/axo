import { z } from "zod";
import {
  json,
  requireAccount,
  type AuthExports,
} from "./account-access";
import { APP_ORIGIN, parseAuthConfiguration, type AuthConfiguration, type AuthEnvironment } from "./config";
import { constantTimeEqual, randomToken, sha256 } from "./crypto";
import { attempt, requestSource } from "./rate-limit";
import {
  clearCookie,
  cookieValue,
  formatSessionToken,
  newSessionToken,
  SESSION_LIFETIME_MS,
  sessionDigest,
  setCookie,
} from "./session";

const OAUTH_NEXT_COOKIE = "__Host-axo_oauth_next";
const OAUTH_CSRF_COOKIE = "__Host-axo_oauth_csrf";
const NEXT_LIFETIME_MS = 10 * 60_000;
const CONSENT_LIFETIME_MS = 10 * 60_000;
const AUTH_CODE_LIFETIME_MS = 5 * 60_000;
const BODY_LIMIT_BYTES = 16_384;
const DEFAULT_SCOPE = "agents:manage";
const OWNED_ONLY_SCOPE = "agents:own";
const SUPPORTED_SCOPES = [DEFAULT_SCOPE, OWNED_ONLY_SCOPE] as const;

function normalizeRequestedScope(raw: string | null | undefined): string {
  const tokens = (raw ?? "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.includes(OWNED_ONLY_SCOPE) && !tokens.includes(DEFAULT_SCOPE)) {
    return OWNED_ONLY_SCOPE;
  }
  return DEFAULT_SCOPE;
}

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id",
  "Access-Control-Max-Age": "600",
};

const PRIVATE_NO_STORE: Record<string, string> = {
  "Cache-Control": "private, no-store",
  Pragma: "no-cache",
};

const registeredClientSchema = z.object({
  v: z.literal(1),
  id: z.string().min(8).max(64),
  name: z.string().min(1).max(120),
  redirectUris: z.array(z.string().min(1).max(2048)).min(1).max(16),
});
type RegisteredClient = z.infer<typeof registeredClientSchema>;

const consentStateSchema = z.object({
  v: z.literal(1),
  accountId: z.string().uuid(),
  clientId: z.string().min(1).max(4096),
  clientName: z.string().min(1).max(120),
  redirectUri: z.string().min(1).max(2048),
  codeChallenge: z.string().regex(/^[A-Za-z0-9_-]{43,128}$/),
  state: z.string().max(2048).nullable(),
  scope: z.string().max(256),
  nonce: z.string().min(16).max(64),
  expiresAt: z.number().int(),
});
type ConsentState = z.infer<typeof consentStateSchema>;

const nextCookieSchema = z.object({
  v: z.literal(1),
  path: z.string().min(1).max(4096),
  expiresAt: z.number().int(),
});

const registerInputSchema = z.object({
  client_name: z.string().trim().min(1).max(120).optional(),
  redirect_uris: z.array(z.string().trim().min(1).max(2048)).min(1).max(16),
  grant_types: z.array(z.string()).optional(),
  response_types: z.array(z.string()).optional(),
  token_endpoint_auth_method: z.string().optional(),
  scope: z.string().max(256).optional(),
});

export function oauthCorsPreflight(): Response {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

/** RFC 9728 OAuth 2.0 Protected Resource Metadata for MCP OAuth discovery. */
export function serveOAuthProtectedResource(request: Request): Response {
  if (request.method === "OPTIONS") return oauthCorsPreflight();
  if (request.method !== "GET") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: { ...CORS_HEADERS, Allow: "GET, OPTIONS" },
    });
  }
  const url = new URL(request.url);
  const prefix = "/.well-known/oauth-protected-resource";
  const suffix = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : "";
  const resource = suffix && suffix !== "/" ? `${url.origin}${suffix}` : url.origin;
  return Response.json(
    {
      resource,
      authorization_servers: [url.origin],
      bearer_methods_supported: ["header"],
      scopes_supported: [...SUPPORTED_SCOPES],
    },
    {
      headers: {
        ...CORS_HEADERS,
        "Cache-Control": "public, max-age=60",
      },
    },
  );
}

/** RFC 8414 OAuth 2.0 Authorization Server Metadata for MCP OAuth 2.1 clients. */
export function serveOAuthAuthorizationServer(request: Request): Response {
  if (request.method === "OPTIONS") return oauthCorsPreflight();
  if (request.method !== "GET") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: { ...CORS_HEADERS, Allow: "GET, OPTIONS" },
    });
  }
  const origin = new URL(request.url).origin;
  return Response.json(
    {
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code"],
      token_endpoint_auth_methods_supported: ["none"],
      code_challenge_methods_supported: ["S256"],
      scopes_supported: [...SUPPORTED_SCOPES],
    },
    {
      headers: {
        ...CORS_HEADERS,
        "Cache-Control": "public, max-age=60",
      },
    },
  );
}

/**
 * Reads and validates the post-login OAuth return path cookie, if one was set before
 * redirecting an unauthenticated browser from `/oauth/authorize` to Cloudflare login.
 */
export async function consumeOAuthReturnPath(
  request: Request,
  config: AuthConfiguration,
): Promise<{ path: string; clearHeader: string } | null> {
  const raw = cookieValue(request.headers.get("Cookie"), OAUTH_NEXT_COOKIE);
  if (!raw) return null;
  const opened = await config.keys.unseal("mcp-oauth-next", raw);
  const parsed = nextCookieSchema.safeParse(opened);
  if (!parsed.success || parsed.data.expiresAt <= Date.now()) return null;
  if (!parsed.data.path.startsWith("/oauth/authorize?")) return null;
  return {
    path: parsed.data.path,
    clearHeader: clearCookie(OAUTH_NEXT_COOKIE),
  };
}

/** `POST /oauth/register`: RFC 7591 Dynamic Client Registration (stateless sealed client_id). */
export async function registerOAuthClient(
  request: Request,
  env: AuthEnvironment,
  exports: AuthExports,
): Promise<Response> {
  if (request.method === "OPTIONS") return oauthCorsPreflight();
  if (request.method !== "POST") {
    return oauthJson({ error: "invalid_request", error_description: "Use POST" }, 405, { Allow: "POST, OPTIONS" });
  }
  const config = parseAuthConfiguration(env);
  if (!config) return oauthJson({ error: "server_error", error_description: "Auth is unavailable" }, 503);

  const limited = await throttle(request, config, exports, "mcp-oauth-register", 30);
  if (limited) return limited;

  const rawBody = await readBoundedText(request);
  if (rawBody === null) {
    return oauthJson({ error: "invalid_client_metadata", error_description: "Request body too large" }, 400);
  }
  const parsedJson = safeJson(rawBody);
  const parsed = registerInputSchema.safeParse(parsedJson);
  if (!parsed.success) {
    return oauthJson({ error: "invalid_client_metadata", error_description: "Invalid client metadata" }, 400);
  }

  for (const uri of parsed.data.redirect_uris) {
    if (!isAllowedRedirectUri(uri)) {
      return oauthJson(
        { error: "invalid_redirect_uri", error_description: `Disallowed redirect_uri: ${uri}` },
        400,
      );
    }
  }

  const clientName = parsed.data.client_name || "MCP Client";
  const payload: RegisteredClient = {
    v: 1,
    id: randomToken(16),
    name: clientName,
    redirectUris: parsed.data.redirect_uris,
  };
  const clientId = await config.keys.seal("mcp-oauth-client", payload);

  return oauthJson(
    {
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: clientName,
      redirect_uris: parsed.data.redirect_uris,
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: DEFAULT_SCOPE,
    },
    201,
  );
}

/** `GET /oauth/authorize` and `POST /oauth/authorize`: OAuth 2.1 PKCE consent flow. */
export async function serveOAuthAuthorize(
  request: Request,
  env: AuthEnvironment,
  exports: AuthExports,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: { ...PRIVATE_NO_STORE, Allow: "GET, POST" },
    });
  }
  const config = parseAuthConfiguration(env);
  if (!config || !exports.AxoAccountManager) {
    return htmlResponse(errorPage("Sign-in unavailable", "Axo authentication is currently unavailable."), 503);
  }

  if (request.method === "POST") {
    return handleAuthorizeDecision(request, env, exports, config);
  }

  const url = new URL(request.url);
  const responseType = url.searchParams.get("response_type");
  const clientId = url.searchParams.get("client_id");
  const redirectUri = url.searchParams.get("redirect_uri");
  const codeChallenge = url.searchParams.get("code_challenge");
  const codeChallengeMethod = url.searchParams.get("code_challenge_method");
  const state = url.searchParams.get("state");
  const scope = normalizeRequestedScope(url.searchParams.get("scope"));
  const resource = url.searchParams.get("resource");

  if (!clientId || !redirectUri) {
    return htmlResponse(errorPage("Invalid request", "Missing client_id or redirect_uri."), 400);
  }

  const client = await openClient(config, clientId);
  if (!client || !client.redirectUris.includes(redirectUri)) {
    return htmlResponse(errorPage("Unknown client", "The requesting application or redirect URI is not registered."), 400);
  }

  if (responseType !== "code") {
    return redirectWithError(redirectUri, "unsupported_response_type", "Only response_type=code is supported.", state);
  }
  if (!codeChallenge || !/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge) || codeChallengeMethod !== "S256") {
    return redirectWithError(redirectUri, "invalid_request", "PKCE S256 code_challenge is required.", state);
  }
  if (resource !== null && !isAllowedResource(resource, url.origin)) {
    return redirectWithError(redirectUri, "invalid_target", "Requested resource does not match this server.", state);
  }

  const caller = await requireAccount(request, env, exports, "read");
  if (caller instanceof Response) {
    if (caller.status === 401) {
      const returnPath = `${url.pathname}${url.search}`;
      const sealedNext = await config.keys.seal("mcp-oauth-next", {
        v: 1,
        path: returnPath,
        expiresAt: Date.now() + NEXT_LIFETIME_MS,
      });
      // Render a first-party sign-in prompt instead of chaining automatic cross-site 302s
      // into Cloudflare's OAuth server (browsers can drop Ory Hydra's CSRF cookie on bounce chains).
      return htmlResponse(
        signInPage({
          clientName: client.name,
          signInUrl: "/api/auth/cloudflare/start",
        }),
        200,
        [setCookie(OAUTH_NEXT_COOKIE, sealedNext, NEXT_LIFETIME_MS / 1000)],
      );
    }
    return caller;
  }

  const nonce = randomToken(16);
  const consentPayload: ConsentState = {
    v: 1,
    accountId: caller.accountId,
    clientId,
    clientName: client.name,
    redirectUri,
    codeChallenge,
    state,
    scope,
    nonce,
    expiresAt: Date.now() + CONSENT_LIFETIME_MS,
  };
  const sealedConsent = await config.keys.seal("mcp-oauth-consent", consentPayload);
  const accountLabel = caller.profile.email || caller.profile.name || caller.accountId;

  return htmlResponse(
    consentPage({
      clientName: client.name,
      accountLabel,
      scope,
      redirectOrigin: describeRedirectTarget(redirectUri),
      consentToken: sealedConsent,
    }),
    200,
    [setCookie(OAUTH_CSRF_COOKIE, nonce, CONSENT_LIFETIME_MS / 1000)],
  );
}

async function handleAuthorizeDecision(
  request: Request,
  env: AuthEnvironment,
  exports: AuthExports,
  config: AuthConfiguration,
): Promise<Response> {
  const caller = await requireAccount(request, env, exports, "read");
  if (caller instanceof Response) {
    return htmlResponse(errorPage("Session expired", "Please start the connection again from your MCP client."), 401, [
      clearCookie(OAUTH_CSRF_COOKIE),
    ]);
  }

  const rawBody = await readBoundedText(request);
  if (rawBody === null) {
    return htmlResponse(errorPage("Invalid request", "Request body too large."), 400, [clearCookie(OAUTH_CSRF_COOKIE)]);
  }
  const params = new URLSearchParams(rawBody);
  const token = params.get("consent");
  const decision = params.get("decision");
  const csrfCookie = cookieValue(request.headers.get("Cookie"), OAUTH_CSRF_COOKIE);

  if (!token || !csrfCookie) {
    return htmlResponse(errorPage("Expired request", "Authorization request expired or missing cookie."), 400, [
      clearCookie(OAUTH_CSRF_COOKIE),
    ]);
  }
  const opened = await config.keys.unseal("mcp-oauth-consent", token);
  const parsed = consentStateSchema.safeParse(opened);
  if (
    !parsed.success ||
    parsed.data.expiresAt <= Date.now() ||
    parsed.data.accountId !== caller.accountId ||
    !constantTimeEqual(parsed.data.nonce, csrfCookie)
  ) {
    return htmlResponse(errorPage("Invalid request", "Authorization confirmation failed validation."), 400, [
      clearCookie(OAUTH_CSRF_COOKIE),
    ]);
  }

  const consent = parsed.data;
  const clearHeaders = [clearCookie(OAUTH_CSRF_COOKIE)];

  if (decision !== "approve") {
    return redirectWithError(consent.redirectUri, "access_denied", "The person denied access.", consent.state, clearHeaders);
  }

  const account = exports.AxoAccountManager!.getByName(caller.accountId);
  const grantedScope = normalizeRequestedScope(consent.scope);
  const rawCode =
    grantedScope === OWNED_ONLY_SCOPE
      ? `${caller.accountId}.own.${randomToken(32)}`
      : `${caller.accountId}.${randomToken(32)}`;
  const binding = await codeBinding(consent.codeChallenge, consent.redirectUri, consent.clientId, grantedScope);
  const now = Date.now();
  await account.createLoginCode(
    caller.accountId,
    await config.keys.hash("mcp-oauth-code", rawCode),
    binding,
    now,
    now + AUTH_CODE_LIFETIME_MS,
    caller.profile,
  );

  const destination = new URL(consent.redirectUri);
  destination.searchParams.set("code", rawCode);
  if (consent.state !== null) destination.searchParams.set("state", consent.state);

  const headers = new Headers({
    ...PRIVATE_NO_STORE,
    Location: destination.toString(),
  });
  for (const cookie of clearHeaders) headers.append("Set-Cookie", cookie);
  return new Response(null, { status: 302, headers });
}

/** `POST /oauth/token`: RFC 6749 + PKCE S256 authorization_code token exchange. */
export async function exchangeOAuthToken(
  request: Request,
  env: AuthEnvironment,
  exports: AuthExports,
): Promise<Response> {
  if (request.method === "OPTIONS") return oauthCorsPreflight();
  if (request.method !== "POST") {
    return oauthJson({ error: "invalid_request", error_description: "Use POST" }, 405, { Allow: "POST, OPTIONS" });
  }
  const config = parseAuthConfiguration(env);
  if (!config || !exports.AxoAccountManager) {
    return oauthJson({ error: "server_error", error_description: "Auth is unavailable" }, 503);
  }
  const limited = await throttle(request, config, exports, "mcp-oauth-token", 30);
  if (limited) return limited;

  const rawBody = await readBoundedText(request);
  if (rawBody === null) {
    return oauthJson({ error: "invalid_request", error_description: "Request body too large" }, 400);
  }

  const fields = parseTokenRequestFields(request.headers.get("Content-Type"), rawBody);
  if (!fields) {
    return oauthJson({ error: "invalid_request", error_description: "Malformed token request body" }, 400);
  }

  const grantType = fields.grant_type;
  const code = fields.code;
  const redirectUri = fields.redirect_uri;
  const codeVerifier = fields.code_verifier;
  const clientId = fields.client_id ?? parseBasicClientId(request.headers.get("Authorization"));

  if (grantType !== "authorization_code") {
    return oauthJson({ error: "unsupported_grant_type", error_description: "Only authorization_code is supported" }, 400);
  }
  if (!code || !redirectUri || !clientId || !codeVerifier || !/^[A-Za-z0-9._~-]{43,128}$/.test(codeVerifier)) {
    return oauthJson({ error: "invalid_request", error_description: "Missing or invalid token parameters" }, 400);
  }

  const client = await openClient(config, clientId);
  if (!client || !client.redirectUris.includes(redirectUri)) {
    return oauthJson({ error: "invalid_client", error_description: "Unknown client_id or redirect_uri" }, 401);
  }

  const codeParts = code.split(".");
  const accountId = codeParts[0];
  let grantedScope = DEFAULT_SCOPE;
  if (codeParts.length === 2) {
    grantedScope = DEFAULT_SCOPE;
  } else if (codeParts.length === 3 && codeParts[1] === "own") {
    grantedScope = OWNED_ONLY_SCOPE;
  } else {
    return oauthJson({ error: "invalid_grant", error_description: "Invalid authorization code" }, 400);
  }
  if (!z.uuid().safeParse(accountId).success) {
    return oauthJson({ error: "invalid_grant", error_description: "Invalid authorization code" }, 400);
  }

  try {
    const account = exports.AxoAccountManager.getByName(accountId!);
    const computedChallenge = await sha256(codeVerifier);
    const binding = await codeBinding(computedChallenge, redirectUri, clientId, grantedScope);
    const profile = await account.redeemLoginCode(
      await config.keys.hashes("mcp-oauth-code", code),
      binding,
      Date.now(),
    );
    if (!profile) {
      return oauthJson({ error: "invalid_grant", error_description: "Code invalid, expired, or already used" }, 400);
    }

    const token = newSessionToken(accountId!);
    const now = Date.now();
    const expiresAt = now + SESSION_LIFETIME_MS.native;
    await account.establishSession(
      accountId!,
      await sessionDigest(config.keys, token),
      "native",
      now,
      expiresAt,
      profile,
      grantedScope === OWNED_ONLY_SCOPE ? OWNED_ONLY_SCOPE : null,
    );

    return oauthJson(
      {
        access_token: formatSessionToken(token),
        token_type: "Bearer",
        expires_in: Math.floor(SESSION_LIFETIME_MS.native / 1000),
        scope: grantedScope,
      },
      200,
    );
  } catch {
    return oauthJson({ error: "server_error", error_description: "Token exchange failed" }, 503);
  }
}

async function openClient(config: AuthConfiguration, clientId: string): Promise<RegisteredClient | null> {
  const opened = await config.keys.unseal("mcp-oauth-client", clientId);
  const parsed = registeredClientSchema.safeParse(opened);
  return parsed.success ? parsed.data : null;
}

async function codeBinding(
  codeChallenge: string,
  redirectUri: string,
  clientId: string,
  scope: string,
): Promise<string> {
  return sha256(JSON.stringify({ c: codeChallenge, r: redirectUri, k: clientId, s: scope }));
}

function isAllowedRedirectUri(raw: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.hash) return false;
  if (parsed.protocol === "https:") return Boolean(parsed.hostname);
  if (parsed.protocol === "http:") {
    return parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]";
  }
  // Custom native app URI schemes (e.g. mcpfs://, cursor://, claude://); block dangerous schemes.
  const scheme = parsed.protocol.slice(0, -1).toLowerCase();
  if (["javascript", "data", "vbscript", "file", "blob", "about"].includes(scheme)) return false;
  return /^[a-z][a-z0-9+.-]*$/.test(scheme);
}

function isAllowedResource(raw: string, origin: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.origin === origin || parsed.origin === APP_ORIGIN;
  } catch {
    return false;
  }
}

function parseTokenRequestFields(
  contentType: string | null,
  body: string,
): Record<string, string | undefined> | null {
  const ct = (contentType ?? "").toLowerCase();
  if (ct.includes("application/json")) {
    const parsed = safeJson(body);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const out: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  }
  const params = new URLSearchParams(body);
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of params.entries()) out[k] = v;
  return out;
}

function parseBasicClientId(authHeader: string | null): string | undefined {
  if (!authHeader) return undefined;
  const match = /^Basic\s+(\S+)$/i.exec(authHeader);
  if (!match) return undefined;
  try {
    const decoded = atob(match[1]!);
    const sep = decoded.indexOf(":");
    const id = sep >= 0 ? decoded.slice(0, sep) : decoded;
    return decodeURIComponent(id) || undefined;
  } catch {
    return undefined;
  }
}

function describeRedirectTarget(raw: string): string {
  try {
    const parsed = new URL(raw);
    return parsed.origin !== "null" ? parsed.origin : `${parsed.protocol}//${parsed.host}`;
  } catch {
    return raw;
  }
}

function redirectWithError(
  redirectUri: string,
  error: string,
  description: string,
  state: string | null,
  cookies: string[] = [],
): Response {
  const destination = new URL(redirectUri);
  destination.searchParams.set("error", error);
  destination.searchParams.set("error_description", description);
  if (state !== null) destination.searchParams.set("state", state);
  const headers = new Headers({
    ...PRIVATE_NO_STORE,
    Location: destination.toString(),
  });
  for (const cookie of cookies) headers.append("Set-Cookie", cookie);
  return new Response(null, { status: 302, headers });
}

function oauthJson(body: unknown, status: number, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...PRIVATE_NO_STORE,
      ...CORS_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
      ...extra,
    },
  });
}

function htmlResponse(html: string, status: number, cookies: string[] = []): Response {
  const headers = new Headers({
    ...PRIVATE_NO_STORE,
    "Content-Type": "text/html; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    // Do not set `form-action 'self'`: browsers enforce form-action on the 302 redirect target
    // of a form POST, which would block redirecting to the registered OAuth `redirect_uri`.
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
  });
  for (const cookie of cookies) headers.append("Set-Cookie", cookie);
  return new Response(html, { status, headers });
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function consentPage(input: {
  clientName: string;
  accountLabel: string;
  scope: string;
  redirectOrigin: string;
  consentToken: string;
}): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Authorize ${escapeHtml(input.clientName)} — Axo</title>
  <style>
    :root { color-scheme: light dark; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 20px; background: Canvas; color: CanvasText; }
    main { width: 100%; max-width: 440px; border: 1px solid color-mix(in srgb, CanvasText 16%, transparent); border-radius: 14px; padding: 24px; box-sizing: border-box; }
    h1 { margin: 0 0 8px; font-size: 20px; line-height: 1.3; }
    p { margin: 0 0 16px; font-size: 14px; line-height: 1.5; opacity: 0.85; }
    dl { margin: 0 0 20px; padding: 12px 14px; border-radius: 10px; background: color-mix(in srgb, CanvasText 5%, transparent); font-size: 13px; }
    dt { opacity: 0.65; margin-top: 8px; }
    dt:first-child { margin-top: 0; }
    dd { margin: 2px 0 0; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; word-break: break-all; }
    .actions { display: flex; gap: 10px; justify-content: flex-end; }
    button { font: inherit; font-size: 14px; font-weight: 600; padding: 9px 16px; border-radius: 9px; border: 1px solid color-mix(in srgb, CanvasText 20%, transparent); cursor: pointer; }
    .deny { background: transparent; color: CanvasText; }
    .approve { background: #16a34a; color: #fff; border-color: #16a34a; }
  </style>
</head>
<body>
  <main>
    <h1>Connect ${escapeHtml(input.clientName)} to Axo?</h1>
    <p>This client is requesting access to list machines and manage agents across your Axo account.</p>
    <dl>
      <dt>Account</dt>
      <dd>${escapeHtml(input.accountLabel)}</dd>
      <dt>Scope</dt>
      <dd>${escapeHtml(input.scope)}</dd>
      <dt>Callback</dt>
      <dd>${escapeHtml(input.redirectOrigin)}</dd>
    </dl>
    <form method="POST" action="/oauth/authorize" class="actions">
      <input type="hidden" name="consent" value="${escapeHtml(input.consentToken)}" />
      <button type="submit" name="decision" value="deny" class="deny">Deny</button>
      <button type="submit" name="decision" value="approve" class="approve">Approve</button>
    </form>
  </main>
</body>
</html>`;
}

function signInPage(input: { clientName: string; signInUrl: string }): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Sign in to Axo — ${escapeHtml(input.clientName)}</title>
  <style>
    :root { color-scheme: light dark; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 20px; background: Canvas; color: CanvasText; }
    main { width: 100%; max-width: 440px; border: 1px solid color-mix(in srgb, CanvasText 16%, transparent); border-radius: 14px; padding: 24px; box-sizing: border-box; }
    h1 { margin: 0 0 8px; font-size: 20px; line-height: 1.3; }
    p { margin: 0 0 20px; font-size: 14px; line-height: 1.5; opacity: 0.85; }
    a.button { display: inline-block; text-decoration: none; font-size: 14px; font-weight: 600; padding: 10px 18px; border-radius: 9px; background: #16a34a; color: #fff; }
  </style>
</head>
<body>
  <main>
    <h1>Sign in to connect ${escapeHtml(input.clientName)}</h1>
    <p>Sign in to your Axo account in this browser to approve access to your machines and managed agents.</p>
    <a class="button" href="${escapeHtml(input.signInUrl)}">Continue with Cloudflare</a>
  </main>
</body>
</html>`;
}

function errorPage(title: string, message: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)} — Axo</title>
  <style>
    :root { color-scheme: light dark; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 20px; background: Canvas; color: CanvasText; }
    main { width: 100%; max-width: 440px; border: 1px solid color-mix(in srgb, CanvasText 16%, transparent); border-radius: 14px; padding: 24px; }
    h1 { margin: 0 0 8px; font-size: 20px; }
    p { margin: 0; font-size: 14px; line-height: 1.5; opacity: 0.85; }
  </style>
</head>
<body>
  <main>
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
  </main>
</body>
</html>`;
}

async function readBoundedText(request: Request): Promise<string | null> {
  const length = request.headers.get("Content-Length");
  if (length && Number(length) > BODY_LIMIT_BYTES) return null;
  const text = await request.text();
  return new TextEncoder().encode(text).byteLength <= BODY_LIMIT_BYTES ? text : null;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function throttle(
  request: Request,
  config: AuthConfiguration,
  exports: AuthExports,
  bucket: string,
  maximum: number,
): Promise<Response | null> {
  const key = await config.keys.hash("rate", `${bucket}:${requestSource(request)}`);
  const verdict = await attempt(exports, key, Date.now(), maximum);
  if (verdict === "limited") {
    return oauthJson({ error: "temporarily_unavailable", error_description: "Too many requests" }, 429);
  }
  return null;
}

// Re-export so callers know the shared helper exists.
export { json };
