/**
 * Account-wide fleet routing and snapshot publishing for `dev.leostera.mcp/sessions`.
 *
 * Mounts all 12 host-level session tools across every online machine on the Axo account
 * (with K-way distributed keyset pagination for `sessions_list`, fleet fan-out for
 * `sessions_search`, and cross-host `sessions_merge` / `sessions_rebase`), plus account-level
 * `sessions_share` and `sessions_unshare` backed by `AccountShares` (`https://axo.leostera.dev/s/...`).
 */

import { SHARED_SNAPSHOT_VERSION, type SharedSnapshot } from "@axo/protocol";
import type { AgentAccessLevel, AuthExports } from "../auth/account-access";
import { APP_ORIGIN } from "../auth/config";
import type { HostCommandOutcome } from "../host-do";
import {
  decodeFleetCursor,
  mergeFleetAgentsPage,
  type FleetHostPage,
} from "./fleet-pagination";
import { checkCoordinatorDeleteGuard } from "./projects-fleet";

export const SESSIONS_EXTENSION_ID = "dev.leostera.mcp/sessions";

export const FLEET_SESSIONS_CAPABILITIES = {
  formats: ["canonical", "pi-jsonl", "markdown"],
  delete: ["archive", "erase"],
  operations: {
    fork: true,
    merge: true,
    rebase: true,
    redact: true,
    translate: true,
    search: true,
    share: true,
  },
  share: {
    modes: ["snapshot", "redacted"],
    expires: false,
  },
  maxAppendBatch: 100,
} as const;

export const SESSION_TOOL_NAMES = new Set([
  "sessions_list",
  "sessions_get",
  "sessions_create",
  "sessions_read",
  "sessions_append",
  "sessions_delete",
  "sessions_fork",
  "sessions_merge",
  "sessions_rebase",
  "sessions_redact",
  "sessions_translate",
  "sessions_search",
  "sessions_share",
  "sessions_unshare",
]);

export type FleetHost = {
  readonly hostId: string;
  readonly hostGeneration?: string;
  readonly name: string;
  readonly label: string;
  readonly kind: string;
  readonly online: boolean;
  readonly lastSeenAt?: string;
};

export type SessionsFleetBridge = {
  readonly accountId: string;
  readonly clientId: string;
  readonly access: AgentAccessLevel;
  readonly hosts: ReadonlyArray<FleetHost>;
  readonly exports: AuthExports;
  readonly callHost: (hostId: string, frame: unknown, deadlineMs: number) => Promise<HostCommandOutcome>;
  readonly findHostByRef: (ref: string) => FleetHost | null;
  readonly parseWorkspaceTarget: (rawWorkspace: string | undefined) => {
    hostQuery: string | null;
    workspace: string | undefined;
  };
  readonly pickDefaultHost: () => Promise<FleetHost | null>;
  readonly encodeFleetId: (hostName: string, rawId: string) => string;
  readonly decodeFleetId: (fleetId: string) => { hostName: string; rawId: string } | null;
};

type JsonRpcId = string | number | null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sessionErrorResult(
  code: string,
  message: string,
  retry: "safe" | "never" | "unknown" = "never",
) {
  const envelope = { error: { code, message, retry } };
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(envelope) }],
    structuredContent: envelope,
  };
}

function sessionSuccessResult(structuredContent: Record<string, unknown>) {
  return {
    content: [{ type: "text", text: JSON.stringify(structuredContent) }],
    structuredContent,
  };
}

function extractPayload(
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

function formatWorkspaceForFleet(hostName: string, workspace: string): string {
  if (workspace.startsWith("file://")) return workspace;
  return workspace.startsWith("/")
    ? `file://${hostName}${workspace}`
    : `file://${hostName}/${workspace}`;
}

export function rewriteSessionForFleet(
  hostName: string,
  session: Record<string, unknown>,
  encodeFleetId: (host: string, id: string) => string,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...session };
  if (typeof out.id === "string") {
    out.id = encodeFleetId(hostName, out.id);
  }
  if (typeof out.workspace === "string" && out.workspace.length > 0) {
    out.workspace = formatWorkspaceForFleet(hostName, out.workspace);
  }
  if (isRecord(out.parent)) {
    const parent = { ...out.parent };
    if (typeof parent.sessionId === "string") {
      parent.sessionId = encodeFleetId(hostName, parent.sessionId);
    }
    if (typeof parent.ontoSessionId === "string") {
      parent.ontoSessionId = encodeFleetId(hostName, parent.ontoSessionId);
    }
    out.parent = parent;
  }
  return out;
}

function rewriteEntryForFleet(
  hostName: string,
  entry: Record<string, unknown>,
  encodeFleetId: (host: string, id: string) => string,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...entry };
  if (typeof out.submissionId === "string") {
    out.submissionId = encodeFleetId(hostName, out.submissionId);
  }
  if (isRecord(out.author) && typeof out.author.agentId === "string") {
    out.author = {
      ...out.author,
      agentId: encodeFleetId(hostName, out.author.agentId),
    };
  }
  if (isRecord(out.provenance) && typeof out.provenance.sourceSessionId === "string") {
    // Only prefix if not already prefixed (cross-host merges may preserve another host's id).
    if (!out.provenance.sourceSessionId.includes(":")) {
      out.provenance = {
        ...out.provenance,
        sourceSessionId: encodeFleetId(hostName, out.provenance.sourceSessionId),
      };
    }
  }
  return out;
}

