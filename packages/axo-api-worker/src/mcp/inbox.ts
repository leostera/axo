/**
 * KeystoneDB-backed durable agent inbox & read receipts (`deliveredAt`) for
 * `dev.leostera.mcp/managed-agents`.
 *
 * One isolated KeystoneDB database per Axo account: `axo-acct-${accountId}` with
 * `colocationDepth: 2` (`group: ["h", hostId]`). Every enqueue, cancel, drain-ack,
 * and drop executes as a single O(1) point-key atomic `tx()` in 1 RTT / 1 SQLite tx:
 *
 *   ["h", hostId, "owner", clientId, agentId]              -> "active" | "archived"
 *   ["h", hostId, "idemp", clientId, agentId, requestId]   -> { submissionId, fingerprint } (24h TTL)
 *   ["h", hostId, "sub", submissionId]                     -> InboxSubmissionRecord
 *   ["h", hostId, "inbox", agentId, createdAtMs, subId]    -> InboxEntry (no TTL -> qlen never drifts)
 *   ["h", hostId, "qlen", agentId]                         -> number (atomic with inbox put/rm)
 *   ["h", hostId, "rcpt", axodSubmissionId]                -> { deliveredAt } (24h TTL, live read receipts)
 *   ["h", hostId, "drain-lock"]                            -> { owner, at } (30s TTL single-flight lease)
 */

import { messageOriginSchema, type MessageOrigin } from "@axo/protocol";
import type { JsonValue, LamportVersion, TupleKey } from "keystonedb";
import type {
  GetResult,
  PutOptions,
  PutResult,
  RmOptions,
  RmResult,
  TxCheck,
  TxOp,
  TxRequest,
  TxResult,
} from "keystonedb/client";
import type { KeystoneWatchHandle, TableScanOptions, TableScanResult } from "keystonedb/server";

export type KeystoneInboxTable = {
  get(key: TupleKey): Promise<GetResult>;
  put(key: TupleKey, value: JsonValue, options?: PutOptions): Promise<PutResult>;
  rm(key: TupleKey, options?: RmOptions): Promise<RmResult>;
  tx(request: TxRequest): Promise<TxResult>;
  scan(target: TupleKey | string, options?: TableScanOptions): Promise<TableScanResult>;
  subscribe(prefix: TupleKey, options?: { readonly includeInitial?: boolean }): Promise<KeystoneWatchHandle>;
  [Symbol.dispose]?(): void;
};

export type KeystoneBinding = {
  open(table: string, options?: { readonly colocationDepth?: number }): KeystoneInboxTable;
};

export type KeystoneEnv = {
  readonly KEYSTONE?: KeystoneBinding | { fetch: (...args: any[]) => Promise<Response> };
};

export type DeliveryMode = "followUp" | "steer" | "turn" | "interrupt";
export type InboxSubmissionState = "queued" | "claiming" | "delivered" | "cancelled" | "dropped";

export type InboxSubmissionRecord = {
  readonly id: string;
  readonly clientId: string;
  readonly access?: "all" | "owned";
  readonly agentId: string;
  readonly requestId: string;
  readonly fingerprint: string;
  readonly delivery: DeliveryMode;
  readonly text: string;
  readonly originJson?: string;
  readonly state: InboxSubmissionState;
  readonly createdAt: string;
  readonly createdAtMs: number;
  readonly deliveredAt?: string;
  readonly updatedAt: string;
  readonly axodSubmissionId?: string;
  readonly error?: { readonly code: string; readonly message: string };
};

export type WireSubmission = {
  readonly id: string;
  readonly agentId: string;
  readonly requestId: string;
  readonly delivery: DeliveryMode;
  readonly state: "queued" | "running" | "completed" | "cancelled" | "failed" | "dropped";
  readonly createdAt: string;
  readonly deliveredAt?: string;
  readonly updatedAt: string;
  readonly reply?: { readonly text: string; readonly truncated?: boolean };
  readonly error?: { readonly code: string; readonly message: string };
};

export type InboxError = {
  readonly code:
    | "unknownAgent"
    | "unknownSubmission"
    | "unsupported"
    | "busy"
    | "agentUnavailable"
    | "archived"
    | "idempotencyConflict"
    | "limitExceeded"
    | "internal";
  readonly message: string;
  readonly retry: "safe" | "never" | "unknown";
};

