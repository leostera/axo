import type { BranchEntry, BranchMutation, BranchSnapshot } from "@axo/protocol";

/** The account indexes relationships only. The actual histories stay in their SessionDOs. */
export type Reference = Pick<BranchEntry, "hostId" | "sessionId">;
export type BranchIntent = Pick<BranchMutation, "op" | "requestId" | "revision"> & {
  source: BranchEntry;
  digest: string;
};
export type BranchCommit = BranchIntent & {
  child: BranchEntry;
  keep: number;
  saved?: BranchEntry["saved"];
};
type Claim = { kind: "busy" } | { kind: "conflict" } | { kind: "granted" | "replay"; snapshot: BranchSnapshot };
export type BranchDirectory = {
  branchList(target: Reference): Promise<BranchSnapshot>;
  branchRecordFork(source: BranchEntry, child: BranchEntry, keep: number): Promise<void>;
  branchClaim(intent: BranchIntent): Promise<Claim>;
  branchCommit(change: BranchCommit): Promise<BranchSnapshot>;
  branchRelease(requestId: string, digest: string): Promise<void>;
  branchDelivered(requestId: string): Promise<void>;
};

export const sameSession = (a: Reference, b: Reference) => a.hostId === b.hostId && a.sessionId === b.sessionId;
const key = (ref: Reference) => ref.hostId + "/" + ref.sessionId;

export function activeBranch(entries: BranchEntry[], target: Reference) {
  const source = entries.find(entry => sameSession(entry, target));
  return source && entries.find(entry => !entry.version && entry.branchId === source.branchId);
}

/** Move links only when both versions actually contain the split point. */
function evolve(entries: BranchEntry[], change: BranchCommit): BranchEntry[] {
  const { op, child, keep, saved } = change;
  const source = entries.find(entry => sameSession(entry, change.source))!;
  const active = activeBranch(entries, source);
  if (!active || entries.some(entry => sameSession(entry, child))) throw new Error("Invalid branch destination");
  if (op === "fork") return [...entries, { ...child, parent: { hostId: source.hostId, sessionId: source.sessionId, cursor: keep } }];
  if (!saved || Boolean(source.version) !== (op === "restore") || active.hostId !== child.hostId)
    throw new Error("Invalid branch replacement");
  const next: BranchEntry = { ...child, branchId: active.branchId };
  if (source.parent && source.parent.cursor <= keep) next.parent = source.parent;
  // A restored prefix can be longer than the version it replaces. The common
  // history ends at the earliest intervening cut, not at the restored tip.
  const split = op !== "restore" ? keep : entries.slice(entries.indexOf(source))
    .reduce((cursor, row) => row.branchId === active.branchId ? Math.min(cursor, row.keep ?? cursor) : cursor, keep);
  return [...entries.map((entry): BranchEntry => {
    if (sameSession(entry, active)) return { ...entry, version: op, keep: split, saved };
    if (entry.parent && ((sameSession(entry.parent, source) && entry.parent.cursor <= keep)
      || (sameSession(entry.parent, active) && entry.parent.cursor <= split)))
      return { ...entry, parent: { hostId: child.hostId, sessionId: child.sessionId, cursor: entry.parent.cursor } };
    return entry;
  }), next];
}

type Receipt = {
  family: string; digest: string; opened: string | null; expires: number; pending_edit: number;
};

export class BranchStore {
  private readonly sql: SqlStorage;
  constructor(private readonly storage: DurableObjectStorage) {
    this.sql = storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS branch_members (id TEXT PRIMARY KEY, family TEXT NOT NULL, entry TEXT NOT NULL)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS branch_family ON branch_members(family)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS branch_ops (id TEXT PRIMARY KEY, family TEXT NOT NULL, digest TEXT NOT NULL, opened TEXT, expires INTEGER NOT NULL, pending_edit INTEGER NOT NULL)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS branch_history ON branch_ops(family, opened)");
  }

  private family(target: Reference) {
    return this.sql.exec<{ family: string }>("SELECT family FROM branch_members WHERE id=?", key(target)).toArray()[0]?.family ?? key(target);
  }

