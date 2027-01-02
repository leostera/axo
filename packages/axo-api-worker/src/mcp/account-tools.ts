import type { MessageOrigin, ProjectModel } from "@axo/protocol";
import { agentSessions, agentSessionsTool } from "./agent-sessions";
import { IdSchema } from "../../../../mcp/managed-agents/schema/draft/schema";
import { CLOUD_HOST_KIND } from "../cloud-host";
import { agentTextProperty } from "../mcp/agent-metadata";
import { hostIdSchema, sessionIdSchema } from "@axo/protocol/v1";
import { requireAccount, type AgentAccessLevel, type AuthExports } from "../auth/account-access";
import type { AuthEnvironment } from "../auth/config";
import { serviceName } from "../apps/service-name";
import { BUILD } from "../build";
import type { HostCommandOutcome } from "../host-do";
import { hostDOName } from "../host-do-name";
import { oauthCorsPreflight } from "../auth/mcp-oauth";
import {
  cancelInboxSubmission,
  enqueueOfflinePrompt,
  getInboxSubmission,
  hasKeystone,
  inboxRecordToWire,
  lookupIdempotentInboxSubmission,
  lookupLiveReadReceipt,
  recordAgentOwnership,
  recordLiveReadReceipt,
  removeAgentOwnership,
  type KeystoneEnv,
} from "../mcp/inbox";
import {
  decodeFleetCursor,
  mergeFleetAgentsPage,
  parseAgentSortSeconds,
  type FleetHostPage,
} from "../mcp/fleet-pagination";
import {
  FLEET_SESSIONS_CAPABILITIES,
  handleFleetSessionToolCall,
  SESSION_TOOL_NAMES,
  SESSIONS_EXTENSION_ID,
  fleetSessionToolDefinitions,
} from "../mcp/sessions-fleet";
import {
  FILE_TOOL_NAMES,
  FILE_UPLOADS_CAPABILITIES,
  FILE_UPLOADS_EXTENSION_ID,
  MCP_UI_CAPABILITIES,
  MCP_UI_EXTENSION_ID,
  fleetFileToolDefinitions,
  handleFileToolCall,
  handleResourceRead,
  handleResourcesList,
  resourceTemplatesResult,
  type AssetsMcpEnv,
} from "../mcp/resources-uploads";
import {
  AGENT_EXT_TOOL_NAMES,
  COMPUTER_USE_PROTOCOL_ID,
  FLEET_COMPUTER_USE_CAPABILITIES,
  FLEET_TERMINALS_CAPABILITIES,
  FLEET_TIMERS_CAPABILITIES,
  PROTOCOL_TOOL_NAMES,
  TERMINAL_RESOURCE_TEMPLATE,
  TERMINALS_PROTOCOL_ID,
  TIMERS_PROTOCOL_ID,
  elicitationDeadlineMs,
  fleetProtocolToolDefinitions,
  handleFleetProtocolToolCall,
  handleTerminalResourceRead,
  type McpProfile,
} from "../mcp/protocols-fleet";
import {
  FLEET_PROJECTS_CAPABILITIES,
  PROJECT_TOOL_NAMES,
  PROJECTS_EXTENSION_ID,
  checkCoordinatorDeleteGuard,
  fileCreatedSessionInProject,
  fleetProjectToolDefinitions,
  handleFleetProjectToolCall,
  resolveProjectMembersForList,
  validateProjectForCreate,
  verifyAgentDeleteProjectPrecondition,
  type FleetProjectsContext,
} from "../mcp/projects-fleet";
import {
  SUPERVISION_TOOL_NAMES,
  attachSupervisorAfterCreate,
  fleetSupervisionToolDefinitions,
  formatWireSupervision,
  handleFleetSupervisionToolCall,
  validateSupervisorForCreate,
  type FleetSupervisionContext,
  type ValidatedCreateSupervisor,
} from "../mcp/supervision-fleet";
import type { AgentRef } from "../supervision-store";
import {
  MCPFS_EVENT_TOOL_NAMES,
  mcpfsEventsListInputSchema,
  mcpfsEventsSubscribeInputSchema,
  mcpfsEventsUnsubscribeInputSchema,
  mcpfsEventToolDefinitions,
} from "../mcpfs/events";

export type ManagedAgentsMcpEnv = AuthEnvironment & KeystoneEnv & AssetsMcpEnv;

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
const VALID_AGENT_STATUSES = new Set([
  "starting",
  "idle",
  "working",
  "input_required",
  "unavailable",
  "archived",
]);

const PER_HOST_MANAGED_AGENT_ALLOWED_KEYS: Readonly<Record<string, ReadonlySet<string>>> = {
  agents_list: new Set(["status", "limit", "cursor", "agentId", "sessionId", "supervisor", "worker", "mine"]),
  agents_get: new Set(["agentId", "sessionId", "mine"]),
  agents_sessions: new Set(["agentId", "limit", "cursor"]),
  agents_create: new Set(["idempotencyKey", "harness", "name", "emoji", "purpose", "statusText", "sessionId", "model", "instructions", "workspace"]),
  agents_update: new Set(["agentId", "name", "emoji", "purpose", "statusText"]),
  agents_prompt: new Set(["agentId", "requestId", "text", "delivery", "sender", "sessionId", "mine"]),
  agents_submission: new Set(["agentId", "submissionId", "waitMs", "sessionId", "mine"]),
  agents_history: new Set(["agentId", "from", "cursor", "limit", "format", "sessionId", "mine"]),
  agents_cancel: new Set(["agentId", "submissionId", "sessionId", "mine"]),
  agents_delete: new Set(["agentId", "mode", "sessionId", "mine"]),
};

const cachedAllowedKeysByProfile = new Map<McpProfile, Map<string, ReadonlySet<string>>>();

function allowedToolKeysForProfile(profile: McpProfile): Map<string, ReadonlySet<string>> {
  let map = cachedAllowedKeysByProfile.get(profile);
  if (!map) {
    map = new Map<string, ReadonlySet<string>>();
    for (const def of fleetToolDefinitions(profile) as Array<Record<string, unknown>>) {
      if (typeof def.name !== "string") continue;
      const schema = isRecord(def.inputSchema) ? def.inputSchema : null;
      const props = schema && isRecord(schema.properties) ? Object.keys(schema.properties) : [];
      map.set(def.name, new Set(props));
    }
    cachedAllowedKeysByProfile.set(profile, map);
  }
  return map;
}

function findUnknownKeys(args: Record<string, unknown>, allowed: ReadonlySet<string>): string[] {
  return Object.keys(args).filter((key) => !allowed.has(key));
}

function unknownArgsMessage(toolName: string, unknownKeys: string[], allowed: ReadonlySet<string>): string {
  const allowedList = [...allowed].join(", ") || "none";
  return `Unknown argument(s) for ${toolName}: ${unknownKeys.join(", ")}. Allowed arguments: ${allowedList}.`;
}

