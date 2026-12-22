import { discoverOAuthServerInfo, exchangeAuthorization, refreshAuthorization, registerClient } from "@modelcontextprotocol/sdk/client/auth.js";
import type { AuthorizationServerMetadata, OAuthClientInformation, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { pkceVerifier } from "@axo/apps";

/**
 * OAuth 2.1 client for the account's single first-class `mcpfs` connection (RFD0104).
 *
 * Uses RFC 9728 protected-resource discovery, RFC 8414 authorization-server discovery,
 * RFC 7591 dynamic client registration with `grant_types_supported` intersection, and PKCE S256.
 * Dedicated callback path keeps `mcpfs` completely isolated from legacy `/api/v1/connections/oauth/*`.
 */

export const MCPFS_START_PATH = "/api/v1/account/mcpfs/oauth/start";
export const MCPFS_CALLBACK_PATH = "/api/v1/account/mcpfs/oauth/callback";
export const MCPFS_CALLBACK_URL = `https://axo.leostera.dev${MCPFS_CALLBACK_PATH}`;
export const MCPFS_SETTINGS_URL = "https://axo.leostera.dev/app/settings/integrations";
const AXO_HOST = "axo.leostera.dev";
const OAUTH_TIMEOUT_MS = 15_000;

export type McpfsDiscovery = {
  resource: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint: string | null;
  scopes: string[];
  authMethods?: string[];
  grantTypesSupported?: string[];
};

export type McpfsClientCredentials = {
  clientId: string;
  clientSecret: string | null;
};

export type McpfsGrant = {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number | null;
};

export class McpfsOAuthError extends Error {}

/** The authorization server rejected the code or refresh token (HTTP 4xx). */
export class McpfsGrantRefused extends McpfsOAuthError {}

/** Validation error for a user-supplied mcpfs URL. */
export class McpfsEndpointError extends Error {}

export type NormalizedMcpfsEndpoint = {
  endpointUrl: string;
  dashboardUrl: string;
};

/**
 * Validates and normalizes a user-supplied `mcpfs` URL.
 * Rejects non-HTTPS, credentials, private/loopback/metadata hosts, and Axo's own origin.
 */
export function normalizeMcpfsEndpoint(rawUrl: string): NormalizedMcpfsEndpoint {
  const trimmed = rawUrl.trim();
  if (!trimmed) throw new McpfsEndpointError("Enter your mcpfs URL (for example https://<handle>.mcpfs.xyz/mcp).");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new McpfsEndpointError("Enter a valid https:// mcpfs URL.");
  }
  if (url.protocol !== "https:") {
    throw new McpfsEndpointError("mcpfs URL must use https://.");
  }
  if (url.username || url.password) {
    throw new McpfsEndpointError("mcpfs URL must not contain embedded credentials.");
  }
  const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!hostname || isForbiddenHost(hostname)) {
    throw new McpfsEndpointError("mcpfs URL must point to a public external host.");
  }
  if (hostname === AXO_HOST) {
    throw new McpfsEndpointError("Cannot connect Axo's own origin as your mcpfs server.");
  }
  const cleanPath = url.pathname === "/" || url.pathname === ""
    ? "/mcp"
    : url.pathname.replace(/\/+$/, "");
  const normalized = new URL(url.origin);
  normalized.pathname = cleanPath;
  return {
    endpointUrl: normalized.toString(),
    dashboardUrl: `${url.origin}/mcp_servers`,
  };
}

function isForbiddenHost(hostname: string): boolean {
  if (
    hostname === "localhost"
    || hostname.endsWith(".localhost")
    || hostname.endsWith(".local")
    || hostname.endsWith(".internal")
    || hostname === "metadata.google.internal"
  ) {
    return true;
  }
  // Reject IPv6 literals that are loopback, unspecified, link-local, or unique-local.
  const unwrapped = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  if (unwrapped.includes(":")) {
    const lower = unwrapped.toLowerCase();
    if (
      lower === "::1"
      || lower === "::"
      || lower.startsWith("fe80:")
      || lower.startsWith("fc")
      || lower.startsWith("fd")
      || lower.startsWith("::ffff:")
    ) {
      return true;
    }
    return false;
  }
  // Reject private/loopback/link-local/unspecified IPv4 literals.
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(unwrapped);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (
      a === 0
      || a === 10
      || a === 127
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 100 && b >= 64 && b <= 127)
    ) {
      return true;
    }
  }
  return false;
}

