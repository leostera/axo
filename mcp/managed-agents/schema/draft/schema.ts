/**
 * Executable schema for the `dev.leostera.mcp/managed-agents` draft extension.
 *
 * Single source of truth for runtime validation, TypeScript types, and the
 * generated JSON Schema 2020-12 bundle (`managed-agents.schema.json`).
 */
import { z } from "zod";

export const EXTENSION_ID = "dev.leostera.mcp/managed-agents" as const;
export const EXTENSION_REVISION = "draft" as const;
export const SCHEMA_ID =
  "https://mcp.leostera.dev/managed-agents/draft/managed-agents.schema.json" as const;

export const LIMITS = {
  idMinLength: 1,
  idMaxLength: 128,
  keyMinLength: 8,
  keyMaxLength: 128,
  nameMinLength: 1,
  nameMaxLength: 80,
  senderNameMinLength: 1,
  senderNameMaxLength: 120,
  senderEmojiMinLength: 1,
  senderEmojiMaxLength: 16,
  purposeMinLength: 1,
  purposeMaxLength: 200,
  statusTextMinLength: 1,
  statusTextMaxLength: 200,
  textMinLength: 1,
  textMaxLength: 100_000,
  instructionsMaxLength: 100_000,
  minQueueCapacity: 8,
  maxQueueCapacity: 32,
  maxWaitMs: 30_000,
  listLimitDefault: 50,
  listLimitMax: 100,
  historyLimitDefault: 50,
  historyLimitMax: 200,
  idempotencyRetentionMs: 24 * 60 * 60 * 1000,
} as const;

export const ID_PATTERN = "^[A-Za-z0-9_.:-]+$";
const ID_REGEX = new RegExp(ID_PATTERN);

export const IdSchema = z
  .string()
  .min(LIMITS.idMinLength)
  .max(LIMITS.idMaxLength)
  .regex(ID_REGEX, "must match ^[A-Za-z0-9_.:-]+$");

export const KeySchema = z
  .string()
  .min(LIMITS.keyMinLength)
  .max(LIMITS.keyMaxLength)
  .regex(ID_REGEX, "must match ^[A-Za-z0-9_.:-]+$");

export const AgentNameSchema = z
  .string()
  .min(LIMITS.nameMinLength)
  .max(LIMITS.nameMaxLength);

export const AgentPurposeSchema = z
  .string()
  .trim()
  .min(LIMITS.purposeMinLength)
  .max(LIMITS.purposeMaxLength)
  .regex(/\S/, "must contain non-whitespace text");

export const AgentStatusTextSchema = z
  .string()
  .trim()
  .min(LIMITS.statusTextMinLength)
  .max(LIMITS.statusTextMaxLength)
  .regex(/\S/, "must contain non-whitespace text");

const SINGLE_LINE_PLAIN_TEXT_REGEX = /^[^\x00-\x1f\x7f]+$/;

export const PromptSenderNameSchema = z
  .string()
  .regex(SINGLE_LINE_PLAIN_TEXT_REGEX, "must be single-line plain text without control characters")
  .trim()
  .min(LIMITS.senderNameMinLength)
  .max(LIMITS.senderNameMaxLength)
  .regex(/\S/, "must contain non-whitespace text");

export const PromptSenderEmojiSchema = z
  .string()
  .regex(SINGLE_LINE_PLAIN_TEXT_REGEX, "must be single-line plain text without control characters")
  .trim()
  .min(LIMITS.senderEmojiMinLength)
  .max(LIMITS.senderEmojiMaxLength)
  .regex(/^\S+$/, "must not contain whitespace");

export const PromptSenderSchema = z
  .strictObject({
    id: IdSchema.optional(),
    name: PromptSenderNameSchema.optional(),
    emoji: PromptSenderEmojiSchema.optional(),
  })
  .refine((sender) => sender.id !== undefined || sender.name !== undefined, {
    message: "sender must include at least id or name",
  })
  .meta({
    anyOf: [{ required: ["id"] }, { required: ["name"] }],
  });
export type PromptSender = z.infer<typeof PromptSenderSchema>;

export const TimestampSchema = z.iso.datetime();

export const MetaSchema = z.record(z.string(), z.unknown());

// ─── §3 Capability negotiation ──────────────────────────────────────────────

