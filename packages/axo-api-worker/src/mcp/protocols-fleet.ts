/**
 * Fleet-wide MCP server protocol routing for:
 * - `dev.leostera.mcp/timers` (5 tools)
 * - `dev.leostera.mcp/terminals` (7 tools + `terminal://{terminalId}/screen` resource)
 * - `dev.leostera.mcp/computer-use` (8 tools)
 *
 * Served on the account-wide `https://axo.leostera.dev/mcp` root as well as optional focused
 * profile endpoints (`/mcp/timers`, `/mcp/terminals`, `/mcp/computer-use`). Every host-bound
 * operation forwards through `axo.remote.mcp` to the target host's `axod`, preserving host-side
 * owner isolation, scope-isolated terminal writes, human-only computer-use confirmation gates,
 * and zero-secret HPKE input side channels.
 */
import type { HostCommandOutcome } from "../host-do";
import { agentTextUpdateProperty } from "./agent-metadata";

export const TIMERS_PROTOCOL_ID = "dev.leostera.mcp/timers" as const;
export const TERMINALS_PROTOCOL_ID = "dev.leostera.mcp/terminals" as const;
export const COMPUTER_USE_PROTOCOL_ID = "dev.leostera.mcp/computer-use" as const;

export const FLEET_TIMERS_CAPABILITIES = {
  durable: false,
  minDelayMs: 1,
  maxDelayMs: 2_592_000_000,
  minIntervalMs: 1_000,
  maxTimersPerOwner: 32,
  deliveries: ["followUp", "steer", "prompt"],
} as const;

export const FLEET_TERMINALS_CAPABILITIES = {
  supportsAnsiReads: false,
  supportsResize: true,
  supportsSignals: true,
  supportsResourceSubscriptions: false,
  maxScrollbackLines: 10_000,
  maxWriteBytes: 65_536,
} as const;

export const FLEET_COMPUTER_USE_CAPABILITIES = {
  platform: "macos",
  backgroundExecution: true,
  accessibility: true,
  screenCapture: true,
  inputSideChannel: true,
  sudoSideChannel: true,
  maxSteps: 32,
  supportedActions: [
    "click",
    "double_click",
    "right_click",
    "type_text",
    "set_value",
    "press_key",
    "hotkey",
    "scroll",
    "drag",
    "invoke_menu",
    "launch_app",
    "bring_to_front",
    "set_window_frame",
  ],
} as const;

export const TIMERS_TOOL_NAMES = new Set<string>([
  "timers_create_after",
  "timers_create_interval",
  "timers_list",
  "timers_get",
  "timers_cancel",
]);

export const TERMINALS_TOOL_NAMES = new Set<string>([
  "terminals_list",
  "terminals_create",
  "terminals_write",
  "terminals_read",
  "terminals_resize",
  "terminals_signal",
  "terminals_close",
]);

export const COMPUTER_USE_TOOL_NAMES = new Set<string>([
  "computer_capabilities",
  "computer_list_apps",
  "computer_list_windows",
  "computer_get_window_state",
  "computer_screenshot",
  "computer_act",
  "computer_run_steps",
  "computer_request_input",
]);

export const ELICITATION_TOOL_NAMES = new Set<string>([
  "elicitation_create",
]);

export const AGENT_EXT_TOOL_NAMES = new Set<string>([
  "agents_update",
  "agents_wake",
  "agents_models",
  "agents_configure",
]);

export const PROTOCOL_TOOL_NAMES = new Set<string>([
  ...TIMERS_TOOL_NAMES,
  ...TERMINALS_TOOL_NAMES,
  ...COMPUTER_USE_TOOL_NAMES,
  ...ELICITATION_TOOL_NAMES,
  ...AGENT_EXT_TOOL_NAMES,
]);

export type McpProfile = "all" | "managed-agents" | "timers" | "terminals" | "computer-use" | "elicitations" | "projects";

export const TERMINAL_RESOURCE_TEMPLATE = {
  uriTemplate: "terminal://{terminalId}/screen",
  name: "Terminal screen",
  description: "Plain-text screen and scrollback of a terminal pane (<host>:<sessionId>:<shellId>).",
  mimeType: "text/plain",
} as const;

export interface FleetProtocolHost {
  hostId: string;
  name: string;
  label: string;
  kind: string;
  online: boolean;
}

export interface FleetProtocolContext {
  hosts: FleetProtocolHost[];
  callHost(hostId: string, frame: unknown, deadlineMs: number): Promise<HostCommandOutcome>;
  findHostByRef(ref: string): FleetProtocolHost | null;
  encodeFleetId(hostName: string, rawId: string): string;
  decodeFleetId(compositeId: string): { hostName: string; rawId: string } | null;
  /** Caller's own agent identity when known by the transport (e.g. an Axo Cloud session). */
  callerAgent?: { hostId: string; sessionId: string };
}

const DEFAULT_DEADLINE_MS = 30_000;
const COMPUTER_INTERACTIVE_DEADLINE_MS = 130_000;
/** Only elicitation_create may opt out of the relay deadline. Ordinary questions
 * get the daemon's five-minute limit plus time to deliver the result. */
