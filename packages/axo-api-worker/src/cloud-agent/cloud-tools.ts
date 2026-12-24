import { ASSET_LIMITS, type McpfsServersResponse, type ToolDefinition } from "@axo/protocol";
import {
  MCPFS_EVENT_TOOL_NAMES,
  mcpfsEventsListInputSchema,
  mcpfsEventsSubscribeInputSchema,
  mcpfsEventsUnsubscribeInputSchema,
  mcpfsEventToolDefinitions,
} from "../mcpfs/events";
import type { CloudToolDefinition } from "./providers";

export const CLOUD_TOOL_TIMEOUT_MS = 30_000;
export const CLOUD_MCPFS_TIMEOUT_MS = 120_000;
export const CLOUD_TOOL_DISCOVERY_TIMEOUT_MS = 3_000;
export const CLOUD_TOOL_OUTPUT_BYTES = 64 * 1024;
/**
 * Max raw bytes requested in one `app_assets_read` call on Axo Cloud (divisible by 3 for clean
 * base64 paging). Serialized JSON output is also bounded to `CLOUD_TOOL_OUTPUT_BYTES` so even
 * control-character-heavy `as: "text"` reads return valid, un-truncated JSON.
 */
export const CLOUD_ASSET_READ_MAX_BYTES = 30 * 1024;

/**
 * Fleet tools that require a local HTTP client / Bearer token and are unusable on Axo Cloud.
 * Note: `widget_create` stores and publishes widgets directly via AxoAssetsDO + R2, so it stays visible on Axo Cloud.
 */
const CLOUD_HIDDEN_FLEET_TOOLS = new Set(["files_upload_prepare"]);

type McpfsCloudToolName =
  | "mcpfs_servers"
  | "mcpfs_search"
  | "mcpfs_call"
  | "mcpfs_events_subscribe"
  | "mcpfs_events_unsubscribe"
  | "mcpfs_events_list";

// Provider names are opaque dispatch keys, never parsed back into an app or host.
type Route =
  | { kind: "fleet"; name: string }
  | { kind: "mcpfs"; name: McpfsCloudToolName }
  | { kind: "nativeAccount"; service: string; name: string };
export type CloudToolsSender = {
  id?: string;
  name?: string;
  emoji?: string;
};

