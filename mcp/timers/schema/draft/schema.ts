/**
 * Executable schema for the `dev.leostera.mcp/timers` MCP server protocol (draft).
 *
 * Single source of truth for runtime validation, TypeScript types, and the
 * generated JSON Schema 2020-12 bundle (`timers.schema.json`).
 */
import { z } from "zod";

export const EXTENSION_ID = "dev.leostera.mcp/timers" as const;
export const PROTOCOL_ID = EXTENSION_ID;
export const PROTOCOL_REVISION = "draft" as const;
export const SCHEMA_ID =
  "https://mcp.leostera.dev/timers/draft/timers.schema.json" as const;

export const LIMITS = {
  idMinLength: 1,
  idMaxLength: 128,
  keyMinLength: 8,
  keyMaxLength: 128,
  textMinLength: 1,
  textMaxLength: 100_000,
  minDelayMs: 1,
  minIntervalMs: 1_000,
  maxDelayMsDefault: 30 * 24 * 60 * 60 * 1000,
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

export const KeySchema = z
  .string()
  .min(LIMITS.keyMinLength)
  .max(LIMITS.keyMaxLength)
  .regex(ID_REGEX, "must match ^[A-Za-z0-9_.:-]+$");

export const TimestampSchema = z.iso.datetime();

export const MetaSchema = z.record(z.string(), z.unknown());

// ─── Profile metadata / optional capability declaration ─────────────────────

export const TimerDeliverySchema = z.enum(["followUp", "steer", "prompt"]);
export type TimerDelivery = z.infer<typeof TimerDeliverySchema>;

export const TimerKindSchema = z.enum(["after", "interval"]);
export type TimerKind = z.infer<typeof TimerKindSchema>;

export const TimerStatusSchema = z.enum([
  "scheduled",
  "firing",
  "completed",
  "cancelled",
  "stopped",
]);
export type TimerStatus = z.infer<typeof TimerStatusSchema>;

export const ProtocolCapabilitiesSchema = z
  .object({
    durable: z.boolean(),
    minDelayMs: z.number().int().min(1).optional(),
    maxDelayMs: z.number().int().min(1).optional(),
    minIntervalMs: z.number().int().min(1).optional(),
    maxTimersPerOwner: z.number().int().min(1).optional(),
    deliveries: z.array(TimerDeliverySchema).min(1).optional(),
  })
  .strict();
export type ProtocolCapabilities = z.infer<typeof ProtocolCapabilitiesSchema>;

// ─── Core domain types ──────────────────────────────────────────────────────

/**
 * Metadata view of a timer. Intentionally omits `text` so listing active timers
 * does not leak private or sensitive prompt payloads across logs or observers.
 */
export const TimerSchema = z
  .object({
    id: IdSchema,
    kind: TimerKindSchema,
    status: TimerStatusSchema,
    target: IdSchema,
    delivery: TimerDeliverySchema,
    delayMs: z.number().int().min(1).optional(),
    intervalMs: z.number().int().min(1).optional(),
    maxFirings: z.number().int().min(1).optional(),
    firedCount: z.number().int().min(0),
    createdAt: TimestampSchema,
    nextFireAt: TimestampSchema.optional(),
    lastFiredAt: TimestampSchema.optional(),
    retiredAt: TimestampSchema.optional(),
    durable: z.boolean(),
    metadata: MetaSchema.optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.kind === "after" && val.delayMs === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["delayMs"],
        message: "delayMs is required when kind is 'after'",
      });
    }
    if (val.kind === "interval" && val.intervalMs === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["intervalMs"],
        message: "intervalMs is required when kind is 'interval'",
      });
    }
  });
export type Timer = z.infer<typeof TimerSchema>;

// ─── Errors ─────────────────────────────────────────────────────────────────

export const ErrorRetrySchema = z.enum(["never", "afterBackoff", "immediately"]);
export type ErrorRetry = z.infer<typeof ErrorRetrySchema>;