function isAfterHostCursor(agent: Record<string, unknown>, hostCursor: string | undefined): boolean {
  if (!hostCursor || hostCursor === "done") return true;
  const match = /^l1:(-?\d+):(.+)$/.exec(hostCursor);
  if (!match) return true;
  const cursorTs = Number(match[1]);
  const cursorId = match[2]!;
  const rawId = typeof agent.id === "string" ? agent.id : "";
  if (!rawId) return false;
  const sortTs = parseAgentSortSeconds(agent);
  return sortTs < cursorTs || (sortTs === cursorTs && rawId < cursorId);
}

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
  command(method: string, params: unknown): Promise<HostCommandOutcome>;
  mcpCall(input: {
    accountId: string;
    clientId: string;
    frame: unknown;
    deadlineMs: number;
    access?: AgentAccessLevel;
    origin?: MessageOrigin;
    caller?: { hostId: string; sessionId: string };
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
 * - `agents_list` includes cached offline agents; `tasks/list` fans out across online machines.
 * - `agents_create` routes via `workspace: "file://<host>/<path>"` (also accepts
 *   `file://<host>:/<path>` or `<host>:/<path>`), defaulting to the most recently active online
 *   managed-agents machine when no host is encoded in `workspace`.
 * - All per-agent / per-task calls decode `<host>:<id>` and forward to that machine's HostDO.
 */
export async function serveAccountManagedAgentsMcp(
  request: Request,
  env: ManagedAgentsMcpEnv,
  exports: AuthExports,
  ctx: ExecutionContext,
  profile: McpProfile = "all",
): Promise<Response> {
  if (request.method === "OPTIONS") return oauthCorsPreflight();
  if (request.method === "DELETE") {
    return new Response(null, { status: 204, headers: { ...PRIVATE_HEADERS, ...MCP_CORS_HEADERS } });
  }
  if (request.method !== "POST") {
    return jsonResponse({ error: "Method Not Allowed" }, 405, { Allow: "POST, DELETE, OPTIONS" });
  }

  const reqUrl = new URL(request.url);
  const origin = reqUrl.origin;
  const caller = await requireAccount(request, env, exports, "change");
  if (caller instanceof Response) {
    return unauthorizedWithMetadata(
      caller,
      `${origin}/.well-known/oauth-protected-resource${reqUrl.pathname}`,
    );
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
  const access = caller.agentAccess;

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
      const caps = {
        ...(await discoverFleetCapabilities(caller.accountId, clientId, access, hosts, ctx)),
        ...(hasKeystone(env) ? { offlineQueue: true } : {}),
        supervision: true,
        sessions: true,
      };
      const onlineNames = hosts.filter((h) => h.online).map((h) => h.name);
      const hostHint = onlineNames.length
        ? `Online machines: ${onlineNames.join(", ")}.`
        : "No machines are currently online.";
      const extMap: Record<string, unknown> =
        profile === "managed-agents"
          ? { [EXTENSION_ID]: caps, [TASKS_EXTENSION_ID]: {} }
          : profile === "timers"
            ? { [TIMERS_PROTOCOL_ID]: FLEET_TIMERS_CAPABILITIES }
            : profile === "terminals"
              ? { [TERMINALS_PROTOCOL_ID]: FLEET_TERMINALS_CAPABILITIES }
              : profile === "computer-use"
                ? { [COMPUTER_USE_PROTOCOL_ID]: FLEET_COMPUTER_USE_CAPABILITIES }
                : profile === "projects"
                  ? { [PROJECTS_EXTENSION_ID]: FLEET_PROJECTS_CAPABILITIES }
                  : profile === "elicitations"
                    ? {}
                    : {
                        [EXTENSION_ID]: caps,
                        [SESSIONS_EXTENSION_ID]: FLEET_SESSIONS_CAPABILITIES,
                        [PROJECTS_EXTENSION_ID]: FLEET_PROJECTS_CAPABILITIES,
                        [TASKS_EXTENSION_ID]: {},
                        [MCP_UI_EXTENSION_ID]: MCP_UI_CAPABILITIES,
                        [FILE_UPLOADS_EXTENSION_ID]: FILE_UPLOADS_CAPABILITIES,
                        [TIMERS_PROTOCOL_ID]: FLEET_TIMERS_CAPABILITIES,
                        [TERMINALS_PROTOCOL_ID]: FLEET_TERMINALS_CAPABILITIES,
                        [COMPUTER_USE_PROTOCOL_ID]: FLEET_COMPUTER_USE_CAPABILITIES,
                      };
      const instructions =
        profile === "managed-agents"
          ? `Axo managed-agents MCP server. ${hostHint} ` +
            "Call hosts_list to see machines on this account. Pass workspace as file://<host>/<path> in agents_create to target a specific machine. " +
            "Pass supervisor: \"<host>:<sessionId>\" in agents_create (or call agents_supervise) to receive automatic [Supervision: completed|blocked|failed] signals without polling loops. " +
            "Use agents_update to keep your name/emoji concise, purpose (what you are working on), and statusText (short current progress) fresh; null clears purpose/statusText. " +
            "Agent and submission IDs are formatted as <host>:<id> and route automatically."
          : `Axo account MCP server (managed-agents, sessions, projects, resources/uploads, timers, terminals, computer-use). ${hostHint} ` +
            "Call hosts_list to see all machines on this account and projects_list / projects_get to inspect projects. " +
            "Pass workspace as file://<host>/<path> in agents_create or sessions_create to target a specific machine (for example file://old_macbook_pro/tmp), " +
            "and pass projectId in agents_create (or call projects_move) to file sessions into a project. " +
            "Pass supervisor: \"<host>:<sessionId>\" in agents_create (or call agents_supervise) to receive automatic [Supervision: completed|blocked|failed] signals without polling loops. " +
            "Use agents_update to keep your name/emoji concise, purpose (what you are working on), and statusText (short current progress) fresh; null clears purpose/statusText. " +
            "Use widget_create to create and publish an interactive sandboxed HTML widget (`ui://axo/widget/<sha256>`). " +
            "Agent, session, timer, terminal, and submission IDs are formatted as <host>:<id> and route automatically.";
      return jsonRpcResult(body.id, {
        protocolVersion,
        capabilities: {
          tools: {},
          resources: { listChanged: false },
          extensions: extMap,
          experimental: extMap,
        },
        serverInfo: {
          name: profile === "all" ? "axo" : `axo-${profile}`,
          version: BUILD,
        },
        instructions,
      });
    }

    case "tools/list":
      return jsonRpcResult(body.id, { tools: fleetToolDefinitions(profile) });

    case "tools/call":
      return handleAccountToolCall(
        request.url,
        env,
        exports,
        body,
        caller.accountId,
        caller.sessionDigest,
        clientId,
        access,
        hosts,
        ctx,
        profile,
      );

    case "resources/list": {
      const params = isRecord(body.params) ? body.params : {};
      const result = await handleResourcesList(caller.accountId, params, ctx);
      return jsonRpcResult(body.id, result);
    }

    case "resources/templates/list": {
      const base = resourceTemplatesResult();
      const templates =
        profile === "terminals"
          ? [TERMINAL_RESOURCE_TEMPLATE]
          : profile === "all"
            ? [...base.resourceTemplates, TERMINAL_RESOURCE_TEMPLATE]
            : base.resourceTemplates;
      return jsonRpcResult(body.id, { resourceTemplates: templates });
    }

    case "resources/read": {
      const uri = isRecord(body.params) && typeof body.params.uri === "string" ? body.params.uri : "";
      if (!uri) return jsonRpcError(body.id, -32602, "resources/read requires params.uri");
      if (uri.startsWith("terminal://")) {
        const outcome = await handleTerminalResourceRead(
          {
            hosts,
            callHost: (hostId, frame, deadlineMs) =>
              callHostMcp(caller.accountId, hostId, clientId, access, frame, deadlineMs, ctx),
            findHostByRef: (ref) => findHostByRef(hosts, ref),
            encodeFleetId,
            decodeFleetId,
          },
          uri,
        );
        return outcome.ok
          ? jsonRpcResult(body.id, { contents: outcome.contents })
          : jsonRpcError(body.id, outcome.code, outcome.message);
      }
      const outcome = await handleResourceRead(env, caller.accountId, uri, ctx);
      return outcome.ok
        ? jsonRpcResult(body.id, { contents: outcome.contents })
        : jsonRpcError(body.id, outcome.code, outcome.message);
    }

    case "tasks/list":
      return handleFleetTasksList(body, caller.accountId, clientId, access, hosts, ctx);

    case "tasks/get":
    case "tasks/cancel":
    case "tasks/result":
      return handleFleetTaskMethod(body, caller.accountId, clientId, access, hosts, ctx);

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
  env: ManagedAgentsMcpEnv,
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

  const clientId = sanitizeClientId(caller.sessionDigest);
  const access = caller.agentAccess;

  if ((!target.online || target.kind === CLOUD_HOST_KIND) && body.method === "tools/list") {
    const tools = fleetToolDefinitions().filter(tool => typeof tool.name === "string" && Object.hasOwn(PER_HOST_MANAGED_AGENT_ALLOWED_KEYS, tool.name));
    return jsonRpcResult(body.id, { tools });
  }
  if ((!target.online || target.kind === CLOUD_HOST_KIND) && (body.method === "initialize" || body.method === "server/discover")) {
    const settings = { ...DEFAULT_MANAGED_AGENTS_CAPABILITIES, sessions: true,
      ...(hasKeystone(env) ? { offlineQueue: true } : {}) };
    const extensions = { [EXTENSION_ID]: settings };
    return jsonRpcResult(body.id, { protocolVersion: SUPPORTED_PROTOCOL_VERSIONS[0],
      serverInfo: { name: "axo-host", version: BUILD }, capabilities: { tools: {}, extensions, experimental: extensions } });
  }

  if (
    body.method === "tools/call" &&
    isRecord(body.params) &&
    typeof body.params.name === "string"
  ) {
    if (body.params.arguments !== undefined && !isRecord(body.params.arguments)) {
      return jsonRpcError(body.id ?? null, -32602, "tools/call params.arguments must be an object");
    }
    const toolName = body.params.name;
    const rawArgs = isRecord(body.params.arguments) ? body.params.arguments : {};
    // Bridge IDs are fleet-qualified even on a per-host endpoint. Preserve legacy raw session IDs,
    // but route qualified ones through the account bridge so cross-host forks remain directly usable.
    if (SESSION_TOOL_NAMES.has(toolName) && ["sessionId", "sourceSessionId", "parentSessionId"].some(key =>
      typeof rawArgs[key] === "string" && decodeFleetId(rawArgs[key] as string))) {
      return handleAccountToolCall(request.url, env, exports, body, caller.accountId, caller.sessionDigest,
        clientId, access, hosts, ctx, "all");
    }
    const perHostAllowed = PER_HOST_MANAGED_AGENT_ALLOWED_KEYS[toolName];
    if (perHostAllowed) {
      const unknown = findUnknownKeys(rawArgs, perHostAllowed);
      if (unknown.length > 0) {
        return jsonRpcResult(
          body.id ?? null,
          managedAgentsErrorResult("unsupported", unknownArgsMessage(toolName, unknown, perHostAllowed), "never"),
        );
      }
      if (toolName === "agents_sessions") {
        return respondAgentSessions(body.id ?? null, rawArgs, target, hosts, caller.accountId, clientId, access, exports, ctx, false);
      }
      if (toolName === "agents_delete") {
        if (rawArgs.mode !== "archive" && rawArgs.mode !== "erase") {
          return jsonRpcResult(
            body.id ?? null,
            managedAgentsErrorResult("unsupported", 'mode must be "archive" or "erase".', "never"),
          );
        }
        if (typeof rawArgs.agentId === "string" && rawArgs.agentId.length > 0) {
          const guard = await checkCoordinatorDeleteGuard(
            exports,
            caller.accountId,
            { hostId: target.hostId, sessionId: rawArgs.agentId },
            rawArgs.mode,
          );
          if (!guard.ok) {
            return jsonRpcResult(
              body.id ?? null,
              managedAgentsErrorResult(guard.code, guard.message, guard.retry),
            );
          }
        }
      }
      return executeManagedAgentToolOnHost({
        env,
        rpcId: body.id ?? null,
        body,
        toolName,
        rawArgs,
        accountId: caller.accountId,
        clientId,
        access,
        target,
        fleetHostName: null,
        ctx,
      });
    }
    if (toolName === "sessions_delete" && typeof rawArgs.sessionId === "string" && rawArgs.sessionId.length > 0) {
      const guard = await checkCoordinatorDeleteGuard(
        exports,
        caller.accountId,
        { hostId: target.hostId, sessionId: rawArgs.sessionId },
        rawArgs.mode,
      );
      if (!guard.ok) {
        return jsonRpcResult(
          body.id ?? null,
          managedAgentsErrorResult(
            guard.code === "agentUnavailable" ? "internal" : "unsupported",
            guard.message,
            guard.code === "agentUnavailable" ? "unknown" : "never",
          ),
        );
      }
    }
  }

  const deadlineMs = computeDeadlineMs(body);
  const outcome = await callHostMcp(caller.accountId, target.hostId, clientId, access, body, deadlineMs, ctx);

  if ("error" in outcome) {
    if (body.method === "tools/call") {
      return jsonRpcResult(body.id, toolErrorResult(outcome.error.code, outcome.error.message));
    }
    return jsonRpcError(body.id, outcome.error.code, outcome.error.message);
  }

  if (isRecord(outcome.result) && "response" in outcome.result) {
    const resp = outcome.result.response;
    if (body.method === "tools/list" && isRecord(resp) && isRecord(resp.result) && Array.isArray(resp.result.tools)) {
      // Old daemons know neither cloud-owned fields nor metadata-only updates. Advertise the
      // Worker contract, which this endpoint executes, without upgrading the daemon.
      const tools = resp.result.tools.filter(tool => !isRecord(tool) || (tool.name !== "agents_update" && tool.name !== "agents_sessions")).map(tool => {
        if (!isRecord(tool) || !isRecord(tool.inputSchema)) return tool;
        if (tool.name === "agents_create") {
          return { ...tool, inputSchema: { ...tool.inputSchema, properties: {
            ...(isRecord(tool.inputSchema.properties) ? tool.inputSchema.properties : {}),
            purpose: agentTextProperty, statusText: agentTextProperty,
            sessionId: { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9_.:-]+$" },
          } } };
        }
        if (tool.name === "agents_prompt") {
          return { ...tool, inputSchema: { ...tool.inputSchema, properties: {
            ...(isRecord(tool.inputSchema.properties) ? tool.inputSchema.properties : {}),
            sender: promptSenderProperty,
          } } };
        }
        return tool;
      });
      const update = fleetProtocolToolDefinitions().find(tool => tool.name === "agents_update");
      if (update) tools.push(update);
      tools.push(agentSessionsTool);
      resp.result.tools = tools;
    }
    if (
      (body.method === "initialize" || body.method === "server/discover") &&
      isRecord(resp) &&
      isRecord(resp.result) &&
      isRecord(resp.result.capabilities)
    ) {
      injectManagedAgentsBridgeCapabilities(resp.result.capabilities, hasKeystone(env));
    }
    return jsonResponse(resp, 200);
  }
  return jsonRpcError(body.id, -32603, "Malformed host MCP response");
}

// ─── Account-wide fleet routing ──────────────────────────────────────────────

/** Worker-internal entry point. Authentication/ownership is established by the caller, never by model arguments. */
export async function callAccountTool(input: {
  accountId: string;
  clientId: string;
  sessionDigest: string;
  name: string;
  args: Record<string, unknown>;
  env: ManagedAgentsMcpEnv;
  exports: AuthExports;
  ctx: ExecutionContext;
  callerAgent?: AgentRef;
}): Promise<unknown> {
  const hosts = await listResolvedHosts(input.accountId, input.exports, input.ctx);
  if (!hosts) throw new Error("Account directory unavailable");
  const response = await handleAccountToolCall(
    "https://axo.leostera.dev/mcp", input.env, input.exports,
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: input.name, arguments: input.args } },
    input.accountId, input.sessionDigest, input.clientId, "all", hosts, input.ctx, undefined, input.callerAgent,
  );
  const envelope = await response.json() as { result?: unknown; error?: unknown };
  return envelope.error ? { isError: true, error: envelope.error } : envelope.result;
}