export const DeliverySchema = z.enum(["followUp", "steer", "turn", "interrupt"]);
export type Delivery = z.infer<typeof DeliverySchema>;

export const IsolationSchema = z.enum(["none", "workspace", "sandbox"]);
export type Isolation = z.infer<typeof IsolationSchema>;

export const WorkspacesModeSchema = z.enum(["none", "path", "named"]);
export type WorkspacesMode = z.infer<typeof WorkspacesModeSchema>;

export const DeleteModeSchema = z.enum(["archive", "erase"]);
export type DeleteMode = z.infer<typeof DeleteModeSchema>;

export const HarnessCapabilitySchema = z.object({
  id: IdSchema,
  deliveries: z.array(DeliverySchema).min(1),
  models: z.array(z.string().min(1)).optional(),
  instructions: z.boolean().optional(),
});
export type HarnessCapability = z.infer<typeof HarnessCapabilitySchema>;

export const ExtensionSettingsSchema = z
  .object({
    harnesses: z.array(HarnessCapabilitySchema).min(1),
    isolation: IsolationSchema,
    workspaces: WorkspacesModeSchema.optional(),
    delete: z.array(DeleteModeSchema).min(1),
    history: z.array(z.string().min(1)).min(1),
    offlineQueue: z.boolean().optional(),
    supervision: z.boolean().optional(),
    sessions: z.boolean().optional(),
  })
  .refine((settings) => settings.history.includes("messages"), {
    message: 'history must include "messages"',
    path: ["history"],
  });
export type ExtensionSettings = z.infer<typeof ExtensionSettingsSchema>;

// ─── §4 Objects ─────────────────────────────────────────────────────────────

export const AgentStatusSchema = z.enum([
  "starting",
  "idle",
  "working",
  "input_required",
  "unavailable",
  "archived",
]);
export type AgentStatus = z.infer<typeof AgentStatusSchema>;

export const AgentSchema = z.object({
  id: IdSchema,
  sessionId: IdSchema.optional(),
  name: AgentNameSchema,
  purpose: AgentPurposeSchema.optional(),
  statusText: AgentStatusTextSchema.optional(),
  harness: IdSchema,
  model: z.string().min(1).optional(),
  status: AgentStatusSchema,
  workspace: z.string().min(1).optional(),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
  lastActivityAt: TimestampSchema.optional(),
  _meta: MetaSchema.optional(),
});
export type Agent = z.infer<typeof AgentSchema>;

export const AgentSessionRoleSchema = z.enum(["current", "branch", "previous", "archived"]);
export type AgentSessionRole = z.infer<typeof AgentSessionRoleSchema>;

export const AgentSessionLinkSchema = z.object({
  id: IdSchema,
  role: AgentSessionRoleSchema,
  parentSessionId: IdSchema.optional(),
  createdAt: TimestampSchema.optional(),
  updatedAt: TimestampSchema.optional(),
});
export type AgentSessionLink = z.infer<typeof AgentSessionLinkSchema>;

export const SubmissionStateSchema = z.enum([
  "queued",
  "running",
  "completed",
  "cancelled",
  "failed",
  "dropped",
]);
export type SubmissionState = z.infer<typeof SubmissionStateSchema>;

export const TERMINAL_SUBMISSION_STATES: ReadonlySet<SubmissionState> = new Set([
  "completed",
  "cancelled",
  "failed",
  "dropped",
]);

export function isTerminalSubmissionState(state: SubmissionState): boolean {
  return TERMINAL_SUBMISSION_STATES.has(state);
}

export const SubmissionReplySchema = z.object({
  text: z.string(),
  truncated: z.boolean().optional(),
});

export const SubmissionErrorSchema = z.object({
  code: z.string().min(1),
  message: z.string(),
});

export const SubmissionSchema = z.object({
  id: IdSchema,
  agentId: IdSchema,
  requestId: KeySchema,
  delivery: DeliverySchema,
  state: SubmissionStateSchema,
  createdAt: TimestampSchema,
  deliveredAt: TimestampSchema.optional(),
  updatedAt: TimestampSchema,
  reply: SubmissionReplySchema.optional(),
  error: SubmissionErrorSchema.optional(),
  _meta: MetaSchema.optional(),
});
export type Submission = z.infer<typeof SubmissionSchema>;

