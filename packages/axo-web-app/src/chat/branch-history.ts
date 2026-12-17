import type { BranchEntry, BranchSnapshot } from "@axo/protocol";
import type { FeedItem } from "./feed.ts";
import type { Session } from "./workbench.ts";

type Target = Pick<BranchEntry, "hostId" | "sessionId">;
const same = (entry: Target, other: Target) =>
  entry.hostId === other.hostId && entry.sessionId === other.sessionId;

export interface Split {
  cursor: number;
  origin?: BranchEntry;
  forks: BranchEntry[];
  history: BranchEntry[];
}

/** A single branch can have several read-only versions. Their parents and children may differ. */
export function branchHistory(snapshot: BranchSnapshot, session: Session) {
  const entries: BranchEntry[] = snapshot.entries.length ? snapshot.entries : [{
    hostId: session.hostId, sessionId: session.sessionId, name: session.name ?? "Session",
    branchId: session.sessionId, createdAt: session.createdAt ?? 0,
  }];
  const current = entries.find(entry => same(entry, session));
  const branches = entries.filter(entry => !entry.version);
  const versions = entries.filter(entry => entry.version);
  const numbers = new Map<BranchEntry, number>();
  const counts = new Map<string, number>();
  for (const entry of versions) {
    const number = (counts.get(entry.branchId) ?? 0) + 1;
    counts.set(entry.branchId, number);
    numbers.set(entry, number);
  }
  const active = branches.find(entry => entry.branchId === current?.branchId);
  const parent = (entry: BranchEntry) => entry.parent && entries.find(other => same(other, entry.parent!));
  const title = (entry: BranchEntry) => {
    if (!entry.version) return entry.name;
    return `Before ${entry.version} · ${numbers.get(entry)}`;
  };
  const splits = new Map<number, Split>();
  function at(cursor: number): Split {
    if (!splits.has(cursor)) splits.set(cursor, { cursor, forks: [], history: [] });
    return splits.get(cursor)!;
  }
  if (current?.parent) at(current.parent.cursor).origin = parent(current);
  for (const child of branches) {
    if (child.parent && same(child.parent, session)) at(child.parent.cursor).forks.push(child);
  }
  for (const version of versions.reverse()) {
    if (active && same(active, session) && version.branchId === active.branchId) at(version.keep ?? 0).history.push(version);
  }
  return { branches, versions, active, current, parent, title, splits };
}

export type BranchHistory = ReturnType<typeof branchHistory>;

/** Tool results and receipts can be invisible. A split follows the last visible piece at or before it. */
export function rowAt(items: readonly FeedItem[], cursor: number): number {
  for (let i = items.length - 1; i >= 0; i--) {
    const row = items[i].row;
    if (row.kind === "message" && row.message.at && row.message.at.cursor <= cursor) return i;
  }
  return -1;
}

export function forkName(name: string, entries: BranchEntry[]): string {
  const taken = new Set(entries.map(entry => entry.name));
  for (let number = 1; ; number++) {
    const suffix = number === 1 ? " · Fork" : ` · Fork ${number}`;
    const title = name.slice(0, 80 - suffix.length).trimEnd() + suffix;
    if (!taken.has(title)) return title;
  }
}