export function elicitationDeadlineMs(args: Record<string, unknown>): number {
  return args.timeoutMs === 0 ? 0 : 315_000;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function protocolError(code: string, message: string, retry: "never" | "afterBackoff" = "never") {
  const payload = { error: { code, message, retry } };
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

function protocolSuccess(payload: unknown) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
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

function resolveTargetHost(
  ctx: FleetProtocolContext,
  explicitHost: unknown,
): { host: FleetProtocolHost } | { error: ReturnType<typeof protocolError> } {
  if (typeof explicitHost === "string" && explicitHost.trim()) {
    const found = ctx.findHostByRef(explicitHost.trim());
    if (!found) {
      return {
        error: protocolError("invalid_argument", `Unknown host: ${explicitHost.trim()}`),
      };
    }
    if (!found.online) {
      return {
        error: protocolError("target_unavailable", `Host ${found.name} is offline.`, "afterBackoff"),
      };
    }
    return { host: found };
  }
  const online = ctx.hosts.filter((h) => h.online);
  if (online.length === 1) {
    return { host: online[0]! };
  }
  if (online.length === 0) {
    return {
      error: protocolError("target_unavailable", "No hosts are currently online.", "afterBackoff"),
    };
  }
  return {
    error: protocolError(
      "invalid_argument",
      `Specify host (online machines: ${online.map((h) => h.name).join(", ")}).`,
    ),
  };
}

function prefixTimer(hostName: string, timer: unknown, encode: FleetProtocolContext["encodeFleetId"]): unknown {
  if (!isRecord(timer)) return timer;
  return {
    ...timer,
    ...(typeof timer.id === "string" ? { id: encode(hostName, timer.id) } : {}),
    ...(typeof timer.target === "string" ? { target: encode(hostName, timer.target) } : {}),
  };
}

function prefixTerminal(hostName: string, terminal: unknown, encode: FleetProtocolContext["encodeFleetId"]): unknown {
  if (!isRecord(terminal)) return terminal;
  return {
    ...terminal,
    ...(typeof terminal.id === "string" ? { id: encode(hostName, terminal.id) } : {}),
    ...(typeof terminal.scope === "string" ? { scope: encode(hostName, terminal.scope) } : {}),
  };
}

export async function handleFleetProtocolToolCall(
  ctx: FleetProtocolContext,
  rpcId: string | number | null,
  toolName: string,
  rawArgs: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (TIMERS_TOOL_NAMES.has(toolName)) {
    return handleTimersTool(ctx, rpcId, toolName, rawArgs);
  }
  if (TERMINALS_TOOL_NAMES.has(toolName)) {
    return handleTerminalsTool(ctx, rpcId, toolName, rawArgs);
  }
  if (COMPUTER_USE_TOOL_NAMES.has(toolName)) {
    return handleComputerTool(ctx, rpcId, toolName, rawArgs);
  }
  if (ELICITATION_TOOL_NAMES.has(toolName)) {
    return handleElicitationTool(ctx, rpcId, rawArgs);
  }
  if (AGENT_EXT_TOOL_NAMES.has(toolName)) {
    return handleAgentExtTool(ctx, rpcId, toolName, rawArgs);
  }
  return protocolError("invalid_argument", `Unknown protocol tool: ${toolName}`);
}

// ─── Timers routing ─────────────────────────────────────────────────────────

/** Resolves a bare session UUID to its host name by asking online hosts for that agent. */
async function resolveSessionHostName(
  ctx: FleetProtocolContext,
  sessionId: string,
): Promise<string | null> {
  if (ctx.callerAgent?.sessionId === sessionId) {
    return ctx.hosts.find((host) => host.hostId === ctx.callerAgent!.hostId)?.name ?? null;
  }
  const matches: string[] = [];
  await Promise.all(
    ctx.hosts
      .filter((host) => host.online)
      .map(async (host) => {
        const outcome = await ctx.callHost(
          host.hostId,
          {
            jsonrpc: "2.0",
            id: "timers-self",
            method: "tools/call",
            params: { name: "agents_get", arguments: { agentId: sessionId } },
          },
          DEFAULT_DEADLINE_MS,
        );
        const extracted = extractHostToolPayload(outcome);
        if (
          extracted &&
          !extracted.isError &&
          isRecord(extracted.data) &&
          isRecord(extracted.data.agent) &&
          extracted.data.agent.id === sessionId
        ) {
          matches.push(host.name);
        }
      }),
  );
  return matches.length === 1 ? matches[0]! : null;
}

async function handleTimersTool(
  ctx: FleetProtocolContext,
  rpcId: string | number | null,
  toolName: string,
  rawArgs: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (toolName === "timers_list") {
    const { host: explicitHost, target: rawTarget, mine: rawMine, sessionId: rawSessionId, ...rest } = rawArgs;
    if (rawMine !== undefined && typeof rawMine !== "boolean") {
      return protocolError("invalid_argument", "mine must be a boolean.");
    }
    const mine = rawMine === true;
    let hostRef: unknown = explicitHost;
    let targetValue = typeof rawTarget === "string" ? rawTarget.trim() : undefined;
    if (mine || targetValue === "self") {
      let selfSession = typeof rawSessionId === "string" ? rawSessionId.trim() : "";
      let selfHost: string | undefined;
      const decodedSelf = selfSession ? ctx.decodeFleetId(selfSession) : null;
      if (decodedSelf) {
        selfHost = decodedSelf.hostName;
        selfSession = decodedSelf.rawId;
      }
      if (!selfSession && ctx.callerAgent) {
        selfSession = ctx.callerAgent.sessionId;
        selfHost = ctx.hosts.find((h) => h.hostId === ctx.callerAgent!.hostId)?.name;
      }
      if (!selfSession) {
        return protocolError("invalid_argument", 'target "self"/mine requires a known caller identity or sessionId.');
      }
      if (!selfHost) {
        selfHost = (await resolveSessionHostName(ctx, selfSession)) ?? undefined;
        if (!selfHost && hostRef === undefined) {
          return protocolError("invalid_argument", "Could not resolve the calling session's host; pass host explicitly.");
        }
      }
      targetValue = selfSession;
      if (selfHost && hostRef === undefined) hostRef = selfHost;
    }
    let targetHosts: FleetProtocolHost[] = ctx.hosts.filter((h) => h.online);
    let forwardedTarget: string | undefined;

    if (targetValue) {
      const decoded = ctx.decodeFleetId(targetValue);
      if (decoded) {
        const h = ctx.findHostByRef(decoded.hostName);
        if (!h || !h.online) return protocolSuccess({ timers: [] });
        targetHosts = [h];
        forwardedTarget = decoded.rawId;
      } else {
        forwardedTarget = targetValue;
      }
    }
    if (typeof hostRef === "string" && hostRef.trim()) {
      const h = ctx.findHostByRef(hostRef.trim());
      if (!h) return protocolError("invalid_argument", `Unknown host: ${hostRef.trim()}`);
      targetHosts = h.online ? [h] : [];
    }

    const hostArgs: Record<string, unknown> = { ...rest };
    if (forwardedTarget !== undefined) hostArgs.target = forwardedTarget;
    // Host timers are capped at 128 active entries, so 200 covers one host; pagination
    // cursors are applied fleet-wide after merging hosts.
    hostArgs.limit = 200;
    delete hostArgs.cursor;

    const settled = await Promise.all(
      targetHosts.map(async (host) => {
        const outcome = await ctx.callHost(
          host.hostId,
          {
            jsonrpc: "2.0",
            id: rpcId ?? "timers_list",
            method: "tools/call",
            params: { name: "timers_list", arguments: hostArgs },
          },
          DEFAULT_DEADLINE_MS,
        );
        const extracted = extractHostToolPayload(outcome);
        if (!extracted || extracted.isError || !isRecord(extracted.data) || !Array.isArray(extracted.data.timers)) {
          return [] as unknown[];
        }
        return extracted.data.timers.map((t) => prefixTimer(host.name, t, ctx.encodeFleetId));
      }),
    );

    const limit = typeof rawArgs.limit === "number" ? Math.max(1, Math.min(200, Math.floor(rawArgs.limit))) : 50;
    let cursor: { createdAt: string; id: string } | null = null;
    if (typeof rawArgs.cursor === "string") {
      const body = rawArgs.cursor.startsWith("tmrc:") ? rawArgs.cursor.slice(5) : "";
      if (!body) return protocolError("invalid_argument", "Invalid timer pagination cursor.");
      try {
        const padded = body.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (body.length % 4)) % 4);
        const parsed = JSON.parse(atob(padded)) as { v?: unknown; createdAt?: unknown; id?: unknown };
        if (parsed.v !== 1 || typeof parsed.createdAt !== "string" || typeof parsed.id !== "string") {
          return protocolError("invalid_argument", "Invalid timer pagination cursor.");
        }
        cursor = { createdAt: parsed.createdAt, id: parsed.id };
      } catch {
        return protocolError("invalid_argument", "Invalid timer pagination cursor.");
      }
    }
    const all = settled.flat().filter((timer): timer is Record<string, unknown> => isRecord(timer));
    const sortKey = (timer: Record<string, unknown>) => {
      const createdAt = typeof timer.createdAt === "string" ? timer.createdAt : "";
      const id = typeof timer.id === "string" ? timer.id : "";
      return { createdAt, id };
    };
    all.sort((a, b) => {
      const ka = sortKey(a);
      const kb = sortKey(b);
      if (ka.createdAt !== kb.createdAt) return ka.createdAt < kb.createdAt ? -1 : 1;
      return ka.id < kb.id ? -1 : ka.id > kb.id ? 1 : 0;
    });
    const afterCursor = cursor
      ? all.filter((timer) => {
          const key = sortKey(timer);
          return key.createdAt > cursor!.createdAt || (key.createdAt === cursor!.createdAt && key.id > cursor!.id);
        })
      : all;
    const page = afterCursor.slice(0, limit);
    const last = page[page.length - 1];
    const nextCursor = afterCursor.length > limit && last
      ? `tmrc:${btoa(JSON.stringify({ v: 1, ...sortKey(last) })).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")}`
      : undefined;
    return protocolSuccess({ timers: page, ...(nextCursor ? { nextCursor } : {}) });
  }

  if (toolName === "timers_create_after" || toolName === "timers_create_interval") {
    const { host: explicitHost, target: rawTarget, ...rest } = rawArgs;
    let targetHostRef: unknown = explicitHost;
    let forwardedTarget: unknown = rawTarget;

    if (typeof rawTarget === "string" && rawTarget.trim() === "self") {
      if (!ctx.callerAgent) {
        return protocolError("invalid_argument", 'target "self" requires a known caller identity; pass an explicit target.');
      }
      const host = ctx.hosts.find((h) => h.hostId === ctx.callerAgent!.hostId);
      if (!host) return protocolError("unknownAgent", "Caller host is no longer active.");
      targetHostRef = host.name;
      forwardedTarget = ctx.callerAgent.sessionId;
    } else if (typeof rawTarget === "string" && rawTarget.trim()) {
      const decoded = ctx.decodeFleetId(rawTarget.trim());
      if (decoded) {
        targetHostRef = decoded.hostName;
        forwardedTarget = decoded.rawId;
      }
    }

    const resolved = resolveTargetHost(ctx, targetHostRef);
    if ("error" in resolved) return resolved.error;
    const { host } = resolved;

    const forwardedArgs: Record<string, unknown> = { ...rest };
    if (forwardedTarget !== undefined) forwardedArgs.target = forwardedTarget;

    const outcome = await ctx.callHost(
      host.hostId,
      {
        jsonrpc: "2.0",
        id: rpcId ?? toolName,
        method: "tools/call",
        params: { name: toolName, arguments: forwardedArgs },
      },
      DEFAULT_DEADLINE_MS,
    );
    const extracted = extractHostToolPayload(outcome);
    if (!extracted) {
      return protocolError("target_unavailable", `Host ${host.name} unreachable.`, "afterBackoff");
    }
    if (extracted.isError) {
      return {
        isError: true,
        content: [{ type: "text", text: JSON.stringify(extracted.data) }],
        structuredContent: extracted.data,
      };
    }
    if (isRecord(extracted.data) && "timer" in extracted.data) {
      return protocolSuccess({
        timer: prefixTimer(host.name, extracted.data.timer, ctx.encodeFleetId),
      });
    }
    return protocolSuccess(extracted.data);
  }

  // timers_get / timers_cancel
  const rawId = typeof rawArgs.timerId === "string" ? rawArgs.timerId.trim() : "";
  const decoded = ctx.decodeFleetId(rawId);
  if (!decoded) {
    return protocolError("unknown_timer", `Unknown timer: ${rawId}`);
  }
  const host = ctx.findHostByRef(decoded.hostName);
  if (!host || !host.online) {
    return protocolError("unknown_timer", `Unknown timer: ${rawId}`);
  }
  const outcome = await ctx.callHost(
    host.hostId,
    {
      jsonrpc: "2.0",
      id: rpcId ?? toolName,
      method: "tools/call",
      params: { name: toolName, arguments: { timerId: decoded.rawId } },
    },
    DEFAULT_DEADLINE_MS,
  );
  const extracted = extractHostToolPayload(outcome);
  if (!extracted) {
    return protocolError("target_unavailable", `Host ${host.name} unreachable.`, "afterBackoff");
  }
  if (extracted.isError) {
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify(extracted.data) }],
      structuredContent: extracted.data,
    };
  }
  if (toolName === "timers_get" && isRecord(extracted.data) && "timer" in extracted.data) {
    return protocolSuccess({
      timer: prefixTimer(host.name, extracted.data.timer, ctx.encodeFleetId),
    });
  }
  if (toolName === "timers_cancel" && isRecord(extracted.data)) {
    return protocolSuccess({
      ...extracted.data,
      timerId: ctx.encodeFleetId(host.name, decoded.rawId),
    });
  }
  return protocolSuccess(extracted.data);
}

