import assert from "node:assert/strict";
import { test } from "node:test";
import { PI3_FORMAT, type ClientRecord } from "@axo/protocol";
import { z } from "zod";
import { readCloudHistory, type CloudHistoryItem, type CloudHistoryTranscripts } from "../src/cloud-agent/history";

const SESSION = "b0942968-1ae4-40c2-9a50-0e78a8e70b7f";
const OTHER = "85759811-429d-4dbd-ae8c-73ca4950d175";
const at = "2026-12-21T15:00:00.000Z";
// Match managed-agents HistoryItem/AgentsHistoryOutput rather than accepting raw Pi entries.
const idSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/);
const itemSchema = z.object({
  id: idSchema, at: z.iso.datetime(), kind: z.enum(["user", "assistant", "tool_call", "tool_result", "notice"]),
  text: z.string().optional(), submissionId: idSchema.optional(),
  tool: z.object({ callId: idSchema, name: z.string().min(1), input: z.unknown().optional(), output: z.string().optional(), isError: z.boolean().optional() }).strict().optional(),
}).strict();
const resultSchema = z.object({ items: z.array(itemSchema), nextCursor: z.string().min(1).optional() }).strict();

function record(cursor: number, entry: Record<string, unknown>): ClientRecord {
  return { cursor, id: "repeated-native-id", format: PI3_FORMAT, hash: `sha256:${"0".repeat(64)}`,
    line: JSON.stringify({ id: "repeated-native-id", timestamp: at, ...entry }) };
}
const user = (text: string) => ({ type: "message", message: { role: "user", content: [{ type: "text", text }] } });
const assistant = (calls: number, text = "Planning") => ({ type: "message", message: { role: "assistant", content: [
  { type: "text", text }, ...Array.from({ length: calls }, (_, i) => ({ type: "toolCall", id: `call_${i}`, name: "tool", arguments: { index: i } })),
] } });

function fixture(entries: Record<string, unknown>[], epoch = 1) {
  const sessions = new Map<string, ClientRecord[]>([[SESSION, entries.map((entry, i) => record(i + 1, entry))]]);
  const reads: Array<{ sessionId: string; after: number; limit: number; returned: number }> = [];
  const heads: string[] = [];
  const source: CloudHistoryTranscripts = {
    async head(sessionId) { heads.push(sessionId); const records = sessions.get(sessionId); return records ? { epoch, count: records.length } : null; },
    async page(sessionId, after, limit) {
      const records = sessions.get(sessionId) ?? [];
      const page = records.slice(after, after + limit);
      reads.push({ sessionId, after, limit, returned: page.length });
      return page;
    },
  };
  return { source, sessions, reads, heads };
}

async function allPages(source: CloudHistoryTranscripts, from: "start" | "end", limit: number, sessionId = SESSION) {
  let cursor: string | undefined;
  let items: CloudHistoryItem[] = [];
  const cursors = new Set<string>();
  do {
    const page = await readCloudHistory(source, sessionId, { from, limit, ...(cursor && { cursor }) });
    resultSchema.parse(page);
    assert.ok(page.items.length > 0);
    assert.ok(page.items.length <= limit);
    items = from === "start" ? [...items, ...page.items] : [...page.items, ...items];
    cursor = page.nextCursor;
    if (cursor) { assert.equal(cursors.has(cursor), false, "pagination must advance"); cursors.add(cursor); }
    assert.ok(cursors.size < 5000, "pagination must terminate");
  } while (cursor);
  assert.equal(new Set(items.map(item => item.id)).size, items.length, "item IDs must not repeat");
  return items;
}

