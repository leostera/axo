export type SupervisionEvent = "completed" | "blocked" | "failed";
export type SupervisionDelivery = "followUp" | "steer";

export const CANONICAL_SUPERVISION_EVENTS: readonly SupervisionEvent[] = [
  "completed",
  "blocked",
  "failed",
];

export type AgentRef = {
  hostId: string;
  sessionId: string;
};

export type StoredSupervision = {
  id: string;
  supervisor: AgentRef;
  worker: AgentRef;
  on: SupervisionEvent[];
  delivery: SupervisionDelivery;
  once: boolean;
  createdAt: string;
  updatedAt: string;
};

export type SupervisionUpsertInput = {
  supervisor: AgentRef;
  worker: AgentRef;
  on?: readonly SupervisionEvent[];
  delivery?: SupervisionDelivery;
  once?: boolean;
  now?: number;
};

export type SupervisionUpsertOutcome =
  | { ok: true; supervision: StoredSupervision; created: boolean }
  | { ok: false; code: "unsupported" | "limitExceeded"; message: string };

export type SupervisionRemoveInput = {
  supervisionId?: string;
  supervisor?: AgentRef;
  worker?: AgentRef;
  /** Match links where the agent is either supervisor or worker. */
  involving?: AgentRef;
};

export type SupervisionRemoveOutcome = {
  removed: boolean;
  supervisionId?: string;
  supervisionIds: string[];
  removedCount: number;
};

export type SupervisionListFilter = {
  supervisor?: AgentRef;
  worker?: AgentRef;
  /** Match links where the agent is either supervisor or worker. */
  involving?: AgentRef;
};

function filterClause(filter: SupervisionListFilter | SupervisionRemoveInput): { clause: string; params: unknown[] } | null {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (filter.involving) {
    clauses.push("((supervisor_host_id = ? AND supervisor_session_id = ?) OR (worker_host_id = ? AND worker_session_id = ?))");
    params.push(filter.involving.hostId, filter.involving.sessionId, filter.involving.hostId, filter.involving.sessionId);
  }
  if (filter.supervisor) {
    clauses.push("(supervisor_host_id = ? AND supervisor_session_id = ?)");
    params.push(filter.supervisor.hostId, filter.supervisor.sessionId);
  }
  if (filter.worker) {
    clauses.push("(worker_host_id = ? AND worker_session_id = ?)");
    params.push(filter.worker.hostId, filter.worker.sessionId);
  }
  return clauses.length > 0 ? { clause: clauses.join(" AND "), params } : null;
}

type SupervisionRow = {
  id: string;
  supervisor_host_id: string;
  supervisor_session_id: string;
  worker_host_id: string;
  worker_session_id: string;
  events_json: string;
  delivery: string;
  once: number;
  created_at: number;
  updated_at: number;
};

const MAX_SUPERVISIONS = 2_048;

function sameRef(a: AgentRef, b: AgentRef): boolean {
  return a.hostId === b.hostId && a.sessionId === b.sessionId;
}

function normalizeEvents(events?: readonly SupervisionEvent[]): SupervisionEvent[] {
  const input = events && events.length > 0 ? events : CANONICAL_SUPERVISION_EVENTS;
  const set = new Set<SupervisionEvent>(input);
  return CANONICAL_SUPERVISION_EVENTS.filter((event) => set.has(event));
}

