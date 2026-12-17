import type { SessionUsage } from "@axo/protocol";

// The first record always fits, even when a single multipart line is larger than this budget.
const PAGE_RECORDS = 2048;
const PAGE_BYTES = 8 * 1024 * 1024;

type Amounts = Pick<SessionUsage, "input" | "output" | "cacheRead" | "cacheWrite" | "totalTokens" | "costUSD">;
type Rollup = {
  totals: SessionUsage;
  // Codex snapshots at the inherited boundary and at the read cursor, inclusive.
  baseline?: Amounts;
  cumulative?: Amounts;
};

export function createUsageTables(sql: SqlStorage): void {
  sql.exec(`CREATE TABLE IF NOT EXISTS usage_rollups (
    inherited INTEGER PRIMARY KEY, epoch INTEGER NOT NULL, totals TEXT NOT NULL)`);
  sql.exec(`CREATE TABLE IF NOT EXISTS usage_calls (
    inherited INTEGER NOT NULL, call_id TEXT NOT NULL, PRIMARY KEY (inherited, call_id))`);
}

function empty(head: number): SessionUsage {
  return {
    head, through: 0, messages: 0, toolCalls: 0, assistantMessages: 0,
    meteredMessages: 0, pricedMessages: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
    totalTokens: 0, costUSD: 0,
  };
}

/** An aggregate can describe the same calls as the per-record entries. Never add the two. */
function result({ totals, baseline, cumulative }: Rollup): SessionUsage {
  if (!cumulative) return totals;
  const delta = (key: keyof Amounts) => Math.max(0, cumulative[key] - (baseline?.[key] ?? 0));
  const costUSD = Math.max(totals.costUSD, delta("costUSD"));
  if (delta("totalTokens") <= totals.totalTokens) return { ...totals, costUSD };
  return {
    ...totals, costUSD, input: delta("input"), output: delta("output"), cacheRead: delta("cacheRead"),
    cacheWrite: delta("cacheWrite"), totalTokens: delta("totalTokens"),
  };
}

/**
 * Read the authoritative Pi/3 lines locally, only on demand. A fork and a whole-session
 * read may have different starting points. Both cursors in the answer are absolute, so
 * a client can keep asking while through < head. A cut discards all projections.
 */