export const HistoryItemKindSchema = z.enum([
  "user",
  "assistant",
  "tool_call",
  "tool_result",
  "notice",
]);
export type HistoryItemKind = z.infer<typeof HistoryItemKindSchema>;

export const HistoryToolSchema = z.object({
  callId: IdSchema,
  name: z.string().min(1),
  input: z.unknown().optional(),
  output: z.string().optional(),
  isError: z.boolean().optional(),
});

export const HistoryItemSchema = z.object({
  id: IdSchema,
  at: TimestampSchema,
  kind: HistoryItemKindSchema,
  submissionId: IdSchema.optional(),
  text: z.string().optional(),
  truncated: z.boolean().optional(),
  tool: HistoryToolSchema.optional(),
  _meta: MetaSchema.optional(),
});
export type HistoryItem = z.infer<typeof HistoryItemSchema>;

export const SupervisionEventSchema = z.enum(["completed", "blocked", "failed"]);
export type SupervisionEvent = z.infer<typeof SupervisionEventSchema>;

export const DEFAULT_SUPERVISION_EVENTS: readonly SupervisionEvent[] = [
  "completed",
  "blocked",
  "failed",
];

export const SupervisionDeliverySchema = z.enum(["followUp", "steer"]);
export type SupervisionDelivery = z.infer<typeof SupervisionDeliverySchema>;

export const SupervisionSchema = z.object({
  id: IdSchema,
  supervisionId: IdSchema.optional(),
  supervisor: IdSchema,
  worker: IdSchema,
  on: z.array(SupervisionEventSchema).min(1),
  delivery: SupervisionDeliverySchema,
  once: z.boolean(),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
  _meta: MetaSchema.optional(),
});
export type Supervision = z.infer<typeof SupervisionSchema>;

// ─── §12 Errors ─────────────────────────────────────────────────────────────

export const ErrorRetrySchema = z.enum(["safe", "unknown", "never"]);
export type ErrorRetry = z.infer<typeof ErrorRetrySchema>;

export const ErrorCodeSchema = z.enum([
  "unknownAgent",
  "unknownSubmission",
  "unsupported",
  "busy",
  "agentUnavailable",
  "archived",
  "idempotencyConflict",
  "limitExceeded",
  "rateLimited",
  "forbidden",
  "internal",
]);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

export const ERROR_RETRY_BY_CODE: Record<ErrorCode, ErrorRetry> = {
  unknownAgent: "never",
  unknownSubmission: "never",
  unsupported: "never",
  busy: "safe",
  agentUnavailable: "safe",
  archived: "never",
  idempotencyConflict: "never",
  limitExceeded: "never",
  rateLimited: "safe",
  forbidden: "never",
  internal: "unknown",
};

export const ToolErrorSchema = z.object({
  code: ErrorCodeSchema,
  message: z.string().min(1),
  retry: ErrorRetrySchema,
  retryAfterMs: z.number().int().nonnegative().optional(),
  data: z.record(z.string(), z.unknown()).optional(),
});
export type ToolError = z.infer<typeof ToolErrorSchema>;

export const ErrorResultSchema = z.object({
  error: ToolErrorSchema,
});
export type ErrorResult = z.infer<typeof ErrorResultSchema>;

// ─── §5 Tools ───────────────────────────────────────────────────────────────

export const AgentsListInputSchema = z.object({
  status: z.array(AgentStatusSchema).min(1).optional(),
  limit: z.number().int().min(1).max(LIMITS.listLimitMax).optional(),
  cursor: z.string().min(1).optional(),
  agentId: IdSchema.optional(),
  sessionId: IdSchema.optional(),
  supervisor: IdSchema.optional(),
  worker: IdSchema.optional(),
  mine: z.boolean().optional(),
});
export const AgentsListOutputSchema = z.object({
  agents: z.array(AgentSchema),
  nextCursor: z.string().min(1).optional(),
});

export const AgentsGetInputSchema = z.object({
  agentId: IdSchema.optional(),
  sessionId: IdSchema.optional(),
  mine: z.boolean().optional(),
});
export const AgentsGetOutputSchema = z.object({
  agent: AgentSchema,
  supervisions: z.array(SupervisionSchema).optional(),
  supervisionIds: z.array(IdSchema).optional(),
});

