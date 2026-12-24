import { z } from "zod";
import {
  MCPFS_UI_TOOL_CALL_LIMITS,
  mcpAppUiUriSchema,
  mcpfsConnectRequestSchema,
  mcpfsServerNameSchema,
  mcpfsUiToolCallRequestSchema,
  sanitizeMcpAppToolArguments,
  type McpfsServersResponse,
  type McpfsStatus,
  type McpfsUiResourcesResponse,
  type McpfsUiToolCallRequest,
  type McpfsUiToolsResponse,
} from "@axo/protocol";
import { json, requireAccount, type AuthExports } from "../auth/account-access";
import { parseAuthConfiguration, type AuthEnvironment } from "../auth/config";
import { clearCookie, cookieValue, setCookie } from "../auth/session";
import {
  MCPFS_FLOW_LIFETIME_MS,
  type McpfsCallUiToolOutcome,
  type McpfsOpenedFlow,
  type McpfsReadUiResourceOutcome,
} from "../mcpfs/connection";
import { MCPFS_SETTINGS_URL, McpfsEndpointError, McpfsOAuthError } from "../mcpfs/oauth";

/**
 * First-class account `mcpfs` HTTP routes (RFD0104).
 *
 * Dedicated `/api/v1/account/mcpfs/*` endpoints and dedicated `__Host-axo_mcpfs_oauth` flow cookie
 * keep `mcpfs` OAuth isolated from legacy `/api/v1/connections/oauth/*`.
 */

export const MCPFS_FLOW_COOKIE = "__Host-axo_mcpfs_oauth";
const PRIVATE_HEADERS = { "Cache-Control": "private, no-store", Pragma: "no-cache" };
const NOSNIFF_HEADERS = { "X-Content-Type-Options": "nosniff" };
const JSON_CONTENT_TYPE_RE = /^application\/json(?:\s*;|$)/i;

type McpfsStub = {
  getMcpfs(): Promise<McpfsStatus>;
  listCloudMcpfsServers(): Promise<McpfsServersResponse>;
  listMcpfsUiTools(filter?: { server?: string; tool?: string }): Promise<McpfsUiToolsResponse>;
  listMcpfsUiResources(filter?: { server?: string }): Promise<McpfsUiResourcesResponse>;
  readMcpfsUiResource(input: { uri: string }): Promise<McpfsReadUiResourceOutcome>;
  callMcpfsUiTool(
    input: McpfsUiToolCallRequest,
    context?: { hostId?: string; sessionId?: string },
  ): Promise<McpfsCallUiToolOutcome>;
  connectMcpfs(url: string): Promise<{ status: McpfsStatus; signInUrl: string | null }>;
  reconnectMcpfs(): Promise<{ status: McpfsStatus; signInUrl: string }>;
  syncMcpfs(): Promise<McpfsStatus>;
  disconnectMcpfs(): Promise<McpfsStatus>;
  openMcpfsFlow(nonce: string): Promise<McpfsOpenedFlow | null>;
  completeMcpfsFlow(nonce: string, code: string): Promise<{ ok: true } | { error: string }>;
};

export type McpfsRoute =
  | "status"
  | "servers"
  | "uiTools"
  | "toolCall"
  | "resources"
  | "resourceRead"
  | "connect"
  | "reconnect"
  | "sync"
  | "disconnect";

function accountStub(ctx: ExecutionContext, accountId: string): McpfsStub {
  return ctx.exports.AxoAccountDirectory.getByName(accountId) as unknown as McpfsStub;
}

function mcpfsErrorResponse(
  route: McpfsRoute,
  message: string,
  status: number,
  extraHeaders: Record<string, string> = {},
): Response {
  if (route === "toolCall") {
    return json({ error: { message } }, status, { ...NOSNIFF_HEADERS, ...extraHeaders });
  }
  return json({ error: message }, status, extraHeaders);
}

