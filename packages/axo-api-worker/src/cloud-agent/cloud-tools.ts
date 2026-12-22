import type { McpfsServersResponse, ToolDefinition } from "@axo/protocol";
import type { CloudToolDefinition } from "./providers";

export const CLOUD_TOOL_TIMEOUT_MS = 30_000;
export const CLOUD_MCPFS_TIMEOUT_MS = 120_000;
export const CLOUD_TOOL_DISCOVERY_TIMEOUT_MS = 3_000;
export const CLOUD_TOOL_OUTPUT_BYTES = 64 * 1024;

// Provider names are opaque dispatch keys, never parsed back into an app or host.
type Route =
  | { kind: "fleet"; name: string }
  | { kind: "mcpfs"; name: "mcpfs_servers" | "mcpfs_search" | "mcpfs_call" }
  | { kind: "nativeAccount"; service: string; name: string }
  | { kind: "app"; service: string; name: string };
export type CloudToolsOptions = {
  accountId: string;
  sessionId: string;
  hostId: string;
  env: Env;
  exports: any;
  signal: AbortSignal;
  elicitation?(args: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
};
export type CloudFleetTools = {
  definitions: CloudToolDefinition[];
  call(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
  timeoutMs(name: string, args: Record<string, unknown>): number;
};

/** Account routing is injected by the root composition layer, never imported by this registry. */
export async function createCloudTools(options: CloudToolsOptions & { fleet: CloudFleetTools }): Promise<{
  definitions: CloudToolDefinition[];
  call(name: string, args: Record<string, unknown>): Promise<string>;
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
  for (const definition of options.fleet.definitions)
    add(definition.name, definition, { kind: "fleet", name: definition.name });

  const account = () => (options.exports.AxoAccountManager ?? options.exports.AxoAccountDirectory).getByName(options.accountId);
  // First-class account mcpfs integration (RFD0104): expose direct mcpfs tools when connected.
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
      add(definition.name, definition, { kind: "mcpfs", name: definition.name as "mcpfs_servers" | "mcpfs_search" | "mcpfs_call" });
    }
  }

  // An unavailable app directory must not take the entire account/fleet surface down.
  let appTools: ToolDefinition[] = [];
  try {
    appTools = await withCloudToolDeadline(options.signal, CLOUD_TOOL_DISCOVERY_TIMEOUT_MS, async () => account().listCloudAppTools());
  } catch {
    options.signal.throwIfAborted();
  }
  const seen = new Set<string>();
  for (const tool of [...appTools].sort((a, b) => `${a.service}\0${a.name}`.localeCompare(`${b.service}\0${b.name}`))) {
    const identity = `${tool.service}\0${tool.name}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    const isNativeAccount = tool.service === "notify" || tool.service === "assets";
    // When mcpfs is connected, keep discovery crisp by skipping stale unsigned-in legacy tools.
    if (mcpfsConnected && !isNativeAccount && isNeedsSignInTool(tool)) continue;
    add(`app_${tool.service}_${tool.name}`, tool, { kind: isNativeAccount ? "nativeAccount" : "app", service: tool.service, name: tool.name });
  }

  const appDefinitions = definitions.filter(definition => routes.get(definition.name)?.kind === "app");
  // Keep every route executable, but avoid sending a large account catalog as provider functions.
  // Fleet, native account (notify/assets), and first-class mcpfs tools stay directly advertised.
  const discovery = definitions.length > 120 && appDefinitions.length > 0;
  const discoveryTools = mcpfsConnected ? LEGACY_APP_DISCOVERY_TOOLS : APP_DISCOVERY_TOOLS;
  const advertised = discovery
    ? [...definitions.filter(definition => routes.get(definition.name)?.kind !== "app"), ...discoveryTools]
    : definitions;

  return {
    definitions: advertised,
    async call(name, args) {
      if (!args || typeof args !== "object" || Array.isArray(args)) return output({ error: "Tool arguments must be an object" });
      let route = routes.get(name);
      try {
        options.signal.throwIfAborted();
        if (discovery && name === "apps_tools_search") return output(searchApps(appDefinitions, args));
        if (discovery && name === "apps_tools_call") {
          if (Object.keys(args).some(key => !["name", "argumentsJson"].includes(key))) throw new Error("Unknown apps_tools_call argument");
          const selected = typeof args.name === "string" ? routes.get(args.name) : undefined;
          // Routers cannot recurse or invoke fleet tools through a different surface.
          if (selected?.kind !== "app") throw new Error("apps_tools_call requires an app tool name from apps_tools_search");
          if (typeof args.argumentsJson !== "string") throw new Error("argumentsJson must be a JSON object string");
          let parsed: unknown;
          try { parsed = JSON.parse(args.argumentsJson); }
          catch { throw new Error("argumentsJson must contain valid JSON"); }
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("argumentsJson must contain a JSON object");
          route = selected;
          args = parsed as Record<string, unknown>;
        }
        if (!route) return output({ error: "Unknown cloud tool" });
        const boundRoute = route;
        if (boundRoute.kind === "mcpfs") {
          const result = await dispatchMcpfsTool(boundRoute.name, args, options, account);
          return output(result);
        }
        const timeoutMs = boundRoute.kind === "fleet" ? options.fleet.timeoutMs(boundRoute.name, args) : CLOUD_TOOL_TIMEOUT_MS;
        const result = await withCloudToolDeadline(options.signal, timeoutMs, async signal => {
          if (boundRoute.kind === "fleet") return options.fleet.call(boundRoute.name, args, signal);
          signal.throwIfAborted();
          const manager = account();
          const callId = crypto.randomUUID();
          const cancel = () => {
            // Cancellation is scoped to this invocation, not another tool or turn.
            void Promise.resolve().then(() => account().cancelCloudAppTool(callId)).catch(() => undefined);
          };
          signal.addEventListener("abort", cancel, { once: true });
          try {
            return await manager.callCloudAppTool({
              hostId: options.hostId, sessionId: options.sessionId, callId,
              service: boundRoute.service, tool: boundRoute.name, args, timeoutMs,
            });
          } finally {
            signal.removeEventListener("abort", cancel);
          }
        });
        return output(result);
      } catch (error) {
        return output({ error: error instanceof Error ? error.message : "Cloud tool failed", outcome: "unknown" });
      }
    },
  };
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
];

async function dispatchMcpfsTool(
  name: "mcpfs_servers" | "mcpfs_search" | "mcpfs_call",
  args: Record<string, unknown>,
  options: CloudToolsOptions,
  account: () => any,
): Promise<unknown> {
  if (name === "mcpfs_servers") {
    if (Object.keys(args).length > 0) throw new Error("Unknown mcpfs_servers argument");
    return withCloudToolDeadline(options.signal, CLOUD_TOOL_DISCOVERY_TIMEOUT_MS, async () => account().listCloudMcpfsServers());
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
    return withCloudToolDeadline(options.signal, CLOUD_TOOL_DISCOVERY_TIMEOUT_MS, async () =>
      account().searchCloudMcpfsTools({
        ...(typeof args.server === "string" ? { server: args.server } : {}),
        query: args.query as string,
        ...(typeof args.limit === "number" ? { limit: args.limit } : {}),
        ...(typeof args.offset === "number" ? { offset: args.offset } : {}),
      }),
    );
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
      return await manager.callCloudMcpfsTool({
        hostId: options.hostId,
        sessionId: options.sessionId,
        callId,
        server: args.server as string,
        tool: args.tool as string,
        args: args.arguments as Record<string, unknown>,
        timeoutMs,
      });
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  });
}

function isNeedsSignInTool(tool: ToolDefinition): boolean {
  const description = typeof tool.description === "string" ? tool.description : "";
  return /No account is (signed in|added) yet:/i.test(description) || /\bneeds sign-in\b/i.test(description);
}

const LEGACY_APP_DISCOVERY_TOOLS: CloudToolDefinition[] = [
  {
    name: "apps_tools_search",
    description: "Find remaining connected legacy Axo app tools (prefer mcpfs_servers, mcpfs_search, and mcpfs_call for external integrations). Returns up to five opaque tool names, descriptions and complete input schemas, plus total and nextOffset for deterministic paging. Execute a selected name with apps_tools_call.",
    inputSchema: {
      type: "object", properties: {
        query: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 5 },
        offset: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
      },
      required: ["query"], additionalProperties: false,
    },
  },
  {
    name: "apps_tools_call",
    description: "Execute a remaining legacy app tool selected by apps_tools_search. Prefer mcpfs_call for external MCP servers connected in mcpfs. Pass the opaque name and a JSON object string matching its input schema as argumentsJson.",
    inputSchema: {
      type: "object", properties: { name: { type: "string", minLength: 1, maxLength: 64 }, argumentsJson: { type: "string" } },
      required: ["name", "argumentsJson"], additionalProperties: false,
    },
  },
];

const APP_DISCOVERY_TOOLS: CloudToolDefinition[] = [
  {
    name: "apps_tools_search",
    description: "Find connected app, built-in app, notification and asset tools by keywords (empty query lists all). Returns up to five opaque tool names, descriptions and complete input schemas, plus total and nextOffset for deterministic paging. Pass nextOffset as offset to continue; execute a selected name with apps_tools_call.",
    inputSchema: {
      type: "object", properties: {
        query: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 5 },
        offset: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
      },
      required: ["query"], additionalProperties: false,
    },
  },
  {
    name: "apps_tools_call",
    description: "Execute an app tool selected by apps_tools_search. Pass its opaque name and a JSON object string matching its input schema as argumentsJson. Uses the same account grants, consent, cancellation and logging as a direct call; cannot invoke fleet tools or routers.",
    inputSchema: {
      type: "object", properties: { name: { type: "string", minLength: 1, maxLength: 64 }, argumentsJson: { type: "string" } },
      required: ["name", "argumentsJson"], additionalProperties: false,
    },
  },
];

function searchApps(definitions: CloudToolDefinition[], args: Record<string, unknown>) {
  if (typeof args.query !== "string") throw new Error("query must be a string (empty lists all tools)");
  if (Object.keys(args).some(key => !["query", "limit", "offset"].includes(key))) throw new Error("Unknown apps_tools_search argument");
  const limit = args.limit === undefined ? 5 : args.limit;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 5) throw new Error("limit must be an integer from 1 to 5");
  const offset = args.offset === undefined ? 0 : args.offset;
  if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) throw new Error("offset must be a nonnegative safe integer");
  const query = args.query.toLowerCase().trim();
  const terms = query ? query.split(/\s+/) : [];
  const matched = definitions.map((definition, index) => {
    const name = definition.name.toLowerCase();
    const description = definition.description.toLowerCase();
    const score = terms.length ? terms.reduce((sum, term) => sum + (name.includes(term) ? 3 : description.includes(term) ? 1 : 0), 0) : 1;
    return { definition, score, index };
  }).filter(match => match.score > 0).sort((a, b) => b.score - a.score || a.index - b.index);
  const page = matched.slice(offset, offset + limit);
  const nextOffset = offset + page.length;
  return { tools: page.map(match => match.definition), total: matched.length,
    ...(nextOffset < matched.length ? { nextOffset } : {}),
  };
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