export type CloudToolsOptions = {
  accountId: string;
  sessionId: string;
  hostId: string;
  env: Env;
  exports: any;
  signal: AbortSignal;
  /** Optional synchronous resolver for this Cloud agent's sender identity (RFD0106). */
  callerSender?(): CloudToolsSender | null | undefined;
  elicitation?(args: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
};
export type CloudFleetTools = {
  definitions: CloudToolDefinition[];
  call(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
  timeoutMs(name: string, args: Record<string, unknown>): number;
};

export type CloudToolCallDetailed = {
  content: string;
  details?: unknown;
};

/** Account routing is injected by the root composition layer, never imported by this registry. */
export async function createCloudTools(options: CloudToolsOptions & { fleet: CloudFleetTools }): Promise<{
  definitions: CloudToolDefinition[];
  call(name: string, args: Record<string, unknown>): Promise<string>;
  callDetailed?(name: string, args: Record<string, unknown>): Promise<CloudToolCallDetailed>;
}> {
  options.signal.throwIfAborted();
  const routes = new Map<string, Route>();
  const definitions: CloudToolDefinition[] = [];
  const add = (base: string, definition: CloudToolDefinition, route: Route) => {
    const stem = base.replace(/[^A-Za-z0-9_]/g, "_");
    let name = stem.slice(0, 64);
    for (let n = 2; routes.has(name); n++) {
      const suffix = `_${n}`;
      name = stem.slice(0, 64 - suffix.length) + suffix;
    }
    routes.set(name, route);
    definitions.push({ name, description: definition.description, inputSchema: definition.inputSchema });
  };
  for (const definition of options.fleet.definitions) {
    // mcpfs_events_* tools are gated on `mcpfsConnected` below so Cloud binds default agentId
    // to this session and hides them when mcpfs is disconnected.
    if (MCPFS_EVENT_TOOL_NAMES.has(definition.name)) continue;
    if (CLOUD_HIDDEN_FLEET_TOOLS.has(definition.name)) continue;
    add(definition.name, definition, { kind: "fleet", name: definition.name });
  }

  const account = () => (options.exports.AxoAccountManager ?? options.exports.AxoAccountDirectory).getByName(options.accountId);
  // First-class account mcpfs integration (RFD0104) & MCP Events (RFD0105): expose direct mcpfs tools when connected.
  let mcpfsConnected = false;
  try {
    const manager = account();
    if (typeof manager.listCloudMcpfsServers === "function") {
      const mcpfs = await withCloudToolDeadline(
        options.signal,
        CLOUD_TOOL_DISCOVERY_TIMEOUT_MS,
        async () => manager.listCloudMcpfsServers() as Promise<McpfsServersResponse>,
      );
      mcpfsConnected = Boolean(mcpfs?.connected);
    }
  } catch {
    options.signal.throwIfAborted();
  }
  if (mcpfsConnected) {
    for (const definition of MCPFS_CLOUD_TOOLS) {
      add(definition.name, definition, { kind: "mcpfs", name: definition.name as McpfsCloudToolName });
    }
  }

  // Native account tools (`notify`, `assets`). An unavailable directory must not take the fleet surface down.
  let nativeAccountTools: ToolDefinition[] = [];
  try {
    nativeAccountTools = await withCloudToolDeadline(options.signal, CLOUD_TOOL_DISCOVERY_TIMEOUT_MS, async () => account().listCloudAppTools());
  } catch {
    options.signal.throwIfAborted();
  }
  const seen = new Set<string>();
  for (const tool of [...nativeAccountTools].sort((a, b) => `${a.service}\0${a.name}`.localeCompare(`${b.service}\0${b.name}`))) {
    const identity = `${tool.service}\0${tool.name}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    add(`app_${tool.service}_${tool.name}`, adaptCloudNativeAccountTool(tool), { kind: "nativeAccount", service: tool.service, name: tool.name });
  }

  let cachedCallerSender: Promise<CloudToolsSender | null> | null = null;
  const resolveCallerSender = async (signal: AbortSignal): Promise<CloudToolsSender | null> => {
    if (typeof options.callerSender === "function") {
      return sanitizeCloudCallerSender(options.callerSender(), options);
    }
    if (!cachedCallerSender) {
      cachedCallerSender = fetchCloudCallerSender(options, signal).catch(() => ({
        id: `${options.hostId}:${options.sessionId}`,
      }));
    }
    return cachedCallerSender;
  };

  const invoke = async (name: string, args: Record<string, unknown>): Promise<CloudToolCallDetailed> => {
    if (!args || typeof args !== "object" || Array.isArray(args)) {
      return { content: output({ error: "Tool arguments must be an object" }) };
    }
    const route = routes.get(name);
    try {
      options.signal.throwIfAborted();
      if (!route) return { content: output({ error: "Unknown cloud tool" }) };
      if (route.kind === "mcpfs") {
        const result = await dispatchMcpfsTool(route.name, args, options, account);
        return {
          content: output(result.output),
          ...(result.details !== undefined ? { details: result.details } : {}),
        };
      }
      const timeoutMs = route.kind === "fleet" ? options.fleet.timeoutMs(route.name, args) : CLOUD_TOOL_TIMEOUT_MS;
      const result = await withCloudToolDeadline(options.signal, timeoutMs, async signal => {
        if (route.kind === "fleet") {
          let effectiveArgs = args;
          if (route.name === "agents_prompt" && args.sender === undefined) {
            const sender = await resolveCallerSender(signal);
            if (sender) {
              effectiveArgs = { ...args, sender };
            }
          }
          const res = await options.fleet.call(route.name, effectiveArgs, signal);
          if (route.name === "agents_update") {
            cachedCallerSender = null;
          }
          return res;
        }
        signal.throwIfAborted();
        const manager = account();
        let activeCallId = crypto.randomUUID();
        const cancel = () => {
          // Cancellation is scoped to this invocation, not another tool or turn.
          const idToCancel = activeCallId;
          void Promise.resolve().then(() => account().cancelCloudAppTool(idToCancel)).catch(() => undefined);
        };
        signal.addEventListener("abort", cancel, { once: true });
        try {
          let effectiveArgs = args;
          if (route.service === "assets" && route.name === "read") {
            const requested = args.length;
            if (requested === undefined) {
              effectiveArgs = { ...args, length: CLOUD_ASSET_READ_MAX_BYTES };
            } else if (typeof requested === "number" && Number.isInteger(requested) && requested >= 1) {
              effectiveArgs = { ...args, length: Math.min(requested, CLOUD_ASSET_READ_MAX_BYTES) };
            }
          }
          const rawResult = await manager.callCloudAppTool({
            hostId: options.hostId, sessionId: options.sessionId, callId: activeCallId,
            service: route.service, tool: route.name, args: effectiveArgs, timeoutMs,
          });
          if (route.service === "assets" && route.name === "read") {
            const serializedBytes = new TextEncoder().encode(JSON.stringify(rawResult) ?? "null").byteLength;
            if (serializedBytes > CLOUD_TOOL_OUTPUT_BYTES && typeof effectiveArgs.length === "number" && effectiveArgs.length > 1) {
              signal.throwIfAborted();
              // Worst-case JSON escaping is 6x (\u0000 per byte); re-read exact raw source bytes
              // so `length` and `eof` stay byte-accurate even for invalid UTF-8 / U+FFFD or BOM.
              const safeMaxBytes = Math.max(1, Math.floor((CLOUD_TOOL_OUTPUT_BYTES - 1024) / 6));
              const retryLength = Math.min(effectiveArgs.length - 1, safeMaxBytes);
              activeCallId = crypto.randomUUID();
              return await manager.callCloudAppTool({
                hostId: options.hostId, sessionId: options.sessionId, callId: activeCallId,
                service: route.service, tool: route.name, args: { ...effectiveArgs, length: retryLength }, timeoutMs,
              });
            }
          }
          return rawResult;
        } finally {
          signal.removeEventListener("abort", cancel);
        }
      });
      return { content: output(result) };
    } catch (error) {
      return { content: output({ error: error instanceof Error ? error.message : "Cloud tool failed", outcome: "unknown" }) };
    }
  };

  return {
    definitions,
    async call(name, args) {
      return (await invoke(name, args)).content;
    },
    callDetailed: invoke,
  };
}

function adaptCloudNativeAccountTool(tool: ToolDefinition): CloudToolDefinition {
  if (tool.service !== "assets") return tool;
  if (tool.name === "get") {
    return {
      name: tool.name,
      description: 'Return metadata and a signed-in Axo browser link for one account asset as { type: "file", attachment: { asset, name, mimeType, size }, url }.',
      inputSchema: tool.inputSchema,
    };
  }
  if (tool.name === "save") {
    return {
      name: tool.name,
      description:
        `Save a file (up to ${ASSET_LIMITS.scriptSaveBytes} bytes, given as text or base64) to the account's files under name ` +
        'and return { type: "file", attachment: { asset, name, mimeType, size }, url } so the person can view or download it in Axo. ' +
        "Identical bytes deduplicate to one asset.",
      inputSchema: tool.inputSchema,
    };
  }
  if (tool.name === "read") {
    const rawProps = tool.inputSchema.properties;
    const properties = rawProps && typeof rawProps === "object" && !Array.isArray(rawProps)
      ? { ...(rawProps as Record<string, unknown>) }
      : undefined;
    if (properties && properties.length && typeof properties.length === "object" && !Array.isArray(properties.length)) {
      properties.length = {
        ...(properties.length as Record<string, unknown>),
        maximum: CLOUD_ASSET_READ_MAX_BYTES,
        description: `bytes to read, at most ${CLOUD_ASSET_READ_MAX_BYTES} (the default on Axo Cloud)`,
      };
    }
    return {
      name: tool.name,
      description:
        `Read up to ${CLOUD_ASSET_READ_MAX_BYTES} bytes of an account asset from offset: { asset, offset, length, size, eof, as, data } ` +
        `(data as UTF-8 text via as: "text" or base64 by default). Requests above ${CLOUD_ASSET_READ_MAX_BYTES} bytes are clamped so ` +
        "the JSON response fits in tool output; read larger files in ranges with offset += length until eof.",
      inputSchema: properties ? { ...tool.inputSchema, properties } : tool.inputSchema,
    };
  }
  return tool;
}

const MCPFS_CLOUD_TOOLS: CloudToolDefinition[] = [
  {
    name: "mcpfs_servers",
    description: "List the account's connected mcpfs endpoint, dashboard URL, sync freshness, and every upstream MCP server ({ name, state, toolCount, description?, authUrl?, nativeInAxoCloud? }).",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "mcpfs_search",
    description: "Search external MCP tools indexed in the account's mcpfs server by optional server name and keyword query (empty string lists all external tools). Excludes the self-mounted Axo Fleet server by default unless server: \"axo\" is passed. Returns up to 10 exact { server, tool, title, description, inputSchema } entries plus total and nextOffset.",
    inputSchema: {
      type: "object",
      properties: {
        server: { type: "string", minLength: 1, maxLength: 128 },
        query: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 10 },
        offset: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "mcpfs_call",
    description: "Invoke an external tool on the account's connected mcpfs server. Pass server, tool, arguments (a JSON object matching the tool's inputSchema), and optional timeoutMs (1000..120000, default 120000).",
    inputSchema: {
      type: "object",
      properties: {
        server: { type: "string", minLength: 1, maxLength: 128 },
        tool: { type: "string", minLength: 1, maxLength: 256 },
        arguments: { type: "object" },
        timeoutMs: { type: "integer", minimum: 1000, maximum: CLOUD_MCPFS_TIMEOUT_MS },
      },
      required: ["server", "tool", "arguments"],
      additionalProperties: false,
    },
  },
  ...mcpfsEventToolDefinitions("cloud"),
];

async function dispatchMcpfsTool(
  name: McpfsCloudToolName,
  args: Record<string, unknown>,
  options: CloudToolsOptions,
  account: () => any,
): Promise<{ output: unknown; details?: unknown }> {
  if (name === "mcpfs_events_subscribe") {
    const parsed = mcpfsEventsSubscribeInputSchema.safeParse(args);
    if (!parsed.success) {
      throw new Error(parsed.error.issues.map((issue) => issue.message).join("; ") || "Invalid mcpfs_events_subscribe arguments");
    }
    const source = { hostId: options.hostId, sessionId: options.sessionId };
    return {
      output: await withCloudToolDeadline(options.signal, CLOUD_TOOL_TIMEOUT_MS, async () =>
        account().cloudMcpfsEventsSubscribe(parsed.data, source),
      ),
    };
  }
  if (name === "mcpfs_events_unsubscribe") {
    const parsed = mcpfsEventsUnsubscribeInputSchema.safeParse(args);
    if (!parsed.success) {
      throw new Error(parsed.error.issues.map((issue) => issue.message).join("; ") || "Invalid mcpfs_events_unsubscribe arguments");
    }
    if (!parsed.data.subscriptionId && !parsed.data.agentId) {
      throw new Error("Provide subscriptionId, agentId, or both");
    }
    const source = { hostId: options.hostId, sessionId: options.sessionId };
    return {
      output: await withCloudToolDeadline(options.signal, CLOUD_TOOL_DISCOVERY_TIMEOUT_MS, async () =>
        account().cloudMcpfsEventsUnsubscribe(parsed.data, source),
      ),
    };
  }
  if (name === "mcpfs_events_list") {
    const parsed = mcpfsEventsListInputSchema.safeParse(args);
    if (!parsed.success) {
      throw new Error(parsed.error.issues.map((issue) => issue.message).join("; ") || "Invalid mcpfs_events_list arguments");
    }
    const source = { hostId: options.hostId, sessionId: options.sessionId };
    return {
      output: await withCloudToolDeadline(options.signal, CLOUD_TOOL_DISCOVERY_TIMEOUT_MS, async () =>
        account().cloudMcpfsEventsList(parsed.data, source),
      ),
    };
  }
  if (name === "mcpfs_servers") {
    if (Object.keys(args).length > 0) throw new Error("Unknown mcpfs_servers argument");
    return {
      output: await withCloudToolDeadline(options.signal, CLOUD_TOOL_DISCOVERY_TIMEOUT_MS, async () => account().listCloudMcpfsServers()),
    };
  }
  if (name === "mcpfs_search") {
    if (Object.keys(args).some((key) => !["server", "query", "limit", "offset"].includes(key))) {
      throw new Error("Unknown mcpfs_search argument");
    }
    if (typeof args.query !== "string") throw new Error("query must be a string");
    if (args.server !== undefined && (typeof args.server !== "string" || !args.server.trim() || args.server.length > 128)) {
      throw new Error("server must be a non-empty string up to 128 characters");
    }
    if (args.limit !== undefined && (typeof args.limit !== "number" || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > 10)) {
      throw new Error("limit must be an integer from 1 to 10");
    }
    if (args.offset !== undefined && (typeof args.offset !== "number" || !Number.isSafeInteger(args.offset) || args.offset < 0)) {
      throw new Error("offset must be a nonnegative safe integer");
    }
    return {
      output: await withCloudToolDeadline(options.signal, CLOUD_TOOL_DISCOVERY_TIMEOUT_MS, async () =>
        account().searchCloudMcpfsTools({
          ...(typeof args.server === "string" ? { server: args.server } : {}),
          query: args.query as string,
          ...(typeof args.limit === "number" ? { limit: args.limit } : {}),
          ...(typeof args.offset === "number" ? { offset: args.offset } : {}),
        }),
      ),
    };
  }
  if (Object.keys(args).some((key) => !["server", "tool", "arguments", "timeoutMs"].includes(key))) {
    throw new Error("Unknown mcpfs_call argument");
  }
  if (typeof args.server !== "string" || !args.server.trim() || args.server.length > 128) {
    throw new Error("server must be a non-empty string up to 128 characters");
  }
  if (typeof args.tool !== "string" || !args.tool.trim() || args.tool.length > 256) {
    throw new Error("tool must be a non-empty string up to 256 characters");
  }
  if (!args.arguments || typeof args.arguments !== "object" || Array.isArray(args.arguments)) {
    throw new Error("arguments must be a JSON object");
  }
  const timeoutMs = args.timeoutMs === undefined ? CLOUD_MCPFS_TIMEOUT_MS : args.timeoutMs;
  if (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > CLOUD_MCPFS_TIMEOUT_MS) {
    throw new Error(`timeoutMs must be an integer between 1000 and ${CLOUD_MCPFS_TIMEOUT_MS}`);
  }
  return withCloudToolDeadline(options.signal, timeoutMs, async (signal) => {
    signal.throwIfAborted();
    const manager = account();
    const callId = crypto.randomUUID();
    const cancel = () => {
      void Promise.resolve().then(() => account().cancelCloudMcpfsTool(callId)).catch(() => undefined);
    };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      const payload = {
        hostId: options.hostId,
        sessionId: options.sessionId,
        callId,
        server: args.server as string,
        tool: args.tool as string,
        args: args.arguments as Record<string, unknown>,
        timeoutMs,
      };
      if (typeof manager.callCloudMcpfsToolDetailed === "function") {
        const detailed = (await manager.callCloudMcpfsToolDetailed(payload)) as {
          output: unknown;
          mcpApp?: unknown;
        };
        return {
          output: detailed.output,
          ...(detailed.mcpApp !== undefined ? { details: detailed.mcpApp } : {}),
        };
      }
      return { output: await manager.callCloudMcpfsTool(payload) };
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  });
}

/** A fresh timer/controller per operation; rejection observes late completions without retrying. Zero means parent-abort only. */
export async function withCloudToolDeadline<T>(parent: AbortSignal, timeoutMs: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  parent.throwIfAborted();
  const controller = new AbortController();
  const abort = () => controller.abort(parent.reason ?? new Error("Cloud tool cancelled; outcome may be unknown"));
  parent.addEventListener("abort", abort, { once: true });
  const timer = timeoutMs === 0 ? undefined
    : setTimeout(() => controller.abort(new Error("Cloud tool timed out; outcome may be unknown")), timeoutMs);
  let rejectAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    rejectAbort = () => reject(controller.signal.reason);
    controller.signal.addEventListener("abort", rejectAbort, { once: true });
  });
  try {
    return await Promise.race([Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return work(controller.signal);
    }), aborted]);
  } finally {
    clearTimeout(timer);
    parent.removeEventListener("abort", abort);
    controller.signal.removeEventListener("abort", rejectAbort);
  }
}

