import { z } from "zod";
import { uuid, type MessageOrigin } from "@axo/protocol";

/**
 * Durable Cloud-side message timers (`dev.leostera.mcp/timers`).
 *
 * The Cloud host Durable Object owns the timers in SQLite and schedules its alarm at the
 * earliest `next_fire_at`. Firing uses the same durable prompt/submission path as
 * `agents_prompt`, with a deterministic per-occurrence request id so a restart can never
 * duplicate an already-admitted firing.
 */

export const CLOUD_TIMER_MAX_TIMERS = 128;
export const CLOUD_TIMER_MAX_OWNER_TIMERS = 32;
const MAX_TIMER_TEXT_BYTES = 16_000;
const MIN_DELAY_MS = 1;
const MAX_DELAY_MS = 30 * 24 * 60 * 60 * 1000;
const MIN_INTERVAL_MS = 1_000;
const MAX_INTERVAL_MS = 24 * 60 * 60 * 1000;
const LIST_LIMIT_DEFAULT = 50;
const LIST_LIMIT_MAX = 200;
const KEY_PATTERN = /^[A-Za-z0-9_.:-]{8,128}$/;

export type CloudTimerOwner = {
  key: string;
  seesAll: boolean;
  sessionId?: string;
};

export type CloudTimerErrorCode =
  | "invalid_argument"
  | "invalid_delay"
  | "invalid_interval"
  | "quota_exceeded"
  | "unknown_timer"
  | "target_unavailable"
  | "unauthorized"
  | "idempotency_conflict"
  | "internal";

export class CloudTimerError extends Error {
  readonly retry = "never";
  constructor(readonly code: CloudTimerErrorCode, message: string) {
    super(message);
    this.name = "CloudTimerError";
  }
}

type TimerKind = "after" | "interval";
type TimerDelivery = "followUp" | "steer" | "prompt";
type TimerStatus = "scheduled" | "firing" | "completed" | "cancelled" | "stopped";

type TimerRow = {
  id: string;
  owner_key: string;
  target: string;
  text: string;
  kind: TimerKind;
  delay_ms: number | null;
  interval_ms: number | null;
  delivery: TimerDelivery;
  max_firings: number | null;
  fired_count: number;
  status: TimerStatus;
  created_at: number;
  next_fire_at: number | null;
  scheduled_for: number | null;
  last_fired_at: number | null;
  retired_at: number | null;
  cancel_requested: number;
  idempotency_key: string | null;
  request_fingerprint: string | null;
  metadata_json: string | null;
  last_request_id: string | null;
};

export type CloudTimerDeps = {
  sql: SqlStorage;
  prompt(
    sessionId: string,
    text: string,
    commandId: string,
    delivery: string,
    origin?: MessageOrigin,
  ): Promise<void>;
  targetAvailable(sessionId: string): boolean;
  workChanged(): void;
};

const metadataSchema = z.record(z.string(), z.unknown());
const timerIdSchema = z.object({ timerId: z.string() }).strict();
const createAfterSchema = z.object({
  text: z.string(),
  delayMs: z.number().int(),
  target: z.string().optional(),
  delivery: z.string().optional(),
  idempotencyKey: z.string().optional(),
  metadata: metadataSchema.optional(),
}).strict();
const createIntervalSchema = z.object({
  text: z.string(),
  intervalMs: z.number().int(),
  target: z.string().optional(),
  delivery: z.string().optional(),
  maxFirings: z.number().int().optional(),
  idempotencyKey: z.string().optional(),
  metadata: metadataSchema.optional(),
}).strict();
const listSchema = z.object({
  target: z.string().optional(),
  includeRetired: z.boolean().optional(),
  cursor: z.string().min(1).max(512).optional(),
  limit: z.number().int().min(1).max(LIST_LIMIT_MAX).optional(),
}).strict();

const iso = (ms: number) => new Date(ms).toISOString();

function fail(code: CloudTimerErrorCode, message: string): never {
  throw new CloudTimerError(code, message);
}