export const AgentsSessionsInputSchema = z.strictObject({
  agentId: IdSchema,
  limit: z.number().int().min(1).max(LIMITS.listLimitMax).optional(),
  cursor: z.string().min(1).optional(),
});
export const AgentsSessionsOutputSchema = z.object({
  agentId: IdSchema,
  currentSessionId: IdSchema.optional(),
  sessions: z.array(AgentSessionLinkSchema),
  nextCursor: z.string().min(1).optional(),
});

export const AgentsCreateInputSchema = z.object({
  idempotencyKey: KeySchema,
  harness: IdSchema,
  sessionId: IdSchema.optional(),
  name: AgentNameSchema.optional(),
  purpose: AgentPurposeSchema.optional(),
  statusText: AgentStatusTextSchema.optional(),
  model: z.string().min(1).optional(),
  instructions: z.string().max(LIMITS.instructionsMaxLength).optional(),
  workspace: z.string().min(1).optional(),
  supervisor: IdSchema.optional(),
  superviseOn: z.array(SupervisionEventSchema).min(1).optional(),
  superviseDelivery: SupervisionDeliverySchema.optional(),
  superviseOnce: z.boolean().optional(),
});
export const AgentsCreateOutputSchema = z.object({
  agent: AgentSchema,
  created: z.boolean(),
  supervision: SupervisionSchema.optional(),
});

export const AgentsUpdateInputSchema = z
  .strictObject({
    agentId: IdSchema,
    name: AgentNameSchema.optional(),
    purpose: AgentPurposeSchema.nullable().optional(),
    statusText: AgentStatusTextSchema.nullable().optional(),
  })
  .refine(
    (input) =>
      input.name !== undefined ||
      input.purpose !== undefined ||
      input.statusText !== undefined,
    { message: "provide at least one of name, purpose, or statusText" },
  )
  .meta({
    // Zod refinements do not otherwise appear in JSON Schema / tools/list.
    anyOf: [
      { required: ["name"] },
      { required: ["purpose"] },
      { required: ["statusText"] },
    ],
  });
export const AgentsUpdateOutputSchema = z.object({
  agent: AgentSchema,
});

export const AgentsPromptInputSchema = z.object({
  agentId: IdSchema,
  requestId: KeySchema,
  text: z.string().min(LIMITS.textMinLength).max(LIMITS.textMaxLength),
  delivery: DeliverySchema.optional(),
  sender: PromptSenderSchema.optional(),
});
export const AgentsPromptOutputSchema = z.object({
  submission: SubmissionSchema,
  duplicate: z.literal(true).optional(),
});

export const AgentsSubmissionInputSchema = z.object({
  agentId: IdSchema,
  submissionId: IdSchema,
  waitMs: z.number().int().min(0).max(LIMITS.maxWaitMs).optional(),
});
export const AgentsSubmissionOutputSchema = z.object({
  submission: SubmissionSchema,
});

export const HistoryFromSchema = z.enum(["start", "end"]);
export const AgentsHistoryInputSchema = z.object({
  agentId: IdSchema,
  from: HistoryFromSchema.optional(),
  cursor: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(LIMITS.historyLimitMax).optional(),
  format: z.string().min(1).optional(),
});
export const AgentsHistoryOutputSchema = z.object({
  items: z.array(HistoryItemSchema),
  nextCursor: z.string().min(1).optional(),
});

export const AgentsCancelInputSchema = z.object({
  agentId: IdSchema.optional(),
  sessionId: IdSchema.optional(),
  mine: z.boolean().optional(),
  submissionId: IdSchema.optional(),
});
export const AgentsCancelOutputSchema = z.object({
  stopped: z.boolean(),
  submission: SubmissionSchema.optional(),
});

export const AgentsDeleteInputSchema = z.object({
  agentId: IdSchema.optional(),
  sessionId: IdSchema.optional(),
  mine: z.boolean().optional(),
  mode: DeleteModeSchema,
});
export const AgentsDeleteOutputSchema = z.object({
  agent: AgentSchema.optional(),
});