// ─── Terminals routing ──────────────────────────────────────────────────────

async function handleTerminalsTool(
  ctx: FleetProtocolContext,
  rpcId: string | number | null,
  toolName: string,
  rawArgs: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (toolName === "terminals_list") {
    const { host: explicitHost, scope: rawScope, ...rest } = rawArgs;
    let targetHosts: FleetProtocolHost[] = ctx.hosts.filter((h) => h.online);
    let forwardedScope: string | undefined;

    if (typeof rawScope === "string" && rawScope.trim()) {
      const decoded = ctx.decodeFleetId(rawScope.trim());
      if (decoded) {
        const h = ctx.findHostByRef(decoded.hostName);
        if (!h || !h.online) return protocolSuccess({ terminals: [] });
        targetHosts = [h];
        forwardedScope = decoded.rawId;
      } else {
        forwardedScope = rawScope.trim();
      }
    }
    if (typeof explicitHost === "string" && explicitHost.trim()) {
      const h = ctx.findHostByRef(explicitHost.trim());
      if (!h) return protocolError("invalid_argument", `Unknown host: ${explicitHost.trim()}`);
      targetHosts = h.online ? [h] : [];
    }

    const hostArgs: Record<string, unknown> = { ...rest };
    if (forwardedScope !== undefined) hostArgs.scope = forwardedScope;

    const settled = await Promise.all(
      targetHosts.map(async (host) => {
        const outcome = await ctx.callHost(
          host.hostId,
          {
            jsonrpc: "2.0",
            id: rpcId ?? "terminals_list",
            method: "tools/call",
            params: { name: "terminals_list", arguments: hostArgs },
          },
          DEFAULT_DEADLINE_MS,
        );
        const extracted = extractHostToolPayload(outcome);
        if (!extracted || extracted.isError || !isRecord(extracted.data) || !Array.isArray(extracted.data.terminals)) {
          return [] as unknown[];
        }
        return extracted.data.terminals.map((t) => prefixTerminal(host.name, t, ctx.encodeFleetId));
      }),
    );

    const limit = typeof rawArgs.limit === "number" ? Math.max(1, Math.min(200, Math.floor(rawArgs.limit))) : 50;
    return protocolSuccess({ terminals: settled.flat().slice(0, limit) });
  }

  if (toolName === "terminals_create") {
    const { host: explicitHost, scope: rawScope, ...rest } = rawArgs;
    let targetHostRef: unknown = explicitHost;
    let forwardedScope: unknown = rawScope;

    if (typeof rawScope === "string" && rawScope.trim()) {
      const decoded = ctx.decodeFleetId(rawScope.trim());
      if (decoded) {
        targetHostRef = decoded.hostName;
        forwardedScope = decoded.rawId;
      }
    }

    const resolved = resolveTargetHost(ctx, targetHostRef);
    if ("error" in resolved) return resolved.error;
    const { host } = resolved;

    const forwardedArgs: Record<string, unknown> = { ...rest };
    if (forwardedScope !== undefined) forwardedArgs.scope = forwardedScope;

    const outcome = await ctx.callHost(
      host.hostId,
      {
        jsonrpc: "2.0",
        id: rpcId ?? "terminals_create",
        method: "tools/call",
        params: { name: "terminals_create", arguments: forwardedArgs },
      },
      DEFAULT_DEADLINE_MS,
    );
    const extracted = extractHostToolPayload(outcome);
    if (!extracted) {
      return protocolError("internal", `Host ${host.name} unreachable.`, "afterBackoff");
    }
    if (extracted.isError) {
      return {
        isError: true,
        content: [{ type: "text", text: JSON.stringify(extracted.data) }],
        structuredContent: extracted.data,
      };
    }
    if (isRecord(extracted.data) && "terminal" in extracted.data) {
      return protocolSuccess({
        terminal: prefixTerminal(host.name, extracted.data.terminal, ctx.encodeFleetId),
      });
    }
    return protocolSuccess(extracted.data);
  }

  // terminals_write / terminals_read / terminals_resize / terminals_signal / terminals_close
  const rawId = typeof rawArgs.terminalId === "string" ? rawArgs.terminalId.trim() : "";
  const decoded = ctx.decodeFleetId(rawId);
  if (!decoded) {
    return protocolError("unknown_terminal", `Unknown terminal: ${rawId}`);
  }
  const host = ctx.findHostByRef(decoded.hostName);
  if (!host || !host.online) {
    return protocolError("unknown_terminal", `Unknown terminal: ${rawId}`);
  }

  const forwardedArgs: Record<string, unknown> = {
    ...rawArgs,
    terminalId: decoded.rawId,
  };
  delete forwardedArgs.host;

  const outcome = await ctx.callHost(
    host.hostId,
    {
      jsonrpc: "2.0",
      id: rpcId ?? toolName,
      method: "tools/call",
      params: { name: toolName, arguments: forwardedArgs },
    },
    DEFAULT_DEADLINE_MS,
  );
  const extracted = extractHostToolPayload(outcome);
  if (!extracted) {
    return protocolError("internal", `Host ${host.name} unreachable.`, "afterBackoff");
  }
  if (extracted.isError) {
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify(extracted.data) }],
      structuredContent: extracted.data,
    };
  }
  if (isRecord(extracted.data)) {
    const out: Record<string, unknown> = { ...extracted.data };
    if (typeof out.terminalId === "string") {
      out.terminalId = ctx.encodeFleetId(host.name, out.terminalId);
    }
    if ("terminal" in out) {
      out.terminal = prefixTerminal(host.name, out.terminal, ctx.encodeFleetId);
    }
    return protocolSuccess(out);
  }
  return protocolSuccess(extracted.data);
}

