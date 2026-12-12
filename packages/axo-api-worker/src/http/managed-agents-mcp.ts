import { hostIdSchema } from "@axo/protocol/v1";
import { requireAccount, type AuthExports } from "../auth/account-access";
import type { AuthEnvironment } from "../auth/config";
import { serviceName } from "../apps/account";
import { BUILD } from "../build";
import { hostDOName, type HostCommandOutcome } from "../host-do";
import { oauthCorsPreflight } from "../auth/mcp-oauth";

export { serveOAuthAuthorizationServer, serveOAuthProtectedResource } from "../auth/mcp-oauth";

const PRIVATE_HEADERS: Record<string, string> = {
  "Cache-Control": "private, no-store",
  Pragma: "no-cache",
};

const MCP_CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id",
  "Access-Control-Expose-Headers": "WWW-Authenticate, MCP-Protocol-Version, Mcp-Session-Id",
  "Access-Control-Max-Age": "600",
};

const EXTENSION_ID = "dev.leostera.mcp/managed-agents";
const TASKS_EXTENSION_ID = "io.modelcontextprotocol/tasks";
const EXTENSION_VERSION = "2026-12-10";
const SUPPORTED_PROTOCOL_VERSIONS = ["2026-07-28", "2025-06-18", "2025-03-26"];

const DEFAULT_MANAGED_AGENTS_CAPABILITIES = {
  version: EXTENSION_VERSION,
  harnesses: [
    { id: "pi", deliveries: ["turn", "steer", "followUp"], instructions: true },
    { id: "codex", deliveries: ["turn", "steer", "followUp"], instructions: true },
    { id: "opencode", deliveries: ["turn", "followUp"], instructions: true },
    { id: "claude-code", deliveries: ["turn", "followUp"], instructions: true },
  ],
  isolation: "workspace",
  workspaces: "path",
  delete: ["archive", "erase"],
  history: ["messages"],
};

type McpHostStub = {
  presence?(): Promise<{ online: boolean; hostGeneration: string | null }>;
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

type ResolvedHost = {
  hostId: string;
  hostGeneration?: string;
  name: string;
  label: string;
  kind: string;
  online: boolean;
  lastSeenAt?: string;
};

/**
 * Account-wide Streamable HTTP MCP endpoint at `POST /mcp`.
 *
 * Mounts every machine on the authenticated Axo account behind a single
 * `dev.leostera.mcp/managed-agents` + `io.modelcontextprotocol/tasks` endpoint:
 * - `hosts_list` lists every machine on the account and its `file://<host>/` workspace prefix.
 * - `agents_list` & `tasks/list` fan out across all online machines.
 * - `agents_create` routes via `workspace: "file://<host>/<path>"` (also accepts
 *   `file://<host>:/<path>` or `<host>:/<path>`), defaulting to the most recently active online
 *   managed-agents machine when no host is encoded in `workspace`.
 * - All per-agent / per-task calls decode `<host>:<id>` and forward to that machine's HostDO.
 */
export async function serveAccountManagedAgentsMcp(
  request: Request,
  env: AuthEnvironment,
  exports: AuthExports,
  ctx: ExecutionContext,
): Promise<Response> {
  if (request.method === "OPTIONS") return oauthCorsPreflight();
  if (request.method === "DELETE") {
    return new Response(null, { status: 204, headers: { ...PRIVATE_HEADERS, ...MCP_CORS_HEADERS } });
  }
  if (request.method !== "POST") {
    return jsonResponse({ error: "Method Not Allowed" }, 405, { Allow: "POST, DELETE, OPTIONS" });
  }

  const origin = new URL(request.url).origin;
  const caller = await requireAccount(request, env, exports, "change");
  if (caller instanceof Response) {
    return unauthorizedWithMetadata(caller, `${origin}/.well-known/oauth-protected-resource/mcp`);
  }

  const parsed = await parseJsonRpcRequest(request);
  if (parsed instanceof Response) return parsed;
  const body = parsed;

  if (body.id === undefined) {
    return new Response(null, { status: 202, headers: { ...PRIVATE_HEADERS, ...MCP_CORS_HEADERS } });
  }

  const hosts = await listResolvedHosts(caller.accountId, exports, ctx);
  if (!hosts) {
    return jsonRpcError(body.id, -32000, "Account directory unavailable");
  }
  const clientId = sanitizeClientId(caller.sessionDigest);

  switch (body.method) {
    case "ping":
      return jsonRpcResult(body.id, {});

    case "initialize":
    case "server/discover": {
      const requestedVersion =
        isRecord(body.params) && typeof body.params.protocolVersion === "string"
          ? body.params.protocolVersion
          : SUPPORTED_PROTOCOL_VERSIONS[0]!;
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requestedVersion)
        ? requestedVersion
        : SUPPORTED_PROTOCOL_VERSIONS[0]!;
      const caps = await discoverFleetCapabilities(caller.accountId, clientId, hosts, ctx);
      const onlineNames = hosts.filter((h) => h.online).map((h) => h.name);
      const hostHint = onlineNames.length
        ? `Online machines: ${onlineNames.join(", ")}.`
        : "No machines are currently online.";
      const extMap = {
        [EXTENSION_ID]: caps,
        [TASKS_EXTENSION_ID]: {},
      };
      return jsonRpcResult(body.id, {
        protocolVersion,
        capabilities: {
          tools: {},
          extensions: extMap,
          experimental: extMap,
        },
        serverInfo: {
          name: "axo",
          version: BUILD,
        },
        instructions:
          `Axo account MCP server (dev.leostera.mcp/managed-agents). ${hostHint} ` +
          "Call hosts_list to see all machines on this account. " +
          "Pass workspace as file://<host>/<path> in agents_create to target a specific machine (for example file://old_macbook_pro/tmp). " +
          "Agent and submission IDs are formatted as <host>:<id> and route automatically.",
      });
    }

    case "tools/list":
      return jsonRpcResult(body.id, { tools: fleetToolDefinitions() });

    case "tools/call":
      return handleAccountToolCall(body, caller.accountId, clientId, hosts, ctx);

    case "tasks/list":
      return handleFleetTasksList(body, caller.accountId, clientId, hosts, ctx);

    case "tasks/get":
    case "tasks/cancel":
    case "tasks/result":
      return handleFleetTaskMethod(body, caller.accountId, clientId, hosts, ctx);

    default:
      return jsonRpcError(body.id, -32601, `Method not found: ${body.method}`);
  }
}