export function rewriteSessionStructuredContent(
  hostName: string,
  data: Record<string, unknown>,
  encodeFleetId: (host: string, id: string) => string,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...data };
  if (typeof out.sessionId === "string") {
    out.sessionId = encodeFleetId(hostName, out.sessionId);
  }
  if (isRecord(out.session)) {
    out.session = rewriteSessionForFleet(hostName, out.session, encodeFleetId);
  }
  if (Array.isArray(out.sessions)) {
    out.sessions = out.sessions.map((item) =>
      isRecord(item) ? rewriteSessionForFleet(hostName, item, encodeFleetId) : item,
    );
  }
  if (Array.isArray(out.items)) {
    out.items = out.items.map((item) =>
      isRecord(item) ? rewriteEntryForFleet(hostName, item, encodeFleetId) : item,
    );
  }
  if (Array.isArray(out.appended)) {
    out.appended = out.appended.map((item) =>
      isRecord(item) ? rewriteEntryForFleet(hostName, item, encodeFleetId) : item,
    );
  }
  if (Array.isArray(out.matches)) {
    out.matches = out.matches.map((item) =>
      isRecord(item) && typeof item.sessionId === "string"
        ? { ...item, sessionId: encodeFleetId(hostName, item.sessionId) }
        : item,
    );
  }
  return out;
}

async function relaySessionCallToHost(
  bridge: SessionsFleetBridge,
  host: FleetHost,
  toolName: string,
  args: Record<string, unknown>,
  deadlineMs = 20_000,
): Promise<Record<string, unknown>> {
  const frame = {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: toolName, arguments: args },
  };
  const outcome = await bridge.callHost(host.hostId, frame, deadlineMs);
  if ("error" in outcome) {
    return sessionErrorResult("internal", outcome.error.message || "Host unavailable.", "unknown");
  }
  const payload = extractPayload(outcome);
  if (!payload || !isRecord(payload.data)) {
    return sessionErrorResult("internal", "Malformed host session response.", "unknown");
  }
  if (payload.isError) {
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify(payload.data) }],
      structuredContent: payload.data,
    };
  }
  const rewritten = rewriteSessionStructuredContent(host.name, payload.data, bridge.encodeFleetId);
  return sessionSuccessResult(rewritten);
}

let cachedSessionToolAllowedKeys: Map<string, ReadonlySet<string>> | null = null;

function sessionToolAllowedKeys(): Map<string, ReadonlySet<string>> {
  if (!cachedSessionToolAllowedKeys) {
    cachedSessionToolAllowedKeys = new Map();
    for (const def of fleetSessionToolDefinitions()) {
      const props = isRecord(def.inputSchema) && isRecord(def.inputSchema.properties)
        ? Object.keys(def.inputSchema.properties)
        : [];
      cachedSessionToolAllowedKeys.set(def.name, new Set(props));
    }
  }
  return cachedSessionToolAllowedKeys;
}

/**
 * Handles any `sessions_*` tool call on the account-wide `/mcp` endpoint, returning the MCP
 * `tools/call` `result` object (either success or `{ isError: true, structuredContent: { error } }`).
 */
export async function handleFleetSessionToolCall(
  bridge: SessionsFleetBridge,
  _rpcId: JsonRpcId,
  toolName: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const allowedKeys = sessionToolAllowedKeys().get(toolName);
  if (allowedKeys) {
    const unknownKeys = Object.keys(args).filter((key) => !allowedKeys.has(key));
    if (unknownKeys.length > 0) {
      return sessionErrorResult(
        "unsupported",
        `Unknown argument(s) for ${toolName}: ${unknownKeys.join(", ")}. Allowed arguments: ${[...allowedKeys].join(", ") || "none"}.`,
        "never",
      );
    }
  }
  switch (toolName) {
    case "sessions_list":
      return handleFleetSessionsList(bridge, args);
    case "sessions_create":
      return handleFleetSessionsCreate(bridge, args);
    case "sessions_get":
    case "sessions_read":
    case "sessions_append":
    case "sessions_delete":
    case "sessions_translate":
      return handleSingleSessionTool(bridge, toolName, args, "sessionId");
    case "sessions_fork":
    case "sessions_redact":
      return handleSourceSessionTool(bridge, toolName, args);
    case "sessions_merge":
      return handleFleetSessionsMerge(bridge, args);
    case "sessions_rebase":
      return handleFleetSessionsRebase(bridge, args);
    case "sessions_search":
      return handleFleetSessionsSearch(bridge, args);
    case "sessions_share":
      return handleFleetSessionsShare(bridge, args);
    case "sessions_unshare":
      return handleFleetSessionsUnshare(bridge, args);
    default:
      return sessionErrorResult("unsupported", `Unknown session tool: ${toolName}`, "never");
  }
}