/** Byte-bounded UTF-8 text, with a visible marker; never split a Unicode code point. */
function output(value: unknown): string {
  const encoded = new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value) ?? "null");
  if (encoded.byteLength <= CLOUD_TOOL_OUTPUT_BYTES) return new TextDecoder().decode(encoded);
  const marker = "\n[Tool output truncated]";
  const limit = CLOUD_TOOL_OUTPUT_BYTES - new TextEncoder().encode(marker).byteLength;
  let end = limit;
  while (end > 0 && (encoded[end]! & 0xc0) === 0x80) end--;
  return new TextDecoder().decode(encoded.subarray(0, end)) + marker;
}

const SENDER_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

function cleanSenderInline(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value
    .replace(/[\r\n\t\u2028\u2029]+/g, " ")
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069[\]]/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (!cleaned) return undefined;
  let end = Math.min(cleaned.length, maxLength);
  if (end > 0 && end < cleaned.length) {
    const last = cleaned.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end--;
  }
  const sliced = cleaned.slice(0, end).trim();
  return sliced.length > 0 ? sliced : undefined;
}

function cleanSenderEmoji(value: unknown): string | undefined {
  const cleaned = cleanSenderInline(value, 16);
  if (!cleaned || /\s/.test(cleaned)) return undefined;
  return cleaned;
}