/**
 * Per-host Streamable HTTP MCP endpoint for `dev.leostera.mcp/managed-agents` (RFD0101 Phase 5).
 *
 * Accepts either the host UUID or its slug name (e.g. `old_macbook_pro`), authenticates via
 * OAuth/bearer token (`requireAccount`), verifies the host belongs to the caller's account, and
 * forwards opaque `axo.remote.mcp` JSON-RPC 2.0 frames over the relay to `axod`.
 */
export async function serveHostManagedAgentsMcp(
  request: Request,
  env: AuthEnvironment,
  exports: AuthExports,
  ctx: ExecutionContext,
  rawHostRef: string,
): Promise<Response> {
  if (request.method === "OPTIONS") return oauthCorsPreflight();
  if (request.method === "DELETE") {
    return new Response(null, { status: 204, headers: { ...PRIVATE_HEADERS, ...MCP_CORS_HEADERS } });
  }
  if (request.method !== "POST") {
    return jsonResponse({ error: "Method Not Allowed" }, 405, { Allow: "POST, DELETE, OPTIONS" });
  }

  const url = new URL(request.url);
  const caller = await requireAccount(request, env, exports, "change");
  if (caller instanceof Response) {
    return unauthorizedWithMetadata(caller, `${url.origin}/.well-known/oauth-protected-resource${url.pathname}`);
  }

  const hosts = await listResolvedHosts(caller.accountId, exports, ctx);
  if (!hosts) {
    return jsonResponse({ error: "Account directory unavailable" }, 503);
  }
  const target = findHostByRef(hosts, rawHostRef);
  if (!target) {
    const isUuid = hostIdSchema.safeParse(rawHostRef).success;
    const isSlug = /^[a-z0-9_.-]{1,64}$/i.test(rawHostRef);
    return jsonResponse({ error: isUuid || isSlug ? "Host not found" : "Invalid host" }, isUuid || isSlug ? 404 : 400);
  }

  const parsed = await parseJsonRpcRequest(request);
  if (parsed instanceof Response) return parsed;
  const body = parsed;

  if (body.id === undefined) {
    return new Response(null, { status: 202, headers: { ...PRIVATE_HEADERS, ...MCP_CORS_HEADERS } });
  }

  const deadlineMs = computeDeadlineMs(body);
  const clientId = sanitizeClientId(caller.sessionDigest);
  const outcome = await callHostMcp(caller.accountId, target.hostId, clientId, body, deadlineMs, ctx);

  if ("error" in outcome) {
    if (body.method === "tools/call") {
      return jsonRpcResult(body.id, toolErrorResult(outcome.error.code, outcome.error.message));
    }
    return jsonRpcError(body.id, outcome.error.code, outcome.error.message);
  }

  if (isRecord(outcome.result) && "response" in outcome.result) {
    return jsonResponse(outcome.result.response, 200);
  }
  return jsonRpcError(body.id, -32603, "Malformed host MCP response");
}

// ─── Account-wide fleet routing ──────────────────────────────────────────────

