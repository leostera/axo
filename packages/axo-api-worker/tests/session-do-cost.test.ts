import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { Pi3Transcript, type AppendParams, type SessionUsage } from "@axo/protocol";
import { addIntegrity, canonicalJson, verifyIntegrity, type Transcript } from "@leostera/atxf";
import { pi } from "@leostera/atxf/pi";
import type { AtxfRead, ReadRequest, ReadResult, SessionBinding, SessionHead, StoreAppendResult, StoreTruncateResult, SyncHead } from "../src/session-store";
import type { SqlMetrics } from "./fixtures/counting-session-sql";
import { harness, root, type Harness } from "./harness";
import { objectRows } from "./storage";

const COUNTING = resolve(root, "packages/axo-api-worker/tests/fixtures/counting-session-sql.ts");

type RawStub = {
  syncHead(binding: SessionBinding, fence: number): Promise<SyncHead>;
  head(binding: SessionBinding): Promise<SessionHead | null>;
  usage(binding: SessionBinding, after: number): Promise<SessionUsage | null>;
  append(binding: SessionBinding, params: AppendParams, fence: number): Promise<StoreAppendResult>;
  truncate(binding: SessionBinding, keep: number, chain: string, fence: number): Promise<StoreTruncateResult>;
  read(binding: SessionBinding, request: ReadRequest): Promise<ReadResult>;
  atxf(binding: SessionBinding, from?: number, limit?: number): Promise<AtxfRead>;
  metrics(reset?: boolean): Promise<SqlMetrics>;
};

const plain = <T>(value: T): T => {
  const copy = JSON.parse(JSON.stringify(value)) as T;
  (value as Partial<Disposable> | undefined)?.[Symbol.dispose]?.();
  return copy;
};

async function sessionStub(h: Harness, binding: SessionBinding) {
  const namespace = (await h.mf.getDurableObjectNamespace("TEST_SESSION_HISTORY")) as unknown as {
    idFromName(name: string): unknown;
    get(id: unknown): RawStub;
  };
  const raw = namespace.get(namespace.idFromName(`${binding.accountId}:${binding.hostId}:${binding.sessionId}`));
  return {
    syncHead: async (fence: number) => plain(await raw.syncHead(binding, fence)),
    head: async () => plain(await raw.head(binding)),
    usage: async (after = 0) => plain(await raw.usage(binding, after)),
    append: async (params: AppendParams, fence = 0) => plain(await raw.append(binding, params, fence)),
    truncate: async (keep: number, chain: string, fence = 0) => plain(await raw.truncate(binding, keep, chain, fence)),
    read: async (request: ReadRequest) => plain(await raw.read(binding, request)),
    atxf: async (from = 1, limit = 64) => plain(await raw.atxf(binding, from, limit)),
    metrics: async (reset = false) => plain(await raw.metrics(reset)),
  };
}

const headerLine = (sessionId: string) =>
  JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: "2026-11-08T10:00:00.000Z", cwd: "/w" });

function generatePiLines(count: number, startIndex = 0, initialParent: string | null = null, prefix = "e"): { lines: string[]; lastParent: string | null } {
  const lines: string[] = [];
  let parent = initialParent;
  const at = (n: number) => `2026-11-08T10:${String(Math.floor(n / 60) % 60).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}.000Z`;
  for (let i = 0; i < count; i++) {
    const n = startIndex + i;
    const id = `${prefix}${n}`;
    const kind = n % 7;
    let entry: Record<string, unknown>;
    if (kind === 0) {
      entry = { type: "message", message: { role: "user", content: [{ type: "text", text: `question ${n}` }], timestamp: n } };
    } else if (kind === 1) {
      entry = {
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: `working on ${n}` },
            { type: "toolCall", id: `call-${prefix}-${n}`, name: "bash", arguments: { command: `echo ${n}` } },
          ],
          provider: "anthropic",
          model: "claude-opus",
          usage: { input: 100, output: 20, cacheRead: 50, cacheWrite: 10, totalTokens: 180, cost: { input: 0.001, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.002 } },
          stopReason: "toolUse",
          timestamp: n,
        },
      };
    } else if (kind === 2) {
      entry = {
        type: "message",
        message: { role: "toolResult", toolCallId: `call-${prefix}-${n - 1}`, toolName: "bash", content: [{ type: "text", text: `out-${n}` }], isError: false, timestamp: n },
      };
    } else if (kind === 3) {
      entry = { type: "model_change", provider: "anthropic", modelId: "claude-opus" };
    } else if (kind === 4) {
      entry = { type: "label", targetId: parent, label: `mark-${n}` };
    } else if (kind === 5) {
      entry = { type: "thinking_level_change", thinkingLevel: "high" };
    } else {
      entry = { type: "compaction", summary: `summary-${n}`, firstKeptEntryId: parent, tokensBefore: 5000 };
    }
    lines.push(JSON.stringify({ type: entry.type, id, parentId: parent, timestamp: at(n), ...entry }));
    if (entry.type !== "label") parent = id;
  }
  return { lines, lastParent: parent };
}

