/**
 * Executable schema for the `dev.leostera.mcp/projects` MCP server protocol (draft).
 *
 * Single source of truth for runtime validation, TypeScript types, and the
 * generated JSON Schema 2020-12 bundle (`projects.schema.json`).
 */
import { z } from "zod";

export const EXTENSION_ID = "dev.leostera.mcp/projects" as const;
export const PROTOCOL_ID = EXTENSION_ID;
export const PROTOCOL_REVISION = "draft" as const;
export const SCHEMA_ID =
  "https://mcp.leostera.dev/projects/draft/projects.schema.json" as const;

export const LIMITS = {
  idMinLength: 1,
  idMaxLength: 128,
  selectorMaxLength: 256,
  nameMinLength: 1,
  nameMaxLength: 80,
  iconMaxLength: 32,
  instructionsMaxLength: 32_768,
  maxSessionsPerMove: 4096,
  usageBatchMax: 8,
} as const;

export const ID_PATTERN = "^[A-Za-z0-9_.:-]+$";
const ID_REGEX = new RegExp(ID_PATTERN);
const NO_CONTROL_CHARS_REGEX = /^[^\u0000-\u001f\u007f]+$/;

export const IdSchema = z
  .string()
  .min(LIMITS.idMinLength)
  .max(LIMITS.idMaxLength)
  .regex(ID_REGEX, "must match ^[A-Za-z0-9_.:-]+$");

export const RevisionSchema = z.number().int().min(0);
export const CountSchema = z.number().int().min(0);

export const ProjectNameSchema = z
  .string()
  .trim()
  .min(LIMITS.nameMinLength)
  .max(LIMITS.nameMaxLength)
  .regex(NO_CONTROL_CHARS_REGEX, "must not contain control characters");

export const ProjectIconSchema = z
  .string()
  .min(1)
  .max(LIMITS.iconMaxLength)
  .regex(ID_REGEX, "must match ^[A-Za-z0-9_.:-]+$");

export const ProjectInstructionsSchema = z.string().max(LIMITS.instructionsMaxLength);

export const MetaSchema = z.record(z.string(), z.unknown());

// ─── Capabilities ───────────────────────────────────────────────────────────

export const ProtocolCapabilitiesSchema = z
  .object({
    version: z.string().min(1).optional(),
    icons: z.array(ProjectIconSchema).min(1).optional(),
    maxNameLength: z.number().int().min(1).optional(),
    maxInstructionsLength: z.number().int().min(0).optional(),
    maxProjects: z.number().int().min(1).optional(),
    maxSessionsPerMove: z.number().int().min(1).optional(),
    supportsCoordinator: z.boolean().optional(),
    supportsUsage: z.boolean().optional(),
    usageBatchSize: z.number().int().min(1).optional(),
  })
  .strict();
export type ProtocolCapabilities = z.infer<typeof ProtocolCapabilitiesSchema>;

// ─── Core domain types ──────────────────────────────────────────────────────

/**
 * Addressable reference to a session belonging to a project.
 * `id` is the canonical session/agent handle on the MCP server (for example
 * `<host>:<sessionId>` on a multi-host fleet server or `<sessionId>` locally).
 */
export const ProjectSessionRefSchema = z
  .object({
    id: IdSchema,
    hostId: IdSchema.optional(),
    host: IdSchema.optional(),
    sessionId: IdSchema.optional(),
  })
  .strict();
export type ProjectSessionRef = z.infer<typeof ProjectSessionRefSchema>;

/**
 * Input selector accepted by project mutations: either a canonical session/agent
 * ID string (`<host>:<sessionId>`, `<hostId>/<sessionId>`, or `<sessionId>`) or
 * an explicit `{ hostId, sessionId }` pair.
 */
export const SessionSelectorSchema = z.union([
  z.string().trim().min(1).max(LIMITS.selectorMaxLength),
  z
    .object({
      hostId: IdSchema,
      sessionId: IdSchema,
    })
    .strict(),
]);
export type SessionSelector = z.infer<typeof SessionSelectorSchema>;

export const ProjectSchema = z
  .object({
    id: IdSchema,
    name: ProjectNameSchema,
    icon: ProjectIconSchema.optional(),
    instructions: ProjectInstructionsSchema,
    pinned: z.boolean(),
    archived: z.boolean(),
    coordinator: ProjectSessionRefSchema.optional(),
    sessions: z.array(ProjectSessionRefSchema),
  })
  .strict();
export type Project = z.infer<typeof ProjectSchema>;

export const SessionUsageSchema = z
  .object({
    head: CountSchema,
    through: CountSchema,
    messages: CountSchema,
    toolCalls: CountSchema,
    assistantMessages: CountSchema,
    meteredMessages: CountSchema,
    pricedMessages: CountSchema,
    input: CountSchema,
    output: CountSchema,
    cacheRead: CountSchema,
    cacheWrite: CountSchema,
    totalTokens: CountSchema,
    costUSD: z.number().finite().min(0),
  })
  .strict();