export const AgentsSuperviseInputSchema = z
  .object({
    supervisor: IdSchema.optional(),
    worker: IdSchema,
    sessionId: IdSchema.optional(),
    on: z.array(SupervisionEventSchema).min(1).optional(),
    delivery: SupervisionDeliverySchema.optional(),
    once: z.boolean().optional(),
  })
  .refine((v) => v.supervisor === undefined || v.supervisor !== v.worker, {
    message: "supervisor and worker must be distinct agents",
    path: ["worker"],
  });
export const AgentsSuperviseOutputSchema = z.object({
  supervision: SupervisionSchema,
  created: z.boolean(),
});

export const AgentsUnsuperviseInputSchema = z
  .object({
    supervisionId: IdSchema.optional(),
    supervisor: IdSchema.optional(),
    worker: IdSchema.optional(),
    mine: z.boolean().optional(),
    role: z.enum(["supervisor", "worker", "both"]).optional(),
    sessionId: IdSchema.optional(),
  })
  .refine(
    (v) =>
      v.supervisionId !== undefined ||
      v.supervisor !== undefined ||
      v.worker !== undefined ||
      v.mine === true,
    {
      message: "provide supervisionId, worker, supervisor, or mine: true",
    },
  );
export const AgentsUnsuperviseOutputSchema = z.object({
  removed: z.boolean(),
  supervisionId: IdSchema.optional(),
  supervisionIds: z.array(IdSchema).optional(),
  removedCount: z.number().int().min(0).optional(),
});

export const AgentsSupervisionsInputSchema = z.object({
  supervisor: IdSchema.optional(),
  worker: IdSchema.optional(),
  mine: z.boolean().optional(),
  role: z.enum(["supervisor", "worker", "both"]).optional(),
  sessionId: IdSchema.optional(),
  limit: z.number().int().min(1).max(LIMITS.listLimitMax * 2).optional(),
  cursor: z.string().min(1).max(512).optional(),
});
export const AgentsSupervisionsOutputSchema = z.object({
  supervisions: z.array(SupervisionSchema),
  nextCursor: z.string().min(1).optional(),
});

export const TOOLS = {
  agents_list: {
    name: "agents_list",
    input: AgentsListInputSchema,
    output: AgentsListOutputSchema,
    readOnly: true,
    destructive: false,
  },
  agents_get: {
    name: "agents_get",
    input: AgentsGetInputSchema,
    output: AgentsGetOutputSchema,
    readOnly: true,
    destructive: false,
  },
  agents_sessions: {
    name: "agents_sessions",
    input: AgentsSessionsInputSchema,
    output: AgentsSessionsOutputSchema,
    readOnly: true,
    destructive: false,
  },
  agents_create: {
    name: "agents_create",
    input: AgentsCreateInputSchema,
    output: AgentsCreateOutputSchema,
    readOnly: false,
    destructive: false,
  },
  agents_update: {
    name: "agents_update",
    input: AgentsUpdateInputSchema,
    output: AgentsUpdateOutputSchema,
    readOnly: false,
    destructive: false,
  },
  agents_prompt: {
    name: "agents_prompt",
    input: AgentsPromptInputSchema,
    output: AgentsPromptOutputSchema,
    readOnly: false,
    destructive: false,
  },
  agents_submission: {
    name: "agents_submission",
    input: AgentsSubmissionInputSchema,
    output: AgentsSubmissionOutputSchema,
    readOnly: true,
    destructive: false,
  },
  agents_history: {
    name: "agents_history",
    input: AgentsHistoryInputSchema,
    output: AgentsHistoryOutputSchema,
    readOnly: true,
    destructive: false,
  },
  agents_cancel: {
    name: "agents_cancel",
    input: AgentsCancelInputSchema,
    output: AgentsCancelOutputSchema,
    readOnly: false,
    destructive: false,
  },
  agents_delete: {
    name: "agents_delete",
    input: AgentsDeleteInputSchema,
    output: AgentsDeleteOutputSchema,
    readOnly: false,
    destructive: true,
  },
  agents_supervise: {
    name: "agents_supervise",
    input: AgentsSuperviseInputSchema,
    output: AgentsSuperviseOutputSchema,
    readOnly: false,
    destructive: false,
  },
  agents_unsupervise: {
    name: "agents_unsupervise",
    input: AgentsUnsuperviseInputSchema,
    output: AgentsUnsuperviseOutputSchema,
    readOnly: false,
    destructive: false,
  },
  agents_supervisions: {
    name: "agents_supervisions",
    input: AgentsSupervisionsInputSchema,
    output: AgentsSupervisionsOutputSchema,
    readOnly: true,
    destructive: false,
  },
} as const;

