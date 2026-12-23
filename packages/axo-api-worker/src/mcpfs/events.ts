import { z } from "zod";
import type { MessageOrigin } from "@axo/protocol";
import { addColumns } from "../schema";
import { MCP_EVENTS_ERROR_CODES, McpfsTransportError, type McpfsEventOccurrence } from "./client";

/**
 * MCP Events (RFD0105, SEP-3415 `io.modelcontextprotocol/events` Beta):
 * Standard Webhooks multi-signature verification (`whsec_<base64>` + `v1,<base64>`),
 * SEP-3415 control & occurrence envelopes, bounded idempotency dedup,
 * per-agent event subscriptions with in-memory write-through caching,
 * and durable wake prompt formatting.
 */

export const MCPFS_CORE_EVENT_NAMES = [
  "upstream.event",
  "resource.changed",
  "server.changed",
  "elicitation.requested",
  "elicitation.resolved",
  "workspace.changed",
] as const;
export type McpfsCoreEventName = (typeof MCPFS_CORE_EVENT_NAMES)[number];

export const MCPFS_CORE_EVENT_NAME_SET = new Set<string>(MCPFS_CORE_EVENT_NAMES);

export const MCPFS_EVENT_TOPICS = [
  "upstream",
  "resources",
  "servers",
  "elicitations",
  "workspaces",
] as const;
export type McpfsEventTopic = (typeof MCPFS_EVENT_TOPICS)[number];

export const MCPFS_EVENT_DELIVERY_MODES = ["followUp", "steer"] as const;
export type McpfsEventDeliveryMode = (typeof MCPFS_EVENT_DELIVERY_MODES)[number];

export const MCP_EVENT_DISPLAY_META_KEY = "io.modelcontextprotocol/display" as const;

export const MCP_EVENT_DISPLAY_TONES = ["neutral", "info", "success", "warning", "danger"] as const;
export type McpEventDisplayTone = (typeof MCP_EVENT_DISPLAY_TONES)[number];

export const MCP_EVENT_DISPLAY_ICONS = [
  "mail",
  "bell",
  "check",
  "warning",
  "clock",
  "bolt",
  "doc",
  "folder",
  "message",
] as const;
export type McpEventDisplaySemanticIcon = (typeof MCP_EVENT_DISPLAY_ICONS)[number];

const MCP_EVENT_DISPLAY_TONE_SET = new Set<string>(MCP_EVENT_DISPLAY_TONES);
const MCP_EVENT_DISPLAY_ICON_SET = new Set<string>(MCP_EVENT_DISPLAY_ICONS);

export const MCP_EVENT_DISPLAY_LIMITS = {
  titleMaxLength: 120,
  detailMaxLength: 80,
  emojiMaxLength: 8,
  urlMaxLength: 512,
} as const;

export type McpfsEventDisplayMetadata = {
  title: string;
  detail?: string;
  tone?: McpEventDisplayTone;
  icon?: string;
  url?: string;
};

export const MCPFS_WEBHOOK_PATH_PREFIX = "/api/v1/webhooks/mcpfs";
export const MCP_WEBHOOK_RECEIVER_DOCUMENT = {
  receivers: [`${MCPFS_WEBHOOK_PATH_PREFIX}/`],
} as const;
export const MCPFS_WEBHOOK_MAX_BYTES = 256 * 1024;
export const MCPFS_WEBHOOK_TIMESTAMP_SKEW_SECONDS = 300;
export const MCPFS_WEBHOOK_SECRET_BYTES = 32;
export const MCPFS_WEBHOOK_DEDUP_MAX_ROWS = 2_000;
export const MCPFS_WEBHOOK_DEDUP_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MCPFS_MAX_AGENT_SUBSCRIPTIONS = 128;
export const MCPFS_EVENT_PAYLOAD_EXCERPT_BYTES = 4 * 1024;
export const MCPFS_SERVER_SYNC_DEBOUNCE_MS = 2_000;
export const MCPFS_EVENTS_NOTIFY_CLIENT_ID = "axo-mcpfs-events";

export const MCPFS_EVENT_TOOL_NAMES = new Set<string>([
  "mcpfs_events_subscribe",
  "mcpfs_events_unsubscribe",
  "mcpfs_events_list",
]);

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function topicForEventName(name: string): McpfsEventTopic | null {
  const lower = name.trim().toLowerCase();
  if (lower === "upstream.event" || lower.startsWith("upstream.")) return "upstream";
  if (lower === "resource.changed" || lower.startsWith("resource.") || lower.startsWith("resources.")) return "resources";
  if (lower === "server.changed" || lower.startsWith("server.") || lower.startsWith("servers.")) return "servers";
  if (
    lower === "elicitation.requested"
    || lower === "elicitation.resolved"
    || lower.startsWith("elicitation.")
    || lower.startsWith("elicitations.")
  ) {
    return "elicitations";
  }
  if (lower === "workspace.changed" || lower.startsWith("workspace.") || lower.startsWith("workspaces.")) return "workspaces";
  return null;
}

// ─── Strict Zod Schemas (SEP-3415 Envelopes & Agent Tool Inputs) ─────────────

export const mcpfsEventTopicSchema = z.enum(MCPFS_EVENT_TOPICS);
export const mcpfsEventDeliveryModeSchema = z.enum(MCPFS_EVENT_DELIVERY_MODES);

export const mcpEventsVerificationEnvelopeSchema = z.object({
  type: z.literal("verification"),
  challenge: z.string().min(1).max(512),
});

export type McpEventsVerificationEnvelope = z.infer<typeof mcpEventsVerificationEnvelopeSchema>;

export const mcpEventsGapEnvelopeSchema = z.object({
  type: z.literal("gap"),
  cursor: z.string().min(1).max(512).nullable().optional(),
  name: z.string().min(1).max(256).optional(),
  reason: z.string().max(512).optional(),
});

export type McpEventsGapEnvelope = z.infer<typeof mcpEventsGapEnvelopeSchema>;

export const mcpEventsTerminatedEnvelopeSchema = z.object({
  type: z.literal("terminated"),
  error: z.union([
    z.string().max(1024),
    z.object({
      code: z.number().int().optional(),
      message: z.string().max(1024).optional(),
      data: z.unknown().optional(),
    }).loose(),
  ]).nullable().optional(),
  reason: z.string().max(1024).optional(),
});