export async function discoverMcpfsOAuth(
  endpointUrl: string,
  wwwAuthenticate: string | null,
  fetcher: typeof fetch = fetch,
): Promise<McpfsDiscovery> {
  const hinted = /resource_metadata="([^"]+)"/.exec(wwwAuthenticate ?? "")?.[1];
  let info: Awaited<ReturnType<typeof discoverOAuthServerInfo>>;
  try {
    info = await discoverOAuthServerInfo(endpointUrl, {
      resourceMetadataUrl: hinted ? new URL(hinted, endpointUrl) : undefined,
      fetchFn: timed(fetcher),
    });
  } catch (error) {
    throw new McpfsOAuthError(`could not read mcpfs OAuth metadata: ${message(error)}`);
  }
  const server = info.authorizationServerMetadata;
  if (!server) {
    throw new McpfsOAuthError("mcpfs asks for sign-in but publishes no OAuth authorization server metadata");
  }
  if (server.code_challenge_methods_supported && !server.code_challenge_methods_supported.includes("S256")) {
    throw new McpfsOAuthError("mcpfs OAuth server does not support PKCE (S256)");
  }
  return {
    resource: info.resourceMetadata?.resource ?? endpointUrl,
    authorizationEndpoint: server.authorization_endpoint,
    tokenEndpoint: server.token_endpoint,
    registrationEndpoint: server.registration_endpoint ?? null,
    scopes: info.resourceMetadata?.scopes_supported ?? server.scopes_supported ?? [],
    ...(server.token_endpoint_auth_methods_supported ? { authMethods: server.token_endpoint_auth_methods_supported } : {}),
    ...(server.grant_types_supported ? { grantTypesSupported: server.grant_types_supported } : {}),
  };
}

/**
 * Intersects `["authorization_code", "refresh_token"]` with the server's `grant_types_supported`.
 * If `grant_types_supported` is omitted, requests both and lets `registerMcpfsClient` fall back
 * to `["authorization_code"]` if the server rejects `refresh_token`.
 */
export function mcpfsRegistrationGrantTypes(discovery: Pick<McpfsDiscovery, "grantTypesSupported">): string[] {
  const advertised = discovery.grantTypesSupported;
  if (!advertised?.length) return ["authorization_code", "refresh_token"];
  const supported = ["authorization_code", "refresh_token"].filter((grant) => advertised.includes(grant));
  return supported.length ? supported : ["authorization_code"];
}