export const ErrorCodeSchema = z.enum([
  "invalid_argument",
  "invalid_delay",
  "invalid_interval",
  "quota_exceeded",
  "unknown_timer",
  "target_unavailable",
  "unauthorized",
  "idempotency_conflict",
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

export const TimersCreateAfterInputSchema = z
  .object({
    text: z.string().min(LIMITS.textMinLength).max(LIMITS.textMaxLength),
    delayMs: z.number().int().min(LIMITS.minDelayMs),
    target: IdSchema.optional(),
    delivery: TimerDeliverySchema.optional(),
    idempotencyKey: KeySchema.optional(),
    metadata: MetaSchema.optional(),
  })
  .strict();
export type TimersCreateAfterInput = z.infer<typeof TimersCreateAfterInputSchema>;

export const TimersCreateAfterOutputSchema = z
  .object({
    timer: TimerSchema,
  })
  .strict();
export type TimersCreateAfterOutput = z.infer<typeof TimersCreateAfterOutputSchema>;

export const TimersCreateIntervalInputSchema = z
  .object({
    text: z.string().min(LIMITS.textMinLength).max(LIMITS.textMaxLength),
    intervalMs: z.number().int().min(LIMITS.minIntervalMs),
    target: IdSchema.optional(),
    delivery: TimerDeliverySchema.optional(),
    maxFirings: z.number().int().min(1).optional(),
    idempotencyKey: KeySchema.optional(),
    metadata: MetaSchema.optional(),
  })
  .strict();
export type TimersCreateIntervalInput = z.infer<typeof TimersCreateIntervalInputSchema>;

export const TimersCreateIntervalOutputSchema = z
  .object({
    timer: TimerSchema,
  })
  .strict();
export type TimersCreateIntervalOutput = z.infer<typeof TimersCreateIntervalOutputSchema>;

export const TimersListInputSchema = z
  .object({
    target: IdSchema.optional(),
    includeRetired: z.boolean().optional(),
    cursor: z.string().min(1).max(512).optional(),
    limit: z.number().int().min(1).max(LIMITS.listLimitMax).optional(),
  })
  .strict();
export type TimersListInput = z.infer<typeof TimersListInputSchema>;

export const TimersListOutputSchema = z
  .object({
    timers: z.array(TimerSchema),
    nextCursor: z.string().min(1).optional(),
  })
  .strict();
export type TimersListOutput = z.infer<typeof TimersListOutputSchema>;

export const TimersGetInputSchema = z
  .object({
    timerId: IdSchema,
  })
  .strict();
export type TimersGetInput = z.infer<typeof TimersGetInputSchema>;

export const TimersGetOutputSchema = z
  .object({
    timer: TimerSchema,
  })
  .strict();
export type TimersGetOutput = z.infer<typeof TimersGetOutputSchema>;

export const TimersCancelInputSchema = z
  .object({
    timerId: IdSchema,
  })
  .strict();
export type TimersCancelInput = z.infer<typeof TimersCancelInputSchema>;

export const TimersCancelOutputSchema = z
  .object({
    timerId: IdSchema,
    cancelled: z.boolean(),
    retired: z.boolean(),
  })
  .strict();
export type TimersCancelOutput = z.infer<typeof TimersCancelOutputSchema>;

export const TOOL_NAMES = [
  "timers_create_after",
  "timers_create_interval",
  "timers_list",
  "timers_get",
  "timers_cancel",
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

export const TOOLS = {
  timers_create_after: {
    input: TimersCreateAfterInputSchema,
    output: TimersCreateAfterOutputSchema,
  },
  timers_create_interval: {
    input: TimersCreateIntervalInputSchema,
    output: TimersCreateIntervalOutputSchema,
  },
  timers_list: {
    input: TimersListInputSchema,
    output: TimersListOutputSchema,
  },
  timers_get: {
    input: TimersGetInputSchema,
    output: TimersGetOutputSchema,
  },
  timers_cancel: {
    input: TimersCancelInputSchema,
    output: TimersCancelOutputSchema,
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
    TimerDelivery: toDef(TimerDeliverySchema),
    TimerKind: toDef(TimerKindSchema),
    TimerStatus: toDef(TimerStatusSchema),
    Timer: toDef(TimerSchema),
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
    title: "dev.leostera.mcp/timers (draft)",
    description:
      "JSON Schema definitions for the dev.leostera.mcp/timers MCP server protocol.",
    $defs: defs,
  };
}
