import { z } from "zod";
import { hostIdSchema, hostRefSchema, sessionIdSchema } from "./v1.ts";

/**
 * Elicitations (RFD0029): an agent asks the person, and only the person answers. axod owns each
 * one. HostDO keeps pending requests and a separate read-only history for signed-in people.
 */
export const ELICITATION_METHODS = {
  /** `axod mcp` → axod, on `axod.sock`: asks, and waits for the outcome. */
  request: "axo.elicitation.request",
  /** A person's answer: client → ClientDO → HostDO → axod. */
  resolve: "axo.elicitation.resolve",
  /** axod → HostDO → clients: a card is needed. */
  requested: "axo.elicitation.requested",
  /** axod → HostDO → clients: it is settled; dismiss the card. */
  resolved: "axo.elicitation.resolved",
} as const;

export const ELICITATION_LIMITS = {
  messageChars: 1_000,
  /** Pending at once on one Mac; more are refused until one settles. */
  pendingPerHost: 32,
  /** Default timeout. Agent questions can opt out with timeoutMs: 0. */
  timeoutMs: 5 * 60_000,
  /** Standard MCP form-mode limits. */
  maxFormProperties: 16,
  maxFormStringChars: 2_000,
  maxFormArrayItems: 64,
  /** Standard MCP URL-mode limit. */
  maxUrlChars: 2_048,
} as const;

export const ELICITATION_ERRORS = {
  /** An input answer that is missing, did not open, or does not fit its fields; it still waits. */
  badInput: -32014,
  /** Not signed by its device for this answer; it still waits. */
  badSignature: -32015,
  /** From a device the person has not allowed at that Mac, or signed before it was (RFD0077); it still waits. */
  unknownDevice: -32016,
  /** Answered already, expired, or never asked. */
  notPending: -32011,
  /** Only a person answers: a Mac's own credential, or anything else, cannot. */
  notAPerson: -32012,
  /** On `axod.sock`, only axod's own tools ask as a tool. */
  notATool: -32013,
} as const;

/**
 * Values sealed to a Mac's input key (RFD0029, the side channel for input): HPKE base mode with
 * DHKEM(P-256, HKDF-SHA256), HKDF-SHA256 and AES-256-GCM. The plaintext is
 * `{ "values": { "<field id>": "<value>" } }`, bound by `aad` to the request and the address shown.
 */
export const INPUT_SEAL = {
  info: "axo-ask-input/v1",
  aad: (requestId: string, origin: string | undefined) => `${requestId}\n${origin ?? ""}`,
  /** Fields one request asks for at most, and characters in one value. */
  maxFields: 8,
  maxChars: 1_000,
} as const;

/** What a field is for: the form gives it the matching autofill hint and entry. */
export const inputFieldKindSchema = z.enum(["username", "email", "password", "code", "text"]);
export type InputFieldKind = z.infer<typeof inputFieldKindSchema>;

/** Where an input request's values go, all of it the Mac's own reading of the window. */
export const inputRequestSchema = z.object({
  app: z.string().min(1).max(200),
  window: z.string().max(500),
  /** The page's origin, from the browser itself; absent outside a browser. */
  origin: z.string().min(1).max(500).optional(),
  fields: z.array(z.object({ id: z.string().regex(/^f[0-9]$/), label: z.string().max(200), kind: inputFieldKindSchema }).strict()).min(1).max(INPUT_SEAL.maxFields),
  submit: z.string().min(1).max(200).optional(),
  /** The host's input key, supplied through the authenticated account route: base64 P-256. */
  key: z.base64().length(88),
}).strict();
export type InputRequest = z.infer<typeof inputRequestSchema>;

export const sealedSchema = z.object({
  enc: z.base64().length(88),
  ciphertext: z.base64().min(4).max(16_384),
}).strict();
export type Sealed = z.infer<typeof sealedSchema>;

/**
 * Legacy answer proof accepted while installed 0.73 clients update (RFD0079).
 * It grants no authority: the authenticated account route authorizes the human client.
 */
export const deviceProofSchema = z.object({
  key: z.base64().length(88),
  name: z.string().min(1).max(80),
  signature: z.base64().length(88),
}).strict();
export type DeviceProof = z.infer<typeof deviceProofSchema>;