async function handleAccountToolCall(
  body: JsonRpcRequest,
  accountId: string,
  clientId: string,
  hosts: ResolvedHost[],
  ctx: ExecutionContext,
): Promise<Response> {
  if (!isRecord(body.params) || typeof body.params.name !== "string") {
    return jsonRpcError(body.id ?? null, -32602, "tools/call requires params.name");
  }
  const toolName = body.params.name;
  const rawArgs = isRecord(body.params.arguments) ? body.params.arguments : {};

  if (toolName === "hosts_list") {
    const payload = {
      hosts: hosts.map((host) => ({
        name: host.name,
        hostId: host.hostId,
        label: host.label,
        kind: host.kind,
        online: host.online,
        workspacePrefix: `file://${host.name}/`,
        ...(host.lastSeenAt ? { lastSeenAt: host.lastSeenAt } : {}),
      })),
    };
    return jsonRpcResult(body.id ?? null, toolSuccessResult(payload));
  }

  if (toolName === "agents_list") {
    return handleFleetAgentsList(body.id ?? null, rawArgs, accountId, clientId, hosts, ctx);
  }

  if (toolName === "agents_create") {
    return handleFleetAgentsCreate(body.id ?? null, rawArgs, accountId, clientId, hosts, ctx);
  }

  if (
    toolName === "agents_get" ||
    toolName === "agents_prompt" ||
    toolName === "agents_submission" ||
    toolName === "agents_history" ||
    toolName === "agents_cancel" ||
    toolName === "agents_delete"
  ) {
    return handleFleetTargetedAgentTool(body, toolName, rawArgs, accountId, clientId, hosts, ctx);
  }

  return jsonRpcError(body.id ?? null, -32602, `Unknown tool: ${toolName}`);
}

async function handleFleetAgentsList(
  rpcId: JsonRpcId,
  args: Record<string, unknown>,
  accountId: string,
  clientId: string,
  hosts: ResolvedHost[],
  ctx: ExecutionContext,
): Promise<Response> {
  const onlineHosts = hosts.filter((h) => h.online);
  const forwardedArgs: Record<string, unknown> = { limit: 100 };
  if (args.status !== undefined) forwardedArgs.status = args.status;

  const limit =
    typeof args.limit === "number" && Number.isInteger(args.limit) && args.limit >= 1
      ? Math.min(args.limit, 100)
      : 50;

  let offset = 0;
  if (typeof args.cursor === "string" && args.cursor.length > 0) {
    const decoded = decodeOffsetCursor(args.cursor);
    if (decoded === null) {
      return jsonRpcResult(
        rpcId,
        managedAgentsErrorResult("unsupported", "Invalid pagination cursor.", "never"),
      );
    }
    offset = decoded;
  }

  const perHost = await Promise.all(
    onlineHosts.map(async (host): Promise<Array<Record<string, unknown>>> => {
      const frame = {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "agents_list", arguments: forwardedArgs },
      };
      const outcome = await callHostMcp(accountId, host.hostId, clientId, frame, 8_000, ctx);
      const result = extractHostToolPayload(outcome);
      if (!result || result.isError || !isRecord(result.data) || !Array.isArray(result.data.agents)) {
        return [];
      }
      return result.data.agents
        .filter(isRecord)
        .map((agent) => rewriteAgentForFleet(host.name, agent));
    }),
  );

  const all = perHost.flat().sort((a, b) => {
    const byTime = compareTimestampsDesc(a.lastActivityAt ?? a.createdAt, b.lastActivityAt ?? b.createdAt);
    if (byTime !== 0) return byTime;
    return String(a.id ?? "").localeCompare(String(b.id ?? ""));
  });

  const page = all.slice(offset, offset + limit);
  const nextOffset = offset + page.length;
  const payload: Record<string, unknown> = { agents: page };
  if (nextOffset < all.length) {
    payload.nextCursor = encodeOffsetCursor(nextOffset);
  }
  return jsonRpcResult(rpcId, toolSuccessResult(payload));
}

async function handleFleetAgentsCreate(
  rpcId: JsonRpcId,
  args: Record<string, unknown>,
  accountId: string,
  clientId: string,
  hosts: ResolvedHost[],
  ctx: ExecutionContext,
): Promise<Response> {
  const rawWorkspace = typeof args.workspace === "string" ? args.workspace : undefined;
  const parsedWorkspace = parseWorkspaceTarget(rawWorkspace, hosts);

  let target: ResolvedHost | null = null;
  if (parsedWorkspace.hostQuery !== null) {
    target = findHostByRef(hosts, parsedWorkspace.hostQuery);
    if (!target) {
      const names = hosts.map((h) => h.name).join(", ") || "none";
      return jsonRpcResult(
        rpcId,
        managedAgentsErrorResult(
          "agentUnavailable",
          `Unknown machine "${parsedWorkspace.hostQuery}". Available machines: ${names}.`,
          "never",
        ),
      );
    }
    if (!target.online) {
      return jsonRpcResult(
        rpcId,
        managedAgentsErrorResult(
          "agentUnavailable",
          `Machine "${target.name}" is currently offline.`,
          "safe",
        ),
      );
    }
  } else {
    target = await pickDefaultManagedAgentsHost(accountId, clientId, hosts, ctx);
    if (!target) {
      return jsonRpcResult(
        rpcId,
        managedAgentsErrorResult(
          "agentUnavailable",
          "No online machine with managed agents support is available on this account.",
          "safe",
        ),
      );
    }
  }

  const forwardedArgs: Record<string, unknown> = { ...args };
  if (parsedWorkspace.workspace !== undefined) {
    forwardedArgs.workspace = parsedWorkspace.workspace;
  } else {
    delete forwardedArgs.workspace;
  }

  const frame: JsonRpcRequest = {
    jsonrpc: "2.0",
    id: rpcId,
    method: "tools/call",
    params: { name: "agents_create", arguments: forwardedArgs },
  };
  const outcome = await callHostMcp(accountId, target.hostId, clientId, frame, 25_000, ctx);
  return relayToolOutcome(rpcId, target.name, outcome);
}

