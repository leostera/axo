import { z } from "zod";

/**
 * MCP Events (RFD0105): signed `mcpfs` webhooks, bounded idempotency dedup,
 * per-agent event subscriptions with in-memory write-through caching, and
 * durable wake prompt formatting.
 */

export const MCPFS_EVENT_TOPICS = ["upstream", "resources", "servers", "elicitations"] as const;
export type McpfsEventTopic = (typeof MCPFS_EVENT_TOPICS)[number];

export const MCPFS_EVENT_DELIVERY_MODES = ["followUp", "steer"] as const;
export type McpfsEventDeliveryMode = (typeof MCPFS_EVENT_DELIVERY_MODES)[number];

export const MCPFS_WEBHOOK_PATH_PREFIX = "/api/v1/webhooks/mcpfs";
export const MCPFS_WEBHOOK_MAX_BYTES = 256 * 1024;
export const MCPFS_WEBHOOK_TIMESTAMP_SKEW_SECONDS = 300;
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

// ─── Strict Zod Schemas ──────────────────────────────────────────────────────

export const mcpfsEventTopicSchema = z.enum(MCPFS_EVENT_TOPICS);
export const mcpfsEventDeliveryModeSchema = z.enum(MCPFS_EVENT_DELIVERY_MODES);

export const mcpfsEventEnvelopeSchema = z.object({
  version: z.literal(1),
  id: z.string().min(1).max(128),
  seq: z.number().int().nonnegative(),
  accountId: z.string().min(1).max(128).optional().nullable(),
  subscriptionId: z.string().min(1).max(128),
  occurredAt: z.string().min(1).max(128),
  topic: z.string().min(1).max(64),
  type: z.string().min(1).max(128),
  server: z.string().min(1).max(128).optional().nullable(),
  eventType: z.string().min(1).max(128).optional().nullable(),
  resourceUri: z.string().min(1).max(2048).optional().nullable(),
  event: z.unknown().optional(),
});

export type McpfsEventEnvelope = z.infer<typeof mcpfsEventEnvelopeSchema>;

export const mcpfsOutboundSubscriptionResponseSchema = z.object({
  id: z.string().min(1).max(128),
  callbackUrl: z.string().optional(),
  secret: z.string().min(1).max(256).optional(),
  topics: z.array(z.string()).optional(),
  filters: z.unknown().optional(),
  label: z.string().optional().nullable(),
  active: z.boolean().optional(),
  lastDeliveredSeq: z.number().int().nonnegative().optional(),
  createdAt: z.string().optional(),
});

export type McpfsOutboundSubscriptionResponse = z.infer<typeof mcpfsOutboundSubscriptionResponseSchema>;

const nonEmptyTrimmedString = (max: number) =>
  z.string().trim().min(1).max(max);

export const mcpfsEventsSubscribeInputSchema = z.object({
  agentId: z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/).optional(),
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

export type StoredMcpfsEventSubscription = {
  id: string;
  agentId: string;
  hostId: string;
  sessionId: string;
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
  topics: McpfsEventTopic[];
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
  eventId: string | null;
  seq: string | null;
  timestamp: string | null;
  subscriptionId: string | null;
  signature: string | null;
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
};

export type McpfsEventWakeOutcome = "delivered" | "queued" | "stale" | "offline" | "error";

export type McpfsCatchUpResult = {
  supported: boolean;
  fetched: number;
  processed: number;
  delivered: number;
  lastDeliveredSeq: number;
};

// ─── Crypto & Signing Helpers ────────────────────────────────────────────────

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) {
    out += byte.toString(16).padStart(2, "0");
  }
  return out;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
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

export function generateWebhookSecret(): string {
  return `whsec_${toHex(crypto.getRandomValues(new Uint8Array(24)))}`;
}

export function generateWebhookHookId(): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(24)));
}

export function generateEventSubscriptionId(): string {
  return `sub_evt_${toHex(crypto.getRandomValues(new Uint8Array(12)))}`;
}

/** Computes `sha256=<hex>` for `HMAC-SHA256(secret, "${timestamp}.${rawBody}")`. */
export async function signMcpfsWebhook(secret: string, timestamp: string, rawBody: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(`${timestamp}.${rawBody}`)));
  return `sha256=${toHex(mac)}`;
}

