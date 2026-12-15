/**
 * Executable schema for the `dev.leostera.mcp/computer-use` MCP server protocol (draft).
 *
 * Single source of truth for runtime validation, TypeScript types, and the
 * generated JSON Schema 2020-12 bundle (`computer-use.schema.json`).
 */
import { z } from "zod";

export const EXTENSION_ID = "dev.leostera.mcp/computer-use" as const;
export const PROTOCOL_ID = EXTENSION_ID;
export const PROTOCOL_REVISION = "draft" as const;
export const SCHEMA_ID =
  "https://mcp.leostera.dev/computer-use/draft/computer-use.schema.json" as const;

export const LIMITS = {
  maxSteps: 32,
  maxInputFields: 8,
  maxElementsDefault: 200,
  maxElementsMax: 2_000,
  maxTextLength: 10_000,
  maxQueryLength: 256,
  maxHotkeyKeys: 6,
  maxSudoArgv: 64,
} as const;

export const TimestampSchema = z.iso.datetime();
export const MetaSchema = z.record(z.string(), z.unknown());

// ─── Capabilities & geometry ────────────────────────────────────────────────

export const PlatformSchema = z.enum(["macos", "linux", "windows", "web"]);
export type Platform = z.infer<typeof PlatformSchema>;

export const PermissionStatusSchema = z.enum([
  "granted",
  "denied",
  "prompt",
  "unavailable",
]);
export type PermissionStatus = z.infer<typeof PermissionStatusSchema>;

export const ActionKindSchema = z.enum([
  "click",
  "double_click",
  "right_click",
  "type_text",
  "set_value",
  "press_key",
  "hotkey",
  "scroll",
  "drag",
  "invoke_menu",
  "launch_app",
  "bring_to_front",
  "set_window_frame",
]);
export type ActionKind = z.infer<typeof ActionKindSchema>;

export const ProtocolCapabilitiesSchema = z
  .object({
    platform: PlatformSchema,
    backgroundExecution: z.boolean(),
    accessibility: z.boolean(),
    screenCapture: z.boolean(),
    inputSideChannel: z.boolean(),
    sudoSideChannel: z.boolean().optional(),
    maxSteps: z.number().int().min(1).max(LIMITS.maxSteps).optional(),
    supportedActions: z.array(ActionKindSchema).min(1),
  })
  .strict();
export type ProtocolCapabilities = z.infer<typeof ProtocolCapabilitiesSchema>;

export const RectSchema = z
  .object({
    x: z.number(),
    y: z.number(),
    width: z.number().min(0),
    height: z.number().min(0),
  })
  .strict();
export type Rect = z.infer<typeof RectSchema>;

export const PointSchema = z
  .object({
    x: z.number(),
    y: z.number(),
  })
  .strict();
export type Point = z.infer<typeof PointSchema>;

export const ImagePayloadSchema = z
  .object({
    mimeType: z.enum(["image/png", "image/jpeg", "image/webp"]),
    dataBase64: z.string().min(1),
    width: z.number().int().min(1),
    height: z.number().int().min(1),
  })
  .strict();
export type ImagePayload = z.infer<typeof ImagePayloadSchema>;

// ─── Apps, windows, and accessibility elements ──────────────────────────────

export const AppInfoSchema = z
  .object({
    pid: z.number().int().min(1),
    name: z.string().min(1),
    bundleId: z.string().min(1).optional(),
    active: z.boolean(),
    windowsCount: z.number().int().min(0).optional(),
  })
  .strict();
export type AppInfo = z.infer<typeof AppInfoSchema>;

export const WindowInfoSchema = z
  .object({
    pid: z.number().int().min(1),
    windowId: z.number().int().min(0),
    title: z.string(),
    appName: z.string().min(1),
    bounds: RectSchema.optional(),
    focused: z.boolean(),
    minimized: z.boolean().optional(),
  })
  .strict();
export type WindowInfo = z.infer<typeof WindowInfoSchema>;