export type EnqueueResult =
  | { readonly ok: true; readonly submission: WireSubmission; readonly duplicate?: true }
  | { readonly ok: false; readonly error: InboxError };

export type CancelInboxResult =
  | { readonly kind: "notFound" }
  | { readonly kind: "busy"; readonly submission: WireSubmission }
  | { readonly kind: "settled"; readonly stopped: boolean; readonly submission: WireSubmission }
  | { readonly kind: "forward"; readonly record: InboxSubmissionRecord };

export type DrainSendOutcome =
  | { readonly kind: "accepted"; readonly axodSubmissionId: string; readonly deliveredAt: string }
  | { readonly kind: "busy" }
  | { readonly kind: "permanentRefusal"; readonly code: string; readonly message: string }
  | { readonly kind: "offline" }
  | { readonly kind: "unknown" };

const COLOCATION_DEPTH = 2;
const MAX_QUEUE_CAPACITY = 32;
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;
const DRAIN_LOCK_TTL_MS = 30_000;
const TEXT_MAX_LEN = 100_000;
const KEY_REGEX = /^[A-Za-z0-9_.:-]{8,128}$/;
const VALID_DELIVERIES = new Set<string>(["followUp", "steer", "turn", "interrupt"]);
const PERMANENT_REFUSAL_CODES = new Set<string>([
  "archived",
  "unknownAgent",
  "unsupported",
  "idempotencyConflict",
  "limitExceeded",
  "forbidden",
]);

function tableNameFor(accountId: string): string {
  return `axo-acct-${accountId}`;
}

function groupFor(hostId: string): TupleKey {
  return ["h", hostId];
}

function ownerKey(hostId: string, clientId: string, agentId: string): TupleKey {
  return ["h", hostId, "owner", clientId, agentId];
}

function idempKey(hostId: string, clientId: string, agentId: string, requestId: string): TupleKey {
  return ["h", hostId, "idemp", clientId, agentId, requestId];
}

function subKey(hostId: string, submissionId: string): TupleKey {
  return ["h", hostId, "sub", submissionId];
}

function inboxKey(hostId: string, agentId: string, createdAtMs: number, submissionId: string): TupleKey {
  return ["h", hostId, "inbox", agentId, createdAtMs, submissionId];
}

function qlenKey(hostId: string, agentId: string): TupleKey {
  return ["h", hostId, "qlen", agentId];
}

function receiptKey(hostId: string, axodSubmissionId: string): TupleKey {
  return ["h", hostId, "rcpt", axodSubmissionId];
}

function drainLockKey(hostId: string): TupleKey {
  return ["h", hostId, "drain-lock"];
}

export function hasKeystone(env: KeystoneEnv): boolean {
  const binding = env.KEYSTONE;
  return Boolean(binding && "open" in binding && typeof binding.open === "function");
}

function openAccountDb(env: KeystoneEnv, accountId: string): KeystoneInboxTable | null {
  const binding = env.KEYSTONE;
  if (!binding || !("open" in binding) || typeof binding.open !== "function") return null;
  return binding.open(tableNameFor(accountId), { colocationDepth: COLOCATION_DEPTH });
}

function disposeDb(db: KeystoneInboxTable): void {
  try {
    db[Symbol.dispose]?.();
  } catch {
    // RPC handle already disposed.
  }
}

