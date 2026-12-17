import {
  SYNC,
  type Elicitation, type ElicitationContent, type ElicitationHistory,
  type ElicitationHistoryEntry, type ElicitationHistoryRequest, type ElicitationOutcome,
  type ElicitationResolved, type FormRequest, type McpFormProperty,
} from "@axo/protocol";

type Question = ElicitationHistoryEntry["question"];
type Answer = { id: string; sessionId?: string; action: ElicitationOutcome; content?: ElicitationContent };

const utf8 = new TextEncoder();
const privateField = /password|passcode|passphrase|secret|token|credential|api[ _-]?key|one[ _-]?time|\botp\b|url\b/i;

/** Only the question and its choice labels belong in history. Never retain form defaults. */
function historyForm(form: FormRequest): FormRequest | undefined {
  const properties: Record<string, McpFormProperty> = Object.create(null);
  for (const [key, field] of Object.entries(form.requestedSchema.properties)) {
    if (field.type === "string" && field.format === "uri") continue;
    if (privateField.test([key, field.title, field.description].join(" "))) continue;
    const { default: _, description, ...label } = field;
    properties[key] = label;
  }
  if (!Object.keys(properties).length) return;
  const required = form.requestedSchema.required?.filter(key => Object.hasOwn(properties, key));
  return { requestedSchema: { type: "object", properties, ...(required && { required }) } };
}

function acceptedContent(question: Question, content: ElicitationContent): string | null {
  if (question.kind !== "form" || !question.form) return null;
  const fields = question.form.requestedSchema.properties;
  const entries = Object.entries(content).filter(([key]) => Object.hasOwn(fields, key));
  if (!entries.length) return null;
  const json = JSON.stringify(Object.fromEntries(entries));
  // Leave space for the question and row overhead below SQLite's 2 MiB row limit.
  return utf8.encode(json).byteLength <= 1024 * 1024 ? json : null;
}

/** One host's private history. An offline dismissal is temporary and never settles a row. */
export class ElicitationHistoryStore {
  constructor(private readonly sql: SqlStorage, private readonly enriched: (event: ElicitationResolved) => void) {}

  static migrate(sql: SqlStorage) {
    sql.exec(`CREATE TABLE IF NOT EXISTS elicitation_history (
      seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, session_id TEXT NOT NULL,
      epoch INTEGER NOT NULL, cursor INTEGER NOT NULL, question TEXT NOT NULL, expires_at INTEGER NOT NULL,
      action TEXT, content TEXT, answered_at INTEGER)`);
    sql.exec("CREATE INDEX IF NOT EXISTS elicitation_pages ON elicitation_history(session_id, seq) WHERE action IS NOT NULL");
    sql.exec("CREATE INDEX IF NOT EXISTS elicitation_unanswered ON elicitation_history(expires_at) WHERE action IS NULL");
  }

  asked(request: Elicitation) {
    const { id, sessionId, kind, askedBy, title, message, createdAt } = request;
    if (request.input || request.url || kind === "input" || kind === "url") return;
    const question: Question = { id, sessionId, kind, askedBy, title, message, createdAt };
    if (kind === "form" && request.form) question.form = historyForm(request.form);
    let json = JSON.stringify(question);
    if (utf8.encode(json).byteLength > SYNC.clientBytes) json = JSON.stringify({ ...question, form: undefined });

    // Keep the original position on replay. Sessions start in epoch 1, before record 1.
    const head = this.sql.exec<{ epoch: number | null; head: number }>(
      "SELECT epoch, head FROM session_index WHERE session_id=?", sessionId).toArray()[0];
    this.sql.exec(`INSERT OR IGNORE INTO elicitation_history
      (id, session_id, epoch, cursor, question, expires_at) VALUES (?, ?, ?, ?, ?, ?)`,
      id, sessionId, head?.epoch ?? 1, head?.head ?? 0, json, request.expiresAt);
    // A lost settlement cannot be inferred from expiry. Allow a day for a late notification.
    this.sql.exec("DELETE FROM elicitation_history WHERE action IS NULL AND expires_at<=?", Date.now() - 86_400_000);
  }

  /** The daemon can report resolution before it acknowledges the winning form submission. */
  settled(answer: Answer, options?: { alreadyResolved: true }) {
    const row = this.sql.exec<{ session_id: string; action: string | null; question: string; missing: number }>(
      "SELECT session_id, action, question, content IS NULL AS missing FROM elicitation_history WHERE id=?", answer.id).toArray()[0];
    if (!row || (answer.sessionId && row.session_id !== answer.sessionId) || (row.action && row.action !== answer.action)) return;
    if (options?.alreadyResolved && !row.action) return;
    const content = answer.action === "accept" && row.missing && answer.content
      ? acceptedContent(JSON.parse(row.question), answer.content) : null;
    if (row.action && !content) return;
    this.sql.exec(`UPDATE elicitation_history SET action=?, content=?, answered_at=coalesce(answered_at, ?) WHERE id=?`,
      answer.action, content, Date.now(), answer.id);
    if (row.action) this.enriched({ id: answer.id, sessionId: row.session_id, action: answer.action });
  }

  page({ sessionId, before }: ElicitationHistoryRequest): ElicitationHistory {
    const rows = this.sql.exec<{
      seq: number; question: string; content: string | null; action: ElicitationOutcome;
      epoch: number; cursor: number; answered_at: number;
    }>(`SELECT seq, question, content, action, epoch, cursor, answered_at FROM elicitation_history
        WHERE session_id=? AND action IS NOT NULL AND seq<? ORDER BY seq DESC LIMIT ?`,
      sessionId, before ?? Number.MAX_SAFE_INTEGER, SYNC.clientRecords + 1);
    const entries: ElicitationHistoryEntry[] = [];
    let bytes = 0, oldest = 0;
    for (const row of rows) {
      bytes += utf8.encode(row.question).byteLength + (row.content ? utf8.encode(row.content).byteLength : 0);
      if (entries.length === SYNC.clientRecords || (entries.length && bytes > SYNC.clientBytes))
        return { entries: entries.reverse(), before: oldest };
      entries.push({
        question: JSON.parse(row.question), action: row.action,
        ...(row.content && { content: JSON.parse(row.content) }),
        epoch: row.epoch, cursor: row.cursor, answeredAt: row.answered_at,
      });
      oldest = row.seq;
    }
    return { entries: entries.reverse() };
  }
}