export type SessionUsage = z.infer<typeof SessionUsageSchema>;

export const ProjectUsageRowSchema = ProjectSessionRefSchema.extend({
  inherited: CountSchema,
  usage: SessionUsageSchema.nullable(),
}).strict();
export type ProjectUsageRow = z.infer<typeof ProjectUsageRowSchema>;

export const ProjectUsageTotalsSchema = z
  .object({
    sessions: CountSchema,
    meteredSessions: CountSchema,
    messages: CountSchema,
    toolCalls: CountSchema,
    assistantMessages: CountSchema,
    meteredMessages: CountSchema,
    pricedMessages: CountSchema,
    input: CountSchema,
    output: CountSchema,
    cacheRead: CountSchema,
    cacheWrite: CountSchema,
    totalTokens: CountSchema,
    costUSD: z.number().finite().min(0),
  })
  .strict();
export type ProjectUsageTotals = z.infer<typeof ProjectUsageTotalsSchema>;

export const CoordinateModeSchema = z.enum(["coordinate", "promote"]);
export type CoordinateMode = z.infer<typeof CoordinateModeSchema>;

// ─── Errors ─────────────────────────────────────────────────────────────────

export const ErrorRetrySchema = z.enum(["never", "safe", "unknown"]);
export type ErrorRetry = z.infer<typeof ErrorRetrySchema>;

export const ErrorCodeSchema = z.enum([
  "invalid_argument",
  "not_found",
  "already_exists",
  "conflict",
  "archived",
  "session_pending",
  "session_in_other_project",
  "not_a_member",
  "quota_exceeded",
  "unauthorized",
  "forbidden",
  "unavailable",
  "internal",
]);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

export const ToolErrorSchema = z
  .object({
    code: ErrorCodeSchema,
    message: z.string().min(1),
    retry: ErrorRetrySchema,
    details: MetaSchema.optional(),
  })
  .strict();
export type ToolError = z.infer<typeof ToolErrorSchema>;

export const ErrorResultSchema = z
  .object({
    error: ToolErrorSchema,
  })
  .strict();
export type ErrorResult = z.infer<typeof ErrorResultSchema>;

// ─── Tools ──────────────────────────────────────────────────────────────────

export const ProjectsListInputSchema = z
  .object({
    includeArchived: z.boolean().optional(),
  })
  .strict();
export type ProjectsListInput = z.infer<typeof ProjectsListInputSchema>;

export const ProjectsListOutputSchema = z
  .object({
    revision: RevisionSchema,
    projects: z.array(ProjectSchema),
  })
  .strict();
export type ProjectsListOutput = z.infer<typeof ProjectsListOutputSchema>;

export const ProjectsGetInputSchema = z
  .object({
    projectId: IdSchema.optional(),
    name: ProjectNameSchema.optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.projectId === undefined && val.name === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["projectId"],
        message: "projects_get requires either projectId or name",
      });
    }
  });
export type ProjectsGetInput = z.infer<typeof ProjectsGetInputSchema>;

export const ProjectsGetOutputSchema = z
  .object({
    revision: RevisionSchema,
    project: ProjectSchema,
  })
  .strict();
export type ProjectsGetOutput = z.infer<typeof ProjectsGetOutputSchema>;

export const ProjectsCreateInputSchema = z
  .object({
    name: ProjectNameSchema,
    icon: ProjectIconSchema.optional(),
    instructions: ProjectInstructionsSchema.optional(),
    pinned: z.boolean().optional(),
    sessions: z.array(SessionSelectorSchema).max(LIMITS.maxSessionsPerMove).optional(),
    revision: RevisionSchema.optional(),
  })
  .strict();
export type ProjectsCreateInput = z.infer<typeof ProjectsCreateInputSchema>;

export const ProjectsCreateOutputSchema = z
  .object({
    revision: RevisionSchema,
    project: ProjectSchema,
  })
  .strict();
export type ProjectsCreateOutput = z.infer<typeof ProjectsCreateOutputSchema>;

export const ProjectsUpdateInputSchema = z
  .object({
    projectId: IdSchema,
    name: ProjectNameSchema.optional(),
    icon: ProjectIconSchema.optional(),
    instructions: ProjectInstructionsSchema.optional(),
    pinned: z.boolean().optional(),
    archived: z.boolean().optional(),
    revision: RevisionSchema.optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (
      val.name === undefined &&
      val.icon === undefined &&
      val.instructions === undefined &&
      val.pinned === undefined &&
      val.archived === undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["projectId"],
        message: "projects_update requires at least one field to update",
      });
    }
  });
export type ProjectsUpdateInput = z.infer<typeof ProjectsUpdateInputSchema>;

