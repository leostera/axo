import { DurableObject } from "cloudflare:workers";
import {
  PI3_FORMAT,
  PI3_MAX_LINE_BYTES,
  SYNC,
  pi3Entry,
  pi3FoldChain,
  pi3HeaderHash,
  pi3RecordHash,
  uuid,
  type AppendParams,
  type ClientRecord,
  type SessionUsage,
} from "@axo/protocol";
import type { EntryRecord, TranscriptHeader } from "@leostera/atxf";
import { addColumns, migrate, type SchemaStep } from "./schema";
import { ATXF_CONVERTER, AtxfTranslator, SqliteAtxfTranslator, storedForm, withNative } from "./session-atxf";
import { createUsageTables, readUsage } from "./session-usage";
import {
  SEGMENT_BYTES,
  SEGMENT_RECORDS,
  generationPrefix,
  headerName,
  segmentBody,
  segmentLines,
  segmentName,
  sha256Hex,
  type AxoHeaderExt,
  type SegmentMeta,
} from "./session-storage";

/**
 * One Session's transcript (RFD0018, SessionDO): the lines of its Pi session file as hash-linked
 * records, in the order the host wrote them, with the epoch and the cuts that truncation made.
 * It serves reads and keeps no subscriber state. Named by (account, host, Session) and checks
 * that binding on every call.
 *
 * Beside each line it keeps the line's ATXF record (RFD0035), translated in cursor order after the
 * line commits. Translating only adds: it never changes a line, a hash, the chain or a cut.
 */

export type { SessionBinding, SessionHead, ReadResult } from "./cloud-contracts/session";
import type { SessionBinding, SessionHead, ReadResult } from "./cloud-contracts/session";

export function sessionDOName(accountId: string, hostId: string, sessionId: string): string {
  return `${uuid.parse(accountId)}:${uuid.parse(hostId)}:${uuid.parse(sessionId)}`;
}

/** `stored`: records of this epoch R2 gave back (RFD0044); absent without a bucket. */
// SessionHead's shared shape lives in the dependency-free runtime contract.

/**
 * Every write's answer says what this object then holds, and its fence (RFD0032, Host sync from
 * the index): a HostDO trusts its index for a Session only after an answer that carries one.
 */
export type StoreAppendResult = (
  | { outcome: "committed"; epoch: number; count: number; chain: string; added: number; cleared: string[]; stored?: number }
  | { outcome: "gap" | "conflict" | "epoch" | "invalid" | "fenced"; epoch: number | null; count: number; chain: string | null }
) & { fence: number };

export type StoreTruncateResult = (
  | { outcome: "truncated"; epoch: number; count: number; chain: string }
  | { outcome: "mismatch" | "fenced"; epoch: number | null; count: number; chain: string | null }
) & { fence: number };

/** What a handshake reads: the head, and the fence it raised. */
export type SyncHead = { head: SessionHead | null; fence: number };

/** What a reader asks for: records after a cursor, before one, or the last few. */
export type ReadRequest = {
  /** The epoch the reader's cursors belong to; null when it holds nothing. */
  epoch: number | null;
  after?: number;
  before?: number;
  last?: number;
  limit: number;
};

// ReadResult is shared with in-worker transcript writers without importing this DO.

type Transcript = { header: string; header_hash: string; epoch: number };
type Translation = {
  atxf_through: number;
  atxf_error: string | null;
  atxf_state_through: number;
  atxf_state_epoch: number;
  atxf_first_context: number | null;
};

/** A Session's ATXF so far (RFD0035): the header, and records `from` on with `native` restored. */
export type AtxfRead = {
  epoch: number | null;
  count: number;
  through: number;
  converter: string | null;
  error: string | null;
  header: TranscriptHeader | null;
  records: EntryRecord[];
};
type RecordRow = { cursor: number; id: string | null; hash: string; chain: string; format: string; line: string | null };

/** SQLite holds at most 2 MB in one value; longer lines are kept in parts of this many characters. */
const PART_CHARS = 500_000;
const encoder = new TextEncoder();
/** At most this many records, or about this many bytes of lines, are translated in one alarm. */
const TRANSLATE_RECORDS = 2048;
const TRANSLATE_BYTES = 16 * 1_048_576;
/**
 * The most a SessionDO keeps of what cuts deleted and R2 has not given back. A cut that would
 * keep more is refused, deleting nothing: past this the object nears its storage limit, and a
 * cut must never be the write that fails half way.
 */
export const CUT_KEEP_MAX_BYTES = 2 * 1024 * 1024 * 1024;
/** How long after the first record R2 lacks its alarm stores it (RFD0044, commitArms). */
export const STORE_DELAY_MS = 60 * 60 * 1000;
/** The longest wait between tries after R2 failed. */
const STORE_RETRY_MAX_MS = 60 * 60 * 1000;

/** What R2 holds of one epoch (RFD0044). The current epoch's `last` and `translated` are the live count and `atxf_through`. */
type StorageEpoch = {
  epoch: number;
  keep: number;
  parent: number | null;
  last: number | null;
  translated: number | null;
  /** The last cursor R2 has. */
  through: number;
  /** The last cursor R2 gave back equal to what this object holds. */
  verified: number;
  header_saved: number;
  header: string | null;
  header_hash: string | null;
};
type StoragePending = { kind: "header" | "segment"; epoch: number; from: number | null; to: number | null; stored: number };
type StorageRow = { generation: string; due_at: number | null; failures: number; refused: string | null };

/** What a SessionDO says of its R2 copy: for the account's storage view, tests and, later, eviction (RFD0044). */
export type StorageStatus = {
  enabled: boolean;
  generation: string;
  dueAt: number | null;
  failures: number;
  refused: string | null;
  pending: StoragePending | null;
  /** The current epoch and how many of its records R2 gave back; eviction may go only when it is its count. */
  epoch: number | null;
  count: number;
  stored: number;
  epochs: Array<{ epoch: number; keep: number; parent: number | null; last: number; translated: number; through: number; verified: number; headerSaved: boolean }>;
  /** Records a cut moved aside that R2 has not given back yet. */
  cutRecords: number;
};

