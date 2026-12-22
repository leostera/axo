import {
  composeProjectInstructions,
  DEFAULT_PROJECT_DEFAULTS,
  type ProjectDefaults,
  type SessionContext,
  type SessionContextRequest,
  type SessionContextSnapshot,
} from "@axo/protocol";
import type { Reference } from "./branch-store";

type State = { revision: number; assignment: string };

/** The account owns the role. Keep the command trail separate from the transcript and
 * store each revision once, even when a long project brief spans many prompts. */
export class SessionContexts {
  private readonly sql: SqlStorage;

  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly projectDefaults?: () => ProjectDefaults,
  ) {
    this.sql = storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS context_hosts (host_id TEXT PRIMARY KEY, generation TEXT NOT NULL)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS context_pending (
      host_id TEXT NOT NULL, session_id TEXT NOT NULL, PRIMARY KEY(host_id,session_id))`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS session_context (
      host_id TEXT, session_id TEXT, revision INTEGER, assignment TEXT NOT NULL, confirmed INTEGER,
      PRIMARY KEY(host_id, session_id))`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS context_history (
      host_id TEXT, session_id TEXT, revision INTEGER, assignment TEXT NOT NULL,
      PRIMARY KEY(host_id, session_id, revision))`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS context_receipts (
      host_id TEXT, session_id TEXT, command_id TEXT, revision INTEGER,
      PRIMARY KEY(host_id, session_id, command_id))`);
  }

  // Only upgraded daemons opt in. Seed existing projects once and replay offline changes
  // on reconnect. Pending rows are references, never stale copies of project instructions.
  ready(hostId: string, generation: string) {
    this.sql.exec("INSERT OR REPLACE INTO context_hosts VALUES(?,?)", hostId, generation);
    this.sql.exec(`INSERT OR IGNORE INTO context_pending
      SELECT host_id, session_id FROM (
        SELECT host_id,session_id FROM project_sessions WHERE host_id=?1
        UNION ALL SELECT host_id,session_id FROM account_assistant WHERE host_id=?1)
      WHERE session_id NOT IN (SELECT session_id FROM session_context WHERE host_id=?1 AND confirmed IS NOT NULL)`,
      hostId);
  }

  invalidate(refs: Reference[], projectId?: string) {
    if (projectId) this.sql.exec(`INSERT OR IGNORE INTO context_pending
      SELECT host_id,session_id FROM project_sessions WHERE project_id=?`, projectId);
    if (refs.length) this.sql.exec(`INSERT OR IGNORE INTO context_pending
      SELECT json_extract(value,'$.hostId'),json_extract(value,'$.sessionId') FROM json_each(?)`,
      JSON.stringify(refs.map(({ hostId, sessionId }) => ({ hostId, sessionId }))));
    return this.sql.exec<{ hostId: string; generation: string }>(`
      SELECT host_id AS hostId,generation FROM context_hosts JOIN account_hosts USING(host_id)
      WHERE generation=host_generation AND revoked_at IS NULL AND EXISTS
        (SELECT 1 FROM context_pending p WHERE p.host_id=context_hosts.host_id)`).toArray();
  }

  invalidateAllProjects() {
    this.sql.exec(`INSERT OR IGNORE INTO context_pending
      SELECT s.host_id, s.session_id
      FROM project_sessions s
      JOIN projects p ON p.id = s.project_id
      WHERE NOT json_extract(p.metadata, '$.archived')`);
    return this.sql.exec<{ hostId: string; generation: string }>(`
      SELECT host_id AS hostId, generation FROM context_hosts JOIN account_hosts USING(host_id)
      WHERE generation = host_generation AND revoked_at IS NULL AND EXISTS
        (SELECT 1 FROM context_pending p WHERE p.host_id = context_hosts.host_id)`).toArray();
  }

  pending(hostId: string, after: number) {
    return this.sql.exec<{ cursor: number; sessionId: string }>(`
      SELECT rowid AS cursor,session_id AS sessionId FROM context_pending
      WHERE host_id=? AND rowid>? ORDER BY rowid LIMIT 16`, hostId, after).toArray();
  }

  // The daemon cleared its files when the pairing changed. Redeliver current roles
  // on its next authenticated connection, retaining historical message receipts.
  rePair(hostId: string) {
    this.sql.exec("DELETE FROM context_hosts WHERE host_id=?", hostId);
    this.sql.exec("UPDATE session_context SET confirmed=NULL WHERE host_id=?", hostId);
  }

  forgetHost(hostId: string) {
    for (const table of ["context_hosts", "context_pending", "context_receipts", "context_history", "session_context"])
      this.sql.exec(`DELETE FROM ${table} WHERE host_id=?`, hostId);
  }

  private assignment({ hostId, sessionId }: Reference) {
    const row = this.sql.exec<{ role: "assistant" | "coordinator" | "member"; metadata: string | null }>(`
      SELECT 'assistant' AS role, NULL AS metadata FROM account_assistant WHERE host_id=?1 AND session_id=?2
      UNION ALL
      SELECT CASE WHEN c.project_id IS NULL THEN 'member' ELSE 'coordinator' END, p.metadata
      FROM project_sessions s JOIN projects p ON p.id=s.project_id
      LEFT JOIN project_coordinators c ON c.project_id=s.project_id AND c.host_id=s.host_id AND c.session_id=s.session_id
      WHERE s.host_id=?1 AND s.session_id=?2 AND NOT json_extract(p.metadata,'$.archived') LIMIT 1`,
      hostId, sessionId).toArray()[0];
    if (!row) return { role: "none" as const };
    if (row.role === "assistant") return { role: row.role };
    const { id, name, instructions } = JSON.parse(row.metadata!);
    const defaults = this.projectDefaults?.() ?? DEFAULT_PROJECT_DEFAULTS;
    const composed = composeProjectInstructions({
      role: row.role,
      projectInstructions: instructions,
      defaults,
    });
    return { role: row.role, projectId: id, projectName: name, instructions: composed };
  }

  current(ref: Reference): SessionContext {
    const assignment = this.assignment(ref);
    const previous = this.sql.exec<State>(
      "SELECT revision, assignment FROM session_context WHERE host_id=? AND session_id=?", ref.hostId, ref.sessionId).toArray()[0];
    // Ordinary sessions have no sidecar. Once assigned, removal needs an explicit tombstone.
    if (!previous && assignment.role === "none") {
      this.sql.exec("DELETE FROM context_pending WHERE host_id=? AND session_id=?", ref.hostId, ref.sessionId);
      return { role: "none", revision: 0 };
    }
    const encoded = JSON.stringify(assignment);
    if (previous?.assignment === encoded) return { ...assignment, revision: previous.revision };
    const revision = Math.max(Date.now(), (previous?.revision ?? 0) + 1);
    this.sql.exec(`INSERT INTO session_context(host_id,session_id,revision,assignment) VALUES(?,?,?,?)
      ON CONFLICT(host_id,session_id) DO UPDATE SET revision=excluded.revision, assignment=excluded.assignment`,
      ref.hostId, ref.sessionId, revision, encoded);
    return { ...assignment, revision };
  }

  inspect(ref: SessionContextRequest): SessionContextSnapshot {
    const current = this.current(ref);
    const revision = ref.commandId
      ? this.sql.exec<{ revision: number }>(
        "SELECT revision FROM context_receipts WHERE host_id=? AND session_id=? AND command_id=?",
        ref.hostId, ref.sessionId, ref.commandId).toArray()[0]?.revision
      : this.sql.exec<{ revision: number | null }>(
        "SELECT confirmed AS revision FROM session_context WHERE host_id=? AND session_id=?",
        ref.hostId, ref.sessionId).toArray()[0]?.revision;
    if (!revision) return { current, supplied: null };
    const saved = this.sql.exec<{ assignment: string }>(
      "SELECT assignment FROM context_history WHERE host_id=? AND session_id=? AND revision=?",
      ref.hostId, ref.sessionId, revision).toArray()[0];
    return { current, supplied: saved ? { ...JSON.parse(saved.assignment), revision } : null };
  }

  /** Confirm only the revision the daemon acknowledged. Recompute after the round trip
   * so a promotion, move or archive racing delivery forces a fresh lookup. */
  confirm(ref: SessionContextRequest, revision: number): boolean {
    const { hostId, sessionId, commandId } = ref;
    if (this.current(ref).revision !== revision || !revision) return false;
    return this.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM context_pending WHERE host_id=? AND session_id=?", hostId, sessionId);
      this.sql.exec(`INSERT OR IGNORE INTO context_history
        SELECT host_id,session_id,revision,assignment FROM session_context WHERE host_id=? AND session_id=?`,
        hostId, sessionId);
      this.sql.exec("UPDATE session_context SET confirmed=? WHERE host_id=? AND session_id=? AND confirmed IS NOT ?",
        revision, hostId, sessionId, revision);
      if (commandId) {
        // An idempotent retry may have reached a different assignment after a lost
        // reply. In that case neither revision is reliable evidence for this message.
        this.sql.exec(`INSERT INTO context_receipts VALUES(?,?,?,?)
          ON CONFLICT(host_id,session_id,command_id) DO UPDATE SET revision=0
          WHERE context_receipts.revision<>excluded.revision`, hostId, sessionId, commandId, revision);
        this.sql.exec(`DELETE FROM context_receipts WHERE rowid IN
          (SELECT rowid FROM context_receipts WHERE host_id=? AND session_id=? ORDER BY rowid DESC LIMIT -1 OFFSET 128)`,
          hostId, sessionId);
      }
      this.sql.exec(`DELETE FROM context_history WHERE host_id=?1 AND session_id=?2 AND revision<>?3
        AND revision NOT IN (SELECT revision FROM context_receipts WHERE host_id=?1 AND session_id=?2)`,
        hostId, sessionId, revision);
      return true;
    });
  }
}