async function handleFleetSessionsList(
  bridge: SessionsFleetBridge,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  let limit = 50;
  if (args.limit !== undefined) {
    if (
      typeof args.limit !== "number" ||
      !Number.isInteger(args.limit) ||
      args.limit < 1 ||
      args.limit > 100
    ) {
      return sessionErrorResult("limitExceeded", "limit must be between 1 and 100", "never");
    }
    limit = args.limit;
  }

  let frontier: Record<string, string> = {};
  if (typeof args.cursor === "string" && args.cursor.length > 0) {
    const decoded = decodeFleetCursor(args.cursor);
    if (decoded === null) {
      return sessionErrorResult("unsupported", "Invalid pagination cursor.", "never");
    }
    frontier = decoded;
  }

  let parentFilterHost: string | null = null;
  let parentRawId: string | undefined;
  if (typeof args.parentSessionId === "string" && args.parentSessionId.length > 0) {
    const decoded = bridge.decodeFleetId(args.parentSessionId);
    if (!decoded) {
      return sessionSuccessResult({ sessions: [] });
    }
    parentFilterHost = decoded.hostName;
    parentRawId = decoded.rawId;
  }

  const onlineHosts = bridge.hosts.filter(
    (h) =>
      h.online &&
      frontier[h.hostId] !== "done" &&
      (parentFilterHost === null || h.name === parentFilterHost),
  );

  const hostPages = await Promise.all(
    onlineHosts.map(async (host): Promise<FleetHostPage> => {
      const hostArgs: Record<string, unknown> = { limit };
      if (args.status !== undefined) hostArgs.status = args.status;
      if (parentRawId !== undefined) hostArgs.parentSessionId = parentRawId;
      if (args.label !== undefined) hostArgs.label = args.label;
      const hostCursor = frontier[host.hostId];
      if (hostCursor) hostArgs.cursor = hostCursor;

      const frame = {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "sessions_list", arguments: hostArgs },
      };
      const outcome = await bridge.callHost(host.hostId, frame, 10_000);
      const result = extractPayload(outcome);
      if (
        !result ||
        result.isError ||
        !isRecord(result.data) ||
        !Array.isArray(result.data.sessions)
      ) {
        return { hostId: host.hostId, hostName: host.name, agents: [] };
      }
      const rawSessions = result.data.sessions.filter(isRecord);
      const nextCursor =
        typeof result.data.nextCursor === "string" && result.data.nextCursor.length > 0
          ? result.data.nextCursor
          : undefined;
      return {
        hostId: host.hostId,
        hostName: host.name,
        agents: rawSessions,
        ...(nextCursor ? { nextCursor } : {}),
      };
    }),
  );

  const merged = mergeFleetAgentsPage(limit, frontier, hostPages, (hostName, raw) =>
    rewriteSessionForFleet(hostName, raw, bridge.encodeFleetId),
  );
  const payload: Record<string, unknown> = { sessions: merged.agents };
  if (merged.nextCursor) payload.nextCursor = merged.nextCursor;
  return sessionSuccessResult(payload);
}

async function handleFleetSessionsCreate(
  bridge: SessionsFleetBridge,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const rawWorkspace = typeof args.workspace === "string" ? args.workspace : undefined;
  const parsed = bridge.parseWorkspaceTarget(rawWorkspace);

  let target: FleetHost | null = null;
  if (parsed.hostQuery !== null) {
    target = bridge.findHostByRef(parsed.hostQuery);
    if (!target) {
      const names = bridge.hosts.map((h) => h.name).join(", ") || "none";
      return sessionErrorResult(
        "unsupported",
        `Unknown machine "${parsed.hostQuery}". Available machines: ${names}.`,
        "never",
      );
    }
    if (!target.online) {
      return sessionErrorResult(
        "internal",
        `Machine "${target.name}" is currently offline.`,
        "unknown",
      );
    }
  } else {
    target = await bridge.pickDefaultHost();
    if (!target) {
      return sessionErrorResult(
        "internal",
        "No online machine is available on this account.",
        "unknown",
      );
    }
  }

  const forwardedArgs: Record<string, unknown> = { ...args };
  if (parsed.workspace !== undefined) {
    forwardedArgs.workspace = parsed.workspace;
  } else {
    delete forwardedArgs.workspace;
  }
  return relaySessionCallToHost(bridge, target, "sessions_create", forwardedArgs);
}

async function handleSingleSessionTool(
  bridge: SessionsFleetBridge,
  toolName: string,
  args: Record<string, unknown>,
  idField: string,
): Promise<Record<string, unknown>> {
  const rawId = typeof args[idField] === "string" ? (args[idField] as string) : "";
  const decoded = bridge.decodeFleetId(rawId);
  if (!decoded) {
    return sessionErrorResult("unknownSession", "Unknown session.", "never");
  }
  const target = bridge.findHostByRef(decoded.hostName);
  if (!target) {
    return sessionErrorResult("unknownSession", "Unknown session.", "never");
  }
  if (toolName === "sessions_delete") {
    const guard = await checkCoordinatorDeleteGuard(
      bridge.exports,
      bridge.accountId,
      { hostId: target.hostId, sessionId: decoded.rawId },
      args.mode,
    );
    if (!guard.ok) {
      return sessionErrorResult(
        guard.code === "agentUnavailable" ? "internal" : "unsupported",
        guard.message,
        guard.code === "agentUnavailable" ? "unknown" : "never",
      );
    }
  }
  if (!target.online) {
    return sessionErrorResult("internal", `Machine "${target.name}" is offline.`, "unknown");
  }
  const forwardedArgs: Record<string, unknown> = { ...args, [idField]: decoded.rawId };
  return relaySessionCallToHost(bridge, target, toolName, forwardedArgs);
}

