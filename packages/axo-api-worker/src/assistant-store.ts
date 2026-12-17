import { ASSISTANT_CONFLICT, type AssistantRequest, type AssistantSnapshot } from "@axo/protocol";
import type { Reference } from "./branch-store";

export type AssistantOutcome = { result: AssistantSnapshot } | { error: { code: number; message: string } };

type Bind = Extract<AssistantRequest, { op: "bind" }>;
const LEASE_MS = 60_000;
const snapshot = (session: Reference | null, claimed = false): AssistantOutcome => ({ result: { session, claimed } });
const conflict = (message: string): AssistantOutcome => ({ error: { code: ASSISTANT_CONFLICT, message } });

/** An account holds either one expiring creation attempt or one persistent session reference.
 * All transitions are synchronous so the account can recheck ownership after any host RPC. */
export class AssistantStore {
  constructor(private readonly sql: SqlStorage) {
    sql.exec(`CREATE TABLE IF NOT EXISTS account_assistant (
      singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
      token TEXT, expires INTEGER, host_id TEXT, session_id TEXT,
      CHECK((token IS NOT NULL AND expires IS NOT NULL AND host_id IS NULL AND session_id IS NULL)
         OR (token IS NULL AND expires IS NULL AND host_id IS NOT NULL AND session_id IS NOT NULL)))`);
  }

  current(): Reference | null {
    return this.sql.exec<Reference>(`SELECT host_id AS hostId, session_id AS sessionId
      FROM account_assistant WHERE host_id IS NOT NULL`).toArray()[0] ?? null;
  }

  resolve(request: Exclude<AssistantRequest, Bind>): AssistantOutcome {
    if (request.op === "release") this.sql.exec("DELETE FROM account_assistant WHERE token=?", request.token);
    const current = this.current();
    if (current || request.op !== "claim") return snapshot(current);
    const now = Date.now();
    const granted = this.sql.exec(`INSERT INTO account_assistant(singleton, token, expires) VALUES (1, ?, ?)
      ON CONFLICT(singleton) DO UPDATE SET token=excluded.token, expires=excluded.expires
      WHERE token=excluded.token OR expires<=?`, request.token, now + LEASE_MS, now);
    return granted.rowsWritten ? snapshot(null, true) : conflict("Another client is starting Axo. Try again shortly.");
  }

  bind(request: Bind): AssistantOutcome {
    const { hostId, sessionId, token } = request;
    const bound = this.sql.exec(`UPDATE account_assistant SET host_id=?, session_id=?, token=NULL, expires=NULL
      WHERE token=? AND expires>?`, hostId, sessionId, token, Date.now());
    if (!bound.rowsWritten) return conflict("The assistant reservation expired or changed. Reopen Axo.");
    return snapshot({ hostId, sessionId });
  }

  forget(ref: Reference) {
    return this.sql.exec("DELETE FROM account_assistant WHERE host_id=? AND session_id=?", ref.hostId, ref.sessionId).rowsWritten > 0;
  }

  revokeHost(hostId: string) {
    return this.sql.exec("DELETE FROM account_assistant WHERE host_id=?", hostId).rowsWritten > 0;
  }

  replace(source: Reference, child: Reference) {
    this.sql.exec("UPDATE account_assistant SET session_id=?, host_id=? WHERE host_id=? AND session_id=?",
      child.sessionId, child.hostId, source.hostId, source.sessionId);
  }
}