function parseArgs<T>(schema: z.ZodType<T>, args: Record<string, unknown>): T {
  const parsed = schema.safeParse(args);
  if (!parsed.success) {
    fail("invalid_argument", parsed.error.issues.map(issue => issue.message).join("; ") || "Invalid timer arguments");
  }
  return parsed.data;
}

function parseDelivery(raw: string | undefined): TimerDelivery {
  if (raw === undefined || raw === "followUp") return "followUp";
  if (raw === "steer") return "steer";
  if (raw === "prompt" || raw === "turn") return "prompt";
  return fail("invalid_argument", `unsupported delivery: ${raw}`);
}

function runtimeDelivery(delivery: TimerDelivery): string {
  return delivery === "prompt" ? "turn" : delivery;
}

function parseTarget(owner: CloudTimerOwner, raw: string | undefined): string {
  if (raw === undefined || raw === "self") {
    if (owner.sessionId && uuid.safeParse(owner.sessionId).success) return owner.sessionId;
    return fail("invalid_argument", "target session ID is required for non-session callers");
  }
  const parsed = uuid.safeParse(raw);
  if (!parsed.success) return fail("invalid_argument", `invalid target session ID: ${raw}`);
  return parsed.data;
}

function parseTimerText(raw: string): string {
  if (new TextEncoder().encode(raw).byteLength > MAX_TIMER_TEXT_BYTES) {
    return fail("invalid_argument", "timer text exceeds the maximum prompt size");
  }
  if (!raw.trim()) return fail("invalid_argument", "timer text must not be blank");
  return raw;
}

function parseIdempotencyKey(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  if (!KEY_PATTERN.test(raw)) {
    return fail("invalid_argument", "idempotencyKey must be 8..128 characters matching ^[A-Za-z0-9_.:-]+$");
  }
  return raw;
}

function parseTimerId(raw: unknown): string {
  if (typeof raw !== "string" || !uuid.safeParse(raw).success) {
    return fail("unknown_timer", "unknown timer");
  }
  return raw.toLowerCase();
}

function fingerprint(parts: unknown[]): string {
  return JSON.stringify(parts);
}

function encodeCursor(timer: { createdAt: string; id: string }): string {
  const json = JSON.stringify({ v: 1, createdAt: timer.createdAt, id: timer.id });
  return `tmrc:${btoa(json).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")}`;
}

function decodeCursor(raw: string): { createdAt: string; id: string } {
  const body = raw.startsWith("tmrc:") ? raw.slice(5) : "";
  if (!body) fail("invalid_argument", "Invalid timer pagination cursor.");
  try {
    const padded = body.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (body.length % 4)) % 4);
    const parsed = JSON.parse(atob(padded)) as { v?: unknown; createdAt?: unknown; id?: unknown };
    if (parsed.v !== 1 || typeof parsed.createdAt !== "string" || typeof parsed.id !== "string") {
      fail("invalid_argument", "Invalid timer pagination cursor.");
    }
    return { createdAt: parsed.createdAt, id: parsed.id };
  } catch (error) {
    if (error instanceof CloudTimerError) throw error;
    return fail("invalid_argument", "Invalid timer pagination cursor.");
  }
}

function parseMetadata(row: TimerRow): Record<string, unknown> | undefined {
  if (!row.metadata_json) return undefined;
  try {
    const parsed = metadataSchema.safeParse(JSON.parse(row.metadata_json));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function timerJson(row: TimerRow): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: row.id,
    kind: row.kind,
    status: row.status,
    target: row.target,
    delivery: row.delivery,
    firedCount: row.fired_count,
    createdAt: iso(row.created_at),
    durable: true,
  };
  if (row.kind === "after") out.delayMs = row.delay_ms;
  else out.intervalMs = row.interval_ms;
  if (row.max_firings !== null) out.maxFirings = row.max_firings;
  if (row.next_fire_at !== null && row.status === "scheduled") out.nextFireAt = iso(row.next_fire_at);
  if (row.last_fired_at !== null) out.lastFiredAt = iso(row.last_fired_at);
  if (row.retired_at !== null) out.retiredAt = iso(row.retired_at);
  const metadata = parseMetadata(row);
  if (metadata !== undefined) out.metadata = metadata;
  return out;
}