/** Validates an MCP URL-mode target URL: strict https:// with host and no embedded credentials. */
export function isValidElicitationUrl(raw: string): boolean {
  const url = raw.trim();
  if (!url || url.length > ELICITATION_LIMITS.maxUrlChars) return false;
  if (/[\u0000-\u0020\u007f-\u009f]/.test(url)) return false;
  if (!url.startsWith("https://")) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && parsed.hostname.length > 0 && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

export const elicitationUrlSchema = z.string().min(1).max(ELICITATION_LIMITS.maxUrlChars).refine(isValidElicitationUrl, "url must be an https:// URL without credentials");

const enumOptionObjectSchema = z.object({
  const: z.string(),
  title: z.string().optional(),
});

export const mcpFormPropertySchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("string"),
    title: z.string().optional(),
    description: z.string().optional(),
    minLength: z.number().int().nonnegative().optional(),
    maxLength: z.number().int().nonnegative().optional(),
    format: z.enum(["email", "uri", "date", "date-time"]).optional(),
    default: z.string().optional(),
    enum: z.array(z.string()).min(1).optional(),
    enumNames: z.array(z.string()).optional(),
    oneOf: z.array(enumOptionObjectSchema).min(1).optional(),
  }),
  z.object({
    type: z.literal("number"),
    title: z.string().optional(),
    description: z.string().optional(),
    minimum: z.number().finite().optional(),
    maximum: z.number().finite().optional(),
    default: z.number().finite().optional(),
  }),
  z.object({
    type: z.literal("integer"),
    title: z.string().optional(),
    description: z.string().optional(),
    minimum: z.number().int().optional(),
    maximum: z.number().int().optional(),
    default: z.number().int().optional(),
  }),
  z.object({
    type: z.literal("boolean"),
    title: z.string().optional(),
    description: z.string().optional(),
    default: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("array"),
    title: z.string().optional(),
    description: z.string().optional(),
    minItems: z.number().int().nonnegative().optional(),
    maxItems: z.number().int().nonnegative().optional(),
    default: z.array(z.string()).optional(),
    items: z.union([
      z.object({ type: z.literal("string").optional(), enum: z.array(z.string()).min(1) }),
      z.object({ anyOf: z.array(enumOptionObjectSchema).min(1) }),
    ]),
  }),
]);
export type McpFormProperty = z.infer<typeof mcpFormPropertySchema>;

export const mcpRequestedSchema = z.object({
  $schema: z.string().optional(),
  type: z.literal("object"),
  properties: z.record(z.string().min(1).max(64), mcpFormPropertySchema).refine(
    (props) => Object.keys(props).length >= 1 && Object.keys(props).length <= ELICITATION_LIMITS.maxFormProperties,
    `requestedSchema.properties must have 1 to ${ELICITATION_LIMITS.maxFormProperties} fields`,
  ),
  required: z.array(z.string()).optional(),
}).superRefine((schema, ctx) => {
  for (const name of schema.required ?? []) {
    if (!(name in schema.properties)) {
      ctx.addIssue({ code: "custom", message: `required names unknown property ${name}` });
    }
  }
});
export type McpRequestedSchema = z.infer<typeof mcpRequestedSchema>;

export const formRequestSchema = z.object({
  requestedSchema: mcpRequestedSchema,
}).strict();
export type FormRequest = z.infer<typeof formRequestSchema>;

export const urlRequestSchema = z.object({
  url: elicitationUrlSchema,
}).strict();
export type UrlRequest = z.infer<typeof urlRequestSchema>;

export const elicitationPrimitiveValueSchema = z.union([
  z.string().max(ELICITATION_LIMITS.maxFormStringChars),
  z.number().finite(),
  z.boolean(),
  z.array(z.string().max(ELICITATION_LIMITS.maxFormStringChars)).max(ELICITATION_LIMITS.maxFormArrayItems),
]);
export type ElicitationPrimitiveValue = z.infer<typeof elicitationPrimitiveValueSchema>;

export const elicitationContentSchema = z.record(
  z.string().min(1).max(64),
  elicitationPrimitiveValueSchema,
);
export type ElicitationContent = z.infer<typeof elicitationContentSchema>;

/** What the person is asked: yes or no, a structured MCP form, an out-of-band MCP URL, or sealed values. */
export const elicitationTitleSchema = z.string().trim().min(1).max(60).regex(/^[^\u0000-\u001f\u007f-\u009f]+$/u);