async function handleFleetTargetedAgentTool(
  body: JsonRpcRequest,
  toolName: string,
  args: Record<string, unknown>,
  accountId: string,
  clientId: string,
  hosts: ResolvedHost[],
  ctx: ExecutionContext,
): Promise<Response> {
  const rawAgentId = typeof args.agentId === "string" ? args.agentId : "";
  const decodedAgent = decodeFleetId(rawAgentId);
  if (!decodedAgent) {
    return jsonRpcResult(
      body.id ?? null,
      managedAgentsErrorResult("unknownAgent", "Unknown agent.", "never"),
    );
  }

  const target = findHostByRef(hosts, decodedAgent.hostName);
  if (!target) {
    return jsonRpcResult(
      body.id ?? null,
      managedAgentsErrorResult("unknownAgent", "Unknown agent.", "never"),
    );
  }
  if (!target.online) {
    return jsonRpcResult(
      body.id ?? null,
      managedAgentsErrorResult("agentUnavailable", `Machine "${target.name}" is currently offline.`, "safe"),
    );
  }

  const forwardedArgs: Record<string, unknown> = {
    ...args,
    agentId: decodedAgent.rawId,
  };
  if (typeof args.submissionId === "string") {
    const decodedSub = decodeFleetId(args.submissionId);
    if (decodedSub && decodedSub.hostName === target.name) {
      forwardedArgs.submissionId = decodedSub.rawId;
    } else if (decodedSub && decodedSub.hostName !== target.name) {
      return jsonRpcResult(
        body.id ?? null,
        managedAgentsErrorResult("unknownSubmission", "Unknown submission.", "never"),
      );
    }
  }

  const forwardedParams: Record<string, unknown> = {
    ...(isRecord(body.params) ? body.params : {}),
    name: toolName,
    arguments: forwardedArgs,
  };
  const frame: JsonRpcRequest = {
    jsonrpc: "2.0",
    id: body.id,
    method: "tools/call",
    params: forwardedParams,
  };
  const outcome = await callHostMcp(accountId, target.hostId, clientId, frame, computeDeadlineMs(frame), ctx);
  return relayToolOutcome(body.id ?? null, target.name, outcome);
}

async function handleFleetTasksList(
  body: JsonRpcRequest,
  accountId: string,
  clientId: string,
  hosts: ResolvedHost[],
  ctx: ExecutionContext,
): Promise<Response> {
  const onlineHosts = hosts.filter((h) => h.online);
  const perHost = await Promise.all(
    onlineHosts.map(async (host): Promise<Array<Record<string, unknown>>> => {
      const frame = { jsonrpc: "2.0", id: 1, method: "tasks/list", params: body.params ?? {} };
      const outcome = await callHostMcp(accountId, host.hostId, clientId, frame, 8_000, ctx);
      if ("error" in outcome || !isRecord(outcome.result) || !isRecord(outcome.result.response)) return [];
      const resp = outcome.result.response;
      if (!isRecord(resp.result) || !Array.isArray(resp.result.tasks)) return [];
      return resp.result.tasks.filter(isRecord).map((task) => rewriteTaskForFleet(host.name, task));
    }),
  );
  return jsonRpcResult(body.id ?? null, { tasks: perHost.flat() });
}

async function handleFleetTaskMethod(
  body: JsonRpcRequest,
  accountId: string,
  clientId: string,
  hosts: ResolvedHost[],
  ctx: ExecutionContext,
): Promise<Response> {
  const rawTaskId = isRecord(body.params) && typeof body.params.taskId === "string" ? body.params.taskId : "";
  const decoded = decodeFleetId(rawTaskId);
  if (!decoded) {
    return jsonRpcError(body.id ?? null, -32602, "Unknown taskId");
  }
  const target = findHostByRef(hosts, decoded.hostName);
  if (!target) {
    return jsonRpcError(body.id ?? null, -32602, "Unknown taskId");
  }
  if (!target.online) {
    return jsonRpcError(body.id ?? null, -32005, `Machine "${target.name}" is currently offline.`);
  }
  const frame: JsonRpcRequest = {
    jsonrpc: "2.0",
    id: body.id,
    method: body.method,
    params: { ...(isRecord(body.params) ? body.params : {}), taskId: decoded.rawId },
  };
  const outcome = await callHostMcp(accountId, target.hostId, clientId, frame, 15_000, ctx);
  if ("error" in outcome) {
    return jsonRpcError(body.id ?? null, outcome.error.code, outcome.error.message);
  }
  if (!isRecord(outcome.result) || !isRecord(outcome.result.response)) {
    return jsonRpcError(body.id ?? null, -32603, "Malformed host MCP response");
  }
  const resp = outcome.result.response;
  if ("error" in resp) {
    return jsonResponse({ ...resp, id: body.id }, 200);
  }
  if (isRecord(resp.result)) {
    return jsonRpcResult(body.id ?? null, rewriteTaskForFleet(target.name, resp.result));
  }
  return jsonResponse({ ...resp, id: body.id }, 200);
}