export const ElementTokenSchema = z
  .string()
  .min(3)
  .max(128)
  .regex(/^[A-Za-z0-9_.-]+:[0-9]+$/, "must match <snapshotId>:<index>");

export const ElementSchema = z
  .object({
    token: ElementTokenSchema,
    role: z.string().min(1),
    name: z.string().optional(),
    value: z.string().optional(),
    bounds: RectSchema.optional(),
    enabled: z.boolean(),
    focused: z.boolean().optional(),
    redacted: z.boolean().optional(),
  })
  .strict();
export type Element = z.infer<typeof ElementSchema>;

export const ElementTargetSchema = z.union([
  z.object({ elementToken: ElementTokenSchema }).strict(),
  z
    .object({
      role: z.string().min(1),
      name: z.string().min(1).optional(),
      index: z.number().int().min(0).optional(),
    })
    .strict(),
  PointSchema,
]);
export type ElementTarget = z.infer<typeof ElementTargetSchema>;

// ─── Typed UI actions (no approval-bypass fields permitted) ─────────────────

export const ComputerActionSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("click"),
      pid: z.number().int().min(1).optional(),
      windowId: z.number().int().min(0).optional(),
      target: ElementTargetSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("double_click"),
      pid: z.number().int().min(1).optional(),
      windowId: z.number().int().min(0).optional(),
      target: ElementTargetSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("right_click"),
      pid: z.number().int().min(1).optional(),
      windowId: z.number().int().min(0).optional(),
      target: ElementTargetSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("type_text"),
      pid: z.number().int().min(1).optional(),
      windowId: z.number().int().min(0).optional(),
      target: ElementTargetSchema.optional(),
      text: z.string().min(1).max(LIMITS.maxTextLength),
    })
    .strict(),
  z
    .object({
      kind: z.literal("set_value"),
      pid: z.number().int().min(1).optional(),
      windowId: z.number().int().min(0).optional(),
      target: ElementTargetSchema,
      value: z.string().max(LIMITS.maxTextLength),
    })
    .strict(),
  z
    .object({
      kind: z.literal("press_key"),
      pid: z.number().int().min(1).optional(),
      windowId: z.number().int().min(0).optional(),
      key: z.string().min(1).max(64),
    })
    .strict(),
  z
    .object({
      kind: z.literal("hotkey"),
      pid: z.number().int().min(1).optional(),
      windowId: z.number().int().min(0).optional(),
      keys: z.array(z.string().min(1).max(32)).min(1).max(LIMITS.maxHotkeyKeys),
    })
    .strict(),
  z
    .object({
      kind: z.literal("scroll"),
      pid: z.number().int().min(1).optional(),
      windowId: z.number().int().min(0).optional(),
      target: ElementTargetSchema.optional(),
      deltaX: z.number().optional(),
      deltaY: z.number(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("drag"),
      pid: z.number().int().min(1).optional(),
      windowId: z.number().int().min(0).optional(),
      from: ElementTargetSchema,
      to: ElementTargetSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("invoke_menu"),
      pid: z.number().int().min(1),
      path: z.array(z.string().min(1)).min(1).max(8),
    })
    .strict(),
  z
    .object({
      kind: z.literal("launch_app"),
      app: z.string().min(1).max(256),
    })
    .strict(),
  z
    .object({
      kind: z.literal("bring_to_front"),
      pid: z.number().int().min(1),
      windowId: z.number().int().min(0).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("set_window_frame"),
      pid: z.number().int().min(1),
      windowId: z.number().int().min(0),
      frame: RectSchema,
    })
    .strict(),
]);
export type ComputerAction = z.infer<typeof ComputerActionSchema>;

export const GateDecisionSchema = z.enum(["allowed", "approved", "declined", "timed_out"]);
export type GateDecision = z.infer<typeof GateDecisionSchema>;

// ─── Out-of-band zero-secret input request ──────────────────────────────────

export const SecretFieldKindSchema = z.enum([
  "username",
  "email",
  "password",
  "code",
  "text",
]);
export type SecretFieldKind = z.infer<typeof SecretFieldKindSchema>;