async function handleSourceSessionTool(
  bridge: SessionsFleetBridge,
  toolName: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const rawId = typeof args.sourceSessionId === "string" ? args.sourceSessionId : "";
  const decoded = bridge.decodeFleetId(rawId);
  if (!decoded) {
    return sessionErrorResult("unknownSession", "Unknown session.", "never");
  }
  const target = bridge.findHostByRef(decoded.hostName);
  if (!target) {
    return sessionErrorResult("unknownSession", "Unknown session.", "never");
  }
  if (!target.online) {
    return sessionErrorResult("internal", `Machine "${target.name}" is offline.`, "unknown");
  }
  const forwardedArgs: Record<string, unknown> = {
    ...args,
    sourceSessionId: decoded.rawId,
  };
  if (typeof args.workspace === "string") {
    const parsedWs = bridge.parseWorkspaceTarget(args.workspace);
    if (parsedWs.workspace !== undefined) {
      forwardedArgs.workspace = parsedWs.workspace;
    } else {
      delete forwardedArgs.workspace;
    }
  }
  return relaySessionCallToHost(bridge, target, toolName, forwardedArgs);
}

async function readAllEntriesInRange(
  bridge: SessionsFleetBridge,
  host: FleetHost,
  rawSessionId: string,
  fromSeq?: number,
  throughSeq?: number,
): Promise<{ entries: Array<Record<string, unknown>> } | { error: Record<string, unknown> }> {
  const entries: Array<Record<string, unknown>> = [];
  let cursor: string | undefined;
  for (let page = 0; page < 50; page++) {
    const readArgs: Record<string, unknown> = {
      sessionId: rawSessionId,
      from: "start",
      limit: 200,
    };
    if (fromSeq !== undefined && fromSeq > 1) readArgs.afterSeq = fromSeq - 1;
    if (throughSeq !== undefined) readArgs.beforeSeq = throughSeq + 1;
    if (cursor) readArgs.cursor = cursor;
    const frame = {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "sessions_read", arguments: readArgs },
    };
    const outcome = await bridge.callHost(host.hostId, frame, 15_000);
    const payload = extractPayload(outcome);
    if (!payload || !isRecord(payload.data)) {
      return { error: sessionErrorResult("internal", "Failed to read source session.", "unknown") };
    }
    if (payload.isError) {
      return {
        error: {
          isError: true,
          content: [{ type: "text", text: JSON.stringify(payload.data) }],
          structuredContent: payload.data,
        },
      };
    }
    const items = Array.isArray(payload.data.items) ? payload.data.items.filter(isRecord) : [];
    entries.push(...items);
    if (typeof payload.data.nextCursor === "string" && payload.data.nextCursor.length > 0) {
      cursor = payload.data.nextCursor;
    } else {
      break;
    }
  }
  return { entries };
}

function entryToAppendableNewEntry(entry: Record<string, unknown>): Record<string, unknown> {
  const kind =
    entry.kind === "redacted" ? "notice" : typeof entry.kind === "string" ? entry.kind : "notice";
  const out: Record<string, unknown> = { kind };
  if (typeof entry.at === "string") out.at = entry.at;
  if (isRecord(entry.author)) out.author = entry.author;
  if (typeof entry.text === "string") out.text = entry.text;
  if (entry.kind === "redacted") {
    out.text = isRecord(entry.redaction) && typeof entry.redaction.reason === "string"
      ? `[Redacted: ${entry.redaction.reason}]`
      : "[Redacted]";
  }
  if (isRecord(entry.tool)) out.tool = entry.tool;
  if (isRecord(entry.artifact)) out.artifact = entry.artifact;
  if (isRecord(entry._meta)) out._meta = entry._meta;
  return out;
}

async function handleFleetSessionsMerge(
  bridge: SessionsFleetBridge,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const targetDec = bridge.decodeFleetId(
    typeof args.targetSessionId === "string" ? args.targetSessionId : "",
  );
  const sourceDec = bridge.decodeFleetId(
    typeof args.sourceSessionId === "string" ? args.sourceSessionId : "",
  );
  if (!targetDec || !sourceDec) {
    return sessionErrorResult("unknownSession", "Unknown session.", "never");
  }
  const targetHost = bridge.findHostByRef(targetDec.hostName);
  const sourceHost = bridge.findHostByRef(sourceDec.hostName);
  if (!targetHost || !sourceHost) {
    return sessionErrorResult("unknownSession", "Unknown session.", "never");
  }
  if (!targetHost.online || !sourceHost.online) {
    return sessionErrorResult("internal", "Source or target machine is offline.", "unknown");
  }

  // Same host: native atomic merge directly on axod.
  if (targetHost.hostId === sourceHost.hostId) {
    return relaySessionCallToHost(bridge, targetHost, "sessions_merge", {
      ...args,
      targetSessionId: targetDec.rawId,
      sourceSessionId: sourceDec.rawId,
    });
  }

  // Cross-host merge: read source range from sourceHost, append onto targetHost.
  const strategy = args.strategy;
  if (strategy === "squash") {
    const summary = typeof args.summary === "string" ? args.summary : "";
    if (!summary) {
      return sessionErrorResult("unsupported", "summary is required when strategy is squash");
    }
    return relaySessionCallToHost(bridge, targetHost, "sessions_append", {
      sessionId: targetDec.rawId,
      requestId: args.requestId,
      ...(args.expectedHead !== undefined ? { expectedHead: args.expectedHead } : {}),
      entries: [
        {
          kind: "notice",
          author: { role: "system" },
          text: summary,
          _meta: { mergedFrom: args.sourceSessionId },
        },
      ],
    });
  }

  const read = await readAllEntriesInRange(
    bridge,
    sourceHost,
    sourceDec.rawId,
    typeof args.fromSeq === "number" ? args.fromSeq : undefined,
    typeof args.throughSeq === "number" ? args.throughSeq : undefined,
  );
  if ("error" in read) return read.error;
  if (read.entries.length === 0) {
    return relaySessionCallToHost(bridge, targetHost, "sessions_get", {
      sessionId: targetDec.rawId,
    });
  }
  const newEntries = read.entries.slice(0, 100).map((e) => ({
    ...entryToAppendableNewEntry(e),
    _meta: {
      ...(isRecord(e._meta) ? e._meta : {}),
      sourceSessionId: args.sourceSessionId,
      sourceSeq: e.seq,
    },
  }));
  return relaySessionCallToHost(bridge, targetHost, "sessions_append", {
    sessionId: targetDec.rawId,
    requestId: args.requestId,
    ...(args.expectedHead !== undefined ? { expectedHead: args.expectedHead } : {}),
    entries: newEntries,
  });
}