// ─── Capabilities, rewriting, and workspace URI parsing ──────────────────────

async function discoverFleetCapabilities(
  accountId: string,
  clientId: string,
  hosts: ResolvedHost[],
  ctx: ExecutionContext,
): Promise<Record<string, unknown>> {
  const onlineHosts = hosts.filter((h) => h.online);
  if (onlineHosts.length === 0) return { ...DEFAULT_MANAGED_AGENTS_CAPABILITIES };

  const probes = await Promise.all(
    onlineHosts.map(async (host) => {
      const outcome = await callHostMcp(
        accountId,
        host.hostId,
        clientId,
        { jsonrpc: "2.0", id: 1, method: "server/discover", params: {} },
        4_000,
        ctx,
      );
      if ("error" in outcome || !isRecord(outcome.result) || !isRecord(outcome.result.response)) return null;
      const resp = outcome.result.response;
      if (!isRecord(resp.result) || !isRecord(resp.result.capabilities)) return null;
      const caps = resp.result.capabilities;
      const exts = isRecord(caps.extensions)
        ? caps.extensions
        : isRecord(caps.experimental)
          ? caps.experimental
          : null;
      if (!exts) return null;
      const ext = exts[EXTENSION_ID];
      return isRecord(ext) ? ext : null;
    }),
  );

  const valid = probes.filter((p): p is Record<string, unknown> => p !== null);
  if (valid.length === 0) return { ...DEFAULT_MANAGED_AGENTS_CAPABILITIES };

  const harnessesById = new Map<string, Record<string, unknown>>();
  for (const ext of valid) {
    if (Array.isArray(ext.harnesses)) {
      for (const h of ext.harnesses) {
        if (isRecord(h) && typeof h.id === "string" && !harnessesById.has(h.id)) {
          harnessesById.set(h.id, h);
        }
      }
    }
  }
  return {
    ...DEFAULT_MANAGED_AGENTS_CAPABILITIES,
    ...valid[0],
    ...(harnessesById.size > 0 ? { harnesses: [...harnessesById.values()] } : {}),
  };
}

async function pickDefaultManagedAgentsHost(
  accountId: string,
  clientId: string,
  hosts: ResolvedHost[],
  ctx: ExecutionContext,
): Promise<ResolvedHost | null> {
  const onlineHosts = hosts.filter((h) => h.online);
  if (onlineHosts.length === 0) return null;

  // Read-only capability probe so we never send a side-effecting agents_create to an older axod.
  const results = await Promise.all(
    onlineHosts.map(async (host) => {
      const outcome = await callHostMcp(
        accountId,
        host.hostId,
        clientId,
        { jsonrpc: "2.0", id: 1, method: "server/discover", params: {} },
        4_000,
        ctx,
      );
      if ("error" in outcome || !isRecord(outcome.result) || !isRecord(outcome.result.response)) return null;
      const resp = outcome.result.response;
      if ("error" in resp || !isRecord(resp.result)) return null;
      return host;
    }),
  );

  return results.find((h): h is ResolvedHost => h !== null) ?? null;
}

/**
 * Parses `workspace` for an explicit machine target while staying strictly inside the
 * `dev.leostera.mcp/managed-agents` `workspace?: string` field:
 * - `file://<host>/<path>`   → host `<host>`, path `/<path>`
 * - `file://<host>:/<path>`  → host `<host>`, path `/<path>`
 * - `file://<host>`          → host `<host>`, host default workspace
 * - `<knownHost>:/<path>`    → host `<knownHost>`, path `/<path>`
 * - `<knownHost>`            → host `<knownHost>`, host default workspace
 * - `/path` or undefined     → default online managed-agents machine
 */
export function parseWorkspaceTarget(
  rawWorkspace: string | undefined,
  hosts: ReadonlyArray<Pick<ResolvedHost, "name" | "hostId">>,
): { hostQuery: string | null; workspace: string | undefined } {
  if (!rawWorkspace) return { hostQuery: null, workspace: undefined };
  const trimmed = rawWorkspace.trim();
  if (!trimmed) return { hostQuery: null, workspace: undefined };

  const fileMatch = /^file:\/\/([^/:]+)(?::\/(.*)|\/(.*))?$/i.exec(trimmed);
  if (fileMatch) {
    const hostQuery = fileMatch[1]!;
    const rest = fileMatch[2] ?? fileMatch[3];
    if (rest === undefined || rest === "") {
      return { hostQuery, workspace: undefined };
    }
    return { hostQuery, workspace: rest.startsWith("/") ? rest : `/${rest}` };
  }

  const colonIdx = trimmed.indexOf(":");
  if (colonIdx > 0 && !trimmed.startsWith("/")) {
    const candidate = trimmed.slice(0, colonIdx);
    const rest = trimmed.slice(colonIdx + 1);
    if (findHostByRef(hosts as ResolvedHost[], candidate)) {
      return {
        hostQuery: candidate,
        workspace: rest.length > 0 ? rest : undefined,
      };
    }
  }

  if (!trimmed.startsWith("/") && findHostByRef(hosts as ResolvedHost[], trimmed)) {
    return { hostQuery: trimmed, workspace: undefined };
  }

  return { hostQuery: null, workspace: trimmed };
}