export async function registerMcpfsClient(
  discovery: McpfsDiscovery,
  fetcher: typeof fetch = fetch,
): Promise<McpfsClientCredentials> {
  if (!discovery.registrationEndpoint) {
    throw new McpfsOAuthError("this mcpfs server does not advertise dynamic client registration (RFC 7591)");
  }
  const requested = mcpfsRegistrationGrantTypes(discovery);
  const attempt = async (grantTypes: string[]): Promise<McpfsClientCredentials> => {
    const client = await registerClient(issuerOf(discovery), {
      metadata: metadataOf(discovery),
      clientMetadata: {
        client_name: "Axo",
        redirect_uris: [MCPFS_CALLBACK_URL],
        grant_types: grantTypes,
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      fetchFn: timed(fetcher),
    });
    return { clientId: client.client_id, clientSecret: client.client_secret ?? null };
  };
  try {
    return await attempt(requested);
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    const shouldFallback = !discovery.grantTypesSupported?.length
      && requested.includes("refresh_token")
      && /invalid_client_metadata|grant_type|refresh_token/i.test(text);
    if (shouldFallback) {
      try {
        return await attempt(["authorization_code"]);
      } catch (retryError) {
        throw new McpfsOAuthError(`mcpfs client registration failed: ${message(retryError)}`);
      }
    }
    throw new McpfsOAuthError(`mcpfs client registration failed: ${message(error)}`);
  }
}

export function createMcpfsPkceVerifier(): string {
  return pkceVerifier();
}

export function mcpfsAuthorizationUrl(
  discovery: McpfsDiscovery,
  client: McpfsClientCredentials,
  challenge: string,
  state: string,
): string {
  const url = new URL(discovery.authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", client.clientId);
  url.searchParams.set("redirect_uri", MCPFS_CALLBACK_URL);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", state);
  url.searchParams.set("resource", discovery.resource);
  if (discovery.scopes.length) url.searchParams.set("scope", discovery.scopes.join(" "));
  return url.toString();
}

export async function redeemMcpfsCode(
  discovery: McpfsDiscovery,
  client: McpfsClientCredentials,
  code: string,
  verifier: string,
  fetcher: typeof fetch = fetch,
  now = Date.now(),
): Promise<McpfsGrant> {
  return requestToken(fetcher, now, null, (fetchFn) =>
    exchangeAuthorization(issuerOf(discovery), {
      metadata: metadataOf(discovery),
      clientInformation: clientOf(client),
      authorizationCode: code,
      codeVerifier: verifier,
      redirectUri: MCPFS_CALLBACK_URL,
      resource: new URL(discovery.resource),
      fetchFn,
    }),
  );
}

export async function refreshMcpfsGrant(
  discovery: McpfsDiscovery,
  client: McpfsClientCredentials,
  refreshToken: string,
  fetcher: typeof fetch = fetch,
  now = Date.now(),
): Promise<McpfsGrant> {
  return requestToken(fetcher, now, refreshToken, (fetchFn) =>
    refreshAuthorization(issuerOf(discovery), {
      metadata: metadataOf(discovery),
      clientInformation: clientOf(client),
      refreshToken,
      resource: new URL(discovery.resource),
      fetchFn,
    }),
  );
}

async function requestToken(
  fetcher: typeof fetch,
  now: number,
  previousRefresh: string | null,
  request: (fetchFn: typeof fetch) => Promise<OAuthTokens>,
): Promise<McpfsGrant> {
  let status = 0;
  let answered = false;
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await timed(fetcher)(input, init);
    answered = true;
    status = response.status;
    return response;
  }) as typeof fetch;
  let tokens: OAuthTokens;
  try {
    tokens = await request(fetchFn);
  } catch (error) {
    if (!answered) throw error;
    if (status >= 400 && status < 500) {
      throw new McpfsGrantRefused(`mcpfs refused the OAuth token request: HTTP ${status}`);
    }
    throw new McpfsOAuthError(
      status >= 500 ? `mcpfs OAuth token endpoint failed: HTTP ${status}` : `mcpfs returned an invalid token response: ${message(error)}`,
    );
  }
  return {
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token || previousRefresh,
    expiresAt: tokens.expires_in ? now + tokens.expires_in * 1000 : null,
  };
}

function metadataOf(discovery: McpfsDiscovery): AuthorizationServerMetadata {
  return {
    issuer: issuerOf(discovery),
    authorization_endpoint: discovery.authorizationEndpoint,
    token_endpoint: discovery.tokenEndpoint,
    response_types_supported: ["code"],
    ...(discovery.registrationEndpoint ? { registration_endpoint: discovery.registrationEndpoint } : {}),
    ...(discovery.authMethods ? { token_endpoint_auth_methods_supported: discovery.authMethods } : {}),
    ...(discovery.grantTypesSupported ? { grant_types_supported: discovery.grantTypesSupported } : {}),
  };
}

function issuerOf(discovery: McpfsDiscovery): string {
  return new URL(discovery.tokenEndpoint).origin;
}

function clientOf(client: McpfsClientCredentials): OAuthClientInformation {
  return { client_id: client.clientId, ...(client.clientSecret ? { client_secret: client.clientSecret } : {}) };
}

function timed(fetcher: typeof fetch): typeof fetch {
  return ((input: RequestInfo | URL, init?: RequestInit) =>
    fetcher(input, { ...init, redirect: "manual", signal: AbortSignal.timeout(OAUTH_TIMEOUT_MS) })) as typeof fetch;
}

function message(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 200);
}
