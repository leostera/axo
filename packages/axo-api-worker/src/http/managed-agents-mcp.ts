import { hostIdSchema } from "@axo/protocol/v1";
import { requireAccount, type AuthExports } from "../auth/account-access";
import type { AuthEnvironment } from "../auth/config";
import { hostDOName, type HostCommandOutcome } from "../host-do";

const PRIVATE_HEADERS = {
  "Cache-Control": "private, no-store",
  Pragma: "no-cache",
};

type McpHostStub = {
  mcpCall(input: {
    accountId: string;
    clientId: string;
    frame: unknown;
    deadlineMs: number;
  }): Promise<HostCommandOutcome>;
};

type JsonRpcId = string | number | null;
type JsonRpcRequest = {
  jsonrpc?: string;
  id?: JsonRpcId;
  method?: string;
  params?: Record<string, unknown>;
};

/** RFC 9728 OAuth 2.0 Protected Resource Metadata for MCP OAuth discovery. */
export function serveOAuthProtectedResource(request: Request): Response {
  if (request.method !== "GET") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET" } });
  }
  const origin = new URL(request.url).origin;
  return Response.json(
    {
      resource: origin,
      authorization_servers: [origin],
      bearer_methods_supported: ["header"],
      scopes_supported: ["agents:manage"],
    },
    { headers: { "Cache-Control": "public, max-age=300" } },
  );
}

/** RFC 8414 OAuth 2.0 Authorization Server Metadata pointing at Axo's OAuth endpoints. */
export function serveOAuthAuthorizationServer(request: Request): Response {
  if (request.method !== "GET") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET" } });
  }
  const origin = new URL(request.url).origin;
  return Response.json(
    {
      issuer: origin,
      authorization_endpoint: `${origin}/api/auth/cloudflare/start`,
      token_endpoint: `${origin}/api/auth/token`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code"],
      code_challenge_methods_supported: ["S256"],
    },
    { headers: { "Cache-Control": "public, max-age=300" } },
  );
}

/**
 * Per-host Streamable HTTP MCP endpoint for `dev.leostera.mcp/managed-agents` (RFD0101 Phase 5).
 *
 * Authenticates the caller via OAuth/bearer token (`requireAccount`), verifies the host belongs to
 * the caller's account, and forwards opaque `axo.remote.mcp` JSON-RPC 2.0 frames over the relay
 * to `axod` under `Principal::Remote { account_id, client_id }`. `axod` remains the single source
 * of truth for capabilities, tool schemas, harnesses, and Tasks.
 */
export async function serveHostManagedAgentsMcp(
  request: Request,
  env: AuthEnvironment,
  exports: AuthExports,
  ctx: ExecutionContext,
  rawHostId: string,
): Promise<Response> {
  if (request.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method Not Allowed" }), {
      status: 405,
      headers: {
        ...PRIVATE_HEADERS,
        Allow: "POST",
        "Content-Type": "application/json; charset=utf-8",
      },
    });
  }

  const origin = new URL(request.url).origin;
  const caller = await requireAccount(request, env, exports, "change");
  if (caller instanceof Response) {
    if (caller.status === 401) {
      const headers = new Headers(caller.headers);
      headers.set(
        "WWW-Authenticate",
        `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
      );
      return new Response(caller.body, { status: 401, headers });
    }
    return caller;
  }

  const hostId = hostIdSchema.safeParse(rawHostId);
  if (!hostId.success) {
    return jsonResponse({ error: "Invalid host" }, 400);
  }

  // Verify the target host belongs to the authenticated account before addressing its HostDO.
  let ownsHost = false;
  try {
    const manager = exports.AxoAccountManager?.getByName(caller.accountId);
    const hosts = await manager?.clientHosts?.();
    ownsHost = Boolean(hosts?.some((host) => host.hostId === hostId.data));
  } catch {
    return jsonResponse({ error: "Account directory unavailable" }, 503);
  }
  if (!ownsHost) {
    return jsonResponse({ error: "Host not found" }, 404);
  }

  let body: JsonRpcRequest;
  try {
    const parsed: unknown = await request.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return jsonRpcError(null, -32600, "Invalid Request");
    }
    body = parsed as JsonRpcRequest;
  } catch {
    return jsonRpcError(null, -32700, "Parse error");
  }

  if (typeof body.method !== "string" || body.method.length === 0) {
    return jsonRpcError(body.id ?? null, -32600, "Invalid Request");
  }

  // Notifications carry no `id` and receive HTTP 202 Accepted per MCP Streamable HTTP.
  if (body.id === undefined) {
    return new Response(null, { status: 202, headers: PRIVATE_HEADERS });
  }

  const deadlineMs = computeDeadlineMs(body);
  const clientId = sanitizeClientId(caller.sessionDigest);
  const hostStub = ctx.exports.AxoHostDO.getByName(
    hostDOName(caller.accountId, hostId.data),
  ) as unknown as McpHostStub;

  const outcome = await hostStub.mcpCall({
    accountId: caller.accountId,
    clientId,
    frame: body,
    deadlineMs,
  });

  if ("error" in outcome) {
    if (body.method === "tools/call") {
      const error =
        outcome.error.code === -32005 || outcome.error.code === -32002
          ? {
              code: "agentUnavailable",
              message: outcome.error.message || "Host is offline or unavailable.",
              retry: "safe",
            }
          : {
              code: "internal",
              message: outcome.error.message || "Host outcome unknown.",
              retry: "unknown",
            };
      const envelope = { error };
      return jsonResponse(
        {
          jsonrpc: "2.0",
          id: body.id,
          result: {
            isError: true,
            content: [{ type: "text", text: JSON.stringify(envelope) }],
            structuredContent: envelope,
          },
        },
        200,
      );
    }
    return jsonRpcError(body.id, outcome.error.code, outcome.error.message);
  }

  if (isRecord(outcome.result) && "response" in outcome.result) {
    return jsonResponse(outcome.result.response, 200);
  }
  return jsonRpcError(body.id, -32603, "Malformed host MCP response");
}

function computeDeadlineMs(body: JsonRpcRequest): number {
  if (
    body.method === "tools/call" &&
    isRecord(body.params) &&
    body.params.name === "agents_submission" &&
    isRecord(body.params.arguments)
  ) {
    const waitMs = Number(body.params.arguments.waitMs ?? 0);
    if (Number.isFinite(waitMs) && waitMs > 0) {
      return Math.min(Math.max(waitMs + 10_000, 15_000), 45_000);
    }
  }
  return 20_000;
}

function sanitizeClientId(digest: string): string {
  const clean = digest.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32);
  return clean.length > 0 ? clean : "remote";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...PRIVATE_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
    },
  });
}

function jsonRpcError(id: JsonRpcId, code: number, message: string): Response {
  return jsonResponse({ jsonrpc: "2.0", id, error: { code, message } }, 200);
}