export const RequestedInputFieldSchema = z
  .object({
    kind: SecretFieldKindSchema,
    label: z.string().min(1).max(128).optional(),
  })
  .strict();
export type RequestedInputField = z.infer<typeof RequestedInputFieldSchema>;

export const InputTargetSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("gui"),
      pid: z.number().int().min(1),
      windowId: z.number().int().min(0),
      fields: z.array(RequestedInputFieldSchema).min(1).max(LIMITS.maxInputFields),
      submit: z.string().min(1).max(128).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("sudo"),
      argv: z
        .array(z.string().min(1).max(4096))
        .min(1)
        .max(LIMITS.maxSudoArgv),
    })
    .strict()
    .superRefine((val, ctx) => {
      if (!val.argv[0]?.startsWith("/")) {
        ctx.addIssue({
          code: "custom",
          path: ["argv", 0],
          message: "sudo argv[0] must be an absolute executable path",
        });
      }
    }),
]);
export type InputTarget = z.infer<typeof InputTargetSchema>;

// ─── Errors ─────────────────────────────────────────────────────────────────

export const ErrorRetrySchema = z.enum(["never", "afterBackoff", "immediately"]);
export type ErrorRetry = z.infer<typeof ErrorRetrySchema>;

export const ErrorCodeSchema = z.enum([
  "invalid_argument",
  "permission_denied",
  "screen_locked",
  "unknown_app",
  "unknown_window",
  "stale_snapshot",
  "element_not_found",
  "gate_declined",
  "gate_timeout",
  "target_changed",
  "origin_unverifiable",
  "screenshot_withheld",
  "unsupported_action",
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

export const ComputerCapabilitiesInputSchema = z.object({}).strict();
export const ComputerCapabilitiesOutputSchema = z
  .object({
    capabilities: ProtocolCapabilitiesSchema,
    permissions: z
      .object({
        accessibility: PermissionStatusSchema,
        screenCapture: PermissionStatusSchema,
      })
      .strict(),
  })
  .strict();

export const ComputerListAppsInputSchema = z.object({}).strict();
export const ComputerListAppsOutputSchema = z
  .object({
    apps: z.array(AppInfoSchema),
  })
  .strict();

export const ComputerListWindowsInputSchema = z
  .object({
    pid: z.number().int().min(1).optional(),
    appName: z.string().min(1).max(256).optional(),
  })
  .strict();
export const ComputerListWindowsOutputSchema = z
  .object({
    windows: z.array(WindowInfoSchema),
  })
  .strict();

export const ComputerGetWindowStateInputSchema = z
  .object({
    pid: z.number().int().min(1),
    windowId: z.number().int().min(0),
    query: z.string().min(1).max(LIMITS.maxQueryLength).optional(),
    includeScreenshot: z.boolean().optional(),
    maxElements: z.number().int().min(1).max(LIMITS.maxElementsMax).optional(),
  })
  .strict();

export const ComputerGetWindowStateOutputSchema = z
  .object({
    snapshotId: z.string().min(1).max(64),
    pid: z.number().int().min(1),
    windowId: z.number().int().min(0),
    title: z.string(),
    appName: z.string().min(1),
    origin: z.string().min(1).optional(),
    elements: z.array(ElementSchema),
    screenshot: ImagePayloadSchema.optional(),
    screenshotWithheld: z.boolean().optional(),
  })
  .strict();

export const ComputerScreenshotInputSchema = z
  .object({
    displayId: z.number().int().min(0).optional(),
    region: RectSchema.optional(),
  })
  .strict();

export const ComputerScreenshotOutputSchema = z
  .object({
    screenshot: ImagePayloadSchema,
  })
  .strict();

export const ComputerActInputSchema = z
  .object({
    action: ComputerActionSchema,
    /**
     * Set to true to force human confirmation even if the server's risk
     * classifier would otherwise allow the action. Passing false does NOT
     * bypass the server's safety gate.
     */
    confirm: z.boolean().optional(),
  })
  .strict();

export const ComputerActOutputSchema = z
  .object({
    applied: z.boolean(),
    gateDecision: GateDecisionSchema,
    summary: z.string().min(1),
  })
  .strict();

export const ComputerStepSchema = z
  .object({
    action: ComputerActionSchema,
    confirm: z.boolean().optional(),
  })
  .strict();

export const ComputerRunStepsInputSchema = z
  .object({
    pid: z.number().int().min(1).optional(),
    windowId: z.number().int().min(0).optional(),
    steps: z.array(ComputerStepSchema).min(1).max(LIMITS.maxSteps),
    observe: z
      .object({
        query: z.string().min(1).max(LIMITS.maxQueryLength).optional(),
        includeScreenshot: z.boolean().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const ComputerRunStepsOutputSchema = z
  .object({
    completedSteps: z.number().int().min(0),
    results: z.array(ComputerActOutputSchema),
    stoppedReason: ErrorCodeSchema.optional(),
    observation: ComputerGetWindowStateOutputSchema.optional(),
  })
  .strict();

export const ComputerRequestInputInputSchema = z
  .object({
    target: InputTargetSchema,
    reason: z.string().min(1).max(512).optional(),
  })
  .strict();

/**
 * Receipt ONLY — never contains secret field values or privileged command stdout.
 */
export const ComputerRequestInputOutputSchema = z
  .object({
    filled: z.boolean(),
    fieldsFilled: z.array(z.string().min(1)).optional(),
    submitted: z.boolean().optional(),
    exitCode: z.number().int().optional(),
    reason: z.string().min(1).optional(),
  })
  .strict();

export const TOOL_NAMES = [
  "computer_capabilities",
  "computer_list_apps",
  "computer_list_windows",
  "computer_get_window_state",
  "computer_screenshot",
  "computer_act",
  "computer_run_steps",
  "computer_request_input",
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

export const TOOLS = {
  computer_capabilities: {
    input: ComputerCapabilitiesInputSchema,
    output: ComputerCapabilitiesOutputSchema,
  },
  computer_list_apps: {
    input: ComputerListAppsInputSchema,
    output: ComputerListAppsOutputSchema,
  },
  computer_list_windows: {
    input: ComputerListWindowsInputSchema,
    output: ComputerListWindowsOutputSchema,
  },
  computer_get_window_state: {
    input: ComputerGetWindowStateInputSchema,
    output: ComputerGetWindowStateOutputSchema,
  },
  computer_screenshot: {
    input: ComputerScreenshotInputSchema,
    output: ComputerScreenshotOutputSchema,
  },
  computer_act: {
    input: ComputerActInputSchema,
    output: ComputerActOutputSchema,
  },
  computer_run_steps: {
    input: ComputerRunStepsInputSchema,
    output: ComputerRunStepsOutputSchema,
  },
  computer_request_input: {
    input: ComputerRequestInputInputSchema,
    output: ComputerRequestInputOutputSchema,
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
    Platform: toDef(PlatformSchema),
    PermissionStatus: toDef(PermissionStatusSchema),
    ActionKind: toDef(ActionKindSchema),
    ProtocolCapabilities: toDef(ProtocolCapabilitiesSchema),
    Rect: toDef(RectSchema),
    Point: toDef(PointSchema),
    ImagePayload: toDef(ImagePayloadSchema),
    AppInfo: toDef(AppInfoSchema),
    WindowInfo: toDef(WindowInfoSchema),
    Element: toDef(ElementSchema),
    ElementTarget: toDef(ElementTargetSchema),
    ComputerAction: toDef(ComputerActionSchema),
    GateDecision: toDef(GateDecisionSchema),
    SecretFieldKind: toDef(SecretFieldKindSchema),
    RequestedInputField: toDef(RequestedInputFieldSchema),
    InputTarget: toDef(InputTargetSchema),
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
    title: "dev.leostera.mcp/computer-use (draft)",
    description:
      "JSON Schema definitions for the dev.leostera.mcp/computer-use MCP server protocol.",
    $defs: defs,
  };
}