async function handleAccountToolCall(
  requestUrl: string,
  env: ManagedAgentsMcpEnv,
  exports: AuthExports,
  body: JsonRpcRequest,
  accountId: string,
  sessionDigest: string,
  clientId: string,
  access: AgentAccessLevel,
  hosts: ResolvedHost[],
  ctx: ExecutionContext,
  profile: McpProfile = "all",
  callerAgent?: AgentRef,
): Promise<Response> {
  if (!isRecord(body.params) || typeof body.params.name !== "string") {
    return jsonRpcError(body.id ?? null, -32602, "tools/call requires params.name");
  }
  if (body.params.arguments !== undefined && !isRecord(body.params.arguments)) {
    return jsonRpcError(body.id ?? null, -32602, "tools/call params.arguments must be an object");
  }
  const toolName = body.params.name;
  const rawArgs = isRecord(body.params.arguments) ? body.params.arguments : {};

  // Strictly reject unknown/unrecognized argument keys for every tool exposed on this profile.
  const allowedArgsForTool = allowedToolKeysForProfile(profile).get(toolName);
  if (allowedArgsForTool) {
    const unknownKeys = findUnknownKeys(rawArgs, allowedArgsForTool);
    if (unknownKeys.length > 0) {
      const msg = unknownArgsMessage(toolName, unknownKeys, allowedArgsForTool);
      if (PROJECT_TOOL_NAMES.has(toolName)) {
        const envelope = { error: { code: "invalid_argument", message: msg, retry: "never" } };
        return jsonRpcResult(body.id ?? null, {
          isError: true,
          content: [{ type: "text", text: JSON.stringify(envelope) }],
          structuredContent: envelope,
        });
      }
      if (FILE_TOOL_NAMES.has(toolName)) {
        const envelope = { error: { code: "invalidInput", message: msg } };
        return jsonRpcResult(body.id ?? null, {
          isError: true,
          content: [{ type: "text", text: JSON.stringify(envelope) }],
          structuredContent: envelope,
        });
      }
      if (PROTOCOL_TOOL_NAMES.has(toolName) && !AGENT_EXT_TOOL_NAMES.has(toolName)) {
        const envelope = { error: { code: "invalid_argument", message: msg, retry: "never" } };
        return jsonRpcResult(body.id ?? null, {
          isError: true,
          content: [{ type: "text", text: JSON.stringify(envelope) }],
          structuredContent: envelope,
        });
      }
      return jsonRpcResult(body.id ?? null, managedAgentsErrorResult("unsupported", msg, "never"));
    }
  }

  const projectsContext = (): FleetProjectsContext => ({
    accountId,
    sessionDigest,
    access,
    hosts,
    exports,
    findHostByRef: (ref) => findHostByRef(hosts, ref),
    encodeFleetId,
  });

  const resolveSession = async (sessionId: string): Promise<AgentRef | null> => {
    const resolved = await resolveSessionAcrossHosts(hosts, sessionId, accountId, clientId, access, ctx);
    return resolved ? resolved.ref : null;
  };

  const supervisionContext = (): FleetSupervisionContext => ({
    accountId,
    access,
    hosts,
    exports,
    ctx,
    findHostByRef: (ref) => findHostByRef(hosts, ref),
    encodeFleetId,
    decodeFleetId,
    ...(callerAgent ? { callerAgent } : {}),
    resolveSession,
  });

  if (SUPERVISION_TOOL_NAMES.has(toolName)) {
    if (profile !== "all" && profile !== "managed-agents") {
      return jsonRpcError(body.id ?? null, -32602, `Tool ${toolName} is not exposed on /mcp/${profile}`);
    }
    const result = await handleFleetSupervisionToolCall(supervisionContext(), toolName, rawArgs);
    return jsonRpcResult(body.id ?? null, result);
  }

  if (MCPFS_EVENT_TOOL_NAMES.has(toolName)) {
    if (profile !== "all") {
      return jsonRpcError(body.id ?? null, -32602, `Tool ${toolName} is not exposed on /mcp/${profile}`);
    }
    if (access !== "all") {
      return jsonRpcResult(
        body.id ?? null,
        managedAgentsErrorResult("forbidden", "mcpfs event subscription tools require full account access (agents:manage scope).", "never"),
      );
    }
    const result = await handleFleetMcpfsEventToolCall(accountId, toolName, rawArgs, ctx);
    return jsonRpcResult(body.id ?? null, result);
  }

  if (PROJECT_TOOL_NAMES.has(toolName)) {
    if (profile !== "all" && profile !== "projects") {
      return jsonRpcError(body.id ?? null, -32602, `Tool ${toolName} is not exposed on /mcp/${profile}`);
    }
    const result = await handleFleetProjectToolCall(projectsContext(), toolName, rawArgs);
    return jsonRpcResult(body.id ?? null, result);
  }

  if (FILE_TOOL_NAMES.has(toolName)) {
    if (profile !== "all") {
      return jsonRpcError(body.id ?? null, -32602, `Tool ${toolName} is not exposed on /mcp/${profile}`);
    }
    const { content, structuredContent, _meta, isError } = await handleFileToolCall(
      requestUrl,
      env,
      accountId,
      clientId,
      toolName,
      rawArgs,
      ctx,
    );
    return jsonRpcResult(body.id ?? null, {
      content: content ?? [{ type: "text", text: JSON.stringify(structuredContent) }],
      structuredContent,
      ...(_meta ? { _meta } : {}),
      ...(isError ? { isError: true } : {}),
    });
  }

  if (PROTOCOL_TOOL_NAMES.has(toolName)) {
    const allowedByProfile =
      profile === "all" ||
      (profile === "timers" && toolName.startsWith("timers_")) ||
      (profile === "terminals" && toolName.startsWith("terminals_")) ||
      (profile === "computer-use" && toolName.startsWith("computer_")) ||
      (profile === "elicitations" && toolName === "elicitation_create");
    if (!allowedByProfile) {
      return jsonRpcError(body.id ?? null, -32602, `Tool ${toolName} is not exposed on /mcp/${profile}`);
    }
    const result = await handleFleetProtocolToolCall(
      {
        hosts,
        callHost: (hostId, frame, deadlineMs) =>
          callHostMcp(accountId, hostId, clientId, access, frame, deadlineMs, ctx, undefined, callerAgent),
        findHostByRef: (ref) => findHostByRef(hosts, ref),
        encodeFleetId,
        decodeFleetId,
        ...(callerAgent ? { callerAgent } : {}),
      },
      body.id ?? null,
      toolName,
      rawArgs,
    );
    return jsonRpcResult(body.id ?? null, result);
  }

  if (SESSION_TOOL_NAMES.has(toolName)) {
    if (profile !== "all") {
      return jsonRpcError(body.id ?? null, -32602, `Tool ${toolName} is not exposed on /mcp/${profile}`);
    }
    const result = await handleFleetSessionToolCall(
      {
        accountId,
        clientId,
        access,
        hosts,
        exports,
        callHost: (hostId, frame, deadlineMs) =>
          callHostMcp(accountId, hostId, clientId, access, frame, deadlineMs, ctx),
        findHostByRef: (ref) => findHostByRef(hosts, ref),
        parseWorkspaceTarget: (ws) => parseWorkspaceTarget(ws, hosts),
        pickDefaultHost: () => pickDefaultManagedAgentsHost(accountId, clientId, hosts, ctx),
        encodeFleetId,
        decodeFleetId,
      },
      body.id ?? null,
      toolName,
      rawArgs,
    );
    return jsonRpcResult(body.id ?? null, result);
  }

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

  if (toolName === "agents_sessions") {
    if (profile !== "all" && profile !== "managed-agents") return jsonRpcError(body.id ?? null, -32602, `Tool ${toolName} is not exposed on /mcp/${profile}`);
    const decoded = typeof rawArgs.agentId === "string" ? decodeFleetId(rawArgs.agentId) : null;
    const target = decoded && findHostByRef(hosts, decoded.hostName);
    if (!decoded || !target) return jsonRpcResult(body.id ?? null, managedAgentsErrorResult("unknownAgent", "Unknown agent.", "never"));
    return respondAgentSessions(body.id ?? null, { ...rawArgs, agentId: decoded.rawId }, target, hosts,
      accountId, clientId, access, exports, ctx, true);
  }

  if (toolName === "agents_list") {
    if (profile !== "all" && profile !== "managed-agents") {
      return jsonRpcError(body.id ?? null, -32602, `Tool ${toolName} is not exposed on /mcp/${profile}`);
    }
    return handleFleetAgentsList(
      body.id ?? null,
      rawArgs,
      accountId,
      clientId,
      access,
      hosts,
      ctx,
      projectsContext(),
      profile,
      callerAgent,
    );
  }

  if (toolName === "agents_create") {
    if (profile !== "all" && profile !== "managed-agents") {
      return jsonRpcError(body.id ?? null, -32602, `Tool ${toolName} is not exposed on /mcp/${profile}`);
    }
    return handleFleetAgentsCreate(
      env,
      body,
      rawArgs,
      accountId,
      clientId,
      access,
      hosts,
      ctx,
      projectsContext(),
      supervisionContext(),
      profile,
    );
  }

  if (
    toolName === "agents_get" ||
    toolName === "agents_prompt" ||
    toolName === "agents_submission" ||
    toolName === "agents_history" ||
    toolName === "agents_cancel" ||
    toolName === "agents_delete"
  ) {
    if (profile !== "all" && profile !== "managed-agents") {
      return jsonRpcError(body.id ?? null, -32602, `Tool ${toolName} is not exposed on /mcp/${profile}`);
    }
    return handleFleetTargetedAgentTool(
      env,
      exports,
      body,
      toolName,
      rawArgs,
      accountId,
      clientId,
      access,
      hosts,
      ctx,
      projectsContext(),
      supervisionContext(),
      profile,
      callerAgent,
    );
  }

  return jsonRpcError(body.id ?? null, -32602, `Unknown tool: ${toolName}`);
}

async function respondAgentSessions(
  rpcId: JsonRpcId, args: Record<string, unknown>, target: ResolvedHost, hosts: ResolvedHost[],
  accountId: string, clientId: string, access: AgentAccessLevel, exports: AuthExports, ctx: ExecutionContext, fleet: boolean,
): Promise<Response> {
  const manager = exports.AxoAccountManager?.getByName(accountId);
  if (!manager?.branchList) return jsonRpcResult(rpcId, managedAgentsErrorResult("internal", "Session directory unavailable.", "safe"));
  const result = await agentSessions({
    host: target, hosts, access,
    branchList: ref => manager.branchList!(ref),
    callHost: (hostId, name, arguments_) => callHostMcp(accountId, hostId, clientId, access,
      { jsonrpc: "2.0", id: rpcId, method: "tools/call", params: { name, arguments: arguments_ } }, 8_000, ctx),
  }, args);
  if (fleet && isRecord(result.structuredContent) && typeof result.structuredContent.agentId === "string") {
    const data = { ...result.structuredContent, agentId: encodeFleetId(target.name, result.structuredContent.agentId) };
    return jsonRpcResult(rpcId, { ...result, structuredContent: data, content: [{ type: "text", text: JSON.stringify(data) }] });
  }
  return jsonRpcResult(rpcId, result);
}