/** Skip elapsed ticks, including ticks missed while a firing was pending. Never burst. */
function nextIntervalDeadline(previous: number, period: number, now: number): number {
  const next = previous + period;
  return next <= now ? now + period : next;
}

export class CloudTimers {
  constructor(private readonly deps: CloudTimerDeps) {
    deps.sql.exec(`CREATE TABLE IF NOT EXISTS cloud_timers (
      id TEXT PRIMARY KEY,
      owner_key TEXT NOT NULL,
      target TEXT NOT NULL,
      text TEXT NOT NULL,
      kind TEXT NOT NULL,
      delay_ms INTEGER,
      interval_ms INTEGER,
      delivery TEXT NOT NULL,
      max_firings INTEGER,
      fired_count INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      next_fire_at INTEGER,
      scheduled_for INTEGER,
      last_fired_at INTEGER,
      retired_at INTEGER,
      cancel_requested INTEGER NOT NULL DEFAULT 0,
      idempotency_key TEXT,
      request_fingerprint TEXT,
      metadata_json TEXT,
      last_request_id TEXT)`);
    deps.sql.exec("CREATE INDEX IF NOT EXISTS cloud_timers_owner ON cloud_timers(owner_key, created_at, id)");
    deps.sql.exec("CREATE INDEX IF NOT EXISTS cloud_timers_due ON cloud_timers(status, next_fire_at)");
  }

  nextDeadline(): number | null {
    const row = this.deps.sql.exec<{ deadline: number | null }>(
      "SELECT MIN(next_fire_at) AS deadline FROM cloud_timers WHERE status='scheduled' AND retired_at IS NULL AND next_fire_at IS NOT NULL",
    ).toArray()[0];
    return row?.deadline ?? null;
  }

  private owned(owner: CloudTimerOwner, id: string): TimerRow | undefined {
    const row = this.deps.sql.exec<TimerRow>("SELECT * FROM cloud_timers WHERE id=?", id).toArray()[0];
    if (!row) return undefined;
    if (!owner.seesAll && row.owner_key !== owner.key) return undefined;
    return row;
  }

  private activeCount(ownerKey?: string): number {
    const row = ownerKey === undefined
      ? this.deps.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM cloud_timers WHERE retired_at IS NULL").one()
      : this.deps.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM cloud_timers WHERE retired_at IS NULL AND owner_key=?", ownerKey).one();
    return row.n;
  }

  createAfter(owner: CloudTimerOwner, args: Record<string, unknown>): Record<string, unknown> {
    const input = parseArgs(createAfterSchema, args);
    if (input.delayMs < MIN_DELAY_MS || input.delayMs > MAX_DELAY_MS) {
      fail("invalid_delay", "AfterMillis is outside its millisecond bounds");
    }
    return this.create(owner, {
      ...input,
      kind: "after",
      delayMs: input.delayMs,
      delivery: parseDelivery(input.delivery),
      text: parseTimerText(input.text),
      target: parseTarget(owner, input.target),
      idempotencyKey: parseIdempotencyKey(input.idempotencyKey),
    });
  }

  createInterval(owner: CloudTimerOwner, args: Record<string, unknown>): Record<string, unknown> {
    const input = parseArgs(createIntervalSchema, args);
    if (input.intervalMs < MIN_INTERVAL_MS || input.intervalMs > MAX_INTERVAL_MS) {
      fail("invalid_interval", "IntervalMillis is outside its millisecond bounds");
    }
    if (input.maxFirings !== undefined && input.maxFirings < 1) {
      fail("invalid_argument", "maxFirings must be >= 1");
    }
    return this.create(owner, {
      ...input,
      kind: "interval",
      intervalMs: input.intervalMs,
      delivery: parseDelivery(input.delivery),
      text: parseTimerText(input.text),
      target: parseTarget(owner, input.target),
      idempotencyKey: parseIdempotencyKey(input.idempotencyKey),
    });
  }