async function handleFleetSessionsRebase(
  bridge: SessionsFleetBridge,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const sourceDec = bridge.decodeFleetId(
    typeof args.sourceSessionId === "string" ? args.sourceSessionId : "",
  );
  const ontoDec = bridge.decodeFleetId(
    typeof args.ontoSessionId === "string" ? args.ontoSessionId : "",
  );
  if (!sourceDec || !ontoDec) {
    return sessionErrorResult("unknownSession", "Unknown session.", "never");
  }
  const sourceHost = bridge.findHostByRef(sourceDec.hostName);
  const ontoHost = bridge.findHostByRef(ontoDec.hostName);
  if (!sourceHost || !ontoHost) {
    return sessionErrorResult("unknownSession", "Unknown session.", "never");
  }
  if (!sourceHost.online || !ontoHost.online) {
    return sessionErrorResult("internal", "Source or onto machine is offline.", "unknown");
  }

  if (sourceHost.hostId === ontoHost.hostId) {
    const forwarded: Record<string, unknown> = {
      ...args,
      sourceSessionId: sourceDec.rawId,
      ontoSessionId: ontoDec.rawId,
    };
    if (typeof args.workspace === "string") {
      const parsedWs = bridge.parseWorkspaceTarget(args.workspace);
      if (parsedWs.workspace !== undefined) forwarded.workspace = parsedWs.workspace;
      else delete forwarded.workspace;
    }
    return relaySessionCallToHost(bridge, ontoHost, "sessions_rebase", forwarded);
  }

  // Cross-host rebase: read both prefixes and create a new session on ontoHost.
  const [ontoRead, srcRead] = await Promise.all([
    readAllEntriesInRange(
      bridge,
      ontoHost,
      ontoDec.rawId,
      1,
      typeof args.ontoSeq === "number" ? args.ontoSeq : undefined,
    ),
    readAllEntriesInRange(
      bridge,
      sourceHost,
      sourceDec.rawId,
      typeof args.fromSeq === "number" ? args.fromSeq : undefined,
      typeof args.throughSeq === "number" ? args.throughSeq : undefined,
    ),
  ]);
  if ("error" in ontoRead) return ontoRead.error;
  if ("error" in srcRead) return srcRead.error;

  const combined = [...ontoRead.entries, ...srcRead.entries]
    .slice(0, 100)
    .map(entryToAppendableNewEntry);
  return relaySessionCallToHost(bridge, ontoHost, "sessions_create", {
    idempotencyKey: args.idempotencyKey,
    ...(typeof args.name === "string" ? { name: args.name } : {}),
    entries: combined,
  });
}

async function handleFleetSessionsSearch(
  bridge: SessionsFleetBridge,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (typeof args.sessionId === "string" && args.sessionId.length > 0) {
    return handleSingleSessionTool(bridge, "sessions_search", args, "sessionId");
  }
  const limit =
    typeof args.limit === "number" && Number.isInteger(args.limit) && args.limit >= 1 && args.limit <= 100
      ? args.limit
      : 20;

  const onlineHosts = bridge.hosts.filter((h) => h.online);
  const perHost = await Promise.all(
    onlineHosts.map(async (host) => {
      const frame = {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "sessions_search", arguments: { ...args, limit } },
      };
      const outcome = await bridge.callHost(host.hostId, frame, 12_000);
      const payload = extractPayload(outcome);
      if (
        !payload ||
        payload.isError ||
        !isRecord(payload.data) ||
        !Array.isArray(payload.data.matches)
      ) {
        return [];
      }
      return payload.data.matches.filter(isRecord).map((m): Record<string, unknown> => ({
        ...m,
        ...(typeof m.sessionId === "string"
          ? { sessionId: bridge.encodeFleetId(host.name, m.sessionId) }
          : {}),
      }));
    }),
  );

  const merged = perHost
    .flat()
    .sort((a, b) => {
      const ta = typeof a.at === "string" ? Date.parse(a.at) : 0;
      const tb = typeof b.at === "string" ? Date.parse(b.at) : 0;
      return tb - ta;
    })
    .slice(0, limit);

  return sessionSuccessResult({ matches: merged });
}

async function deterministicUuidV5(seed: string): Promise<string> {
  const bytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(seed)),
  );
  // Set RFC 4122 version 5 + variant 10xx bits.
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes.slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