async function promptFingerprint(text: string, delivery: DeliveryMode): Promise<string> {
  const bytes = new TextEncoder().encode(`prompt\0${delivery}\0${text}`);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  let hex = "";
  for (const byte of digest) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

export function inboxRecordToWire(record: InboxSubmissionRecord): WireSubmission {
  const state: WireSubmission["state"] =
    record.state === "delivered"
      ? "running"
      : record.state === "claiming"
        ? "queued"
        : record.state;
  return {
    id: record.id,
    agentId: record.agentId,
    requestId: record.requestId,
    delivery: record.delivery,
    state,
    createdAt: record.createdAt,
    ...(record.deliveredAt ? { deliveredAt: record.deliveredAt } : {}),
    updatedAt: record.updatedAt,
    ...(record.error ? { error: record.error } : {}),
  };
}

/**
 * Mirrors remote-principal agent ownership & archived status into KeystoneDB so offline
 * `agents_prompt` strictly enforces §10.1 (`unknownAgent` / `archived`).
 */
export async function recordAgentOwnership(
  env: KeystoneEnv,
  accountId: string,
  hostId: string,
  clientId: string,
  agents: ReadonlyArray<{ readonly id: string; readonly status?: string }>,
): Promise<void> {
  if (agents.length === 0) return;
  const db = openAccountDb(env, accountId);
  if (!db) return;
  try {
    const ops: TxOp[] = [];
    for (const agent of agents.slice(0, 64)) {
      if (!agent.id) continue;
      const status = agent.status === "archived" ? "archived" : "active";
      ops.push({
        op: "put",
        key: ownerKey(hostId, clientId, agent.id),
        value: status,
      });
    }
    if (ops.length === 0) return;
    await db.tx({ group: groupFor(hostId), ops });
  } catch {
    // Best-effort cache update; online calls still authorize directly against axod.
  } finally {
    disposeDb(db);
  }
}

export async function removeAgentOwnership(
  env: KeystoneEnv,
  accountId: string,
  hostId: string,
  clientId: string,
  agentId: string,
): Promise<void> {
  const db = openAccountDb(env, accountId);
  if (!db) return;
  try {
    await db.rm(ownerKey(hostId, clientId, agentId));
  } catch {
    // Best-effort cleanup.
  } finally {
    disposeDb(db);
  }
}

/**
 * Records a read receipt (`deliveredAt`) for a live online `agents_prompt` accepted by `axod`,
 * so subsequent `agents_submission` calls return the exact delivery timestamp even on `0.113` axod.
 */
export async function recordLiveReadReceipt(
  env: KeystoneEnv,
  accountId: string,
  hostId: string,
  axodSubmissionId: string,
  deliveredAt: string,
): Promise<void> {
  const db = openAccountDb(env, accountId);
  if (!db) return;
  try {
    await db.put(
      receiptKey(hostId, axodSubmissionId),
      { deliveredAt },
      { ifAbsent: true, ttlMs: RECEIPT_TTL_MS },
    );
  } catch {
    // Best-effort receipt persistence.
  } finally {
    disposeDb(db);
  }
}

export async function lookupLiveReadReceipt(
  env: KeystoneEnv,
  accountId: string,
  hostId: string,
  axodSubmissionId: string,
): Promise<string | null> {
  const db = openAccountDb(env, accountId);
  if (!db) return null;
  try {
    const res = await db.get(receiptKey(hostId, axodSubmissionId));
    if (!res.found || !isRecord(res.value) || typeof res.value.deliveredAt !== "string") {
      return null;
    }
    return res.value.deliveredAt;
  } catch {
    return null;
  } finally {
    disposeDb(db);
  }
}

/**
 * Looks up an existing idempotency mapping for `(clientId, agentId, requestId)` so online replays
 * of previously offline-queued prompts preserve the caller's original `submissionId` and `deliveredAt`.
 */
export async function lookupIdempotentInboxSubmission(
  env: KeystoneEnv,
  accountId: string,
  hostId: string,
  clientId: string,
  agentId: string,
  requestId: string,
): Promise<InboxSubmissionRecord | null> {
  const db = openAccountDb(env, accountId);
  if (!db) return null;
  try {
    const idemp = await db.get(idempKey(hostId, clientId, agentId, requestId));
    if (!idemp.found || !isRecord(idemp.value) || typeof idemp.value.submissionId !== "string") {
      return null;
    }
    const sub = await db.get(subKey(hostId, idemp.value.submissionId));
    return sub.found ? parseInboxSubmissionRecord(sub.value) : null;
  } catch {
    return null;
  } finally {
    disposeDb(db);
  }
}

/**
 * Enqueues a prompt durably in KeystoneDB while the target Mac is offline (1 RTT atomic `tx()`).
 * Checks `owner == "active"`, `idemp` `ifAbsent`, and colocated `qlen < 32` in the same SQLite tx.
 */
export async function enqueueOfflinePrompt(
  env: KeystoneEnv,
  input: {
    readonly accountId: string;
    readonly hostId: string;
    readonly clientId: string;
    readonly access?: "all" | "owned";
    readonly agentId: string;
    readonly requestId: string;
    readonly text: string;
    readonly delivery: string;
    readonly origin?: MessageOrigin;
  },
): Promise<EnqueueResult> {
  if (!KEY_REGEX.test(input.requestId)) {
    return {
      ok: false,
      error: { code: "unsupported", message: "requestId must be 8..128 safe characters.", retry: "never" },
    };
  }
  if (!input.text || input.text.length > TEXT_MAX_LEN) {
    return {
      ok: false,
      error: { code: "limitExceeded", message: "text must be 1 to 100,000 characters.", retry: "never" },
    };
  }
  if (!VALID_DELIVERIES.has(input.delivery)) {
    return {
      ok: false,
      error: { code: "unsupported", message: `Unsupported delivery: ${input.delivery}`, retry: "never" },
    };
  }
  const delivery = input.delivery as DeliveryMode;

  const db = openAccountDb(env, input.accountId);
  if (!db) {
    return {
      ok: false,
      error: { code: "agentUnavailable", message: "Host is offline or unavailable.", retry: "safe" },
    };
  }

  try {
    const fingerprint = await promptFingerprint(input.text, delivery);
    const submissionId = `sub_${crypto.randomUUID()}`;
    const createdAtMs = Date.now();
    const createdAt = new Date(createdAtMs).toISOString();
    const access = input.access ?? "owned";
    const record: InboxSubmissionRecord = {
      id: submissionId,
      clientId: input.clientId,
      access,
      agentId: input.agentId,
      requestId: input.requestId,
      fingerprint,
      delivery,
      text: input.text,
      ...(input.origin ? { originJson: JSON.stringify(input.origin) } : {}),
      state: "queued",
      createdAt,
      createdAtMs,
      updatedAt: createdAt,
    };

    const requireOwnerCheck = access !== "all";
    const idempCheckIndex = requireOwnerCheck ? 1 : 0;
    const qlenCheckIndex = requireOwnerCheck ? 2 : 1;

    const kOwner = ownerKey(input.hostId, input.clientId, input.agentId);
    const kIdemp = idempKey(input.hostId, input.clientId, input.agentId, input.requestId);
    const kSub = subKey(input.hostId, submissionId);
    const kInbox = inboxKey(input.hostId, input.agentId, createdAtMs, submissionId);
    const kQlen = qlenKey(input.hostId, input.agentId);

    // Optimistically assume qlen === 0 (absent) on first attempt for 1-RTT enqueue;
    // on qlen conflict, retry immediately with the returned live `{ value, version }`.
    let qlenCheck: TxCheck = { key: kQlen, ifAbsent: true };
    let nextQlen = 1;

    for (let attempt = 0; attempt < 6; attempt++) {
      const checks: TxCheck[] = requireOwnerCheck
        ? [{ key: kOwner, expected: "active" }, { key: kIdemp, ifAbsent: true }, qlenCheck]
        : [{ key: kIdemp, ifAbsent: true }, qlenCheck];
      const result = await db.tx({
        group: groupFor(input.hostId),
        checks,
        ops: [
          {
            op: "put",
            key: kIdemp,
            value: { submissionId, fingerprint },
            ttlMs: IDEMPOTENCY_TTL_MS,
          },
          { op: "put", key: kSub, value: record },
          {
            op: "put",
            key: kInbox,
            value: {
              submissionId,
              clientId: input.clientId,
              agentId: input.agentId,
              requestId: input.requestId,
            },
          },
          { op: "put", key: kQlen, value: nextQlen },
        ],
      });

      if (result.committed) {
        return { ok: true, submission: inboxRecordToWire(record) };
      }

      const conflict = result.conflict;
      if (requireOwnerCheck && conflict.checkIndex === 0) {
        if (!conflict.found) {
          return {
            ok: false,
            error: { code: "unknownAgent", message: "No such agent.", retry: "never" },
          };
        }
        if (conflict.value === "archived") {
          return {
            ok: false,
            error: { code: "archived", message: "Agent is archived.", retry: "never" },
          };
        }
        return {
          ok: false,
          error: { code: "agentUnavailable", message: "Agent is unavailable.", retry: "safe" },
        };
      }

      if (conflict.checkIndex === idempCheckIndex) {
        // Idempotency key already exists: resolve replay vs conflict in 1 RTT!
        const existingIdemp = isRecord(conflict.value) ? conflict.value : null;
        if (!existingIdemp || existingIdemp.fingerprint !== fingerprint) {
          return {
            ok: false,
            error: {
              code: "idempotencyConflict",
              message: "requestId was already used with different text or delivery",
              retry: "never",
            },
          };
        }
        const existingSubId = typeof existingIdemp.submissionId === "string" ? existingIdemp.submissionId : null;
        if (existingSubId) {
          const existingSub = await db.get(subKey(input.hostId, existingSubId));
          const parsed = existingSub.found ? parseInboxSubmissionRecord(existingSub.value) : null;
          if (parsed) {
            return { ok: true, submission: inboxRecordToWire(parsed), duplicate: true };
          }
        }
        return {
          ok: false,
          error: { code: "internal", message: "Idempotency record missing submission", retry: "unknown" },
        };
      }

      if (conflict.checkIndex === qlenCheckIndex) {
        const currentLen =
          conflict.found && typeof conflict.value === "number" && Number.isInteger(conflict.value) && conflict.value >= 0
            ? conflict.value
            : 0;
        if (currentLen >= MAX_QUEUE_CAPACITY) {
          return {
            ok: false,
            error: { code: "busy", message: "Agent queue is full.", retry: "safe" },
          };
        }
        qlenCheck =
          conflict.found && conflict.version !== undefined
            ? { key: kQlen, expectedVersion: conflict.version }
            : { key: kQlen, ifAbsent: true };
        nextQlen = currentLen + 1;
        continue;
      }
    }

    return {
      ok: false,
      error: { code: "busy", message: "Concurrent queue contention; retry.", retry: "safe" },
    };
  } catch (error) {
    return {
      ok: false,
      error: {
        code: "internal",
        message: error instanceof Error ? error.message : "Durable inbox unavailable",
        retry: "unknown",
      },
    };
  } finally {
    disposeDb(db);
  }
}

/**
 * Reads an inbox submission from KeystoneDB. When `state === "queued"` and `waitMs > 0`,
 * uses KeystoneDB's zero-poll `subscribe()` watch stream to wake the instant `deliveredAt`
 * (read receipt) or `cancelled`/`dropped` lands!
 */
export async function getInboxSubmission(
  env: KeystoneEnv,
  input: {
    readonly accountId: string;
    readonly hostId: string;
    readonly clientId: string;
    readonly agentId: string;
    readonly submissionId: string;
    readonly waitMs?: number;
  },
): Promise<InboxSubmissionRecord | null> {
  const db = openAccountDb(env, input.accountId);
  if (!db) return null;
  try {
    const key = subKey(input.hostId, input.submissionId);
    const initial = await db.get(key);
    if (!initial.found) return null;
    const record = parseInboxSubmissionRecord(initial.value);
    if (!record || record.clientId !== input.clientId || record.agentId !== input.agentId) {
      return null;
    }

    const waitMs = Math.min(Math.max(Number(input.waitMs ?? 0), 0), 30_000);
    if ((record.state !== "queued" && record.state !== "claiming") || waitMs <= 0) {
      return record;
    }

    // Zero-poll live watch on this submission key until it leaves `queued`/`claiming`.
    const handle = await db.subscribe(key, { includeInitial: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const deadline = Date.now() + waitMs;
      let latest = record;
      while (latest.state === "queued" || latest.state === "claiming") {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;

        const nextPromise = handle.next();
        const raced = await Promise.race([
          nextPromise.then((res) => ({ kind: "event" as const, res })),
          new Promise<{ kind: "timeout" }>((resolve) => {
            timer = setTimeout(() => resolve({ kind: "timeout" }), remaining);
          }),
        ]);
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (raced.kind === "timeout") {
          handle.close();
          await nextPromise.catch(() => {});
          break;
        }
        if (raced.res.done) break;
        const ev = raced.res.value;
        if (ev.type === "resync_required") {
          const refreshed = await db.get(key);
          const parsed = refreshed.found ? parseInboxSubmissionRecord(refreshed.value) : null;
          if (parsed) latest = parsed;
          continue;
        }
        if (ev.type === "put" && ev.value !== undefined) {
          const parsed = parseInboxSubmissionRecord(ev.value);
          if (parsed) latest = parsed;
        }
      }
      return latest;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      try {
        handle.close();
      } catch {
        // Already closed.
      }
    }
  } catch {
    return null;
  } finally {
    disposeDb(db);
  }
}

/**
 * Cancels a queued submission atomically in KeystoneDB (leaving `deliveredAt` unset so callers
 * can prove the agent never pulled it). If already delivered to `axod`, instructs caller to
 * forward `agents_cancel` to `axod` using `axodSubmissionId`.
 */
export async function cancelInboxSubmission(
  env: KeystoneEnv,
  input: {
    readonly accountId: string;
    readonly hostId: string;
    readonly clientId: string;
    readonly agentId: string;
    readonly submissionId: string;
  },
): Promise<CancelInboxResult> {
  const db = openAccountDb(env, input.accountId);
  if (!db) return { kind: "notFound" };

  try {
    const kSub = subKey(input.hostId, input.submissionId);
    const kQlen = qlenKey(input.hostId, input.agentId);

    let lastRecord: InboxSubmissionRecord | null = null;
    for (let attempt = 0; attempt < 6; attempt++) {
      const subRes = await db.get(kSub);
      if (!subRes.found || subRes.version === undefined) return { kind: "notFound" };
      const record = parseInboxSubmissionRecord(subRes.value);
      if (!record || record.clientId !== input.clientId || record.agentId !== input.agentId) {
        return { kind: "notFound" };
      }
      lastRecord = record;
      if (record.state === "cancelled" || record.state === "dropped") {
        return { kind: "settled", stopped: false, submission: inboxRecordToWire(record) };
      }
      if (record.state === "delivered") {
        return { kind: "forward", record };
      }
      if (record.state === "claiming") {
        // Drainer is actively handing this submission to axod right now; wait briefly for it to settle.
        const waited = await getInboxSubmission(env, {
          accountId: input.accountId,
          hostId: input.hostId,
          clientId: input.clientId,
          agentId: input.agentId,
          submissionId: input.submissionId,
          waitMs: 5_000,
        });
        if (!waited) return { kind: "notFound" };
        if (waited.state === "delivered") return { kind: "forward", record: waited };
        if (waited.state === "cancelled" || waited.state === "dropped") {
          return { kind: "settled", stopped: false, submission: inboxRecordToWire(waited) };
        }
        // Rolled back to queued; loop around and cancel cleanly!
        continue;
      }

      const qlenRes = await db.get(kQlen);
      const currentLen =
        qlenRes.found && typeof qlenRes.value === "number" && Number.isInteger(qlenRes.value)
          ? qlenRes.value
          : 0;
      const nowIso = new Date().toISOString();
      const cancelled: InboxSubmissionRecord = {
        ...record,
        state: "cancelled",
        updatedAt: nowIso,
      };
      const kInbox = inboxKey(input.hostId, input.agentId, record.createdAtMs, record.id);
      const qlenCheck: TxCheck =
        qlenRes.found && qlenRes.version !== undefined
          ? { key: kQlen, expectedVersion: qlenRes.version }
          : { key: kQlen, ifAbsent: true };
      const qlenOp: TxOp =
        currentLen > 1
          ? { op: "put", key: kQlen, value: currentLen - 1 }
          : { op: "rm", key: kQlen };

      const txRes = await db.tx({
        group: groupFor(input.hostId),
        checks: [{ key: kSub, expectedVersion: subRes.version }, qlenCheck],
        ops: [
          { op: "put", key: kSub, value: cancelled },
          { op: "rm", key: kInbox },
          qlenOp,
        ],
      });

      if (txRes.committed) {
        return { kind: "settled", stopped: true, submission: inboxRecordToWire(cancelled) };
      }
      // Retry on concurrent qlen/sub update (e.g. drainer just delivered it).
    }
    return lastRecord ? { kind: "busy", submission: inboxRecordToWire(lastRecord) } : { kind: "notFound" };
  } finally {
    disposeDb(db);
  }
}

/**
 * Drains queued submissions for `hostId` in per-agent FIFO order once the Mac reconnects.
 * Guarded by a 30s TTL lease (`drain-lock`) and strictly at-most-once via original `requestId`.
 */
export async function drainHostInbox(
  env: KeystoneEnv,
  input: {
    readonly accountId: string;
    readonly hostId: string;
    readonly sendToHost: (record: InboxSubmissionRecord) => Promise<DrainSendOutcome>;
  },
): Promise<{ readonly delivered: number; readonly dropped: number; readonly retryNeeded: boolean }> {
  const db = openAccountDb(env, input.accountId);
  if (!db) return { delivered: 0, dropped: 0, retryNeeded: false };

  const lockOwner = crypto.randomUUID();
  const kLock = drainLockKey(input.hostId);
  let acquired = false;
  let lockVersion: LamportVersion | undefined;
  let delivered = 0;
  let dropped = 0;
  let retryNeeded = false;

  try {
    const lockRes = await db.put(
      kLock,
      { owner: lockOwner, at: Date.now() },
      { ifAbsent: true, ttlMs: DRAIN_LOCK_TTL_MS },
    );
    if (!lockRes.swapped) {
      return { delivered: 0, dropped: 0, retryNeeded: true };
    }
    acquired = true;
    lockVersion = lockRes.version;

    const busyAgents = new Set<string>();
    const inboxPrefix: TupleKey = ["h", input.hostId, "inbox"];
    let cursor: string | null = null;

    for (let pageIdx = 0; pageIdx < 16; pageIdx++) {
      const page = await db.scan(cursor ?? inboxPrefix, { limit: 64 });
      if (page.entries.length === 0) break;

      for (const entry of page.entries) {
        const entryVal = isRecord(entry.value) ? entry.value : null;
        const submissionId = typeof entryVal?.submissionId === "string" ? entryVal.submissionId : null;
        const agentId = typeof entryVal?.agentId === "string" ? entryVal.agentId : null;
        if (!submissionId || !agentId) continue;

        if (busyAgents.has(agentId)) {
          retryNeeded = true;
          continue;
        }

        const kSub = subKey(input.hostId, submissionId);
        const subRes = await db.get(kSub);
        const record = subRes.found ? parseInboxSubmissionRecord(subRes.value) : null;

        if (
          !record ||
          subRes.version === undefined ||
          (record.state !== "queued" && record.state !== "claiming")
        ) {
          // Stale index entry (already cancelled/delivered/dropped); remove cleanly.
          await db.rm(entry.key).catch(() => {});
          continue;
        }

        // Atomically claim (`queued -> claiming`) or fence an existing `claiming` takeover
        // BEFORE dispatching to axod so neither a concurrent `agents_cancel` nor an expired
        // prior drainer can roll back an active in-flight delivery.
        const claimedFromQueued = record.state === "queued";
        const claimingDoc: InboxSubmissionRecord = {
          ...record,
          state: "claiming",
          updatedAt: new Date().toISOString(),
        };
        const claimRes = await db.put(kSub, claimingDoc, { expectedVersion: subRes.version });
        if (!claimRes.swapped) {
          // Lost race to `agents_cancel` or another drainer; re-check on next pass.
          continue;
        }
        const claimed = claimingDoc;
        let claimedVersion: LamportVersion | undefined = claimRes.version;
        if (claimedVersion === undefined) {
          const refreshed = await db.get(kSub);
          if (refreshed.found && refreshed.version !== undefined) {
            claimedVersion = refreshed.version;
          }
        }

        const outcome = await input.sendToHost(claimed);

        if (outcome.kind === "unknown") {
          // Dispatch outcome is uncertain (e.g. -32004 timeout/disconnect mid-flight):
          // keep `claiming` so cancel cannot falsely certify non-execution; retry later.
          return { delivered, dropped, retryNeeded: true };
        }

        if (outcome.kind === "offline") {
          // Only roll back `claiming -> queued` when this drain freshly claimed a queued record
          // and still owns the CAS version (never roll back crash-recovered claiming items).
          if (claimedFromQueued && claimedVersion !== undefined) {
            await db
              .put(kSub, { ...claimed, state: "queued", updatedAt: new Date().toISOString() }, { expectedVersion: claimedVersion })
              .catch(() => {});
          }
          return { delivered, dropped, retryNeeded: false };
        }

        if (outcome.kind === "busy") {
          // Preserve per-agent FIFO: roll back only freshly claimed items and retry via alarm.
          if (claimedFromQueued && claimedVersion !== undefined) {
            await db
              .put(kSub, { ...claimed, state: "queued", updatedAt: new Date().toISOString() }, { expectedVersion: claimedVersion })
              .catch(() => {});
          }
          busyAgents.add(agentId);
          retryNeeded = true;
          continue;
        }

        if (outcome.kind === "accepted") {
          const settled = await settleInboxItem(db, input.hostId, entry.key, claimed, {
            state: "delivered",
            deliveredAt: outcome.deliveredAt,
            axodSubmissionId: outcome.axodSubmissionId,
          });
          if (settled) delivered++;
          else retryNeeded = true;
          continue;
        }

        if (outcome.kind === "permanentRefusal") {
          const settled = await settleInboxItem(db, input.hostId, entry.key, claimed, {
            state: "dropped",
            error: { code: outcome.code, message: outcome.message },
          });
          if (settled) dropped++;
          else retryNeeded = true;
          continue;
        }
      }

      if (!page.cursor) break;
      cursor = page.cursor;
    }

    return { delivered, dropped, retryNeeded };
  } catch {
    return { delivered, dropped, retryNeeded: true };
  } finally {
    if (acquired) {
      await db.rm(kLock, lockVersion !== undefined ? { expectedVersion: lockVersion } : undefined).catch(() => {});
    }
    disposeDb(db);
  }
}

async function settleInboxItem(
  db: KeystoneInboxTable,
  hostId: string,
  kInbox: TupleKey,
  initialRecord: InboxSubmissionRecord,
  patch:
    | { readonly state: "delivered"; readonly deliveredAt: string; readonly axodSubmissionId: string }
    | { readonly state: "dropped"; readonly error: { readonly code: string; readonly message: string } },
): Promise<boolean> {
  const kSub = subKey(hostId, initialRecord.id);
  const kQlen = qlenKey(hostId, initialRecord.agentId);

  for (let attempt = 0; attempt < 6; attempt++) {
    const subRes = await db.get(kSub);
    if (!subRes.found || subRes.version === undefined) {
      await db.rm(kInbox).catch(() => {});
      return false;
    }
    const current = parseInboxSubmissionRecord(subRes.value);
    if (!current || (current.state !== "queued" && current.state !== "claiming")) {
      await db.rm(kInbox).catch(() => {});
      return false;
    }

    const qlenRes = await db.get(kQlen);
    const currentLen =
      qlenRes.found && typeof qlenRes.value === "number" && Number.isInteger(qlenRes.value)
        ? qlenRes.value
        : 0;

    const nowIso = new Date().toISOString();
    const updated: InboxSubmissionRecord =
      patch.state === "delivered"
        ? {
            ...current,
            state: "delivered",
            deliveredAt: patch.deliveredAt,
            axodSubmissionId: patch.axodSubmissionId,
            updatedAt: nowIso,
          }
        : {
            ...current,
            state: "dropped",
            error: patch.error,
            updatedAt: nowIso,
          };

    const qlenCheck: TxCheck =
      qlenRes.found && qlenRes.version !== undefined
        ? { key: kQlen, expectedVersion: qlenRes.version }
        : { key: kQlen, ifAbsent: true };
    const qlenOp: TxOp =
      currentLen > 1
        ? { op: "put", key: kQlen, value: currentLen - 1 }
        : { op: "rm", key: kQlen };

    const txRes = await db.tx({
      group: groupFor(hostId),
      checks: [{ key: kSub, expectedVersion: subRes.version }, qlenCheck],
      ops: [
        { op: "put", key: kSub, value: updated },
        { op: "rm", key: kInbox },
        qlenOp,
      ],
    });

    if (txRes.committed) return true;
  }
  return false;
}

export function inboxRecordOrigin(record: InboxSubmissionRecord): MessageOrigin | undefined {
  if (!record.originJson) return undefined;
  try {
    const parsed = messageOriginSchema.safeParse(JSON.parse(record.originJson));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export function isPermanentRefusalCode(code: string): boolean {
  return PERMANENT_REFUSAL_CODES.has(code);
}

function parseInboxSubmissionRecord(value: unknown): InboxSubmissionRecord | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.id !== "string" ||
    typeof value.clientId !== "string" ||
    typeof value.agentId !== "string" ||
    typeof value.requestId !== "string" ||
    typeof value.fingerprint !== "string" ||
    typeof value.delivery !== "string" ||
    typeof value.text !== "string" ||
    typeof value.state !== "string" ||
    typeof value.createdAt !== "string" ||
    typeof value.createdAtMs !== "number" ||
    typeof value.updatedAt !== "string"
  ) {
    return null;
  }
  return value as unknown as InboxSubmissionRecord;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