  private create(owner: CloudTimerOwner, input: {
    kind: TimerKind;
    text: string;
    target: string;
    delivery: TimerDelivery;
    delayMs?: number;
    intervalMs?: number;
    maxFirings?: number;
    idempotencyKey?: string;
    metadata?: Record<string, unknown>;
  }): Record<string, unknown> {
    if (!this.deps.targetAvailable(input.target)) {
      fail("target_unavailable", "target session is not open on this host");
    }
    const print = fingerprint([
      input.kind, input.target, input.delayMs ?? null, input.intervalMs ?? null,
      input.delivery, input.maxFirings ?? null, input.text,
    ]);
    if (input.idempotencyKey) {
      const existing = this.deps.sql.exec<TimerRow>(
        "SELECT * FROM cloud_timers WHERE owner_key=? AND idempotency_key=?",
        owner.key, input.idempotencyKey,
      ).toArray()[0];
      if (existing) {
        if (existing.request_fingerprint === print) return { timer: timerJson(existing) };
        fail("idempotency_conflict", "idempotencyKey was already used with different timer parameters");
      }
    }
    if (this.activeCount() >= CLOUD_TIMER_MAX_TIMERS || this.activeCount(owner.key) >= CLOUD_TIMER_MAX_OWNER_TIMERS) {
      fail("quota_exceeded", "owner has reached the maximum of 32 active timers (128 per host)");
    }
    const id = crypto.randomUUID();
    const now = Date.now();
    const period = input.kind === "after" ? input.delayMs! : input.intervalMs!;
    this.deps.sql.exec(
      `INSERT INTO cloud_timers (
        id, owner_key, target, text, kind, delay_ms, interval_ms, delivery, max_firings,
        fired_count, status, created_at, next_fire_at, idempotency_key, request_fingerprint, metadata_json
      ) VALUES (?,?,?,?,?,?,?,?,?,0,'scheduled',?,?,?,?,?)`,
      id, owner.key, input.target, input.text, input.kind,
      input.kind === "after" ? input.delayMs! : null,
      input.kind === "interval" ? input.intervalMs! : null,
      input.delivery, input.maxFirings ?? null,
      now, now + period, input.idempotencyKey ?? null, print,
      input.metadata === undefined ? null : JSON.stringify(input.metadata),
    );
    const row = this.deps.sql.exec<TimerRow>("SELECT * FROM cloud_timers WHERE id=?", id).one();
    this.deps.workChanged();
    return { timer: timerJson(row) };
  }

  list(owner: CloudTimerOwner, args: Record<string, unknown>): Record<string, unknown> {
    const input = parseArgs(listSchema, args);
    const target = input.target === undefined ? undefined : parseTarget(owner, input.target);
    const cursor = input.cursor === undefined ? undefined : decodeCursor(input.cursor);
    const includeRetired = input.includeRetired === true;
    const limit = input.limit ?? LIST_LIMIT_DEFAULT;
    const rows = this.deps.sql.exec<TimerRow>(
      owner.seesAll
        ? "SELECT * FROM cloud_timers ORDER BY created_at ASC, id ASC"
        : "SELECT * FROM cloud_timers WHERE owner_key=? ORDER BY created_at ASC, id ASC",
      ...(owner.seesAll ? [] : [owner.key]),
    ).toArray().filter(row => {
      if (!includeRetired && row.retired_at !== null) return false;
      if (target !== undefined && row.target !== target) return false;
      if (cursor) {
        const createdAt = iso(row.created_at);
        if (!(createdAt > cursor.createdAt || (createdAt === cursor.createdAt && row.id > cursor.id))) return false;
      }
      return true;
    });
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    const nextCursor = rows.length > limit && last
      ? encodeCursor({ createdAt: iso(last.created_at), id: last.id })
      : undefined;
    return { timers: page.map(timerJson), ...(nextCursor ? { nextCursor } : {}) };
  }

  get(owner: CloudTimerOwner, args: Record<string, unknown>): Record<string, unknown> {
    const input = parseArgs(timerIdSchema, args);
    const id = parseTimerId(input.timerId);
    const row = this.owned(owner, id);
    if (!row) fail("unknown_timer", `unknown timer: ${id}`);
    return { timer: timerJson(row) };
  }