/** Constant-time verification of `X-Mcpfs-Signature: sha256=<hex>`. */
export async function verifyMcpfsWebhookSignature(
  secret: string,
  timestamp: string,
  rawBody: string,
  headerValue: string,
): Promise<boolean> {
  const match = /^sha256=([0-9a-f]{64})$/i.exec(headerValue.trim());
  const hex = match?.[1];
  if (!hex) return false;
  const expected = await signMcpfsWebhook(secret, timestamp, rawBody);
  return constantTimeEqual(expected, `sha256=${hex.toLowerCase()}`);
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

// ─── Filter Matching & Prompt Formatting ─────────────────────────────────────

export function matchesMcpfsEvent(
  subscription: Pick<StoredMcpfsEventSubscription, "topics" | "servers" | "eventTypes" | "uriPrefixes">,
  envelope: McpfsEventEnvelope,
): boolean {
  const topic = envelope.topic.toLowerCase();
  if (!subscription.topics.some((allowed) => allowed.toLowerCase() === topic)) {
    return false;
  }

  if (subscription.servers && subscription.servers.length > 0) {
    const server = envelope.server?.trim().toLowerCase() ?? "";
    if (!server || !subscription.servers.some((allowed) => allowed.toLowerCase() === server)) {
      return false;
    }
  }

  if (subscription.eventTypes && subscription.eventTypes.length > 0) {
    const allowedEventTypes = subscription.eventTypes;
    const candidates = [envelope.eventType, envelope.type]
      .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
      .map((value) => value.trim());
    if (candidates.length === 0 || !candidates.some((candidate) => allowedEventTypes.includes(candidate))) {
      return false;
    }
  }

  if (subscription.uriPrefixes && subscription.uriPrefixes.length > 0) {
    const uri = typeof envelope.resourceUri === "string" ? envelope.resourceUri : "";
    if (!uri || !subscription.uriPrefixes.some((prefix) => uri.startsWith(prefix))) {
      return false;
    }
  }

  return true;
}

function collapseInline(text: string): string {
  return text.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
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

export function formatMcpfsEventPrompt(
  envelope: McpfsEventEnvelope,
  subscription: Pick<StoredMcpfsEventSubscription, "id" | "label">,
): string {
  const serverLabel = envelope.server ? ` (${collapseInline(envelope.server)})` : "";
  const lines: string[] = [
    `[mcpfs event: ${collapseInline(envelope.topic)}/${collapseInline(envelope.type)}${serverLabel}]`,
  ];
  const meta: string[] = [`id=${collapseInline(envelope.id)}`, `seq=${envelope.seq}`, `sub=${subscription.id}`];
  if (subscription.label) meta.push(`label=${collapseInline(subscription.label)}`);
  if (envelope.eventType && envelope.eventType !== envelope.type) {
    meta.push(`eventType=${collapseInline(envelope.eventType)}`);
  }
  if (envelope.resourceUri) {
    meta.push(`uri=${collapseInline(envelope.resourceUri).slice(0, 512)}`);
  }
  meta.push(`occurredAt=${collapseInline(envelope.occurredAt)}`);
  lines.push(meta.join(" | "));
  if (envelope.event !== undefined) {
    lines.push("```json");
    lines.push(boundedJsonExcerpt(envelope.event, MCPFS_EVENT_PAYLOAD_EXCERPT_BYTES));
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
    topics: [...sub.topics],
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
  const topics = parseStringArray(row.topics_json)
    .filter((t): t is McpfsEventTopic => (MCPFS_EVENT_TOPICS as readonly string[]).includes(t));
  return {
    id: row.id,
    agentId: row.agent_id,
    hostId: row.host_id,
    sessionId: row.session_id,
    topics: topics.length > 0 ? topics : [...MCPFS_EVENT_TOPICS],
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

  matching(envelope: McpfsEventEnvelope): StoredMcpfsEventSubscription[] {
    const map = this.ensureLoaded();
    if (map.size === 0) return [];
    const matched: StoredMcpfsEventSubscription[] = [];
    for (const sub of map.values()) {
      if (matchesMcpfsEvent(sub, envelope)) matched.push(sub);
    }
    return matched;
  }

  create(input: {
    agentId: string;
    hostId: string;
    sessionId: string;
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
    const requestedTopics = input.topics;
    const topics: McpfsEventTopic[] = requestedTopics && requestedTopics.length > 0
      ? MCPFS_EVENT_TOPICS.filter((topic) => requestedTopics.includes(topic))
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
        id, agent_id, host_id, session_id, topics_json, servers_json, event_types_json,
        uri_prefixes_json, delivery_mode, one_shot, label, created_at, last_triggered_at, trigger_count
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0)`,
      record.id,
      record.agentId,
      record.hostId,
      record.sessionId,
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
 * Bounded SQLite deduplication table for inbound `X-Mcpfs-Event-Id` values.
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
    // Prune expired entries whenever enough time has elapsed (keeps TTL exact even in simulated-clock tests).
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
        ? "Subscribe an agent to live mcpfs events (upstream webhooks, resource updates, server changes, elicitations) so it wakes up automatically via followUp or steer. Defaults agentId to the current Axo Cloud session when omitted, and ensures the account's mcpfs webhook subscription is active."
        : "Subscribe an agent (<host>:<sessionId>) to live mcpfs events (upstream webhooks, resource updates, server changes, elicitations) so it wakes up automatically via followUp or steer. Requires explicit agentId (<host>:<sessionId>) and ensures the account's mcpfs webhook subscription is active.",
      inputSchema: {
        type: "object",
        properties: {
          agentId: {
            ...AGENT_ID_SCHEMA,
            description: isCloud
              ? "Target agent ID (<host>:<sessionId>). Defaults to the calling Cloud session when omitted."
              : "Target agent ID (<host>:<sessionId>) to wake when matching events arrive.",
          },
          topics: {
            type: "array",
            minItems: 1,
            maxItems: 16,
            items: { type: "string", enum: [...MCPFS_EVENT_TOPICS] },
            description: 'Event topics to match (default: ["upstream", "resources", "servers", "elicitations"]).',
          },
          servers: {
            type: "array",
            minItems: 1,
            maxItems: 32,
            items: { type: "string", minLength: 1, maxLength: 128 },
            description: "Optional list of mcpfs server names to filter on (e.g. [\"clankmail\", \"linear\"]).",
          },
          eventTypes: {
            type: "array",
            minItems: 1,
            maxItems: 32,
            items: { type: "string", minLength: 1, maxLength: 128 },
            description: "Optional list of event types to filter on (e.g. [\"message.received\", \"server.changed\"]).",
          },
          uriPrefixes: {
            type: "array",
            minItems: 1,
            maxItems: 32,
            items: { type: "string", minLength: 1, maxLength: 512 },
            description: "Optional list of resource URI prefixes to filter on (e.g. [\"clankmail://inbox/\"]).",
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
