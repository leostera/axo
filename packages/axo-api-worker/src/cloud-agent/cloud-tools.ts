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

  return {
    definitions,
    async call(name, args) {
      const route = routes.get(name);
      if (!route) return output({ error: "Unknown cloud tool" });
      if (!args || typeof args !== "object" || Array.isArray(args)) return output({ error: "Tool arguments must be an object" });
      const timeoutMs = route.kind === "fleet" ? options.fleet.timeoutMs(route.name, args) : CLOUD_TOOL_TIMEOUT_MS;
      try {
        const result = await withCloudToolDeadline(options.signal, timeoutMs, async signal => {
          if (route.kind === "fleet") return options.fleet.call(route.name, args, signal);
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
              service: route.service, tool: route.name, args, timeoutMs,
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