  cancel(owner: CloudTimerOwner, args: Record<string, unknown>): Record<string, unknown> {
    const input = parseArgs(timerIdSchema, args);
    const id = parseTimerId(input.timerId);
    const row = this.owned(owner, id);
    if (!row) fail("unknown_timer", `unknown timer: ${id}`);
    if (row.retired_at !== null) {
      return { timerId: id, cancelled: true, retired: true };
    }
    if (row.status === "firing") {
      this.deps.sql.exec("UPDATE cloud_timers SET cancel_requested=1 WHERE id=?", id);
      return { timerId: id, cancelled: true, retired: false };
    }
    this.deps.sql.exec(
      "UPDATE cloud_timers SET status='cancelled', next_fire_at=NULL, retired_at=? WHERE id=? AND retired_at IS NULL",
      Date.now(), id,
    );
    this.deps.workChanged();
    return { timerId: id, cancelled: true, retired: true };
  }

  cancelForSession(sessionId: string): void {
    const now = Date.now();
    const ownerKey = `session:${sessionId}`;
    this.deps.sql.exec(
      `UPDATE cloud_timers SET status='cancelled', next_fire_at=NULL, retired_at=?
       WHERE retired_at IS NULL AND status!='firing' AND (owner_key=? OR target=?)`,
      now, ownerKey, sessionId,
    );
    this.deps.sql.exec(
      "UPDATE cloud_timers SET cancel_requested=1 WHERE retired_at IS NULL AND status='firing' AND (owner_key=? OR target=?)",
      ownerKey, sessionId,
    );
    this.deps.workChanged();
  }

  /** Resolve timers left mid-firing by eviction or a restart without duplicating admitted prompts. */
  recover(): void {
    const now = Date.now();
    let changed = false;
    for (const row of this.deps.sql.exec<TimerRow>("SELECT * FROM cloud_timers WHERE status='firing'").toArray()) {
      const requestId = row.last_request_id ?? `timer:${row.id}:${row.fired_count + 1}`;
      const admitted = this.deps.sql.exec("SELECT 1 FROM cloud_prompts WHERE id=?", requestId).toArray().length > 0;
      if (admitted) {
        this.finalize(row, row.scheduled_for ?? now, now, "accepted");
      } else if (row.cancel_requested) {
        this.deps.sql.exec(
          "UPDATE cloud_timers SET status='cancelled', next_fire_at=NULL, scheduled_for=NULL, retired_at=? WHERE id=?",
          now, row.id,
        );
      } else {
        this.deps.sql.exec(
          "UPDATE cloud_timers SET status='scheduled', next_fire_at=?, scheduled_for=NULL, last_request_id=NULL WHERE id=?",
          now, row.id,
        );
        changed = true;
      }
    }
    if (changed) this.deps.workChanged();
  }

  async runDue(now = Date.now()): Promise<void> {
    for (;;) {
      const row = this.deps.sql.exec<TimerRow>(
        "SELECT * FROM cloud_timers WHERE status='scheduled' AND retired_at IS NULL AND next_fire_at IS NOT NULL AND next_fire_at<=? ORDER BY next_fire_at ASC, id ASC LIMIT 1",
        now,
      ).toArray()[0];
      if (!row) return;
      await this.fire(row, now);
    }
  }

  private async fire(row: TimerRow, now: number): Promise<void> {
    if (row.max_firings !== null && row.fired_count >= row.max_firings) {
      this.retire(row.id, "completed", now);
      return;
    }
    if (!this.deps.targetAvailable(row.target)) {
      this.retire(row.id, "cancelled", now);
      return;
    }
    const occurrence = row.fired_count + 1;
    const requestId = `timer:${row.id}:${occurrence}`;
    const dueAt = row.next_fire_at ?? row.scheduled_for ?? now;
    const claimed = this.deps.sql.exec(
      `UPDATE cloud_timers SET status='firing', next_fire_at=NULL, scheduled_for=?, last_fired_at=?, last_request_id=?
       WHERE id=? AND status='scheduled' AND retired_at IS NULL`,
      dueAt, now, requestId, row.id,
    );
    if (!claimed.rowsWritten) return;
    const rawLabel = parseMetadata(row)?.label;
    const label = typeof rawLabel === "string" ? rawLabel.slice(0, 160) : undefined;
    const origin: MessageOrigin = {
      kind: "timer",
      timerId: row.id,
      ...(label ? { label } : {}),
    };
    try {
      await this.deps.prompt(row.target, row.text, requestId, runtimeDelivery(row.delivery), origin);
      this.finalize(row, dueAt, now, "accepted");
    } catch (error) {
      const code = typeof error === "object" && error !== null && "code" in error
        ? (error as { code?: unknown }).code
        : undefined;
      if (code === -32006 || code === -32009) {
        this.finalize(row, dueAt, now, "refused");
      } else if (!this.deps.targetAvailable(row.target)) {
        this.retire(row.id, "cancelled", now);
      } else {
        this.retire(row.id, "stopped", now);
      }
    }
    this.deps.workChanged();
  }

