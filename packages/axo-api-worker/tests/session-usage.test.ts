import assert from "node:assert/strict";
import { test } from "node:test";
import { Pi3Transcript, type AppendParams, type SessionUsage } from "@axo/protocol";
import type { SessionBinding, StoreAppendResult, StoreTruncateResult } from "../src/session-store";
import { createUsageTables, readUsage } from "../src/session-usage";
import { harness, type Harness } from "./harness";
import { sqlStorage } from "./sql-storage";

type Stub = {
  usage(binding: SessionBinding, after: number): Promise<SessionUsage | null>;
  append(binding: SessionBinding, params: AppendParams, fence: number): Promise<StoreAppendResult>;
  truncate(binding: SessionBinding, keep: number, chain: string, fence: number): Promise<StoreTruncateResult>;
};

async function session(h: Harness, binding: SessionBinding): Promise<Stub> {
  const namespace = await h.mf.getDurableObjectNamespace("TEST_SESSION_HISTORY") as unknown as {
    idFromName(name: string): unknown; get(id: unknown): Stub;
  };
  return namespace.get(namespace.idFromName(`${binding.accountId}:${binding.hostId}:${binding.sessionId}`));
}

function plain<T>(value: T): T {
  const copy = JSON.parse(JSON.stringify(value)) as T;
  (value as Partial<Disposable> | undefined)?.[Symbol.dispose]?.();
  return copy;
}

async function upload(stub: Stub, binding: SessionBinding, file: Pi3Transcript, entries: object[], epoch = 1) {
  const from = file.count + 1;
  for (const entry of entries) {
    assert.ok(await file.push(JSON.stringify({
      type: "message", id: "e" + file.count, parentId: file.records.at(-1)?.id ?? null,
      timestamp: "2026-11-08T10:00:00.000Z", ...entry,
    })));
  }
  const result = plain(await stub.append(binding, {
    sessionId: binding.sessionId, epoch, from, header: from === 1 ? file.header : undefined,
    records: file.records.slice(from - 1).map(({ id, line, hash }) => ({ id, line, hash })),
  }, 0));
  assert.equal(result.outcome, "committed");
}

const tool = (id: string) => ({ type: "toolCall", id, name: "read", arguments: { path: "sample.txt" } });
const assistant = (fields: object) => ({ message: { role: "assistant", timestamp: 2, ...fields } });
const question = { message: { role: "user", timestamp: 1, content: "Read the file" } };
const reply = assistant({
  content: [tool("a"), { type: "thinking", thinking: "sample" }, tool("b")],
  toolCalls: [tool("a"), { name: "bash", id: "c" }],
  usage: { input: 2, output: 3, cacheRead: 10, cacheWrite: 4, totalTokens: 19, cost: { total: 0.05 } },
});

test("SessionDO usage reads Pi messages on demand, tracks coverage and isolates an inherited prefix", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const binding = { accountId: crypto.randomUUID(), hostId: crypto.randomUUID(), sessionId: crypto.randomUUID() };
  const file = await Pi3Transcript.start(JSON.stringify({
    type: "session", version: 3, id: binding.sessionId, timestamp: "2026-11-08T10:00:00.000Z", cwd: "/w",
  }));
  let stub = await session(h, binding);
  const usage = async (after = 0) => plain(await stub.usage(binding, after));
  assert.equal(await usage(), null);
  await upload(stub, binding, file, [
    question, reply,
    { message: { role: "toolResult", toolCallId: "a", toolName: "read", content: "done", timestamp: 3 } },
    { type: "compaction", summary: "done", firstKeptEntryId: "e0", tokensBefore: 100 },
  ]);
  const first: SessionUsage = {
    head: 4, through: 4, messages: 2, toolCalls: 3, assistantMessages: 1, meteredMessages: 1, pricedMessages: 1,
    input: 2, output: 3, cacheRead: 10, cacheWrite: 4, totalTokens: 19, costUSD: 0.05,
  };
  assert.deepEqual(await usage(), first);
  await h.restart();
  stub = await session(h, binding);
  assert.deepEqual(await usage(), first);
  await upload(stub, binding, file, [
    assistant({ content: [tool("a"), tool("d")], usage: { input: 2, output: 5, cacheRead: 3 } }),
    assistant({ content: "x".repeat(510_000) }),
    assistant({ content: [], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } } }),
    assistant({ content: [], usage: { input: "bad", output: -1, cost: { total: -1 } } }),
    assistant({ content: [], usage: { totalTokens: 25, cost: { total: 0 } } }),
  ]);
  assert.deepEqual(await usage(4), {
    head: 9, through: 9, messages: 5, toolCalls: 2, assistantMessages: 5, meteredMessages: 2, pricedMessages: 0,
    input: 2, output: 5, cacheRead: 3, cacheWrite: 0, totalTokens: 35, costUSD: 0,
  });
  assert.deepEqual(await usage(), {
    ...first, head: 9, through: 9, messages: 7, toolCalls: 4, assistantMessages: 6, meteredMessages: 3,
    input: 4, output: 8, cacheRead: 13, totalTokens: 54,
  });
  assert.equal((await usage(10))?.through, 9);
  assert.equal((await usage(9))?.messages, 0);
  assert.equal(plain(await stub.truncate(binding, 1, file.chainAt(1)!, 0)).outcome, "truncated");
  assert.equal((await usage())?.toolCalls, 0);
  const replacement = await Pi3Transcript.start(file.header);
  await replacement.push(file.records[0]!.line);
  await upload(stub, binding, replacement, [reply], 2);
  assert.deepEqual(await usage(), { ...first, head: 2, through: 2 });
  // Miniflare does not expose a Durable Object's original exception through this proxy.
  await assert.rejects(stub.usage({ ...binding, hostId: crypto.randomUUID() }, 0));
  const fresh = await session(h, binding);
  await assert.rejects(fresh.usage(binding, -1));
});