function decode(raw: string): Record<string, unknown> {
  return JSON.parse(atob(raw.slice("cloud-history:".length).replace(/-/g, "+").replace(/_/g, "/")));
}
function encode(value: Record<string, unknown>): string {
  return "cloud-history:" + btoa(JSON.stringify(value)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

test("default/from=end returns latest chronological items; from=start begins at record one", async () => {
  const f = fixture(Array.from({ length: 600 }, (_, i) => user(`message-${i + 1}`)));
  const latest = await readCloudHistory(f.source, SESSION, { limit: 3 });
  assert.deepEqual(latest.items.map(item => item.text), ["message-598", "message-599", "message-600"]);
  assert.deepEqual(f.reads, [{ sessionId: SESSION, after: 597, limit: 3, returned: 3 }]);
  const older = await readCloudHistory(f.source, SESSION, { limit: 3, cursor: latest.nextCursor });
  assert.deepEqual(older.items.map(item => item.text), ["message-595", "message-596", "message-597"]);
  const first = await readCloudHistory(f.source, SESSION, { from: "start", limit: 2 });
  assert.deepEqual(first.items.map(item => item.text), ["message-1", "message-2"]);
  const next = await readCloudHistory(f.source, SESSION, { limit: 2, cursor: first.nextCursor });
  assert.deepEqual(next.items.map(item => item.text), ["message-3", "message-4"]);
  assert.equal(decode(first.nextCursor!).direction, "start");
  assert.equal(decode(latest.nextCursor!).direction, "end");
});

test("more than 512 sparse/metadata records page completely without unbounded reads or duplicate IDs", async () => {
  const entries = Array.from({ length: 735 }, (_, i) => i % 5 === 0 ? user(`message-${i}`) :
    { type: i % 2 === 0 ? "custom" : "session_info", customType: `metadata-${i}`, name: `name-${i}` });
  const f = fixture(entries);
  const forward = await allPages(f.source, "start", 37);
  const backward = await allPages(f.source, "end", 37);
  assert.equal(forward.length, entries.length);
  assert.deepEqual(backward, forward);
  assert.equal(forward.filter(item => item.kind === "notice").length, 588);
  assert.ok(f.reads.every(read => read.limit <= 37 && read.returned <= 37));
  assert.deepEqual(new Set(f.reads.map(read => read.sessionId)), new Set([SESSION]));
});

test("a single assistant record with over 512 tool calls splits in both directions at exact part boundaries", async () => {
  const f = fixture([assistant(530)]);
  const forward = await allPages(f.source, "start", 17);
  const backward = await allPages(f.source, "end", 17);
  assert.equal(forward.length, 531);
  assert.equal(forward[0]!.kind, "assistant");
  assert.deepEqual(forward.slice(1).map(item => item.tool?.callId), Array.from({ length: 530 }, (_, i) => `call_${i}`));
  assert.deepEqual(backward, forward);
  assert.ok(f.reads.every(read => read.after === 0 && read.returned === 1));
  const start = await readCloudHistory(f.source, SESSION, { from: "start", limit: 1 });
  assert.equal(decode(start.nextCursor!).record, 1);
  assert.equal(decode(start.nextCursor!).part, 1);
  const end = await readCloudHistory(f.source, SESSION, { from: "end", limit: 1 });
  assert.equal(decode(end.nextCursor!).part, 530);
});

test("mixed multi-item records have no gaps or duplicates for limits 1 through 200", async () => {
  const f = fixture([user("before"), assistant(9), { type: "custom", customType: "receipt" }, assistant(11), user("after")]);
  const expected = await allPages(f.source, "start", 200);
  assert.equal(expected.length, 25);
  for (const limit of [1, 2, 3, 7, 11, 50, 200]) {
    f.reads.length = 0;
    assert.deepEqual(await allPages(f.source, "start", limit), expected);
    assert.deepEqual(await allPages(f.source, "end", limit), expected);
    assert.ok(f.reads.every(read => read.limit <= limit && read.returned <= limit));
  }
});

test("normalizes user text, assistant/tool call input, tool result output/error, failures and notices", async () => {
  const f = fixture([
    user("Hi"),
    { type: "message", message: { role: "assistant", content: [{ type: "thinking", thinking: "hidden reasoning" }, { type: "text", text: "Running" },
      { type: "toolCall", id: "call_1", name: "weather", arguments: { city: "Malmö" } }] } },
    { type: "message", message: { role: "toolResult", toolCallId: "call_1", toolName: "weather", content: [{ type: "text", text: "Unavailable" }], isError: true } },
    { type: "message", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "Provider denied the request" } },
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: "Partial answer" }], stopReason: "aborted", errorMessage: "Stopped" } },
    { type: "custom", customType: "axo.command", data: { commandId: "request_123" } },
    { type: "session_info", name: "New name" },
    { type: "message", message: { role: "assistant", content: [{ type: "thinking", thinking: "not public" }] } },
  ]);
  const page = await readCloudHistory(f.source, SESSION, { from: "start", format: "messages" });
  resultSchema.parse(page);
  assert.deepEqual(page.items.map(item => item.kind), ["user", "assistant", "tool_call", "tool_result", "assistant", "assistant", "notice", "notice", "notice"]);
  assert.equal(page.items[0]!.text, "Hi");
  assert.equal(page.items[1]!.text, "Running");
  assert.deepEqual(page.items[2]!.tool, { callId: "call_1", name: "weather", input: { city: "Malmö" } });
  assert.deepEqual(page.items[3]!.tool, { callId: "call_1", name: "weather", output: "Unavailable", isError: true });
  assert.equal(page.items[4]!.text, "Provider denied the request");
  assert.equal(page.items[5]!.text, "Partial answer\nStopped");
  assert.equal(page.items[6]!.submissionId, "sub_request_123");
  assert.equal(page.items[7]!.text, "New name");
  assert.equal(JSON.stringify(page).includes("hidden reasoning"), false);
  assert.equal(JSON.stringify(page).includes("not public"), false);
  assert.equal(page.nextCursor, undefined);
});