async function handleFleetAgentsList(
  rpcId: JsonRpcId,
  args: Record<string, unknown>,
  accountId: string,
  clientId: string,
  access: AgentAccessLevel,
  hosts: ResolvedHost[],
  ctx: ExecutionContext,
  projectsCtx: FleetProjectsContext,
  profile: McpProfile = "all",
  callerAgent?: AgentRef,
): Promise<Response> {
  let limit = 50;
  if (args.limit !== undefined) {
    if (typeof args.limit !== "number" || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > 100) {
      return jsonRpcResult(
        rpcId,
        managedAgentsErrorResult("limitExceeded", "limit must be between 1 and 100", "never"),
      );
    }
    limit = args.limit;
  }

  if (args.status !== undefined) {
    if (
      !Array.isArray(args.status) ||
      args.status.length === 0 ||
      !args.status.every((s) => typeof s === "string" && VALID_AGENT_STATUSES.has(s))
    ) {
      return jsonRpcResult(
        rpcId,
        managedAgentsErrorResult(
          "unsupported",
          "status must be a non-empty array of valid agent statuses.",
          "never",
        ),
      );
    }
  }

  if (args.mine !== undefined && typeof args.mine !== "boolean") {
    return jsonRpcResult(rpcId, managedAgentsErrorResult("unsupported", "mine must be a boolean.", "never"));
  }
  const mine = args.mine === true;
  for (const field of ["agentId", "sessionId", "supervisor", "worker"] as const) {
    const value = args[field];
    if (value !== undefined && (typeof value !== "string" || value.trim().length === 0)) {
      return jsonRpcResult(
        rpcId,
        managedAgentsErrorResult("unsupported", `${field} must be a non-empty string.`, "never"),
      );
    }
  }
  if (args.supervisor !== undefined && args.worker !== undefined) {
    return jsonRpcResult(
      rpcId,
      managedAgentsErrorResult("unsupported", "Provide supervisor or worker, not both.", "never"),
    );
  }
  if (mine && (args.agentId !== undefined || args.supervisor !== undefined || args.worker !== undefined)) {
    return jsonRpcResult(
      rpcId,
      managedAgentsErrorResult("unsupported", "mine cannot be combined with agentId, supervisor, or worker.", "never"),
    );
  }

  let frontier: Record<string, string> = {};
  if (args.cursor !== undefined) {
    if (typeof args.cursor !== "string" || args.cursor.length === 0) {
      return jsonRpcResult(
        rpcId,
        managedAgentsErrorResult("unsupported", "Invalid pagination cursor.", "never"),
      );
    }
    const decoded = decodeFleetCursor(args.cursor);
    if (decoded === null) {
      return jsonRpcResult(
        rpcId,
        managedAgentsErrorResult("unsupported", "Invalid pagination cursor.", "never"),
      );
    }
    frontier = decoded;
  }

  let projectMembersByHost: Map<string, Set<string>> | null = null;
  if (args.projectId !== undefined) {
    if (profile === "managed-agents") {
      return jsonRpcResult(
        rpcId,
        managedAgentsErrorResult("unsupported", "projectId is not supported on /mcp/managed-agents.", "never"),
      );
    }
    const resolved = await resolveProjectMembersForList(projectsCtx, args.projectId);
    if (!resolved.ok) {
      return jsonRpcResult(
        rpcId,
        managedAgentsErrorResult(resolved.code, resolved.message, resolved.retry),
      );
    }
    if (resolved.membersByHost.size === 0) {
      return jsonRpcResult(rpcId, toolSuccessResult({ agents: [] }));
    }
    projectMembersByHost = resolved.membersByHost;
  }

  let supervisionMembersByHost: Map<string, Set<string>> | null = null;
  if (mine || args.supervisor !== undefined || args.worker !== undefined) {
    const manager = projectsCtx.exports.AxoAccountManager?.getByName(accountId);
    if (!manager?.supervisionsList) {
      return jsonRpcResult(
        rpcId,
        managedAgentsErrorResult("internal", "Account directory does not support supervision.", "unknown"),
      );
    }
    const allowed = new Map<string, Set<string>>();
    const addRef = (ref: AgentRef) => {
      let set = allowed.get(ref.hostId);
      if (!set) {
        set = new Set();
        allowed.set(ref.hostId, set);
      }
      set.add(ref.sessionId);
    };
    if (mine) {
      const self = await resolveSelfTarget(args, callerAgent, hosts, accountId, clientId, access, ctx);
      if (!self.ok) {
        return jsonRpcResult(rpcId, managedAgentsErrorResult(self.code, self.message, "never"));
      }
      addRef(self.ref);
      const [asSupervisor, asWorker] = await Promise.all([
        manager.supervisionsList({ supervisor: self.ref }),
        manager.supervisionsList({ worker: self.ref }),
      ]);
      const byId = new Map(asSupervisor.map((sup) => [sup.id, sup]));
      for (const sup of asWorker) byId.set(sup.id, sup);
      for (const sup of byId.values()) {
        addRef(sup.supervisor);
        addRef(sup.worker);
      }
    } else if (args.supervisor !== undefined) {
      const resolved = await resolveAgentTarget(args.supervisor, args, callerAgent, hosts, accountId, clientId, access, ctx);
      if (!resolved.ok) {
        if (resolved.code === "unknownAgent") return jsonRpcResult(rpcId, toolSuccessResult({ agents: [] }));
        return jsonRpcResult(rpcId, managedAgentsErrorResult(resolved.code, resolved.message, "never"));
      }
      const sups = await manager.supervisionsList({ supervisor: resolved.ref });
      for (const sup of sups) addRef(sup.worker);
    } else {
      const resolved = await resolveAgentTarget(args.worker, args, callerAgent, hosts, accountId, clientId, access, ctx);
      if (!resolved.ok) {
        if (resolved.code === "unknownAgent") return jsonRpcResult(rpcId, toolSuccessResult({ agents: [] }));
        return jsonRpcResult(rpcId, managedAgentsErrorResult(resolved.code, resolved.message, "never"));
      }
      const sups = await manager.supervisionsList({ worker: resolved.ref });
      for (const sup of sups) addRef(sup.supervisor);
    }
    if (allowed.size === 0) return jsonRpcResult(rpcId, toolSuccessResult({ agents: [] }));
    supervisionMembersByHost = allowed;
  }

  let membersByHost: Map<string, Set<string>> | null = null;
  if (projectMembersByHost && supervisionMembersByHost) {
    membersByHost = new Map();
    for (const [hostId, projectSet] of projectMembersByHost) {
      const supervisionSet = supervisionMembersByHost.get(hostId);
      if (!supervisionSet) continue;
      const intersection = new Set([...projectSet].filter((id) => supervisionSet.has(id)));
      if (intersection.size > 0) membersByHost.set(hostId, intersection);
    }
    if (membersByHost.size === 0) return jsonRpcResult(rpcId, toolSuccessResult({ agents: [] }));
  } else {
    membersByHost = projectMembersByHost ?? supervisionMembersByHost;
  }

  if (args.agentId !== undefined) {
    const resolved = await resolveAgentTarget(args.agentId, args, callerAgent, hosts, accountId, clientId, access, ctx);
    if (!resolved.ok) {
      if (resolved.code === "unknownAgent") return jsonRpcResult(rpcId, toolSuccessResult({ agents: [] }));
      return jsonRpcResult(rpcId, managedAgentsErrorResult(resolved.code, resolved.message, "never"));
    }
    const { target, ref } = resolved;
    if (membersByHost) {
      const hostSet = membersByHost.get(ref.hostId);
      if (!hostSet || !hostSet.has(ref.sessionId)) {
        return jsonRpcResult(rpcId, toolSuccessResult({ agents: [] }));
      }
    }
    const outcome = await callHostMcp(
      accountId,
      target.hostId,
      clientId,
      access,
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "agents_get", arguments: { agentId: ref.sessionId } } },
      8_000,
      ctx,
    );
    const payload = extractHostToolPayload(outcome);
    if (!payload) {
      return jsonRpcResult(
        rpcId,
        managedAgentsErrorResult("agentUnavailable", `Machine "${target.name}" is unreachable.`, "safe"),
      );
    }
    if (payload.isError) {
      const err = isRecord(payload.data) && isRecord(payload.data.error) ? payload.data.error : null;
      if (err && err.code === "unknownAgent") {
        return jsonRpcResult(rpcId, toolSuccessResult({ agents: [] }));
      }
      const code = err && typeof err.code === "string" ? err.code : "internal";
      const message = err && typeof err.message === "string" ? err.message : "Could not read the agent.";
      const retry = err && (err.retry === "safe" || err.retry === "unknown" || err.retry === "never")
        ? err.retry : "unknown";
      return jsonRpcResult(rpcId, managedAgentsErrorResult(code, message, retry));
    }
    if (!isRecord(payload.data) || !isRecord(payload.data.agent)) {
      return jsonRpcResult(rpcId, managedAgentsErrorResult("internal", "Malformed agent response.", "unknown"));
    }
    const agent = payload.data.agent;
    if (args.status !== undefined) {
      const statuses = args.status as string[];
      if (typeof agent.status !== "string" || !statuses.includes(agent.status)) {
        return jsonRpcResult(rpcId, toolSuccessResult({ agents: [] }));
      }
    }
    return jsonRpcResult(rpcId, toolSuccessResult({ agents: [rewriteAgentForFleet(target.name, agent)] }));
  }

  const queryHosts = hosts.filter((h) => {
    if (frontier[h.hostId] === "done") return false;
    if (membersByHost !== null) {
      const members = membersByHost.get(h.hostId);
      if (!members || members.size === 0) return false;
    }
    return true;
  });

  const hostPages = await Promise.all(
    queryHosts.map(async (host): Promise<FleetHostPage> => {
      const memberSet = membersByHost?.get(host.hostId) ?? null;
      if (!memberSet) {
        const hostArgs: Record<string, unknown> = { limit };
        if (args.status !== undefined) hostArgs.status = args.status;
        const hostCursor = frontier[host.hostId];
        if (hostCursor) hostArgs.cursor = hostCursor;
        const frame = {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "agents_list", arguments: hostArgs },
        };
        const outcome = await callHostMcp(accountId, host.hostId, clientId, access, frame, 8_000, ctx);
        const result = extractHostToolPayload(outcome);
        if (!result || result.isError || !isRecord(result.data) || !Array.isArray(result.data.agents)) {
          return { hostId: host.hostId, hostName: host.name, agents: [] };
        }
        const rawAgents = result.data.agents.filter(isRecord);
        const nextCursor =
          typeof result.data.nextCursor === "string" && result.data.nextCursor.length > 0
            ? result.data.nextCursor
            : undefined;
        return {
          hostId: host.hostId,
          hostName: host.name,
          agents: rawAgents,
          ...(nextCursor ? { nextCursor } : {}),
        };
      }

      // Filtered query: paginate through the host until all matching members on this host
      // are found or the host is exhausted, so members beyond the first unfiltered page are never missed.
      const matched: Array<Record<string, unknown>> = [];
      const seenIds = new Set<string>();
      const startCursor = frontier[host.hostId];
      let pageCursor = startCursor;
      let trailingCursor: string | undefined;
      const MAX_FILTERED_PAGES = 20;

      for (let page = 0; page < MAX_FILTERED_PAGES; page += 1) {
        const hostArgs: Record<string, unknown> = { limit: 100 };
        if (args.status !== undefined) hostArgs.status = args.status;
        if (pageCursor) hostArgs.cursor = pageCursor;
        const frame = {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "agents_list", arguments: hostArgs },
        };
        const outcome = await callHostMcp(accountId, host.hostId, clientId, access, frame, 8_000, ctx);
        const result = extractHostToolPayload(outcome);
        if (!result || result.isError || !isRecord(result.data) || !Array.isArray(result.data.agents)) {
          trailingCursor = undefined;
          break;
        }
        for (const item of result.data.agents) {
          if (!isRecord(item)) continue;
          const rawId = typeof item.id === "string" ? item.id : "";
          const rawSid = typeof item.sessionId === "string" ? item.sessionId : "";
          const isMember = (rawId && memberSet.has(rawId)) || (rawSid && memberSet.has(rawSid));
          if (!isMember) continue;
          const dedupId = rawId || rawSid;
          if (seenIds.has(dedupId)) continue;
          seenIds.add(dedupId);
          if (isAfterHostCursor(item, startCursor)) {
            matched.push(item);
          }
        }
        const nextCursor =
          typeof result.data.nextCursor === "string" && result.data.nextCursor.length > 0
            ? result.data.nextCursor
            : undefined;
        if (!nextCursor || seenIds.size >= memberSet.size || nextCursor === pageCursor) {
          trailingCursor = undefined;
          break;
        }
        pageCursor = nextCursor;
        trailingCursor = nextCursor;
      }

      return {
        hostId: host.hostId,
        hostName: host.name,
        agents: matched,
        ...(trailingCursor ? { nextCursor: trailingCursor } : {}),
      };
    }),
  );

  const merged = mergeFleetAgentsPage(limit, frontier, hostPages, rewriteAgentForFleet);
  const payload: Record<string, unknown> = { agents: merged.agents };
  if (merged.nextCursor) {
    payload.nextCursor = merged.nextCursor;
  }
  return jsonRpcResult(rpcId, toolSuccessResult(payload));
}