export type McpEventsTerminatedEnvelope = z.infer<typeof mcpEventsTerminatedEnvelopeSchema>;

export const mcpEventsOccurrenceSchema = z.object({
  eventId: z.string().min(1).max(256),
  name: z.string().min(1).max(256),
  timestamp: z.string().min(1).max(128),
  data: z.unknown().optional(),
  cursor: z.string().min(1).max(512).nullable().optional(),
  _meta: z.record(z.string(), z.unknown()).optional(),
});

const nonEmptyTrimmedString = (max: number) =>
  z.string().trim().min(1).max(max);

export const mcpfsEventsSubscribeInputSchema = z.object({
  agentId: z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/).optional(),
  events: z.array(nonEmptyTrimmedString(256)).min(1).max(16).optional(),
  topics: z.array(mcpfsEventTopicSchema).min(1).max(16).optional(),
  servers: z.array(nonEmptyTrimmedString(128)).min(1).max(32).optional(),
  eventTypes: z.array(nonEmptyTrimmedString(128)).min(1).max(32).optional(),
  uriPrefixes: z.array(nonEmptyTrimmedString(512)).min(1).max(32).optional(),
  deliveryMode: mcpfsEventDeliveryModeSchema.optional(),
  oneShot: z.boolean().optional(),
  label: nonEmptyTrimmedString(120).optional(),
}).strict();

export type McpfsEventsSubscribeInput = z.infer<typeof mcpfsEventsSubscribeInputSchema>;

export const mcpfsEventsUnsubscribeInputSchema = z.object({
  subscriptionId: z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/).optional(),
  agentId: z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/).optional(),
}).strict();

export type McpfsEventsUnsubscribeInput = z.infer<typeof mcpfsEventsUnsubscribeInputSchema>;

export const mcpfsEventsListInputSchema = z.object({
  agentId: z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/).optional(),
}).strict();

export type McpfsEventsListInput = z.infer<typeof mcpfsEventsListInputSchema>;

export const mcpfsWebhookHookIdSchema = z.string().regex(/^[A-Za-z0-9_-]{16,128}$/);

// ─── Subscription & Webhook Domain Types ─────────────────────────────────────

export type StoredRemoteEventSubscription = {
  subscriptionId: string;
  cursor: string | null;
  refreshBefore: string | null;
  active: boolean;
  lastError: string | null;
  updatedAt: number;
};

export type StoredRemoteEventSubscriptions = Record<string, StoredRemoteEventSubscription>;

export type McpfsWebhookSummary = {
  registered: boolean;
  activeCount: number;
  webhookId: string | null;
  subscriptions: Record<string, {
    subscriptionId: string;
    cursor: string | null;
    refreshBefore: string | null;
    active: boolean;
    lastError: string | null;
  }>;
};

export type StoredMcpfsEventSubscription = {
  id: string;
  agentId: string;
  hostId: string;
  sessionId: string;
  events: string[] | null;
  topics: McpfsEventTopic[];
  servers: string[] | null;
  eventTypes: string[] | null;
  uriPrefixes: string[] | null;
  deliveryMode: McpfsEventDeliveryMode;
  oneShot: boolean;
  label: string | null;
  createdAt: number;
  lastTriggeredAt: number | null;
  triggerCount: number;
};

export type WireMcpfsEventSubscription = {
  id: string;
  agentId: string;
  events?: string[];
  topics?: McpfsEventTopic[];
  servers?: string[];
  eventTypes?: string[];
  uriPrefixes?: string[];
  deliveryMode: McpfsEventDeliveryMode;
  oneShot: boolean;
  label?: string;
  createdAt: string;
  lastTriggeredAt: string | null;
  triggerCount: number;
};

export type McpfsWebhookStatus = "active" | "unsupported" | "pending";

export type McpfsWebhookHeaders = {
  webhookId: string | null;
  webhookTimestamp: string | null;
  webhookSignature: string | null;
  subscriptionId: string | null;
};

export type McpfsWebhookResult = {
  status: number;
  body: Record<string, unknown>;
};

export type McpfsEventWake = {
  subscriptionId: string;
  eventId: string;
  hostId: string;
  sessionId: string;
  deliveryMode: McpfsEventDeliveryMode;
  requestId: string;
  text: string;
  /** Concise LLM context without redundant `displayTitle=...` header keys for Axo Cloud. */
  cloudText?: string;
  /** First-class structured origin metadata persisted on Axo Cloud `pi/3` records. */
  origin?: Extract<MessageOrigin, { kind: "mcpfs_event" }>;
};

export type McpfsEventWakeOutcome = "delivered" | "queued" | "stale" | "offline" | "error";

export type McpfsCatchUpResult = {
  supported: boolean;
  fetched: number;
  processed: number;
  delivered: number;
  cursors: Record<string, string | null>;
};

export type McpEventsErrorClassification = {
  kind:
    | "method_not_found"
    | "invalid_params"
    | "unknown_event"
    | "subscription_not_found"
    | "delivery_failed"
    | "cursor_expired"
    | "limit_exceeded"
    | "other";
  summary: string;
};

export function classifyMcpEventsError(code: number): McpEventsErrorClassification {
  switch (code) {
    case MCP_EVENTS_ERROR_CODES.METHOD_NOT_FOUND:
      return { kind: "method_not_found", summary: "MCP Events method not supported (-32601)" };
    case MCP_EVENTS_ERROR_CODES.INVALID_PARAMS:
      return { kind: "invalid_params", summary: "Invalid MCP Events parameters (-32602)" };
    case MCP_EVENTS_ERROR_CODES.UNKNOWN_EVENT:
      return { kind: "unknown_event", summary: "Unknown MCP event name (-32023)" };
    case MCP_EVENTS_ERROR_CODES.SUBSCRIPTION_NOT_FOUND:
      return { kind: "subscription_not_found", summary: "MCP event subscription not found (-32024)" };
    case MCP_EVENTS_ERROR_CODES.DELIVERY_FAILED:
      return { kind: "delivery_failed", summary: "Webhook delivery or verification failed (-32025)" };
    case MCP_EVENTS_ERROR_CODES.CURSOR_EXPIRED:
      return { kind: "cursor_expired", summary: "MCP event cursor expired or invalid (-32026)" };
    case MCP_EVENTS_ERROR_CODES.LIMIT_EXCEEDED:
      return { kind: "limit_exceeded", summary: "MCP event subscription limit exceeded (-32027)" };
    default:
      return { kind: "other", summary: `MCP Events error (${code})` };
  }
}

