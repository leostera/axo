import assert from "node:assert/strict";
import test from "node:test";
import type { ClientRecord, SessionMetadata } from "@axo/protocol";
import { CloudAgentRuntime, type CloudRuntimeDeps } from "../src/cloud-agent/runtime";
import { sqlStorage } from "./sql-storage";

function fixture() {
  const sql = sqlStorage();
  const accountId = crypto.randomUUID(), hostId = crypto.randomUUID();
  const records = new Map<string, ClientRecord[]>();
  const metadata = new Map<string, SessionMetadata>();
  const background: Promise<unknown>[] = [];
  const events: string[] = [];
  const commits: number[] = [];
  let failAtCount: number | undefined;
  const deps: CloudRuntimeDeps = {
    sql, accountId, hostId, env: {} as Env, exports: {} as Cloudflare.Exports,
    account: {
      cloudProviderRequest: async () => ({ providers: [], defaultModel: null }),
      resolveCloudProvider: async () => null,
    },
    metadata: id => metadata.get(id), update: (id, value) => { metadata.set(id, value); },
    progress() {}, status() {}, workChanged() {}, context: async () => ({ role: "none", revision: 0 }),
    event: value => { events.push(value); }, waitUntil: promise => { background.push(promise); },
    tools: async () => ({ definitions: [], call: async () => "unused" }),
    readSource: async (_host, id, _epoch, through) => (records.get(id) ?? []).slice(0, through),
    transcript: {
      binding: sessionId => ({ accountId, hostId, sessionId }),
      store: id => ({
        head: async () => ({ epoch: 1, count: records.get(id)?.length ?? 0 }) as never,
        read: async (_binding, request) => {
          const all = records.get(id) ?? [];
          const start = request.last ? Math.max(0, all.length - request.last) : request.after ?? 0;
          return { kind: "records", epoch: 1, records: all.slice(start, start + request.limit) } as never;
        },
      }),
      commit: async params => {
        assert.ok(params.records.length > 0 && params.records.length <= 64);
        const all = records.get(params.sessionId) ?? [];
        if (failAtCount !== undefined && all.length === failAtCount) {
          failAtCount = undefined;
          throw new Error("simulated interrupted append");
        }
        assert.equal(params.from, all.length + 1);
        commits.push(params.records.length);
        for (const record of params.records) all.push({ ...record, format: "pi/3", cursor: all.length + 1 });
        records.set(params.sessionId, all);
      },
    },
  };
  const runtime = new CloudAgentRuntime(deps);
  return { sql, runtime, deps, records, commits, events, background, hostId,
    failAt(count: number) { failAtCount = count; },
    async flush() { for (let i = 0; i < background.length; i++) await background[i]; },
  };
}

for (const committed of [false, true]) test(`recovery reconciles an accepting prompt with durable queued receipt=${committed}`, async () => {
  const f = fixture();
  const session = await f.runtime.create();
  const requestId = crypto.randomUUID();
  f.sql.exec("INSERT INTO cloud_prompts VALUES(?,?,?,?,?,?,?)", requestId, session.sessionId, "Saved prompt", "followUp", "accepting", crypto.randomUUID(), Date.now());
  assert.equal(f.runtime.hasWork(), true);
  if (committed) await f.runtime.transcripts.append(session.sessionId, [{ type: "custom", customType: "axo.command.queued", data: { commandId: requestId } }]);
  await f.runtime.recover();
  await f.flush();
  const row = f.sql.exec<{ state: string }>("SELECT state FROM cloud_prompts WHERE id=?", requestId).toArray()[0];
  assert.equal(row?.state, committed ? "done" : undefined);
  assert.equal(f.runtime.hasWork(), false, "retired work no longer keeps a cloud wakeup alive");
  const messages = (await f.runtime.transcripts.records(session.sessionId)).map(record => JSON.parse(record.line));
  assert.equal(messages.filter(entry => entry.message?.role === "user").length, committed ? 1 : 0);
  assert.equal(messages.filter(entry => entry.customType === "axo.command").length, committed ? 1 : 0);
});

test("restart settles ambiguous tool calls before failure and never dispatches their actions again", async () => {
  const f = fixture();
  const session = await f.runtime.create();
  await f.runtime.transcripts.append(session.sessionId, [{ type: "message", message: {
    role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "ambiguous", name: "side_effect", arguments: {} }],
  } }]);
  f.sql.exec("UPDATE cloud_sessions SET active_prompt='interrupted' WHERE session_id=?", session.sessionId);
  let calls = 0;
  f.deps.tools = async () => { calls++; throw new Error("must never replay"); };
  await f.runtime.recover();
  await f.flush();
  const messages = (await f.runtime.transcripts.records(session.sessionId)).map(record => JSON.parse(record.line).message).filter(Boolean);
  assert.equal(messages[1].role, "toolResult");
  assert.equal(messages[1].toolCallId, "ambiguous");
  assert.equal(messages[1].isError, true);
  assert.match(messages[1].content[0].text, /may have completed/);
  assert.equal(messages[2].stopReason, "error");
  assert.equal(calls, 0);
  assert.deepEqual(f.events, ["recovered"]);
});

test("large branches append native 64-record batches and resume only the verified prefix", async () => {
  const f = fixture();
  const source = await f.runtime.create("Original");
  await f.runtime.transcripts.append(source.sessionId, Array.from({ length: 130 }, (_, i) => ({
    type: "message", message: { role: "user", content: [{ type: "text", text: `Message ${i}` }], timestamp: Date.now() },
  })));
  const sourceRecords = await f.runtime.transcripts.records(source.sessionId);
  const anchor = sourceRecords.at(-1)!;
  const request = { target: { hostId: f.hostId, hostGeneration: f.hostId }, sourceHostId: f.hostId,
    sessionId: source.sessionId, epoch: 1, head: sourceRecords.length, cursor: anchor.cursor,
    hash: anchor.hash, before: false, requestId: crypto.randomUUID(), name: "Branch" };
  f.failAt(65); // Initial destination info + one confirmed copied batch.
  await assert.rejects(f.runtime.copyBranch(request), /simulated interrupted append/);
  const destinationId = f.runtime.creation(`branch:${request.requestId}`)!;
  assert.equal(f.records.get(destinationId)?.length, 65);
  const resumed = await f.runtime.copyBranch(request);
  assert.equal(resumed.session.sessionId, destinationId);
  assert.equal(f.records.get(destinationId)?.length, sourceRecords.length + 1);
  assert.deepEqual(f.records.get(destinationId)?.slice(1).map(record => record.id), sourceRecords.map(record => record.id));
  const count = f.commits.length;
  await f.runtime.copyBranch(request);
  assert.equal(f.commits.length, count, "retry does not copy the prefix twice");
  await assert.rejects(f.runtime.copyBranch({ ...request, before: true }), /different cloud session/);
});

test("simultaneous branch retries share one destination and reject mismatched requests", async () => {
  const f = fixture();
  const source = await f.runtime.create();
  const anchor = f.records.get(source.sessionId)![0]!;
  const request = { target: { hostId: f.hostId, hostGeneration: f.hostId }, sourceHostId: f.hostId,
    sessionId: source.sessionId, epoch: 1, head: 1, cursor: 1, hash: anchor.hash, before: false, requestId: crypto.randomUUID() };
  const first = f.runtime.copyBranch(request);
  const retry = f.runtime.copyBranch(request);
  await assert.rejects(f.runtime.copyBranch({ ...request, before: true }), /different source/);
  assert.equal((await first).session.sessionId, (await retry).session.sessionId);
  assert.equal(f.records.size, 2);
});