  list(target: Reference): BranchSnapshot {
    const family = this.family(target);
    const entries = this.sql.exec<{ entry: string }>("SELECT entry FROM branch_members WHERE family=? ORDER BY rowid", family)
      .toArray().map(row => JSON.parse(row.entry) as BranchEntry);
    // Each successful operation adds exactly one member. A solo session has revision zero.
    return { entries, revision: Math.max(0, entries.length - 1) };
  }

  /** Index successful MCP forks too, not only interactive history mutations. Replays are harmless. */
  recordFork(source: BranchEntry, child: BranchEntry, keep: number): void {
    this.storage.transactionSync(() => {
      if (sameSession(source, child)) throw new Error("Invalid fork destination");
      const family = this.family(source);
      const existing = this.sql.exec<{ family: string }>("SELECT family FROM branch_members WHERE id=?", key(child)).toArray()[0];
      if (existing) {
        if (existing.family !== family) throw new Error("Fork destination belongs to another family");
        return;
      }
      this.sql.exec("INSERT OR IGNORE INTO branch_members VALUES (?, ?, ?)", key(source), family, JSON.stringify(source));
      this.sql.exec("INSERT INTO branch_members VALUES (?, ?, ?)", key(child), family,
        JSON.stringify({ ...child, parent: { hostId: source.hostId, sessionId: source.sessionId, cursor: keep } }));
    });
  }

  private receipt(requestId: string) {
    return this.sql.exec<Receipt>("SELECT * FROM branch_ops WHERE id=?", requestId).toArray()[0];
  }

  /** One writer per family while the daemon creates a real session. Expire abandoned claims. */
  claim(intent: BranchIntent): Claim {
    return this.storage.transactionSync(() => {
      const { source, requestId, digest, revision, op } = intent;
      const family = this.family(source);
      const prior = this.receipt(requestId);
      if (prior && (prior.family !== family || prior.digest !== digest)) return { kind: "conflict" };
      const snapshot = this.list(source);
      if (prior?.opened) {
        snapshot.opened = JSON.parse(prior.opened);
        if (prior.pending_edit) snapshot.warning = "Edit delivery was not confirmed. Check the new session before sending again.";
        return { kind: "replay", snapshot };
      }
      if (revision !== snapshot.revision) return { kind: "conflict" };
      if (this.sql.exec("SELECT 1 FROM branch_ops WHERE family=? AND opened IS NULL AND expires>? LIMIT 1", family, Date.now()).toArray().length)
        return { kind: "busy" };
      this.sql.exec("INSERT OR REPLACE INTO branch_ops VALUES (?, ?, ?, NULL, ?, ?)", requestId, family, digest, Date.now() + 120_000, Number(op === "edit"));
      if (!snapshot.entries.length) snapshot.entries.push(source);
      return { kind: "granted", snapshot };
    });
  }

  commit(change: BranchCommit, onCommit: (active: Reference) => void): BranchSnapshot {
    return this.storage.transactionSync(() => {
      const claim = this.receipt(change.requestId);
      const snapshot = this.list(change.source);
      if (!claim || claim.digest !== change.digest || claim.opened || claim.expires <= Date.now() || snapshot.revision !== change.revision)
        throw new Error("Expired branch operation");
      if (this.sql.exec("SELECT id FROM branch_members WHERE id=?", key(change.child)).toArray().length)
        throw new Error("Branch destination is already in use");
      const existing = new Set(snapshot.entries);
      const previous = snapshot.entries.length ? snapshot.entries : [change.source];
      const entries = evolve(previous, change);
      for (const entry of entries) {
        if (existing.has(entry)) continue;
        this.sql.exec("INSERT INTO branch_members VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET entry=excluded.entry WHERE family=excluded.family",
          key(entry), claim.family, JSON.stringify(entry));
      }
      const { hostId, sessionId } = change.child;
      const opened = { hostId, sessionId };
      this.sql.exec("UPDATE branch_ops SET opened=? WHERE id=?", JSON.stringify(opened), change.requestId);
      onCommit(activeBranch(previous, change.source)!);
      return { revision: snapshot.revision + 1, entries, opened };
    });
  }

  release(requestId: string, digest: string) {
    this.sql.exec("DELETE FROM branch_ops WHERE id=? AND digest=? AND opened IS NULL", requestId, digest);
  }

  delivered(requestId: string) {
    this.sql.exec("UPDATE branch_ops SET pending_edit=0 WHERE id=?", requestId);
  }
}