export function isEventsUnsupportedError(error: unknown): boolean {
  if (!(error instanceof McpfsTransportError)) return false;
  if (error.code === MCP_EVENTS_ERROR_CODES.METHOD_NOT_FOUND) return true;
  return error.httpStatus === 404 || error.httpStatus === 405 || error.httpStatus === 501;
}

export function parseRemoteSubscriptions(json: string | null): StoredRemoteEventSubscriptions {
  if (!json) return {};
  try {
    const parsed: unknown = JSON.parse(json);
    if (!isRecord(parsed)) return {};
    const result: StoredRemoteEventSubscriptions = {};
    for (const [name, value] of Object.entries(parsed)) {
      if (!isRecord(value) || typeof value.subscriptionId !== "string" || !value.subscriptionId) continue;
      result[name] = {
        subscriptionId: value.subscriptionId,
        cursor: typeof value.cursor === "string" && value.cursor.length > 0 ? value.cursor : null,
        refreshBefore: typeof value.refreshBefore === "string" && value.refreshBefore.length > 0 ? value.refreshBefore : null,
        active: value.active !== false,
        lastError: typeof value.lastError === "string" && value.lastError.length > 0 ? value.lastError : null,
        updatedAt: typeof value.updatedAt === "number" && Number.isFinite(value.updatedAt) ? value.updatedAt : 0,
      };
    }
    return result;
  } catch {
    return {};
  }
}

export function findRemoteSubscriptionById(
  subscriptionsJson: string | null,
  rawHeader: string | null,
): { eventName: string; subscription: StoredRemoteEventSubscription } | null {
  const candidate = rawHeader?.trim() ?? "";
  if (!candidate) return null;
  const subs = parseRemoteSubscriptions(subscriptionsJson);
  let matched: { eventName: string; subscription: StoredRemoteEventSubscription } | null = null;
  for (const [eventName, subscription] of Object.entries(subs)) {
    if (constantTimeEqual(subscription.subscriptionId, candidate)) {
      matched = { eventName, subscription };
    }
  }
  return matched;
}

export function safeEventErrorText(text: string): string {
  return text.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim().slice(0, 512);
}

export function extractSafeTerminatedError(envelope: McpEventsTerminatedEnvelope): string {
  if (typeof envelope.error === "string" && envelope.error.trim().length > 0) {
    return safeEventErrorText(envelope.error);
  }
  if (isRecord(envelope.error)) {
    const code = typeof envelope.error.code === "number" ? `(${envelope.error.code}) ` : "";
    const message = typeof envelope.error.message === "string" ? envelope.error.message.trim() : "";
    if (message) return safeEventErrorText(`${code}${message}`);
    if (code) return safeEventErrorText(`Subscription terminated ${code.trim()}`);
  }
  if (typeof envelope.reason === "string" && envelope.reason.trim().length > 0) {
    return safeEventErrorText(envelope.reason);
  }
  return "Subscription terminated by mcpfs";
}

// ─── Crypto & Standard Webhooks Signing Helpers ──────────────────────────────

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) {
    out += byte.toString(16).padStart(2, "0");
  }
  return out;
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

function toBase64Url(bytes: Uint8Array): string {
  return toBase64(bytes).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/**
 * Decodes a Standard Webhooks secret (`whsec_<base64>`) into its raw HMAC key bytes.
 * Returns `null` if the prefix is missing, base64 is malformed, or the decoded key is empty.
 */
export function decodeWebhookSecretKey(secret: string): Uint8Array<ArrayBuffer> | null {
  if (!secret.startsWith("whsec_")) return null;
  const b64 = secret.slice(6);
  if (!b64 || b64.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
    return null;
  }
  try {
    const binary = atob(b64);
    if (binary.length === 0) return null;
    const bytes = new Uint8Array(new ArrayBuffer(binary.length));
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

export function constantTimeEqual(left: string, right: string): boolean {
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  let difference = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    difference |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return difference === 0;
}

/** Generates a Standard Webhooks signing secret: `"whsec_" + base64(32 random bytes)`. */
export function generateWebhookSecret(): string {
  return `whsec_${toBase64(crypto.getRandomValues(new Uint8Array(MCPFS_WEBHOOK_SECRET_BYTES)))}`;
}

export function generateWebhookHookId(): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(24)));
}

export function generateEventSubscriptionId(): string {
  return `sub_evt_${toHex(crypto.getRandomValues(new Uint8Array(12)))}`;
}

/**
 * Computes Standard Webhooks `v1,<base64>` signature:
 * `HMAC-SHA256(base64Decode(secret.slice(6)), "${webhookId}.${timestamp}.${rawBody}")`.
 */
export async function signStandardWebhook(
  secret: string,
  webhookId: string,
  timestamp: string,
  rawBody: string,
): Promise<string> {
  const keyBytes = decodeWebhookSecretKey(secret);
  if (!keyBytes) {
    throw new Error("Invalid Standard Webhooks secret: expected whsec_<base64>");
  }
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const payload = encoder.encode(`${webhookId}.${timestamp}.${rawBody}`);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, payload));
  return `v1,${toBase64(mac)}`;
}

/**
 * Constant-time Standard Webhooks verification of space-delimited `webhook-signature` tokens.
 * Supports multi-signature headers (`"v1,<sig1> v1,<sig2>"`) for secret rotation grace windows,
 * matching ANY `v1,<base64>` token against the expected HMAC-SHA256 digest.
 */
export async function verifyStandardWebhookSignature(
  secret: string,
  webhookId: string,
  timestamp: string,
  rawBody: string,
  headerValue: string,
): Promise<boolean> {
  if (!decodeWebhookSecretKey(secret)) return false;
  const trimmed = headerValue.trim();
  if (!trimmed) return false;

  const expected = await signStandardWebhook(secret, webhookId, timestamp, rawBody);
  const tokens = trimmed.split(/\s+/);
  let matched = false;
  for (const token of tokens) {
    if (!token.startsWith("v1,") || token.length <= 3) continue;
    if (constantTimeEqual(expected, token)) {
      matched = true;
    }
  }
  return matched;
}

/**
 * Deterministic idempotency key for `agents_prompt`:
 * `"mcpfs-evt:<subId>:<eventId>"` when valid for `^[A-Za-z0-9_.:-]{8,128}$`,
 * falling back to a bounded SHA-256 suffix when an upstream event ID is oversized or contains non-token chars.
 */