  private finalize(row: TimerRow, dueAt: number, now: number, _outcome: "accepted" | "refused"): void {
    const current = this.deps.sql.exec<TimerRow>("SELECT * FROM cloud_timers WHERE id=?", row.id).toArray()[0];
    if (!current) return;
    const firedCount = current.fired_count + 1;
    const completedAt = Math.max(now, Date.now());
    if (current.cancel_requested) {
      this.deps.sql.exec(
        "UPDATE cloud_timers SET status='cancelled', fired_count=?, next_fire_at=NULL, scheduled_for=NULL, retired_at=? WHERE id=?",
        firedCount, completedAt, current.id,
      );
      return;
    }
    const exhausted = current.max_firings !== null && firedCount >= current.max_firings;
    if (current.kind === "after" || exhausted) {
      this.deps.sql.exec(
        "UPDATE cloud_timers SET status='completed', fired_count=?, next_fire_at=NULL, scheduled_for=NULL, retired_at=? WHERE id=?",
        firedCount, completedAt, current.id,
      );
      return;
    }
    const period = current.interval_ms!;
    const next = nextIntervalDeadline(dueAt, period, completedAt);
    this.deps.sql.exec(
      "UPDATE cloud_timers SET status='scheduled', fired_count=?, next_fire_at=?, scheduled_for=NULL WHERE id=?",
      firedCount, next, current.id,
    );
  }

  private retire(id: string, status: TimerStatus, now: number): void {
    this.deps.sql.exec(
      "UPDATE cloud_timers SET status=?, next_fire_at=NULL, scheduled_for=NULL, retired_at=? WHERE id=? AND retired_at IS NULL",
      status, now, id,
    );
  }
}

export function cloudTimerOwner(caller?: {
  sessionId?: string;
  ownerKey?: string;
  ownerSeesAll?: boolean;
}): CloudTimerOwner {
  const sessionId = caller?.sessionId;
  return {
    key: caller?.ownerKey ?? (sessionId ? `session:${sessionId}` : "remote_owner:cloud"),
    seesAll: caller?.ownerSeesAll ?? !sessionId,
    ...(sessionId ? { sessionId } : {}),
  };
}

export function callCloudTimerTool(
  timers: CloudTimers,
  name: string,
  args: Record<string, unknown>,
  owner: CloudTimerOwner,
): Record<string, unknown> {
  switch (name) {
    case "timers_create_after": return timers.createAfter(owner, args);
    case "timers_create_interval": return timers.createInterval(owner, args);
    case "timers_list": return timers.list(owner, args);
    case "timers_get": return timers.get(owner, args);
    case "timers_cancel": return timers.cancel(owner, args);
    default: return fail("invalid_argument", `unknown timer tool: ${name}`);
  }
}

export function isCloudTimerToolName(name: string): boolean {
  return name === "timers_create_after" || name === "timers_create_interval"
    || name === "timers_list" || name === "timers_get" || name === "timers_cancel";
}

export const CLOUD_TIMER_CAPABILITIES = {
  durable: true,
  minDelayMs: MIN_DELAY_MS,
  maxDelayMs: MAX_DELAY_MS,
  minIntervalMs: MIN_INTERVAL_MS,
  maxTimersPerOwner: CLOUD_TIMER_MAX_OWNER_TIMERS,
  deliveries: ["followUp", "steer", "prompt"],
} as const;