export function formatFleetWorkspace(hostName: string, workspace: unknown): unknown {
  if (typeof workspace !== "string" || workspace.length === 0) return workspace;
  if (/^file:\/\//i.test(workspace)) return workspace;
  const normalized = workspace.startsWith("/") ? workspace : `/${workspace}`;
  return `file://${hostName}${normalized}`;
}

export function encodeFleetId(hostName: string, rawId: string): string {
  return `${hostName}:${rawId}`;
}

export function decodeFleetId(fleetId: string): { hostName: string; rawId: string } | null {
  const sep = fleetId.indexOf(":");
  if (sep <= 0 || sep >= fleetId.length - 1) return null;
  return {
    hostName: fleetId.slice(0, sep),
    rawId: fleetId.slice(sep + 1),
  };
}

function rewriteAgentForFleet(hostName: string, agent: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...agent };
  if (typeof out.id === "string") out.id = encodeFleetId(hostName, out.id);
  if (typeof out.workspace === "string") out.workspace = formatFleetWorkspace(hostName, out.workspace);
  return out;
}

function rewriteSubmissionForFleet(hostName: string, submission: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...submission };
  if (typeof out.id === "string") out.id = encodeFleetId(hostName, out.id);
  if (typeof out.agentId === "string") out.agentId = encodeFleetId(hostName, out.agentId);
  return out;
}

function rewriteTaskForFleet(hostName: string, task: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...task };
  if (typeof out.taskId === "string") out.taskId = encodeFleetId(hostName, out.taskId);
  if (isRecord(out.task) && typeof out.task.taskId === "string") {
    out.task = { ...out.task, taskId: encodeFleetId(hostName, out.task.taskId) };
  }
  if (isRecord(out.result)) {
    out.result = rewriteToolResultObject(hostName, out.result);
  }
  if (isRecord(out.structuredContent)) {
    const rewritten = rewriteToolStructuredContent(hostName, out.structuredContent);
    out.structuredContent = rewritten;
    out.content = [{ type: "text", text: JSON.stringify(rewritten) }];
  }
  return out;
}

function rewriteToolResultObject(hostName: string, raw: Record<string, unknown>): Record<string, unknown> {
  const toolResult: Record<string, unknown> = { ...raw };
  if (typeof toolResult.taskId === "string") {
    toolResult.taskId = encodeFleetId(hostName, toolResult.taskId);
  }
  if (isRecord(toolResult.task) && typeof toolResult.task.taskId === "string") {
    toolResult.task = { ...toolResult.task, taskId: encodeFleetId(hostName, toolResult.task.taskId) };
  }
  if (isRecord(toolResult.structuredContent)) {
    const rewritten = rewriteToolStructuredContent(hostName, toolResult.structuredContent);
    toolResult.structuredContent = rewritten;
    toolResult.content = [{ type: "text", text: JSON.stringify(rewritten) }];
  }
  if (isRecord(toolResult._meta)) {
    const meta = { ...toolResult._meta };
    const related = meta["io.modelcontextprotocol/related-task"];
    if (isRecord(related) && typeof related.taskId === "string") {
      meta["io.modelcontextprotocol/related-task"] = {
        ...related,
        taskId: encodeFleetId(hostName, related.taskId),
      };
    }
    toolResult._meta = meta;
  }
  return toolResult;
}

function encodeOffsetCursor(offset: number): string {
  return btoa(`o:${offset}`).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function decodeOffsetCursor(cursor: string): number | null {
  try {
    const padded = cursor.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (cursor.length % 4)) % 4);
    const raw = atob(padded);
    const match = /^o:([0-9]+)$/.exec(raw);
    if (!match) return null;
    const value = Number(match[1]);
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  } catch {
    return null;
  }
}

function rewriteToolStructuredContent(hostName: string, data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...data };
  if (isRecord(out.agent)) out.agent = rewriteAgentForFleet(hostName, out.agent);
  if (Array.isArray(out.agents)) {
    out.agents = out.agents.map((item) => (isRecord(item) ? rewriteAgentForFleet(hostName, item) : item));
  }
  if (isRecord(out.submission)) out.submission = rewriteSubmissionForFleet(hostName, out.submission);
  if (Array.isArray(out.items)) {
    out.items = out.items.map((item) => {
      if (!isRecord(item)) return item;
      return typeof item.submissionId === "string"
        ? { ...item, submissionId: encodeFleetId(hostName, item.submissionId) }
        : item;
    });
  }
  return out;
}