export async function mcpfsEventRequestId(subscriptionId: string, eventId: string): Promise<string> {
  const direct = `mcpfs-evt:${subscriptionId}:${eventId}`;
  if (/^[A-Za-z0-9_.:-]{8,128}$/.test(direct)) return direct;
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", encoder.encode(`mcpfs-evt\0${subscriptionId}\0${eventId}`)),
  );
  const safeSub = subscriptionId.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 48);
  return `mcpfs-evt:${safeSub}:${toHex(digest.subarray(0, 16))}`;
}

// ─── Occurrence Field Extraction, Matching & Prompt Formatting ───────────────

export type ExtractedOccurrenceFields = {
  topic: McpfsEventTopic | null;
  server: string | null;
  eventType: string | null;
  resourceUri: string | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/** Cleanly extracts filterable routing fields (`topic`, `server`, `eventType`, `resourceUri`) from `name` + `data`. */
export function extractOccurrenceFields(occurrence: McpfsEventOccurrence): ExtractedOccurrenceFields {
  const dataObj = isRecord(occurrence.data) ? occurrence.data : null;
  const nestedEvent = dataObj && isRecord(dataObj.event) ? dataObj.event : null;
  const nestedResource = dataObj && isRecord(dataObj.resource) ? dataObj.resource : null;

  const topic = topicForEventName(occurrence.name);
  const server =
    asNonEmptyString(dataObj?.server)
    ?? asNonEmptyString(dataObj?.serverName)
    ?? (occurrence.name === "server.changed" ? asNonEmptyString(dataObj?.name) : null)
    ?? asNonEmptyString(nestedEvent?.server)
    ?? null;

  const eventType =
    asNonEmptyString(dataObj?.eventType)
    ?? asNonEmptyString(dataObj?.type)
    ?? asNonEmptyString(nestedEvent?.eventType)
    ?? asNonEmptyString(nestedEvent?.type)
    ?? null;

  const resourceUri =
    asNonEmptyString(dataObj?.resourceUri)
    ?? asNonEmptyString(dataObj?.uri)
    ?? asNonEmptyString(dataObj?.resource)
    ?? asNonEmptyString(nestedResource?.uri)
    ?? asNonEmptyString(nestedEvent?.resourceUri)
    ?? asNonEmptyString(nestedEvent?.uri)
    ?? null;

  return { topic, server, eventType, resourceUri };
}

export function matchesMcpfsEvent(
  subscription: Pick<StoredMcpfsEventSubscription, "events" | "topics" | "servers" | "eventTypes" | "uriPrefixes">,
  occurrence: McpfsEventOccurrence,
): boolean {
  const fields = extractOccurrenceFields(occurrence);
  const lowerName = occurrence.name.trim().toLowerCase();

  if (subscription.events && subscription.events.length > 0) {
    if (!subscription.events.some((allowed) => allowed.toLowerCase() === lowerName)) {
      return false;
    }
  }

  if (subscription.topics.length > 0) {
    if (!fields.topic || !subscription.topics.some((allowed) => allowed === fields.topic)) {
      return false;
    }
  }

  if (subscription.servers && subscription.servers.length > 0) {
    const server = fields.server?.toLowerCase() ?? "";
    if (!server || !subscription.servers.some((allowed) => allowed.toLowerCase() === server)) {
      return false;
    }
  }

  if (subscription.eventTypes && subscription.eventTypes.length > 0) {
    const allowedEventTypes = subscription.eventTypes;
    const candidates = [fields.eventType, occurrence.name]
      .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
      .map((value) => value.trim());
    if (candidates.length === 0 || !candidates.some((candidate) => allowedEventTypes.includes(candidate))) {
      return false;
    }
  }

  if (subscription.uriPrefixes && subscription.uriPrefixes.length > 0) {
    const uri = fields.resourceUri ?? "";
    if (!uri || !subscription.uriPrefixes.some((prefix) => uri.startsWith(prefix))) {
      return false;
    }
  }

  return true;
}

function collapseInline(text: string): string {
  return text
    .replace(/[\r\n\t\u2028\u2029]+/g, " ")
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function sliceSafeCodeUnits(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  let end = maxLength;
  const last = text.charCodeAt(end - 1);
  // Avoid cutting a UTF-16 surrogate pair in half.
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return text.slice(0, Math.max(0, end)).trimEnd();
}

function sanitizeDisplayText(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string") return null;
  const cleaned = sliceSafeCodeUnits(collapseInline(value), maxLength);
  return cleaned.length > 0 ? cleaned : null;
}

function sanitizeDisplayIcon(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const cleaned = collapseInline(value);
  if (!cleaned) return null;
  const lower = cleaned.toLowerCase();
  if (MCP_EVENT_DISPLAY_ICON_SET.has(lower)) return lower;
  if (
    cleaned.length <= MCP_EVENT_DISPLAY_LIMITS.emojiMaxLength
    && !/\s/.test(cleaned)
    && !/[A-Za-z0-9<>"'`\\|=[\]]/.test(cleaned)
    && /\p{Extended_Pictographic}/u.test(cleaned)
  ) {
    return cleaned;
  }
  return null;
}

function sanitizeDisplayUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MCP_EVENT_DISPLAY_LIMITS.urlMaxLength) return null;
  if (/[\u0000-\u0020\u007f-\u009f\u2028\u2029]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" || !parsed.hostname) return null;
    const normalized = parsed.toString();
    return normalized.length <= MCP_EVENT_DISPLAY_LIMITS.urlMaxLength ? normalized : null;
  } catch {
    return null;
  }
}

/**
 * Parses and strictly sanitizes SEP-3415 `EventOccurrence._meta["io.modelcontextprotocol/display"]`
 * (RFD0106). Returns `null` when absent or missing a valid non-empty `title`.
 */
export function parseMcpEventDisplayMetadata(meta: unknown): McpfsEventDisplayMetadata | null {
  if (!isRecord(meta)) return null;
  const raw = meta[MCP_EVENT_DISPLAY_META_KEY];
  if (!isRecord(raw)) return null;

  const title = sanitizeDisplayText(raw.title, MCP_EVENT_DISPLAY_LIMITS.titleMaxLength);
  if (!title) return null;

  const detail = sanitizeDisplayText(raw.detail, MCP_EVENT_DISPLAY_LIMITS.detailMaxLength);
  const rawTone = typeof raw.tone === "string" ? raw.tone.trim().toLowerCase() : "";
  const tone = MCP_EVENT_DISPLAY_TONE_SET.has(rawTone)
    ? (rawTone as McpEventDisplayTone)
    : undefined;
  const icon = sanitizeDisplayIcon(raw.icon);
  const url = sanitizeDisplayUrl(raw.url);

  return {
    title,
    ...(detail ? { detail } : {}),
    ...(tone ? { tone } : {}),
    ...(icon ? { icon } : {}),
    ...(url ? { url } : {}),
  };
}

/**
 * Escapes `%` and `|` inside single-line `key=value | key=value` header values so untrusted
 * server text can never inject sibling metadata keys or break header framing.
 */
export function encodeHeaderMetaValue(value: string): string {
  return collapseInline(value).replaceAll("%", "%25").replaceAll("|", "%7C");
}

/** UTF-8 byte-bounded JSON excerpt that never splits multi-byte code points. */
export function boundedJsonExcerpt(value: unknown, maxBytes = MCPFS_EVENT_PAYLOAD_EXCERPT_BYTES): string {
  let raw: string;
  try {
    raw = JSON.stringify(value, null, 2) ?? "null";
  } catch {
    raw = String(value);
  }
  const bytes = encoder.encode(raw);
  if (bytes.byteLength <= maxBytes) return raw;
  const marker = "\n... [truncated]";
  const markerBytes = encoder.encode(marker).byteLength;
  let end = Math.max(0, maxBytes - markerBytes);
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return decoder.decode(bytes.subarray(0, end)) + marker;
}

function boundedOriginPayload(value: unknown, maxBytes = MCPFS_EVENT_PAYLOAD_EXCERPT_BYTES): unknown {
  if (value === undefined) return undefined;
  try {
    const raw = JSON.stringify(value);
    if (raw === undefined) return undefined;
    if (encoder.encode(raw).byteLength > maxBytes) return undefined;
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/** Builds first-class structured `MessageOrigin` metadata for an incoming SEP-3415 mcpfs event. */
export function buildMcpfsEventOrigin(
  occurrence: McpfsEventOccurrence,
  subscription: Pick<StoredMcpfsEventSubscription, "id" | "label">,
): Extract<MessageOrigin, { kind: "mcpfs_event" }> {
  const fields = extractOccurrenceFields(occurrence);
  const display = parseMcpEventDisplayMetadata(occurrence._meta);
  const eventName = sliceSafeCodeUnits(collapseInline(occurrence.name), 160) || "event";
  const server = fields.server ? sliceSafeCodeUnits(collapseInline(fields.server), 120) : undefined;
  const eventType = fields.eventType ? sliceSafeCodeUnits(collapseInline(fields.eventType), 160) : undefined;
  const eventId = occurrence.eventId ? sliceSafeCodeUnits(collapseInline(occurrence.eventId), 256) : undefined;
  const cursor = occurrence.cursor ? sliceSafeCodeUnits(collapseInline(occurrence.cursor), 256) : undefined;
  const label = subscription.label ? sliceSafeCodeUnits(collapseInline(subscription.label), 160) : undefined;
  const resourceUri = fields.resourceUri ? sliceSafeCodeUnits(collapseInline(fields.resourceUri), 512) : undefined;
  const subscriptionId = subscription.id ? sliceSafeCodeUnits(collapseInline(subscription.id), 128) : undefined;
  const timestamp = occurrence.timestamp ? sliceSafeCodeUnits(collapseInline(occurrence.timestamp), 64) : undefined;
  const payload = boundedOriginPayload(occurrence.data);
  return {
    kind: "mcpfs_event",
    ...(server ? { server } : {}),
    eventName,
    ...(eventType ? { eventType } : {}),
    ...(eventId ? { eventId } : {}),
    ...(cursor ? { cursor } : {}),
    ...(label ? { label } : {}),
    ...(resourceUri ? { resourceUri } : {}),
    ...(subscriptionId ? { subscriptionId } : {}),
    ...(timestamp ? { timestamp } : {}),
    ...(display ? { display } : {}),
    ...(payload !== undefined ? { payload } : {}),
  };
}

export function formatMcpfsEventPrompt(
  occurrence: McpfsEventOccurrence,
  subscription: Pick<StoredMcpfsEventSubscription, "id" | "label">,
  options?: { includeDisplayHeader?: boolean },
): string {
  const fields = extractOccurrenceFields(occurrence);
  const serverLabel = fields.server ? ` (${collapseInline(fields.server).replace(/[[\]()]/g, "")})` : "";
  const lines: string[] = [
    `[mcpfs event: ${collapseInline(occurrence.name).replace(/[[\]]/g, "")}${serverLabel}]`,
  ];
  const meta: string[] = [
    `id=${encodeHeaderMetaValue(occurrence.eventId)}`,
    `sub=${encodeHeaderMetaValue(subscription.id)}`,
  ];
  if (occurrence.cursor) {
    meta.push(`cursor=${encodeHeaderMetaValue(occurrence.cursor)}`);
  }
  if (subscription.label) meta.push(`label=${encodeHeaderMetaValue(subscription.label)}`);
  if (fields.eventType && fields.eventType !== occurrence.name) {
    meta.push(`eventType=${encodeHeaderMetaValue(fields.eventType)}`);
  }
  if (fields.resourceUri) {
    meta.push(`uri=${encodeHeaderMetaValue(sliceSafeCodeUnits(collapseInline(fields.resourceUri), 512))}`);
  }
  if (options?.includeDisplayHeader !== false) {
    const display = parseMcpEventDisplayMetadata(occurrence._meta);
    if (display) {
      meta.push(`displayTitle=${encodeHeaderMetaValue(display.title)}`);
      if (display.detail) meta.push(`displayDetail=${encodeHeaderMetaValue(display.detail)}`);
      if (display.tone) meta.push(`displayTone=${display.tone}`);
      if (display.icon) meta.push(`displayIcon=${encodeHeaderMetaValue(display.icon)}`);
      if (display.url) meta.push(`displayUrl=${encodeHeaderMetaValue(display.url)}`);
    }
  }
  meta.push(`timestamp=${encodeHeaderMetaValue(occurrence.timestamp)}`);
  lines.push(meta.join(" | "));
  if (occurrence.data !== undefined) {
    lines.push("```json");
    lines.push(boundedJsonExcerpt(occurrence.data, MCPFS_EVENT_PAYLOAD_EXCERPT_BYTES));
    lines.push("```");
  }
  return lines.join("\n");
}

export function formatWireSubscription(
  sub: StoredMcpfsEventSubscription,
  agentIdOverride?: string,
): WireMcpfsEventSubscription {
  return {
    id: sub.id,
    agentId: agentIdOverride ?? sub.agentId,
    ...(sub.events ? { events: [...sub.events] } : {}),
    ...(sub.topics.length > 0 ? { topics: [...sub.topics] } : {}),
    ...(sub.servers ? { servers: [...sub.servers] } : {}),
    ...(sub.eventTypes ? { eventTypes: [...sub.eventTypes] } : {}),
    ...(sub.uriPrefixes ? { uriPrefixes: [...sub.uriPrefixes] } : {}),
    deliveryMode: sub.deliveryMode,
    oneShot: sub.oneShot,
    ...(sub.label ? { label: sub.label } : {}),
    createdAt: new Date(sub.createdAt).toISOString(),
    lastTriggeredAt: sub.lastTriggeredAt === null ? null : new Date(sub.lastTriggeredAt).toISOString(),
    triggerCount: sub.triggerCount,
  };
}

// ─── SQLite Stores (Write-Through Subscription Cache + Bounded Dedup Table) ──

type SubscriptionRow = {
  id: string;
  agent_id: string;
  host_id: string;
  session_id: string;
  events_json: string | null;
  topics_json: string;
  servers_json: string | null;
  event_types_json: string | null;
  uri_prefixes_json: string | null;
  delivery_mode: string;
  one_shot: number;
  label: string | null;
  created_at: number;
  last_triggered_at: number | null;
  trigger_count: number;
};

function rowToSubscription(row: SubscriptionRow): StoredMcpfsEventSubscription {
  const events = row.events_json ? parseStringArray(row.events_json) : null;
  const topics = parseStringArray(row.topics_json)
    .filter((t): t is McpfsEventTopic => (MCPFS_EVENT_TOPICS as readonly string[]).includes(t));
  const normalizedEvents = events && events.length > 0 ? events : null;
  return {
    id: row.id,
    agentId: row.agent_id,
    hostId: row.host_id,
    sessionId: row.session_id,
    events: normalizedEvents,
    topics: topics.length > 0 ? topics : normalizedEvents ? [] : [...MCPFS_EVENT_TOPICS],
    servers: row.servers_json ? parseStringArray(row.servers_json) : null,
    eventTypes: row.event_types_json ? parseStringArray(row.event_types_json) : null,
    uriPrefixes: row.uri_prefixes_json ? parseStringArray(row.uri_prefixes_json) : null,
    deliveryMode: row.delivery_mode === "steer" ? "steer" : "followUp",
    oneShot: row.one_shot !== 0,
    label: row.label,
    createdAt: row.created_at,
    lastTriggeredAt: row.last_triggered_at,
    triggerCount: row.trigger_count,
  };
}

function parseStringArray(json: string): string[] {
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string" && v.length > 0) : [];
  } catch {
    return [];
  }
}

function dedupeStrings(values: readonly string[] | undefined): string[] | null {
  if (!values || values.length === 0) return null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of values) {
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out.length > 0 ? out : null;
}

/**
 * Durable per-account agent event subscription table with an in-memory write-through cache
 * so warm webhook deliveries and idle periods perform zero SQLite reads.
 */
export class McpfsEventSubscriptionStore {
  private cache: Map<string, StoredMcpfsEventSubscription> | null = null;

  constructor(private readonly sql: SqlStorage) {
    sql.exec(`CREATE TABLE IF NOT EXISTS mcpfs_event_subscriptions (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      host_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      events_json TEXT,
      topics_json TEXT NOT NULL,
      servers_json TEXT,
      event_types_json TEXT,
      uri_prefixes_json TEXT,
      delivery_mode TEXT NOT NULL DEFAULT 'followUp',
      one_shot INTEGER NOT NULL DEFAULT 0,
      label TEXT,
      created_at REAL NOT NULL,
      last_triggered_at REAL,
      trigger_count INTEGER NOT NULL DEFAULT 0
    )`);
    addColumns(sql, "mcpfs_event_subscriptions", {
      events_json: "TEXT",
    });
    sql.exec(`CREATE INDEX IF NOT EXISTS mcpfs_event_subscriptions_by_agent
      ON mcpfs_event_subscriptions(host_id, session_id)`);
  }

  private ensureLoaded(): Map<string, StoredMcpfsEventSubscription> {
    if (this.cache) return this.cache;
    const rows = this.sql.exec<SubscriptionRow>(
      "SELECT * FROM mcpfs_event_subscriptions ORDER BY created_at ASC, id ASC",
    ).toArray();
    const map = new Map<string, StoredMcpfsEventSubscription>();
    for (const row of rows) {
      map.set(row.id, rowToSubscription(row));
    }
    this.cache = map;
    return map;
  }

  list(filter?: { hostId: string; sessionId: string }): StoredMcpfsEventSubscription[] {
    const map = this.ensureLoaded();
    const all = [...map.values()];
    if (!filter) return all;
    return all.filter((sub) => sub.hostId === filter.hostId && sub.sessionId === filter.sessionId);
  }

  matching(occurrence: McpfsEventOccurrence): StoredMcpfsEventSubscription[] {
    const map = this.ensureLoaded();
    if (map.size === 0) return [];
    const matched: StoredMcpfsEventSubscription[] = [];
    for (const sub of map.values()) {
      if (matchesMcpfsEvent(sub, occurrence)) matched.push(sub);
    }
    return matched;
  }

  create(input: {
    agentId: string;
    hostId: string;
    sessionId: string;
    events?: readonly string[];
    topics?: readonly McpfsEventTopic[];
    servers?: readonly string[];
    eventTypes?: readonly string[];
    uriPrefixes?: readonly string[];
    deliveryMode?: McpfsEventDeliveryMode;
    oneShot?: boolean;
    label?: string;
    now: number;
  }): StoredMcpfsEventSubscription {
    const map = this.ensureLoaded();
    if (map.size >= MCPFS_MAX_AGENT_SUBSCRIPTIONS) {
      throw new Error(`Account reached the maximum of ${MCPFS_MAX_AGENT_SUBSCRIPTIONS} mcpfs event subscriptions.`);
    }
    const events = dedupeStrings(input.events);
    const requestedTopics = input.topics;
    const topics: McpfsEventTopic[] = requestedTopics && requestedTopics.length > 0
      ? MCPFS_EVENT_TOPICS.filter((topic) => requestedTopics.includes(topic))
      : events
        ? []
        : [...MCPFS_EVENT_TOPICS];
    const servers = dedupeStrings(input.servers);
    const eventTypes = dedupeStrings(input.eventTypes);
    const uriPrefixes = dedupeStrings(input.uriPrefixes);
    const deliveryMode: McpfsEventDeliveryMode = input.deliveryMode === "steer" ? "steer" : "followUp";
    const oneShot = input.oneShot === true;
    const label = input.label?.trim() ? input.label.trim().slice(0, 120) : null;

    const record: StoredMcpfsEventSubscription = {
      id: generateEventSubscriptionId(),
      agentId: input.agentId,
      hostId: input.hostId,
      sessionId: input.sessionId,
      events,
      topics,
      servers,
      eventTypes,
      uriPrefixes,
      deliveryMode,
      oneShot,
      label,
      createdAt: input.now,
      lastTriggeredAt: null,
      triggerCount: 0,
    };

    this.sql.exec(
      `INSERT INTO mcpfs_event_subscriptions (
        id, agent_id, host_id, session_id, events_json, topics_json, servers_json, event_types_json,
        uri_prefixes_json, delivery_mode, one_shot, label, created_at, last_triggered_at, trigger_count
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0)`,
      record.id,
      record.agentId,
      record.hostId,
      record.sessionId,
      record.events ? JSON.stringify(record.events) : null,
      JSON.stringify(record.topics),
      record.servers ? JSON.stringify(record.servers) : null,
      record.eventTypes ? JSON.stringify(record.eventTypes) : null,
      record.uriPrefixes ? JSON.stringify(record.uriPrefixes) : null,
      record.deliveryMode,
      record.oneShot ? 1 : 0,
      record.label,
      record.createdAt,
    );
    map.set(record.id, record);
    return record;
  }

  /** Marks a subscription triggered; deletes immediately if `oneShot` so concurrent events never double-fire. */
  recordTrigger(id: string, now: number): StoredMcpfsEventSubscription | null {
    const map = this.ensureLoaded();
    const existing = map.get(id);
    if (!existing) return null;
    if (existing.oneShot) {
      this.sql.exec("DELETE FROM mcpfs_event_subscriptions WHERE id = ?", id);
      map.delete(id);
      return { ...existing, lastTriggeredAt: now, triggerCount: existing.triggerCount + 1 };
    }
    const next: StoredMcpfsEventSubscription = {
      ...existing,
      lastTriggeredAt: now,
      triggerCount: existing.triggerCount + 1,
    };
    this.sql.exec(
      "UPDATE mcpfs_event_subscriptions SET last_triggered_at = ?, trigger_count = ? WHERE id = ?",
      next.lastTriggeredAt,
      next.triggerCount,
      id,
    );
    map.set(id, next);
    return next;
  }

  removeById(id: string): boolean {
    const map = this.ensureLoaded();
    if (!map.has(id)) return false;
    this.sql.exec("DELETE FROM mcpfs_event_subscriptions WHERE id = ?", id);
    map.delete(id);
    return true;
  }

  remove(filter: { subscriptionId?: string; hostId?: string; sessionId?: string }): { removed: number; ids: string[] } {
    const map = this.ensureLoaded();
    if (filter.subscriptionId) {
      const existing = map.get(filter.subscriptionId);
      if (!existing) return { removed: 0, ids: [] };
      if (filter.hostId && filter.sessionId && (existing.hostId !== filter.hostId || existing.sessionId !== filter.sessionId)) {
        return { removed: 0, ids: [] };
      }
      this.sql.exec("DELETE FROM mcpfs_event_subscriptions WHERE id = ?", existing.id);
      map.delete(existing.id);
      return { removed: 1, ids: [existing.id] };
    }
    if (filter.hostId && filter.sessionId) {
      const ids: string[] = [];
      for (const sub of map.values()) {
        if (sub.hostId === filter.hostId && sub.sessionId === filter.sessionId) {
          ids.push(sub.id);
        }
      }
      if (ids.length === 0) return { removed: 0, ids: [] };
      this.sql.exec(
        "DELETE FROM mcpfs_event_subscriptions WHERE host_id = ? AND session_id = ?",
        filter.hostId,
        filter.sessionId,
      );
      for (const id of ids) map.delete(id);
      return { removed: ids.length, ids };
    }
    return { removed: 0, ids: [] };
  }

  removeForHost(hostId: string): number {
    const map = this.ensureLoaded();
    const ids = [...map.values()].filter((sub) => sub.hostId === hostId).map((sub) => sub.id);
    if (ids.length === 0) return 0;
    this.sql.exec("DELETE FROM mcpfs_event_subscriptions WHERE host_id = ?", hostId);
    for (const id of ids) map.delete(id);
    return ids.length;
  }

  clearAll(): void {
    this.sql.exec("DELETE FROM mcpfs_event_subscriptions");
    this.cache = new Map();
  }
}

/**
 * Bounded SQLite deduplication ring for SEP-3415 `eventId` values (shared across webhook and `events/poll`).
 * Prunes entries older than 7 days and caps table size at 2,000 rows.
 */
export class McpfsEventDedupStore {
  private estimatedRows: number | null = null;
  private lastTtlPruneAt = 0;

  constructor(private readonly sql: SqlStorage) {
    sql.exec(`CREATE TABLE IF NOT EXISTS mcpfs_event_dedup (
      event_id TEXT PRIMARY KEY,
      received_at REAL NOT NULL
    )`);
    sql.exec(`CREATE INDEX IF NOT EXISTS mcpfs_event_dedup_received_at
      ON mcpfs_event_dedup(received_at)`);
  }

  /**
   * Attempts to claim `eventId`. Returns `true` if this is the first time seeing `eventId`,
   * or `false` if it was already processed within the retention window.
   */
  claim(eventId: string, now: number): boolean {
    if (this.lastTtlPruneAt === 0 || now - this.lastTtlPruneAt >= 60_000 || now < this.lastTtlPruneAt) {
      const deleted = this.sql.exec(
        "DELETE FROM mcpfs_event_dedup WHERE received_at < ?",
        now - MCPFS_WEBHOOK_DEDUP_TTL_MS,
      ).rowsWritten;
      this.lastTtlPruneAt = now;
      if (this.estimatedRows !== null && deleted > 0) {
        this.estimatedRows = Math.max(0, this.estimatedRows - deleted);
      }
    }

    const exists = this.sql.exec<{ event_id: string }>(
      "SELECT event_id FROM mcpfs_event_dedup WHERE event_id = ? LIMIT 1",
      eventId,
    ).toArray().length > 0;
    if (exists) return false;

    this.sql.exec(
      "INSERT OR IGNORE INTO mcpfs_event_dedup (event_id, received_at) VALUES (?, ?)",
      eventId,
      now,
    );

    const nextCount = this.estimatedRows === null
      ? this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM mcpfs_event_dedup").one().n
      : this.estimatedRows + 1;
    this.estimatedRows = nextCount;

    if (nextCount > MCPFS_WEBHOOK_DEDUP_MAX_ROWS) {
      this.sql.exec(
        `DELETE FROM mcpfs_event_dedup WHERE event_id IN (
          SELECT event_id FROM mcpfs_event_dedup ORDER BY received_at DESC, event_id DESC LIMIT -1 OFFSET ?
        )`,
        MCPFS_WEBHOOK_DEDUP_MAX_ROWS,
      );
      this.estimatedRows = MCPFS_WEBHOOK_DEDUP_MAX_ROWS;
    }
    return true;
  }

  clear(): void {
    this.sql.exec("DELETE FROM mcpfs_event_dedup");
    this.estimatedRows = 0;
    this.lastTtlPruneAt = 0;
  }
}

// ─── Shared Tool Definitions (Axo Cloud & Account Fleet MCP) ─────────────────

const AGENT_ID_SCHEMA = {
  type: "string",
  minLength: 1,
  maxLength: 128,
  pattern: "^[A-Za-z0-9_.:-]+$",
};

export function mcpfsEventToolDefinitions(mode: "cloud" | "fleet"): Array<{
  name: "mcpfs_events_subscribe" | "mcpfs_events_unsubscribe" | "mcpfs_events_list";
  description: string;
  inputSchema: Record<string, unknown>;
}> {
  const isCloud = mode === "cloud";
  return [
    {
      name: "mcpfs_events_subscribe",
      description: isCloud
        ? "Subscribe an agent to live SEP-3415 mcpfs events (upstream.event, resource.changed, server.changed, elicitation.requested, elicitation.resolved, workspace.changed) so it wakes up automatically via followUp or steer. Defaults agentId to the current Axo Cloud session when omitted, and ensures the account's mcpfs webhook subscriptions are active."
        : "Subscribe an agent (<host>:<sessionId>) to live SEP-3415 mcpfs events (upstream.event, resource.changed, server.changed, elicitation.requested, elicitation.resolved, workspace.changed) so it wakes up automatically via followUp or steer. Requires explicit agentId (<host>:<sessionId>) and ensures the account's mcpfs webhook subscriptions are active.",
      inputSchema: {
        type: "object",
        properties: {
          agentId: {
            ...AGENT_ID_SCHEMA,
            description: isCloud
              ? "Target agent ID (<host>:<sessionId>). Defaults to the calling Cloud session when omitted."
              : "Target agent ID (<host>:<sessionId>) to wake when matching events arrive.",
          },
          events: {
            type: "array",
            minItems: 1,
            maxItems: 16,
            items: { type: "string", minLength: 1, maxLength: 256 },
            description: 'Optional SEP-3415 event names to match (e.g. ["upstream.event", "resource.changed", "server.changed", "elicitation.requested", "elicitation.resolved", "workspace.changed"]).',
          },
          topics: {
            type: "array",
            minItems: 1,
            maxItems: 16,
            items: { type: "string", enum: [...MCPFS_EVENT_TOPICS] },
            description: 'Event topic aliases to match (default when neither events nor topics is set: ["upstream", "resources", "servers", "elicitations", "workspaces"]).',
          },
          servers: {
            type: "array",
            minItems: 1,
            maxItems: 32,
            items: { type: "string", minLength: 1, maxLength: 128 },
            description: 'Optional list of mcpfs server names to filter on (e.g. ["clankmail", "linear"]).',
          },
          eventTypes: {
            type: "array",
            minItems: 1,
            maxItems: 32,
            items: { type: "string", minLength: 1, maxLength: 128 },
            description: 'Optional list of event types to filter on (e.g. ["message.received", "server.changed"]).',
          },
          uriPrefixes: {
            type: "array",
            minItems: 1,
            maxItems: 32,
            items: { type: "string", minLength: 1, maxLength: 512 },
            description: 'Optional list of resource URI prefixes to filter on (e.g. ["clankmail://inbox/"]).',
          },
          deliveryMode: {
            type: "string",
            enum: [...MCPFS_EVENT_DELIVERY_MODES],
            description: 'How to wake the target agent when an event matches (default: "followUp").',
          },
          oneShot: {
            type: "boolean",
            description: "When true, automatically remove this subscription after the first matching event (default: false).",
          },
          label: {
            type: "string",
            minLength: 1,
            maxLength: 120,
            description: "Optional human-readable label for this subscription.",
          },
        },
        ...(isCloud ? {} : { required: ["agentId"] }),
        additionalProperties: false,
      },
    },
    {
      name: "mcpfs_events_unsubscribe",
      description: "Remove one mcpfs event subscription by subscriptionId, or remove all mcpfs event subscriptions for an agentId (<host>:<sessionId>).",
      inputSchema: {
        type: "object",
        properties: {
          subscriptionId: {
            ...AGENT_ID_SCHEMA,
            description: "Subscription ID (sub_evt_...) returned by mcpfs_events_subscribe.",
          },
          agentId: {
            ...AGENT_ID_SCHEMA,
            description: "Remove all subscriptions targeting this agent (<host>:<sessionId>), or scope subscriptionId removal to this agent.",
          },
        },
        additionalProperties: false,
      },
    },
    {
      name: "mcpfs_events_list",
      description: "List active mcpfs event subscriptions for this account, optionally filtered by agentId (<host>:<sessionId>).",
      inputSchema: {
        type: "object",
        properties: {
          agentId: {
            ...AGENT_ID_SCHEMA,
            description: "Optional agent ID (<host>:<sessionId>) filter.",
          },
        },
        additionalProperties: false,
      },
    },
  ];
}
