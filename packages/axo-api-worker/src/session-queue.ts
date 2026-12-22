import {
  changeQueue, LIMITS, QUEUE_CONFLICT, queuePromptText, SYNC,
  type ClientRecord, type QueueItem, type QueueRequest, type QueueSnapshot, type SessionStatus,
} from "@axo/protocol";
import type { HostCommandOutcome } from "./host-do";

type QueueHost = {
  status(sessionId: string): SessionStatus | undefined;
  changed(sessionId: string, revision: number): void;
  dispatch(sessionId: string, id: string, text: string, attachments: QueueItem["attachments"], steer: boolean): Promise<HostCommandOutcome>;
  schedule(): Promise<void>;
};

// Acknowledgement and turn completion are independent. For instance, an ack
// can arrive while the host still advertises the ready state of the last turn.
type StoredQueue = QueueSnapshot & {
  gate: string | null; // commandId until work starts, then "working" until ready
  deadline: number | null;
};
type QueueRow = { revision: number; items: string; gate: string | null; next_at: number | null };
const conflict = { error: { code: QUEUE_CONFLICT, message: "This queue changed. Check its latest order and try again." } };
const snapshot = ({ revision, items }: StoredQueue): QueueSnapshot => ({ revision, items });

/** The account's HostDO serializes each mutation and claims at most one prompt
 * per Session before yielding to its daemon. No browser is needed to drain it. */
export class SessionQueues {
  private readonly sql: SqlStorage;
  private readonly pending = new Set<string>();
  private loaded = false;
  private readonly host: QueueHost;
  private readonly ctx: DurableObjectState;

  constructor(ctx: DurableObjectState, host: QueueHost) {
    this.ctx = ctx;
    this.sql = ctx.storage.sql;
    this.host = host;
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    for (const row of this.sql.exec<{ session_id: string }>("SELECT session_id FROM session_queues WHERE gate IS NOT NULL OR items <> '[]'"))
      this.pending.add(row.session_id);
  }

  /** A dispatch gate can outlive a fast turn if its two status events coalesced.
   * Only the stored items are follow-ups that could be stranded by replacing a session. */
  hasPending(sessionId: string) {
    this.ensureLoaded();
    return this.pending.has(sessionId) && this.read(sessionId).items.length > 0;
  }

  /** A newly created session may confirm readiness before its first manifest arrives. */
  enqueueEdit(hostId: string, sessionId: string, id: string, edit: { text: string; skill?: string }, ready: boolean): boolean {
    const state = this.read(sessionId);
    if (state.revision !== 0) return false;
    const next = changeQueue(state, { op: "enqueue", hostId, sessionId, id, ...edit, attachments: [], revision: 0 });
    if (!next) return false;
    const queued = { ...state, ...next };
    if (ready) this.claim(sessionId, queued, queued.items[0]!, "ready");
    else this.advance(sessionId, queued, true);
    return true;
  }

  revision(sessionId: string): number | undefined {
    return this.sql.exec<{ revision: number }>("SELECT revision FROM session_queues WHERE session_id = ?", sessionId).toArray()[0]?.revision;
  }

  private read(sessionId: string): StoredQueue {
    const row = this.sql.exec<QueueRow>("SELECT revision, items, gate, next_at FROM session_queues WHERE session_id = ?", sessionId).toArray()[0];
    return row ? { revision: row.revision, items: JSON.parse(row.items), gate: row.gate, deadline: row.next_at }
      : { revision: 0, items: [], gate: null, deadline: null };
  }

  private persist(sessionId: string, state: StoredQueue, notify: boolean): void {
    this.ensureLoaded();
    this.sql.exec("INSERT OR REPLACE INTO session_queues(session_id, revision, items, gate, next_at) VALUES (?, ?, ?, ?, ?)",
      sessionId, state.revision, JSON.stringify(state.items), state.gate, state.deadline);
    if (state.items.length || state.gate) this.pending.add(sessionId);
    else this.pending.delete(sessionId);
    if (notify) this.host.changed(sessionId, state.revision);
  }

