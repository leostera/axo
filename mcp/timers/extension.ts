/**
 * MCP TypeScript SDK (v2.5+) ServerExtension & ClientExtension for
 * `dev.leostera.mcp/timers`.
 */
import type { Client, ClientExtension } from "@modelcontextprotocol/client";
import type { JSONObject, ServerExtension } from "@modelcontextprotocol/server";
import {
  createToolClient,
  createToolClientExtension,
  createToolServerExtension,
  McpExtensionError,
  type ExtensionBackend,
  type ToolSpecMap,
} from "../shared/extension.ts";
import {
  EXTENSION_ID,
  ProtocolCapabilitiesSchema,
  TOOLS,
  type ErrorCode,
  type ErrorRetry,
  type ProtocolCapabilities,
} from "./schema/draft/schema.ts";

export { EXTENSION_ID, ProtocolCapabilitiesSchema, type ProtocolCapabilities };

export class TimersError extends McpExtensionError<ErrorCode, ErrorRetry> {
  constructor(error: {
    code: ErrorCode;
    message: string;
    retry: ErrorRetry;
    details?: Record<string, unknown>;
  }) {
    super(error);
    this.name = "TimersError";
  }
}

export const TIMERS_TOOL_SPECS = {
  timers_create_after: {
    input: TOOLS.timers_create_after.input,
    output: TOOLS.timers_create_after.output,
    description: "Schedule a one-shot delayed message timer.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  timers_create_interval: {
    input: TOOLS.timers_create_interval.input,
    output: TOOLS.timers_create_interval.output,
    description: "Schedule a recurring interval timer without catch-up bursts.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  timers_list: {
    input: TOOLS.timers_list.input,
    output: TOOLS.timers_list.output,
    description: "List timers owned by the caller (metadata only, omitting payload text).",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  timers_get: {
    input: TOOLS.timers_get.input,
    output: TOOLS.timers_get.output,
    description: "Inspect metadata for a single timer by id.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  timers_cancel: {
    input: TOOLS.timers_cancel.input,
    output: TOOLS.timers_cancel.output,
    description: "Cancel a scheduled timer by id.",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  },
} as const satisfies ToolSpecMap;

export type TimersBackend = ExtensionBackend<typeof TIMERS_TOOL_SPECS>;

export interface TimersExtensionOptions {
  capabilities: ProtocolCapabilities;
  backend: TimersBackend;
  require?: readonly `${string}/${string}`[];
}

export function timersExtension(options: TimersExtensionOptions): ServerExtension {
  return createToolServerExtension({
    id: EXTENSION_ID,
    settingsSchema: ProtocolCapabilitiesSchema,
    tools: TIMERS_TOOL_SPECS,
    capabilities: options.capabilities,
    backend: options.backend,
    require: options.require,
  });
}

export function timersClientExtension(settings?: JSONObject): ClientExtension {
  return createToolClientExtension(EXTENSION_ID, settings);
}

export function createTimersClient(client: Client) {
  const base = createToolClient(
    client,
    EXTENSION_ID,
    ProtocolCapabilitiesSchema,
    TIMERS_TOOL_SPECS,
  );
  return {
    ...base,
    createAfter: (input: Parameters<typeof base.call<"timers_create_after">>[1]) =>
      base.call("timers_create_after", input),
    createInterval: (input: Parameters<typeof base.call<"timers_create_interval">>[1]) =>
      base.call("timers_create_interval", input),
    list: (input: Parameters<typeof base.call<"timers_list">>[1] = {}) =>
      base.call("timers_list", input),
    get: (input: Parameters<typeof base.call<"timers_get">>[1]) =>
      base.call("timers_get", input),
    cancel: (input: Parameters<typeof base.call<"timers_cancel">>[1]) =>
      base.call("timers_cancel", input),
  };
}
