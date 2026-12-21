/**
 * MCP TypeScript SDK (v2.5+) ServerExtension & ClientExtension for
 * `dev.leostera.mcp/managed-agents`.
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
  ExtensionSettingsSchema,
  TOOLS,
  type ErrorCode,
  type ExtensionSettings,
} from "./schema/draft/schema.ts";

export { EXTENSION_ID, ExtensionSettingsSchema, type ExtensionSettings };

export class ManagedAgentsError extends McpExtensionError<ErrorCode> {
  constructor(error: {
    code: ErrorCode;
    message: string;
    retry: "safe" | "unknown" | "never";
    details?: Record<string, unknown>;
  }) {
    super(error);
    this.name = "ManagedAgentsError";
  }
}

export const MANAGED_AGENTS_TOOL_SPECS = {
  agents_list: {
    input: TOOLS.agents_list.input,
    output: TOOLS.agents_list.output,
    description: "List durable managed agents visible to the caller.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  agents_get: {
    input: TOOLS.agents_get.input,
    output: TOOLS.agents_get.output,
    description: "Fetch the current state of one managed agent by id.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  agents_sessions: {
    input: TOOLS.agents_sessions.input,
    output: TOOLS.agents_sessions.output,
    description: "List the current and related conversation sessions for a managed agent.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    optional: true,
  },
  agents_create: {
    input: TOOLS.agents_create.input,
    output: TOOLS.agents_create.output,
    description: "Create a durable managed agent (idempotent on idempotencyKey).",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  agents_update: {
    input: TOOLS.agents_update.input,
    output: TOOLS.agents_update.output,
    description: "Update an agent's name, purpose, or human-readable status text; null clears purpose or statusText.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  agents_prompt: {
    input: TOOLS.agents_prompt.input,
    output: TOOLS.agents_prompt.output,
    description: "Submit a message to a managed agent with explicit delivery semantics.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  agents_submission: {
    input: TOOLS.agents_submission.input,
    output: TOOLS.agents_submission.output,
    description: "Inspect or wait for the state of a submitted prompt.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  agents_history: {
    input: TOOLS.agents_history.input,
    output: TOOLS.agents_history.output,
    description: "Read paginated conversation and action history for a managed agent.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  agents_cancel: {
    input: TOOLS.agents_cancel.input,
    output: TOOLS.agents_cancel.output,
    description: "Cancel a managed agent's in-flight work or queued submission.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  agents_delete: {
    input: TOOLS.agents_delete.input,
    output: TOOLS.agents_delete.output,
    description: "Archive or permanently delete a managed agent.",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  },
  agents_supervise: {
    input: TOOLS.agents_supervise.input,
    output: TOOLS.agents_supervise.output,
    description: "Register or update a durable supervision link so a supervisor agent receives lifecycle signals from a worker agent.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    optional: true,
  },
  agents_unsupervise: {
    input: TOOLS.agents_unsupervise.input,
    output: TOOLS.agents_unsupervise.output,
    description: "Remove a supervision link by supervisionId or (supervisor, worker) pair.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    optional: true,
  },
  agents_supervisions: {
    input: TOOLS.agents_supervisions.input,
    output: TOOLS.agents_supervisions.output,
    description: "Inspect active supervision links, optionally filtered by supervisor or worker.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    optional: true,
  },
} as const satisfies ToolSpecMap;

export type ManagedAgentsBackend = ExtensionBackend<typeof MANAGED_AGENTS_TOOL_SPECS> & {
  /** Named session-management hook; the tool-key form agents_sessions is also supported. */
  sessions?: ExtensionBackend<typeof MANAGED_AGENTS_TOOL_SPECS>["agents_sessions"];
};

export interface ManagedAgentsExtensionOptions {
  capabilities: ExtensionSettings;
  backend: ManagedAgentsBackend;
  require?: readonly `${string}/${string}`[];
}

export function managedAgentsExtension(options: ManagedAgentsExtensionOptions): ServerExtension {
  return createToolServerExtension({
    id: EXTENSION_ID,
    settingsSchema: ExtensionSettingsSchema,
    tools: MANAGED_AGENTS_TOOL_SPECS,
    capabilities: options.capabilities,
    // Optional tools are enabled by explicit capability negotiation, not merely
    // by the presence of a backend handler.
    backend: {
      ...options.backend,
      agents_create: (input, ctx) => {
        if (input.sessionId !== undefined && options.capabilities.sessions !== true) {
          throw new ManagedAgentsError({ code: "unsupported", message: "Session attachment requires sessions support.", retry: "never" });
        }
        return options.backend.agents_create(input, ctx);
      },
      agents_sessions: options.capabilities.sessions === true ? (options.backend.agents_sessions ?? options.backend.sessions) : undefined,
      agents_supervise: options.capabilities.supervision === true ? options.backend.agents_supervise : undefined,
      agents_unsupervise: options.capabilities.supervision === true ? options.backend.agents_unsupervise : undefined,
      agents_supervisions: options.capabilities.supervision === true ? options.backend.agents_supervisions : undefined,
    },
    require: options.require,
  });
}

export function managedAgentsClientExtension(settings?: JSONObject): ClientExtension {
  return createToolClientExtension(EXTENSION_ID, settings);
}

export function createManagedAgentsClient(client: Client) {
  const base = createToolClient(
    client,
    EXTENSION_ID,
    ExtensionSettingsSchema,
    MANAGED_AGENTS_TOOL_SPECS,
  );
  return {
    ...base,
    list: (input: Parameters<typeof base.call<"agents_list">>[1] = {}) =>
      base.call("agents_list", input),
    get: (input: Parameters<typeof base.call<"agents_get">>[1]) =>
      base.call("agents_get", input),
    sessions: (input: Parameters<typeof base.call<"agents_sessions">>[1]) =>
      base.call("agents_sessions", input),
    create: (input: Parameters<typeof base.call<"agents_create">>[1]) =>
      base.call("agents_create", input),
    update: (input: Parameters<typeof base.call<"agents_update">>[1]) =>
      base.call("agents_update", input),
    prompt: (input: Parameters<typeof base.call<"agents_prompt">>[1]) =>
      base.call("agents_prompt", input),
    submission: (input: Parameters<typeof base.call<"agents_submission">>[1]) =>
      base.call("agents_submission", input),
    history: (input: Parameters<typeof base.call<"agents_history">>[1]) =>
      base.call("agents_history", input),
    cancel: (input: Parameters<typeof base.call<"agents_cancel">>[1]) =>
      base.call("agents_cancel", input),
    delete: (input: Parameters<typeof base.call<"agents_delete">>[1]) =>
      base.call("agents_delete", input),
    supervise: (input: Parameters<typeof base.call<"agents_supervise">>[1]) =>
      base.call("agents_supervise", input),
    unsupervise: (input: Parameters<typeof base.call<"agents_unsupervise">>[1]) =>
      base.call("agents_unsupervise", input),
    supervisions: (input: Parameters<typeof base.call<"agents_supervisions">>[1] = {}) =>
      base.call("agents_supervisions", input),
  };
}
