/**
 * Executable schema for the `dev.leostera.mcp/terminals` MCP server protocol (draft).
 *
 * Single source of truth for runtime validation, TypeScript types, and the
 * generated JSON Schema 2020-12 bundle (`terminals.schema.json`).
 */
import { z } from "zod";

export const EXTENSION_ID = "dev.leostera.mcp/terminals" as const;
export const PROTOCOL_ID = EXTENSION_ID;
export const PROTOCOL_REVISION = "draft" as const;
export const SCHEMA_ID =
  "https://mcp.leostera.dev/terminals/draft/terminals.schema.json" as const;

export const LIMITS = {
  idMinLength: 1,
  idMaxLength: 128,
  titleMaxLength: 128,
  pathMaxLength: 4096,
  writeMaxBytes: 65_536,
  readLinesDefault: 200,
  readLinesMax: 10_000,
  minCols: 10,
  maxCols: 500,
  minRows: 2,
  maxRows: 300,
  listLimitDefault: 50,
  listLimitMax: 200,
} as const;

export const ID_PATTERN = "^[A-Za-z0-9_.:-]+$";
const ID_REGEX = new RegExp(ID_PATTERN);

export const IdSchema = z
  .string()
  .min(LIMITS.idMinLength)
  .max(LIMITS.idMaxLength)
  .regex(ID_REGEX, "must match ^[A-Za-z0-9_.:-]+$");

export const TimestampSchema = z.iso.datetime();
export const MetaSchema = z.record(z.string(), z.unknown());

// ─── Capabilities & enums ───────────────────────────────────────────────────

export const TerminalStatusSchema = z.enum(["running", "exited"]);
export type TerminalStatus = z.infer<typeof TerminalStatusSchema>;

export const WriteEncodingSchema = z.enum(["utf8", "base64"]);
export type WriteEncoding = z.infer<typeof WriteEncodingSchema>;

export const TerminalSignalSchema = z.enum([
  "SIGINT",
  "SIGTERM",
  "SIGKILL",
  "SIGHUP",
  "SIGQUIT",
  "EOF",
]);
export type TerminalSignal = z.infer<typeof TerminalSignalSchema>;

export const ProtocolCapabilitiesSchema = z
  .object({
    supportsAnsiReads: z.boolean().optional(),
    supportsResize: z.boolean().optional(),
    supportsSignals: z.boolean().optional(),
    supportsResourceSubscriptions: z.boolean().optional(),
    maxScrollbackLines: z.number().int().min(1).optional(),
    maxWriteBytes: z.number().int().min(1).optional(),
    maxTerminalsPerScope: z.number().int().min(1).optional(),
  })
  .strict();
export type ProtocolCapabilities = z.infer<typeof ProtocolCapabilitiesSchema>;

// ─── Core domain types ──────────────────────────────────────────────────────

export const CursorPositionSchema = z
  .object({
    row: z.number().int().min(0),
    col: z.number().int().min(0),
  })
  .strict();
export type CursorPosition = z.infer<typeof CursorPositionSchema>;

export const TerminalSchema = z
  .object({
    id: IdSchema,
    scope: IdSchema.optional(),
    title: z.string().max(LIMITS.titleMaxLength).optional(),
    cwd: z.string().max(LIMITS.pathMaxLength).optional(),
    shell: z.string().max(LIMITS.pathMaxLength).optional(),
    cols: z.number().int().min(LIMITS.minCols).max(LIMITS.maxCols),
    rows: z.number().int().min(LIMITS.minRows).max(LIMITS.maxRows),
    status: TerminalStatusSchema,
    exitCode: z.number().int().optional(),
    writable: z.boolean(),
    createdAt: TimestampSchema,
    updatedAt: TimestampSchema,
    metadata: MetaSchema.optional(),
  })
  .strict();
export type Terminal = z.infer<typeof TerminalSchema>;

// ─── Errors ─────────────────────────────────────────────────────────────────

export const ErrorRetrySchema = z.enum(["never", "afterBackoff", "immediately"]);
export type ErrorRetry = z.infer<typeof ErrorRetrySchema>;

export const ErrorCodeSchema = z.enum([
  "invalid_argument",
  "unknown_terminal",
  "terminal_exited",
  "unauthorized_scope",
  "invalid_size",
  "quota_exceeded",
  "write_too_large",
  "unsupported",
  "internal",
]);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