function rowToStored(row: SupervisionRow): StoredSupervision {
  const parsed = JSON.parse(row.events_json) as SupervisionEvent[];
  const delivery: SupervisionDelivery = row.delivery === "steer" ? "steer" : "followUp";
  return {
    id: row.id,
    supervisor: { hostId: row.supervisor_host_id, sessionId: row.supervisor_session_id },
    worker: { hostId: row.worker_host_id, sessionId: row.worker_session_id },
    on: normalizeEvents(parsed),
    delivery,
    once: row.once !== 0,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

/**
 * Durable Erlang/OTP-style agent supervision table, owned per account by `AxoAccountManager`.
 * Pure agent-to-agent monitoring with zero coupling to projects or higher-level workspaces.
 */
export class SupervisionStore {
  private readonly sql: SqlStorage;

  constructor(private readonly storage: DurableObjectStorage) {
    this.sql = storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS agent_supervisions (
      id TEXT PRIMARY KEY,
      supervisor_host_id TEXT NOT NULL,
      supervisor_session_id TEXT NOT NULL,
      worker_host_id TEXT NOT NULL,
      worker_session_id TEXT NOT NULL,
      events_json TEXT NOT NULL,
      delivery TEXT NOT NULL,
      once INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(supervisor_host_id, supervisor_session_id, worker_host_id, worker_session_id)
    )`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS agent_supervisions_by_worker
      ON agent_supervisions(worker_host_id, worker_session_id)`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS agent_supervisions_by_supervisor
      ON agent_supervisions(supervisor_host_id, supervisor_session_id)`);
  }

  upsert(input: SupervisionUpsertInput): SupervisionUpsertOutcome {
    if (sameRef(input.supervisor, input.worker)) {
      return {
        ok: false,
        code: "unsupported",
        message: "An agent cannot supervise itself.",
      };
    }
    const events = normalizeEvents(input.on);
    if (events.length === 0) {
      return {
        ok: false,
        code: "unsupported",
        message: "At least one supervision event must be specified.",
      };
    }
    const delivery: SupervisionDelivery = input.delivery ?? "followUp";
    const once = input.once === true ? 1 : 0;
    const now = input.now ?? Date.now();
    const eventsJson = JSON.stringify(events);

    return this.storage.transactionSync(() => {
      const existing = this.sql.exec<SupervisionRow>(
        `SELECT * FROM agent_supervisions
         WHERE supervisor_host_id = ?1 AND supervisor_session_id = ?2
           AND worker_host_id = ?3 AND worker_session_id = ?4
         LIMIT 1`,
        input.supervisor.hostId,
        input.supervisor.sessionId,
        input.worker.hostId,
        input.worker.sessionId,
      ).toArray()[0];

      if (existing) {
        this.sql.exec(
          `UPDATE agent_supervisions
           SET events_json = ?1, delivery = ?2, once = ?3, updated_at = ?4
           WHERE id = ?5`,
          eventsJson,
          delivery,
          once,
          now,
          existing.id,
        );
        const updated = this.sql.exec<SupervisionRow>(
          "SELECT * FROM agent_supervisions WHERE id = ?",
          existing.id,
        ).one();
        return { ok: true, supervision: rowToStored(updated), created: false };
      }

      const count = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM agent_supervisions").one().n;
      if (count >= MAX_SUPERVISIONS) {
        return {
          ok: false,
          code: "limitExceeded",
          message: `Account reached the maximum of ${MAX_SUPERVISIONS} active supervisions.`,
        };
      }

      const id = `sup_${crypto.randomUUID()}`;
      this.sql.exec(
        `INSERT INTO agent_supervisions (
          id, supervisor_host_id, supervisor_session_id,
          worker_host_id, worker_session_id,
          events_json, delivery, once, created_at, updated_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)`,
        id,
        input.supervisor.hostId,
        input.supervisor.sessionId,
        input.worker.hostId,
        input.worker.sessionId,
        eventsJson,
        delivery,
        once,
        now,
      );
      const inserted = this.sql.exec<SupervisionRow>(
        "SELECT * FROM agent_supervisions WHERE id = ?",
        id,
      ).one();
      return { ok: true, supervision: rowToStored(inserted), created: true };
    });
  }

  remove(input: SupervisionRemoveInput): SupervisionRemoveOutcome {
    return this.storage.transactionSync(() => {
      if (input.supervisionId) {
        const row = this.sql.exec<SupervisionRow>(
          "SELECT * FROM agent_supervisions WHERE id = ?",
          input.supervisionId,
        ).toArray()[0];
        if (!row) return { removed: false, supervisionIds: [], removedCount: 0 };
        if (
          input.supervisor &&
          (row.supervisor_host_id !== input.supervisor.hostId ||
            row.supervisor_session_id !== input.supervisor.sessionId)
        ) {
          return { removed: false, supervisionIds: [], removedCount: 0 };
        }
        if (
          input.worker &&
          (row.worker_host_id !== input.worker.hostId ||
            row.worker_session_id !== input.worker.sessionId)
        ) {
          return { removed: false, supervisionIds: [], removedCount: 0 };
        }
        if (input.involving) {
          const isSupervisor = row.supervisor_host_id === input.involving.hostId
            && row.supervisor_session_id === input.involving.sessionId;
          const isWorker = row.worker_host_id === input.involving.hostId
            && row.worker_session_id === input.involving.sessionId;
          if (!isSupervisor && !isWorker) {
            return { removed: false, supervisionIds: [], removedCount: 0 };
          }
        }
        this.sql.exec("DELETE FROM agent_supervisions WHERE id = ?", row.id);
        return { removed: true, supervisionId: row.id, supervisionIds: [row.id], removedCount: 1 };
      }

      const filter = filterClause(input);
      if (!filter) return { removed: false, supervisionIds: [], removedCount: 0 };
      const rows = this.sql.exec<{ id: string }>(
        `SELECT id FROM agent_supervisions WHERE ${filter.clause} ORDER BY created_at ASC, id ASC`,
        ...filter.params,
      ).toArray();
      const ids = rows.map((row) => row.id);
      if (ids.length === 0) return { removed: false, supervisionIds: [], removedCount: 0 };
      this.sql.exec(
        `DELETE FROM agent_supervisions WHERE ${filter.clause}`,
        ...filter.params,
      );
      return {
        removed: true,
        ...(ids.length === 1 ? { supervisionId: ids[0] } : {}),
        supervisionIds: ids,
        removedCount: ids.length,
      };
    });
  }

  /** Atomically consumes a one-shot (`once = 1`) supervision link, returning true only once. */
  consumeOnce(id: string): boolean {
    return this.sql.exec("DELETE FROM agent_supervisions WHERE id = ? AND once = 1", id).rowsWritten > 0;
  }

  list(filter?: SupervisionListFilter): StoredSupervision[] {
    const clause = filter ? filterClause(filter) : null;
    if (!clause) {
      return this.sql.exec<SupervisionRow>(
        "SELECT * FROM agent_supervisions ORDER BY created_at ASC, id ASC",
      ).toArray().map(rowToStored);
    }
    return this.sql.exec<SupervisionRow>(
      `SELECT * FROM agent_supervisions WHERE ${clause.clause} ORDER BY created_at ASC, id ASC`,
      ...clause.params,
    ).toArray().map(rowToStored);
  }

  forWorker(worker: AgentRef): StoredSupervision[] {
    return this.sql.exec<SupervisionRow>(
      `SELECT * FROM agent_supervisions
       WHERE worker_host_id = ?1 AND worker_session_id = ?2
       ORDER BY created_at ASC, id ASC`,
      worker.hostId,
      worker.sessionId,
    ).toArray().map(rowToStored);
  }

  removeAgent(ref: AgentRef): number {
    return this.sql.exec(
      `DELETE FROM agent_supervisions
       WHERE (supervisor_host_id = ?1 AND supervisor_session_id = ?2)
          OR (worker_host_id = ?1 AND worker_session_id = ?2)`,
      ref.hostId,
      ref.sessionId,
    ).rowsWritten;
  }

  revokeHost(hostId: string): number {
    return this.sql.exec(
      "DELETE FROM agent_supervisions WHERE supervisor_host_id = ?1 OR worker_host_id = ?1",
      hostId,
    ).rowsWritten;
  }

  /** On non-fork branch replacement, preserve active supervision links on the replacement tip. */
  branch(source: AgentRef, child: AgentRef, fork: boolean): void {
    if (fork || sameRef(source, child)) return;
    const now = Date.now();
    // Avoid creating a self-loop or UNIQUE collision if child is already linked.
    this.sql.exec(
      `DELETE FROM agent_supervisions
       WHERE (supervisor_host_id = ?1 AND supervisor_session_id = ?2
              AND worker_host_id = ?3 AND worker_session_id = ?4)
          OR (worker_host_id = ?1 AND worker_session_id = ?2
              AND supervisor_host_id = ?3 AND supervisor_session_id = ?4)`,
      source.hostId,
      source.sessionId,
      child.hostId,
      child.sessionId,
    );
    this.sql.exec(
      `UPDATE OR IGNORE agent_supervisions
       SET supervisor_host_id = ?3, supervisor_session_id = ?4, updated_at = ?5
       WHERE supervisor_host_id = ?1 AND supervisor_session_id = ?2`,
      source.hostId,
      source.sessionId,
      child.hostId,
      child.sessionId,
      now,
    );
    this.sql.exec(
      `UPDATE OR IGNORE agent_supervisions
       SET worker_host_id = ?3, worker_session_id = ?4, updated_at = ?5
       WHERE worker_host_id = ?1 AND worker_session_id = ?2`,
      source.hostId,
      source.sessionId,
      child.hostId,
      child.sessionId,
      now,
    );
    this.removeAgent(source);
  }
}
