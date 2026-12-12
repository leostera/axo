/**
 * Executable schema for the `dev.leostera.mcp/sessions` draft extension.
 *
 * Single source of truth for runtime validation, TypeScript types, and the
 * generated JSON Schema 2020-12 bundle (`sessions.schema.json`).
 */
import { z } from "zod";

export const EXTENSION_ID = "dev.leostera.mcp/sessions" as const;
export const EXTENSION_REVISION = "draft" as const;
export const SCHEMA_ID =
  "https://mcp.leostera.dev/sessions/draft/sessions.schema.json" as const;

export const LIMITS = {
  idMinLength: 1,
  idMaxLength: 128,
  keyMinLength: 8,
  keyMaxLength: 128,
  nameMinLength: 1,
  nameMaxLength: 80,
  textMaxLength: 100_000,
  listLimitDefault: 50,
  listLimitMax: 100,
  readLimitDefault: 50,
  readLimitMax: 200,
  searchLimitDefault: 20,
  searchLimitMax: 100,
  appendBatchDefaultMax: 100,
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

export const SessionNameSchema = z
  .string()
  .min(LIMITS.nameMinLength)
  .max(LIMITS.nameMaxLength);

export const TimestampSchema = z.iso.datetime();

export const MetaSchema = z.record(z.string(), z.unknown());

export const LabelsSchema = z.record(z.string().min(1).max(64), z.string().max(256));

// ─── §3 Capability negotiation ──────────────────────────────────────────────

export const DeleteModeSchema = z.enum(["archive", "erase"]);
export type DeleteMode = z.infer<typeof DeleteModeSchema>;

export const ShareModeSchema = z.enum(["snapshot", "redacted"]);
export type ShareMode = z.infer<typeof ShareModeSchema>;

export const OperationsSettingsSchema = z
  .object({
    fork: z.boolean().optional(),
    merge: z.boolean().optional(),
    rebase: z.boolean().optional(),
    redact: z.boolean().optional(),
    translate: z.boolean().optional(),
    search: z.boolean().optional(),
    share: z.boolean().optional(),
  })
  .strict();
export type OperationsSettings = z.infer<typeof OperationsSettingsSchema>;

export const ShareSettingsSchema = z
  .object({
    modes: z.array(ShareModeSchema).min(1),
    expires: z.boolean(),
  })
  .strict();
export type ShareSettings = z.infer<typeof ShareSettingsSchema>;

export const ExtensionSettingsSchema = z
  .object({
    formats: z
      .array(z.string().min(1))
      .min(1)
      .refine((v) => v.includes("canonical"), 'formats MUST include "canonical"'),
    delete: z.array(DeleteModeSchema).min(1),
    operations: OperationsSettingsSchema.optional(),
    share: ShareSettingsSchema.optional(),
    maxAppendBatch: z.number().int().min(1).optional(),
  })
  .strict()
  .refine(
    (s) => !s.operations?.share || s.share !== undefined,
    "share settings are REQUIRED when operations.share is true",
  );
export type ExtensionSettings = z.infer<typeof ExtensionSettingsSchema>;

// ─── §4 Core objects ────────────────────────────────────────────────────────

export const SessionStatusSchema = z.enum(["active", "archived"]);
export type SessionStatus = z.infer<typeof SessionStatusSchema>;

export const SessionRelationSchema = z.enum(["fork", "rebase", "redact"]);
export type SessionRelation = z.infer<typeof SessionRelationSchema>;

export const SessionParentSchema = z
  .object({
    sessionId: IdSchema,
    atSeq: z.number().int().min(0),
    relation: SessionRelationSchema,
    ontoSessionId: IdSchema.optional(),
    ontoSeq: z.number().int().min(0).optional(),
  })
  .strict();
export type SessionParent = z.infer<typeof SessionParentSchema>;

export const SessionSchema = z
  .object({
    id: IdSchema,
    name: SessionNameSchema,
    status: SessionStatusSchema,
    head: z.number().int().min(0),
    headDigest: z.string().min(1).optional(),
    parent: SessionParentSchema.optional(),
    workspace: z.string().min(1).optional(),
    labels: LabelsSchema.optional(),
    createdAt: TimestampSchema,
    updatedAt: TimestampSchema,
    lastEntryAt: TimestampSchema.optional(),
    archivedAt: TimestampSchema.optional(),
    _meta: MetaSchema.optional(),
  })
  .strict();
export type Session = z.infer<typeof SessionSchema>;

export const EntryKindSchema = z.enum([
  "user",
  "assistant",
  "tool_call",
  "tool_result",
  "artifact",
  "notice",
  "redacted",
]);
export type EntryKind = z.infer<typeof EntryKindSchema>;

export const AppendableEntryKindSchema = z.enum([
  "user",
  "assistant",
  "tool_call",
  "tool_result",
  "artifact",
  "notice",
]);
export type AppendableEntryKind = z.infer<typeof AppendableEntryKindSchema>;

export const EntryAuthorSchema = z
  .object({
    role: z.enum(["person", "agent", "controller", "system"]),
    harness: IdSchema.optional(),
    model: z.string().min(1).optional(),
    agentId: IdSchema.optional(),
  })
  .strict();
export type EntryAuthor = z.infer<typeof EntryAuthorSchema>;

export const EntryToolSchema = z
  .object({
    callId: IdSchema,
    name: z.string().min(1),
    input: z.unknown().optional(),
    output: z.string().optional(),
    isError: z.boolean().optional(),
  })
  .strict();
export type EntryTool = z.infer<typeof EntryToolSchema>;

export const EntryArtifactSchema = z
  .object({
    uri: z.string().min(1).optional(),
    mimeType: z.string().min(1),
    title: z.string().min(1).optional(),
    digest: z.string().min(1).optional(),
    sizeBytes: z.number().int().min(0).optional(),
  })
  .strict();
export type EntryArtifact = z.infer<typeof EntryArtifactSchema>;

export const EntryRedactionSchema = z
  .object({
    reason: z.string().min(1),
    originalKind: AppendableEntryKindSchema.optional(),
  })
  .strict();
export type EntryRedaction = z.infer<typeof EntryRedactionSchema>;

export const EntryProvenanceSchema = z
  .object({
    sourceSessionId: IdSchema,
    sourceSeq: z.number().int().min(1),
  })
  .strict();
export type EntryProvenance = z.infer<typeof EntryProvenanceSchema>;

export const EntrySchema = z
  .object({
    seq: z.number().int().min(1),
    id: IdSchema,
    at: TimestampSchema,
    kind: EntryKindSchema,
    author: EntryAuthorSchema.optional(),
    turnId: IdSchema.optional(),
    submissionId: IdSchema.optional(),
    text: z.string().max(LIMITS.textMaxLength).optional(),
    truncated: z.boolean().optional(),
    tool: EntryToolSchema.optional(),
    artifact: EntryArtifactSchema.optional(),
    redaction: EntryRedactionSchema.optional(),
    provenance: EntryProvenanceSchema.optional(),
    _meta: MetaSchema.optional(),
  })
  .strict();
export type Entry = z.infer<typeof EntrySchema>;

export const NewEntrySchema = z
  .object({
    kind: AppendableEntryKindSchema,
    at: TimestampSchema.optional(),
    author: EntryAuthorSchema.optional(),
    turnId: IdSchema.optional(),
    submissionId: IdSchema.optional(),
    text: z.string().max(LIMITS.textMaxLength).optional(),
    truncated: z.boolean().optional(),
    tool: EntryToolSchema.optional(),
    artifact: EntryArtifactSchema.optional(),
    _meta: MetaSchema.optional(),
  })
  .strict();
export type NewEntry = z.infer<typeof NewEntrySchema>;

export const RedactionRulesSchema = z
  .object({
    removeKinds: z.array(AppendableEntryKindSchema).min(1).optional(),
    omitSeqs: z.array(z.number().int().min(1)).min(1).optional(),
    stripToolOutputs: z.boolean().optional(),
    stripPatterns: z.array(z.string().min(1)).min(1).optional(),
    replaceWithTombstones: z.boolean().optional(),
  })
  .strict();
export type RedactionRules = z.infer<typeof RedactionRulesSchema>;

export const ShareSchema = z
  .object({
    id: IdSchema,
    sessionId: IdSchema,
    atSeq: z.number().int().min(0),
    mode: ShareModeSchema,
    url: z.string().url(),
    createdAt: TimestampSchema,
    expiresAt: TimestampSchema.optional(),
    revokedAt: TimestampSchema.optional(),
    _meta: MetaSchema.optional(),
  })
  .strict();
export type Share = z.infer<typeof ShareSchema>;

export const SearchMatchSchema = z
  .object({
    sessionId: IdSchema,
    seq: z.number().int().min(1),
    entryId: IdSchema,
    at: TimestampSchema,
    kind: EntryKindSchema,
    snippet: z.string(),
    _meta: MetaSchema.optional(),
  })
  .strict();
export type SearchMatch = z.infer<typeof SearchMatchSchema>;

// ─── §10 Errors ─────────────────────────────────────────────────────────────

export const ErrorRetrySchema = z.enum(["safe", "never", "unknown"]);
export type ErrorRetry = z.infer<typeof ErrorRetrySchema>;

export const ErrorCodeSchema = z.enum([
  "unknownSession",
  "unknownEntry",
  "unknownShare",
  "headConflict",
  "archived",
  "unsupportedFormat",
  "idempotencyConflict",
  "limitExceeded",
  "unsupported",
  "internal",
]);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

export const ToolErrorSchema = z
  .object({
    code: ErrorCodeSchema,
    message: z.string().min(1),
    retry: ErrorRetrySchema,
    limit: z.string().min(1).optional(),
    _meta: MetaSchema.optional(),
  })
  .strict();
export type ToolError = z.infer<typeof ToolErrorSchema>;

export const ErrorResultSchema = z
  .object({
    error: ToolErrorSchema,
  })
  .strict();
export type ErrorResult = z.infer<typeof ErrorResultSchema>;

// ─── §5.1 Core tool inputs & outputs ────────────────────────────────────────

export const SessionsListInputSchema = z
  .object({
    status: z.array(SessionStatusSchema).min(1).optional(),
    parentSessionId: IdSchema.optional(),
    label: z
      .object({
        key: z.string().min(1).max(64),
        value: z.string().max(256).optional(),
      })
      .strict()
      .optional(),
    limit: z.number().int().min(1).max(LIMITS.listLimitMax).optional(),
    cursor: z.string().min(1).optional(),
  })
  .strict();

export const SessionsListOutputSchema = z
  .object({
    sessions: z.array(SessionSchema),
    nextCursor: z.string().min(1).optional(),
  })
  .strict();

export const SessionsGetInputSchema = z
  .object({
    sessionId: IdSchema,
  })
  .strict();

export const SessionsGetOutputSchema = z
  .object({
    session: SessionSchema,
  })
  .strict();

export const SessionsCreateInputSchema = z
  .object({
    idempotencyKey: KeySchema,
    name: SessionNameSchema.optional(),
    workspace: z.string().min(1).optional(),
    labels: LabelsSchema.optional(),
    entries: z.array(NewEntrySchema).max(LIMITS.appendBatchDefaultMax).optional(),
  })
  .strict();

export const SessionsCreateOutputSchema = z
  .object({
    session: SessionSchema,
    duplicate: z.literal(true).optional(),
  })
  .strict();

export const SessionsReadInputSchema = z
  .object({
    sessionId: IdSchema,
    from: z.enum(["start", "end"]).optional(),
    afterSeq: z.number().int().min(0).optional(),
    beforeSeq: z.number().int().min(1).optional(),
    kinds: z.array(EntryKindSchema).min(1).optional(),
    limit: z.number().int().min(1).max(LIMITS.readLimitMax).optional(),
    cursor: z.string().min(1).optional(),
  })
  .strict();

export const SessionsReadOutputSchema = z
  .object({
    sessionId: IdSchema,
    head: z.number().int().min(0),
    items: z.array(EntrySchema),
    nextCursor: z.string().min(1).optional(),
  })
  .strict();

export const SessionsAppendInputSchema = z
  .object({
    sessionId: IdSchema,
    requestId: KeySchema,
    expectedHead: z.number().int().min(0).optional(),
    entries: z.array(NewEntrySchema).min(1).max(LIMITS.appendBatchDefaultMax),
  })
  .strict();

export const SessionsAppendOutputSchema = z
  .object({
    session: SessionSchema,
    appended: z.array(EntrySchema).min(1),
    duplicate: z.literal(true).optional(),
  })
  .strict();

export const SessionsDeleteInputSchema = z
  .object({
    sessionId: IdSchema,
    mode: DeleteModeSchema,
  })
  .strict();

export const SessionsDeleteOutputSchema = z
  .object({
    session: SessionSchema.optional(),
    deleted: z.literal(true).optional(),
  })
  .strict()
  .refine(
    (v) => (v.session !== undefined) !== (v.deleted === true),
    "must return either archived session or deleted: true",
  );

// ─── §5.2 Optional log algebra & publishing tools ───────────────────────────

export const SessionsForkInputSchema = z
  .object({
    idempotencyKey: KeySchema,
    sourceSessionId: IdSchema,
    atSeq: z.number().int().min(0).optional(),
    name: SessionNameSchema.optional(),
    workspace: z.string().min(1).optional(),
    labels: LabelsSchema.optional(),
  })
  .strict();

export const SessionsForkOutputSchema = z
  .object({
    session: SessionSchema,
    duplicate: z.literal(true).optional(),
  })
  .strict();

export const SessionsMergeInputSchema = z
  .object({
    requestId: KeySchema,
    targetSessionId: IdSchema,
    sourceSessionId: IdSchema,
    fromSeq: z.number().int().min(1).optional(),
    throughSeq: z.number().int().min(1).optional(),
    expectedHead: z.number().int().min(0).optional(),
    strategy: z.enum(["append", "squash"]),
    summary: z.string().min(1).max(LIMITS.textMaxLength).optional(),
  })
  .strict()
  .refine(
    (v) => v.strategy !== "squash" || (typeof v.summary === "string" && v.summary.length > 0),
    'summary is REQUIRED when strategy is "squash"',
  );

export const SessionsMergeOutputSchema = z
  .object({
    session: SessionSchema,
    appended: z.array(EntrySchema),
    duplicate: z.literal(true).optional(),
  })
  .strict();

export const SessionsRebaseInputSchema = z
  .object({
    idempotencyKey: KeySchema,
    sourceSessionId: IdSchema,
    ontoSessionId: IdSchema,
    ontoSeq: z.number().int().min(0).optional(),
    fromSeq: z.number().int().min(1).optional(),
    throughSeq: z.number().int().min(1).optional(),
    name: SessionNameSchema.optional(),
    workspace: z.string().min(1).optional(),
  })
  .strict();

export const SessionsRebaseOutputSchema = z
  .object({
    session: SessionSchema,
    duplicate: z.literal(true).optional(),
  })
  .strict();

export const SessionsRedactInputSchema = z
  .object({
    idempotencyKey: KeySchema,
    sourceSessionId: IdSchema,
    atSeq: z.number().int().min(0).optional(),
    name: SessionNameSchema.optional(),
    rules: RedactionRulesSchema,
  })
  .strict();

export const SessionsRedactOutputSchema = z
  .object({
    session: SessionSchema,
    redactedCount: z.number().int().min(0),
    duplicate: z.literal(true).optional(),
  })
  .strict();

export const SessionsTranslateInputSchema = z
  .object({
    sessionId: IdSchema,
    targetFormat: z.string().min(1),
    fromSeq: z.number().int().min(1).optional(),
    throughSeq: z.number().int().min(1).optional(),
  })
  .strict();

export const SessionsTranslateOutputSchema = z
  .object({
    sessionId: IdSchema,
    format: z.string().min(1),
    content: z.string().optional(),
    uri: z.string().min(1).optional(),
    digest: z.string().min(1),
    entryCount: z.number().int().min(0),
    lossy: z.boolean(),
    warnings: z.array(z.string().min(1)).optional(),
  })
  .strict();

export const SessionsSearchInputSchema = z
  .object({
    query: z.string().min(1).max(1024),
    sessionId: IdSchema.optional(),
    status: z.array(SessionStatusSchema).min(1).optional(),
    kinds: z.array(EntryKindSchema).min(1).optional(),
    limit: z.number().int().min(1).max(LIMITS.searchLimitMax).optional(),
    cursor: z.string().min(1).optional(),
  })
  .strict();

export const SessionsSearchOutputSchema = z
  .object({
    matches: z.array(SearchMatchSchema),
    nextCursor: z.string().min(1).optional(),
  })
  .strict();

export const SessionsShareInputSchema = z
  .object({
    idempotencyKey: KeySchema,
    sessionId: IdSchema,
    atSeq: z.number().int().min(0).optional(),
    mode: ShareModeSchema,
    redactionRules: RedactionRulesSchema.optional(),
    expiresInSeconds: z.number().int().min(60).optional(),
  })
  .strict();

export const SessionsShareOutputSchema = z
  .object({
    share: ShareSchema,
    duplicate: z.literal(true).optional(),
  })
  .strict();

export const SessionsUnshareInputSchema = z
  .object({
    shareId: IdSchema,
  })
  .strict();

export const SessionsUnshareOutputSchema = z
  .object({
    share: ShareSchema,
  })
  .strict();

export const CORE_TOOL_NAMES = [
  "sessions_list",
  "sessions_get",
  "sessions_create",
  "sessions_read",
  "sessions_append",
  "sessions_delete",
] as const;

export const OPTIONAL_TOOL_NAMES = [
  "sessions_fork",
  "sessions_merge",
  "sessions_rebase",
  "sessions_redact",
  "sessions_translate",
  "sessions_search",
  "sessions_share",
  "sessions_unshare",
] as const;

export const TOOL_NAMES = [...CORE_TOOL_NAMES, ...OPTIONAL_TOOL_NAMES] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

export const TOOLS = {
  sessions_list: { input: SessionsListInputSchema, output: SessionsListOutputSchema },
  sessions_get: { input: SessionsGetInputSchema, output: SessionsGetOutputSchema },
  sessions_create: { input: SessionsCreateInputSchema, output: SessionsCreateOutputSchema },
  sessions_read: { input: SessionsReadInputSchema, output: SessionsReadOutputSchema },
  sessions_append: { input: SessionsAppendInputSchema, output: SessionsAppendOutputSchema },
  sessions_delete: { input: SessionsDeleteInputSchema, output: SessionsDeleteOutputSchema },
  sessions_fork: { input: SessionsForkInputSchema, output: SessionsForkOutputSchema },
  sessions_merge: { input: SessionsMergeInputSchema, output: SessionsMergeOutputSchema },
  sessions_rebase: { input: SessionsRebaseInputSchema, output: SessionsRebaseOutputSchema },
  sessions_redact: { input: SessionsRedactInputSchema, output: SessionsRedactOutputSchema },
  sessions_translate: { input: SessionsTranslateInputSchema, output: SessionsTranslateOutputSchema },
  sessions_search: { input: SessionsSearchInputSchema, output: SessionsSearchOutputSchema },
  sessions_share: { input: SessionsShareInputSchema, output: SessionsShareOutputSchema },
  sessions_unshare: { input: SessionsUnshareInputSchema, output: SessionsUnshareOutputSchema },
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
  const baseExtensionDef = toDef(
    z
      .object({
        formats: z.array(z.string().min(1)).min(1),
        delete: z.array(DeleteModeSchema).min(1),
        operations: OperationsSettingsSchema.optional(),
        share: ShareSettingsSchema.optional(),
        maxAppendBatch: z.number().int().min(1).optional(),
      })
      .strict(),
  );

  const defs: Record<string, unknown> = {
    ExtensionSettings: {
      ...baseExtensionDef,
      properties: {
        ...(baseExtensionDef.properties as Record<string, unknown>),
        formats: {
          type: "array",
          minItems: 1,
          items: { type: "string", minLength: 1 },
          contains: { const: "canonical" },
        },
      },
    },
    SessionStatus: toDef(SessionStatusSchema),
    SessionParent: toDef(SessionParentSchema),
    Session: toDef(SessionSchema),
    EntryKind: toDef(EntryKindSchema),
    Entry: toDef(EntrySchema),
    NewEntry: toDef(NewEntrySchema),
    RedactionRules: toDef(RedactionRulesSchema),
    Share: toDef(ShareSchema),
    SearchMatch: toDef(SearchMatchSchema),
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
    title: "dev.leostera.mcp/sessions (draft)",
    description:
      "JSON Schema definitions for the dev.leostera.mcp/sessions MCP extension.",
    $defs: defs,
  };
}