test("native form values are ordinary tool output and never read another session", async () => {
  const output = JSON.stringify({ id: "question", action: "accept", content: { otp: "123456", region: "eu", enabled: false } });
  const f = fixture([{ type: "message", message: { role: "toolResult", toolCallId: "ask", toolName: "elicitation_create", content: [{ type: "text", text: output }], isError: false } }]);
  f.sessions.set(OTHER, [record(1, user("other-session-private"))]);
  const page = await readCloudHistory(f.source, SESSION, { format: "tools" });
  assert.equal(page.items.length, 1);
  assert.deepEqual(page.items[0]!.tool, { callId: "ask", name: "elicitation_create", output, isError: false });
  assert.equal(JSON.stringify(page).includes("other-session-private"), false);
  assert.deepEqual(f.heads, [SESSION]);
  assert.ok(f.reads.every(read => read.sessionId === SESSION));
  const other = await readCloudHistory(f.source, OTHER, {});
  assert.equal(other.items[0]!.text, "other-session-private");
  assert.notEqual(other.items[0]!.id, page.items[0]!.id);
});

test("timestamps safely parse entry ISO/message milliseconds and use stable fallbacks", async () => {
  const f = fixture([
    { ...user("entry"), timestamp: "2026-12-21T16:30:00+01:30" },
    { type: "message", timestamp: "invalid", message: { role: "user", content: "numeric", timestamp: 1_000 } },
    { type: "message", timestamp: null, message: { role: "user", content: "iso", timestamp: at } },
    { type: "message", timestamp: {}, message: { role: "user", content: "fallback", timestamp: 1e30 } },
    { ...user("short-string-not-a-timestamp"), timestamp: "4" },
  ]);
  const first = await readCloudHistory(f.source, SESSION, { from: "start" });
  assert.deepEqual(first.items.map(item => item.at), [at, "1970-01-01T00:00:01.000Z", at, "1970-01-01T00:00:00.000Z", "1970-01-01T00:00:00.000Z"]);
  resultSchema.parse(first);
  assert.deepEqual(await readCloudHistory(f.source, SESSION, { from: "start" }), first);
});

test("invalid/empty records and missing tool metadata still normalize to valid stable items", async () => {
  const f = fixture([{}, { type: "message", message: { role: "assistant", stopReason: "error" } },
    { type: "message", message: { role: "assistant", stopReason: "aborted" } },
    { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "bad id", name: "" }] } },
    { type: "message", message: { role: "toolResult", output: { ok: false }, isError: true } },
    { type: "message", message: { role: "toolResult", errorMessage: "Tool broke" } },
    { type: "message", message: { role: "user", content: "string", submissionId: "sub_explicit" } },
    { type: "message", message: { role: "user", content: [{ type: "image", asset: `sha256:${"a".repeat(64)}`, mimeType: "image/png", name: "shot.png", size: 12 }] } }]);
  f.sessions.get(SESSION)!.push({ ...record(9, {}), line: "invalid-json" });
  const page = await readCloudHistory(f.source, SESSION, { from: "start" });
  resultSchema.parse(page);
  assert.equal(page.items.length, 9);
  assert.equal(page.items[1]!.text, "Assistant failed");
  assert.equal(page.items[2]!.text, "Assistant stopped");
  assert.equal(page.items[3]!.tool?.name, "tool");
  assert.equal(page.items[4]!.tool?.output, '{"ok":false}');
  assert.equal(page.items[5]!.tool?.output, "Tool broke");
  assert.equal(page.items[6]!.submissionId, "sub_explicit");
  assert.equal(page.items[7]!.text, `[Attached image: shot.png axo-asset:sha256:${"a".repeat(64)}]`);
  assert.equal(page.items[8]!.text, "Unreadable transcript record");
});