export const CORE_TOOL_NAMES = [
  "agents_list",
  "agents_get",
  "agents_create",
  "agents_update",
  "agents_prompt",
  "agents_submission",
  "agents_history",
  "agents_cancel",
  "agents_delete",
] as const;

export const SESSION_TOOL_NAMES = ["agents_sessions"] as const;

export const SUPERVISION_TOOL_NAMES = [
  "agents_supervise",
  "agents_unsupervise",
  "agents_supervisions",
] as const;

export type ToolName = keyof typeof TOOLS;
export const TOOL_NAMES = Object.keys(TOOLS) as ToolName[];

// ─── JSON Schema 2020-12 bundle generation ──────────────────────────────────

function toDef(schema: z.ZodType): Record<string, unknown> {
  const json = z.toJSONSchema(schema, {
    target: "draft-2020-12",
    io: "input",
    unrepresentable: "any",
  }) as Record<string, unknown>;
  const { $schema: _ignored, ...rest } = json;
  return rest;
}

/**
 * Generates the deterministic JSON Schema 2020-12 document describing
 * capabilities, core objects, errors, and all tool input/output schemas.
 */
export function buildJsonSchema(): Record<string, unknown> {
  const defs: Record<string, unknown> = {
    Id: toDef(IdSchema),
    Key: toDef(KeySchema),
    Timestamp: toDef(TimestampSchema),
    Delivery: toDef(DeliverySchema),
    Isolation: toDef(IsolationSchema),
    WorkspacesMode: toDef(WorkspacesModeSchema),
    DeleteMode: toDef(DeleteModeSchema),
    HarnessCapability: toDef(HarnessCapabilitySchema),
    ExtensionSettings: {
      ...toDef(
        z.object({
          harnesses: z.array(HarnessCapabilitySchema).min(1),
          isolation: IsolationSchema,
          workspaces: WorkspacesModeSchema.optional(),
          delete: z.array(DeleteModeSchema).min(1),
          history: z.array(z.string().min(1)).min(1),
          offlineQueue: z.boolean().optional(),
          supervision: z.boolean().optional(),
          sessions: z.boolean().optional(),
        }),
      ),
      properties: {
        ...(
          toDef(
            z.object({
              harnesses: z.array(HarnessCapabilitySchema).min(1),
              isolation: IsolationSchema,
              workspaces: WorkspacesModeSchema.optional(),
              delete: z.array(DeleteModeSchema).min(1),
              history: z.array(z.string().min(1)).min(1),
              offlineQueue: z.boolean().optional(),
              supervision: z.boolean().optional(),
              sessions: z.boolean().optional(),
            }),
          ).properties as Record<string, unknown>
        ),
        history: {
          type: "array",
          minItems: 1,
          items: { type: "string", minLength: 1 },
          contains: { const: "messages" },
        },
      },
    },
    AgentPurpose: toDef(AgentPurposeSchema),
    AgentStatusText: toDef(AgentStatusTextSchema),
    PromptSender: toDef(PromptSenderSchema),
    AgentStatus: toDef(AgentStatusSchema),
    Agent: toDef(AgentSchema),
    AgentSessionRole: toDef(AgentSessionRoleSchema),
    AgentSessionLink: toDef(AgentSessionLinkSchema),
    SubmissionState: toDef(SubmissionStateSchema),
    Submission: toDef(SubmissionSchema),
    HistoryItemKind: toDef(HistoryItemKindSchema),
    HistoryItem: toDef(HistoryItemSchema),
    SupervisionEvent: toDef(SupervisionEventSchema),
    SupervisionDelivery: toDef(SupervisionDeliverySchema),
    Supervision: toDef(SupervisionSchema),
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
    title: "dev.leostera.mcp/managed-agents (draft)",
    description:
      "JSON Schema definitions for the dev.leostera.mcp/managed-agents MCP extension.",
    $defs: defs,
  };
}