// ─── Computer Use routing ───────────────────────────────────────────────────

async function handleComputerTool(
  ctx: FleetProtocolContext,
  rpcId: string | number | null,
  toolName: string,
  rawArgs: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const { host: explicitHost, ...forwardedArgs } = rawArgs;
  const resolved = resolveTargetHost(ctx, explicitHost);
  if ("error" in resolved) return resolved.error;
  const { host } = resolved;

  const deadlineMs =
    toolName === "computer_act" ||
    toolName === "computer_run_steps" ||
    toolName === "computer_request_input"
      ? COMPUTER_INTERACTIVE_DEADLINE_MS
      : DEFAULT_DEADLINE_MS;

  const outcome = await ctx.callHost(
    host.hostId,
    {
      jsonrpc: "2.0",
      id: rpcId ?? toolName,
      method: "tools/call",
      params: { name: toolName, arguments: forwardedArgs },
    },
    deadlineMs,
  );
  const extracted = extractHostToolPayload(outcome);
  if (!extracted) {
    return protocolError("permission_denied", `Host ${host.name} unreachable.`, "afterBackoff");
  }
  if (extracted.isError) {
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify(extracted.data) }],
      structuredContent: extracted.data,
    };
  }
  return protocolSuccess(extracted.data);
}

// ─── Standard MCP Elicitation (`elicitation_create`) ────────────────────────