  request(request: QueueRequest): HostCommandOutcome {
    const { sessionId } = request;
    const current = this.read(sessionId);
    if (request.op === "list") return { result: snapshot(current) };
    const next = changeQueue(current, request);
    if (!next) return conflict;
    if ((request.op === "enqueue" || request.op === "save")
      && new TextEncoder().encode(JSON.stringify(next)).length > SYNC.clientBytes - 4096)
      return { error: { code: -32602, message: "This queue is full. Shorten a message or remove one first." } };
    const state = { ...current, ...next };
    const item = state.items.find(item => item.id === request.id);
    const steer = (request.op === "steer" || request.op === "retry") && item?.state === "sending";
    if (steer) {
      const status = this.host.status(sessionId);
      if (status !== "working" && status !== "ready")
        return { error: { code: -32005, message: "Wait for the session to reconnect or answer its question before steering." } };
      this.claim(sessionId, state, item, status);
    } else {
      if ((request.op === "retry" || request.op === "delete") && state.gate === request.id) state.gate = null;
      this.advance(sessionId, state, true);
    }
    return { result: snapshot(state) };
  }

  /** Only an actual turn transition releases the next prompt. A duplicate
   * ready notification, an ack, or another tab listing the queue cannot. */
  status(sessionId: string, status: SessionStatus): void {
    this.ensureLoaded();
    if (!this.pending.has(sessionId)) return;
    const state = this.read(sessionId);
    if (state.gate && (status === "working" || status === "needsAttention" || status === "starting")) {
      if (state.gate !== "working") {
        state.gate = "working";
        this.persist(sessionId, state, false);
      }
    } else if (status === "ready") {
      if (state.gate === "working") {
        state.gate = null;
        this.persist(sessionId, state, false);
      }
      this.advance(sessionId, state, false);
    }
  }

  private advance(sessionId: string, state: StoredQueue, changed: boolean): void {
    const head = state.items[0];
    if (!state.gate && head?.state === "queued" && !head.editing
      && !state.items.some(r => r.state === "sending" || r.state === "uncertain")
      && this.host.status(sessionId) === "ready") {
      if (!changed) state.revision++;
      this.claim(sessionId, state, head, "ready");
    } else if (changed) this.persist(sessionId, state, true);
  }

  private claim(sessionId: string, state: StoredQueue, item: QueueItem, status: "working" | "ready"): void {
    state.items = state.items.map(r => r.id === item.id ? { ...r, state: "sending" } : r);
    if (status === "ready") state.gate = item.id;
    state.deadline = Date.now() + LIMITS.deadlineMs + 1000;
    this.persist(sessionId, state, true);
    this.ctx.waitUntil(this.host.schedule());
    this.ctx.waitUntil(this.send(sessionId, item));
  }

  private async send(sessionId: string, item: QueueItem): Promise<void> {
    const outcome = await this.host.dispatch(sessionId, item.id, queuePromptText(item), item.attachments, item.delivery === "steer")
      .catch(() => ({ error: { code: -32004 } }));
    if ("result" in outcome) this.settle(sessionId, item.id, "accepted");
    else this.settle(sessionId, item.id, [-32003, -32004, -32008].includes(outcome.error.code) ? "uncertain" : "failed");
  }

  private settle(sessionId: string, id: string, result: "accepted" | "uncertain" | "failed"): void {
    // Another client can edit the tail while the command is in flight.
    const state = this.read(sessionId);
    const item = state.items.find(r => r.id === id);
    if (!item || (item.state !== "sending" && !(item.state === "uncertain" && result === "accepted"))) return;
    if (item.state === "sending") state.deadline = null;
    if (result === "accepted") state.items = state.items.filter(r => r.id !== id);
    else {
      item.state = result;
      if (result === "failed" && state.gate === id) state.gate = null;
    }
    state.revision++;
    this.advance(sessionId, state, true);
  }

  /** A durable receipt can reconcile a lost RPC reply. Never replay a timed-out
   * command automatically on a harness that might already have acted on it. */
  committed(sessionId: string, records: ClientRecord[]): void {
    this.ensureLoaded();
    if (!this.pending.has(sessionId)) return;
    for (const { line } of records) {
      if (!line.includes("axo.command")) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (entry?.type === "custom" && ["axo.command", "axo.command.queued", "axo.command.cancelled"].includes(entry.customType)
        && typeof entry.data?.commandId === "string") this.settle(sessionId, entry.data.commandId, "accepted");
    }
  }

  expire(): void {
    for (const { session_id } of this.sql.exec<{ session_id: string }>(
      "SELECT session_id FROM session_queues WHERE next_at <= ? LIMIT 32", Date.now()).toArray()) {
      const item = this.read(session_id).items.find(r => r.state === "sending");
      if (item) this.settle(session_id, item.id, "uncertain");
    }
  }
}