/** The SessionDO's schema, one step per change (RFD0032, Release P). */
const SESSION_SCHEMA: readonly SchemaStep[] = [
  (sql) => {
    // RFD0018 replaces the extension-event history; each Session is rebuilt by its first sync.
    sql.exec("DROP TABLE IF EXISTS pi_events");
    sql.exec(`CREATE TABLE IF NOT EXISTS session_identity (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      account_id TEXT NOT NULL, host_id TEXT NOT NULL, session_id TEXT NOT NULL)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS transcript (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      header TEXT NOT NULL, header_hash TEXT NOT NULL, epoch INTEGER NOT NULL)`);
    // `refs` lists the ids of earlier records this one references; `referenced` marks records
    // some later record references, so the rest are the heads.
    sql.exec(`CREATE TABLE IF NOT EXISTS records (
      cursor INTEGER PRIMARY KEY, id TEXT, hash TEXT NOT NULL, chain TEXT NOT NULL,
      refs TEXT NOT NULL, referenced INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL, line TEXT)`);
    sql.exec("CREATE INDEX IF NOT EXISTS records_by_id ON records(id, cursor)");
    sql.exec(`CREATE TABLE IF NOT EXISTS record_parts (
      cursor INTEGER NOT NULL, idx INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (cursor, idx))`);
    sql.exec("CREATE TABLE IF NOT EXISTS cuts (epoch INTEGER PRIMARY KEY, keep INTEGER NOT NULL)");
  },
  (sql) => {
    // RFD0035: added columns only, with defaults, so no stored row is rewritten.
    addColumns(sql, "records", { format: "TEXT NOT NULL DEFAULT 'pi/3'", atxf_hash: "TEXT", atxf: "TEXT" });
    addColumns(sql, "transcript", { atxf_header: "TEXT", atxf_through: "INTEGER NOT NULL DEFAULT 0", atxf_converter: "TEXT", atxf_error: "TEXT" });
    sql.exec(`CREATE TABLE IF NOT EXISTS atxf_parts (
      cursor INTEGER NOT NULL, idx INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (cursor, idx))`);
  },
  (sql) => {
    // RFD0032: the highest fence a HostDO's head read carried; older writes are refused.
    sql.exec("CREATE TABLE IF NOT EXISTS write_fence (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), fence INTEGER NOT NULL)");
  },
  (sql) => {
    // RFD0044: where each record is in R2, and what R2 holds of each epoch. Added only.
    addColumns(sql, "records", { segment: "TEXT", seg_offset: "INTEGER", seg_length: "INTEGER" });
    // A new object, including one rebuilt after losing its storage, writes under a generation of its own.
    sql.exec(`CREATE TABLE IF NOT EXISTS storage (singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      generation TEXT NOT NULL, due_at INTEGER, failures INTEGER NOT NULL DEFAULT 0, refused TEXT)`);
    sql.exec("INSERT OR IGNORE INTO storage (singleton, generation) VALUES (1, ?)", crypto.randomUUID());
    sql.exec(`CREATE TABLE IF NOT EXISTS storage_epochs (epoch INTEGER PRIMARY KEY, keep INTEGER NOT NULL, parent INTEGER,
      last INTEGER, translated INTEGER, through INTEGER NOT NULL, verified INTEGER NOT NULL, header_saved INTEGER NOT NULL DEFAULT 0)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS storage_pending (singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      kind TEXT NOT NULL, epoch INTEGER NOT NULL, "from" INTEGER, "to" INTEGER, stored INTEGER NOT NULL DEFAULT 0)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS storage_cut (epoch INTEGER NOT NULL, cursor INTEGER NOT NULL,
      hash TEXT NOT NULL, chain TEXT NOT NULL, line TEXT, atxf TEXT, PRIMARY KEY (epoch, cursor))`);
    sql.exec(`CREATE TABLE IF NOT EXISTS storage_cut_parts (epoch INTEGER NOT NULL, cursor INTEGER NOT NULL, kind TEXT NOT NULL,
      idx INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (epoch, cursor, kind, idx))`);
  },
  (sql) => {
    // A cut keeps what it deletes with or without R2 (cutKeepsUnstored); its size bounds the side table.
    addColumns(sql, "storage_cut", { bytes: "INTEGER NOT NULL DEFAULT 0" });
  },
  (sql) => {
    // Preserve each cut epoch's header so replacing the header after truncate(0) never rewrites an older epoch.
    addColumns(sql, "storage_epochs", { header: "TEXT", header_hash: "TEXT" });
  },
  createUsageTables,
  (sql) => {
    // Partial covering index so `head()` reads only unreferenced/null-id heads instead of scanning `records`.
    sql.exec("CREATE INDEX IF NOT EXISTS records_heads ON records(hash) WHERE referenced = 0 OR id IS NULL");
    // Persistent O(1)-per-record ATXF translator state so cold wake-ups never replay 1..atxf_through.
    addColumns(sql, "transcript", {
      atxf_state_through: "INTEGER NOT NULL DEFAULT 0",
      atxf_state_epoch: "INTEGER NOT NULL DEFAULT 0",
      atxf_first_context: "INTEGER",
    });
    sql.exec(`CREATE TABLE IF NOT EXISTS atxf_records (
      atxf_id TEXT PRIMARY KEY,
      cursor INTEGER NOT NULL,
      parent_id TEXT,
      type TEXT NOT NULL,
      hash TEXT NOT NULL)`);
    sql.exec("CREATE INDEX IF NOT EXISTS atxf_records_by_cursor ON atxf_records(cursor)");
    sql.exec(`CREATE TABLE IF NOT EXISTS atxf_aliases (
      native_id TEXT NOT NULL,
      cursor INTEGER NOT NULL,
      atxf_id TEXT,
      PRIMARY KEY (native_id, cursor))`);
    sql.exec("CREATE INDEX IF NOT EXISTS atxf_aliases_by_cursor ON atxf_aliases(cursor)");
    sql.exec(`CREATE TABLE IF NOT EXISTS atxf_tool_calls (
      tool_call_id TEXT PRIMARY KEY,
      cursor INTEGER NOT NULL)`);
    sql.exec("CREATE INDEX IF NOT EXISTS atxf_tool_calls_by_cursor ON atxf_tool_calls(cursor)");
  },
];