test("cursor is scoped to session and epoch; malformed cursors and out-of-range parts reject", async () => {
  const f = fixture([assistant(4), user("second")]);
  f.sessions.set(OTHER, [record(1, user("private"))]);
  const first = await readCloudHistory(f.source, SESSION, { from: "start", limit: 1 });
  const cursor = first.nextCursor!;
  const before = f.reads.length;
  await assert.rejects(readCloudHistory(f.source, OTHER, { cursor }), /cursor.*session/);
  assert.equal(f.reads.length, before);
  for (const input of ["", "garbage", "cloud-history:!", "cloud-history:e30", "x".repeat(1025),
    ...[{ v: 2 }, { epoch: 9 }, { session: OTHER }, { record: 999 }, { record: 0 }, { part: -1 }, { part: 999 },
      { direction: "sideways" }, { extra: true }].map(change => encode({ ...decode(cursor), ...change }))]) {
    await assert.rejects(readCloudHistory(f.source, SESSION, { cursor: input }));
  }
  const stale = fixture([assistant(4), user("second")], 2);
  await assert.rejects(readCloudHistory(stale.source, SESSION, { cursor }), /stale/);
});

test("invalid session/arguments reject without transcript access; unsupported formats never return raw records", async () => {
  const f = fixture([user("hello")]);
  await assert.rejects(readCloudHistory(f.source, "not-a-session", {}));
  for (const args of [{ from: "middle" }, { from: 0 }, { limit: 0 }, { limit: -1 }, { limit: 201 }, { limit: 1.5 },
    { limit: "5" }, { format: "pi-jsonl" }, { format: "raw" }, { cursor: 2 }]) {
    await assert.rejects(readCloudHistory(f.source, SESSION, args));
  }
  assert.deepEqual(f.heads, []);
  assert.deepEqual(f.reads, []);
});

test("empty/missing histories do not read pages; terminal pages omit nextCursor", async () => {
  const f = fixture([]);
  assert.deepEqual(await readCloudHistory(f.source, SESSION, {}), { items: [] });
  assert.deepEqual(await readCloudHistory(f.source, OTHER, {}), { items: [] });
  assert.deepEqual(f.reads, []);
  const one = fixture([user("one")]);
  for (const from of ["start", "end"] as const) {
    const page = await readCloudHistory(one.source, SESSION, { from, limit: 1 });
    assert.equal(page.items.length, 1);
    assert.equal(page.nextCursor, undefined);
  }
});

test("appends between backward pages do not inject newer items or shift partial-record boundaries", async () => {
  const f = fixture([user("old"), assistant(7), user("tail")]);
  const first = await readCloudHistory(f.source, SESSION, { limit: 3 });
  f.sessions.get(SESSION)!.push(record(4, user("appended later")));
  const second = await readCloudHistory(f.source, SESSION, { cursor: first.nextCursor, limit: 200 });
  const combined = [...second.items, ...first.items];
  assert.equal(combined.length, 10);
  assert.equal(combined.some(item => item.text === "appended later"), false);
  assert.equal(new Set(combined.map(item => item.id)).size, combined.length);
  assert.equal(second.nextCursor, undefined);
});

test("gaps/reordered/truncated page responses fail closed instead of advancing a cursor", async () => {
  const f = fixture([user("a"), user("b"), user("c")]);
  for (const records of [[record(1, user("a"))], [record(2, user("b")), record(1, user("a")), record(3, user("c"))],
    [record(1, user("a")), record(1, user("a")), record(3, user("c"))]]) {
    const broken = { ...f.source, async page() { return records; } };
    await assert.rejects(readCloudHistory(broken, SESSION, { from: "start" }), /changed/);
  }
});
