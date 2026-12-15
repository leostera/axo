/**
 * MCP TypeScript SDK (v2.5+) ServerExtension & ClientExtension for
 * `dev.leostera.mcp/terminals`.
 */
import type { Client, ClientExtension } from "@modelcontextprotocol/client";
import {
  ResourceTemplate,
  type JSONObject,
  type ServerContext,
  type ServerExtension,
} from "@modelcontextprotocol/server";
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

export class TerminalsError extends McpExtensionError<ErrorCode, ErrorRetry> {
  constructor(error: {
    code: ErrorCode;
    message: string;
    retry: ErrorRetry;
    details?: Record<string, unknown>;
  }) {
    super(error);
    this.name = "TerminalsError";
  }
}

export const TERMINALS_TOOL_SPECS = {
  terminals_list: {
    input: TOOLS.terminals_list.input,
    output: TOOLS.terminals_list.output,
    description: "List interactive PTY terminals visible to the caller.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  terminals_create: {
    input: TOOLS.terminals_create.input,
    output: TOOLS.terminals_create.output,
    description: "Spawn a new interactive PTY terminal.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  terminals_write: {
    input: TOOLS.terminals_write.input,
    output: TOOLS.terminals_write.output,
    description: "Write UTF-8 or base64 bytes to a terminal's stdin.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  terminals_read: {
    input: TOOLS.terminals_read.input,
    output: TOOLS.terminals_read.output,
    description: "Read the rendered screen or scrollback buffer of a terminal.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  terminals_resize: {
    input: TOOLS.terminals_resize.input,
    output: TOOLS.terminals_resize.output,
    description: "Resize a terminal's PTY dimensions (cols x rows).",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  terminals_signal: {
    input: TOOLS.terminals_signal.input,
    output: TOOLS.terminals_signal.output,
    description: "Send a POSIX signal to a terminal's foreground process group.",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  },
  terminals_close: {
    input: TOOLS.terminals_close.input,
    output: TOOLS.terminals_close.output,
    description: "Close and terminate an interactive PTY terminal.",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  },
} as const satisfies ToolSpecMap;

export type TerminalsBackend = ExtensionBackend<typeof TERMINALS_TOOL_SPECS> & {
  /** Optional handler backing the `terminal://{terminalId}/screen` MCP resource template. */
  readScreenResource?: (
    terminalId: string,
    ctx: ServerContext,
  ) => Promise<{ text: string; mimeType?: string }> | { text: string; mimeType?: string };
};

export interface TerminalsExtensionOptions {
  capabilities: ProtocolCapabilities;
  backend: TerminalsBackend;
  require?: readonly `${string}/${string}`[];
}

export function terminalsExtension(options: TerminalsExtensionOptions): ServerExtension {
  return createToolServerExtension({
    id: EXTENSION_ID,
    settingsSchema: ProtocolCapabilitiesSchema,
    tools: TERMINALS_TOOL_SPECS,
    capabilities: options.capabilities,
    backend: options.backend,
    require: options.require,
    extraSetup(ctx) {
      if (!options.backend.readScreenResource) return;
      const readScreen = options.backend.readScreenResource;
      ctx.mcp.registerResource(
        "terminal-screen",
        new ResourceTemplate("terminal://{terminalId}/screen", { list: undefined }),
        {
          description: "Live rendered screen contents of an interactive terminal.",
          mimeType: "text/plain",
        },
        async (uri, variables, serverCtx) => {
          const rawId = variables.terminalId;
          const terminalId = Array.isArray(rawId) ? rawId[0] : String(rawId ?? "");
          const screen = await readScreen(terminalId, serverCtx);
          return {
            contents: [
              {
                uri: uri.href,
                mimeType: screen.mimeType ?? "text/plain",
                text: screen.text,
              },
            ],
          };
        },
      );
    },
  });
}

export function terminalsClientExtension(settings?: JSONObject): ClientExtension {
  return createToolClientExtension(EXTENSION_ID, settings);
}

export function createTerminalsClient(client: Client) {
  const base = createToolClient(
    client,
    EXTENSION_ID,
    ProtocolCapabilitiesSchema,
    TERMINALS_TOOL_SPECS,
  );
  return {
    ...base,
    list: (input: Parameters<typeof base.call<"terminals_list">>[1] = {}) =>
      base.call("terminals_list", input),
    create: (input: Parameters<typeof base.call<"terminals_create">>[1] = {}) =>
      base.call("terminals_create", input),
    write: (input: Parameters<typeof base.call<"terminals_write">>[1]) =>
      base.call("terminals_write", input),
    read: (input: Parameters<typeof base.call<"terminals_read">>[1]) =>
      base.call("terminals_read", input),
    resize: (input: Parameters<typeof base.call<"terminals_resize">>[1]) =>
      base.call("terminals_resize", input),
    signal: (input: Parameters<typeof base.call<"terminals_signal">>[1]) =>
      base.call("terminals_signal", input),
    close: (input: Parameters<typeof base.call<"terminals_close">>[1]) =>
      base.call("terminals_close", input),
  };
}