function relayToolOutcome(rpcId: JsonRpcId, hostName: string, outcome: HostCommandOutcome): Response {
  if ("error" in outcome) {
    return jsonRpcResult(rpcId, toolErrorResult(outcome.error.code, outcome.error.message));
  }
  if (!isRecord(outcome.result) || !isRecord(outcome.result.response)) {
    return jsonRpcError(rpcId, -32603, "Malformed host MCP response");
  }
  const resp = outcome.result.response;
  if ("error" in resp) {
    return jsonResponse({ ...resp, id: rpcId }, 200);
  }
  if (!isRecord(resp.result)) {
    return jsonResponse({ ...resp, id: rpcId }, 200);
  }
  return jsonRpcResult(rpcId, rewriteToolResultObject(hostName, resp.result));
}

// ─── Host directory & RPC helpers ────────────────────────────────────────────

async function listResolvedHosts(
  accountId: string,
  exports: AuthExports,
  ctx: ExecutionContext,
): Promise<ResolvedHost[] | null> {
  try {
    const manager = exports.AxoAccountManager?.getByName(accountId);
    const rawHosts = await manager?.clientHosts?.();
    if (!rawHosts) return null;

    const taken = new Set<string>(["self"]);
    const named = rawHosts.map((host) => {
      const label = host.label ?? host.hostId;
      const base = serviceName(label);
      let name = base;
      for (let n = 2; taken.has(name); n++) name = `${base}_${n}`;
      taken.add(name);
      return { host, label, name };
    });

    const resolved = await Promise.all(
      named.map(async ({ host, label, name }): Promise<ResolvedHost> => {
        const stub = ctx.exports.AxoHostDO.getByName(
          hostDOName(accountId, host.hostId),
        ) as unknown as McpHostStub;
        const presence = typeof stub.presence === "function"
          ? await stub.presence().catch(() => null)
          : { online: true, hostGeneration: host.hostGeneration ?? null };
        const online = Boolean(
          presence?.online &&
          (!host.hostGeneration || !presence.hostGeneration || presence.hostGeneration === host.hostGeneration),
        );
        return {
          hostId: host.hostId,
          hostGeneration: host.hostGeneration,
          name,
          label,
          kind: host.hostKind ?? "mac",
          online,
          lastSeenAt: host.lastSeenAt,
        };
      }),
    );

    return resolved.sort((a, b) => {
      if (a.online !== b.online) return a.online ? -1 : 1;
      return compareTimestampsDesc(a.lastSeenAt, b.lastSeenAt) || a.name.localeCompare(b.name);
    });
  } catch {
    return null;
  }
}

function findHostByRef<T extends { name: string; hostId: string }>(hosts: ReadonlyArray<T>, ref: string): T | null {
  const lowered = ref.toLowerCase();
  return (
    hosts.find((host) => host.hostId === ref || host.name.toLowerCase() === lowered) ??
    null
  );
}

async function callHostMcp(
  accountId: string,
  hostId: string,
  clientId: string,
  frame: unknown,
  deadlineMs: number,
  ctx: ExecutionContext,
): Promise<HostCommandOutcome> {
  const hostStub = ctx.exports.AxoHostDO.getByName(
    hostDOName(accountId, hostId),
  ) as unknown as McpHostStub;
  try {
    return await hostStub.mcpCall({ accountId, clientId, frame, deadlineMs });
  } catch {
    return { error: { code: -32005, message: "Host unreachable" } };
  }
}

function extractHostToolPayload(
  outcome: HostCommandOutcome,
): { isError: boolean; data: unknown } | null {
  if ("error" in outcome) return null;
  if (!isRecord(outcome.result) || !isRecord(outcome.result.response)) return null;
  const resp = outcome.result.response;
  if ("error" in resp || !isRecord(resp.result)) return null;
  return {
    isError: Boolean(resp.result.isError),
    data: resp.result.structuredContent,
  };
}

// ─── Tool schemas (strict dev.leostera.mcp/managed-agents + hosts_list) ──────