async function handleElicitationTool(
  ctx: FleetProtocolContext,
  rpcId: string | number | null,
  rawArgs: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const { host: explicitHost, sessionId: rawSid, ...rest } = rawArgs;
  let targetHostRef: unknown = explicitHost;
  let forwardedSid: unknown = rawSid;

  if (typeof rawSid === "string" && rawSid.trim()) {
    const decoded = ctx.decodeFleetId(rawSid.trim());
    if (decoded) {
      targetHostRef = decoded.hostName;
      forwardedSid = decoded.rawId;
    }
  }

  const resolved = resolveTargetHost(ctx, targetHostRef);
  if ("error" in resolved) return resolved.error;
  const { host } = resolved;

  const forwardedArgs: Record<string, unknown> = { ...rest };
  if (forwardedSid !== undefined) forwardedArgs.sessionId = forwardedSid;

  const outcome = await ctx.callHost(
    host.hostId,
    {
      jsonrpc: "2.0",
      id: rpcId ?? "elicitation_create",
      method: "tools/call",
      params: { name: "elicitation_create", arguments: forwardedArgs },
    },
    elicitationDeadlineMs(forwardedArgs),
  );
  const extracted = extractHostToolPayload(outcome);
  if (!extracted) {
    return protocolError("target_unavailable", `Host ${host.name} unreachable.`, "afterBackoff");
  }
  if (extracted.isError) {
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify(extracted.data) }],
      structuredContent: extracted.data,
    };
  }
  return protocolSuccess(extracted.data);
}

// ─── Managed Agents v2 extensions (`agents_update`, `agents_wake`, `agents_models`, `agents_configure`) ───

function prefixFleetAgent(
  hostName: string,
  agent: unknown,
  encode: FleetProtocolContext["encodeFleetId"],
): unknown {
  if (!isRecord(agent)) return agent;
  const out: Record<string, unknown> = { ...agent };
  if (typeof out.id === "string") out.id = encode(hostName, out.id);
  if (typeof out.sessionId === "string") out.sessionId = encode(hostName, out.sessionId);
  if (typeof out.workspace === "string") {
    const cleaned = out.workspace.startsWith("/") ? out.workspace : `/${out.workspace}`;
    out.workspace = `file://${hostName}${cleaned}`;
  }
  return out;
}