async function handleFleetAgentsCreate(
  env: ManagedAgentsMcpEnv,
  body: JsonRpcRequest,
  args: Record<string, unknown>,
  accountId: string,
  clientId: string,
  access: AgentAccessLevel,
  hosts: ResolvedHost[],
  ctx: ExecutionContext,
  projectsCtx: FleetProjectsContext,
  supervisionCtx: FleetSupervisionContext,
  profile: McpProfile = "all",
): Promise<Response> {
  const rpcId = body.id ?? null;

  // Validate optional supervisor BEFORE creating compute so invalid supervisors never leave orphans.
  let validatedSupervisor: ValidatedCreateSupervisor | undefined;
  if (args.supervisor !== undefined) {
    const validated = await validateSupervisorForCreate(supervisionCtx, args);
    if (!validated.ok) {
      return jsonRpcResult(
        rpcId,
        managedAgentsErrorResult(validated.code, validated.message, validated.retry),
      );
    }
    validatedSupervisor = validated.config;
  } else if (
    args.superviseOn !== undefined ||
    args.superviseDelivery !== undefined ||
    args.superviseOnce !== undefined
  ) {
    return jsonRpcResult(
      rpcId,
      managedAgentsErrorResult(
        "unsupported",
        "superviseOn, superviseDelivery, and superviseOnce require supervisor.",
        "never",
      ),
    );
  }

  // Validate optional projectId BEFORE creating compute on the host so archived or unknown
  // projects never leave an orphaned session behind.
  let targetProjectId: string | undefined;
  let defaults: ProjectModel | undefined;
  if (args.projectId !== undefined) {
    if (profile === "managed-agents") {
      return jsonRpcResult(
        rpcId,
        managedAgentsErrorResult("unsupported", "projectId is not supported on /mcp/managed-agents.", "never"),
      );
    }
    const validated = await validateProjectForCreate(projectsCtx, args.projectId);
    if (!validated.ok) {
      return jsonRpcResult(
        rpcId,
        managedAgentsErrorResult(validated.code, validated.message, validated.retry),
      );
    }
    targetProjectId = validated.projectId;
    if (args.sessionId === undefined) defaults = validated.sessionModel;
    if (args.harness === undefined && !defaults) {
      return jsonRpcResult(rpcId, managedAgentsErrorResult("invalidArgument",
        "Specify a harness when attaching a session or when the project has no session default.", "never"));
    }
  }

  const rawWorkspace = typeof args.workspace === "string" ? args.workspace : undefined;
  const parsedWorkspace = parseWorkspaceTarget(rawWorkspace, hosts);

  let target: ResolvedHost | null = null;
  let forwardedSessionId: string | undefined;
  if (typeof args.sessionId === "string" && args.sessionId.trim()) {
    const decodedSid = decodeFleetId(args.sessionId.trim());
    if (decodedSid) {
      forwardedSessionId = decodedSid.rawId;
      target = findHostByRef(hosts, decodedSid.hostName);
      if (!target) {
        return jsonRpcResult(
          rpcId,
          managedAgentsErrorResult("unknownAgent", `Unknown sessionId "${args.sessionId}".`, "never"),
        );
      }
      if (!target.online) {
        return jsonRpcResult(
          rpcId,
          managedAgentsErrorResult("agentUnavailable", `Machine "${target.name}" is currently offline.`, "safe"),
        );
      }
    } else {
      forwardedSessionId = args.sessionId.trim();
    }
  }
  if (!target && parsedWorkspace.hostQuery !== null) {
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
  } else if (!target) {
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
  delete forwardedArgs.projectId;
  delete forwardedArgs.supervisor;
  delete forwardedArgs.superviseOn;
  delete forwardedArgs.superviseDelivery;
  delete forwardedArgs.superviseOnce;
  if (defaults && args.harness === undefined) forwardedArgs.harness = defaults.agent;
  // An explicit harness or model takes precedence. Never send an identity from one harness to another.
  const applyModel = defaults?.agent === forwardedArgs.harness && args.model === undefined ? defaults : undefined;
  if (forwardedSessionId !== undefined) {
    forwardedArgs.sessionId = forwardedSessionId;
  }
  if (parsedWorkspace.workspace !== undefined) {
    forwardedArgs.workspace = parsedWorkspace.workspace;
  } else {
    delete forwardedArgs.workspace;
  }

  const response = await executeManagedAgentToolOnHost({
    env,
    rpcId,
    body,
    toolName: "agents_create",
    rawArgs: forwardedArgs,
    accountId,
    clientId,
    access,
    target,
    fleetHostName: target.name,
    ctx,
  });

  if (!targetProjectId && !validatedSupervisor) return response;

  try {
    const payload = (await response.clone().json()) as Record<string, unknown>;
    const result = isRecord(payload.result) ? payload.result : null;
    if (!result || result.isError === true || !isRecord(result.structuredContent)) return response;
    const sc = result.structuredContent;
    const agent = isRecord(sc.agent) ? sc.agent : null;
    const fleetId = agent && typeof agent.sessionId === "string"
      ? agent.sessionId
      : agent && typeof agent.id === "string"
        ? agent.id
        : null;
    const decoded = fleetId ? decodeFleetId(fleetId) : null;
    const rawSessionId = decoded ? decoded.rawId : fleetId;
    if (!rawSessionId) {
      if (applyModel?.model) throw new Error("Missing session id");
      return response;
    }

    let enriched: Record<string, unknown> = { ...sc };

    // Atomically register OTP supervision right after creation (`spawn_monitor`) — zero race window.
    if (validatedSupervisor) {
      const attached = await attachSupervisorAfterCreate(supervisionCtx, validatedSupervisor, {
        hostId: target.hostId,
        sessionId: rawSessionId,
      });
      if (attached.attached) {
        enriched = { ...enriched, supervision: attached.supervision };
      } else {
        enriched = { ...enriched, supervisionError: attached.error };
      }
    }

    if (targetProjectId) {
      // A replay has already been configured and may now have a different model.
      // Wait for the same acknowledgement as the web client before returning the new agent.
      let modelError = false;
      if (applyModel?.model && typeof sc.created !== "boolean") throw new Error("Missing creation status");
      if (sc.created === true && applyModel?.model) {
        const stub = ctx.exports.AxoHostDO.getByName(hostDOName(accountId, target.hostId)) as unknown as McpHostStub;
        const saved = await stub.command("axo.remote.session.model.set", {
          target: { hostId: target.hostId, hostGeneration: target.hostGeneration }, sessionId: rawSessionId,
          model: applyModel.model, ...(applyModel.thinkingLevel && { thinkingLevel: applyModel.thinkingLevel }),
        }).catch(() => null);
        modelError = !saved || "error" in saved || !isRecord(saved.result) || saved.result.saved !== true;
      }

      const filed = await fileCreatedSessionInProject(projectsCtx, targetProjectId, {
        hostId: target.hostId,
        sessionId: rawSessionId,
      });
      if (modelError) return jsonRpcResult(rpcId, managedAgentsErrorResult("agentUnavailable",
        `Created ${fleetId} but could not set the project model. Check this session before sending a prompt.`, "never"));
      enriched = filed.filed
        ? { ...enriched, projectId: targetProjectId, projectFiled: true, projectRevision: filed.revision }
        : { ...enriched, projectId: targetProjectId, projectFiled: false, projectError: filed.error };
    }

    return jsonRpcResult(rpcId, {
      ...result,
      content: [{ type: "text", text: JSON.stringify(enriched) }],
      structuredContent: enriched,
    });
  } catch {
    if (applyModel?.model) return jsonRpcResult(rpcId, managedAgentsErrorResult("agentUnavailable",
      "Could not confirm the new session’s project model. Check the session before sending a prompt.", "unknown"));
    return response;
  }
}

type AgentTargetResolution =
  | { ok: true; target: ResolvedHost; ref: AgentRef }
  | { ok: false; code: string; message: string };

async function resolveSessionAcrossHosts(
  hosts: ResolvedHost[],
  rawSessionId: string,
  accountId: string,
  clientId: string,
  access: AgentAccessLevel,
  ctx: ExecutionContext,
): Promise<{ host: ResolvedHost; ref: AgentRef } | null> {
  const parsed = sessionIdSchema.safeParse(rawSessionId);
  if (!parsed.success) return null;
  const matches: Array<{ host: ResolvedHost; ref: AgentRef }> = [];
  await Promise.all(hosts.map(async (host) => {
    const outcome = await callHostMcp(
      accountId,
      host.hostId,
      clientId,
      access,
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "agents_get", arguments: { agentId: parsed.data } } },
      8_000,
      ctx,
    );
    const payload = extractHostToolPayload(outcome);
    if (payload && !payload.isError && isRecord(payload.data) && isRecord(payload.data.agent)) {
      const id = typeof payload.data.agent.id === "string" ? payload.data.agent.id : parsed.data;
      matches.push({ host, ref: { hostId: host.hostId, sessionId: id } });
    }
  }));
  return matches.length === 1 ? matches[0]! : null;
}

async function resolveSelfTarget(
  args: Record<string, unknown>,
  callerAgent: AgentRef | undefined,
  hosts: ResolvedHost[],
  accountId: string,
  clientId: string,
  access: AgentAccessLevel,
  ctx: ExecutionContext,
): Promise<AgentTargetResolution> {
  if (args.sessionId !== undefined && (typeof args.sessionId !== "string" || !args.sessionId.trim())) {
    return { ok: false, code: "unsupported", message: "sessionId must be a non-empty string." };
  }
  const rawSession = typeof args.sessionId === "string" ? args.sessionId.trim() : "";
  if (rawSession) {
    const decoded = decodeFleetId(rawSession);
    if (decoded) {
      const target = findHostByRef(hosts, decoded.hostName);
      if (!target) return { ok: false, code: "unknownAgent", message: `Unknown host in sessionId "${rawSession}".` };
      if (!sessionIdSchema.safeParse(decoded.rawId).success) {
        return { ok: false, code: "unknownAgent", message: `Unknown sessionId "${rawSession}".` };
      }
      return { ok: true, target, ref: { hostId: target.hostId, sessionId: decoded.rawId } };
    }
    const resolved = await resolveSessionAcrossHosts(hosts, rawSession, accountId, clientId, access, ctx);
    if (!resolved) return { ok: false, code: "unknownAgent", message: `Unknown sessionId "${rawSession}".` };
    return { ok: true, target: resolved.host, ref: resolved.ref };
  }
  if (callerAgent) {
    const target = hosts.find((host) => host.hostId === callerAgent.hostId) ?? null;
    if (!target) return { ok: false, code: "unknownAgent", message: "Caller host is no longer active." };
    return { ok: true, target, ref: callerAgent };
  }
  return {
    ok: false,
    code: "unsupported",
    message: "Provide agentId, sessionId, or mine: true (with a known caller identity).",
  };
}

async function resolveAgentTarget(
  rawAgentId: unknown,
  args: Record<string, unknown>,
  callerAgent: AgentRef | undefined,
  hosts: ResolvedHost[],
  accountId: string,
  clientId: string,
  access: AgentAccessLevel,
  ctx: ExecutionContext,
): Promise<AgentTargetResolution> {
  if (rawAgentId === undefined || (typeof rawAgentId === "string" && rawAgentId.trim() === "self")) {
    return resolveSelfTarget(args, callerAgent, hosts, accountId, clientId, access, ctx);
  }
  if (typeof rawAgentId !== "string" || !rawAgentId.trim()) {
    return { ok: false, code: "unknownAgent", message: "Unknown agent." };
  }
  const trimmed = rawAgentId.trim();
  const decoded = decodeFleetId(trimmed);
  if (decoded) {
    const target = findHostByRef(hosts, decoded.hostName);
    if (!target) return { ok: false, code: "unknownAgent", message: "Unknown agent." };
    return { ok: true, target, ref: { hostId: target.hostId, sessionId: decoded.rawId } };
  }
  const resolved = await resolveSessionAcrossHosts(hosts, trimmed, accountId, clientId, access, ctx);
  if (!resolved) return { ok: false, code: "unknownAgent", message: "Unknown agent." };
  return { ok: true, target: resolved.host, ref: resolved.ref };
}

async function enrichAgentGetResponse(response: Response, supervisions: Array<Record<string, unknown>>): Promise<Response> {
  try {
    const payload = await response.clone().json() as unknown;
    if (!isRecord(payload) || !isRecord(payload.result)) return response;
    const result = payload.result;
    if (result.isError === true || !isRecord(result.structuredContent)) return response;
    const sc = result.structuredContent;
    if (!isRecord(sc.agent)) return response;
    const supervisionIds = supervisions
      .map((sup) => (typeof sup.id === "string" ? sup.id : ""))
      .filter((id) => id.length > 0);
    const enriched = { ...sc, supervisions, supervisionIds };
    payload.result = {
      ...result,
      structuredContent: enriched,
      content: [{ type: "text", text: JSON.stringify(enriched) }],
    };
    return new Response(JSON.stringify(payload), { status: response.status, headers: response.headers });
  } catch {
    return response;
  }
}

async function handleFleetTargetedAgentTool(
  env: ManagedAgentsMcpEnv,
  exports: AuthExports,
  body: JsonRpcRequest,
  toolName: string,
  args: Record<string, unknown>,
  accountId: string,
  clientId: string,
  access: AgentAccessLevel,
  hosts: ResolvedHost[],
  ctx: ExecutionContext,
  projectsCtx: FleetProjectsContext,
  supervisionCtx: FleetSupervisionContext,
  profile: McpProfile = "all",
  callerAgent?: AgentRef,
): Promise<Response> {
  if (args.mine !== undefined && typeof args.mine !== "boolean") {
    return jsonRpcResult(body.id ?? null, managedAgentsErrorResult("unsupported", "mine must be a boolean.", "never"));
  }
  const rawAgentId = typeof args.agentId === "string" ? args.agentId : undefined;
  if (args.mine === true && rawAgentId !== undefined && rawAgentId.trim() !== "self") {
    return jsonRpcResult(
      body.id ?? null,
      managedAgentsErrorResult("unsupported", "mine cannot be combined with an explicit agentId.", "never"),
    );
  }
  const resolved = await resolveAgentTarget(
    rawAgentId,
    args,
    callerAgent,
    hosts,
    accountId,
    clientId,
    access,
    ctx,
  );
  if (!resolved.ok) {
    return jsonRpcResult(
      body.id ?? null,
      managedAgentsErrorResult(resolved.code, resolved.message, "never"),
    );
  }
  const { target, ref } = resolved;

  const forwardedArgs: Record<string, unknown> = {
    ...args,
    agentId: ref.sessionId,
  };
  delete forwardedArgs.mine;
  delete forwardedArgs.sessionId;
  if (toolName === "agents_delete") {
    if (args.mode !== "archive" && args.mode !== "erase") {
      return jsonRpcResult(
        body.id ?? null,
        managedAgentsErrorResult("unsupported", 'mode must be "archive" or "erase".', "never"),
      );
    }
    if (args.projectId !== undefined) {
      if (profile === "managed-agents") {
        return jsonRpcResult(
          body.id ?? null,
          managedAgentsErrorResult("unsupported", "projectId is not supported on /mcp/managed-agents.", "never"),
        );
      }
      const memberCheck = await verifyAgentDeleteProjectPrecondition(
        projectsCtx,
        args.projectId,
        { hostId: target.hostId, sessionId: ref.sessionId },
      );
      if (!memberCheck.ok) {
        return jsonRpcResult(
          body.id ?? null,
          managedAgentsErrorResult(memberCheck.code, memberCheck.message, memberCheck.retry),
        );
      }
      delete forwardedArgs.projectId;
    }
    const guard = await checkCoordinatorDeleteGuard(
      exports,
      accountId,
      { hostId: target.hostId, sessionId: ref.sessionId },
      args.mode,
    );
    if (!guard.ok) {
      return jsonRpcResult(
        body.id ?? null,
        managedAgentsErrorResult(guard.code, guard.message, guard.retry),
      );
    }
  }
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

  let response = await executeManagedAgentToolOnHost({
    env,
    rpcId: body.id ?? null,
    body,
    toolName,
    rawArgs: forwardedArgs,
    accountId,
    clientId,
    access,
    target,
    fleetHostName: target.name,
    ctx,
  });

  if (toolName === "agents_get") {
    const manager = exports.AxoAccountManager?.getByName(accountId);
    if (manager?.supervisionsList) {
      try {
        const [asSupervisor, asWorker] = await Promise.all([
          manager.supervisionsList({ supervisor: ref }),
          manager.supervisionsList({ worker: ref }),
        ]);
        const byId = new Map(asSupervisor.map((sup) => [sup.id, sup]));
        for (const sup of asWorker) byId.set(sup.id, sup);
        const wireSupervisions = [...byId.values()].map(
          (sup) => formatWireSupervision(supervisionCtx, sup) as unknown as Record<string, unknown>,
        );
        response = await enrichAgentGetResponse(response, wireSupervisions);
      } catch {
        // Keep the agent state readable without claiming it has no supervision links.
      }
    }
  }

  if (toolName === "agents_delete") {
    ctx.waitUntil(
      response
        .clone()
        .json()
        .then(async (payload) => {
          if (isRecord(payload) && isRecord(payload.result) && payload.result.isError !== true) {
            const manager = exports.AxoAccountManager?.getByName(accountId);
            await manager?.supervisionsRemoveAgent?.({
              hostId: target.hostId,
              sessionId: ref.sessionId,
            });
            const directory = ctx.exports.AxoAccountDirectory?.getByName(accountId) as
              | { mcpfsEventsRemoveAgent?(ref: { hostId: string; sessionId: string }): Promise<number> }
              | undefined;
            await directory?.mcpfsEventsRemoveAgent?.({
              hostId: target.hostId,
              sessionId: ref.sessionId,
            });
          }
        })
        .catch(() => undefined),
    );
  }

  return response;
}