export const ProjectsUpdateOutputSchema = z
  .object({
    revision: RevisionSchema,
    project: ProjectSchema,
  })
  .strict();
export type ProjectsUpdateOutput = z.infer<typeof ProjectsUpdateOutputSchema>;

export const ProjectsMoveInputSchema = z
  .object({
    projectId: IdSchema.nullable(),
    sessions: z.array(SessionSelectorSchema).min(1).max(LIMITS.maxSessionsPerMove),
    revision: RevisionSchema.optional(),
  })
  .strict();
export type ProjectsMoveInput = z.infer<typeof ProjectsMoveInputSchema>;

export const ProjectsMoveOutputSchema = z
  .object({
    revision: RevisionSchema,
    project: ProjectSchema.nullable(),
    moved: z.array(ProjectSessionRefSchema),
  })
  .strict();
export type ProjectsMoveOutput = z.infer<typeof ProjectsMoveOutputSchema>;

export const ProjectsCoordinateInputSchema = z
  .object({
    projectId: IdSchema,
    session: SessionSelectorSchema,
    mode: CoordinateModeSchema.optional(),
    revision: RevisionSchema.optional(),
  })
  .strict();
export type ProjectsCoordinateInput = z.infer<typeof ProjectsCoordinateInputSchema>;

export const ProjectsCoordinateOutputSchema = z
  .object({
    revision: RevisionSchema,
    project: ProjectSchema,
  })
  .strict();
export type ProjectsCoordinateOutput = z.infer<typeof ProjectsCoordinateOutputSchema>;

export const ProjectsUsageInputSchema = z
  .object({
    projectId: IdSchema,
    sessions: z.array(SessionSelectorSchema).min(1).max(LIMITS.usageBatchMax).optional(),
  })
  .strict();
export type ProjectsUsageInput = z.infer<typeof ProjectsUsageInputSchema>;

export const ProjectsUsageOutputSchema = z
  .object({
    revision: RevisionSchema,
    projectId: IdSchema,
    rows: z.array(ProjectUsageRowSchema),
    totals: ProjectUsageTotalsSchema,
  })
  .strict();
export type ProjectsUsageOutput = z.infer<typeof ProjectsUsageOutputSchema>;

export const TOOL_NAMES = [
  "projects_list",
  "projects_get",
  "projects_create",
  "projects_update",
  "projects_move",
  "projects_coordinate",
  "projects_usage",
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

export const TOOLS = {
  projects_list: {
    input: ProjectsListInputSchema,
    output: ProjectsListOutputSchema,
  },
  projects_get: {
    input: ProjectsGetInputSchema,
    output: ProjectsGetOutputSchema,
  },
  projects_create: {
    input: ProjectsCreateInputSchema,
    output: ProjectsCreateOutputSchema,
  },
  projects_update: {
    input: ProjectsUpdateInputSchema,
    output: ProjectsUpdateOutputSchema,
  },
  projects_move: {
    input: ProjectsMoveInputSchema,
    output: ProjectsMoveOutputSchema,
  },
  projects_coordinate: {
    input: ProjectsCoordinateInputSchema,
    output: ProjectsCoordinateOutputSchema,
  },
  projects_usage: {
    input: ProjectsUsageInputSchema,
    output: ProjectsUsageOutputSchema,
  },
} as const;

function toDef(schema: z.ZodType): Record<string, unknown> {
  const json = z.toJSONSchema(schema, {
    target: "draft-2020-12",
    unrepresentable: "any",
  }) as Record<string, unknown>;
  delete json.$schema;
  return json;
}

export function buildJsonSchema(): Record<string, unknown> {
  const defs: Record<string, unknown> = {
    ProtocolCapabilities: toDef(ProtocolCapabilitiesSchema),
    ProjectSessionRef: toDef(ProjectSessionRefSchema),
    SessionSelector: toDef(SessionSelectorSchema),
    Project: toDef(ProjectSchema),
    SessionUsage: toDef(SessionUsageSchema),
    ProjectUsageRow: toDef(ProjectUsageRowSchema),
    ProjectUsageTotals: toDef(ProjectUsageTotalsSchema),
    CoordinateMode: toDef(CoordinateModeSchema),
    ErrorRetry: toDef(ErrorRetrySchema),
    ErrorCode: toDef(ErrorCodeSchema),
    ToolError: toDef(ToolErrorSchema),
    ErrorResult: toDef(ErrorResultSchema),
  };

  for (const name of TOOL_NAMES) {
    const tool = TOOLS[name];
    defs[`${name}.input`] = toDef(tool.input);
    defs[`${name}.output`] = toDef(tool.output);
  }

  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: SCHEMA_ID,
    title: "dev.leostera.mcp/projects (draft)",
    description:
      "JSON Schema definitions for the dev.leostera.mcp/projects MCP server protocol.",
    $defs: defs,
  };
}