async function handleAgentExtTool(
  ctx: FleetProtocolContext,
  rpcId: string | number | null,
  toolName: string,
  rawArgs: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (toolName === "agents_models" && typeof rawArgs.agentId !== "string") {
    const { host: explicitHost, ...forwardedArgs } = rawArgs;
    const resolved = resolveTargetHost(ctx, explicitHost);
    if ("error" in resolved) return resolved.error;
    const { host } = resolved;
    const outcome = await ctx.callHost(
      host.hostId,
      {
        jsonrpc: "2.0",
        id: rpcId ?? toolName,
        method: "tools/call",
        params: { name: toolName, arguments: forwardedArgs },
      },
      DEFAULT_DEADLINE_MS,
    );
    const extracted = extractHostToolPayload(outcome);
    if (!extracted) {
      return protocolError("agentUnavailable", `Host ${host.name} unreachable.`, "afterBackoff");
    }
    if (extracted.isError) {
      return {
        isError: true,
        content: [{ type: "text", text: JSON.stringify(extracted.data) }],
        structuredContent: extracted.data,
      };
    }
    return protocolSuccess(extracted.data);
  }

  const rawAgentId = typeof rawArgs.agentId === "string" ? rawArgs.agentId.trim() : "";
  const decoded = ctx.decodeFleetId(rawAgentId);
  if (!decoded) {
    return protocolError("unknownAgent", "No such agent.");
  }
  const host = ctx.findHostByRef(decoded.hostName);
  if (!host || (!host.online && toolName !== "agents_update")) {
    return protocolError("unknownAgent", "No such agent.");
  }

  const forwardedArgs: Record<string, unknown> = {
    ...rawArgs,
    agentId: decoded.rawId,
  };
  delete forwardedArgs.host;

  const outcome = await ctx.callHost(
    host.hostId,
    {
      jsonrpc: "2.0",
      id: rpcId ?? toolName,
      method: "tools/call",
      params: { name: toolName, arguments: forwardedArgs },
    },
    DEFAULT_DEADLINE_MS,
  );
  const extracted = extractHostToolPayload(outcome);
  if (!extracted) {
    return protocolError("agentUnavailable", `Host ${host.name} unreachable.`, "afterBackoff");
  }
  if (extracted.isError) {
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify(extracted.data) }],
      structuredContent: extracted.data,
    };
  }
  if (isRecord(extracted.data) && "agent" in extracted.data) {
    return protocolSuccess({
      ...extracted.data,
      agent: prefixFleetAgent(host.name, extracted.data.agent, ctx.encodeFleetId),
    });
  }
  return protocolSuccess(extracted.data);
}

// ─── Terminal MCP Resource reader (`terminal://{terminalId}/screen`) ────────

export async function handleTerminalResourceRead(
  ctx: FleetProtocolContext,
  uri: string,
): Promise<
  | { ok: true; contents: Array<{ uri: string; mimeType: string; text: string }> }
  | { ok: false; code: number; message: string }
> {
  const match = /^terminal:\/\/([^/]+)\/screen$/.exec(uri);
  if (!match) {
    return { ok: false, code: -32602, message: `Unsupported terminal resource URI: ${uri}` };
  }
  const compositeId = decodeURIComponent(match[1]!);
  const res = await handleTerminalsTool(ctx, "resource-read", "terminals_read", {
    terminalId: compositeId,
    lines: 500,
  });
  if (res.isError || !isRecord(res.structuredContent) || typeof res.structuredContent.screen !== "string") {
    return { ok: false, code: -32002, message: `Terminal not found or unreadable: ${compositeId}` };
  }
  return {
    ok: true,
    contents: [
      {
        uri,
        mimeType: "text/plain",
        text: res.structuredContent.screen,
      },
    ],
  };
}

// ─── Tool declarations ──────────────────────────────────────────────────────