export const elicitationSchema = z.object({
  id: z.uuid(),
  sessionId: sessionIdSchema,
  kind: z.enum(["confirm", "input", "form", "url"]),
  /**
   * Who asks: the agent, in its own words, or Axo's computer-use gate, describing what it is
   * about to do. axod lets only its own `axod mcp` ask as a tool. Absent from an older axod.
   */
  askedBy: z.enum(["agent", "computerUse"]).default("agent"),
  /** Short display heading; complete approval scope remains in message. */
  title: elicitationTitleSchema.optional(),
  message: z.string().min(1).max(ELICITATION_LIMITS.messageChars),
  /** For `input`: the fields, where they go, and the key to seal them to. */
  input: inputRequestSchema.optional(),
  /** For `form`: standard MCP flat JSON Schema (`requestedSchema`). */
  form: formRequestSchema.optional(),
  /** For `url`: standard MCP out-of-band `https://` URL. */
  url: urlRequestSchema.optional(),
  /** Unix milliseconds. */
  createdAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
}).strict();
export type Elicitation = z.infer<typeof elicitationSchema>;

/** What a person may answer. */
export const elicitationAnswerSchema = z.enum(["accept", "decline"]);
export type ElicitationAnswer = z.infer<typeof elicitationAnswerSchema>;
/** How one ends: the person's answer, or `cancel` when nobody answered in time or the asker left. */
export const elicitationOutcomeSchema = z.enum(["accept", "decline", "cancel"]);
export type ElicitationOutcome = z.infer<typeof elicitationOutcomeSchema>;

export const elicitationResolvedSchema = z.object({
  id: z.uuid(),
  sessionId: sessionIdSchema,
  action: elicitationOutcomeSchema,
}).strict();
export type ElicitationResolved = z.infer<typeof elicitationResolvedSchema>;

/** A person's read-only history, separate from live requests and transcript records. */
export const ELICITATION_HISTORY_METHOD = "axo.client.elicitations.history";
const before = z.number().int().positive().optional();
export const elicitationHistoryRequestSchema = z.object({
  hostId: hostIdSchema, sessionId: sessionIdSchema, before,
}).strict();
export const elicitationHistoryEntrySchema = z.object({
  question: elicitationSchema.pick({
    id: true, sessionId: true, kind: true, message: true, title: true,
    askedBy: true, form: true, createdAt: true,
  }),
  action: elicitationOutcomeSchema,
  content: elicitationContentSchema.optional(),
  /** The transcript position when the host asked. Cursor zero precedes the first record. */
  epoch: z.number().int().positive(),
  cursor: z.number().int().nonnegative(),
  answeredAt: z.number().int().nonnegative(),
}).strict();
/** Oldest first within a page. Pass the opaque before token to read the preceding page. */
export const elicitationHistorySchema = z.object({
  entries: z.array(elicitationHistoryEntrySchema), before,
}).strict();
export type ElicitationHistoryRequest = z.infer<typeof elicitationHistoryRequestSchema>;
export type ElicitationHistoryEntry = z.infer<typeof elicitationHistoryEntrySchema>;
export type ElicitationHistory = z.infer<typeof elicitationHistorySchema>;

/** A client's answer, to its ClientDO. */
export const clientElicitationResolveParamsSchema = z.object({
  hostId: hostIdSchema,
  elicitationId: z.uuid(),
  action: elicitationAnswerSchema,
  /** An accepted input request's values, sealed to the Mac: the cloud never reads them. */
  sealed: sealedSchema.optional(),
  /** Standard MCP form-mode accepted field values. */
  content: elicitationContentSchema.optional(),
  device: deviceProofSchema.optional(),
}).strict();
/** The answer as HostDO hands it to the Mac. */
export const hostElicitationResolveParamsSchema = z.object({
  target: hostRefSchema,
  elicitationId: z.uuid(),
  action: elicitationAnswerSchema,
  sealed: sealedSchema.optional(),
  content: elicitationContentSchema.optional(),
  device: deviceProofSchema.optional(),
}).strict();
export const elicitationResolveResultSchema = z.object({ resolved: z.literal(true) }).strict();

/** What ClientDO sends its client: the Mac a card belongs to, and the card or its end. */
export const clientElicitationRequestedParamsSchema = z.object({ hostId: hostIdSchema, elicitation: elicitationSchema }).strict();
export const clientElicitationResolvedParamsSchema = elicitationResolvedSchema.extend({ hostId: hostIdSchema }).strict();