async function handleFleetSessionsShare(
  bridge: SessionsFleetBridge,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const idempotencyKey = typeof args.idempotencyKey === "string" ? args.idempotencyKey : "";
  if (idempotencyKey.length < 8 || idempotencyKey.length > 128) {
    return sessionErrorResult("unsupported", "idempotencyKey must be 8..=128 characters.");
  }
  const mode = args.mode === "redacted" ? "redacted" : args.mode === "snapshot" ? "snapshot" : null;
  if (!mode) {
    return sessionErrorResult("unsupported", 'mode must be "snapshot" or "redacted".');
  }
  if (args.expiresInSeconds !== undefined) {
    return sessionErrorResult("unsupported", "Expiring shares are not supported by this server.");
  }

  const fleetSessionId = typeof args.sessionId === "string" ? args.sessionId : "";
  const decoded = bridge.decodeFleetId(fleetSessionId);
  if (!decoded) {
    return sessionErrorResult("unknownSession", "Unknown session.", "never");
  }
  const target = bridge.findHostByRef(decoded.hostName);
  if (!target) {
    return sessionErrorResult("unknownSession", "Unknown session.", "never");
  }
  if (!target.online) {
    return sessionErrorResult("internal", `Machine "${target.name}" is offline.`, "unknown");
  }

  const manager = bridge.exports.AxoAccountManager?.getByName(bridge.accountId) as
    | {
        publishShare?: (
          hostId: string,
          snapshot: SharedSnapshot,
        ) => Promise<{ shareId: string; url: string } | { refused: string }>;
        lookupShare?: (
          hostId: string,
          publicationId: string,
        ) => Promise<{ shareId: string; url: string } | null>;
      }
    | undefined;
  if (!manager?.publishShare) {
    return sessionErrorResult("unsupported", "Share publishing is unavailable on this server.");
  }

  const publicationId = await deterministicUuidV5(
    `mcp-sessions-share:${bridge.accountId}:${bridge.clientId}:${idempotencyKey}`,
  );
  const existing = manager.lookupShare
    ? await manager.lookupShare(target.hostId, publicationId).catch(() => null)
    : null;

  // Fetch session metadata + entries up to atSeq.
  const getOutcome = await bridge.callHost(
    target.hostId,
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "sessions_get", arguments: { sessionId: decoded.rawId } },
    },
    10_000,
  );
  const getPayload = extractPayload(getOutcome);
  if (!getPayload || getPayload.isError || !isRecord(getPayload.data) || !isRecord(getPayload.data.session)) {
    return sessionErrorResult("unknownSession", "Unknown session.", "never");
  }
  const session = getPayload.data.session;
  const head = typeof session.head === "number" ? session.head : 0;
  const atSeq = typeof args.atSeq === "number" ? args.atSeq : head;
  if (!Number.isInteger(atSeq) || atSeq < 0 || atSeq > head) {
    return sessionErrorResult("unknownEntry", `atSeq ${atSeq} exceeds session head ${head}.`);
  }

  if (existing) {
    const nowIso = new Date().toISOString();
    return sessionSuccessResult({
      share: {
        id: existing.shareId,
        sessionId: fleetSessionId,
        atSeq,
        mode,
        url: existing.url,
        createdAt: nowIso,
      },
      duplicate: true,
    });
  }

  const read = await readAllEntriesInRange(bridge, target, decoded.rawId, 1, atSeq);
  if ("error" in read) return read.error;

  const patterns =
    isRecord(args.redactionRules) && Array.isArray(args.redactionRules.stripPatterns)
      ? args.redactionRules.stripPatterns.filter((p): p is string => typeof p === "string" && p.length > 0)
      : [];
  const stripToolOutputs =
    mode === "redacted" &&
    isRecord(args.redactionRules) &&
    args.redactionRules.stripToolOutputs === true;

  const scrub = (s: string): string => {
    let out = s;
    for (const pat of patterns) out = out.split(pat).join("[REDACTED]");
    return out;
  };

  const messages: SharedSnapshot["messages"] = [];
  for (const entry of read.entries) {
    const id = typeof entry.id === "string" ? entry.id.slice(0, 128) : `seq-${entry.seq}`;
    const ts = typeof entry.at === "string" ? Date.parse(entry.at) : NaN;
    const timestamp = Number.isFinite(ts) && ts >= 0 ? Math.floor(ts) : null;
    const kind = entry.kind;

    if (kind === "user" || kind === "assistant") {
      messages.push({
        id,
        role: kind,
        text: scrub(typeof entry.text === "string" ? entry.text : "").slice(0, 40_000),
        timestamp,
        tool: null,
        images: [],
      });
    } else if (kind === "tool_call" || kind === "tool_result") {
      const t = isRecord(entry.tool) ? entry.tool : {};
      const name = typeof t.name === "string" && t.name.length > 0 ? t.name.slice(0, 128) : "tool";
      const rawOut =
        kind === "tool_result"
          ? stripToolOutputs
            ? "[REDACTED]"
            : scrub(typeof t.output === "string" ? t.output : "")
          : scrub(t.input !== undefined ? JSON.stringify(t.input) : "");
      messages.push({
        id,
        role: "tool",
        text: "",
        timestamp,
        tool: {
          callId: typeof t.callId === "string" ? t.callId.slice(0, 256) : null,
          name,
          kind: "generic",
          subtitle: null,
          command: null,
          status: t.isError === true ? "failed" : "completed",
          output: rawOut.slice(0, 8_000),
          outputTruncated: rawOut.length > 8_000,
        },
        images: [],
      });
    } else if (kind === "notice" || kind === "redacted") {
      const text =
        kind === "redacted"
          ? "[Redacted]"
          : scrub(typeof entry.text === "string" ? entry.text : "");
      messages.push({
        id,
        role: "assistant",
        text: text.slice(0, 40_000),
        timestamp,
        tool: null,
        images: [],
      });
    }
  }

  if (messages.length === 0) {
    messages.push({
      id: "empty-session",
      role: "assistant",
      text: "(empty session)",
      timestamp: Date.now(),
      tool: null,
      images: [],
    });
  }

  const nowIso = new Date().toISOString();
  const title =
    typeof session.name === "string" && session.name.trim().length > 0
      ? session.name.trim().slice(0, 200)
      : fleetSessionId.slice(0, 200);

  const snapshot: SharedSnapshot = {
    version: SHARED_SNAPSHOT_VERSION,
    title,
    redaction: mode === "redacted" ? "redacted" : "none",
    publicationId,
    publishedAt: nowIso,
    messages: messages.slice(0, 5_000),
  };

  const published = await manager.publishShare(target.hostId, snapshot);
  if ("refused" in published) {
    return sessionErrorResult("unsupported", published.refused, "never");
  }

  return sessionSuccessResult({
    share: {
      id: published.shareId,
      sessionId: fleetSessionId,
      atSeq,
      mode,
      url: published.url,
      createdAt: nowIso,
    },
  });
}