export function fleetProtocolToolDefinitions(profile: McpProfile = "all") {
  const idSchema = { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9_.:-]+$" };
  const keySchema = { type: "string", minLength: 8, maxLength: 128, pattern: "^[A-Za-z0-9_.:-]+$" };
  const hostProp = {
    type: "string",
    description: "Target machine name (from hosts_list). Optional if implied by composite ID or only one machine is online.",
  };

  const timersTools = [
    {
      name: "timers_create_after",
      description:
        "Schedule a one-shot delayed message to an open session/agent (<host>:<sessionId>) after delayMs. Runtime-only; creation returns a timer handle immediately.",
      inputSchema: {
        type: "object",
        required: ["text", "delayMs"],
        properties: {
          host: hostProp,
          text: { type: "string", minLength: 1, maxLength: 100_000 },
          delayMs: { type: "integer", minimum: 1, maximum: 2_592_000_000 },
          target: { ...idSchema, description: 'Target session/agent ID (<host>:<sessionId>), or "self" for the calling agent.' },
          delivery: { type: "string", enum: ["followUp", "steer", "prompt"] },
          idempotencyKey: keySchema,
          metadata: { type: "object" },
        },
        additionalProperties: false,
      },
    },
    {
      name: "timers_create_interval",
      description:
        "Schedule a recurring message every intervalMs to an open session/agent (<host>:<sessionId>). No catch-up bursts; uncertain delivery stops recurrence.",
      inputSchema: {
        type: "object",
        required: ["text", "intervalMs"],
        properties: {
          host: hostProp,
          text: { type: "string", minLength: 1, maxLength: 100_000 },
          intervalMs: { type: "integer", minimum: 1_000, maximum: 86_400_000 },
          target: { ...idSchema, description: 'Target session/agent ID (<host>:<sessionId>), or "self" for the calling agent.' },
          delivery: { type: "string", enum: ["followUp", "steer", "prompt"] },
          maxFirings: { type: "integer", minimum: 1 },
          idempotencyKey: keySchema,
          metadata: { type: "object" },
        },
        additionalProperties: false,
      },
    },
    {
      name: "timers_list",
      description:
        'List active runtime timers across online machines (metadata only; omits message text), optionally scoped to one target or the calling agent with mine: true/target: "self".',
      inputSchema: {
        type: "object",
        properties: {
          host: hostProp,
          target: idSchema,
          mine: { type: "boolean", description: "Only timers targeting the calling agent (requires a known caller identity or sessionId)." },
          sessionId: { ...idSchema, description: "Calling agent's own session ID (<host>:<sessionId> or bare UUID)." },
          includeRetired: { type: "boolean" },
          cursor: { type: "string", minLength: 1, maxLength: 512 },
          limit: { type: "integer", minimum: 1, maximum: 200 },
        },
        additionalProperties: false,
      },
    },
    {
      name: "timers_get",
      description: "Get metadata for one owned timer by <host>:<timerId>.",
      inputSchema: {
        type: "object",
        required: ["timerId"],
        properties: { timerId: idSchema },
        additionalProperties: false,
      },
    },
    {
      name: "timers_cancel",
      description: "Cancel future firings of an owned timer (<host>:<timerId>). Already-admitted sends cannot be retracted.",
      inputSchema: {
        type: "object",
        required: ["timerId"],
        properties: { timerId: idSchema },
        additionalProperties: false,
      },
    },
  ];

  const terminalsTools = [
    {
      name: "terminals_list",
      description: "List interactive PTY terminals across online machines (IDs formatted as <host>:<sessionId>:<shellId>).",
      inputSchema: {
        type: "object",
        properties: {
          host: hostProp,
          scope: idSchema,
          includeExited: { type: "boolean" },
          cursor: { type: "string", minLength: 1, maxLength: 512 },
          limit: { type: "integer", minimum: 1, maximum: 200 },
        },
        additionalProperties: false,
      },
    },
    {
      name: "terminals_create",
      description: "Create a new PTY terminal pane inside an authorized session scope (<host>:<sessionId>).",
      inputSchema: {
        type: "object",
        properties: {
          host: hostProp,
          scope: { ...idSchema, description: "Session ID (<host>:<sessionId>) to open the terminal in." },
          title: { type: "string", minLength: 1, maxLength: 128 },
          cwd: { type: "string", minLength: 1, maxLength: 4096 },
          cols: { type: "integer", minimum: 10, maximum: 500 },
          rows: { type: "integer", minimum: 2, maximum: 300 },
          metadata: { type: "object" },
        },
        additionalProperties: false,
      },
    },
    {
      name: "terminals_write",
      description:
        "Send keystrokes or bytes to an owned PTY terminal (<host>:<sessionId>:<shellId>). End commands with \"\\r\"; \"\\u0003\" is Ctrl-C.",
      inputSchema: {
        type: "object",
        required: ["terminalId", "data"],
        properties: {
          terminalId: idSchema,
          data: { type: "string", minLength: 1, maxLength: 65_536 },
          encoding: { type: "string", enum: ["utf8", "base64"] },
        },
        additionalProperties: false,
      },
    },
    {
      name: "terminals_read",
      description: "Read plain-text screen and scrollback from a PTY terminal (<host>:<sessionId>:<shellId>).",
      inputSchema: {
        type: "object",
        required: ["terminalId"],
        properties: {
          terminalId: idSchema,
          lines: { type: "integer", minimum: 1, maximum: 10_000 },
          includeAnsi: { type: "boolean" },
          sinceSeq: { type: "integer", minimum: 0 },
        },
        additionalProperties: false,
      },
    },
    {
      name: "terminals_resize",
      description: "Resize an owned PTY terminal (<host>:<sessionId>:<shellId>).",
      inputSchema: {
        type: "object",
        required: ["terminalId", "cols", "rows"],
        properties: {
          terminalId: idSchema,
          cols: { type: "integer", minimum: 10, maximum: 500 },
          rows: { type: "integer", minimum: 2, maximum: 300 },
        },
        additionalProperties: false,
      },
    },
    {
      name: "terminals_signal",
      description: "Deliver a POSIX signal (SIGINT, SIGTERM, SIGKILL, SIGHUP, SIGQUIT) or EOF to an owned PTY terminal.",
      inputSchema: {
        type: "object",
        required: ["terminalId", "signal"],
        properties: {
          terminalId: idSchema,
          signal: { type: "string", enum: ["SIGINT", "SIGTERM", "SIGKILL", "SIGHUP", "SIGQUIT", "EOF"] },
        },
        additionalProperties: false,
      },
    },
    {
      name: "terminals_close",
      description: "Close an owned PTY terminal (<host>:<sessionId>:<shellId>) and end its process.",
      inputSchema: {
        type: "object",
        required: ["terminalId"],
        properties: {
          terminalId: idSchema,
          force: { type: "boolean" },
        },
        additionalProperties: false,
      },
    },
  ];

  const computerTools = [
    {
      name: "computer_capabilities",
      description: "Query a host's desktop automation platform, OS accessibility/screen-capture permissions, and supported actions.",
      inputSchema: {
        type: "object",
        properties: { host: hostProp },
        additionalProperties: false,
      },
    },
    {
      name: "computer_list_apps",
      description: "List running desktop applications and PIDs on a host.",
      inputSchema: {
        type: "object",
        properties: { host: hostProp },
        additionalProperties: false,
      },
    },
    {
      name: "computer_list_windows",
      description: "List desktop windows on a host, optionally filtered by pid or appName.",
      inputSchema: {
        type: "object",
        properties: {
          host: hostProp,
          pid: { type: "integer", minimum: 1 },
          appName: { type: "string", minLength: 1, maxLength: 256 },
        },
        additionalProperties: false,
      },
    },
    {
      name: "computer_get_window_state",
      description: "Inspect a window's accessibility elements (returning <snapshotId>:<index> tokens) and optional screenshot.",
      inputSchema: {
        type: "object",
        required: ["pid", "windowId"],
        properties: {
          host: hostProp,
          pid: { type: "integer", minimum: 1 },
          windowId: { type: "integer", minimum: 0 },
          query: { type: "string", minLength: 1, maxLength: 256 },
          includeScreenshot: { type: "boolean" },
          maxElements: { type: "integer", minimum: 1, maximum: 2_000 },
        },
        additionalProperties: false,
      },
    },
    {
      name: "computer_screenshot",
      description: "Capture the desktop display or a specific region on a host.",
      inputSchema: {
        type: "object",
        properties: {
          host: hostProp,
          displayId: { type: "integer", minimum: 0 },
          region: {
            type: "object",
            required: ["x", "y", "width", "height"],
            properties: {
              x: { type: "number" },
              y: { type: "number" },
              width: { type: "number", minimum: 0 },
              height: { type: "number", minimum: 0 },
            },
            additionalProperties: false,
          },
        },
        additionalProperties: false,
      },
    },
    {
      name: "computer_act",
      description:
        "Execute a single typed desktop UI action (click, type_text, set_value, hotkey, etc.) through the host's human-only safety gate. Set confirm: true to always ask the person; callers can never bypass confirmation.",
      inputSchema: {
        type: "object",
        required: ["action"],
        properties: {
          host: hostProp,
          action: {
            type: "object",
            required: ["kind"],
            properties: {
              kind: {
                type: "string",
                enum: [
                  "click",
                  "double_click",
                  "right_click",
                  "type_text",
                  "set_value",
                  "press_key",
                  "hotkey",
                  "scroll",
                  "drag",
                  "invoke_menu",
                  "launch_app",
                  "bring_to_front",
                  "set_window_frame",
                ],
              },
            },
          },
          confirm: { type: "boolean" },
        },
        additionalProperties: false,
      },
    },
    {
      name: "computer_run_steps",
      description:
        "Execute an ordered batch of 1-32 gated desktop UI actions on a host with optional post-step window observation. Stops immediately on decline or error.",
      inputSchema: {
        type: "object",
        required: ["steps"],
        properties: {
          host: hostProp,
          pid: { type: "integer", minimum: 1 },
          windowId: { type: "integer", minimum: 0 },
          steps: {
            type: "array",
            minItems: 1,
            maxItems: 32,
            items: {
              type: "object",
              required: ["action"],
              properties: {
                action: { type: "object" },
                confirm: { type: "boolean" },
              },
              additionalProperties: false,
            },
          },
          observe: {
            type: "object",
            properties: {
              query: { type: "string", minLength: 1, maxLength: 256 },
              includeScreenshot: { type: "boolean" },
            },
            additionalProperties: false,
          },
        },
        additionalProperties: false,
      },
    },
    {
      name: "computer_request_input",
      description:
        "Out-of-band human-only credential/secret fill for a GUI form or Linux non-interactive sudo command. Secret values never pass through MCP; returns a receipt only.",
      inputSchema: {
        type: "object",
        required: ["target"],
        properties: {
          host: hostProp,
          target: {
            type: "object",
            required: ["kind"],
            properties: {
              kind: { type: "string", enum: ["gui", "sudo"] },
            },
          },
          reason: { type: "string", minLength: 1, maxLength: 512 },
        },
        additionalProperties: false,
      },
    },
  ];

  const elicitationTools = [
    {
      name: "elicitation_create",
      description:
        "Ask the human a yes/no confirmation, structured form (requestedSchema), or HTTPS URL prompt on their devices (standard MCP elicitation/create request/result shape; strictly human-only).",
      inputSchema: {
        type: "object",
        required: ["message"],
        properties: {
          host: hostProp,
          sessionId: { ...idSchema, description: "Optional session/agent ID (<host>:<sessionId>) to associate the prompt with." },
          message: { type: "string", minLength: 1, maxLength: 4_000 },
          mode: { type: "string", enum: ["form", "url"] },
          requestedSchema: {
            type: "object",
            description: "Flat JSON Schema object of primitive fields (string/number/integer/boolean, max 16 fields) for mode=\"form\".",
          },
          url: {
            type: "string",
            minLength: 8,
            maxLength: 2_048,
            description: "Strict https:// URL for out-of-band human action (mode=\"url\").",
          },
          title: { type: "string", minLength: 1, maxLength: 120 },
          timeoutMs: {
            type: "integer", anyOf: [{ const: 0 }, { minimum: 1_000, maximum: 300_000 }],
            description: "Set to 0 to wait until the person answers or the request is cancelled. Defaults to 300000 ms.",
          },
        },
        additionalProperties: false,
      },
    },
  ];

  const agentExtTools = [
    {
      name: "agents_update",
      description: "Keep an agent’s name/emoji concise and its purpose (what it is working on) and statusText (short current progress) fresh. Requires at least one field. Text is trimmed, non-empty, max 200 characters; null clears purpose/statusText. Lifecycle status is unchanged. Metadata-only updates also work offline.",
      inputSchema: {
        type: "object",
        required: ["agentId"],
        properties: {
          agentId: idSchema,
          name: { type: "string", minLength: 1, maxLength: 80 },
          emoji: { type: "string", minLength: 1, maxLength: 16 },
          purpose: agentTextUpdateProperty,
          statusText: agentTextUpdateProperty,
        },
        anyOf: ["name", "emoji", "purpose", "statusText"].map(field => ({ required: [field] })),
        additionalProperties: false,
      },
    },
    {
      name: "agents_wake",
      description: "Wake a dormant managed agent harness (<host>:<agentId>) without sending a prompt or interrupting an active turn.",
      inputSchema: {
        type: "object",
        required: ["agentId"],
        properties: { agentId: idSchema },
        additionalProperties: false,
      },
    },
    {
      name: "agents_models",
      description: "List available providers, models, thinking levels, and current model selection for a managed agent (<host>:<agentId>) or a host's harness.",
      inputSchema: {
        type: "object",
        properties: {
          host: hostProp,
          agentId: idSchema,
          harness: { type: "string", minLength: 1, maxLength: 64 },
        },
        additionalProperties: false,
      },
    },
    {
      name: "agents_configure",
      description: "Switch a managed agent's live model (provider + modelId) and/or thinkingLevel (<host>:<agentId>).",
      inputSchema: {
        type: "object",
        required: ["agentId"],
        properties: {
          agentId: idSchema,
          provider: { type: "string", minLength: 1, maxLength: 128 },
          modelId: { type: "string", minLength: 1, maxLength: 256 },
          thinkingLevel: {
            type: "string",
            enum: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
          },
        },
        additionalProperties: false,
      },
    },
  ];

  if (profile === "timers") return timersTools;
  if (profile === "terminals") return terminalsTools;
  if (profile === "computer-use") return computerTools;
  if (profile === "elicitations") return elicitationTools;
  if (profile === "projects") return [];
  return [...timersTools, ...terminalsTools, ...computerTools, ...elicitationTools, ...agentExtTools];
}