export const ToolErrorSchema = z
  .object({
    code: ErrorCodeSchema,
    message: z.string().min(1),
    retry: ErrorRetrySchema,
    retryAfterMs: z.number().int().min(0).optional(),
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

export const TerminalsListInputSchema = z
  .object({
    scope: IdSchema.optional(),
    includeExited: z.boolean().optional(),
    cursor: z.string().min(1).max(512).optional(),
    limit: z.number().int().min(1).max(LIMITS.listLimitMax).optional(),
  })
  .strict();
export type TerminalsListInput = z.infer<typeof TerminalsListInputSchema>;

export const TerminalsListOutputSchema = z
  .object({
    terminals: z.array(TerminalSchema),
    nextCursor: z.string().min(1).optional(),
  })
  .strict();
export type TerminalsListOutput = z.infer<typeof TerminalsListOutputSchema>;

export const TerminalsCreateInputSchema = z
  .object({
    scope: IdSchema.optional(),
    title: z.string().min(1).max(LIMITS.titleMaxLength).optional(),
    cwd: z.string().min(1).max(LIMITS.pathMaxLength).optional(),
    command: z.string().min(1).max(LIMITS.pathMaxLength).optional(),
    args: z.array(z.string()).max(128).optional(),
    env: z.record(z.string().min(1).max(128), z.string().max(4096)).optional(),
    cols: z.number().int().min(LIMITS.minCols).max(LIMITS.maxCols).optional(),
    rows: z.number().int().min(LIMITS.minRows).max(LIMITS.maxRows).optional(),
    metadata: MetaSchema.optional(),
  })
  .strict();
export type TerminalsCreateInput = z.infer<typeof TerminalsCreateInputSchema>;

export const TerminalsCreateOutputSchema = z
  .object({
    terminal: TerminalSchema,
  })
  .strict();
export type TerminalsCreateOutput = z.infer<typeof TerminalsCreateOutputSchema>;

export const TerminalsWriteInputSchema = z
  .object({
    terminalId: IdSchema,
    data: z.string().min(1).max(LIMITS.writeMaxBytes),
    encoding: WriteEncodingSchema.optional(),
  })
  .strict();
export type TerminalsWriteInput = z.infer<typeof TerminalsWriteInputSchema>;

export const TerminalsWriteOutputSchema = z
  .object({
    terminalId: IdSchema,
    bytesWritten: z.number().int().min(0),
  })
  .strict();
export type TerminalsWriteOutput = z.infer<typeof TerminalsWriteOutputSchema>;

export const TerminalsReadInputSchema = z
  .object({
    terminalId: IdSchema,
    lines: z.number().int().min(1).max(LIMITS.readLinesMax).optional(),
    includeAnsi: z.boolean().optional(),
    sinceSeq: z.number().int().min(0).optional(),
  })
  .strict();
export type TerminalsReadInput = z.infer<typeof TerminalsReadInputSchema>;

export const TerminalsReadOutputSchema = z
  .object({
    terminalId: IdSchema,
    screen: z.string(),
    scrollbackLines: z.number().int().min(0),
    cols: z.number().int().min(LIMITS.minCols).max(LIMITS.maxCols),
    rows: z.number().int().min(LIMITS.minRows).max(LIMITS.maxRows),
    cursor: CursorPositionSchema,
    status: TerminalStatusSchema,
    exitCode: z.number().int().optional(),
    seq: z.number().int().min(0),
  })
  .strict();
export type TerminalsReadOutput = z.infer<typeof TerminalsReadOutputSchema>;

export const TerminalsResizeInputSchema = z
  .object({
    terminalId: IdSchema,
    cols: z.number().int().min(LIMITS.minCols).max(LIMITS.maxCols),
    rows: z.number().int().min(LIMITS.minRows).max(LIMITS.maxRows),
  })
  .strict();
export type TerminalsResizeInput = z.infer<typeof TerminalsResizeInputSchema>;

export const TerminalsResizeOutputSchema = z
  .object({
    terminal: TerminalSchema,
  })
  .strict();
export type TerminalsResizeOutput = z.infer<typeof TerminalsResizeOutputSchema>;

export const TerminalsSignalInputSchema = z
  .object({
    terminalId: IdSchema,
    signal: TerminalSignalSchema,
  })
  .strict();
export type TerminalsSignalInput = z.infer<typeof TerminalsSignalInputSchema>;

export const TerminalsSignalOutputSchema = z
  .object({
    terminalId: IdSchema,
    signaled: z.boolean(),
  })
  .strict();
export type TerminalsSignalOutput = z.infer<typeof TerminalsSignalOutputSchema>;

export const TerminalsCloseInputSchema = z
  .object({
    terminalId: IdSchema,
    force: z.boolean().optional(),
  })
  .strict();
export type TerminalsCloseInput = z.infer<typeof TerminalsCloseInputSchema>;

export const TerminalsCloseOutputSchema = z
  .object({
    terminalId: IdSchema,
    closed: z.boolean(),
  })
  .strict();
export type TerminalsCloseOutput = z.infer<typeof TerminalsCloseOutputSchema>;

export const TOOL_NAMES = [
  "terminals_list",
  "terminals_create",
  "terminals_write",
  "terminals_read",
  "terminals_resize",
  "terminals_signal",
  "terminals_close",
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

export const TOOLS = {
  terminals_list: {
    input: TerminalsListInputSchema,
    output: TerminalsListOutputSchema,
  },
  terminals_create: {
    input: TerminalsCreateInputSchema,
    output: TerminalsCreateOutputSchema,
  },
  terminals_write: {
    input: TerminalsWriteInputSchema,
    output: TerminalsWriteOutputSchema,
  },
  terminals_read: {
    input: TerminalsReadInputSchema,
    output: TerminalsReadOutputSchema,
  },
  terminals_resize: {
    input: TerminalsResizeInputSchema,
    output: TerminalsResizeOutputSchema,
  },
  terminals_signal: {
    input: TerminalsSignalInputSchema,
    output: TerminalsSignalOutputSchema,
  },
  terminals_close: {
    input: TerminalsCloseInputSchema,
    output: TerminalsCloseOutputSchema,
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
    TerminalStatus: toDef(TerminalStatusSchema),
    WriteEncoding: toDef(WriteEncodingSchema),
    TerminalSignal: toDef(TerminalSignalSchema),
    CursorPosition: toDef(CursorPositionSchema),
    Terminal: toDef(TerminalSchema),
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
    title: "dev.leostera.mcp/terminals (draft)",
    description:
      "JSON Schema definitions for the dev.leostera.mcp/terminals MCP server protocol.",
    $defs: defs,
  };
}