/**
 * Shared managed-agent tool executor for both `/mcp` (`fleetHostName !== null`) and per-host
 * `/api/v1/account/hosts/:host/mcp` (`fleetHostName === null`). Integrates KeystoneDB durable
 * offline inboxes, ownership mirroring, and `deliveredAt` read receipts.
 */
async function executeManagedAgentToolOnHost(input: {
  readonly env: ManagedAgentsMcpEnv;
  readonly rpcId: JsonRpcId;
  readonly body: JsonRpcRequest;
  readonly toolName: string;
  readonly rawArgs: Record<string, unknown>;
  readonly accountId: string;
  readonly clientId: string;
  readonly access: AgentAccessLevel;
  readonly target: ResolvedHost;
  readonly fleetHostName: string | null;
  readonly ctx: ExecutionContext;
}): Promise<Response> {
  const { env, rpcId, body, toolName, rawArgs, accountId, clientId, access, target, fleetHostName, ctx } = input;
  const keystoneEnabled = hasKeystone(env);

  const respondToolData = (data: Record<string, unknown>, isError = false): Response => {
    const rewritten = fleetHostName ? rewriteToolStructuredContent(fleetHostName, data) : data;
    return jsonRpcResult(rpcId, {
      ...(isError ? { isError: true } : {}),
      content: [{ type: "text", text: JSON.stringify(rewritten) }],
      structuredContent: rewritten,
    });
  };

  if (toolName === "agents_create" && rawArgs.sessionId !== undefined) {
    const parsed = IdSchema.safeParse(rawArgs.sessionId);
    if (!parsed.success) return jsonRpcResult(rpcId, managedAgentsErrorResult("unsupported", "sessionId must be a valid session ID.", "never"));
    const qualified = decodeFleetId(parsed.data);
    if (qualified) {
      if (qualified.hostName !== target.name && qualified.hostName !== target.hostId)
        return jsonRpcResult(rpcId, managedAgentsErrorResult("unsupported", "sessionId must belong to the selected host.", "never"));
      rawArgs.sessionId = qualified.rawId;
    }
    if (target.kind !== CLOUD_HOST_KIND) {
      const probe = await callHostMcp(accountId, target.hostId, clientId, access,
        { jsonrpc: "2.0", id: rpcId, method: "tools/list", params: {} }, 4_000, ctx);
      const response = "result" in probe && isRecord(probe.result) && isRecord(probe.result.response) ? probe.result.response.result : null;
      const supported = isRecord(response) && Array.isArray(response.tools) && response.tools.some(tool =>
        isRecord(tool) && tool.name === "agents_create" && isRecord(tool.inputSchema)
        && isRecord(tool.inputSchema.properties) && Object.hasOwn(tool.inputSchema.properties, "sessionId"));
      if (!supported) return jsonRpcResult(rpcId, managedAgentsErrorResult("unsupported",
        "This host does not support agents_create({ sessionId }); update its daemon to attach an existing session.", "never"));
    }
  }

  // 0. Validate protocol-native `sender` on `agents_prompt` (RFD0106) and build first-class
  // structured `MessageOrigin` (`{ kind: "agent", sender? }`). Axo Cloud persists `axoOrigin`
  // directly onto `pi/3` transcript records with clean human prose in `message.content`; physical
  // daemons still receive the canonical single-line `[From agent: ...]` header until upgraded.
  let effectiveArgs = rawArgs;
  let promptOrigin: MessageOrigin | undefined;
  if (toolName === "agents_prompt") {
    let parsedPromptSender: SanitizedPromptSender | null = null;
    if (rawArgs.sender !== undefined) {
      const parsedSender = parsePromptSender(rawArgs.sender);
      if (!parsedSender.ok) {
        return jsonRpcResult(
          rpcId,
          managedAgentsErrorResult("unsupported", parsedSender.message, "never"),
        );
      }
      parsedPromptSender = parsedSender.sender;
      const { sender: _strippedSender, ...rest } = rawArgs;
      effectiveArgs = rest;
      if (target.kind !== CLOUD_HOST_KIND && parsedPromptSender && typeof rest.text === "string" && rest.text.length > 0) {
        effectiveArgs = {
          ...rest,
          text: applyPromptSenderToText(rest.text, parsedPromptSender),
        };
      }
    }
    promptOrigin = {
      kind: "agent",
      ...(parsedPromptSender ? { sender: parsedPromptSender } : {}),
    };
  }

  // 1. Offline durable inbox + read receipts for `agents_prompt`.
  if (toolName === "agents_prompt" && keystoneEnabled) {
    const agentId = typeof effectiveArgs.agentId === "string" ? effectiveArgs.agentId : "";
    const requestId = typeof effectiveArgs.requestId === "string" ? effectiveArgs.requestId : "";
    const text = typeof effectiveArgs.text === "string" ? effectiveArgs.text : "";
    const delivery = typeof effectiveArgs.delivery === "string" ? effectiveArgs.delivery : "followUp";

    // Check if this (clientId, agentId, requestId) was previously queued in KeystoneDB.
    const existingInbox =
      agentId && requestId
        ? await lookupIdempotentInboxSubmission(env, accountId, target.hostId, clientId, agentId, requestId)
        : null;

    if (!target.online || (existingInbox && existingInbox.state !== "delivered")) {
      const queued = await enqueueOfflinePrompt(env, {
        accountId,
        hostId: target.hostId,
        clientId,
        access,
        agentId,
        requestId,
        text,
        delivery,
        ...(promptOrigin ? { origin: promptOrigin } : {}),
      });
      if (!queued.ok) {
        return jsonRpcResult(
          rpcId,
          managedAgentsErrorResult(queued.error.code, queued.error.message, queued.error.retry),
        );
      }
      return respondToolData({
        submission: queued.submission,
        ...(queued.duplicate ? { duplicate: true } : {}),
      });
    }

    // Target is online: forward to axod; fall back to offline inbox if host dropped before send.
    const frame: JsonRpcRequest = {
      jsonrpc: "2.0",
      id: body.id,
      method: "tools/call",
      params: { ...(isRecord(body.params) ? body.params : {}), name: toolName, arguments: effectiveArgs },
    };
    const outcome = await callHostMcp(accountId, target.hostId, clientId, access, frame, computeDeadlineMs(frame), ctx, promptOrigin);
    if ("error" in outcome && (outcome.error.code === -32005 || outcome.error.code === -32002)) {
      const queued = await enqueueOfflinePrompt(env, {
        accountId,
        hostId: target.hostId,
        clientId,
        access,
        agentId,
        requestId,
        text,
        delivery,
        ...(promptOrigin ? { origin: promptOrigin } : {}),
      });
      if (!queued.ok) {
        return jsonRpcResult(
          rpcId,
          managedAgentsErrorResult(queued.error.code, queued.error.message, queued.error.retry),
        );
      }
      return respondToolData({
        submission: queued.submission,
        ...(queued.duplicate ? { duplicate: true } : {}),
      });
    }

    // Stamp `deliveredAt` read receipt on accepted online submissions!
    if (!("error" in outcome) && isRecord(outcome.result) && isRecord(outcome.result.response)) {
      const resp = outcome.result.response;
      if (isRecord(resp.result) && !resp.result.isError && isRecord(resp.result.structuredContent)) {
        const sc = resp.result.structuredContent;
        if (isRecord(sc.submission) && typeof sc.submission.id === "string") {
          const axodSubId = sc.submission.id;
          let deliveredAt =
            typeof sc.submission.deliveredAt === "string" ? sc.submission.deliveredAt : null;
          if (!deliveredAt && existingInbox?.axodSubmissionId === axodSubId && existingInbox.deliveredAt) {
            deliveredAt = existingInbox.deliveredAt;
            sc.submission = { ...sc.submission, id: existingInbox.id, deliveredAt };
          } else {
            if (!deliveredAt && sc.duplicate === true) {
              deliveredAt = await lookupLiveReadReceipt(env, accountId, target.hostId, axodSubId);
            }
            if (!deliveredAt) {
              deliveredAt = new Date().toISOString();
              await recordLiveReadReceipt(env, accountId, target.hostId, axodSubId, deliveredAt);
            }
            sc.submission = { ...sc.submission, deliveredAt };
          }
          resp.result = {
            ...resp.result,
            structuredContent: sc,
            content: [{ type: "text", text: JSON.stringify(sc) }],
          };
        }
      }
    }
    return relayToolOutcomeForTarget(rpcId, fleetHostName, outcome);
  }

  // 2. Durable inbox lookup + zero-poll `subscribe()` wait + read receipts for `agents_submission`.
  if (toolName === "agents_submission" && keystoneEnabled) {
    const agentId = typeof rawArgs.agentId === "string" ? rawArgs.agentId : "";
    const submissionId = typeof rawArgs.submissionId === "string" ? rawArgs.submissionId : "";
    const requestedWaitMs =
      typeof rawArgs.waitMs === "number" && Number.isFinite(rawArgs.waitMs)
        ? Math.min(Math.max(rawArgs.waitMs, 0), 30_000)
        : 0;
    const waitStart = Date.now();

    const inboxRec =
      agentId && submissionId
        ? await getInboxSubmission(env, {
            accountId,
            hostId: target.hostId,
            clientId,
            agentId,
            submissionId,
            waitMs: requestedWaitMs,
          })
        : null;

    if (inboxRec) {
      if (inboxRec.state !== "delivered" || !inboxRec.axodSubmissionId) {
        return respondToolData({ submission: inboxRecordToWire(inboxRec) });
      }
      // Delivered to axod! Fetch live execution status using remaining waitMs and preserve
      // caller's original `id` + `deliveredAt` read receipt.
      const remainingWaitMs = Math.max(0, requestedWaitMs - (Date.now() - waitStart));
      const liveArgs: Record<string, unknown> = {
        ...rawArgs,
        submissionId: inboxRec.axodSubmissionId,
        ...(rawArgs.waitMs !== undefined ? { waitMs: remainingWaitMs } : {}),
      };
      const frame: JsonRpcRequest = {
        jsonrpc: "2.0",
        id: body.id,
        method: "tools/call",
        params: { ...(isRecord(body.params) ? body.params : {}), name: toolName, arguments: liveArgs },
      };
      const outcome = await callHostMcp(accountId, target.hostId, clientId, access, frame, computeDeadlineMs(frame), ctx);
      if ("error" in outcome && (outcome.error.code === -32005 || outcome.error.code === -32002)) {
        // Mac went offline again after pulling it: return the durable read receipt!
        return respondToolData({ submission: inboxRecordToWire(inboxRec) });
      }
      if (!("error" in outcome) && isRecord(outcome.result) && isRecord(outcome.result.response)) {
        const resp = outcome.result.response;
        if (isRecord(resp.result) && !resp.result.isError && isRecord(resp.result.structuredContent)) {
          const sc = resp.result.structuredContent;
          if (isRecord(sc.submission)) {
            sc.submission = {
              ...sc.submission,
              id: inboxRec.id,
              ...(inboxRec.deliveredAt ? { deliveredAt: inboxRec.deliveredAt } : {}),
            };
            resp.result = {
              ...resp.result,
              structuredContent: sc,
              content: [{ type: "text", text: JSON.stringify(sc) }],
            };
          }
        }
      }
      return relayToolOutcomeForTarget(rpcId, fleetHostName, outcome);
    }

    // Not an offline-queued submission: forward to axod and enrich with live `deliveredAt` receipt.
    if (!target.online) {
      return jsonRpcResult(
        rpcId,
        managedAgentsErrorResult("agentUnavailable", `Machine "${target.name}" is currently offline.`, "safe"),
      );
    }
    const frame: JsonRpcRequest = {
      jsonrpc: "2.0",
      id: body.id,
      method: "tools/call",
      params: { ...(isRecord(body.params) ? body.params : {}), name: toolName, arguments: rawArgs },
    };
    const outcome = await callHostMcp(accountId, target.hostId, clientId, access, frame, computeDeadlineMs(frame), ctx);
    if (!("error" in outcome) && isRecord(outcome.result) && isRecord(outcome.result.response)) {
      const resp = outcome.result.response;
      if (isRecord(resp.result) && !resp.result.isError && isRecord(resp.result.structuredContent)) {
        const sc = resp.result.structuredContent;
        if (
          isRecord(sc.submission) &&
          typeof sc.submission.id === "string" &&
          typeof sc.submission.deliveredAt !== "string"
        ) {
          const deliveredAt = await lookupLiveReadReceipt(env, accountId, target.hostId, sc.submission.id);
          if (deliveredAt) {
            sc.submission = { ...sc.submission, deliveredAt };
            resp.result = {
              ...resp.result,
              structuredContent: sc,
              content: [{ type: "text", text: JSON.stringify(sc) }],
            };
          }
        }
      }
    }
    return relayToolOutcomeForTarget(rpcId, fleetHostName, outcome);
  }

  // 3. Offline cancellation of queued inbox submissions for `agents_cancel`.
  if (toolName === "agents_cancel" && keystoneEnabled && typeof rawArgs.submissionId === "string") {
    const agentId = typeof rawArgs.agentId === "string" ? rawArgs.agentId : "";
    const submissionId = rawArgs.submissionId;
    const cancelRes = await cancelInboxSubmission(env, {
      accountId,
      hostId: target.hostId,
      clientId,
      agentId,
      submissionId,
    });
    if (cancelRes.kind === "settled") {
      return respondToolData({ stopped: cancelRes.stopped, submission: cancelRes.submission });
    }
    if (cancelRes.kind === "busy") {
      return jsonRpcResult(
        rpcId,
        managedAgentsErrorResult("busy", "Submission is actively being delivered or updated; retry cancellation.", "safe"),
      );
    }
    if (cancelRes.kind === "forward" && cancelRes.record.axodSubmissionId) {
      if (!target.online) {
        return jsonRpcResult(
          rpcId,
          managedAgentsErrorResult("agentUnavailable", `Machine "${target.name}" is currently offline.`, "safe"),
        );
      }
      const frame: JsonRpcRequest = {
        jsonrpc: "2.0",
        id: body.id,
        method: "tools/call",
        params: {
          ...(isRecord(body.params) ? body.params : {}),
          name: toolName,
          arguments: { ...rawArgs, submissionId: cancelRes.record.axodSubmissionId },
        },
      };
      const outcome = await callHostMcp(accountId, target.hostId, clientId, access, frame, computeDeadlineMs(frame), ctx);
      if (!("error" in outcome) && isRecord(outcome.result) && isRecord(outcome.result.response)) {
        const resp = outcome.result.response;
        if (isRecord(resp.result) && !resp.result.isError && isRecord(resp.result.structuredContent)) {
          const sc = resp.result.structuredContent;
          if (isRecord(sc.submission)) {
            sc.submission = {
              ...sc.submission,
              id: cancelRes.record.id,
              ...(cancelRes.record.deliveredAt ? { deliveredAt: cancelRes.record.deliveredAt } : {}),
            };
            resp.result = {
              ...resp.result,
              structuredContent: sc,
              content: [{ type: "text", text: JSON.stringify(sc) }],
            };
          }
        }
      }
      return relayToolOutcomeForTarget(rpcId, fleetHostName, outcome);
    }
  }

  // Reads and metadata-only updates can use the cloud index while the daemon is offline.
  if (!target.online && toolName !== "agents_get" && toolName !== "agents_list" && toolName !== "agents_update") {
    return jsonRpcResult(
      rpcId,
      managedAgentsErrorResult("agentUnavailable", `Machine "${target.name}" is currently offline.`, "safe"),
    );
  }

  const forwardedParams: Record<string, unknown> = {
    ...(isRecord(body.params) ? body.params : {}),
    name: toolName,
    arguments: effectiveArgs,
  };
  const frame: JsonRpcRequest = {
    jsonrpc: "2.0",
    id: body.id,
    method: "tools/call",
    params: forwardedParams,
  };
  const outcome = await callHostMcp(accountId, target.hostId, clientId, access, frame, computeDeadlineMs(frame), ctx, promptOrigin);

  if (keystoneEnabled) {
    const payload = extractHostToolPayload(outcome);
    if (payload && !payload.isError && isRecord(payload.data)) {
      if (toolName === "agents_create" && isRecord(payload.data.agent) && typeof payload.data.agent.id === "string") {
        await recordAgentOwnership(env, accountId, target.hostId, clientId, [
          {
            id: payload.data.agent.id,
            status: typeof payload.data.agent.status === "string" ? payload.data.agent.status : "active",
          },
        ]);
      } else if (toolName === "agents_delete" && typeof rawArgs.agentId === "string") {
        if (rawArgs.mode === "erase") {
          await removeAgentOwnership(env, accountId, target.hostId, clientId, rawArgs.agentId);
        } else {
          await recordAgentOwnership(env, accountId, target.hostId, clientId, [
            { id: rawArgs.agentId, status: "archived" },
          ]);
        }
      } else if (toolName === "agents_get" && isRecord(payload.data.agent) && typeof payload.data.agent.id === "string") {
        ctx.waitUntil(
          recordAgentOwnership(env, accountId, target.hostId, clientId, [
            {
              id: payload.data.agent.id,
              status: typeof payload.data.agent.status === "string" ? payload.data.agent.status : "active",
            },
          ]),
        );
      } else if (toolName === "agents_list" && Array.isArray(payload.data.agents)) {
        const list = payload.data.agents
          .filter(isRecord)
          .filter((a) => typeof a.id === "string")
          .map((a) => ({ id: a.id as string, status: typeof a.status === "string" ? a.status : undefined }));
        if (list.length > 0) {
          ctx.waitUntil(recordAgentOwnership(env, accountId, target.hostId, clientId, list));
        }
      }
    }
  }

  if (!fleetHostName) {
    const payload = extractHostToolPayload(outcome);
    if (payload && !payload.isError && isRecord(payload.data)) {
      const qualify = (agent: Record<string, unknown>) => ({ ...agent,
        sessionId: encodeFleetId(target.name, typeof agent.sessionId === "string" ? agent.sessionId : String(agent.id)) });
      if (isRecord(payload.data.agent)) payload.data.agent = qualify(payload.data.agent);
      if (Array.isArray(payload.data.agents)) payload.data.agents = payload.data.agents.map(item => isRecord(item) ? qualify(item) : item);
      return respondToolData(payload.data);
    }
  }
  return relayToolOutcomeForTarget(rpcId, fleetHostName, outcome);
}