export async function serveMcpfs(
  request: Request,
  env: AuthEnvironment,
  exports: AuthExports,
  ctx: ExecutionContext,
  route: McpfsRoute,
): Promise<Response> {
  const isRead =
    route === "status"
    || route === "servers"
    || route === "uiTools"
    || route === "resources"
    || route === "resourceRead";
  const expectedMethod = isRead ? "GET" : "POST";
  if (request.method !== expectedMethod) {
    return mcpfsErrorResponse(route, "Method not allowed", 405, { Allow: expectedMethod });
  }
  const caller = await requireAccount(request, env, exports, isRead ? "read" : "change");
  if (caller instanceof Response) {
    if (route === "toolCall") {
      const parsed = (await caller.json().catch(() => null)) as { error?: unknown } | null;
      const message = typeof parsed?.error === "string" && parsed.error.trim()
        ? parsed.error
        : `Authentication failed (HTTP ${caller.status})`;
      return mcpfsErrorResponse(route, message, caller.status);
    }
    return caller;
  }
  if (caller.agentAccess !== "all") {
    return mcpfsErrorResponse(route, "Account owner access required", 403);
  }
  const stub = accountStub(ctx, caller.accountId);

  try {
    switch (route) {
      case "status":
        return json(plain(await stub.getMcpfs()));
      case "servers":
        return json(plain(await stub.listCloudMcpfsServers()));
      case "uiTools": {
        const params = new URL(request.url).searchParams;
        const rawServer = params.get("server");
        const rawTool = params.get("tool");
        if (rawServer !== null && !mcpfsServerNameSchema.safeParse(rawServer).success) {
          return json({ error: "Invalid server query parameter" }, 400);
        }
        if (rawTool !== null && (!rawTool.trim() || rawTool.length > 256 || /[\u0000-\u001f\u007f]/.test(rawTool))) {
          return json({ error: "Invalid tool query parameter" }, 400);
        }
        return json(plain(await stub.listMcpfsUiTools({
          ...(rawServer !== null ? { server: rawServer } : {}),
          ...(rawTool !== null ? { tool: rawTool } : {}),
        })), 200, NOSNIFF_HEADERS);
      }
      case "toolCall": {
        const contentType = request.headers.get("Content-Type") ?? "";
        if (!JSON_CONTENT_TYPE_RE.test(contentType.trim())) {
          return mcpfsErrorResponse(route, "Content-Type must be application/json", 415);
        }
        const body = await readBoundedJsonBody(request, MCPFS_UI_TOOL_CALL_LIMITS.maxRequestBytes);
        if (!body.ok) {
          return mcpfsErrorResponse(
            route,
            body.reason === "tooLarge"
              ? `Tool call request body exceeds ${MCPFS_UI_TOOL_CALL_LIMITS.maxRequestBytes} byte limit`
              : "Expected a valid JSON object body",
            body.reason === "tooLarge" ? 413 : 400,
            body.reason === "tooLarge" ? { Connection: "close" } : {},
          );
        }
        const parsed = mcpfsUiToolCallRequestSchema.safeParse(body.value);
        if (!parsed.success) {
          return mcpfsErrorResponse(
            route,
            parsed.error.issues[0]?.message ?? "Invalid MCP App tool call request",
            400,
          );
        }
        const checkedArgs = sanitizeMcpAppToolArguments(parsed.data.arguments);
        if (!checkedArgs.ok) {
          return mcpfsErrorResponse(route, checkedArgs.error, 400);
        }
        const outcome = plain(await stub.callMcpfsUiTool(
          {
            ...parsed.data,
            arguments: checkedArgs.value,
          },
          {
            hostId: caller.via === "bearer" ? "bearer-ui" : "web-ui",
            sessionId: "mcp-app-ui",
          },
        ));
        if (!outcome.ok) {
          return mcpfsErrorResponse(route, outcome.error, outcome.status);
        }
        return json(outcome.result, 200, NOSNIFF_HEADERS);
      }
      case "resources": {
        const params = new URL(request.url).searchParams;
        const rawServer = params.get("server");
        if (rawServer !== null && !mcpfsServerNameSchema.safeParse(rawServer).success) {
          return json({ error: "Invalid server query parameter" }, 400);
        }
        return json(plain(await stub.listMcpfsUiResources(
          rawServer !== null ? { server: rawServer } : undefined,
        )), 200, NOSNIFF_HEADERS);
      }
      case "resourceRead": {
        const params = new URL(request.url).searchParams;
        const rawUri = params.get("uri");
        const parsedUri = mcpAppUiUriSchema.safeParse(rawUri);
        if (!parsedUri.success) {
          return json({ error: "Expected query parameter uri with a valid ui:// MCP App URI" }, 400);
        }
        const outcome = plain(await stub.readMcpfsUiResource({ uri: parsedUri.data }));
        if (!outcome.ok) {
          return json({ error: outcome.error }, outcome.status, NOSNIFF_HEADERS);
        }
        return json(outcome.resource, 200, NOSNIFF_HEADERS);
      }
      case "connect": {
        const parsed = mcpfsConnectRequestSchema.safeParse(await request.json().catch(() => null));
        if (!parsed.success) {
          return json({ error: "Expected { url } with an https:// mcpfs endpoint URL" }, 400);
        }
        return json(plain(await stub.connectMcpfs(parsed.data.url)));
      }
      case "reconnect":
        return json(plain(await stub.reconnectMcpfs()));
      case "sync":
        return json(plain(await stub.syncMcpfs()));
      case "disconnect":
        return json(plain(await stub.disconnectMcpfs()));
    }
  } catch (error) {
    const message = error instanceof Error ? error.message.slice(0, 300) : "mcpfs is unavailable";
    if (error instanceof McpfsEndpointError || error instanceof McpfsOAuthError || /No mcpfs server|must use https|valid https|public external host|embedded credentials|own origin/i.test(message)) {
      return mcpfsErrorResponse(route, message, 400);
    }
    if (/did not respond in time/i.test(message) || (route === "toolCall" && /timed out|abort/i.test(message))) {
      return mcpfsErrorResponse(route, message, 504);
    }
    return mcpfsErrorResponse(route, message, 502);
  }
}