async function handleFleetSessionsUnshare(
  bridge: SessionsFleetBridge,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const shareId = typeof args.shareId === "string" ? args.shareId : "";
  if (!shareId) {
    return sessionErrorResult("unknownShare", "Unknown share.", "never");
  }
  const manager = bridge.exports.AxoAccountManager?.getByName(bridge.accountId);
  if (!manager?.deleteShare) {
    return sessionErrorResult("unsupported", "Share revocation is unavailable on this server.");
  }
  const deleted = await manager.deleteShare(shareId);
  if (!deleted) {
    return sessionErrorResult("unknownShare", "Unknown share.", "never");
  }
  const nowIso = new Date().toISOString();
  return sessionSuccessResult({
    share: {
      id: shareId,
      sessionId: "revoked",
      atSeq: 0,
      mode: "snapshot",
      url: `${APP_ORIGIN}/s/${shareId}`,
      createdAt: nowIso,
      revokedAt: nowIso,
    },
  });
}

// ─── Tool schemas (dev.leostera.mcp/sessions) ────────────────────────────────

export function fleetSessionToolDefinitions() {
  const idSchema = { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9_.:-]+$" };
  const keySchema = { type: "string", minLength: 8, maxLength: 128, pattern: "^[A-Za-z0-9_.:-]+$" };
  const entryKinds = ["user", "assistant", "tool_call", "tool_result", "artifact", "notice", "redacted"];

  return [
    {
      name: "sessions_list",
      description:
        "List durable session logs across all online machines on this Axo account, most recently updated first (dev.leostera.mcp/sessions).",
      inputSchema: {
        type: "object",
        properties: {
          status: { type: "array", minItems: 1, items: { type: "string", enum: ["active", "archived"] } },
          parentSessionId: idSchema,
          label: {
            type: "object",
            properties: {
              key: { type: "string", minLength: 1, maxLength: 64 },
              value: { type: "string", maxLength: 256 },
            },
            required: ["key"],
            additionalProperties: false,
          },
          limit: { type: "integer", minimum: 1, maximum: 100 },
          cursor: { type: "string", minLength: 1 },
        },
        additionalProperties: false,
      },
    },
    {
      name: "sessions_get",
      description: "Get metadata and head sequence number for one session by its <host>:<id> sessionId.",
      inputSchema: {
        type: "object",
        properties: { sessionId: idSchema },
        required: ["sessionId"],
        additionalProperties: false,
      },
    },
    {
      name: "sessions_create",
      description:
        "Create a durable log-only session idempotently without starting an agent process. Pass workspace as file://<host>/<path> to target a specific machine.",
      inputSchema: {
        type: "object",
        properties: {
          idempotencyKey: keySchema,
          name: { type: "string", minLength: 1, maxLength: 80 },
          workspace: { type: "string", minLength: 1 },
          labels: { type: "object", additionalProperties: { type: "string" } },
          entries: { type: "array", items: { type: "object" } },
        },
        required: ["idempotencyKey"],
        additionalProperties: false,
      },
    },
    {
      name: "sessions_read",
      description: "Read canonical log entries from a session one page at a time (start or end, optional seq range or kind filters).",
      inputSchema: {
        type: "object",
        properties: {
          sessionId: idSchema,
          from: { type: "string", enum: ["start", "end"] },
          afterSeq: { type: "integer", minimum: 0 },
          beforeSeq: { type: "integer", minimum: 1 },
          kinds: { type: "array", minItems: 1, items: { type: "string", enum: entryKinds } },
          limit: { type: "integer", minimum: 1, maximum: 200 },
          cursor: { type: "string", minLength: 1 },
        },
        required: ["sessionId"],
        additionalProperties: false,
      },
    },
    {
      name: "sessions_append",
      description: "Append canonical entries to an active session at most once by requestId, with optional optimistic concurrency check expectedHead.",
      inputSchema: {
        type: "object",
        properties: {
          sessionId: idSchema,
          requestId: keySchema,
          expectedHead: { type: "integer", minimum: 0 },
          entries: { type: "array", minItems: 1, items: { type: "object" } },
        },
        required: ["sessionId", "requestId", "entries"],
        additionalProperties: false,
      },
    },
    {
      name: "sessions_delete",
      description: "Archive (make read-only) or permanently erase a durable session log.",
      inputSchema: {
        type: "object",
        properties: {
          sessionId: idSchema,
          mode: { type: "string", enum: ["archive", "erase"] },
        },
        required: ["sessionId", "mode"],
        additionalProperties: false,
      },
    },
    {
      name: "sessions_fork",
      description: "Fork a new independent session from a prefix (1..=atSeq) of an existing active or archived session.",
      inputSchema: {
        type: "object",
        properties: {
          idempotencyKey: keySchema,
          sourceSessionId: idSchema,
          atSeq: { type: "integer", minimum: 0 },
          name: { type: "string", minLength: 1, maxLength: 80 },
          workspace: { type: "string", minLength: 1 },
          labels: { type: "object", additionalProperties: { type: "string" } },
        },
        required: ["idempotencyKey", "sourceSessionId"],
        additionalProperties: false,
      },
    },
    {
      name: "sessions_merge",
      description: "Merge a range of entries from a source session onto a target session (same host or cross-host) via append or squash summary.",
      inputSchema: {
        type: "object",
        properties: {
          requestId: keySchema,
          targetSessionId: idSchema,
          sourceSessionId: idSchema,
          fromSeq: { type: "integer", minimum: 1 },
          throughSeq: { type: "integer", minimum: 1 },
          expectedHead: { type: "integer", minimum: 0 },
          strategy: { type: "string", enum: ["append", "squash"] },
          summary: { type: "string", minLength: 1 },
        },
        required: ["requestId", "targetSessionId", "sourceSessionId", "strategy"],
        additionalProperties: false,
      },
    },
    {
      name: "sessions_rebase",
      description: "Create a new session replaying entries from sourceSessionId onto a prefix of ontoSessionId without mutating either source.",
      inputSchema: {
        type: "object",
        properties: {
          idempotencyKey: keySchema,
          sourceSessionId: idSchema,
          ontoSessionId: idSchema,
          ontoSeq: { type: "integer", minimum: 0 },
          fromSeq: { type: "integer", minimum: 1 },
          throughSeq: { type: "integer", minimum: 1 },
          name: { type: "string", minLength: 1, maxLength: 80 },
          workspace: { type: "string", minLength: 1 },
        },
        required: ["idempotencyKey", "sourceSessionId", "ontoSessionId"],
        additionalProperties: false,
      },
    },
    {
      name: "sessions_redact",
      description: "Create a new redacted session copy applying deterministic removal, pattern scrubbing, or tombstone rules without mutating the source.",
      inputSchema: {
        type: "object",
        properties: {
          idempotencyKey: keySchema,
          sourceSessionId: idSchema,
          atSeq: { type: "integer", minimum: 0 },
          name: { type: "string", minLength: 1, maxLength: 80 },
          rules: {
            type: "object",
            properties: {
              removeKinds: { type: "array", minItems: 1, items: { type: "string" } },
              omitSeqs: { type: "array", minItems: 1, items: { type: "integer", minimum: 1 } },
              stripToolOutputs: { type: "boolean" },
              stripPatterns: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
              replaceWithTombstones: { type: "boolean" },
            },
            additionalProperties: false,
          },
        },
        required: ["idempotencyKey", "sourceSessionId", "rules"],
        additionalProperties: false,
      },
    },
    {
      name: "sessions_translate",
      description: "Translate a session log into canonical JSONL, pi-jsonl, or markdown with SHA-256 digest and lossiness report.",
      inputSchema: {
        type: "object",
        properties: {
          sessionId: idSchema,
          targetFormat: { type: "string", enum: ["canonical", "pi-jsonl", "markdown"] },
          fromSeq: { type: "integer", minimum: 1 },
          throughSeq: { type: "integer", minimum: 1 },
        },
        required: ["sessionId", "targetFormat"],
        additionalProperties: false,
      },
    },
    {
      name: "sessions_search",
      description: "Full-text search across visible session logs on all online machines (or one sessionId), returning snippets.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", minLength: 1, maxLength: 1024 },
          sessionId: idSchema,
          status: { type: "array", minItems: 1, items: { type: "string", enum: ["active", "archived"] } },
          kinds: { type: "array", minItems: 1, items: { type: "string", enum: entryKinds } },
          limit: { type: "integer", minimum: 1, maximum: 100 },
          cursor: { type: "string", minLength: 1 },
        },
        required: ["query"],
        additionalProperties: false,
      },
    },
    {
      name: "sessions_share",
      description: "Publish an immutable read-only public snapshot (or redacted snapshot) of a session pinned at atSeq and return its share URL.",
      inputSchema: {
        type: "object",
        properties: {
          idempotencyKey: keySchema,
          sessionId: idSchema,
          atSeq: { type: "integer", minimum: 0 },
          mode: { type: "string", enum: ["snapshot", "redacted"] },
          redactionRules: {
            type: "object",
            properties: {
              stripToolOutputs: { type: "boolean" },
              stripPatterns: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
            },
            additionalProperties: false,
          },
          expiresInSeconds: { type: "integer", minimum: 60 },
        },
        required: ["idempotencyKey", "sessionId", "mode"],
        additionalProperties: false,
      },
    },
    {
      name: "sessions_unshare",
      description: "Revoke a previously published session share link so it returns 404.",
      inputSchema: {
        type: "object",
        properties: { shareId: idSchema },
        required: ["shareId"],
        additionalProperties: false,
      },
    },
  ];
}