function fleetToolDefinitions() {
  const idSchema = { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9_.:-]+$" };
  const keySchema = { type: "string", minLength: 8, maxLength: 128, pattern: "^[A-Za-z0-9_.:-]+$" };
  return [
    {
      name: "hosts_list",
      description:
        "List every machine on this Axo account, whether it is online, and its file://<host>/ workspace prefix for agents_create.",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    },
    {
      name: "agents_list",
      description: "List managed agents across all online machines on this Axo account.",
      inputSchema: {
        type: "object",
        properties: {
          status: {
            type: "array",
            minItems: 1,
            items: {
              type: "string",
              enum: ["starting", "idle", "running", "input_required", "stopping", "stopped", "errored", "archived"],
            },
          },
          limit: { type: "integer", minimum: 1, maximum: 100 },
          cursor: { type: "string", minLength: 1 },
        },
        additionalProperties: false,
      },
    },
    {
      name: "agents_get",
      description: "Get the current state of one managed agent by its <host>:<id> agentId.",
      inputSchema: {
        type: "object",
        properties: { agentId: idSchema },
        required: ["agentId"],
        additionalProperties: false,
      },
    },
    {
      name: "agents_create",
      description:
        "Create a new managed agent on a machine in this Axo account. Pass workspace as file://<host>/<path> (e.g. file://old_macbook_pro/tmp) to select a specific machine from hosts_list, or a plain path / omit to use the default online machine.",
      inputSchema: {
        type: "object",
        properties: {
          idempotencyKey: keySchema,
          harness: idSchema,
          name: { type: "string", minLength: 1, maxLength: 80 },
          model: { type: "string", minLength: 1 },
          instructions: { type: "string", maxLength: 100_000 },
          workspace: { type: "string", minLength: 1 },
        },
        required: ["idempotencyKey", "harness"],
        additionalProperties: false,
      },
    },
    {
      name: "agents_prompt",
      description: "Send a prompt submission (turn, steer, followUp, or interrupt) to a managed agent.",
      execution: { taskSupport: "optional" },
      inputSchema: {
        type: "object",
        properties: {
          agentId: idSchema,
          requestId: keySchema,
          text: { type: "string", minLength: 1, maxLength: 100_000 },
          delivery: { type: "string", enum: ["followUp", "steer", "turn", "interrupt"] },
        },
        required: ["agentId", "requestId", "text"],
        additionalProperties: false,
      },
    },
    {
      name: "agents_submission",
      description: "Poll or long-poll (waitMs up to 30000) the status and output of a prompt submission.",
      inputSchema: {
        type: "object",
        properties: {
          agentId: idSchema,
          submissionId: idSchema,
          waitMs: { type: "integer", minimum: 0, maximum: 30_000 },
        },
        required: ["agentId", "submissionId"],
        additionalProperties: false,
      },
    },
    {
      name: "agents_history",
      description: "Read durable conversation history items for a managed agent.",
      inputSchema: {
        type: "object",
        properties: {
          agentId: idSchema,
          from: { type: "string", enum: ["start", "end"] },
          cursor: { type: "string", minLength: 1 },
          limit: { type: "integer", minimum: 1, maximum: 200 },
          format: { type: "string", minLength: 1 },
        },
        required: ["agentId"],
        additionalProperties: false,
      },
    },
    {
      name: "agents_cancel",
      description: "Cancel a specific submission or stop an agent's active turn.",
      inputSchema: {
        type: "object",
        properties: {
          agentId: idSchema,
          submissionId: idSchema,
        },
        required: ["agentId"],
        additionalProperties: false,
      },
    },
    {
      name: "agents_delete",
      description: "Archive or erase a managed agent.",
      inputSchema: {
        type: "object",
        properties: {
          agentId: idSchema,
          mode: { type: "string", enum: ["archive", "erase"] },
        },
        required: ["agentId", "mode"],
        additionalProperties: false,
      },
    },
  ];
}

// ─── Shared HTTP / JSON-RPC utilities ────────────────────────────────────────

async function parseJsonRpcRequest(request: Request): Promise<JsonRpcRequest | Response> {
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
  return body;
}

function unauthorizedWithMetadata(response: Response, metadataUrl: string): Response {
  if (response.status !== 401) return response;
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(MCP_CORS_HEADERS)) headers.set(key, value);
  headers.set("WWW-Authenticate", `Bearer resource_metadata="${metadataUrl}", scope="agents:manage"`);
  return new Response(response.body, { status: 401, headers });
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

function compareTimestampsDesc(a: unknown, b: unknown): number {
  const ta = typeof a === "string" ? Date.parse(a) : NaN;
  const tb = typeof b === "string" ? Date.parse(b) : NaN;
  if (Number.isFinite(ta) && Number.isFinite(tb)) return tb - ta;
  if (Number.isFinite(tb)) return 1;
  if (Number.isFinite(ta)) return -1;
  return 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toolSuccessResult(structuredContent: Record<string, unknown>) {
  return {
    content: [{ type: "text", text: JSON.stringify(structuredContent) }],
    structuredContent,
  };
}

function managedAgentsErrorResult(code: string, message: string, retry: "safe" | "never" | "unknown") {
  const envelope = { error: { code, message, retry } };
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(envelope) }],
    structuredContent: envelope,
  };
}

function toolErrorResult(rpcCode: number, message: string) {
  return rpcCode === -32005 || rpcCode === -32002
    ? managedAgentsErrorResult("agentUnavailable", message || "Host is offline or unavailable.", "safe")
    : managedAgentsErrorResult("internal", message || "Host outcome unknown.", "unknown");
}

function jsonResponse(body: unknown, status: number, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...PRIVATE_HEADERS,
      ...MCP_CORS_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
      ...extra,
    },
  });
}

function jsonRpcResult(id: JsonRpcId, result: unknown): Response {
  return jsonResponse({ jsonrpc: "2.0", id, result }, 200);
}

function jsonRpcError(id: JsonRpcId, code: number, message: string): Response {
  return jsonResponse({ jsonrpc: "2.0", id, error: { code, message } }, 200);
}
