/**
 * MCP TypeScript SDK (v2.5+) ServerExtension & ClientExtension for
 * `dev.leostera.mcp/computer-use`.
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

export class ComputerUseError extends McpExtensionError<ErrorCode, ErrorRetry> {
  constructor(error: {
    code: ErrorCode;
    message: string;
    retry: ErrorRetry;
    details?: Record<string, unknown>;
  }) {
    super(error);
    this.name = "ComputerUseError";
  }
}

export const COMPUTER_USE_TOOL_SPECS = {
  computer_capabilities: {
    input: TOOLS.computer_capabilities.input,
    output: TOOLS.computer_capabilities.output,
    description: "Inspect desktop automation capabilities and OS permission status.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  computer_list_apps: {
    input: TOOLS.computer_list_apps.input,
    output: TOOLS.computer_list_apps.output,
    description: "List running desktop applications.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  computer_list_windows: {
    input: TOOLS.computer_list_windows.input,
    output: TOOLS.computer_list_windows.output,
    description: "List visible desktop windows.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  computer_get_window_state: {
    input: TOOLS.computer_get_window_state.input,
    output: TOOLS.computer_get_window_state.output,
    description: "Read the accessibility element tree for a window.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  computer_screenshot: {
    input: TOOLS.computer_screenshot.input,
    output: TOOLS.computer_screenshot.output,
    description: "Capture a screenshot of a window or display.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  computer_act: {
    input: TOOLS.computer_act.input,
    output: TOOLS.computer_act.output,
    description: "Execute a single human-gated desktop automation action.",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  },
  computer_run_steps: {
    input: TOOLS.computer_run_steps.input,
    output: TOOLS.computer_run_steps.output,
    description: "Execute a bounded sequence of human-gated desktop automation actions.",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  },
  computer_request_input: {
    input: TOOLS.computer_request_input.input,
    output: TOOLS.computer_request_input.output,
    description: "Request zero-secret out-of-band human input directly into an app or sudo.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
} as const satisfies ToolSpecMap;

export type ComputerUseBackend = ExtensionBackend<typeof COMPUTER_USE_TOOL_SPECS>;

export interface ComputerUseExtensionOptions {
  capabilities: ProtocolCapabilities;
  backend: ComputerUseBackend;
  require?: readonly `${string}/${string}`[];
}

export function computerUseExtension(options: ComputerUseExtensionOptions): ServerExtension {
  return createToolServerExtension({
    id: EXTENSION_ID,
    settingsSchema: ProtocolCapabilitiesSchema,
    tools: COMPUTER_USE_TOOL_SPECS,
    capabilities: options.capabilities,
    backend: options.backend,
    require: options.require,
  });
}

export function computerUseClientExtension(settings?: JSONObject): ClientExtension {
  return createToolClientExtension(EXTENSION_ID, settings);
}

export function createComputerUseClient(client: Client) {
  const base = createToolClient(
    client,
    EXTENSION_ID,
    ProtocolCapabilitiesSchema,
    COMPUTER_USE_TOOL_SPECS,
  );
  return {
    ...base,
    capabilities: (input: Parameters<typeof base.call<"computer_capabilities">>[1] = {}) =>
      base.call("computer_capabilities", input),
    listApps: (input: Parameters<typeof base.call<"computer_list_apps">>[1] = {}) =>
      base.call("computer_list_apps", input),
    listWindows: (input: Parameters<typeof base.call<"computer_list_windows">>[1] = {}) =>
      base.call("computer_list_windows", input),
    getWindowState: (input: Parameters<typeof base.call<"computer_get_window_state">>[1]) =>
      base.call("computer_get_window_state", input),
    screenshot: (input: Parameters<typeof base.call<"computer_screenshot">>[1] = {}) =>
      base.call("computer_screenshot", input),
    act: (input: Parameters<typeof base.call<"computer_act">>[1]) =>
      base.call("computer_act", input),
    runSteps: (input: Parameters<typeof base.call<"computer_run_steps">>[1]) =>
      base.call("computer_run_steps", input),
    requestInput: (input: Parameters<typeof base.call<"computer_request_input">>[1]) =>
      base.call("computer_request_input", input),
  };
}
