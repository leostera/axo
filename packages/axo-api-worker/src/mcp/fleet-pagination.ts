/**
 * Pure K-way distributed keyset pagination for account-wide `agents_list`.
 *
 * Each host (live or cached offline) is queried for at most `limit` agents using the native `axod` `ListCursor`
 * (`l1:<sort_ts>:<raw_id>`). Results are merged globally by `(sortTs DESC, rawId DESC, hostName ASC)`
 * and the opaque fleet cursor (`f1:<base64url>`) records the exact per-host frontier for the next
 * page, marking exhausted hosts `"done"` so subsequent pages skip them entirely.
 */

export type FleetHostPage = {
  readonly hostId: string;
  readonly hostName: string;
  readonly agents: ReadonlyArray<Record<string, unknown>>;
  readonly nextCursor?: string;
};

const HOST_CURSOR_RE = /^l1:-?\d+:[A-Za-z0-9_.:-]+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseAgentSortSeconds(agent: Record<string, unknown>): number {
  const raw =
    typeof agent.lastActivityAt === "string"
      ? agent.lastActivityAt
      : typeof agent.lastEntryAt === "string"
        ? agent.lastEntryAt
        : typeof agent.updatedAt === "string"
          ? agent.updatedAt
          : typeof agent.createdAt === "string"
            ? agent.createdAt
            : "";
  const ms = raw ? Date.parse(raw) : NaN;
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}

export function encodeFleetCursor(frontier: Readonly<Record<string, string>>): string {
  const raw = JSON.stringify({ v: 1, h: frontier });
  const encoded = btoa(raw).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  return `f1:${encoded}`;
}

export function decodeFleetCursor(cursor: string): Record<string, string> | null {
  if (!cursor.startsWith("f1:")) return null;
  const body = cursor.slice(3);
  if (body.length === 0 || body.length > 8192) return null;
  try {
    const padded = body.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (body.length % 4)) % 4);
    const parsed: unknown = JSON.parse(atob(padded));
    if (!isRecord(parsed) || parsed.v !== 1 || !isRecord(parsed.h)) return null;
    const out: Record<string, string> = {};
    for (const [hostId, val] of Object.entries(parsed.h)) {
      if (!hostId || typeof val !== "string") return null;
      if (val !== "done" && !HOST_CURSOR_RE.test(val)) return null;
      out[hostId] = val;
    }
    return out;
  } catch {
    return null;
  }
}

export function mergeFleetAgentsPage(
  limit: number,
  priorFrontier: Readonly<Record<string, string>>,
  hostPages: ReadonlyArray<FleetHostPage>,
  rewriteAgent: (hostName: string, agent: Record<string, unknown>) => Record<string, unknown>,
): { readonly agents: Array<Record<string, unknown>>; readonly nextCursor?: string } {
  type MergedCandidate = {
    readonly hostId: string;
    readonly hostName: string;
    readonly rawId: string;
    readonly sortTs: number;
    readonly wire: Record<string, unknown>;
  };

  const candidates: MergedCandidate[] = [];
  for (const hp of hostPages) {
    for (const raw of hp.agents) {
      const rawId = typeof raw.id === "string" ? raw.id : "";
      if (!rawId) continue;
      candidates.push({
        hostId: hp.hostId,
        hostName: hp.hostName,
        rawId,
        sortTs: parseAgentSortSeconds(raw),
        wire: rewriteAgent(hp.hostName, raw),
      });
    }
  }

  candidates.sort((a, b) => {
    if (b.sortTs !== a.sortTs) return b.sortTs - a.sortTs;
    // Match axod's Rust `b.id.cmp(&a.id)` (ASCII codepoint descending) so partial-batch cursors
    // align 1:1 with `axod`'s `(*ts, id) < (cursor.sort_ts_ms, cursor.agent_id)` predicate.
    if (b.rawId !== a.rawId) return b.rawId > a.rawId ? 1 : -1;
    if (a.hostName !== b.hostName) return a.hostName > b.hostName ? 1 : -1;
    return 0;
  });

  const page = candidates.slice(0, limit);
  const emittedCountByHost = new Map<string, number>();
  const lastEmittedByHost = new Map<string, MergedCandidate>();
  for (const item of page) {
    emittedCountByHost.set(item.hostId, (emittedCountByHost.get(item.hostId) ?? 0) + 1);
    lastEmittedByHost.set(item.hostId, item);
  }

  const nextFrontier: Record<string, string> = { ...priorFrontier };
  let hasMore = false;

  for (const hp of hostPages) {
    const emitted = emittedCountByHost.get(hp.hostId) ?? 0;
    const hostHasMore = typeof hp.nextCursor === "string" && hp.nextCursor.length > 0;
    const remainingOnHost = emitted < hp.agents.length || hostHasMore;

    if (!remainingOnHost) {
      nextFrontier[hp.hostId] = "done";
      continue;
    }

    hasMore = true;
    if (emitted === 0) {
      // Host returned items, all older than the page cutoff; keep its prior frontier unchanged.
      continue;
    }
    if (emitted === hp.agents.length && hostHasMore) {
      nextFrontier[hp.hostId] = hp.nextCursor!;
    } else {
      const last = lastEmittedByHost.get(hp.hostId)!;
      nextFrontier[hp.hostId] = `l1:${last.sortTs}:${last.rawId}`;
    }
  }

  const agents = page.map((item) => item.wire);
  return hasMore ? { agents, nextCursor: encodeFleetCursor(nextFrontier) } : { agents };
}