function sanitizeCloudCallerSender(
  raw: CloudToolsSender | null | undefined,
  options: Pick<CloudToolsOptions, "hostId" | "sessionId">,
): CloudToolsSender | null {
  const fallbackId = `${options.hostId}:${options.sessionId}`;
  const rawId = typeof raw?.id === "string" ? raw.id.trim() : "";
  const id = SENDER_ID_RE.test(rawId) ? rawId : SENDER_ID_RE.test(fallbackId) ? fallbackId : undefined;
  const name = cleanSenderInline(raw?.name, 120);
  const emoji = cleanSenderEmoji(raw?.emoji);
  if (!id && !name) return null;
  return {
    ...(id ? { id } : {}),
    ...(name ? { name } : {}),
    ...(emoji ? { emoji } : {}),
  };
}

async function fetchCloudCallerSender(
  options: CloudToolsOptions & { fleet: CloudFleetTools },
  signal: AbortSignal,
): Promise<CloudToolsSender | null> {
  const result = await withCloudToolDeadline(signal, CLOUD_TOOL_DISCOVERY_TIMEOUT_MS, (lookupSignal) =>
    options.fleet.call("agents_get", { agentId: `${options.hostId}:${options.sessionId}` }, lookupSignal),
  );
  const record = result && typeof result === "object" && !Array.isArray(result)
    ? (result as Record<string, unknown>)
    : null;
  const structured = record?.structuredContent && typeof record.structuredContent === "object" && !Array.isArray(record.structuredContent)
    ? (record.structuredContent as Record<string, unknown>)
    : record;
  const agent = structured?.agent && typeof structured.agent === "object" && !Array.isArray(structured.agent)
    ? (structured.agent as Record<string, unknown>)
    : null;
  return sanitizeCloudCallerSender(
    agent
      ? {
          id: typeof agent.id === "string" ? agent.id : undefined,
          name: typeof agent.name === "string" ? agent.name : undefined,
          emoji: typeof agent.emoji === "string" ? agent.emoji : undefined,
        }
      : undefined,
    options,
  );
}