function storedLines() {
  const sql = sqlStorage();
  const storage = { sql, transactionSync: (run: () => void) => run() } as DurableObjectStorage;
  createUsageTables(sql);
  sql.exec("CREATE TABLE records (cursor INTEGER PRIMARY KEY, bytes INTEGER, line TEXT)");
  let head = 0;
  return {
    sql, storage,
    push(...entries: object[]) {
      for (const entry of entries) {
        const line = JSON.stringify({ type: "message", ...entry });
        sql.exec("INSERT INTO records VALUES (?, ?, ?)", ++head, line.length, line);
      }
    },
    read: (after = 0) => readUsage(storage, 1, head, after, () => assert.fail("no multipart rows")),
  };
}

test("Pi bills summaries, warmups and tools apart from replies, including cache missed by ATXF totals", () => {
  const file = storedLines();
  const usage = { input: 3, output: 1, cacheRead: 7, cacheWrite: 4, totalTokens: 4, cost: { total: 0.25 } };
  file.push(
    question,
    assistant({ content: [tool("a")], usage: { ...usage, cost: { total: 0 } } }),
    { message: { role: "toolResult", toolCallId: "a", usage } },
    { type: "compaction", tokensBefore: 50_000, usage },
    { type: "branch_summary", usage },
    { type: "usage", kind: "cache_warm", usage },
    { type: "custom", usage },
  );
  assert.deepEqual(file.read(), {
    head: 7, through: 7, messages: 2, assistantMessages: 1, meteredMessages: 1, pricedMessages: 0,
    toolCalls: 1, input: 15, output: 5, cacheRead: 35, cacheWrite: 20, totalTokens: 75, costUSD: 1,
  });
});

test("Codex cumulative counts survive page boundaries, excluding the inherited baseline and overlapping reply usage", () => {
  const file = storedLines();
  const snapshot = (n: number, kind = "token_count") => ({
    type: "usage", kind, usage: { input: 100 * n, output: 30 * n, cacheRead: 70 * n, totalTokens: 130 * n },
  });
  file.push(snapshot(1), ...Array(2048).fill(question));
  const partial = file.read(2049);
  assert.equal(partial.through, 2048);
  assert.equal(partial.totalTokens, 0);
  assert.equal(partial.messages, 0);
  file.push(snapshot(3, "token_usage_record"), snapshot(3));
  assert.deepEqual(file.read(2049), {
    head: 2051, through: 2051, messages: 0, assistantMessages: 0, meteredMessages: 0, pricedMessages: 0,
    toolCalls: 0, input: 60, output: 60, cacheRead: 140, cacheWrite: 0, totalTokens: 260, costUSD: 0,
  });
  file.push(assistant({ usage: { input: 50, output: 30, totalTokens: 80, cost: { total: 0.15 } } }));
  const mixed = file.read(2049);
  assert.equal(mixed.totalTokens, 260);
  assert.equal(mixed.meteredMessages, 1);
  assert.equal(mixed.costUSD, 0.15);
  file.push(snapshot(4));
  assert.equal(file.read(2049).totalTokens, 390);
  assert.equal(file.read().through, 2048);
  assert.equal(file.read().totalTokens, 520);
});

test("cold rollups advance by a bounded page, deduplicate across pages and stop reading at head", () => {
  const { sql, storage } = storedLines();
  const line = JSON.stringify({ type: "message", ...reply });
  for (let n = 1; n <= 2049; n++) sql.exec("INSERT INTO records VALUES (?, ?, ?)", n, line.length, line);
  const read = (epoch = 1) => readUsage(storage, epoch, 2049, 0, () => assert.fail("no multipart rows"));
  const page = read();
  assert.equal(page.head, 2049);
  assert.equal(page.through, 2048);
  assert.equal(page.toolCalls, 3);
  const complete = read();
  assert.equal(complete.through, 2049);
  assert.equal(complete.messages, 2049);
  assert.equal(complete.toolCalls, 3);
  sql.exec("DROP TABLE records");
  assert.deepEqual(read(), complete, "a warm read never consults the lines");
});

test("the byte budget admits a single oversized record and a new epoch invalidates cached call IDs", () => {
  const { sql, storage } = storedLines();
  sql.exec("INSERT INTO records VALUES (1, 9000000, NULL), (2, 100, ?)", JSON.stringify({ type: "message", ...question }));
  const read = (epoch: number) => readUsage(storage, epoch, 2, 0, () => JSON.stringify({ type: "message", ...reply }));
  assert.equal(read(1).through, 1);
  assert.equal(read(1).through, 2);
  const fresh = read(2);
  assert.equal(fresh.through, 1);
  assert.equal(fresh.toolCalls, 3);
});
