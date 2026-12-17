import type { BranchEntry, ProjectRef, ProjectUsageResult } from "@axo/protocol";

export type ProjectUsageOutcome = { result: ProjectUsageResult } | { error: { code: number; message: string } };

export function usageKey(ref: ProjectRef): string {
  return ref.hostId + "/" + ref.sessionId;
}

/**
 * Each fork or edit links two histories with the same first N records. Process the
 * longest prefixes first. When two groups meet, one project session keeps their
 * common records. Nonmembers can connect two siblings, but never absorb usage.
 * This also works if the parent was moved or replaced before this read.
 */
export function sharedPrefixes(entries: BranchEntry[], belongs: (ref: ProjectRef) => boolean) {
  const edges: { left: number; right: number; keep: number }[] = [];
  const position = new Map(entries.map((entry, i) => [usageKey(entry), i]));
  const previous = new Map<string, number>();
  const rank = new Map<string, number>();
  entries.forEach((entry, i) => {
    const parent = entry.parent && position.get(usageKey(entry.parent));
    if (parent !== undefined && entry.parent) edges.push({ left: parent, right: i, keep: entry.parent.cursor });
    const old = previous.get(entry.branchId);
    if (old !== undefined) edges.push({ left: old, right: i, keep: entries[old]!.keep ?? 0 });
    else rank.set(entry.branchId, i);
    previous.set(entry.branchId, i);
  });

  const skipped = new Map<string, number>();
  const roots = entries.map((_, i) => i);
  const owner = entries.map(entry => belongs(entry) ? entry : undefined);
  function root(i: number) {
    while (roots[i] !== i) {
      roots[i] = roots[roots[i]!]!;
      i = roots[i]!;
    }
    return i;
  }
  for (const edge of edges.sort((a, b) => b.keep - a.keep)) {
    const a = root(edge.left), b = root(edge.right);
    if (a === b || edge.keep === 0) continue;
    roots[b] = a;
    const left = owner[a], right = owner[b];
    if (!left || !right) owner[a] = left ?? right;
    else {
      // Attribute the shared part to the original branch even after an edit.
      const preferLeft = rank.get(left.branchId)! <= rank.get(right.branchId)!;
      owner[a] = preferLeft ? left : right;
      skipped.set(usageKey(preferLeft ? right : left), edge.keep);
    }
  }
  return skipped;
}
