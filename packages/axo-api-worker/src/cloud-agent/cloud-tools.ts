import type { ToolDefinition } from "@axo/protocol";
import type { CloudToolDefinition } from "./providers";

export const CLOUD_TOOL_TIMEOUT_MS = 30_000;
export const CLOUD_TOOL_DISCOVERY_TIMEOUT_MS = 3_000;
export const CLOUD_TOOL_OUTPUT_BYTES = 64 * 1024;

// Provider names are opaque dispatch keys, never parsed back into an app or host.
type Route = { kind: "fleet"; name: string } | { kind: "app"; service: string; name: string };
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
    add(`app_${tool.service}_${tool.name}`, tool, { kind: "app", service: tool.service, name: tool.name });
  }

  const appDefinitions = definitions.filter(definition => routes.get(definition.name)?.kind === "app");
  // Keep every route executable, but avoid sending a large account catalog as provider functions.
  const discovery = definitions.length > 120;
  const advertised = discovery
    ? [...definitions.filter(definition => routes.get(definition.name)?.kind === "fleet"), ...APP_DISCOVERY_TOOLS]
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