/** Browser OAuth 2.1 start: verifies Axo session, opens one-time flow, sets `__Host-axo_mcpfs_oauth` cookie. */
export async function startMcpfsSignIn(
  request: Request,
  env: AuthEnvironment,
  exports: AuthExports,
  ctx: ExecutionContext,
): Promise<Response> {
  if (request.method !== "GET") return json({ error: "Method not allowed" }, 405, { Allow: "GET" });
  const caller = await requireAccount(request, env, exports, "read");
  if (caller instanceof Response || caller.agentAccess !== "all") {
    return htmlPage(401, "Sign in to Axo in this browser, then open the mcpfs sign-in link again.");
  }
  const nonce = new URL(request.url).searchParams.get("flow");
  if (!nonce || !z.uuid().safeParse(nonce).success) {
    return htmlPage(400, "This mcpfs sign-in link is not valid.");
  }
  const opened = plain(await accountStub(ctx, caller.accountId).openMcpfsFlow(nonce));
  if (!opened) {
    const query = new URLSearchParams({ error: "That mcpfs sign-in link is no longer valid. Try connecting again from here." });
    return new Response(null, {
      status: 302,
      headers: { ...PRIVATE_HEADERS, Location: `${MCPFS_SETTINGS_URL}?${query}` },
    });
  }
  return new Response(null, {
    status: 302,
    headers: {
      ...PRIVATE_HEADERS,
      Location: opened.authorizeUrl,
      "Set-Cookie": setCookie(MCPFS_FLOW_COOKIE, opened.nonce, MCPFS_FLOW_LIFETIME_MS / 1000),
    },
  });
}

/** Browser OAuth 2.1 callback: verifies Axo session, sealed state, and browser flow cookie, then redeems code. */
export async function completeMcpfsSignIn(
  request: Request,
  env: AuthEnvironment,
  exports: AuthExports,
  ctx: ExecutionContext,
): Promise<Response> {
  if (request.method !== "GET") return json({ error: "Method not allowed" }, 405, { Allow: "GET" });
  const redirect = (query: Record<string, string>) =>
    new Response(null, {
      status: 302,
      headers: {
        ...PRIVATE_HEADERS,
        Location: `${MCPFS_SETTINGS_URL}?${new URLSearchParams(query)}`,
        "Set-Cookie": clearCookie(MCPFS_FLOW_COOKIE),
      },
    });

  const configuration = parseAuthConfiguration(env);
  const caller = await requireAccount(request, env, exports, "read");
  if (!configuration || caller instanceof Response || caller.agentAccess !== "all") {
    return redirect({ error: "Sign in to Axo in this browser, then try connecting mcpfs again." });
  }
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state") ?? "";
  if (url.searchParams.get("error") || !code) {
    return redirect({ error: "mcpfs sign-in was cancelled or refused." });
  }
  const sealed = state.length <= 2048 ? await configuration.keys.unseal("mcpfs-oauth-state", state) : null;
  const flow = z.object({ accountId: z.uuid(), nonce: z.uuid() }).safeParse(sealed);
  const cookie = cookieValue(request.headers.get("Cookie"), MCPFS_FLOW_COOKIE);
  if (!flow.success || flow.data.accountId !== caller.accountId || cookie !== flow.data.nonce) {
    return redirect({ error: "This mcpfs sign-in did not start in this browser, or belongs to another account." });
  }
  const result = plain(await accountStub(ctx, caller.accountId).completeMcpfsFlow(flow.data.nonce, code));
  return "error" in result ? redirect({ error: result.error }) : redirect({ mcpfs: "connected" });
}

async function readBoundedJsonBody(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; value: unknown } | { ok: false; reason: "tooLarge" | "invalid" }> {
  const contentLength = request.headers.get("Content-Length");
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await request.body?.cancel().catch(() => {});
      return { ok: false, reason: "tooLarge" };
    }
  }
  if (!request.body) {
    return { ok: false, reason: "invalid" };
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, reason: "tooLarge" };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, reason: "invalid" };
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    const text = new TextDecoder().decode(merged);
    if (!text.trim()) return { ok: false, reason: "invalid" };
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, reason: "invalid" };
  }
}

function htmlPage(status: number, message: string): Response {
  const html = `<!doctype html><meta charset="utf-8"><title>Axo</title><body style="font:16px system-ui;margin:4rem auto;max-width:32rem">${message}</body>`;
  return new Response(html, {
    status,
    headers: { ...PRIVATE_HEADERS, "Content-Type": "text/html; charset=utf-8" },
  });
}

function plain<T>(value: T): T {
  const copy = JSON.parse(JSON.stringify(value)) as T;
  (value as Partial<Disposable>)?.[Symbol.dispose]?.();
  return copy;
}