function relayToolOutcomeForTarget(
  rpcId: JsonRpcId,
  fleetHostName: string | null,
  outcome: HostCommandOutcome,
): Response {
  if (fleetHostName) {
    return relayToolOutcome(rpcId, fleetHostName, outcome);
  }
  if ("error" in outcome) {
    return jsonRpcResult(rpcId, toolErrorResult(outcome.error.code, outcome.error.message));
  }
  if (!isRecord(outcome.result) || !("response" in outcome.result)) {
    return jsonRpcError(rpcId, -32603, "Malformed host MCP response");
  }
  return jsonResponse(outcome.result.response, 200);
}

function injectManagedAgentsBridgeCapabilities(capabilities: Record<string, unknown>, offlineQueue: boolean): void {
  for (const field of ["extensions", "experimental"] as const) {
    const bucket = capabilities[field];
    if (isRecord(bucket) && isRecord(bucket[EXTENSION_ID])) {
      bucket[EXTENSION_ID] = { ...bucket[EXTENSION_ID], sessions: true, ...(offlineQueue ? { offlineQueue: true } : {}) };
    }
  }
}

async function handleFleetTasksList(
  body: JsonRpcRequest,
  accountId: string,
  clientId: string,
  access: AgentAccessLevel,
  hosts: ResolvedHost[],
  ctx: ExecutionContext,
): Promise<Response> {
  const onlineHosts = hosts.filter((h) => h.online);
  const perHost = await Promise.all(
    onlineHosts.map(async (host): Promise<Array<Record<string, unknown>>> => {
      const frame = { jsonrpc: "2.0", id: 1, method: "tasks/list", params: body.params ?? {} };
      const outcome = await callHostMcp(accountId, host.hostId, clientId, access, frame, 8_000, ctx);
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
  access: AgentAccessLevel,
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
  const outcome = await callHostMcp(accountId, target.hostId, clientId, access, frame, 15_000, ctx);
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
  access: AgentAccessLevel,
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
        access,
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
        "owned",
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
  if (typeof out.sessionId === "string") out.sessionId = encodeFleetId(hostName, out.sessionId);
  else if (typeof agent.id === "string") out.sessionId = encodeFleetId(hostName, agent.id);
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
  access: AgentAccessLevel,
  frame: unknown,
  deadlineMs: number,
  ctx: ExecutionContext,
  origin?: MessageOrigin,
  callerAgent?: AgentRef,
): Promise<HostCommandOutcome> {
  const hostStub = ctx.exports.AxoHostDO.getByName(
    hostDOName(accountId, hostId),
  ) as unknown as McpHostStub;
  try {
    return await hostStub.mcpCall({
      accountId,
      clientId,
      access,
      frame,
      deadlineMs,
      ...(origin ? { origin } : {}),
      ...(callerAgent ? { caller: callerAgent } : {}),
    });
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

// ─── Protocol-native `sender` on `agents_prompt` (RFD0106) ──────────────────

export type SanitizedPromptSender = {
  id?: string;
  name?: string;
  emoji?: string;
};

const PROMPT_SENDER_ALLOWED_KEYS = new Set(["id", "name", "emoji"]);
const PROMPT_SENDER_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
const PROMPT_SENDER_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

const promptSenderProperty = {
  type: "object",
  description: "Optional sender attribution for agent-to-agent prompts ({ id?, name?, emoji? }).",
  properties: {
    id: { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9_.:-]+$" },
    name: { type: "string", minLength: 1, maxLength: 120 },
    emoji: { type: "string", minLength: 1, maxLength: 16 },
  },
  anyOf: [{ required: ["id"] }, { required: ["name"] }],
  additionalProperties: false,
} as const;

function sanitizeSenderHeaderPart(value: string): string {
  return value.replace(/[[\]]/g, " ").replace(/\s{2,}/g, " ").trim();
}

export function parsePromptSender(
  raw: unknown,
): { ok: true; sender: SanitizedPromptSender | null } | { ok: false; message: string } {
  if (raw === undefined) return { ok: true, sender: null };
  if (!isRecord(raw)) {
    return { ok: false, message: "sender must be an object with at least id or name." };
  }
  const unknown = Object.keys(raw).filter((key) => !PROMPT_SENDER_ALLOWED_KEYS.has(key));
  if (unknown.length > 0) {
    return { ok: false, message: `Unknown sender field(s): ${unknown.join(", ")}. Allowed fields: id, name, emoji.` };
  }

  let id: string | undefined;
  if (raw.id !== undefined) {
    if (typeof raw.id !== "string" || PROMPT_SENDER_CONTROL_RE.test(raw.id)) {
      return { ok: false, message: "sender.id must be a single-line identifier (1..128 characters)." };
    }
    const trimmed = raw.id.trim();
    if (!PROMPT_SENDER_ID_RE.test(trimmed)) {
      return { ok: false, message: "sender.id must match ^[A-Za-z0-9_.:-]{1,128}$." };
    }
    id = trimmed;
  }

  let name: string | undefined;
  if (raw.name !== undefined) {
    if (typeof raw.name !== "string" || PROMPT_SENDER_CONTROL_RE.test(raw.name)) {
      return { ok: false, message: "sender.name must be single-line plain text without control characters." };
    }
    const trimmed = raw.name.trim();
    if (trimmed.length < 1 || trimmed.length > 120) {
      return { ok: false, message: "sender.name must be 1..120 characters." };
    }
    const safe = sanitizeSenderHeaderPart(trimmed);
    if (!safe) {
      return { ok: false, message: "sender.name must contain visible non-bracket text." };
    }
    name = safe;
  }

  let emoji: string | undefined;
  if (raw.emoji !== undefined) {
    if (typeof raw.emoji !== "string" || PROMPT_SENDER_CONTROL_RE.test(raw.emoji)) {
      return { ok: false, message: "sender.emoji must be single-line text without control characters." };
    }
    const trimmed = raw.emoji.trim();
    if (trimmed.length < 1 || trimmed.length > 16 || /\s/.test(trimmed) || /[[\]]/.test(trimmed)) {
      return { ok: false, message: "sender.emoji must be 1..16 characters with no whitespace or brackets." };
    }
    emoji = trimmed;
  }

  if (!id && !name) {
    return { ok: false, message: "sender must include at least id or name." };
  }

  return {
    ok: true,
    sender: {
      ...(id ? { id } : {}),
      ...(name ? { name } : {}),
      ...(emoji ? { emoji } : {}),
    },
  };
}

export function formatPromptSenderHeader(sender: SanitizedPromptSender): string {
  const safeName = sender.name ? sanitizeSenderHeaderPart(sender.name) : "";
  const safeEmoji = sender.emoji ? sanitizeSenderHeaderPart(sender.emoji).replace(/\s+/g, "") : "";
  const safeId = sender.id?.trim() ?? "";

  if (safeName) {
    const label = safeEmoji ? `${safeEmoji} ${safeName}` : safeName;
    return safeId ? `[From agent: ${label} (${safeId})]` : `[From agent: ${label}]`;
  }
  const idLabel = safeEmoji ? `${safeEmoji} ${safeId}` : safeId;
  return `[From agent: ${idLabel}]`;
}

export function applyPromptSenderToText(text: string, sender: SanitizedPromptSender): string {
  return `${formatPromptSenderHeader(sender)}\n\n${text}`;
}

// ─── Tool schemas (strict dev.leostera.mcp/managed-agents + hosts_list) ──────

export function fleetToolDefinitions(profile: McpProfile = "all") {
  const idSchema = { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9_.:-]+$" };
  const keySchema = { type: "string", minLength: 8, maxLength: 128, pattern: "^[A-Za-z0-9_.:-]+$" };
  const hostsListTool = {
    name: "hosts_list",
    description:
      "List every machine on this Axo account, whether it is online, and its file://<host>/ workspace prefix for agents_create.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  };
  if (profile === "projects") {
    return [hostsListTool, ...fleetProjectToolDefinitions()];
  }
  if (profile !== "all" && profile !== "managed-agents") {
    return [hostsListTool, ...fleetProtocolToolDefinitions(profile)];
  }
  const managedAgentTools = [
    hostsListTool,
    {
      name: "agents_list",
      description:
        profile === "managed-agents"
          ? "List managed agents across this account, including cached unavailable agents on offline hosts."
          : "List managed agents across this account, including cached unavailable agents on offline hosts. Pass projectId (project UUID from projects_list/projects_get) to filter strictly to members of that project.",
      inputSchema: {
        type: "object",
        properties: {
          status: {
            type: "array",
            minItems: 1,
            items: {
              type: "string",
              enum: ["starting", "idle", "working", "input_required", "unavailable", "archived"],
            },
          },
          limit: { type: "integer", minimum: 1, maximum: 100 },
          cursor: { type: "string", minLength: 1 },
          agentId: {
            ...idSchema,
            description: 'Optional exact agent filter (<host>:<sessionId>, bare session UUID, or "self").',
          },
          sessionId: {
            ...idSchema,
            description: 'Calling agent\'s own session ID (<host>:<sessionId> or bare UUID), used to resolve "self"/mine.',
          },
          supervisor: {
            ...idSchema,
            description: 'Only agents supervised by this agent (<host>:<sessionId> or "self").',
          },
          worker: {
            ...idSchema,
            description: 'Only agents supervising this worker (<host>:<sessionId> or "self").',
          },
          mine: {
            type: "boolean",
            description: "Only agents linked to the calling agent by supervision (plus the calling agent itself).",
          },
          ...(profile === "all"
            ? {
                projectId: {
                  type: "string",
                  format: "uuid",
                  description:
                    "Optional project UUID (from projects_list/projects_get). Filters returned agents strictly to members of that project.",
                },
              }
            : {}),
        },
        additionalProperties: false,
      },
    },
    {
      ...agentSessionsTool,
    },
    {
      name: "agents_get",
      description:
        'Get the current state of one managed agent by its <host>:<id> agentId, or the calling agent itself with mine: true/sessionId or agentId: "self". Returns its supervision links and supervisionIds.',
      inputSchema: {
        type: "object",
        properties: {
          agentId: idSchema,
          sessionId: { ...idSchema, description: "Calling agent's own session ID (<host>:<sessionId> or bare UUID)." },
          mine: { type: "boolean", description: "Get the calling agent itself." },
        },
        additionalProperties: false,
      },
    },
    {
      name: "agents_create",
      description:
        profile === "managed-agents"
          ? "Create a new managed agent on a machine in this account, or attach compute to an existing durable session log by passing sessionId (<host>:<sessionId>). Pass workspace as file://<host>/<path> to select a specific machine from hosts_list. Pass supervisor (<host>:<sessionId>) to atomically register supervision (`spawn_monitor`)."
          : "Create a new managed agent on a machine in this Axo account, or attach compute to an existing durable session log by passing sessionId (<host>:<sessionId>). Pass workspace as file://<host>/<path> (e.g. file://old_macbook_pro/tmp) to select a specific machine from hosts_list. Pass supervisor (<host>:<sessionId>) to atomically register OTP supervision (`spawn_monitor`), or projectId (project UUID from projects_list/projects_get) to automatically file the new session into that project.",
      inputSchema: {
        type: "object",
        properties: {
          idempotencyKey: keySchema,
          harness: {
            ...idSchema,
            description:
              profile === "managed-agents"
                ? "Harness ID to launch."
                : "Omit for new project agents to use a configured project harness. Otherwise required.",
          },
          name: { type: "string", minLength: 1, maxLength: 80 },
          emoji: { type: "string", minLength: 1, maxLength: 16 },
          purpose: agentTextProperty,
          statusText: agentTextProperty,
          sessionId: idSchema,
          model: { type: "string", minLength: 1 },
          instructions: { type: "string", maxLength: 100_000 },
          workspace: { type: "string", minLength: 1 },
          supervisor: {
            ...idSchema,
            description: "Optional supervisor agent ID (<host>:<sessionId>). Atomically registers supervision right after creation (spawn_monitor).",
          },
          superviseOn: {
            type: "array",
            minItems: 1,
            items: { type: "string", enum: ["completed", "blocked", "failed"] },
            description: 'Optional lifecycle events for supervisor (default: ["completed", "blocked", "failed"]).',
          },
          superviseDelivery: {
            type: "string",
            enum: ["followUp", "steer"],
            description: 'Optional delivery mode for supervision signals (default: "followUp").',
          },
          superviseOnce: {
            type: "boolean",
            description: "Optional one-shot flag for supervision (default: false).",
          },
          ...(profile === "all"
            ? {
                projectId: {
                  type: "string",
                  format: "uuid",
                  description: "Optional project UUID. Automatically files the newly created session into that project.",
                },
              }
            : {}),
        },
        required: profile === "managed-agents" ? ["idempotencyKey", "harness"] : ["idempotencyKey"],
        ...(profile === "all" ? { anyOf: [{ required: ["harness"] }, { required: ["projectId"] }] } : {}),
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
          sessionId: { ...idSchema, description: "Calling agent's own session ID (<host>:<sessionId> or bare UUID)." },
          mine: { type: "boolean", description: "Target the calling agent itself." },
          requestId: keySchema,
          text: { type: "string", minLength: 1, maxLength: 100_000 },
          delivery: { type: "string", enum: ["followUp", "steer", "turn", "interrupt"] },
          sender: promptSenderProperty,
        },
        required: ["requestId", "text"],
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
          sessionId: { ...idSchema, description: "Calling agent's own session ID (<host>:<sessionId> or bare UUID)." },
          mine: { type: "boolean", description: "Target the calling agent itself." },
          submissionId: idSchema,
          waitMs: { type: "integer", minimum: 0, maximum: 30_000 },
        },
        required: ["submissionId"],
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
          sessionId: { ...idSchema, description: "Calling agent's own session ID (<host>:<sessionId> or bare UUID)." },
          mine: { type: "boolean", description: "Read the calling agent's own history." },
          from: { type: "string", enum: ["start", "end"] },
          cursor: { type: "string", minLength: 1 },
          limit: { type: "integer", minimum: 1, maximum: 200 },
          format: { type: "string", minLength: 1 },
        },
        additionalProperties: false,
      },
    },
    {
      name: "agents_cancel",
      description:
        'Cancel a specific submission or stop an agent\'s active turn. Omit agentId (or pass mine: true / agentId: "self") to stop the calling agent\'s own active turn.',
      inputSchema: {
        type: "object",
        properties: {
          agentId: idSchema,
          sessionId: { ...idSchema, description: "Calling agent's own session ID (<host>:<sessionId> or bare UUID)." },
          mine: { type: "boolean", description: "Stop the calling agent's own active turn." },
          submissionId: idSchema,
        },
        additionalProperties: false,
      },
    },
    {
      name: "agents_delete",
      description:
        profile === "managed-agents"
          ? "Archive or erase a managed agent."
          : "Archive or erase a managed agent. Refuses to archive or erase a project coordinator. Pass optional projectId to refuse deletion if the agent is not a member of that project.",
      inputSchema: {
        type: "object",
        properties: {
          agentId: idSchema,
          sessionId: { ...idSchema, description: "Calling agent's own session ID (<host>:<sessionId> or bare UUID)." },
          mine: { type: "boolean", description: "Archive/erase the calling agent itself." },
          mode: { type: "string", enum: ["archive", "erase"] },
          ...(profile === "all"
            ? {
                projectId: {
                  type: "string",
                  format: "uuid",
                  description:
                    "Optional project UUID precondition. When provided, refuses deletion unless the target agent is a member of that project.",
                },
              }
            : {}),
        },
        required: ["mode"],
        additionalProperties: false,
      },
    },
    ...fleetSupervisionToolDefinitions(),
  ];
  if (profile === "managed-agents") {
    return managedAgentTools;
  }
  return [
    ...managedAgentTools,
    ...fleetSessionToolDefinitions(),
    ...fleetProjectToolDefinitions(),
    ...fleetFileToolDefinitions(),
    ...fleetProtocolToolDefinitions("all"),
    ...mcpfsEventToolDefinitions("fleet"),
  ];
}

type McpfsEventsDirectoryStub = {
  mcpfsEventsSubscribe(input: unknown): Promise<Record<string, unknown>>;
  mcpfsEventsUnsubscribe(input: unknown): Promise<Record<string, unknown>>;
  mcpfsEventsList(input: unknown): Promise<Record<string, unknown>>;
};

async function handleFleetMcpfsEventToolCall(
  accountId: string,
  toolName: string,
  rawArgs: Record<string, unknown>,
  ctx: ExecutionContext,
): Promise<Record<string, unknown>> {
  const manager = ctx.exports.AxoAccountDirectory?.getByName(accountId) as unknown as McpfsEventsDirectoryStub | undefined;
  if (!manager) {
    return managedAgentsErrorResult("internal", "Account directory is unavailable.", "unknown");
  }
  try {
    if (toolName === "mcpfs_events_subscribe") {
      const parsed = mcpfsEventsSubscribeInputSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return managedAgentsErrorResult(
          "unsupported",
          parsed.error.issues.map((issue) => issue.message).join("; ") || "Invalid mcpfs_events_subscribe arguments.",
          "never",
        );
      }
      if (!parsed.data.agentId) {
        return managedAgentsErrorResult("unsupported", "agentId (<host>:<sessionId>) is required.", "never");
      }
      const data = JSON.parse(JSON.stringify(await manager.mcpfsEventsSubscribe(parsed.data))) as Record<string, unknown>;
      return toolSuccessResult(data);
    }
    if (toolName === "mcpfs_events_unsubscribe") {
      const parsed = mcpfsEventsUnsubscribeInputSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return managedAgentsErrorResult(
          "unsupported",
          parsed.error.issues.map((issue) => issue.message).join("; ") || "Invalid mcpfs_events_unsubscribe arguments.",
          "never",
        );
      }
      if (!parsed.data.subscriptionId && !parsed.data.agentId) {
        return managedAgentsErrorResult("unsupported", "Provide subscriptionId, agentId (<host>:<sessionId>), or both.", "never");
      }
      const data = JSON.parse(JSON.stringify(await manager.mcpfsEventsUnsubscribe(parsed.data))) as Record<string, unknown>;
      return toolSuccessResult(data);
    }
    if (toolName === "mcpfs_events_list") {
      const parsed = mcpfsEventsListInputSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return managedAgentsErrorResult(
          "unsupported",
          parsed.error.issues.map((issue) => issue.message).join("; ") || "Invalid mcpfs_events_list arguments.",
          "never",
        );
      }
      const data = JSON.parse(JSON.stringify(await manager.mcpfsEventsList(parsed.data))) as Record<string, unknown>;
      return toolSuccessResult(data);
    }
    return managedAgentsErrorResult("unsupported", `Unknown tool ${toolName}.`, "never");
  } catch (error) {
    const message = error instanceof Error ? error.message : "mcpfs event operation failed.";
    const code = /archived/i.test(message)
      ? "archived"
      : /unknown (host|target agent)/i.test(message)
        ? "unknownAgent"
        : /maximum of/i.test(message)
          ? "limitExceeded"
          : "unsupported";
    return managedAgentsErrorResult(code, message, "never");
  }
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
  if (body.method === "tools/call" && isRecord(body.params) && body.params.name === "elicitation_create"
    && isRecord(body.params.arguments)) return elicitationDeadlineMs(body.params.arguments);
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
