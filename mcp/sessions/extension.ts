/**
 * MCP TypeScript SDK (v2.5+) ServerExtension & ClientExtension for
 * `dev.leostera.mcp/sessions`.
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

export class SessionsError extends McpExtensionError<ErrorCode> {
  constructor(error: {
    code: ErrorCode;
    message: string;
    retry: "safe" | "unknown" | "never";
    details?: Record<string, unknown>;
  }) {
    super(error);
    this.name = "SessionsError";
  }
}

export const SESSIONS_TOOL_SPECS = {
  sessions_list: {
    input: TOOLS.sessions_list.input,
    output: TOOLS.sessions_list.output,
    description: "List durable append-only session logs visible to the caller.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  sessions_get: {
    input: TOOLS.sessions_get.input,
    output: TOOLS.sessions_get.output,
    description: "Fetch metadata for a single durable session log.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  sessions_create: {
    input: TOOLS.sessions_create.input,
    output: TOOLS.sessions_create.output,
    description: "Create a new durable append-only session log.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  sessions_read: {
    input: TOOLS.sessions_read.input,
    output: TOOLS.sessions_read.output,
    description: "Read paginated entries from a durable session log.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  sessions_append: {
    input: TOOLS.sessions_append.input,
    output: TOOLS.sessions_append.output,
    description: "Append entries to a session log with optional CAS/idempotency guarantees.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  sessions_delete: {
    input: TOOLS.sessions_delete.input,
    output: TOOLS.sessions_delete.output,
    description: "Archive or permanently delete a durable session log.",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  },
  sessions_fork: {
    input: TOOLS.sessions_fork.input,
    output: TOOLS.sessions_fork.output,
    description: "Fork a session log at a prefix into a new independent session.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    optional: true,
  },
  sessions_merge: {
    input: TOOLS.sessions_merge.input,
    output: TOOLS.sessions_merge.output,
    description: "Merge entries from another session log into a target session.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    optional: true,
  },
  sessions_rebase: {
    input: TOOLS.sessions_rebase.input,
    output: TOOLS.sessions_rebase.output,
    description: "Rebase a forked session onto a new base session prefix.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    optional: true,
  },
  sessions_redact: {
    input: TOOLS.sessions_redact.input,
    output: TOOLS.sessions_redact.output,
    description: "Create a redacted derivative of a session log.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    optional: true,
  },
  sessions_translate: {
    input: TOOLS.sessions_translate.input,
    output: TOOLS.sessions_translate.output,
    description: "Translate a session log into another advertised representation format.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    optional: true,
  },
  sessions_search: {
    input: TOOLS.sessions_search.input,
    output: TOOLS.sessions_search.output,
    description: "Search across durable session logs visible to the caller.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    optional: true,
  },
  sessions_share: {
    input: TOOLS.sessions_share.input,
    output: TOOLS.sessions_share.output,
    description: "Publish an immutable or live share snapshot of a session log.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    optional: true,
  },
  sessions_unshare: {
    input: TOOLS.sessions_unshare.input,
    output: TOOLS.sessions_unshare.output,
    description: "Revoke a previously published session share.",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    optional: true,
  },
} as const satisfies ToolSpecMap;

export type SessionsBackend = ExtensionBackend<typeof SESSIONS_TOOL_SPECS>;

export interface SessionsExtensionOptions {
  capabilities: ExtensionSettings;
  backend: SessionsBackend;
  require?: readonly `${string}/${string}`[];
}

export function sessionsExtension(options: SessionsExtensionOptions): ServerExtension {
  return createToolServerExtension({
    id: EXTENSION_ID,
    settingsSchema: ExtensionSettingsSchema,
    tools: SESSIONS_TOOL_SPECS,
    capabilities: options.capabilities,
    backend: options.backend,
    require: options.require,
    extraSetup(_ctx, caps) {
      const ops = caps.operations ?? {};
      const checks: Array<[boolean | undefined, keyof SessionsBackend]> = [
        [ops.fork, "sessions_fork"],
        [ops.merge, "sessions_merge"],
        [ops.rebase, "sessions_rebase"],
        [ops.redact, "sessions_redact"],
        [ops.translate, "sessions_translate"],
        [ops.search, "sessions_search"],
        [ops.share, "sessions_share"],
        [ops.share, "sessions_unshare"],
      ];
      for (const [enabled, tool] of checks) {
        if (enabled && !options.backend[tool]) {
          throw new Error(
            `Extension "${EXTENSION_ID}" advertises operation requiring backend handler "${tool}"`,
          );
        }
      }
    },
  });
}

export function sessionsClientExtension(settings?: JSONObject): ClientExtension {
  return createToolClientExtension(EXTENSION_ID, settings);
}

export function createSessionsClient(client: Client) {
  const base = createToolClient(client, EXTENSION_ID, ExtensionSettingsSchema, SESSIONS_TOOL_SPECS);
  return {
    ...base,
    list: (input: Parameters<typeof base.call<"sessions_list">>[1] = {}) =>
      base.call("sessions_list", input),
    get: (input: Parameters<typeof base.call<"sessions_get">>[1]) =>
      base.call("sessions_get", input),
    create: (input: Parameters<typeof base.call<"sessions_create">>[1]) =>
      base.call("sessions_create", input),
    read: (input: Parameters<typeof base.call<"sessions_read">>[1]) =>
      base.call("sessions_read", input),
    append: (input: Parameters<typeof base.call<"sessions_append">>[1]) =>
      base.call("sessions_append", input),
    delete: (input: Parameters<typeof base.call<"sessions_delete">>[1]) =>
      base.call("sessions_delete", input),
    fork: (input: Parameters<typeof base.call<"sessions_fork">>[1]) =>
      base.call("sessions_fork", input),
    merge: (input: Parameters<typeof base.call<"sessions_merge">>[1]) =>
      base.call("sessions_merge", input),
    rebase: (input: Parameters<typeof base.call<"sessions_rebase">>[1]) =>
      base.call("sessions_rebase", input),
    redact: (input: Parameters<typeof base.call<"sessions_redact">>[1]) =>
      base.call("sessions_redact", input),
    translate: (input: Parameters<typeof base.call<"sessions_translate">>[1]) =>
      base.call("sessions_translate", input),
    search: (input: Parameters<typeof base.call<"sessions_search">>[1]) =>
      base.call("sessions_search", input),
    share: (input: Parameters<typeof base.call<"sessions_share">>[1]) =>
      base.call("sessions_share", input),
    unshare: (input: Parameters<typeof base.call<"sessions_unshare">>[1]) =>
      base.call("sessions_unshare", input),
  };
}
