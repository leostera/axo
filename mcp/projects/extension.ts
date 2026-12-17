/**
 * MCP TypeScript SDK (v2.5+) ServerExtension & ClientExtension for
 * `dev.leostera.mcp/projects`.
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

export class ProjectsError extends McpExtensionError<ErrorCode, ErrorRetry> {
  constructor(error: {
    code: ErrorCode;
    message: string;
    retry: ErrorRetry;
    details?: Record<string, unknown>;
  }) {
    super(error);
    this.name = "ProjectsError";
  }
}

export const PROJECTS_TOOL_SPECS = {
  projects_list: {
    input: TOOLS.projects_list.input,
    output: TOOLS.projects_list.output,
    description: "List projects, their instructions, coordinators, and member sessions.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  projects_get: {
    input: TOOLS.projects_get.input,
    output: TOOLS.projects_get.output,
    description: "Fetch one project by projectId or case-insensitive name.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  projects_create: {
    input: TOOLS.projects_create.input,
    output: TOOLS.projects_create.output,
    description: "Create a project with optional instructions and initial member sessions.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  projects_update: {
    input: TOOLS.projects_update.input,
    output: TOOLS.projects_update.output,
    description: "Update a project's name, icon, instructions, pinned state, or archived state.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  projects_move: {
    input: TOOLS.projects_move.input,
    output: TOOLS.projects_move.output,
    description: "Add or move one or more sessions into a project, or pass projectId=null to unfile them.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  projects_coordinate: {
    input: TOOLS.projects_coordinate.input,
    output: TOOLS.projects_coordinate.output,
    description: "Assign a project's initial coordinator or hand off coordination to an existing member session.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    optional: true,
  },
  projects_usage: {
    input: TOOLS.projects_usage.input,
    output: TOOLS.projects_usage.output,
    description: "Read deduplicated token, message, tool-call, and cost usage for a project's member sessions.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    optional: true,
  },
} as const satisfies ToolSpecMap;

export type ProjectsBackend = ExtensionBackend<typeof PROJECTS_TOOL_SPECS>;

export interface ProjectsExtensionOptions {
  capabilities: ProtocolCapabilities;
  backend: ProjectsBackend;
  require?: readonly `${string}/${string}`[];
}

export function projectsExtension(options: ProjectsExtensionOptions): ServerExtension {
  return createToolServerExtension({
    id: EXTENSION_ID,
    settingsSchema: ProtocolCapabilitiesSchema,
    tools: PROJECTS_TOOL_SPECS,
    capabilities: options.capabilities,
    backend: options.backend,
    require: options.require,
  });
}

export function projectsClientExtension(settings?: JSONObject): ClientExtension {
  return createToolClientExtension(EXTENSION_ID, settings);
}

export function createProjectsClient(client: Client) {
  const base = createToolClient(
    client,
    EXTENSION_ID,
    ProtocolCapabilitiesSchema,
    PROJECTS_TOOL_SPECS,
  );
  return {
    ...base,
    list: (input: Parameters<typeof base.call<"projects_list">>[1] = {}) =>
      base.call("projects_list", input),
    get: (input: Parameters<typeof base.call<"projects_get">>[1]) =>
      base.call("projects_get", input),
    create: (input: Parameters<typeof base.call<"projects_create">>[1]) =>
      base.call("projects_create", input),
    update: (input: Parameters<typeof base.call<"projects_update">>[1]) =>
      base.call("projects_update", input),
    move: (input: Parameters<typeof base.call<"projects_move">>[1]) =>
      base.call("projects_move", input),
    coordinate: (input: Parameters<typeof base.call<"projects_coordinate">>[1]) =>
      base.call("projects_coordinate", input),
    usage: (input: Parameters<typeof base.call<"projects_usage">>[1]) =>
      base.call("projects_usage", input),
  };
}