export function readUsage(
  storage: DurableObjectStorage, epoch: number, head: number, after: number, parts: (cursor: number) => string,
): SessionUsage {
  if (head === 0) return empty(head);
  const sql = storage.sql;
  const cached = sql.exec<{ epoch: number; totals: string }>(
    "SELECT epoch, totals FROM usage_rollups WHERE inherited = ?", after).toArray()[0];
  // A rollback to an older Worker can also cut an epoch without clearing these tables.
  const reuse = cached?.epoch === epoch;
  // The prefix may contain a cumulative baseline. Scan it under the same page budget,
  // without charging any of its messages, calls or usage to the fork.
  const state: Rollup = reuse ? JSON.parse(cached.totals) : { totals: empty(head) };
  const { totals } = state;
  if (totals.through === head) return result(state);
  totals.head = head;

  let end = totals.through;
  let bytes = 0;
  for (const row of sql.exec<{ cursor: number; bytes: number }>(
    "SELECT cursor, bytes FROM records WHERE cursor > ? ORDER BY cursor LIMIT ?", totals.through, PAGE_RECORDS)) {
    if (bytes && bytes + row.bytes > PAGE_BYTES) break;
    end = row.cursor;
    bytes += row.bytes;
  }

  const calls = new Set<string>();
  for (const row of sql.exec<{ cursor: number; line: string | null }>(
    "SELECT cursor, line FROM records WHERE cursor BETWEEN ? AND ? ORDER BY cursor", totals.through + 1, end)) {
    addEntry(state, calls, row.line ?? parts(row.cursor), row.cursor <= after);
    totals.through = row.cursor;
  }

  // Commit deduplication and the cursor together, so even a retried partial page counts once.
  storage.transactionSync(() => {
    if (cached && !reuse) sql.exec("DELETE FROM usage_calls WHERE inherited = ?", after);
    const ids = [...calls];
    for (let i = 0; i < ids.length; i += 128) {
      totals.toolCalls += sql.exec(`INSERT OR IGNORE INTO usage_calls (inherited, call_id)
        SELECT ?, value FROM json_each(?) RETURNING 1`, after, JSON.stringify(ids.slice(i, i + 128))).toArray().length;
    }
    sql.exec(`INSERT OR REPLACE INTO usage_rollups (inherited, epoch, totals) VALUES (?, ?, ?)`,
      after, epoch, JSON.stringify(state));
  });
  return result(state);
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function addEntry(state: Rollup, calls: Set<string>, line: string, inherited: boolean): void {
  // The append path already requires every Pi/3 line to be a JSON object.
  const entry = JSON.parse(line) as Record<string, unknown>;
  if (entry.type === "usage" && (entry.kind === "token_count" || entry.kind === "token_usage_record")) {
    // Both native Codex event kinds carry a running total, sometimes repeated verbatim.
    const snapshot = amounts(entry.usage, true);
    const field = inherited ? "baseline" : "cumulative";
    if (snapshot && snapshot.totalTokens >= (state[field]?.totalTokens ?? 0)) state[field] = snapshot;
    return;
  }
  if (inherited) return;
  const { totals } = state;
  // Pi's own session stats include separately billed activity outside assistant replies.
  if (entry.type === "usage" || entry.type === "branch_summary" || entry.type === "compaction") {
    addUsage(totals, entry.usage, false);
    return;
  }
  if (entry.type !== "message") return;
  const message = object(entry.message);
  if (message?.role === "toolResult") {
    addUsage(totals, message.usage, false);
    return;
  }
  if (message?.role !== "user" && message?.role !== "assistant") return;
  totals.messages++;
  if (message.role !== "assistant") return;
  totals.assistantMessages++;

  // Some agents list calls separately, some inline, and a call can also be repeated.
  function call(block: Record<string, unknown> | undefined) {
    if (typeof block?.name !== "string") return;
    const id = block.id ?? block.toolCallId;
    // Missing or implausibly large IDs cannot safely be indexed as SQLite values.
    if (typeof id === "string" && id.length && id.length <= 1024) calls.add(id);
    else totals.toolCalls++;
  }
  if (Array.isArray(message.content)) for (const raw of message.content) {
    const block = object(raw);
    if (block?.type === "toolCall") call(block);
  }
  if (Array.isArray(message.toolCalls)) for (const raw of message.toolCalls) call(object(raw));

  addUsage(totals, message.usage, true);
}

function amounts(raw: unknown, codex: boolean): Amounts | undefined {
  const usage = object(raw);
  if (!usage) return undefined;
  const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  const rawInput = count(usage.input);
  const rawOutput = count(usage.output);
  const cacheRead = count(usage.cacheRead) ?? 0;
  const cacheWrite = count(usage.cacheWrite) ?? 0;
  // Codex includes cached input in input_tokens. Pi, Claude and OpenCode use separate
  // buckets. The ATXF Pi writer can synthesize totalTokens from just input + output.
  const input = Math.max(0, (rawInput ?? 0) - (codex ? cacheRead + cacheWrite : 0));
  const output = rawOutput ?? 0;
  const reported = count(usage.totalTokens) ?? 0;
  const metered = reported > 0 || (rawInput !== undefined && rawOutput !== undefined);
  const totalTokens = metered ? Math.max(reported, input + output + cacheRead + cacheWrite) : 0;
  if (!Number.isSafeInteger(totalTokens)) return undefined;
  const price = object(usage.cost)?.total;
  const costUSD = typeof price === "number" && Number.isFinite(price) && price > 0 ? price : 0;
  return { input, output, cacheRead, cacheWrite, totalTokens, costUSD };
}

function addUsage(totals: SessionUsage, raw: unknown, assistant: boolean): void {
  const usage = amounts(raw, false);
  if (!usage) return;
  // Pi projections of native agents fill unknown usage and prices with zeros.
  // Only positive amounts establish coverage. Never estimate costs from the model.
  if (usage.totalTokens > 0 && Number.isSafeInteger(totals.totalTokens + usage.totalTokens)) {
    if (assistant) totals.meteredMessages++;
    totals.input += usage.input;
    totals.output += usage.output;
    totals.cacheRead += usage.cacheRead;
    totals.cacheWrite += usage.cacheWrite;
    totals.totalTokens += usage.totalTokens;
  }
  if (usage.costUSD > 0 && Number.isFinite(totals.costUSD + usage.costUSD)) {
    if (assistant) totals.pricedMessages++;
    totals.costUSD += usage.costUSD;
  }
}