function expectedAtxf(file: string): Transcript {
  const whole = pi.toAtxf(file, { integrity: false });
  const { nativeDigest: _, ...fidelity } = whole.header.fidelity ?? {};
  return addIntegrity({ header: { ...whole.header, fidelity }, records: whole.records });
}

async function uploadRange(
  stub: Awaited<ReturnType<typeof sessionStub>>,
  binding: SessionBinding,
  transcript: Pi3Transcript,
  from: number,
  epoch = 1,
) {
  for (let start = from; start <= transcript.count; start += 64) {
    const records = transcript.records.slice(start - 1, start - 1 + 64).map(({ id, line, hash }) => ({ id, line, hash }));
    const res = await stub.append({
      sessionId: binding.sessionId,
      epoch,
      from: start,
      header: start === 1 ? transcript.header : undefined,
      records,
    });
    assert.equal(res.outcome, "committed", JSON.stringify(res));
  }
}

async function readAllAtxf(stub: Awaited<ReturnType<typeof sessionStub>>): Promise<Transcript & { read: AtxfRead }> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const head = await stub.atxf(1, 0);
    if (head.error !== null) assert.fail(`translation stopped: ${head.error}`);
    if (head.through === head.count) break;
    if (Date.now() > deadline) assert.fail(`translation stuck at ${head.through} of ${head.count}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const records = [];
  let read: AtxfRead;
  do {
    read = await stub.atxf(records.length + 1, 500);
    records.push(...read.records);
  } while (read.records.length > 0 && records.length < read.through);
  return { header: read.header!, records, read };
}

test("large session (2048 records): cold wake-up append, head, read, and usage stay O(delta) with zero alarm replay", async (t) => {
  const h = await harness({ entry: COUNTING });
  t.after(() => h.close());
  const binding: SessionBinding = { accountId: crypto.randomUUID(), hostId: crypto.randomUUID(), sessionId: crypto.randomUUID() };
  const header = headerLine(binding.sessionId);
  const transcript = await Pi3Transcript.start(header);

  const initialCount = 2048;
  const { lines: initialLines, lastParent: p1 } = generatePiLines(initialCount, 0, null);
  for (const line of initialLines) assert.ok(await transcript.push(line));

  let stub = await sessionStub(h, binding);
  await uploadRange(stub, binding, transcript, 1);

  // Warm the usage rollup once through cursor 2048.
  const initialUsage = await stub.usage(0);
  assert.equal(initialUsage?.through, initialCount);
  assert.equal((await stub.atxf(1, 0)).through, initialCount);

  // Evict the Durable Object completely (cold hibernation wake-up).
  await h.restart();
  stub = await sessionStub(h, binding);

  // 1. Cold append of 1 record: must be O(1) rowsRead, O(1) ms, and 0 alarms!
  const { lines: oneLine, lastParent: p2 } = generatePiLines(1, initialCount, p1);
  assert.ok(await transcript.push(oneLine[0]!));
  await uploadRange(stub, binding, transcript, initialCount + 1);
  const coldAppend1 = await stub.metrics(true);
  t.diagnostic(`cold append(1) on ${initialCount}-record session: ${JSON.stringify(coldAppend1)}`);
  assert.equal(coldAppend1.alarms, 0, "cold append must translate inline without scheduling an alarm");
  assert.ok(coldAppend1.rowsRead < 50, `cold append(1) read ${coldAppend1.rowsRead} rows (expected O(1) < 50)`);
  assert.ok(coldAppend1.elapsedMs < 100, `cold append(1) took ${coldAppend1.elapsedMs.toFixed(2)}ms (expected < 100ms)`);

  // Confirm ATXF already caught up synchronously with no alarm needed.
  assert.equal((await stub.atxf(1, 0)).through, initialCount + 1);

  // 2. Evict again, then test cold head() and syncHead(): must use records_heads partial index (O(1) rowsRead).
  await h.restart();
  stub = await sessionStub(h, binding);
  const head = await stub.head();
  const coldHead = await stub.metrics(true);
  t.diagnostic(`cold head() on ${initialCount + 1}-record session (${head?.heads.length} heads): ${JSON.stringify(coldHead)}`);
  assert.equal(head?.count, initialCount + 1);
  assert.ok(head && head.heads.length > 0);
  // Partial covering index `records_heads` reads ONLY the head rows (labels + leaf), never the other ~1755 referenced rows.
  assert.ok(
    coldHead.rowsRead <= head.heads.length + 10,
    `cold head() read ${coldHead.rowsRead} rows for ${head.heads.length} heads (expected O(|heads|) <= ${head.heads.length + 10})`,
  );

  await h.restart();
  stub = await sessionStub(h, binding);
  const synced = await stub.syncHead(1);
  const coldSyncHead = await stub.metrics(true);
  t.diagnostic(`cold syncHead() on ${initialCount + 1}-record session (${synced.head?.heads.length} heads): ${JSON.stringify(coldSyncHead)}`);
  assert.equal(synced.head?.count, initialCount + 1);
  assert.ok(
    synced.head && coldSyncHead.rowsRead <= synced.head.heads.length + 10,
    `cold syncHead() read ${coldSyncHead.rowsRead} rows for ${synced.head?.heads.length} heads`,
  );

  // 3. Evict again, then test cold append of 10 records: must be O(10), NOT O(2048).
  await h.restart();
  stub = await sessionStub(h, binding);
  const { lines: tenLines, lastParent: p3 } = generatePiLines(10, initialCount + 1, p2);
  for (const line of tenLines) assert.ok(await transcript.push(line));
  const tenRecords = transcript.records.slice(initialCount + 1).map(({ id, line, hash }) => ({ id, line, hash }));
  const committed10 = await stub.append({ sessionId: binding.sessionId, epoch: 1, from: initialCount + 2, records: tenRecords }, 1);
  assert.equal(committed10.outcome, "committed");
  const coldAppend10 = await stub.metrics(true);
  t.diagnostic(`cold append(10) on ${initialCount + 1}-record session: ${JSON.stringify(coldAppend10)}`);
  assert.equal(coldAppend10.alarms, 0);
  assert.ok(coldAppend10.rowsRead < 160, `cold append(10) read ${coldAppend10.rowsRead} rows (expected O(delta) < 160)`);
  assert.ok(coldAppend10.elapsedMs < 150, `cold append(10) took ${coldAppend10.elapsedMs.toFixed(2)}ms`);

  // 4. Evict again, then test cold read({ last: 20 }) and read({ after: 2048, limit: 64 }).
  await h.restart();
  stub = await sessionStub(h, binding);
  const tailRead = await stub.read({ epoch: null, last: 20, limit: 64 });
  const coldReadLast = await stub.metrics(true);
  t.diagnostic(`cold read(last:20) on ${transcript.count}-record session: ${JSON.stringify(coldReadLast)}`);
  assert.equal(tailRead.kind, "records");
  assert.equal(tailRead.kind === "records" && tailRead.records.length, 20);
  assert.ok(coldReadLast.rowsRead < 40, `cold read(last:20) read ${coldReadLast.rowsRead} rows (expected single-pass < 40)`);

  await h.restart();
  stub = await sessionStub(h, binding);
  const deltaRead = await stub.read({ epoch: 1, after: initialCount, limit: 64 });
  const coldReadAfter = await stub.metrics(true);
  t.diagnostic(`cold read(after:${initialCount}) on ${transcript.count}-record session: ${JSON.stringify(coldReadAfter)}`);
  assert.equal(deltaRead.kind, "records");
  assert.equal(deltaRead.kind === "records" && deltaRead.records.length, 11);
  assert.ok(coldReadAfter.rowsRead < 30, `cold read(after) read ${coldReadAfter.rowsRead} rows (expected < 30)`);

  // 5. Evict again, then test cold incremental usage(0) (+11 new records) and warm usage(0).
  await h.restart();
  stub = await sessionStub(h, binding);
  const deltaUsage = await stub.usage(0);
  const coldUsageDelta = await stub.metrics(true);
  t.diagnostic(`cold usage(0) +11 delta on ${transcript.count}-record session: ${JSON.stringify(coldUsageDelta)}`);
  assert.equal(deltaUsage?.through, transcript.count);
  assert.ok(coldUsageDelta.rowsRead < 35, `cold incremental usage read ${coldUsageDelta.rowsRead} rows (expected single-pass < 35)`);

  await h.restart();
  stub = await sessionStub(h, binding);
  const warmUsage = await stub.usage(0);
  const coldUsageWarm = await stub.metrics(true);
  t.diagnostic(`cold usage(0) caught-up on ${transcript.count}-record session: ${JSON.stringify(coldUsageWarm)}`);
  assert.deepEqual(warmUsage, deltaUsage);
  assert.ok(coldUsageWarm.rowsRead < 15, `caught-up usage read ${coldUsageWarm.rowsRead} rows (expected O(1) < 15)`);

  // 6. Verify 100% ATXF parity and integrity across the whole 2059-record session!
  const { lines: finalLines } = generatePiLines(5, transcript.count, p3);
  for (const line of finalLines) assert.ok(await transcript.push(line));
  const finalRecords = transcript.records.slice(initialCount + 11).map(({ id, line, hash }) => ({ id, line, hash }));
  assert.equal((await stub.append({ sessionId: binding.sessionId, epoch: 1, from: initialCount + 12, records: finalRecords }, 1)).outcome, "committed");

  const atxf = await readAllAtxf(stub);
  const file = [header, ...transcript.records.map((r) => r.line)].map((line) => `${line}\n`).join("");
  const want = expectedAtxf(file);
  assert.equal(canonicalJson(atxf.header), canonicalJson(want.header));
  assert.equal(atxf.records.length, transcript.count);
  assert.equal(canonicalJson(atxf.records), canonicalJson(want.records));
  assert.deepEqual(verifyIntegrity(atxf), []);
  assert.equal(pi.fromAtxf(atxf), file);
});

test("legacy step-7 SessionDO upgrades cleanly, backfills state once without rehashing, and stays O(delta) afterwards", async (t) => {
  const h = await harness({ entry: COUNTING });
  t.after(() => h.close());
  const binding: SessionBinding = { accountId: crypto.randomUUID(), hostId: crypto.randomUUID(), sessionId: crypto.randomUUID() };
  const header = headerLine(binding.sessionId);
  const transcript = await Pi3Transcript.start(header);

  const initialCount = 500;
  const { lines: firstLines, lastParent: p1 } = generatePiLines(initialCount, 0, null);
  for (const line of firstLines) assert.ok(await transcript.push(line));

  let stub = await sessionStub(h, binding);
  await uploadRange(stub, binding, transcript, 1);
  assert.equal((await stub.atxf(1, 0)).through, initialCount);

  // Simulate an existing production DO at schema step 7 (already translated 1..500, no step-8 tables/columns).
  await h.restart(() => {
    objectRows(
      h,
      "AxoSessionDO",
      `DROP INDEX IF EXISTS records_heads;
       DROP TABLE IF EXISTS atxf_records;
       DROP TABLE IF EXISTS atxf_aliases;
       DROP TABLE IF EXISTS atxf_tool_calls;
       ALTER TABLE transcript DROP COLUMN atxf_state_through;
       ALTER TABLE transcript DROP COLUMN atxf_state_epoch;
       ALTER TABLE transcript DROP COLUMN atxf_first_context;
       UPDATE schema_version SET version = 7;`,
      true,
    );
  });

  // First append after upgrading from step 7 -> 8 triggers one-time backfill in alarm.
  stub = await sessionStub(h, binding);
  const { lines: next5, lastParent: p2 } = generatePiLines(5, initialCount, p1);
  for (const line of next5) assert.ok(await transcript.push(line));
  await uploadRange(stub, binding, transcript, initialCount + 1);
  const afterBackfill = await readAllAtxf(stub);
  assert.equal(afterBackfill.records.length, initialCount + 5);

  // Evict again: every subsequent cold append must be O(1) with 0 alarms!
  await h.restart();
  stub = await sessionStub(h, binding);
  const { lines: oneMore } = generatePiLines(1, initialCount + 5, p2);
  assert.ok(await transcript.push(oneMore[0]!));
  await uploadRange(stub, binding, transcript, initialCount + 6);
  const coldAfterUpgrade = await stub.metrics(true);
  t.diagnostic(`cold append(1) after legacy step-7 upgrade: ${JSON.stringify(coldAfterUpgrade)}`);
  assert.equal(coldAfterUpgrade.alarms, 0);
  assert.ok(coldAfterUpgrade.rowsRead < 50, `expected O(1) rowsRead after upgrade, got ${coldAfterUpgrade.rowsRead}`);

  const finalAtxf = await readAllAtxf(stub);
  const file = [header, ...transcript.records.map((r) => r.line)].map((line) => `${line}\n`).join("");
  const want = expectedAtxf(file);
  assert.equal(canonicalJson(finalAtxf.header), canonicalJson(want.header));
  assert.equal(canonicalJson(finalAtxf.records), canonicalJson(want.records));
  assert.deepEqual(verifyIntegrity(finalAtxf), []);
  assert.equal(pi.fromAtxf(finalAtxf), file);
});

test("cold evictions and truncates preserve exact ATXF parity across duplicate IDs, toolCalls, contexts, edits, and labels", async (t) => {
  const h = await harness({ entry: COUNTING });
  t.after(() => h.close());
  const binding: SessionBinding = { accountId: crypto.randomUUID(), hostId: crypto.randomUUID(), sessionId: crypto.randomUUID() };
  const header = headerLine(binding.sessionId);

  const mk = (obj: Record<string, unknown>) => JSON.stringify({ timestamp: "2026-11-08T10:00:01.000Z", ...obj });
  const batch1 = [
    mk({ type: "message", id: "u1", parentId: null, message: { role: "user", content: "hello", timestamp: 1 } }),
    mk({ type: "message", id: "sys1", parentId: "u1", message: { role: "system", content: "be helpful", sections: { a: "1" }, toolsAdded: [{ name: "bash", description: "run" }], timestamp: 2 } }),
    mk({ type: "message", id: "a1", parentId: "sys1", message: { role: "assistant", content: [{ type: "toolCall", id: "dup-call", name: "bash", arguments: { cmd: "pwd" } }], provider: "anthropic", model: "claude", stopReason: "toolUse", timestamp: 3 } }),
    mk({ type: "label", id: "lbl1", parentId: "a1", targetId: "u1", label: "pinned" }),
    mk({ type: "session_info", id: "info1", parentId: "lbl1", name: "My Title" }),
    // Duplicate native id ("u1") + duplicate toolCall id ("dup-call") + second system context (patch mode)
    mk({ type: "message", id: "u1", parentId: "info1", message: { role: "assistant", content: [{ type: "text", text: "second" }, { type: "toolCall", id: "dup-call", name: "bash", arguments: {} }], provider: "anthropic", model: "claude", stopReason: "stop", timestamp: 4 } }),
    mk({ type: "message", id: "sys2", parentId: "u1", message: { role: "system", content: "patch", toolsRemoved: [{ name: "bash" }], timestamp: 5 } }),
    mk({ type: "context_edit", id: "ce1", parentId: "sys2", targetId: "a1", replacement: [{ type: "text", text: "edited" }] }),
    mk({ type: "compaction", id: "c1", parentId: "ce1", summary: "compact", firstKeptEntryId: "a1", tokensBefore: 200 }),
  ];

  const first = await Pi3Transcript.start(header);
  for (const line of batch1) assert.ok(await first.push(line));
  let stub = await sessionStub(h, binding);
  await uploadRange(stub, binding, first, 1);

  // Evict, then append another batch referencing duplicate aliases and compactions.
  await h.restart();
  stub = await sessionStub(h, binding);
  const batch2 = [
    mk({ type: "branch_summary", id: "bs1", parentId: "c1", fromId: "u1", summary: "branch" }),
    mk({ type: "custom", id: "cust1", parentId: "bs1", customType: "ext:note", data: { k: 1 } }),
    mk({ type: "custom_message", id: "cm1", parentId: "cust1", customType: "ext", content: "injected", display: false }),
    mk({ type: "message", id: "bash1", parentId: "cm1", message: { role: "bashExecution", command: "ls", output: "ok" } }),
    mk({ type: "usage", id: "us1", parentId: "bash1", kind: "cache_warm", provider: "anthropic", model: "claude", usage: { input: 5, output: 2, totalTokens: 7 } }),
  ];
  for (const line of batch2) assert.ok(await first.push(line));
  await uploadRange(stub, binding, first, batch1.length + 1);

  const fullAtxf = await readAllAtxf(stub);
  const fullFile = [header, ...first.records.map((r) => r.line)].map((line) => `${line}\n`).join("");
  assert.equal(canonicalJson(fullAtxf.records), canonicalJson(expectedAtxf(fullFile).records));
  assert.deepEqual(verifyIntegrity(fullAtxf), []);

  // Truncate back to cursor 1 (before sys1, dup-call, and duplicate native id "u1"), evict, then append a new branch!
  const cut = await stub.truncate(1, first.chainAt(1)!);
  assert.equal(cut.outcome, "truncated");
  await h.restart();
  stub = await sessionStub(h, binding);

  const second = await Pi3Transcript.start(header);
  const replacementLines = [
    batch1[0]!,
    // Because sys1 was cut, this first system message must be mode: "replace" again!
    mk({ type: "message", id: "sys-new", parentId: "u1", message: { role: "system", content: "fresh", timestamp: 10 } }),
    // Because a1 was cut, toolCall id "dup-call" must be accepted again!
    mk({ type: "message", id: "a-new", parentId: "sys-new", message: { role: "assistant", content: [{ type: "toolCall", id: "dup-call", name: "bash", arguments: { cmd: "id" } }], provider: "anthropic", model: "claude", stopReason: "toolUse", timestamp: 11 } }),
    // Because the second "u1" was cut, "u1" alias must resolve back to cursor 1 ("u1"), NOT "u1-2"!
    mk({ type: "compaction", id: "c-new", parentId: "a-new", summary: "fresh compact", firstKeptEntryId: "u1", tokensBefore: 50 }),
  ];
  for (const line of replacementLines) assert.ok(await second.push(line));
  await uploadRange(stub, binding, second, 2, 2);

  const cutAtxf = await readAllAtxf(stub);
  const cutFile = [header, ...second.records.map((r) => r.line)].map((line) => `${line}\n`).join("");
  assert.equal(canonicalJson(cutAtxf.records), canonicalJson(expectedAtxf(cutFile).records));
  assert.deepEqual(verifyIntegrity(cutAtxf), []);
  assert.equal(pi.fromAtxf(cutAtxf), cutFile);
});

test("linear 2048-record session: cold head() reads O(1) rows via partial index records_heads", async (t) => {
  const h = await harness({ entry: COUNTING });
  t.after(() => h.close());
  const binding: SessionBinding = { accountId: crypto.randomUUID(), hostId: crypto.randomUUID(), sessionId: crypto.randomUUID() };
  const header = headerLine(binding.sessionId);
  const transcript = await Pi3Transcript.start(header);

  let parent: string | null = null;
  for (let n = 0; n < 2048; n++) {
    const id = `m${n}`;
    const line = JSON.stringify({
      type: "message",
      id,
      parentId: parent,
      timestamp: "2026-11-08T10:00:01.000Z",
      message: { role: "user", content: [{ type: "text", text: `msg ${n}` }], timestamp: n },
    });
    assert.ok(await transcript.push(line));
    parent = id;
  }

  let stub = await sessionStub(h, binding);
  await uploadRange(stub, binding, transcript, 1);

  await h.restart();
  stub = await sessionStub(h, binding);
  const head = await stub.head();
  const coldHead = await stub.metrics(true);
  t.diagnostic(`cold head() on linear 2048-record session (1 head): ${JSON.stringify(coldHead)}`);
  assert.equal(head?.count, 2048);
  assert.equal(head?.heads.length, 1);
  assert.ok(coldHead.rowsRead < 15, `cold head() on linear 2048-record session read ${coldHead.rowsRead} rows (expected O(1) < 15)`);
});