export class AxoSessionDO extends DurableObject<Env> {
  /** Immutable binding cached once loaded from `session_identity`. */
  private boundIdentity: SessionBinding | undefined;
  /** Validated ATXF header cached while warm so incremental appends skip re-parsing the header line. */
  private validatedAtxfHeader: { header: string; converter: string; parsed: TranscriptHeader } | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    migrate(ctx.storage, SESSION_SCHEMA);
  }

  /**
   * The head, for a HostDO's handshake, raising the fence to `fence` first: from now on a write
   * carrying an older fence, or none, is refused. A write a reset HostDO sent before this read can
   * then never land after it, behind an index the new HostDO trusts (RFD0032, fenceOnVerify).
   */
  async syncHead(binding: SessionBinding, fence: number): Promise<SyncHead> {
    if (!this.owns(binding)) throw new Error("Session identity conflict");
    if (!Number.isSafeInteger(fence) || fence < 1) throw new Error("A fence is a positive integer");
    const sql = this.ctx.storage.sql;
    sql.exec(`INSERT INTO write_fence (singleton, fence) VALUES (1, ?)
      ON CONFLICT(singleton) DO UPDATE SET fence = MAX(fence, excluded.fence)`, fence);
    return { head: await this.head(binding), fence: this.fence() };
  }

  /** What the cloud holds, or null while it holds nothing. */
  async head(binding: SessionBinding): Promise<SessionHead | null> {
    if (!this.owns(binding)) throw new Error("Session identity conflict");
    const transcript = this.transcript();
    if (!transcript) return null;
    const count = this.count();
    await this.catchUp(count);
    const sql = this.ctx.storage.sql;
    return {
      epoch: transcript.epoch,
      count,
      chain: this.chainAt(count, transcript)!,
      heads: sql.exec<{ hash: string }>("SELECT hash FROM records WHERE referenced = 0 OR id IS NULL ORDER BY hash").toArray().map((row) => row.hash),
      ...this.storedField(transcript, count),
    };
  }

  /** Usage after the inherited prefix, through at most one more page of the current epoch. */
  async usage(binding: SessionBinding, after: number): Promise<SessionUsage | null> {
    if (!this.owns(binding)) throw new Error("Session identity conflict");
    if (!Number.isSafeInteger(after) || after < 0) throw new Error("Invalid inherited cursor");
    const transcript = this.ctx.storage.sql.exec<{ epoch: number }>("SELECT epoch FROM transcript WHERE singleton = 1").toArray()[0];
    if (!transcript) return null;
    return readUsage(this.ctx.storage, transcript.epoch, this.count(), after, (cursor) => this.parts(cursor));
  }

  /**
   * Commits a batch in one transaction. A batch that starts at or before the count is a retry:
   * its overlap must match what is stored, and only its new tail is added.
   */
  async append(binding: SessionBinding, params: AppendParams, fence: number): Promise<StoreAppendResult> {
    if (!this.owns(binding, true)) throw new Error("Session identity conflict");
    let transcript = this.transcript();
    const reject = (outcome: "gap" | "conflict" | "epoch" | "invalid" | "fenced"): StoreAppendResult => ({
      outcome, epoch: transcript?.epoch ?? null, count: this.count(), chain: transcript ? this.chainAt(this.count(), transcript)! : null, fence: this.fence(),
    });
    if (this.fenced(fence)) return reject("fenced");
    const byteLengths = params.records.map((record) => encoder.encode(record.line).byteLength);
    if (byteLengths.some((length) => length > PI3_MAX_LINE_BYTES)) return reject("invalid");
    if (!transcript || (params.header !== undefined && params.header !== transcript.header && this.count() === 0 && params.from === 1)) {
      if (params.header === undefined || pi3Entry(params.header) === null) return reject(params.header === undefined ? "gap" : "invalid");
      if (params.epoch !== (transcript?.epoch ?? 1)) return reject("epoch");
      transcript = { header: params.header, header_hash: await pi3HeaderHash(params.header), epoch: transcript?.epoch ?? 1 };
    }
    if (params.epoch !== transcript.epoch) return reject("epoch");
    if (params.header !== undefined && params.header !== transcript.header) return reject("conflict");
    const count = this.count();
    if (params.from > count + 1) return reject("gap");

    const overlap = Math.min(params.records.length, count - params.from + 1);
    const sql = this.ctx.storage.sql;
    for (let index = 0; index < overlap; index++) {
      const stored = sql.exec<{ hash: string }>("SELECT hash FROM records WHERE cursor = ?", params.from + index).one();
      if (stored.hash !== params.records[index]!.hash) return reject("conflict");
    }

    // Hash the new tail against what is stored and the batch so far.
    const knownHashes = new Map<string, string | undefined>();
    const hashOf = (id: string) => {
      if (knownHashes.has(id)) return knownHashes.get(id);
      const found = sql.exec<{ hash: string }>(
        "SELECT hash FROM records WHERE id = ? ORDER BY cursor DESC LIMIT 1", id).toArray()[0]?.hash;
      knownHashes.set(id, found);
      return found;
    };
    let chain = this.chainAt(count, transcript)!;
    const rows: Array<{ id: string | null; hash: string; chain: string; refs: string[]; line: string; bytes: number }> = [];
    const cleared = new Set<string>();
    for (let i = overlap; i < params.records.length; i++) {
      const record = params.records[i]!;
      const entry = pi3Entry(record.line);
      if (!entry) return reject("invalid");
      if (entry.id !== record.id) return reject("conflict");
      const hash = await pi3RecordHash(transcript.header_hash, record.line, entry, hashOf);
      if (hash !== record.hash) return reject("conflict");
      chain = await pi3FoldChain(chain, hash);
      rows.push({
        id: entry.id,
        hash,
        chain,
        refs: entry.refs.flatMap(([, id]) => (id !== null && hashOf(id) !== undefined ? [id] : [])),
        line: record.line,
        bytes: byteLengths[i]!,
      });
      if (entry.id !== null) knownHashes.set(entry.id, hash);
      const slot = clearedSlot(record.line);
      if (slot) cleared.add(slot);
    }

    const committed = transcript;
    const before = !this.transcript();
    const result: StoreAppendResult = this.ctx.storage.transactionSync((): StoreAppendResult => {
      // Hashing awaited: a head read may have raised the fence since, and anything that changed the
      // transcript makes this batch a retry.
      if (this.fenced(fence)) return reject("fenced");
      const now = this.transcript();
      if (this.count() !== count || (now ? now.epoch !== committed.epoch || (count > 0 && now.header !== committed.header) : !before))
        return reject("gap");
      const headerChanged = !now || now.header !== committed.header;
      if (headerChanged) {
        sql.exec("DELETE FROM atxf_records");
        sql.exec("DELETE FROM atxf_aliases");
        sql.exec("DELETE FROM atxf_tool_calls");
        this.validatedAtxfHeader = undefined;
      }
      // A new header (only ever on an empty transcript) starts the translation over.
      sql.exec(`INSERT INTO transcript (singleton, header, header_hash, epoch, atxf_state_epoch) VALUES (1, ?, ?, ?, ?)
        ON CONFLICT(singleton) DO UPDATE SET header = excluded.header, header_hash = excluded.header_hash,
          atxf_header = CASE WHEN header = excluded.header THEN atxf_header END,
          atxf_converter = CASE WHEN header = excluded.header THEN atxf_converter END,
          atxf_through = CASE WHEN header = excluded.header THEN atxf_through ELSE 0 END,
          atxf_state_through = CASE WHEN header = excluded.header THEN atxf_state_through ELSE 0 END,
          atxf_state_epoch = CASE WHEN header = excluded.header THEN atxf_state_epoch ELSE excluded.epoch END,
          atxf_first_context = CASE WHEN header = excluded.header THEN atxf_first_context ELSE NULL END,
          atxf_error = CASE WHEN header = excluded.header THEN atxf_error END`,
        committed.header, committed.header_hash, committed.epoch, committed.epoch);
      rows.forEach((row, index) => {
        const cursor = count + index + 1;
        const inline = row.line.length <= PART_CHARS;
        sql.exec("INSERT INTO records (cursor, id, hash, chain, refs, bytes, line) VALUES (?, ?, ?, ?, ?, ?, ?)",
          cursor, row.id, row.hash, row.chain, JSON.stringify(row.refs), row.bytes, inline ? row.line : null);
        if (!inline) splitParts(row.line).forEach((data, idx) =>
          sql.exec("INSERT INTO record_parts (cursor, idx, data) VALUES (?, ?, ?)", cursor, idx, data));
        for (const id of row.refs) sql.exec("UPDATE records SET referenced = 1 WHERE id = ? AND referenced = 0", id);
      });
      this.ensureEpoch(committed.epoch);
      this.armStore();
      const nextCount = count + rows.length;
      return { outcome: "committed", epoch: committed.epoch, count: nextCount, chain, added: rows.length, cleared: [...cleared], ...this.storedField(committed, nextCount), fence: this.fence() };
    });
    if (result.outcome === "committed") await this.translateAfterAppend(count, committed.epoch, result.count);
    return result;
  }

  /** The cloud's chain after each position, or null past its count; position 0 is the header. */
  async chains(binding: SessionBinding, positions: number[]): Promise<{ epoch: number | null; chains: Array<string | null> }> {
    if (!this.owns(binding)) throw new Error("Session identity conflict");
    const transcript = this.transcript();
    return { epoch: transcript?.epoch ?? null, chains: positions.map((position) => (transcript ? this.chainAt(position, transcript) ?? null : null)) };
  }

  /**
   * Cuts the transcript back to `keep` records if its chain there is `expectedChain`, starts a
   * new epoch, and records the cut so readers of older epochs learn where to drop to.
   */
  async truncate(binding: SessionBinding, keep: number, expectedChain: string, fence: number): Promise<StoreTruncateResult> {
    if (!this.owns(binding)) throw new Error("Session identity conflict");
    // The epoch being cut is stored as ATXF from the side table, so with a bucket its lines are
    // translated first, while the stream that read them still can (RFD0044, cutKeepsUnstored). A
    // line ATXF refuses stops this, and the lines from it on stay in the side table.
    if (this.segments()) while (this.translate(TRANSLATE_RECORDS, TRANSLATE_BYTES));
    const result = this.ctx.storage.transactionSync((): StoreTruncateResult => {
      const transcript = this.transcript();
      const refuse = (outcome: "mismatch" | "fenced"): StoreTruncateResult => ({
        outcome, epoch: transcript?.epoch ?? null, count: this.count(), chain: transcript ? this.chainAt(this.count(), transcript)! : null, fence: this.fence(),
      });
      if (this.fenced(fence)) return refuse("fenced");
      if (!transcript || this.chainAt(keep, transcript) !== expectedChain) return refuse("mismatch");
      const sql = this.ctx.storage.sql;
      const epoch = transcript.epoch + 1;
      this.keepForStorage(transcript.epoch, epoch, keep);
      sql.exec("DELETE FROM records WHERE cursor > ?", keep);
      sql.exec("DELETE FROM record_parts WHERE cursor > ?", keep);
      sql.exec("DELETE FROM usage_rollups");
      sql.exec("DELETE FROM usage_calls");
      // The translations of the cut rows went with them; trim incremental ATXF state to the cut.
      sql.exec("DELETE FROM atxf_parts WHERE cursor > ?", keep);
      const state = this.translation();
      if (!state || state.atxf_state_epoch !== transcript.epoch) {
        sql.exec("DELETE FROM atxf_records");
        sql.exec("DELETE FROM atxf_aliases");
        sql.exec("DELETE FROM atxf_tool_calls");
        sql.exec(
          "UPDATE transcript SET epoch = ?, atxf_through = MIN(atxf_through, ?), atxf_state_through = 0, atxf_state_epoch = ?, atxf_first_context = NULL, atxf_error = NULL",
          epoch, keep, epoch,
        );
      } else {
        sql.exec("DELETE FROM atxf_records WHERE cursor > ?", keep);
        sql.exec("DELETE FROM atxf_aliases WHERE cursor > ?", keep);
        sql.exec("DELETE FROM atxf_tool_calls WHERE cursor > ?", keep);
        sql.exec(
          `UPDATE transcript SET epoch = ?,
             atxf_through = MIN(atxf_through, ?),
             atxf_state_through = MIN(atxf_state_through, ?),
             atxf_state_epoch = ?,
             atxf_first_context = CASE WHEN atxf_first_context <= ? THEN atxf_first_context ELSE NULL END,
             atxf_error = NULL`,
          epoch, keep, keep, epoch, keep,
        );
      }
      this.validatedAtxfHeader = undefined;
      sql.exec(`UPDATE records SET referenced = (id IS NOT NULL AND id IN (
        SELECT value FROM records AS later, json_each(later.refs)))`);
      sql.exec("INSERT INTO cuts (epoch, keep) VALUES (?, ?)", epoch, keep);
      return { outcome: "truncated", epoch, count: keep, chain: expectedChain, fence: this.fence() };
    });
    // The cut cleared any stop, since the line that caused it may be gone: try again if records wait.
    if (result.outcome === "truncated") await this.scheduleAlarm(result.count);
    return result;
  }

  /**
   * Records in cursor order, at most `limit` and about `SYNC.clientBytes` (a single larger record
   * comes alone). A reader of an older epoch gets `reset` instead, with the lowest cut since.
   */
  async read(binding: SessionBinding, request: ReadRequest): Promise<ReadResult> {
    if (!this.owns(binding)) throw new Error("Session identity conflict");
    const transcript = this.transcript();
    if (!transcript) return { kind: "records", epoch: null, count: 0, records: [], older: null, header: null };
    const sql = this.ctx.storage.sql;
    if (request.epoch !== null && request.epoch !== transcript.epoch) {
      const keep = sql.exec<{ keep: number | null }>("SELECT MIN(keep) AS keep FROM cuts WHERE epoch > ?", request.epoch).one().keep;
      await this.catchUp();
      return { kind: "reset", epoch: transcript.epoch, keep: request.epoch > transcript.epoch ? 0 : keep ?? 0 };
    }
    const count = this.count();
    const limit = Math.min(request.limit, SYNC.clientRecords);
    let range: { from: number; to: number };
    if (request.after !== undefined) range = { from: request.after + 1, to: Math.min(count, request.after + limit) };
    else {
      const end = request.before !== undefined ? Math.min(count, request.before - 1) : count;
      range = { from: Math.max(1, end - (request.last ?? limit) + 1), to: end };
    }
    const picked: Array<RecordRow & { bytes: number }> = [];
    if (range.from <= range.to) {
      let bytes = 0;
      const order = request.after !== undefined ? "ASC" : "DESC";
      for (const row of sql.exec<RecordRow & { bytes: number }>(
        `SELECT cursor, id, hash, chain, format, bytes, line FROM records WHERE cursor BETWEEN ? AND ? ORDER BY cursor ${order}`,
        range.from, range.to,
      )) {
        if (picked.length > 0 && bytes + row.bytes > SYNC.clientBytes) break;
        bytes += row.bytes;
        picked.push(row);
      }
      if (request.after === undefined) picked.reverse();
    }
    const records = picked.map((row) => ({
      cursor: row.cursor,
      id: row.id,
      format: row.format as typeof PI3_FORMAT,
      line: row.line ?? this.parts(row.cursor),
      hash: row.hash,
    }) satisfies ClientRecord);
    const first = records[0]?.cursor ?? (request.after !== undefined ? request.after + 1 : range.from);
    await this.catchUp(count);
    return { kind: "records", epoch: transcript.epoch, count, records, older: first > 1 ? first : null, header: transcript.header };
  }

  /** The ATXF translation so far: the header, and up to `limit` records from cursor `from` (RFD0035). */
  async atxf(binding: SessionBinding, from = 1, limit = SYNC.clientRecords): Promise<AtxfRead> {
    if (!this.owns(binding)) throw new Error("Session identity conflict");
    const sql = this.ctx.storage.sql;
    const row = sql.exec<{ epoch: number; atxf_header: string | null; atxf_through: number; atxf_converter: string | null; atxf_error: string | null }>(
      "SELECT epoch, atxf_header, atxf_through, atxf_converter, atxf_error FROM transcript WHERE singleton = 1").toArray()[0];
    if (!row) return { epoch: null, count: 0, through: 0, converter: null, error: null, header: null, records: [] };
    // About `SYNC.clientBytes` of lines a page, as `read` sends; a larger record comes alone.
    const picked: Array<{ cursor: number; line: string | null; atxf: string | null }> = [];
    if (limit > 0 && from <= row.atxf_through) {
      let bytes = 0;
      for (const record of sql.exec<{ cursor: number; bytes: number; line: string | null; atxf: string | null }>(
        "SELECT cursor, bytes, line, atxf FROM records WHERE cursor >= ? AND cursor <= ? ORDER BY cursor LIMIT ?",
        from, row.atxf_through, limit,
      )) {
        if (picked.length > 0 && bytes + record.bytes > SYNC.clientBytes) break;
        bytes += record.bytes;
        picked.push({ cursor: record.cursor, line: record.line, atxf: record.atxf });
      }
    }
    const records = picked.map((record) =>
      withNative(record.atxf ?? this.parts(record.cursor, "atxf_parts"), record.line ?? this.parts(record.cursor)),
    );
    return {
      epoch: row.epoch, count: this.count(), through: row.atxf_through, converter: row.atxf_converter, error: row.atxf_error,
      header: row.atxf_header === null ? null : (JSON.parse(row.atxf_header) as TranscriptHeader), records,
    };
  }

  /**
   * The one alarm does both jobs (RFD0044, oneAlarm): translates what is left, a slice per run
   * (RFD0035), then, when it is due, stores the next segment in R2. It sets itself again on the way out.
   */
  async alarm(): Promise<void> {
    this.translate(TRANSLATE_RECORDS, TRANSLATE_BYTES);
    await this.store();
    await this.scheduleAlarm();
  }

  /**
   * Asks this object to store now whatever R2 lacks: the HostDO's backfill, for a Session stored
   * before RFD0044, and a retry that should not wait for its backoff.
   */
  async armStorage(binding: SessionBinding): Promise<StorageStatus> {
    if (!this.owns(binding)) throw new Error("Session identity conflict");
    const transcript = this.transcript();
    if (this.segments() && transcript) {
      this.ensureEpoch(transcript.epoch);
      const hasPending = this.ctx.storage.sql.exec("SELECT 1 FROM storage_pending").toArray().length > 0;
      if (hasPending || this.nextUnit() !== null) this.ctx.storage.sql.exec("UPDATE storage SET due_at = ? WHERE refused IS NULL", Date.now());
      await this.scheduleAlarm();
    }
    return this.storageStatus();
  }

  /** What R2 holds of this Session, and what waits for it. */
  async storage(binding: SessionBinding): Promise<StorageStatus> {
    if (!this.owns(binding)) throw new Error("Session identity conflict");
    return this.storageStatus();
  }

  /**
   * Where segments go: the `SESSIONS` bucket (RFD0044). No deployment binds it yet, so it is read
   * as optional, outside `Env`, and without it a SessionDO stores nothing in R2.
   */
  protected segments(): R2Bucket | undefined {
    return (this.env as { SESSIONS?: R2Bucket }).SESSIONS;
  }

  private storageStatus(): StorageStatus {
    const sql = this.ctx.storage.sql;
    const row = this.storageRow();
    const transcript = this.transcript();
    const count = this.count();
    const epochs = sql.exec<StorageEpoch>("SELECT * FROM storage_epochs ORDER BY epoch").toArray().map((e) => {
      const live = this.epochLimits(e, transcript?.epoch ?? null, count);
      return { epoch: e.epoch, keep: e.keep, parent: e.parent, last: live.last, translated: live.translated, through: e.through, verified: e.verified, headerSaved: e.header_saved === 1 };
    });
    const current = epochs.find((e) => e.epoch === transcript?.epoch);
    return {
      enabled: this.segments() !== undefined,
      generation: row.generation,
      dueAt: row.due_at,
      failures: row.failures,
      refused: row.refused,
      pending: sql.exec<StoragePending>('SELECT kind, epoch, "from", "to", stored FROM storage_pending').toArray()[0] ?? null,
      epoch: transcript?.epoch ?? null,
      count,
      stored: this.storedCount(),
      epochs,
      cutRecords: sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM storage_cut").one().n,
    };
  }

  /** `stored` for an answer: absent without a bucket, since then R2 holds nothing to restore from. */
  private storedField(transcript?: Transcript, count?: number): { stored?: number } {
    return this.segments() ? { stored: this.storedCount(transcript, count) } : {};
  }

  /**
   * How many records of the current epoch R2 alone gives back: its verified count, if its header
   * is stored and every epoch it keeps records of gave those back too; otherwise none, since a
   * restore of it would fail.
   */
  private storedCount(transcript = this.transcript(), count?: number): number {
    if (!transcript) return 0;
    const sql = this.ctx.storage.sql;
    const row = (epoch: number) => sql.exec<StorageEpoch>("SELECT * FROM storage_epochs WHERE epoch = ?", epoch).toArray()[0];
    const current = row(transcript.epoch);
    if (!current || current.header_saved === 0) return 0;
    for (let child = current; child.keep > 0;) {
      const parent = child.parent === null ? undefined : row(child.parent);
      if (!parent || parent.header_saved === 0 || parent.verified < child.keep) return 0;
      child = parent;
    }
    return Math.min(current.verified, count ?? this.count());
  }

  private storageRow(): StorageRow {
    return this.ctx.storage.sql.exec<StorageRow>("SELECT generation, due_at, failures, refused FROM storage WHERE singleton = 1").one();
  }

  /** The epoch's row, made on first use: epoch 1 of a new Session, or the epoch a Session stored before RFD0044 is in. */
  private ensureEpoch(epoch: number): void {
    // A Session stored before keeps no records of its earlier epochs past their cuts: its current
    // epoch is stored whole, as if it had no parent.
    this.ctx.storage.sql.exec(`INSERT OR IGNORE INTO storage_epochs (epoch, keep, parent, through, verified) VALUES (?, 0, NULL, 0, 0)`, epoch);
  }

  /** Sets when R2 should next have what it lacks, if nothing has yet (RFD0044, commitArms). Call in the write's transaction. */
  private armStore(): void {
    if (!this.segments()) return;
    this.ctx.storage.sql.exec("UPDATE storage SET due_at = ? WHERE due_at IS NULL AND refused IS NULL", Date.now() + STORE_DELAY_MS);
  }

  /**
   * Keeps every record the cut deletes that R2 has not given back (RFD0044, cutKeepsUnstored),
   * with or without a bucket, records where the epoch ended, and starts the next one's row. Runs
   * in the cut's transaction, before anything is deleted.
   *
   * Each deleted record is kept for the epoch that stores it: the oldest epoch it belongs to past
   * that epoch's own `keep` (a child stores only what comes after the records it shares with its
   * parent). A record that stays in `records` is not copied: it is read from there, and copied by
   * whichever later cut deletes it. Throws, so the cut deletes nothing, if the side table would
   * grow past `cutKeepLimit()`.
   */
  private keepForStorage(epoch: number, next: number, keep: number): void {
    const sql = this.ctx.storage.sql;
    this.ensureEpoch(epoch);
    const count = this.count();
    const rows = new Map(sql.exec<StorageEpoch>("SELECT * FROM storage_epochs").toArray().map((row) => [row.epoch, row]));
    // Walk from the epoch being cut to its oldest ancestor: each owns (its keep, the child's keep].
    const owned: Array<{ owner: number; from: number; to: number }> = [];
    for (let owner = rows.get(epoch), upTo = count; owner !== undefined; ) {
      const from = Math.max(keep, owner.keep, owner.verified);
      if (upTo > from) owned.push({ owner: owner.epoch, from, to: upTo });
      if (owner.keep <= keep || owner.parent === null) break;
      upTo = owner.keep;
      owner = rows.get(owner.parent);
    }
    let adding = 0;
    for (const range of owned) {
      adding += sql.exec<{ bytes: number | null }>(
        `SELECT SUM(bytes) AS bytes FROM records WHERE cursor > ? AND cursor <= ?
           AND cursor NOT IN (SELECT cursor FROM storage_cut WHERE epoch = ?)`, range.from, range.to, range.owner).one().bytes ?? 0;
    }
    const held = sql.exec<{ bytes: number | null }>("SELECT SUM(bytes) AS bytes FROM storage_cut").one().bytes ?? 0;
    if (adding > 0 && held + adding > this.cutKeepLimit()) {
      console.error(JSON.stringify({ event: "session.cut_refused", keep, count, held, adding }));
      throw new Error(`cut refused: keeping ${adding} more bytes of cut records would pass this Session's limit (${held} held)`);
    }
    for (const { owner, from, to } of owned) {
      sql.exec(`INSERT OR IGNORE INTO storage_cut (epoch, cursor, hash, chain, line, atxf, bytes)
        SELECT ?, cursor, hash, chain, line, atxf, bytes FROM records WHERE cursor > ? AND cursor <= ?`, owner, from, to);
      for (const [kind, table] of [["line", "record_parts"], ["atxf", "atxf_parts"]] as const)
        sql.exec(`INSERT OR IGNORE INTO storage_cut_parts (epoch, cursor, kind, idx, data)
          SELECT ?, cursor, '${kind}', idx, data FROM ${table} WHERE cursor > ? AND cursor <= ?`, owner, from, to);
    }
    const current = this.transcript();
    sql.exec(
      "UPDATE storage_epochs SET last = ?, translated = MIN(?, ?), header = COALESCE(header, ?), header_hash = COALESCE(header_hash, ?) WHERE epoch = ?",
      count, this.translation()?.atxf_through ?? 0, count, current?.header ?? null, current?.header_hash ?? null, epoch,
    );
    // The next epoch's first `keep` records are its parent's, which stores them.
    sql.exec("INSERT OR IGNORE INTO storage_epochs (epoch, keep, parent, through, verified) VALUES (?, ?, ?, ?, ?)", next, keep, epoch, keep, keep);
    this.armStore();
  }

  /** The most cut records this object keeps; a test makes it small. */
  protected cutKeepLimit(): number {
    return CUT_KEEP_MAX_BYTES;
  }

  /** How far an epoch goes, and how far it is translated: live for the current one, as cut for the others. */
  private epochLimits(row: StorageEpoch, current: number | null, count: number): { last: number; translated: number } {
    if (row.epoch === current) return { last: count, translated: Math.min(count, this.translation()?.atxf_through ?? 0) };
    return { last: row.last ?? 0, translated: row.translated ?? 0 };
  }

  /**
   * The next object R2 lacks, oldest epoch first: an epoch's header, then its records from
   * `through + 1` up to the last translated one, at most a segment's worth. Null when R2 has all
   * it can have now.
   */
  private nextUnit(): StoragePending | null {
    const sql = this.ctx.storage.sql;
    const transcript = this.transcript();
    if (!transcript) return null;
    const count = this.count();
    for (const row of sql.exec<StorageEpoch>("SELECT * FROM storage_epochs ORDER BY epoch").toArray()) {
      const { last, translated } = this.epochLimits(row, transcript.epoch, count);
      if (last === 0) continue;
      if (row.header_saved === 0) return { kind: "header", epoch: row.epoch, from: null, to: null, stored: 0 };
      if (last <= row.keep || row.through >= translated) continue;
      let to = row.through;
      let bytes = 0;
      for (const record of this.storableRows(row.epoch, transcript.epoch, row.through + 1, Math.min(translated, row.through + SEGMENT_RECORDS))) {
        if (to > row.through && bytes + record.bytes > SEGMENT_BYTES) break;
        bytes += record.bytes;
        to = record.cursor;
      }
      if (to > row.through) return { kind: "segment", epoch: row.epoch, from: row.through + 1, to, stored: 0 };
    }
    return null;
  }

  /**
   * Sizes of an epoch's records in a range. The current epoch's are in `records`; a cut one's are
   * in the side table, or, for those it shares with every later epoch, still in `records`.
   */
  private storableRows(epoch: number, current: number, from: number, to: number): Array<{ cursor: number; bytes: number }> {
    const sql = this.ctx.storage.sql;
    if (epoch === current) return sql.exec<{ cursor: number; bytes: number }>("SELECT cursor, bytes FROM records WHERE cursor BETWEEN ? AND ? ORDER BY cursor", from, to).toArray();
    return sql.exec<{ cursor: number; bytes: number }>(
      `SELECT cursor, bytes FROM storage_cut WHERE epoch = ? AND cursor BETWEEN ? AND ?
       UNION ALL SELECT cursor, bytes FROM records WHERE cursor BETWEEN ? AND ?
         AND cursor NOT IN (SELECT cursor FROM storage_cut WHERE epoch = ?)
       ORDER BY cursor`, epoch, from, to, from, to, epoch).toArray();
  }

  /** One epoch's records in a range, as committed: line, ATXF, hash and chain. */
  private heldRecords(epoch: number, current: number, from: number, to: number): Array<{ cursor: number; line: string; atxf: string; chain: string }> {
    const sql = this.ctx.storage.sql;
    if (epoch === current) {
      return sql.exec<{ cursor: number; line: string | null; atxf: string | null; chain: string }>(
        "SELECT cursor, line, atxf, chain FROM records WHERE cursor BETWEEN ? AND ? ORDER BY cursor", from, to).toArray()
        .map((row) => ({ cursor: row.cursor, chain: row.chain, line: row.line ?? this.parts(row.cursor), atxf: row.atxf ?? this.parts(row.cursor, "atxf_parts") }));
    }
    const cutParts = (cursor: number, kind: string) => sql.exec<{ data: string }>(
      "SELECT data FROM storage_cut_parts WHERE epoch = ? AND cursor = ? AND kind = ? ORDER BY idx", epoch, cursor, kind).toArray().map((row) => row.data).join("");
    // Kept aside, or shared with every later epoch and still in `records` (see keepForStorage).
    return sql.exec<{ cursor: number; line: string | null; atxf: string | null; chain: string; kept: number }>(
      `SELECT cursor, line, atxf, chain, 1 AS kept FROM storage_cut WHERE epoch = ? AND cursor BETWEEN ? AND ?
       UNION ALL SELECT cursor, line, atxf, chain, 0 AS kept FROM records WHERE cursor BETWEEN ? AND ?
         AND cursor NOT IN (SELECT cursor FROM storage_cut WHERE epoch = ?)
       ORDER BY cursor`, epoch, from, to, from, to, epoch).toArray()
      .map((row) => row.kept === 1
        ? { cursor: row.cursor, chain: row.chain, line: row.line ?? cutParts(row.cursor, "line"), atxf: row.atxf ?? cutParts(row.cursor, "atxf") }
        : { cursor: row.cursor, chain: row.chain, line: row.line ?? this.parts(row.cursor), atxf: row.atxf ?? this.parts(row.cursor, "atxf_parts") });
  }

  /** The object a unit is: its key, bytes and metadata, built from what this object holds, the same on every try. */
  private build(unit: StoragePending, binding: SessionBinding, generation: string, transcript: Transcript): {
    key: string; body: Uint8Array<ArrayBuffer>; meta: Record<string, string>; lines: string[]; offsets: Array<{ cursor: number; offset: number; length: number }>;
  } {
    const prefix = generationPrefix(binding, generation);
    const sql = this.ctx.storage.sql;
    const row = sql.exec<StorageEpoch>("SELECT * FROM storage_epochs WHERE epoch = ?", unit.epoch).one();
    if (unit.kind === "header") {
      const headerLine = row.header ?? transcript.header;
      const headerHash = row.header_hash ?? transcript.header_hash;
      const header = new AtxfTranslator().start(headerLine);
      const axo: AxoHeaderExt = {
        accountId: binding.accountId, hostId: binding.hostId, sessionId: binding.sessionId, generation,
        epoch: unit.epoch, keep: row.keep, parent: row.parent, headerLine, headerHash, converter: ATXF_CONVERTER,
      };
      const json = JSON.stringify({ ...header, ext: { ...(header as { ext?: Record<string, unknown> }).ext, axo } });
      return { key: prefix + headerName(unit.epoch), body: encoder.encode(json), meta: { epoch: String(unit.epoch) }, lines: [], offsets: [] };
    }
    const held = this.heldRecords(unit.epoch, transcript.epoch, unit.from!, unit.to!);
    if (held.length !== unit.to! - unit.from! + 1 || held.some((record, index) => record.cursor !== unit.from! + index))
      throw new Error(`epoch ${unit.epoch} no longer holds records ${unit.from}-${unit.to}`);
    const { body, offsets } = segmentBody(held.map((record) => withNative(record.atxf, record.line)));
    const meta: SegmentMeta = { epoch: String(unit.epoch), from: String(unit.from), to: String(unit.to), chain: held.at(-1)!.chain };
    return {
      key: prefix + segmentName(unit.epoch, unit.from!, unit.to!), body, meta, lines: held.map((record) => record.line),
      offsets: offsets.map((at, index) => ({ cursor: held[index]!.cursor, ...at })),
    };
  }

  /**
   * Stores the next object R2 lacks, if storing is due: writes the unit down before its PUT
   * (outbox), PUTs it once with `If-None-Match: *`, reads it back, and only then records that R2
   * gave it back (readBackBeforeDrop, without the drop: release 1 keeps every line). A failure is
   * retried with backoff; R2 giving back other bytes stops storing for this Session.
   */
  private async store(): Promise<void> {
    const bucket = this.segments();
    if (!bucket) return;
    const sql = this.ctx.storage.sql;
    const state = this.storageRow();
    if (state.refused !== null || state.due_at === null || state.due_at > Date.now()) return;
    const binding = this.identity();
    const transcript = this.transcript();
    if (!binding || !transcript) {
      sql.exec("UPDATE storage SET due_at = NULL");
      return;
    }
    this.ensureEpoch(transcript.epoch);
    let unit = sql.exec<StoragePending>('SELECT kind, epoch, "from", "to", stored FROM storage_pending').toArray()[0];
    if (!unit) {
      const next = this.nextUnit();
      if (!next) {
        sql.exec("UPDATE storage SET due_at = NULL, failures = 0");
        return;
      }
      unit = next;
      // Written down before the PUT: a retry sends this range again, never a longer one from the same cursor.
      sql.exec('INSERT INTO storage_pending (singleton, kind, epoch, "from", "to", stored) VALUES (1, ?, ?, ?, ?, 0)', unit.kind, unit.epoch, unit.from, unit.to);
    }
    const pending = unit;
    let built: ReturnType<AxoSessionDO["build"]> | undefined;
    const refuse = (why: string) => {
      sql.exec("UPDATE storage SET refused = ?, due_at = NULL", why);
      console.error(JSON.stringify({ event: "session.storage_refused", key: built?.key, why }));
    };
    const started = Date.now();
    try {
      built = this.build(pending, binding, state.generation, transcript);
      const object = built;
      const sha256 = await sha256Hex(object.body);
      if (pending.stored === 0) {
        const put = await bucket.put(object.key, object.body, {
          onlyIf: new Headers({ "If-None-Match": "*" }),
          sha256,
          customMetadata: object.meta,
          httpMetadata: { contentType: pending.kind === "header" ? "application/json" : "application/jsonl" },
        });
        if (put === null) {
          // The key is taken: an earlier try whose answer was lost stored it, or something else did.
          const there = await bucket.head(object.key);
          const theirs = there?.checksums.sha256 ? await bytesHex(there.checksums.sha256) : null;
          if (theirs !== sha256) return refuse(`another object is stored at ${object.key}`);
        }
        this.ctx.storage.transactionSync(() => {
          sql.exec("UPDATE storage_pending SET stored = 1");
          if (pending.kind === "segment") {
            sql.exec("UPDATE storage_epochs SET through = MAX(through, ?) WHERE epoch = ?", pending.to, pending.epoch);
            // Rows of the current epoch learn their segment; a cut since moved the rest aside.
            if (this.transcript()?.epoch === pending.epoch) {
              const name = object.key.slice(object.key.lastIndexOf("epoch-"));
              for (const at of object.offsets)
                sql.exec("UPDATE records SET segment = ?, seg_offset = ?, seg_length = ? WHERE cursor = ?", name, at.offset, at.length, at.cursor);
            }
          }
        });
      }

      // Read back: R2 must give the bytes, and every Pi line, exactly as this object holds them.
      const back = await bucket.get(object.key);
      if (!back) throw new Error(`${object.key} is not there after it was stored`);
      const bytes = new Uint8Array(await back.arrayBuffer());
      if ((await sha256Hex(bytes)) !== sha256) return refuse(`${object.key} came back with other bytes`);
      if (pending.kind === "segment") {
        const lines = segmentLines(new TextDecoder().decode(bytes));
        if (lines.length !== object.lines.length || lines.some((line, index) => line !== object.lines[index]))
          return refuse(`${object.key} came back with other lines`);
      }
      this.ctx.storage.transactionSync(() => {
        sql.exec("DELETE FROM storage_pending");
        if (pending.kind === "header") {
          sql.exec("UPDATE storage_epochs SET header_saved = 1 WHERE epoch = ?", pending.epoch);
        } else {
          sql.exec("UPDATE storage_epochs SET verified = MAX(verified, ?) WHERE epoch = ?", pending.to, pending.epoch);
          // What a cut moved aside goes only once R2 gave it back.
          sql.exec("DELETE FROM storage_cut WHERE epoch = ? AND cursor BETWEEN ? AND ?", pending.epoch, pending.from, pending.to);
          sql.exec("DELETE FROM storage_cut_parts WHERE epoch = ? AND cursor BETWEEN ? AND ?", pending.epoch, pending.from, pending.to);
        }
        sql.exec("UPDATE storage SET failures = 0, due_at = ?", this.nextUnit() === null ? null : Date.now());
      });
      console.log(JSON.stringify({ event: "session.storage_stored", kind: pending.kind, epoch: pending.epoch, from: pending.from, to: pending.to, bytes: object.body.byteLength, ms: Date.now() - started }));
    } catch (error) {
      const failures = this.storageRow().failures + 1;
      const wait = Math.min(2 ** failures * 60_000, STORE_RETRY_MAX_MS);
      sql.exec("UPDATE storage SET failures = ?, due_at = ?", failures, Date.now() + wait);
      console.error(JSON.stringify({ event: "session.storage_failed", epoch: pending.epoch, failures, error: error instanceof Error ? error.message : String(error) }));
    }
  }

  /**
   * Sets the one alarm to the earliest job (RFD0044, oneAlarm): now if translation waits, or when
   * R2 is due. Nothing else sets it, since setting it replaces the other job's time.
   */
  private async scheduleAlarm(count?: number): Promise<void> {
    const state = this.translation();
    const now = Date.now();
    const due = this.segments() ? this.storageRow() : undefined;
    const times: number[] = [];
    if (state && state.atxf_error === null && state.atxf_through < (count ?? this.count())) times.push(now);
    if (due && due.refused === null && due.due_at !== null) times.push(Math.max(now, due.due_at));
    if (times.length === 0) return;
    const at = Math.min(...times);
    const set = await this.ctx.storage.getAlarm();
    // An alarm already set for the same time, or one already due, does the job.
    if (set === at || (set !== null && set <= now && at <= now)) return;
    await this.ctx.storage.setAlarm(at);
  }

  private identity(): SessionBinding | undefined {
    if (this.boundIdentity) return this.boundIdentity;
    const row = this.ctx.storage.sql.exec<{ account_id: string; host_id: string; session_id: string }>(
      "SELECT account_id, host_id, session_id FROM session_identity WHERE singleton = 1").toArray()[0];
    if (!row) return undefined;
    this.boundIdentity = { accountId: row.account_id, hostId: row.host_id, sessionId: row.session_id };
    return this.boundIdentity;
  }

  /**
   * Translates a batch just committed after `before` records inline whenever persistent ATXF state
   * is caught up (warm or cold after DO eviction), avoiding a separate alarm wake-up; legacy DOs
   * needing a one-time state backfill, or anything that exceeds the batch budget, finish in an alarm.
   */
  private async translateAfterAppend(before: number, epoch: number, count: number): Promise<void> {
    const behind = this.translation();
    if (behind && behind.atxf_error === null && behind.atxf_through === before) {
      const ready = before === 0 || (behind.atxf_state_through === before && behind.atxf_state_epoch === epoch);
      if (ready) this.translate(SYNC.appendRecords, TRANSLATE_BYTES);
    }
    await this.scheduleAlarm(count);
  }

  /**
   * Translates records after `atxf_through`, in cursor order, up to `records` records or about
   * `bytes` bytes of lines, using persistent indexed SQLite state in O(delta) time and rowsRead.
   * For pre-existing DOs upgraded from older schemas (`atxf_state_through < atxf_through`),
   * backfills the lookup tables once from stored ATXF metadata without rehashing. Returns whether
   * more remain. Writes nothing but the ATXF columns and state tables, and stops for good, with
   * `atxf_error`, at a line the translator refuses.
   */
  private translate(records: number, bytes: number): boolean {
    const sql = this.ctx.storage.sql;
    const transcript = this.transcript();
    const state = this.translation();
    if (!transcript || !state || state.atxf_error !== null) return false;
    const count = this.count();
    if (state.atxf_through >= count) return false;
    const stop = (at: number, error: unknown) => {
      this.validatedAtxfHeader = undefined;
      const message = error instanceof Error ? error.message : String(error);
      sql.exec("UPDATE transcript SET atxf_error = ?", `record ${at}: ${message}`);
      console.error(JSON.stringify({ event: "session.atxf_stopped", cursor: at, error: message }));
      return false;
    };

    let header: TranscriptHeader;
    try {
      header = this.ensureAtxfHeader(transcript, state.atxf_through);
    } catch (error) {
      return stop(state.atxf_through, error);
    }

    let stateThrough = state.atxf_state_through;
    let firstContext = state.atxf_first_context;
    if (state.atxf_through === 0 || state.atxf_state_epoch !== transcript.epoch) {
      if (stateThrough > 0 || state.atxf_state_epoch !== transcript.epoch) {
        this.ctx.storage.transactionSync(() => {
          sql.exec("DELETE FROM atxf_records");
          sql.exec("DELETE FROM atxf_aliases");
          sql.exec("DELETE FROM atxf_tool_calls");
          sql.exec("UPDATE transcript SET atxf_state_through = 0, atxf_state_epoch = ?, atxf_first_context = NULL", transcript.epoch);
        });
      }
      stateThrough = 0;
      firstContext = null;
    } else if (stateThrough > state.atxf_through) {
      this.ctx.storage.transactionSync(() => {
        sql.exec("DELETE FROM atxf_records WHERE cursor > ?", state.atxf_through);
        sql.exec("DELETE FROM atxf_aliases WHERE cursor > ?", state.atxf_through);
        sql.exec("DELETE FROM atxf_tool_calls WHERE cursor > ?", state.atxf_through);
        sql.exec(
          `UPDATE transcript SET atxf_state_through = ?,
             atxf_first_context = CASE WHEN atxf_first_context <= ? THEN atxf_first_context ELSE NULL END`,
          state.atxf_through, state.atxf_through,
        );
      });
      stateThrough = state.atxf_through;
      if (firstContext !== null && firstContext > state.atxf_through) firstContext = null;
    }

    const translator = new SqliteAtxfTranslator(sql, header, firstContext);
    let remainingRecords = records;
    let spent = 0;

    if (stateThrough < state.atxf_through) {
      let backfillError: { at: number; error: unknown } | undefined;
      this.ctx.storage.transactionSync(() => {
        for (const row of sql.exec<{ cursor: number; id: string | null; atxf_hash: string | null; atxf: string | null; line: string | null; bytes: number }>(
          "SELECT cursor, id, atxf_hash, atxf, line, bytes FROM records WHERE cursor > ? AND cursor <= ? ORDER BY cursor LIMIT ?",
          stateThrough, state.atxf_through, remainingRecords,
        )) {
          if (spent > 0 && spent + row.bytes > bytes) break;
          try {
            const storedAtxf = row.atxf ?? this.parts(row.cursor, "atxf_parts");
            translator.backfill(row.cursor, row.id, row.atxf_hash, storedAtxf, () => row.line ?? this.parts(row.cursor));
          } catch (error) {
            backfillError = { at: row.cursor, error };
            break;
          }
          stateThrough = row.cursor;
          spent += row.bytes;
          remainingRecords -= 1;
        }
        sql.exec(
          "UPDATE transcript SET atxf_state_through = ?, atxf_state_epoch = ?, atxf_first_context = ?",
          stateThrough, transcript.epoch, translator.firstContext,
        );
      });
      if (backfillError) return stop(backfillError.at, backfillError.error);
      if (stateThrough < state.atxf_through) return true;
      if (remainingRecords <= 0 || spent >= bytes) return state.atxf_through < count;
    }

    let cursor = state.atxf_through;
    let refused: { at: number; error: unknown } | undefined;
    this.ctx.storage.transactionSync(() => {
      for (const row of sql.exec<{ cursor: number; line: string | null; bytes: number }>(
        "SELECT cursor, line, bytes FROM records WHERE cursor > ? ORDER BY cursor LIMIT ?", cursor, remainingRecords)) {
        if (spent > 0 && spent + row.bytes > bytes) break;
        let record: EntryRecord & { hash: string };
        try {
          record = translator.next(row.cursor, row.line ?? this.parts(row.cursor));
        } catch (error) {
          refused = { at: row.cursor, error };
          break;
        }
        const stored = storedForm(record);
        const inline = stored.length <= PART_CHARS;
        sql.exec("UPDATE records SET atxf_hash = ?, atxf = ? WHERE cursor = ?", record.hash, inline ? stored : null, row.cursor);
        if (!inline) {
          sql.exec("DELETE FROM atxf_parts WHERE cursor = ?", row.cursor);
          splitParts(stored).forEach((data, idx) =>
            sql.exec("INSERT INTO atxf_parts (cursor, idx, data) VALUES (?, ?, ?)", row.cursor, idx, data));
        }
        cursor = row.cursor;
        spent += row.bytes;
      }
      sql.exec(
        "UPDATE transcript SET atxf_through = ?, atxf_state_through = ?, atxf_state_epoch = ?, atxf_first_context = ?",
        cursor, cursor, transcript.epoch, translator.firstContext,
      );
    });
    if (refused) return stop(refused.at, refused.error);
    return cursor < count;
  }

  /** Sets an alarm to translate, if records wait for it (RFD0035): a Session stored before, or one that fell behind. */
  private async catchUp(count = this.count()): Promise<void> {
    const state = this.translation();
    if (state && state.atxf_error === null && state.atxf_through < count) await this.scheduleAlarm(count);
  }

  /** Validates or initializes the ATXF header line in O(1) without replaying any transcript records. */
  private ensureAtxfHeader(transcript: Transcript, through: number): TranscriptHeader {
    const cached = this.validatedAtxfHeader;
    if (through > 0 && cached && cached.header === transcript.header && cached.converter === ATXF_CONVERTER) {
      return cached.parsed;
    }
    const sql = this.ctx.storage.sql;
    const header = new AtxfTranslator().start(transcript.header);
    const headerJson = JSON.stringify(header);
    if (through === 0) {
      sql.exec("UPDATE transcript SET atxf_header = ?, atxf_converter = ?", headerJson, ATXF_CONVERTER);
      this.validatedAtxfHeader = { header: transcript.header, converter: ATXF_CONVERTER, parsed: header };
      return header;
    }
    const stored = sql.exec<{ atxf_header: string | null; atxf_converter: string | null }>(
      "SELECT atxf_header, atxf_converter FROM transcript WHERE singleton = 1",
    ).one();
    if (stored.atxf_converter !== ATXF_CONVERTER) throw new Error(`translated with ${stored.atxf_converter}, not ${ATXF_CONVERTER}`);
    if (stored.atxf_header !== headerJson) throw new Error("the ATXF header no longer matches its line");
    this.validatedAtxfHeader = { header: transcript.header, converter: ATXF_CONVERTER, parsed: header };
    return header;
  }

  /** The highest fence a head read carried; 0 before any. */
  private fence(): number {
    return this.ctx.storage.sql.exec<{ fence: number }>("SELECT fence FROM write_fence WHERE singleton = 1").toArray()[0]?.fence ?? 0;
  }

  /**
   * Whether a write with `fence` comes from before the last head read.
   */
  private fenced(fence: number): boolean {
    return fence < this.fence();
  }

  private translation(): Translation | undefined {
    return this.ctx.storage.sql.exec<Translation>(
      "SELECT atxf_through, atxf_error, atxf_state_through, atxf_state_epoch, atxf_first_context FROM transcript WHERE singleton = 1",
    ).toArray()[0];
  }

  private parts(cursor: number, table: "record_parts" | "atxf_parts" = "record_parts"): string {
    return this.ctx.storage.sql.exec<{ data: string }>(`SELECT data FROM ${table} WHERE cursor = ? ORDER BY idx`, cursor)
      .toArray().map((row) => row.data).join("");
  }

  private transcript(): Transcript | undefined {
    return this.ctx.storage.sql.exec<Transcript>("SELECT header, header_hash, epoch FROM transcript WHERE singleton = 1").toArray()[0];
  }

  private count(): number {
    return this.ctx.storage.sql.exec<{ count: number | null }>("SELECT MAX(cursor) AS count FROM records").one().count ?? 0;
  }

  private chainAt(position: number, transcript: Transcript): string | undefined {
    if (position === 0) return transcript.header_hash;
    return this.ctx.storage.sql.exec<{ chain: string }>("SELECT chain FROM records WHERE cursor = ?", position).toArray()[0]?.chain;
  }

  /** Whether this object belongs to `binding`; with `bind`, an unbound object takes it. */
  private owns(binding: SessionBinding, bind = false): boolean {
    const identity = this.identity();
    if (!identity) {
      if (bind) {
        this.ctx.storage.sql.exec("INSERT INTO session_identity (singleton, account_id, host_id, session_id) VALUES (1, ?, ?, ?)",
          binding.accountId, binding.hostId, binding.sessionId);
        this.boundIdentity = { ...binding };
      }
      return true;
    }
    return identity.accountId === binding.accountId && identity.hostId === binding.hostId && identity.sessionId === binding.sessionId;
  }
}

/**
 * The progress slot a durable record completes (RFD0018, Ephemeral progress): an assistant
 * message ends the `"message"` slot, and a tool result ends its tool call's slot.
 */
export function clearedSlot(line: string): string | null {
  try {
    const entry = JSON.parse(line) as { type?: unknown; message?: { role?: unknown; toolCallId?: unknown } };
    if (entry.type !== "message") return null;
    if (entry.message?.role === "assistant") return "message";
    if (entry.message?.role === "toolResult" && typeof entry.message.toolCallId === "string") return entry.message.toolCallId;
  } catch {
    // Not a record a slot waits for.
  }
  return null;
}

async function bytesHex(buffer: ArrayBuffer): Promise<string> {
  return [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Cuts a line into parts that each fit a SQLite value, never between a surrogate pair. */
function splitParts(line: string): string[] {
  const parts: string[] = [];
  for (let start = 0; start < line.length;) {
    let end = Math.min(line.length, start + PART_CHARS);
    const last = line.charCodeAt(end - 1);
    if (end < line.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
    parts.push(line.slice(start, end));
    start = end;
  }
  return parts;
}
