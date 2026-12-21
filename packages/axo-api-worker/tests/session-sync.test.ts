import assert from "node:assert/strict";
import { test } from "node:test";
import {
  appendResultSchema,
  ASSISTANT_CHANGED,
  ASSISTANT_CONFLICT,
  ASSISTANT_METHOD, SESSION_CONTEXT_METHOD, sessionContextSnapshotSchema,
  ASSISTANT_SESSION_PENDING,
  assistantSnapshotSchema,
  branchSnapshotSchema,
  chainAtResultSchema,
  hostSyncResultSchema,
  PROJECTS_METHOD,
  PROJECTS_V2_METHOD,
  PROJECTS_V3_METHOD,
  LEGACY_PROJECTS_METHOD,
  PROJECT_USAGE_METHOD,
  projectUsageResultSchema,
  type BranchEntry,
  PROJECTS_CHANGED,
  PROJECT_CONFLICT,
  PROJECT_SESSION_PENDING,
  projectSnapshotSchema,
  type ProjectRef,
  queueSnapshotSchema,
  truncateResultSchema,
  type ClientRecord,
} from "@axo/protocol";
import { sessionMetadataSchema } from "@axo/protocol";
import { sharedPrefixes, usageKey } from "../src/project-usage";
import { withoutWorkspace } from "../src/stored-metadata";
import { Peer } from "../testing/client";
import { cloudHostId } from "../src/cloud-host";
import { resolve } from "node:path";
import { harness, root, signIn, type AccountSession, type Harness } from "./harness";
import { objectRows } from "./storage";
import { FakeTranscript, assistantMessage, connectClient, connectHost, pairHost, userMessage, type PairedHost } from "./account-support";

type Notification = { method?: string; params?: Record<string, unknown> };

/** The next notification `method` on `peer`, skipping others. */
async function until(peer: Peer, method: string): Promise<Record<string, unknown>> {
  for (;;) {
    const message = (await peer.next()) as Notification;
    if (message.method === method) return message.params!;
  }
}

/** Whether `pending` settles within `ms`. */
async function settles(pending: Promise<unknown>, ms = 400): Promise<boolean> {
  return Promise.race([
    pending.then(() => true, () => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms)),
  ]);
}

async function call<T>(peer: Peer, method: string, params: unknown, schema?: { parse(value: unknown): T }): Promise<T> {
  const reply = await peer.call(method, params);
  assert.ok("result" in reply, `${method}: ${JSON.stringify(reply)}`);
  return schema ? schema.parse(reply.result) : (reply.result as T);
}

type Fixture = { h: Harness; session: AccountSession; host: PairedHost; daemon: Peer; transcript: FakeTranscript; round: number };

/** A paired, connected host with one synced Session of `lines` records. */
async function fixture(t: { after(fn: () => unknown): void }, lines = 3, r2: string[] = [], entry?: string): Promise<Fixture> {
  const h = await harness({ r2, entry });
  t.after(() => h.close());
  const session = await signIn(h);
  const host = await pairHost(h, session);
  const daemon = await connectHost(h, session, host);
  t.after(() => daemon.close());
  const transcript = await FakeTranscript.create();
  for (let index = 0; index < lines; index++) await transcript.write(userMessage(`line ${index + 1}`));
  const synced = await call(daemon, "axo.host.sync", { hostId: host.hostId, hostGeneration: host.hostGeneration, round: 1, sessions: [transcript.manifestRow()] }, hostSyncResultSchema);
  assert.deepEqual(synced.sessions, [{ sessionId: transcript.sessionId, state: "unknown" }]);
  if (lines > 0) {
    const appended = await append(daemon, transcript, 1, 1, true);
    assert.equal(appended.outcome, "committed");
  }
  return { h, session, host, daemon, transcript, round: 1 };
}

function append(daemon: Peer, transcript: FakeTranscript, from: number, epoch = 1, header = false, to?: number) {
  return call(daemon, "axo.host.session.append", {
    sessionId: transcript.sessionId,
    epoch,
    from,
    ...(header ? { header: transcript.transcript.header } : {}),
    records: transcript.records(from, to),
  }, appendResultSchema);
}

test("a host's appends are verified, committed and acknowledged, and a retry changes nothing", async (t) => {
  const { daemon, transcript, host } = await fixture(t);
  const { chain } = transcript.transcript;
  assert.deepEqual(await append(daemon, transcript, 2), { outcome: "committed", epoch: 1, count: 3, chain }, "a retry overlapping committed records is acknowledged again");

  await transcript.write(userMessage("four"), userMessage("five"));
  const gap = await call(daemon, "axo.host.session.append", { sessionId: transcript.sessionId, epoch: 1, from: 5, records: transcript.records(5) }, appendResultSchema);
  assert.equal(gap.outcome, "gap");
  assert.equal(gap.count, 3);

  const forged = transcript.records(4).map((record, index) => (index === 0 ? { ...record, hash: transcript.records(1)[0]!.hash } : record));
  const conflict = await call(daemon, "axo.host.session.append", { sessionId: transcript.sessionId, epoch: 1, from: 4, records: forged }, appendResultSchema);
  assert.equal(conflict.outcome, "conflict", "a hash the cloud does not compute is refused");

  const committed = await append(daemon, transcript, 4);
  assert.deepEqual(committed, { outcome: "committed", epoch: 1, count: 5, chain: transcript.transcript.chain });

  // Answered from the index (RFD0032), which keeps no heads; axod ignores them.
  const known = await call(daemon, "axo.host.sync", { hostId: host.hostId, hostGeneration: host.hostGeneration, round: 2, sessions: [transcript.manifestRow()] }, hostSyncResultSchema);
  assert.deepEqual(known.sessions, [{ sessionId: transcript.sessionId, state: "known", epoch: 1, count: 5, chain: transcript.transcript.chain, heads: [] }]);
  const stale = await call(daemon, "axo.host.sync", { hostId: host.hostId, hostGeneration: host.hostGeneration, round: 1, sessions: [] }, hostSyncResultSchema);
  assert.equal(stale.applied, false, "a manifest from an older round changes nothing");
});

test("a diverged copy is found with chainAt and cut back with truncate, which starts a new epoch", async (t) => {
  const { daemon, transcript } = await fixture(t);
  const chains = await call(daemon, "axo.host.session.chainAt", { sessionId: transcript.sessionId, round: 1, positions: [0, 1, 3, 4] }, chainAtResultSchema);
  assert.deepEqual(chains.chains, [transcript.transcript.chainAt(0), transcript.transcript.chainAt(1), transcript.transcript.chainAt(3), null]);

  const mismatch = await call(daemon, "axo.host.session.truncate", { sessionId: transcript.sessionId, round: 1, keep: 1, expectedChain: transcript.transcript.chainAt(2) }, truncateResultSchema);
  assert.equal(mismatch.outcome, "mismatch");
  const truncated = await call(daemon, "axo.host.session.truncate", { sessionId: transcript.sessionId, round: 1, keep: 1, expectedChain: transcript.transcript.chainAt(1) }, truncateResultSchema);
  assert.deepEqual(truncated, { round: 1, outcome: "truncated", epoch: 2, count: 1, chain: transcript.transcript.chainAt(1) });

  assert.equal((await append(daemon, transcript, 2, 1)).outcome, "epoch", "an append for the old epoch is refused");
  assert.deepEqual(await append(daemon, transcript, 2, 2), { outcome: "committed", epoch: 2, count: 3, chain: transcript.transcript.chain });
});

test("a client opens a Session by window, gets live records one acknowledged batch at a time, and pages back", async (t) => {
  const { h, session, daemon, transcript, host } = await fixture(t);
  const { client, hello } = await connectClient(h, session);
  t.after(() => client.close());
  assert.deepEqual(new Map(hello.hosts.map(({ hostId, online }) => [hostId, online])), new Map([[host.hostId, true], [await cloudHostId(session.accountId), true]]));
  assert.deepEqual(hello.sessions.map(({ sessionId, head }) => ({ sessionId, head })), [{ sessionId: transcript.sessionId, head: 3 }]);

  const opened = await call<{ epoch: number; records: ClientRecord[]; cursor: number; older: number | null }>(client, "axo.client.session.open", { hostId: host.hostId, sessionId: transcript.sessionId, window: { last: 2 } });
  assert.deepEqual(opened.records.map((record) => record.cursor), [2, 3]);
  assert.equal(opened.records[0]!.line, transcript.transcript.records[1]!.line, "records carry Pi's raw line");
  assert.deepEqual({ epoch: opened.epoch, cursor: opened.cursor, older: opened.older }, { epoch: 1, cursor: 3, older: 2 });

  await transcript.write(userMessage("four"));
  await append(daemon, transcript, 4);
  const live = await until(client, "axo.client.session.records");
  assert.deepEqual((live.records as ClientRecord[]).map((record) => record.cursor), [4]);

  // Not acknowledged yet: the next record waits, and the socket stays open.
  await transcript.write(userMessage("five"));
  await append(daemon, transcript, 5);
  const pending = until(client, "axo.client.session.records");
  assert.equal(await settles(pending), false, "nothing more is sent before the acknowledgement");
  client.send({ jsonrpc: "2.0", method: "axo.client.session.ack", params: { sessionId: transcript.sessionId, cursor: 4 } });
  const next = await pending;
  assert.deepEqual((next.records as ClientRecord[]).map((record) => record.cursor), [5]);

  const older = await call<{ records: ClientRecord[]; older: number | null }>(client, "axo.client.session.older", { sessionId: transcript.sessionId, before: 2, limit: 5 });
  assert.deepEqual(older.records.map((record) => record.cursor), [1]);
  assert.equal(older.older, null);

  const resumed = await call<{ records: ClientRecord[]; cursor: number }>(client, "axo.client.session.open", { hostId: host.hostId, sessionId: transcript.sessionId, have: { epoch: 1, cursor: 3 } });
  assert.deepEqual(resumed.records.map((record) => record.cursor), [4, 5], "a client that holds part of a Session gets only the rest");
});

test("progress reaches an open Session and is cleared by the record it previews", async (t) => {
  const { h, session, daemon, transcript, host } = await fixture(t, 1);
  const { client } = await connectClient(h, session);
  t.after(() => client.close());
  await call(client, "axo.client.session.open", { hostId: host.hostId, sessionId: transcript.sessionId });

  daemon.send({ jsonrpc: "2.0", method: "axo.host.session.progress", params: { sessionId: transcript.sessionId, slot: "message", snapshot: { role: "assistant", content: [{ type: "text", text: "Wri" }] }, at: 1 } });
  const progress = await until(client, "axo.client.session.progress");
  assert.equal(progress.slot, "message");
  assert.notEqual(progress.snapshot, null);

  await transcript.write(assistantMessage("Written."));
  await append(daemon, transcript, 2);
  const cleared = await until(client, "axo.client.session.progress");
  assert.deepEqual({ slot: cleared.slot, snapshot: cleared.snapshot }, { slot: "message", snapshot: null });
});

test("a truncate resets clients, who continue in the new epoch", async (t) => {
  const { h, session, daemon, transcript, host } = await fixture(t);
  const { client } = await connectClient(h, session);
  t.after(() => client.close());
  await call(client, "axo.client.session.open", { hostId: host.hostId, sessionId: transcript.sessionId });

  await call(daemon, "axo.host.session.truncate", { sessionId: transcript.sessionId, round: 1, keep: 1, expectedChain: transcript.transcript.chainAt(1) });
  const reset = await until(client, "axo.client.session.reset");
  assert.deepEqual(reset, { sessionId: transcript.sessionId, epoch: 2, keep: 1 });

  await append(daemon, transcript, 2, 2);
  const records = await until(client, "axo.client.session.records");
  assert.equal(records.epoch, 2);
  assert.deepEqual((records.records as ClientRecord[]).map((record) => record.cursor), [2, 3]);
});

test("a command reaches the host, and fails at once when the host is offline", async (t) => {
  const { h, session, daemon, transcript, host } = await fixture(t);
  const { client } = await connectClient(h, session);
  t.after(() => client.close());
  const params = { target: { hostId: host.hostId, hostGeneration: host.hostGeneration }, sessionId: transcript.sessionId, text: "Hello" };
  const prompt = client.call("axo.client.command", { hostId: host.hostId, method: "axo.remote.session.prompt", params });
  const forwarded = (await daemon.next()) as { id: string; method: string; params: unknown };
  assert.equal(forwarded.method, "axo.remote.session.prompt");
  assert.deepEqual(forwarded.params, params);
  daemon.send({ jsonrpc: "2.0", id: forwarded.id, result: { accepted: true } });
  const accepted = await prompt;
  assert.ok("result" in accepted);
  assert.deepEqual(accepted.result, { accepted: true });

  daemon.close();
  const presence = await until(client, "axo.client.hosts");
  assert.equal((presence.hosts as Array<{ hostId: string; online: boolean }>).find(row => row.hostId === host.hostId)?.online, false);
  const offline = await client.call("axo.client.command", { hostId: host.hostId, method: "axo.remote.session.prompt", params });
  assert.ok("error" in offline);
  assert.equal(offline.error.code, -32005, "nothing is queued for an offline host");
});

test("a client's commandId and a stop naming its turn reach the host as sent (RFD0024)", async (t) => {
  const { h, session, daemon, transcript, host } = await fixture(t);
  const { client } = await connectClient(h, session);
  t.after(() => client.close());
  const target = { hostId: host.hostId, hostGeneration: host.hostGeneration };
  const promptParams = { target, sessionId: transcript.sessionId, text: "yes", commandId: crypto.randomUUID() };
  const prompt = client.call("axo.client.command", { hostId: host.hostId, method: "axo.remote.session.prompt", params: promptParams });
  const forwardedPrompt = (await daemon.next()) as { id: string; method: string; params: unknown };
  assert.deepEqual(forwardedPrompt.params, promptParams);
  daemon.send({ jsonrpc: "2.0", id: forwardedPrompt.id, result: { accepted: true } });
  assert.ok("result" in (await prompt));

  const stopParams = { target, sessionId: transcript.sessionId, turnId: "a1b2c3d4" };
  const stop = client.call("axo.client.command", { hostId: host.hostId, method: "axo.remote.session.stop", params: stopParams });
  const forwardedStop = (await daemon.next()) as { id: string; method: string; params: unknown };
  assert.equal(forwardedStop.method, "axo.remote.session.stop");
  assert.deepEqual(forwardedStop.params, stopParams);
  daemon.send({ jsonrpc: "2.0", id: forwardedStop.id, result: { stopped: false } });
  const stopped = await stop;
  assert.ok("result" in stopped);
  assert.deepEqual(stopped.result, { stopped: false }, "the turn it named had ended");

  const malformed = await client.call("axo.client.command", { hostId: host.hostId, method: "axo.remote.session.stop", params: { ...stopParams, turnId: "two words" } });
  assert.ok("error" in malformed);
});

test("a prompt's delivery and Pi's controls reach the host as sent, and malformed ones stop at the edge (RFD0033)", async (t) => {
  const { h, session, daemon, transcript, host } = await fixture(t);
  const { client } = await connectClient(h, session);
  t.after(() => client.close());
  const target = { hostId: host.hostId, hostGeneration: host.hostGeneration };
  const forward = async (method: string, params: Record<string, unknown>, result: unknown) => {
    const call = client.call("axo.client.command", { hostId: host.hostId, method, params });
    const forwarded = (await daemon.next()) as { id: string; method: string; params: unknown };
    assert.equal(forwarded.method, method);
    assert.deepEqual(forwarded.params, params);
    daemon.send({ jsonrpc: "2.0", id: forwarded.id, result });
    const answered = await call;
    assert.ok("result" in answered, `${method}: ${JSON.stringify(answered)}`);
    assert.deepEqual(answered.result, result);
  };
  const sessionTarget = { target, sessionId: transcript.sessionId };
  await forward("axo.remote.session.prompt", { ...sessionTarget, text: "look here", commandId: crypto.randomUUID(), delivery: "steer" }, { accepted: true });
  await forward("axo.remote.session.restart", sessionTarget, { restarted: true });
  await forward("axo.remote.session.commands", sessionTarget, { commands: [{ name: "review", description: "Review the change", source: "prompt" }] });
  await forward("axo.remote.session.models", sessionTarget, { models: [{ provider: "anthropic", id: "claude-opus-4-1", name: "Opus 4.1", thinkingLevels: ["off", "high"] }] });
  await forward("axo.remote.session.model.set", { ...sessionTarget, model: { provider: "anthropic", id: "claude-opus-4-1" }, thinkingLevel: "high" }, { saved: true });

  for (const [method, params] of [
    ["axo.remote.session.prompt", { ...sessionTarget, text: "x", delivery: "now" }],
    ["axo.remote.session.model.set", sessionTarget],
    ["axo.remote.session.model.set", { ...sessionTarget, thinkingLevel: "extreme" }],
  ] as const) {
    const refused = await client.call("axo.client.command", { hostId: host.hostId, method, params });
    assert.ok("error" in refused, `${method} ${JSON.stringify(params)} reached the host`);
  }
});

async function queueFixture(t: { after(fn: () => unknown): void }) {
  const { h, session, daemon, transcript, host } = await fixture(t);
  const scope = { hostId: host.hostId, sessionId: transcript.sessionId };
  const { client: web } = await connectClient(h, session);
  const { client: phone } = await connectClient(h, session);
  t.after(() => web.close());
  t.after(() => phone.close());
  const queue = (client: Peer, action: Record<string, unknown> = { op: "list" }) =>
    call(client, "axo.client.queue", { ...scope, ...action }, queueSnapshotSchema);
  const enqueue = (client: Peer, revision: number, id: string, text: string) =>
    queue(client, { revision, op: "enqueue", id, text, attachments: [] });
  const status = async (status: "working" | "ready", observer?: Peer) => {
    daemon.send({ jsonrpc: "2.0", method: "axo.host.session.status",
      params: { sessionId: scope.sessionId, status, at: Math.floor(Date.now() / 1000) } });
    // Wait for the status to cross both objects before issuing a client action.
    while (observer) {
      const { sessions } = await until(observer, "axo.client.sessions");
      if ((sessions as Array<{ sessionId: string; status: string }>).some(s => s.sessionId === scope.sessionId && s.status === status)) return;
    }
  };
  const accept = async (request: Promise<unknown>, commandId: string, text: string, delivery?: "steer") => {
    const { method, id, params } = await request as { method: string; id: string; params: Record<string, unknown> };
    assert.equal(method, "axo.remote.session.prompt");
    assert.deepEqual(params.target, { hostId: host.hostId, hostGeneration: host.hostGeneration });
    assert.deepEqual([params.sessionId, params.commandId, params.text, params.delivery], [scope.sessionId, commandId, text, delivery]);
    daemon.send({ jsonrpc: "2.0", id, result: { accepted: true } });
  };
  await status("working", web);
  return { h, session, daemon, transcript, scope, web, phone, queue, enqueue, status, accept };
}

test("two clients share the Session queue, reject stale edits and steer the saved message", async (t) => {
  const { daemon, scope, web, phone, queue, enqueue, status, accept } = await queueFixture(t);
  const first = crypto.randomUUID(), second = crypto.randomUUID();
  await call(phone, "axo.client.session.open", scope);
  const empty = await queue(web);
  assert.deepEqual(empty.items, []);
  for (const invalid of [{ id: "bad-id" }, { sessionId: crypto.randomUUID() }]) {
    const refused = await web.call("axo.client.queue", { ...scope, op: "enqueue", id: first, revision: empty.revision,
      text: "invalid", attachments: [], ...invalid });
    assert.ok("error" in refused, JSON.stringify(refused));
  }
  const one = await enqueue(web, empty.revision, first, "First");
  assert.deepEqual(await until(phone, "axo.client.queue.changed"), { ...scope, revision: one.revision });
  assert.deepEqual(await queue(phone), one);
  let current = await enqueue(phone, one.revision, second, "Second");
  const stale = await web.call("axo.client.queue", { ...scope, revision: one.revision, op: "delete", id: first });
  assert.ok("error" in stale);
  assert.equal(stale.error.code, -32009);
  current = await queue(web, { revision: current.revision, op: "move", id: second, beforeId: first });
  assert.deepEqual(current.items.map(item => item.id), [second, first]);
  current = await queue(phone, { revision: current.revision, op: "edit", id: second });
  assert.equal(current.items[0]!.editing, true);
  await status("ready", web);
  const next = daemon.next();
  assert.equal(await settles(next), false, "The head under edit holds the entire queue");
  await status("working", web);
  current = await queue(phone, { revision: current.revision, op: "cancel", id: second });
  assert.equal(current.items[0]!.editing, false);
  current = await queue(phone, { revision: current.revision, op: "edit", id: second });
  current = await queue(phone, { revision: current.revision, op: "save", id: second, text: "Revised" });
  current = await queue(web, { revision: current.revision, op: "delete", id: first });
  assert.deepEqual(current.items.map(({ id, text, editing, state }) => [id, text, editing, state]), [[second, "Revised", false, "queued"]]);
  const steer = queue(phone, { revision: current.revision, op: "steer", id: second });
  await accept(next, second, "Revised", "steer");
  await steer;
  await t.waitFor(async () => assert.deepEqual((await queue(web)).items, []));
});

test("the queue survives HostDO eviction and sends one follow-up per turn without a client driving delivery", async (t) => {
  const { h, session, daemon, web, phone, queue, enqueue, status, accept } = await queueFixture(t);
  const first = crypto.randomUUID(), second = crypto.randomUUID();
  const one = await enqueue(web, (await queue(web)).revision, first, "First");
  const two = await enqueue(phone, one.revision, second, "Second");
  await queue(phone, { op: "move", id: second, revision: two.revision, beforeId: first });
  web.close();
  phone.close();
  await Promise.all([web.closedWith(), phone.closedWith()]);
  for (const id of await h.mf.listDurableObjectIds("TEST_HOST_DO"))
    await h.mf.unsafeEvictDurableObject("api-test", "AxoHostDO", { id, webSockets: "hibernate" });

  await status("ready");
  await accept(daemon.next(), second, "Second");
  const { client } = await connectClient(h, session);
  t.after(() => client.close());
  await t.waitFor(async () => assert.deepEqual((await queue(client)).items.map(item => item.id), [first]));
  await status("ready");
  const next = daemon.next();
  assert.equal(await settles(next), false, "A duplicate ready notification must not start another turn");
  await status("working", client);
  await status("ready", client);
  await accept(next, first, "First");
  await t.waitFor(async () => assert.deepEqual((await queue(client)).items, []));
});

test("a direct client sees an unconfirmed send reconcile with a late receipt, preserving edits to the tail", async (t) => {
  const { h, session, daemon, transcript, scope, web, queue, enqueue, status, accept } = await queueFixture(t);
  const clientId = "tab-" + crypto.randomUUID();
  const direct = await Peer.connectHostClient(h.url, scope.hostId, clientId, session.headers);
  t.after(() => direct.close());
  await call(direct, "axo.client.hello", { protocolVersion: 3, clientId, connection: 1 });
  await call(direct, "axo.client.session.open", scope);
  const first = crypto.randomUUID(), second = crypto.randomUUID();
  const one = await enqueue(web, 0, first, "Start");
  assert.deepEqual(await until(direct, "axo.client.queue.changed"), { ...scope, revision: one.revision });
  await enqueue(direct, one.revision, second, "Original");
  await status("ready");
  const sent = await daemon.next() as { id: string; params: { commandId: string } };
  assert.equal(sent.params.commandId, first);
  const sending = await queue(direct);
  assert.equal(sending.items[0]?.state, "sending");
  const edit = await queue(web, { op: "edit", revision: sending.revision, id: second });
  await queue(web, { op: "save", revision: edit.revision, id: second, text: "Revised" });
  daemon.send({ jsonrpc: "2.0", id: sent.id, error: { code: -32004, message: "Outcome unknown" } });
  await t.waitFor(async () => assert.equal((await queue(direct)).items[0]?.state, "uncertain"));
  await status("working", web);
  await status("ready", web);
  const next = daemon.next();
  assert.equal(await settles(next), false, "Lost acknowledgements must not trigger a replay or skip a prompt");
  await transcript.write({ type: "custom", customType: "axo.command", data: { commandId: first } });
  await append(daemon, transcript, 4);
  await accept(next, second, "Revised");
  await t.waitFor(async () => assert.deepEqual((await queue(direct)).items, []));
});

test("a complete turn before acknowledgement releases one successor only after the reply", async t => {
  const { daemon, web, queue, enqueue, status, accept } = await queueFixture(t);
  const first = crypto.randomUUID(), second = crypto.randomUUID();
  const one = await enqueue(web, 0, first, "One");
  await enqueue(web, one.revision, second, "Two");
  await status("ready", web);
  const request = await daemon.next();
  await status("working", web);
  await status("ready", web);
  const next = daemon.next();
  assert.equal(await settles(next), false);
  await accept(Promise.resolve(request), first, "One");
  await accept(next, second, "Two");
  await t.waitFor(async () => assert.deepEqual((await queue(web)).items, []));
});

test("a Session the host stops listing is archived, never deleted, and metadata only moves forward", async (t) => {
  const { h, session, daemon, transcript, host } = await fixture(t);
  const { client } = await connectClient(h, session);
  t.after(() => client.close());

  const synced = await call(daemon, "axo.host.sync", { hostId: host.hostId, hostGeneration: host.hostGeneration, round: 2, sessions: [] }, hostSyncResultSchema);
  assert.deepEqual(synced.serverOnly, [transcript.sessionId]);
  // Hello may already have queued the initial active snapshot. Observe the target's archive
  // transition, not whichever valid sessions notice happens to reach this slower client first.
  let archived: { metadata: { archived: boolean } } | undefined;
  const deadline = Date.now() + 8_000;
  while (!archived?.metadata.archived) {
    assert.ok(Date.now() < deadline, "the archived snapshot must reach this client");
    const notice = await until(client, "axo.client.sessions");
    const sessions = notice.sessions as Array<{ hostId: string; sessionId: string; metadata: { archived: boolean } }>;
    archived = sessions.find(row => row.hostId === host.hostId && row.sessionId === transcript.sessionId);
  }
  assert.equal(archived.metadata.archived, true);

  const renamed = await call<{ applied: boolean }>(daemon, "axo.host.session.meta", { sessionId: transcript.sessionId, metadataVersion: 2, metadata: transcript.manifestRow(2, { name: "Renamed" }).metadata });
  assert.equal(renamed.applied, true);
  const older = await call<{ applied: boolean }>(daemon, "axo.host.session.meta", { sessionId: transcript.sessionId, metadataVersion: 1, metadata: transcript.manifestRow(1, { name: "Old name" }).metadata });
  assert.equal(older.applied, false);

  const opened = await call<{ records: ClientRecord[] }>(client, "axo.client.session.open", { hostId: host.hostId, sessionId: transcript.sessionId });
  assert.equal(opened.records.length, 3, "an archived Session stays readable");
});

test("actual agent identity and model settings reach clients in Session metadata", async (t) => {
  const { h, session, daemon, transcript } = await fixture(t);
  const { client } = await connectClient(h, session);
  t.after(() => client.close());
  const pi = { model: { provider: "anthropic", id: "claude-opus-4-1", name: "Opus 4.1" }, thinkingLevel: "high" };
  const metadata = { ...transcript.manifestRow(2).metadata, agent: "codex", pi };
  const applied = await call<{ applied: boolean }>(daemon, "axo.host.session.meta", { sessionId: transcript.sessionId, metadataVersion: 2, metadata });
  assert.equal(applied.applied, true);
  let listed: Array<{ metadata: { agent?: string; pi?: unknown } }> = [];
  while (!listed.some((one) => one.metadata.pi !== undefined)) {
    listed = (await until(client, "axo.client.sessions")).sessions as typeof listed;
  }
  assert.deepEqual(listed[0]!.metadata.pi, pi);
  assert.equal(listed[0]!.metadata.agent, "codex", "the adapter is explicit, never inferred from the provider");

  const bad = await daemon.call("axo.host.session.meta", { sessionId: transcript.sessionId, metadataVersion: 3, metadata: { ...metadata, pi: { ...pi, thinkingLevel: "extreme" } } });
  assert.ok("error" in bad, "a thinking level Pi doesn't have is refused");
});

test("a line too large for one SQLite value is stored in parts and read back whole", async (t) => {
  const { h, session, daemon, transcript, host } = await fixture(t, 1);
  await transcript.write(userMessage("x".repeat(1_200_000) + "✓"));
  assert.equal((await append(daemon, transcript, 2)).outcome, "committed");
  const { client } = await connectClient(h, session);
  t.after(() => client.close());
  const opened = await call<{ records: ClientRecord[] }>(client, "axo.client.session.open", { hostId: host.hostId, sessionId: transcript.sessionId });
  assert.equal(opened.records.at(-1)!.line, transcript.transcript.records[1]!.line);
});

/** The alarms set in the Durable Objects whose SQLite has `table`, read while the runtime is stopped. */
async function alarmsOf(h: Harness, table: string): Promise<Array<string | null>> {
  const { DatabaseSync } = await import("node:sqlite");
  const { readdir } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const alarms: Array<string | null> = [];
  await h.restart(async () => {
    for (const file of (await readdir(h.storagePath, { recursive: true })).filter((f) => f.endsWith(".sqlite"))) {
      const db = new DatabaseSync(join(h.storagePath, file));
      const has = (name: string) => (db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = ?").get(name) as { n: number }).n > 0;
      if (has(table)) {
        // The runtime keeps a Durable Object's alarm, in nanoseconds, as key 1 of `_cf_METADATA`.
        const row = has("_cf_METADATA") ? db.prepare("SELECT CAST(value AS TEXT) AS at FROM _cf_METADATA WHERE key = 1").get() as { at: string | null } | undefined : undefined;
        alarms.push(row?.at ?? null);
      }
      db.close();
    }
  });
  return alarms;
}

test("a connected client's Durable Object never wakes itself, nor does the account (RFD0031)", async (t) => {
  const { h, session, transcript, host } = await fixture(t);
  const { client } = await connectClient(h, session);
  await call(client, "axo.client.session.open", { hostId: host.hostId, sessionId: transcript.sessionId });
  assert.deepEqual(await alarmsOf(h, "open_sessions"), [null], "the ClientDO set no alarm");
  assert.deepEqual(await alarmsOf(h, "client_followers"), [null], "the account set no alarm");
});

test("progress goes only to the clients with the Session open (RFD0031)", async (t) => {
  const { h, session, daemon, transcript, host } = await fixture(t, 1);
  const watching = await connectClient(h, session);
  const elsewhere = await connectClient(h, session);
  t.after(() => { watching.client.close(); elsewhere.client.close(); });
  await call(watching.client, "axo.client.session.open", { hostId: host.hostId, sessionId: transcript.sessionId });

  daemon.send({ jsonrpc: "2.0", method: "axo.host.session.progress", params: { sessionId: transcript.sessionId, slot: "message", snapshot: { role: "assistant", content: [{ type: "text", text: "Wri" }] }, at: 1 } });
  assert.equal((await until(watching.client, "axo.client.session.progress")).slot, "message");

  await transcript.write(assistantMessage("Written."));
  await append(daemon, transcript, 2);
  // Everything the other client hears up to the new head: the index, and no progress.
  const heard: string[] = [];
  for (;;) {
    const message = (await elsewhere.client.next()) as Notification;
    heard.push(message.method ?? "reply");
    if (message.method === "axo.client.sessions" && (message.params!.sessions as Array<{ head: number }>).some((s) => s.head === 2)) break;
  }
  assert.ok(!heard.includes("axo.client.session.progress"), `a client without the Session open hears no progress: ${heard}`);

  // Its ClientDO is never called for progress: the HostDO sends it only to the one watching.
  const { DatabaseSync } = await import("node:sqlite");
  const { readdir } = await import("node:fs/promises");
  const { join } = await import("node:path");
  let tables: { followers: number; watchers: number } | undefined;
  await h.restart(async () => {
    for (const file of (await readdir(h.storagePath, { recursive: true })).filter((f) => f.endsWith(".sqlite"))) {
      const db = new DatabaseSync(join(h.storagePath, file));
      if ((db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'watchers'").get() as { n: number }).n
          && (db.prepare("SELECT host_id FROM host_identity").get() as { host_id: string } | undefined)?.host_id === host.hostId)
        tables = {
          followers: (db.prepare("SELECT COUNT(*) AS n FROM followers").get() as { n: number }).n,
          watchers: (db.prepare("SELECT COUNT(*) AS n FROM watchers").get() as { n: number }).n,
        };
      db.close();
    }
  });
  assert.deepEqual(tables, { followers: 2, watchers: 1 });
});

test("a host paired after hello reaches connected clients without asking (RFD0031)", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const session = await signIn(h);
  const { client, hello } = await connectClient(h, session);
  t.after(() => client.close());
  assert.deepEqual(hello.hosts.map(host => host.hostId), [await cloudHostId(session.accountId)]);
  const host = await pairHost(h, session);
  const listed = await until(client, "axo.client.hosts");
  assert.deepEqual(new Set((listed.hosts as Array<{ hostId: string }>).map((h) => h.hostId)), new Set([await cloudHostId(session.accountId), host.hostId]));
});

test("a host paired after hello is listed when the client asks again", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const session = await signIn(h);
  const { client, hello } = await connectClient(h, session);
  t.after(() => client.close());
  assert.deepEqual(hello.hosts.map(host => host.hostId), [await cloudHostId(session.accountId)]);
  const host = await pairHost(h, session);
  const refreshed = await call<{ hosts: Array<{ hostId: string }> }>(client, "axo.client.refresh", {});
  assert.deepEqual(new Set(refreshed.hosts.map((listed) => listed.hostId)), new Set([await cloudHostId(session.accountId), host.hostId]));
});

test("a paired Mac follows the account's other Macs with its pairing credential, and only them (RFD0022)", async (t) => {
  const { h, session, host: studio, transcript } = await fixture(t);
  const laptop = await pairHost(h, session, "MacBook Pro");
  const laptopDaemon = await connectHost(h, session, laptop);
  t.after(() => laptopDaemon.close());
  const credential = { Authorization: `Bearer ${laptop.credential}`, "X-Axo-Credential-Id": laptop.credentialId };

  const peers = await Peer.connectHostPeers(h.url, session.accountId, laptop.hostId, credential);
  t.after(() => peers.close());
  const clientId = `host-${laptop.hostId}`;
  const hello = await call<{ hosts: Array<{ hostId: string }>; sessions: Array<{ hostId: string; sessionId: string; head: number }> }>(
    peers, "axo.client.hello", { protocolVersion: 2, clientId });
  assert.ok("error" in await peers.call(ASSISTANT_METHOD, { op: "get" }), "a pairing cannot read the account assistant");
  assert.ok("error" in await peers.call(ASSISTANT_METHOD, { op: "claim", token: crypto.randomUUID() }));
  assert.ok("error" in await peers.call(PROJECTS_METHOD, { op: "list" }), "pairing cannot read personal projects");
  assert.ok("error" in await peers.call(PROJECT_USAGE_METHOD, {
    id: crypto.randomUUID(), revision: 0, sessions: [{ hostId: studio.hostId, sessionId: transcript.sessionId }],
  }), "pairing cannot read usage");
  // The Studio's Session, not the laptop's own: it has those already.
  assert.deepEqual(new Set(hello.hosts.map((listed) => listed.hostId)), new Set([await cloudHostId(session.accountId), studio.hostId]));
  assert.deepEqual(hello.sessions.map((listed) => [listed.hostId, listed.sessionId, listed.head]), [[studio.hostId, transcript.sessionId, 3]]);
  // A copy from nothing gets Pi's header and every record, so it is the file Pi wrote.
  const opened = await call<{ records: ClientRecord[]; header?: string }>(peers, "axo.client.session.open", { hostId: studio.hostId, sessionId: transcript.sessionId, have: { epoch: 1, cursor: 0 } });
  assert.equal(opened.header, transcript.transcript.header);
  assert.deepEqual(opened.records.map((record) => record.cursor), [1, 2, 3]);
  const resumed = await call<{ records: ClientRecord[]; header?: string }>(peers, "axo.client.session.open", { hostId: studio.hostId, sessionId: transcript.sessionId, have: { epoch: 1, cursor: 3 } });
  assert.equal(resumed.header, undefined, "only a copy from nothing needs it");

  // Another Mac's credential, or none, signs in nobody.
  await assert.rejects(Peer.connectHostPeers(h.url, session.accountId, laptop.hostId, { Authorization: `Bearer ${studio.credential}`, "X-Axo-Credential-Id": studio.credentialId }));
  await assert.rejects(Peer.connectHostPeers(h.url, session.accountId, laptop.hostId, {}));

  // A revoked Mac cannot sign in again.
  const revoked = await fetch(new URL(`api/v1/account/hosts/${laptop.hostId}/revoke`, h.url), { method: "POST", headers: session.headers });
  assert.equal(revoked.status, 204);
  await assert.rejects(Peer.connectHostPeers(h.url, session.accountId, laptop.hostId, credential));
});

test("a Mac says what model it is; every client lists it, and a Mac too old to say keeps what it said", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const session = await signIn(h);
  const host = await pairHost(h, session, "Studio");
  const { client } = await connectClient(h, session);
  t.after(() => client.close());
  type Listed = { hosts: Array<{ hostId: string; model?: unknown }> };
  const studio = { identifier: "Mac13,2", name: "Mac Studio" };

  const daemon = await connectHost(h, session, host, { model: studio });
  // A client already following hears what the Mac is at once.
  // (The Mac coming online may be heard first.)
  let heard: Listed;
  do heard = await until(client, "axo.client.hosts") as Listed;
  while (heard.hosts.find((listed) => listed.hostId === host.hostId)?.model === undefined);
  assert.deepEqual(heard.hosts.find((listed) => listed.hostId === host.hostId)?.model, studio);
  const { hello } = await connectClient(h, session);
  assert.deepEqual((hello as unknown as Listed).hosts.find((listed) => listed.hostId === host.hostId)?.model, studio);

  // An older axod says nothing of its model; the account keeps what the Mac said before.
  daemon.close();
  const older = await connectHost(h, session, host);
  t.after(() => older.close());
  const listed = await fetch(new URL("api/v1/account/hosts", h.url), { headers: session.headers });
  assert.deepEqual(new Map(((await listed.json()) as Listed).hosts.map(listedHost => [listedHost.hostId, listedHost.model])), new Map<string, unknown>([[host.hostId, studio], [await cloudHostId(session.accountId), undefined]]));

  // What is not a model is refused.
  const refused = await Peer.connectHostDaemon(h.url, session.accountId, host.hostId, {
    Authorization: `Bearer ${host.credential}`, "X-Axo-Credential-Id": host.credentialId,
  });
  t.after(() => refused.close());
  await refused.negotiate();
  const bad = await refused.call("axo.host.register", {
    protocolVersion: 2, hostId: host.hostId, hostGeneration: host.hostGeneration, label: "Studio", hostKind: "macos",
    model: { identifier: "<script>" }, sessions: [],
  });
  assert.ok("error" in bad, JSON.stringify(bad));
});

test("a Mac is named by its person, everywhere at once, and reconnecting never undoes it (RFD0022)", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const session = await signIn(h);
  const host = await pairHost(h, session, "Leos-MBP.lan");
  const daemon = await connectHost(h, session, host);
  t.after(() => daemon.close());
  const { client } = await connectClient(h, session);
  t.after(() => client.close());
  const { client: other } = await connectClient(h, session);
  t.after(() => other.close());

  const renamed = await call<{ label: string }>(client, "axo.client.host.rename", { hostId: host.hostId, name: "  MacBook Pro  " });
  assert.equal(renamed.label, "MacBook Pro");
  // Another tab hears it at once.
  const heard = await until(other, "axo.client.hosts") as { hosts: Array<{ hostId: string; label: string }> };
  assert.equal(heard.hosts.find((listed) => listed.hostId === host.hostId)?.label, "MacBook Pro");

  // The Mac reconnects and reports its network name again; the name stays.
  daemon.close();
  const again = await connectHost(h, session, host);
  t.after(() => again.close());
  const listed = await fetch(new URL("api/v1/account/hosts", h.url), { headers: session.headers });
  assert.deepEqual(((await listed.json()) as { hosts: Array<{ label: string }> }).hosts.map((listedHost) => listedHost.label).sort(), ["Axo Cloud", "MacBook Pro"]);
  const { hello } = await connectClient(h, session);
  assert.equal(hello.hosts.find((listedHost) => listedHost.hostId === host.hostId)?.label, "MacBook Pro");

  // An empty name shows what the Mac reports again; a Mac not of this account cannot be named.
  assert.equal((await call<{ label: string }>(client, "axo.client.host.rename", { hostId: host.hostId, name: "" })).label, "Leos-MBP.lan");
  const stranger = await client.call("axo.client.host.rename", { hostId: crypto.randomUUID(), name: "Mine" });
  assert.ok("error" in stranger);
  const unsafe = await client.call("axo.client.host.rename", { hostId: host.hostId, name: "bad\u0007name" });
  assert.ok("error" in unsafe);
});

// ─── RFD0032, Host sync from the index ─────────────────────────────────────────

const hostFence = (h: Harness) => objectRows<{ fence: number }>(h, "AxoHostDO", "SELECT fence FROM sync_fence")[0]?.fence ?? 0;

function sync(daemon: Peer, host: PairedHost, round: number, sessions: unknown[]) {
  return call(daemon, "axo.host.sync", { hostId: host.hostId, hostGeneration: host.hostGeneration, round, sessions }, hostSyncResultSchema);
}

test("a quiet reconnect is answered from the index, asking no SessionDO", async (t) => {
  const { h, daemon, transcript, host } = await fixture(t);
  assert.equal(hostFence(h), 1, "the first handshake read the head, raising the fence");

  const quiet = await sync(daemon, host, 2, [transcript.manifestRow()]);
  assert.deepEqual(quiet.sessions, [{ sessionId: transcript.sessionId, state: "known", epoch: 1, count: 3, chain: transcript.transcript.chain, heads: [] }]);
  assert.equal(hostFence(h), 1, "no head was read");

  // An append's answer verifies the row again.
  await transcript.write(userMessage("four"));
  await append(daemon, transcript, 4);
  assert.equal((await sync(daemon, host, 3, [transcript.manifestRow()])).sessions[0]!.state, "known");
  assert.equal(hostFence(h), 1);

  // A manifest that disagrees with the index is asked about.
  const behind = { ...transcript.manifestRow(), upload: { count: 2, chain: transcript.transcript.chainAt(2)!, heads: [] } };
  const asked = await sync(daemon, host, 4, [behind]);
  assert.deepEqual(asked.sessions.map((state) => state.state === "known" && state.count), [4]);
  assert.equal(hostFence(h), 2);
});

test("a row the HostDO wrote to and never heard back about is read, not trusted", async (t) => {
  const { h, session, host, transcript } = await fixture(t);
  // A commit landed and the answer was lost: the index lags at 2 records, and is distrusted.
  await h.restart(() => {
    objectRows(h, "AxoHostDO", `UPDATE session_index SET verified = 0, head = 2, chain = '${transcript.transcript.chainAt(2)}'`, true);
  });
  const daemon = await connectHost(h, session, host);
  t.after(() => daemon.close());
  // The Mac's file shrank back to exactly what the index says.
  const lagging = { ...transcript.manifestRow(), upload: { count: 2, chain: transcript.transcript.chainAt(2)!, heads: [] } };
  const answer = await sync(daemon, host, 2, [lagging]);
  assert.deepEqual(answer.sessions.map((state) => state.state === "known" && state.count), [3], "the SessionDO's head, not the index's");
});

test("a write from before the last head read is refused as a conflict, and the next one lands", async (t) => {
  const { h, session, daemon, transcript, host } = await fixture(t);
  // A head read with a higher fence than the one this HostDO writes with, as a reset instance would face.
  const namespace = (await h.mf.getDurableObjectNamespace("TEST_SESSION_HISTORY")) as unknown as { idFromName(name: string): unknown; get(id: unknown): { syncHead(binding: unknown, fence: number): Promise<unknown> } };
  const stub = namespace.get(namespace.idFromName(`${session.accountId}:${host.hostId}:${transcript.sessionId}`));
  const raised = await stub.syncHead({ accountId: session.accountId, hostId: host.hostId, sessionId: transcript.sessionId }, 50);
  (raised as Partial<Disposable>)[Symbol.dispose]?.();

  await transcript.write(userMessage("four"));
  const refused = await append(daemon, transcript, 4);
  assert.deepEqual(refused, { outcome: "conflict", epoch: 1, count: 3, chain: transcript.transcript.chainAt(3) });
  assert.equal(hostFence(h), 50, "the HostDO took up the higher fence");
  assert.equal((await sync(daemon, host, 2, [transcript.manifestRow()])).sessions[0]!.state, "known");
  assert.deepEqual(await append(daemon, transcript, 4), { outcome: "committed", epoch: 1, count: 4, chain: transcript.transcript.chain });
});

test("metadata stored before Workspaces went is read as a Mac sends it now (RFD0038)", () => {
  const stored = {
    name: "A chat", emoji: null, workspaceId: "7f1918d3-8b6d-4af4-a57e-7e6ae28e89e2", workspaceName: "Axo",
    hasAgent: true, createdAt: 1_700_000_000, lastMessageAt: null, archived: true,
  };
  const withGit = { ...stored, workspaceState: { path: "/Users/ada/src/axo", repoRoot: null, remote: null, branch: null, head: null, upstreamHead: null, dirty: [], dirtyMore: 0, at: 1 } };
  assert.equal(sessionMetadataSchema.parse(withoutWorkspace(withGit)).folderName, "axo", "named by the folder git saw");
  assert.equal(sessionMetadataSchema.parse(withoutWorkspace(stored)).folderName, null, "a folder nobody recorded is unnamed");
  const { workspaceId: _id, workspaceName: _name, ...rest } = stored;
  const current = { ...rest, folderName: "kept" };
  assert.deepEqual(withoutWorkspace(current), current, "metadata already in the new shape is left alone");
});

test("with R2 bound, appends and handshakes say how many records R2 gave back; without it they never do (RFD0044)", async (t) => {
  const { h, daemon, transcript, host, session } = await fixture(t, 3, ["SESSIONS"]);
  const sync = async (round: number) => (await call(daemon, "axo.host.sync", { hostId: host.hostId, hostGeneration: host.hostGeneration, round, sessions: [transcript.manifestRow()] }, hostSyncResultSchema)).sessions[0]!;
  await transcript.write(userMessage("four"));
  const committed = await append(daemon, transcript, 4);
  assert.deepEqual(committed, { outcome: "committed", epoch: 1, count: 4, chain: transcript.transcript.chain, stored: 0 }, "nothing is in R2 an hour before it is due");
  // Behind on R2, the row is read from the SessionDO, heads and all.
  const { heads: _, ...known } = (await sync(2)) as { heads: string[] };
  assert.deepEqual(known, { sessionId: transcript.sessionId, state: "known", epoch: 1, count: 4, chain: transcript.transcript.chain, stored: 0 });

  // Stored now instead of in an hour, as the HostDO's backfill asks.
  const namespace = (await h.mf.getDurableObjectNamespace("TEST_SESSION_HISTORY")) as unknown as { idFromName(name: string): unknown; get(id: unknown): { armStorage(b: unknown): Promise<unknown>; storage(b: unknown): Promise<{ stored: number }> } };
  const object = namespace.get(namespace.idFromName(`${session.accountId}:${host.hostId}:${transcript.sessionId}`));
  const binding = { accountId: session.accountId, hostId: host.hostId, sessionId: transcript.sessionId };
  await object.armStorage(binding);
  for (const deadline = Date.now() + 20_000; JSON.parse(JSON.stringify(await object.storage(binding))).stored !== 4;) {
    assert.ok(Date.now() < deadline, "stored in time");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  // The index was behind on R2, so the handshake asks the SessionDO; then the index answers alone.
  assert.equal((await sync(3) as { stored?: number }).stored, 4);
  assert.equal((await sync(4) as { stored?: number }).stored, 4);

  // A cut starts an epoch the index knows nothing of in R2: it says nothing, and a Mac keeps its file.
  const cut = await call(daemon, "axo.host.session.truncate", { sessionId: transcript.sessionId, round: 5, keep: 2, expectedChain: transcript.transcript.chainAt(2) }, truncateResultSchema);
  assert.equal(cut.outcome, "truncated");
  const after = await sync(6) as { stored?: number; count: number };
  assert.ok(after.stored === undefined || after.stored < 4, JSON.stringify(after));
});

/** The SessionDO behind a fixture's Session, as the HostDO names it. */
async function sessionObject(f: Fixture) {
  const namespace = (await f.h.mf.getDurableObjectNamespace("TEST_SESSION_HISTORY")) as unknown as {
    idFromName(name: string): unknown;
    get(id: unknown): { storage(b: unknown): Promise<unknown>; injectFaults?(faults: unknown): Promise<void> };
  };
  const object = namespace.get(namespace.idFromName(`${f.session.accountId}:${f.host.hostId}:${f.transcript.sessionId}`));
  const binding = { accountId: f.session.accountId, hostId: f.host.hostId, sessionId: f.transcript.sessionId };
  return {
    status: async () => JSON.parse(JSON.stringify(await object.storage(binding))) as { count: number; epoch: number; cutRecords: number },
    faults: (faults: unknown) => object.injectFaults!(faults),
  };
}

test("an old Mac's cut over the wire, with no R2 bound, keeps every record it deletes (RFD0044)", async (t) => {
  const f = await fixture(t, 5);
  // Exactly what an axod from before RFD0044 sends.
  const cut = await call(f.daemon, "axo.host.session.truncate", { sessionId: f.transcript.sessionId, round: 1, keep: 2, expectedChain: f.transcript.transcript.chainAt(2) }, truncateResultSchema);
  assert.deepEqual(cut, { round: 1, outcome: "truncated", epoch: 2, count: 2, chain: f.transcript.transcript.chainAt(2) }, "the answer is as it always was");
  const status = await (await sessionObject(f)).status();
  assert.deepEqual([status.epoch, status.count, status.cutRecords], [2, 2, 3]);
});

test("a cut past the limit of kept records fails the call, deletes nothing, and the Mac can sync again (RFD0044)", async (t) => {
  const f = await fixture(t, 5, [], resolve(root, "packages/axo-api-worker/tests/fixtures/faulty-segments.ts"));
  const object = await sessionObject(f);
  await object.faults({ cutLimit: 1 });
  const reply = await f.daemon.call("axo.host.session.truncate", { sessionId: f.transcript.sessionId, round: 1, keep: 2, expectedChain: f.transcript.transcript.chainAt(2) });
  assert.ok("error" in reply, `refused as an error, which axod retries after its handshake delay: ${JSON.stringify(reply)}`);
  const status = await object.status();
  assert.deepEqual([status.epoch, status.count, status.cutRecords], [1, 5, 0]);
  // The host is still served: its handshake answers, and appends go on.
  const known = await call(f.daemon, "axo.host.sync", { hostId: f.host.hostId, hostGeneration: f.host.hostGeneration, round: 2, sessions: [f.transcript.manifestRow()] }, hostSyncResultSchema);
  assert.equal((known.sessions[0] as { count: number }).count, 5);
  await f.transcript.write(userMessage("six"));
  assert.equal((await append(f.daemon, f.transcript, 6)).outcome, "committed");
});

const projects = (peer: Peer, request: unknown = { op: "list" }) => call(peer, PROJECTS_METHOD, request, projectSnapshotSchema);
const newProject = (sessions: ProjectRef[], revision = 0, name = "Spock") => ({
  op: "create", id: crypto.randomUUID(), name, icon: "orbit", instructions: "Run tests locally", pinned: true, sessions, revision,
});

const assistant = (peer: Peer, request: unknown = { op: "get" }) => call(peer, ASSISTANT_METHOD, request, assistantSnapshotSchema);

async function createCloudSession(peer: Peer, accountId: string): Promise<ProjectRef> {
  const hostId = await cloudHostId(accountId);
  const result = await call<{ session: { sessionId: string } }>(peer, "axo.client.command", {
    hostId, method: "axo.remote.session.create", params: { target: { hostId, hostGeneration: hostId }, agent: "pi" },
  });
  return { hostId, sessionId: result.session.sessionId };
}

async function closeCloudSession(peer: Peer, ref: ProjectRef) {
  await call(peer, "axo.client.command", { hostId: ref.hostId, method: "axo.remote.session.close",
    params: { target: { hostId: ref.hostId, hostGeneration: ref.hostId }, sessionId: ref.sessionId } });
}

async function contextHop(daemon: Peer) {
  const { method, id, params } = await daemon.next() as { method: string; id: string; params: Record<string, unknown> };
  assert.equal(method, "axo.remote.session.context");
  return { id, params, accept: () => daemon.send({ jsonrpc: "2.0", id, result: { applied: true, revision: params.revision } }) };
}

test("project context follows a queued prompt through promotion, preserves receipts and clears on removal", async t => {
  const { web, daemon, scope, enqueue, status, accept } = await queueFixture(t);
  const inspect = (commandId?: string) => call(web, SESSION_CONTEXT_METHOD, { ...scope, commandId }, sessionContextSnapshotSchema);
  assert.deepEqual(await inspect(), { current: { revision: 0, role: "none" }, supplied: null });
  assert.ok("error" in await web.call(SESSION_CONTEXT_METHOD, { ...scope, role: "assistant" }));
  assert.ok("error" in await web.call("axo.client.command", { hostId: scope.hostId, method: "axo.remote.session.context", params: scope }));
  const project = newProject([scope]);
  await projects(web, project);
  const first = await inspect();
  assert.equal(first.current.role, "member");
  assert.equal(first.supplied, null);
  const id = crypto.randomUUID();
  await enqueue(web, 0, id, "Just my text");
  await status("ready");
  const stale = await contextHop(daemon);
  assert.equal(stale.params.role, "member");
  await projects(web, { op: "promote", id: project.id, revision: 1, sessions: [scope] });
  stale.accept();
  const next = await contextHop(daemon);
  assert.equal(next.params.role, "coordinator");
  assert.equal(next.params.instructions, project.instructions);
  assert.equal(next.params.projectId, project.id);
  assert.equal(next.params.projectName, project.name);
  next.accept();
  await accept(daemon.next(), id, "Just my text");
  const sent = await inspect(id);
  assert.deepEqual(sent.current, sent.supplied);
  assert.equal((await inspect(crypto.randomUUID())).supplied, null);
  await projects(web, { op: "update", id: project.id, revision: 2, instructions: "Run the browser suite" });
  assert.deepEqual((await inspect(id)).supplied, sent.current);
  assert.notDeepEqual((await inspect()).current, sent.current);
  await projects(web, { op: "move", id: null, revision: 3, sessions: [scope] });
  const target = next.params.target;
  const callPrompt = web.call("axo.client.command", { hostId: scope.hostId, method: "axo.remote.session.prompt",
    params: { target, sessionId: scope.sessionId, text: "Continue" } });
  const clear = await contextHop(daemon);
  assert.deepEqual(clear.params, { target, sessionId: scope.sessionId, role: "none", revision: (await inspect()).current.revision });
  clear.accept();
  const prompt = await daemon.next() as { id: string; method: string };
  assert.equal(prompt.method, "axo.remote.session.prompt");
  daemon.send({ jsonrpc: "2.0", id: prompt.id, result: { accepted: true } });
  assert.ok("result" in await callPrompt);
  assert.equal((await inspect()).supplied?.role, "none");
  assert.deepEqual((await inspect(id)).supplied, sent.current);
});

test("re-pairing the same computer replays its assignments without losing past receipts", async t => {
  const { h, session, web, daemon, scope, enqueue, status, accept } = await queueFixture(t);
  await projects(web, newProject([scope]));
  const commandId = crypto.randomUUID();
  await enqueue(web, 0, commandId, "Check");
  await status("ready");
  const initial = await contextHop(daemon);
  initial.accept();
  await accept(daemon.next(), commandId, "Check");
  const host = await pairHost(h, session, "Re-paired Mac", scope.hostId);
  const next = await connectHost(h, session, host);
  t.after(() => next.close());
  const read = (commandId?: string) => call(web, SESSION_CONTEXT_METHOD, { ...scope, commandId }, sessionContextSnapshotSchema);
  assert.equal((await read()).supplied, null);
  assert.equal((await read(commandId)).supplied?.revision, initial.params.revision);
  next.send({ jsonrpc: "2.0", method: "axo.host.context.ready", params: {} });
  const replay = await contextHop(next);
  assert.deepEqual(replay.params, { ...initial.params, target: { hostId: host.hostId, hostGeneration: host.hostGeneration } });
  replay.accept();
});

test("retrying a command across two assignments does not attribute the wrong instructions", async t => {
  const { web, daemon, scope, enqueue, status, accept } = await queueFixture(t);
  const project = newProject([scope]);
  await projects(web, project);
  const commandId = crypto.randomUUID();
  await enqueue(web, 0, commandId, "Check");
  await status("ready");
  const initial = await contextHop(daemon);
  initial.accept();
  await accept(daemon.next(), commandId, "Check");
  await projects(web, { op: "update", id: project.id, revision: 1, instructions: "Changed" });
  const retry = web.call("axo.client.command", { hostId: scope.hostId, method: "axo.remote.session.prompt",
    params: { target: initial.params.target, sessionId: scope.sessionId, text: "Check", commandId } });
  (await contextHop(daemon)).accept();
  await accept(daemon.next(), commandId, "Check");
  assert.ok("result" in await retry);
  const state = await call(web, SESSION_CONTEXT_METHOD, { ...scope, commandId }, sessionContextSnapshotSchema);
  assert.equal(state.supplied, null);
});

test("a Mac cannot become the account assistant or receive a prefixed assistant prompt", async t => {
  const { web, daemon, scope, enqueue, status, accept } = await queueFixture(t);
  const token = crypto.randomUUID();
  await assistant(web, { op: "claim", token });
  assert.ok("error" in await web.call(ASSISTANT_METHOD, { op: "bind", token, ...scope }));
  const id = crypto.randomUUID();
  await enqueue(web, 0, id, "Hello");
  await status("ready");
  // No assistant context hop and no system-instruction prefix reaches the Mac.
  await accept(daemon.next(), id, "Hello");
  const state = await call(web, SESSION_CONTEXT_METHOD, scope, sessionContextSnapshotSchema);
  assert.equal(state.current.role, "none");
});

test("assistant reserves one cloud session across both protocols and cannot be filed in a project", async t => {
  const { h, session, web, scope: mac } = await queueFixture(t);
  const scope = await createCloudSession(web, session.accountId);
  const clientId = "tab-" + crypto.randomUUID();
  const other = await Peer.connectClient(h.url, clientId, session.headers);
  t.after(() => other.close());
  await call(other, "axo.client.hello", { protocolVersion: 3, clientId });
  const empty = { session: null, claimed: false };
  assert.deepEqual(await assistant(other), empty);
  assert.deepEqual(await assistant(web), empty);
  assert.ok("error" in await web.call(ASSISTANT_METHOD, { op: "get", token: "invalid" }));
  const attempts = [web, other].map(peer => ({ peer, token: crypto.randomUUID() }));
  const replies = await Promise.all(attempts.map(({ peer, token }) => peer.call(ASSISTANT_METHOD, { op: "claim", token })));
  const winner = replies.findIndex(reply => "result" in reply);
  assert.ok(winner >= 0);
  const { peer, token } = attempts[winner]!;
  const loser = attempts[1 - winner]!;
  const denied = replies[1 - winner]!;
  assert.ok("error" in denied && denied.error.code === ASSISTANT_CONFLICT);
  const bind = { op: "bind", token, ...scope };
  assert.deepEqual(await assistant(loser.peer, { op: "release", token: loser.token }), empty);
  assert.deepEqual(await assistant(peer, { op: "claim", token }), { ...empty, claimed: true });
  assert.ok("error" in await loser.peer.call(ASSISTANT_METHOD, { ...bind, token: loser.token }));
  assert.ok("error" in await peer.call(ASSISTANT_METHOD, { ...bind, ...mac }), "even a synced Mac session cannot become the cloud assistant");
  assert.ok("error" in await peer.call(ASSISTANT_METHOD, { ...bind, hostId: crypto.randomUUID() }));
  const pending = await peer.call(ASSISTANT_METHOD, { ...bind, sessionId: crypto.randomUUID() });
  assert.ok("error" in pending && pending.error.code === ASSISTANT_SESSION_PENDING);
  const bound = { session: scope, claimed: false };
  assert.deepEqual(await assistant(peer, bind), bound);
  assert.deepEqual(await until(loser.peer, ASSISTANT_CHANGED), {});
  assert.deepEqual(await assistant(peer, bind), bound);
  assert.deepEqual(await assistant(peer, { op: "release", token }), bound);
  assert.deepEqual(await assistant(loser.peer, { op: "claim", token: loser.token }), bound);
  assert.ok("error" in await peer.call(PROJECTS_METHOD, newProject([scope])));
  const create = newProject([]);
  await projects(web, create);
  for (const op of ["move", "promote", "coordinate"])
    assert.ok("error" in await peer.call(PROJECTS_METHOD, { op, revision: 1, id: create.id, sessions: [scope] }));
  assert.equal((await projects(web)).revision, 1);
});

test("assistant binding requires an unexpired reservation and survives restart until cloud session archive", async t => {
  const { h, session, web } = await queueFixture(t);
  const scope = await createCloudSession(web, session.accountId);
  const token = crypto.randomUUID();
  const bind = { op: "bind", token, ...scope };
  await assistant(web, { op: "claim", token });
  await h.restart(() => { objectRows(h, "AxoAccountDirectory", "UPDATE account_assistant SET expires=0", true); });
  const { client } = await connectClient(h, session);
  assert.ok("error" in await client.call(ASSISTANT_METHOD, bind));
  const fresh = crypto.randomUUID();
  assert.equal((await assistant(client, { op: "claim", token: fresh })).claimed, true);
  assert.deepEqual((await assistant(client, { ...bind, token: fresh })).session, scope);
  client.close();
  await h.restart();
  const { client: resumed } = await connectClient(h, session);
  t.after(() => resumed.close());
  assert.deepEqual((await assistant(resumed, { op: "claim", token })).session, scope);
  await closeCloudSession(resumed, scope);
  // Reading the binding retires the archived cloud assistant without revoking the virtual host.
  assert.equal((await assistant(resumed)).session, null);
  assert.deepEqual(await until(resumed, ASSISTANT_CHANGED), {});
  assert.equal((await assistant(resumed)).session, null);
  assert.equal((await assistant(resumed, { op: "claim", token })).claimed, true);
  assert.ok("error" in await resumed.call(ASSISTANT_METHOD, bind));
});

test("assistant rejects a cloud project member and lets another tab recover after release or archive", async t => {
  const { web, phone, session } = await queueFixture(t);
  const scope = await createCloudSession(web, session.accountId);
  const token = crypto.randomUUID();
  await assistant(web, { op: "claim", token });
  await projects(web, newProject([scope]));
  assert.ok("error" in await web.call(ASSISTANT_METHOD, { op: "bind", token, ...scope }));
  await assistant(web, { op: "release", token });
  const other = crypto.randomUUID();
  assert.equal((await assistant(phone, { op: "claim", token: other })).claimed, true);
  await projects(web, { op: "move", id: null, revision: 1, sessions: [scope] });
  await assistant(phone, { op: "bind", token: other, ...scope });
  await closeCloudSession(phone, scope);
  assert.equal((await assistant(web)).session, null);
  assert.equal((await assistant(web, { op: "claim", token })).claimed, true);
  assert.ok("error" in await web.call(ASSISTANT_METHOD, { op: "bind", token, ...scope }));
});

test("assistant accepts a cloud create immediately and retains it when every physical host is offline", async t => {
  const { h, session, daemon } = await fixture(t);
  const { client } = await connectClient(h, session);
  const ref = await createCloudSession(client, session.accountId);
  const token = crypto.randomUUID();
  await assistant(client, { op: "claim", token });
  daemon.close();
  assert.deepEqual((await assistant(client, { op: "bind", token, ...ref })).session, ref);
  client.close();
  await h.restart();
  const { client: resumed } = await connectClient(h, session);
  t.after(() => resumed.close());
  assert.deepEqual(await assistant(resumed, { op: "bind", token, ...ref }), { session: ref, claimed: false });
  assert.deepEqual(await assistant(resumed, { op: "claim", token: crypto.randomUUID() }), { session: ref, claimed: false });
});

test("project model settings are independent, revisioned, and invisible to v1–3 clients", async t => {
  const { h, session } = await fixture(t);
  const clientId = "tab-" + crypto.randomUUID();
  const web = await Peer.connectClient(h.url, clientId, session.headers);
  t.after(() => web.close());
  await call(web, "axo.client.hello", { protocolVersion: 3, clientId });
  const coordinatorModel = { agent: "codex", model: { provider: "openai", id: "reasoner" }, thinkingLevel: "high" };
  const sessionModel = { agent: "pi", model: { provider: "local", id: "small" } };
  const create = { ...newProject([]), coordinatorModel, sessionModel, symbol: "rocket" };
  const update = { op: "update", id: create.id };
  const first = await projects(web, create);
  assert.deepEqual(first.projects[0]?.coordinatorModel, coordinatorModel);
  assert.deepEqual(first.projects[0]?.sessionModel, sessionModel);
  for (const method of [LEGACY_PROJECTS_METHOD, PROJECTS_V2_METHOD, PROJECTS_V3_METHOD]) {
    const old = await call(web, method, { op: "list" }, projectSnapshotSchema);
    assert.equal(old.projects[0]?.coordinatorModel, undefined);
    assert.equal(old.projects[0]?.sessionModel, undefined);
    assert.equal(old.projects[0]?.symbol, method === PROJECTS_V3_METHOD ? "rocket" : undefined);
    assert.ok("error" in await web.call(method, { ...update, revision: 1, sessionModel: null }));
  }
  for (const choice of [{ agent: "pi", thinkingLevel: "low" }, { ...sessionModel, agent: "claude-code" },
    { agent: "codex", model: { id: "missing-provider" } }]) {
    assert.ok("error" in await web.call(PROJECTS_METHOD, { ...update, revision: 1, coordinatorModel: choice }));
  }
  await call(web, PROJECTS_V3_METHOD, { ...update, revision: 1, name: "Renamed" }, projectSnapshotSchema);
  const changed = await projects(web, { ...update, revision: 2, coordinatorModel: null });
  assert.equal(changed.projects[0]?.coordinatorModel, undefined);
  assert.deepEqual(changed.projects[0]?.sessionModel, sessionModel);
  const newer = await projects(web, { ...update, revision: 3, coordinatorModel: { agent: "opencode" } });
  assert.deepEqual(newer.projects[0]?.coordinatorModel, { agent: "opencode" });
  assert.deepEqual(newer.projects[0]?.sessionModel, sessionModel);
  const [row] = objectRows<{ metadata: string }>(h, "AxoAccountDirectory", "SELECT metadata FROM projects");
  assert.ok(!("sessionModel" in JSON.parse(row.metadata)) && !("coordinatorModel" in JSON.parse(row.metadata)));
});

test("project symbols survive edits and stay out of older replies and project metadata", async t => {
  const { h, session, host, transcript } = await fixture(t);
  const clientId = "tab-" + crypto.randomUUID();
  const web = await Peer.connectClient(h.url, clientId, session.headers);
  t.after(() => web.close());
  await call(web, "axo.client.hello", { protocolVersion: 3, clientId });
  const create = { ...newProject([]), symbol: "database" };
  const { id } = create;
  const update = { op: "update", id };
  const older = (method: string, params: unknown) => call(web, method, params, projectSnapshotSchema);

  for (const method of [LEGACY_PROJECTS_METHOD, PROJECTS_V2_METHOD]) {
    const rejected = await web.call(method, create);
    assert.ok("error" in rejected && rejected.error.code === -32602);
  }
  const created = await projects(web, create);
  assert.equal(created.projects[0]?.symbol, "database");
  for (const method of [LEGACY_PROJECTS_METHOD, PROJECTS_V2_METHOD]) {
    const rejected = await web.call(method, { ...update, revision: 1, symbol: null });
    assert.ok("error" in rejected && rejected.error.code === -32602);
  }
  for (const symbol of ["unknown icon", "🚀🚀"]) {
    const rejected = await web.call(PROJECTS_METHOD, { ...update, revision: 1, symbol });
    assert.ok("error" in rejected && rejected.error.code === -32602);
  }

  const scope = { hostId: host.hostId, sessionId: transcript.sessionId };
  const v2 = await older(PROJECTS_V2_METHOD, { op: "coordinate", id, sessions: [scope], revision: 1 });
  assert.deepEqual(v2.projects[0]?.coordinator, scope);
  assert.equal(v2.projects[0]?.symbol, undefined);
  const v1 = await older(LEGACY_PROJECTS_METHOD, { ...update, revision: 2, name: "Renamed", icon: create.icon });
  assert.equal(v1.projects[0]?.icon, create.icon);
  assert.equal(v1.projects[0]?.symbol, undefined);
  assert.equal(v1.projects[0]?.coordinator, undefined);
  assert.equal((await projects(web)).projects[0]?.symbol, "database");

  const changed = await projects(web, { ...update, revision: 3, icon: "cube", symbol: "👩🏽‍💻" });
  assert.equal(changed.projects[0]?.symbol, "👩🏽‍💻");
  const [row] = objectRows<{ metadata: string }>(h, "AxoAccountDirectory", "SELECT metadata FROM projects");
  assert.ok(!("symbol" in JSON.parse(row.metadata)), "a rolled-back worker can return metadata verbatim");
  const unpinned = await projects(web, { ...update, revision: 4, pinned: false });
  assert.equal(unpinned.projects[0]?.symbol, "👩🏽‍💻");
  const cleared = await projects(web, { ...update, revision: 5, symbol: null });
  assert.equal(cleared.projects[0]?.symbol, undefined);
  assert.equal(cleared.projects[0]?.icon, "cube");
  const restored = await projects(web, { ...update, revision: 6, symbol: "star" });
  assert.equal(restored.projects[0]?.symbol, "star");
  const fallback = await older(PROJECTS_V2_METHOD, { ...update, revision: 7, icon: "cloud" });
  assert.equal(fallback.projects[0]?.icon, "cloud");
  assert.deepEqual(await projects(web), fallback, "changing the fallback in an older tab clears the symbol");
});

test("project usage counts shared history once for siblings, nested forks and replaced parents", () => {
  const entry = (id: string): BranchEntry => ({ hostId: "host", sessionId: id, name: id, branchId: id, createdAt: 1 });
  const parent = { ...entry("A"), keep: 4, version: "edit" as const };
  const fork = (id: string, sessionId: string, cursor: number) => ({ ...entry(id), parent: { hostId: "host", sessionId, cursor } });
  const first = fork("B", "A", 12), second = fork("C", "A", 8), third = fork("D", "C", 14);
  const edited = { ...entry("E"), branchId: "A" };
  const entries = [parent, first, second, third, edited];
  const offsets = (ids: string) => {
    const shared = sharedPrefixes(entries, ref => ids.includes(ref.sessionId));
    return entries.map(row => shared.get(usageKey(row)) ?? 0);
  };
  assert.deepEqual(offsets("BCDE"), [0, 4, 8, 14, 0]);
  assert.deepEqual(offsets("BCD"), [0, 0, 8, 14, 0]);
  assert.deepEqual(offsets("BD"), [0, 0, 0, 8, 0]);
  assert.deepEqual(offsets("D"), [0, 0, 0, 0, 0]);
});

test("project usage reads only current project members on both account protocols without opening sessions", async t => {
  const { h, host, transcript, session, daemon } = await fixture(t);
  const { client } = await connectClient(h, session);
  t.after(() => client.close());
  const ref = { hostId: host.hostId, sessionId: transcript.sessionId };
  const create = newProject([ref]);
  await projects(client, create);
  const request = { id: create.id, revision: 1, sessions: [ref] };
  const read = (peer: Peer) => call(peer, PROJECT_USAGE_METHOD, request, projectUsageResultSchema);
  assert.equal((await read(client)).rows[0]?.usage?.messages, 3);
  const clientId = "tab-" + crypto.randomUUID();
  const second = await Peer.connectClient(h.url, clientId, session.headers);
  t.after(() => second.close());
  await call(second, "axo.client.hello", { protocolVersion: 3, clientId });
  await transcript.write({ type: "message", message: { role: "assistant",
    content: [{ type: "toolCall", id: "call-1", name: "read", arguments: {} }],
    usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, totalTokens: 10, cost: { total: 0.012 } } } });
  await append(daemon, transcript, 4);
  daemon.close();
  await daemon.closed;
  assert.deepEqual(await read(second), { revision: 1, rows: [{ ...ref, inherited: 0, usage: {
    head: 4, through: 4, messages: 4, assistantMessages: 1, toolCalls: 1, meteredMessages: 1, pricedMessages: 1,
    input: 1, output: 2, cacheRead: 3, cacheWrite: 4, totalTokens: 10, costUSD: 0.012,
  } }] });
  assert.deepEqual(await read(client), await read(second));
  const callUsage = (overrides: object) => second.call(PROJECT_USAGE_METHOD, { ...request, ...overrides });
  assert.ok("error" in await callUsage({ id: crypto.randomUUID() }));
  assert.ok("error" in await callUsage({ sessions: [ref, { ...ref, sessionId: crypto.randomUUID() }] }));
  assert.ok("error" in await callUsage({ sessions: [ref, ref] }));
  assert.ok("error" in await callUsage({ sessions: Array.from({ length: 9 }, () => ({ ...ref, sessionId: crypto.randomUUID() })) }));
  await projects(client, { op: "move", id: null, sessions: [ref], revision: 1 });
  const stale = await callUsage({});
  assert.ok("error" in stale && stale.error.code === PROJECT_CONFLICT);
  assert.ok("error" in await callUsage({ revision: 2 }));
});

test("coordinator reservation is exclusive across clients, scoped and compatible with old tabs", async t => {
  const { web, scope, phone } = await queueFixture(t);
  const create = newProject([]);
  await projects(web, create);
  const elect = { op: "coordinate", revision: 1, id: create.id, sessions: [scope] };
  const results = await Promise.all([web.call(PROJECTS_METHOD, elect), phone.call(PROJECTS_METHOD, elect)]);
  assert.equal(results.filter(r => "error" in r).length, 1);
  const chosen = (await projects(phone)).projects[0]!;
  assert.deepEqual(chosen.coordinator, scope);
  assert.deepEqual(chosen.sessions, [scope]);
  assert.ok("error" in await web.call(PROJECTS_METHOD, { ...elect, revision: 2 }));
  const legacy = await call(phone, "axo.client.projects", { op: "list" }, projectSnapshotSchema);
  assert.equal(legacy.projects[0]?.coordinator, undefined);
  const moved = await projects(web, { op: "move", id: null, sessions: [scope], revision: 2 });
  assert.equal(moved.projects[0]?.coordinator, undefined);
  assert.deepEqual(moved.projects[0]?.sessions, []);
});

test("promotion changes just the coordinator across machines, atomically and only for current members", async t => {
  const { h, session, transcript, web, phone, scope } = await queueFixture(t);
  // Session IDs alone are ambiguous, even within one account.
  const other = await pairHost(h, session, "Laptop");
  const laptop = await connectHost(h, session, other);
  t.after(() => laptop.close());
  const sync = (round: number, archived: boolean) => call(laptop, "axo.host.sync", {
    hostId: other.hostId, hostGeneration: other.hostGeneration, round, sessions: [transcript.manifestRow(round, { archived })],
  }, hostSyncResultSchema);
  await sync(1, false);
  const target = { ...scope, hostId: other.hostId };
  const create = newProject([scope]);
  const { id } = create;
  const promote = { op: "promote", id, revision: 1, sessions: [target] };
  await projects(web, create);
  assert.ok("error" in await web.call(PROJECTS_METHOD, promote), "cannot add an unfiled session by promoting it");
  const first = await projects(phone, { ...promote, sessions: [scope] });
  assert.deepEqual(first.projects[0]?.coordinator, scope, "a member can fill an empty role");
  const second = newProject([target], 2, "Another");
  await projects(web, second);
  assert.ok("error" in await web.call(PROJECTS_METHOD, { ...promote, revision: 3 }), "cannot take another project's member");
  const moved = await projects(web, { op: "move", id, revision: 3, sessions: [target] });
  const change = { ...promote, revision: 4 };
  assert.ok("error" in await web.call("axo.client.projects", change));
  for (const sessions of [[], [scope, target]]) assert.ok("error" in await web.call(PROJECTS_METHOD, { ...change, sessions }));
  await sync(2, true);
  assert.ok("error" in await web.call(PROJECTS_METHOD, change), "cannot promote an archived session");
  await sync(3, false);
  laptop.close();
  await laptop.closed;
  assert.deepEqual(await projects(phone), moved);
  const race = await Promise.all([web.call(PROJECTS_METHOD, change), phone.call(PROJECTS_METHOD, change)]);
  assert.equal(race.filter(r => "result" in r).length, 1);
  assert.ok(race.some(r => "error" in r && r.error.code === PROJECT_CONFLICT));
  const now = await projects(phone);
  assert.deepEqual(now, { revision: 5, projects: moved.projects.map(p => p.id === id ? { ...p, coordinator: target } : p) });
  const archived = await projects(web, { op: "update", id, archived: true, revision: 5 });
  assert.ok("error" in await phone.call(PROJECTS_METHOD, { ...change, revision: 6, sessions: [scope] }));
  assert.deepEqual(await projects(web), archived);
});

test("projects are shared across a person's tabs, distinguish hosts offline and reject stale bulk moves", async t => {
  const { h, host, transcript, session } = await fixture(t);
  const other = await pairHost(h, session, "Laptop");
  const daemon = await connectHost(h, session, other);
  t.after(() => daemon.close());
  await call(daemon, "axo.host.sync", { hostId: other.hostId, hostGeneration: other.hostGeneration, round: 1,
    sessions: [transcript.manifestRow()] });
  daemon.close();
  await daemon.closed;
  const { client: first } = await connectClient(h, session);
  t.after(() => first.close());
  const clientId = "tab-" + crypto.randomUUID();
  const second = await Peer.connectClient(h.url, clientId, session.headers);
  t.after(() => second.close());
  await call(second, "axo.client.hello", { protocolVersion: 3, clientId });
  assert.deepEqual(await projects(second), { revision: 0, projects: [] });

  const desktop = { hostId: host.hostId, sessionId: transcript.sessionId };
  const laptop = { ...desktop, hostId: other.hostId };
  const create = newProject([desktop, laptop]);
  const seen = await projects(first, create);
  assert.equal(seen.revision, 1);
  assert.deepEqual(seen.projects[0]?.sessions, [desktop, laptop]);
  assert.deepEqual(await until(second, PROJECTS_CHANGED), { revision: 1 });
  assert.deepEqual(await projects(second), seen);
  const stale = await first.call(PROJECTS_METHOD, newProject([desktop], 0, "Another"));
  assert.ok("error" in stale && stale.error.code === PROJECT_CONFLICT);
  assert.ok("error" in await first.call(PROJECTS_METHOD, newProject([], 1, " spock ")));
  const pending = await first.call(PROJECTS_METHOD, newProject([desktop, { ...desktop, sessionId: crypto.randomUUID() }], 1, "Other"));
  assert.ok("error" in pending && pending.error.code === PROJECT_SESSION_PENDING);
  assert.deepEqual(await projects(second), seen, "no partial reassignment");
  const { client: stranger } = await connectClient(h, await signIn(h));
  t.after(() => stranger.close());
  assert.deepEqual(await projects(stranger), { revision: 0, projects: [] });
  assert.ok("error" in await stranger.call(PROJECTS_METHOD, create));

  const next = newProject([laptop], 1, "Kondis");
  const reassigned = await projects(second, next);
  assert.deepEqual(reassigned.projects.map(p => p.sessions), [[laptop], [desktop]]);
  const archived = await projects(first, { op: "update", id: next.id, revision: 2, name: "Kondis DST", archived: true, pinned: false });
  assert.deepEqual(archived.projects[0], { ...reassigned.projects[0], name: "Kondis DST", pinned: false, archived: true });
  const move = { op: "move", revision: 3, id: next.id, sessions: [desktop] };
  assert.ok("error" in await first.call(PROJECTS_METHOD, move), "cannot file into an archive");
  await projects(first, { op: "update", revision: 3, id: next.id, archived: false });
  const moved = await projects(first, { ...move, revision: 4 });
  assert.deepEqual(moved.projects.map(p => p.sessions), [[laptop, desktop], []]);
  const detached = await projects(second, { op: "move", revision: 5, id: null, sessions: [laptop, desktop] });
  assert.deepEqual(detached.projects.map(p => p.sessions), [[], []]);
  const { client: fresh } = await connectClient(h, session);
  t.after(() => fresh.close());
  assert.deepEqual(await projects(fresh), detached);
});

test("a thousand offline sessions can be filed in one request and survive a worker restart", async t => {
  const { h, host, session } = await fixture(t);
  // Populate just the host's durable index. Projects must never read a thousand transcripts.
  const refs = Array.from({ length: 1000 }, () => ({ hostId: host.hostId, sessionId: crypto.randomUUID() }));
  await h.restart(() => {
    const ids = JSON.stringify(refs.map(ref => ref.sessionId));
    objectRows(h, "AxoHostDO", `INSERT INTO session_index(session_id,metadata_json,metadata_version)
      SELECT value,(SELECT metadata_json FROM session_index LIMIT 1),1 FROM json_each('${ids}')`, true);
  });
  const { client } = await connectClient(h, session);
  const create = newProject(refs);
  const snapshot = await projects(client, create);
  assert.deepEqual(snapshot.projects[0]?.sessions, refs);
  client.close();
  await h.restart();
  const { client: resumed } = await connectClient(h, session);
  t.after(() => resumed.close());
  assert.deepEqual(await projects(resumed), snapshot);
  const revoked = await fetch(new URL(`api/v1/account/hosts/${host.hostId}/revoke`, h.url), { method: "POST", headers: session.headers });
  assert.equal(revoked.status, 204);
  assert.deepEqual((await projects(resumed)).projects[0]?.sessions, []);
  assert.ok("error" in await resumed.call(PROJECTS_METHOD, { op: "move", id: create.id, sessions: refs, revision: 2 }));
});

test("a host-confirmed new session can enter a project before the first prompt or manifest", async t => {
  const { h, session, host, daemon } = await fixture(t);
  const { client } = await connectClient(h, session);
  t.after(() => client.close());
  const { hostId, hostGeneration } = host;
  const ref = { hostId, sessionId: crypto.randomUUID() };
  const request = newProject([ref]);
  assert.ok("error" in await client.call(PROJECTS_METHOD, request));
  daemon.answer("axo.remote.session.create", () => ({ session: { ...ref, shells: [], layout: null, updatedAt: new Date().toISOString() } }));
  await call(client, "axo.client.command", { hostId, method: "axo.remote.session.create", params: { target: { hostId, hostGeneration } } });
  assert.deepEqual((await projects(client, request)).projects[0]?.sessions, [ref]);
});

const branches = "axo.client.branches";
async function branchReply(daemon: Peer, hostId: string, keep: number, sessionId = crypto.randomUUID()) {
  const { method, id, params } = await daemon.next() as { method: string; id: string; params: Record<string, unknown> };
  assert.equal(method, "axo.remote.session.branch");
  daemon.send({ jsonrpc: "2.0", id, result: { session: { hostId, sessionId, status: "ready", name: params.name ?? "Copy",
    shells: [], layout: null, updatedAt: new Date().toISOString() }, keep } });
  return { params, sessionId };
}

test("the cloud assistant remains bound while an unrelated Mac session forks and backtracks", async t => {
  const { web, phone, scope, transcript, status, daemon, session } = await queueFixture(t);
  const cloud = await createCloudSession(web, session.accountId);
  const token = crypto.randomUUID();
  await assistant(phone);
  await assistant(web, { op: "claim", token });
  await assistant(web, { op: "bind", token, ...cloud });
  await until(phone, ASSISTANT_CHANGED);
  await status("ready", web);
  const at = { cursor: 2, hash: transcript.records(2)[0]!.hash };
  const point = { ...scope, at, epoch: 1, head: 3 };
  const fork = call(web, branches, { ...point, op: "fork", revision: 0, requestId: crypto.randomUUID() }, branchSnapshotSchema);
  await branchReply(daemon, scope.hostId, 2);
  await fork;
  assert.deepEqual((await assistant(phone)).session, cloud);
  const backtrack = call(web, branches, { ...point, op: "backtrack", revision: 1, requestId: crypto.randomUUID() }, branchSnapshotSchema);
  await branchReply(daemon, scope.hostId, 2);
  assert.notDeepEqual((await backtrack).opened, cloud);
  assert.deepEqual((await assistant(phone)).session, cloud);
});

test("branch at a verified record, retry after a lost acknowledgement and follow the fork across hosts", async t => {
  const { h, session, web, scope, transcript, phone } = await queueFixture(t);
  const second = await pairHost(h, session);
  const remote = await connectHost(h, session, second);
  t.after(() => remote.close());
  const list = { op: "list", ...scope };
  await projects(web, newProject([scope]));
  assert.deepEqual(await call(web, branches, list), { revision: 0, entries: [] });
  await call(phone, "axo.client.session.open", scope);
  const at = { cursor: 2, hash: transcript.records(2)[0]!.hash };
  const input = { ...scope, op: "fork", name: "Alternate", destinationHostId: second.hostId,
    epoch: 1, head: 3, at, requestId: crypto.randomUUID(), revision: 0 };
  for (const invalid of [{ destinationHostId: crypto.randomUUID() }, { epoch: 2 }, { at: { ...at, cursor: 1 } }, { head: 1 }])
    assert.ok("error" in await web.call(branches, { ...input, ...invalid }));
  const pending = call(web, branches, input, branchSnapshotSchema);
  const { sessionId, params } = await branchReply(remote, second.hostId, 2);
  assert.deepEqual(params, { target: { hostId: second.hostId, hostGeneration: second.hostGeneration },
    sessionId: scope.sessionId, sourceHostId: scope.hostId, epoch: 1, head: 3, before: false, ...at, name: input.name, requestId: input.requestId });
  const fork = await pending;
  assert.deepEqual(fork.opened, { hostId: second.hostId, sessionId });
  assert.deepEqual(fork.entries[1]!.parent, { ...scope, cursor: 2 });
  assert.equal(fork.revision, 1);
  assert.deepEqual(await until(phone, branches + ".changed"), scope);
  assert.deepEqual(await call(phone, branches, input), fork);
  const directory = await projects(phone);
  assert.deepEqual(directory.projects[0]?.sessions, [scope, fork.opened]);
  assert.equal(directory.revision, 2, "a retried branch inherits membership once");
  assert.ok("error" in await phone.call(branches, { ...input, name: "Conflicting reuse" }));
  assert.ok("error" in await phone.call(branches, { ...input, requestId: crypto.randomUUID() }));
  const copy = await FakeTranscript.create(sessionId);
  await call(remote, "axo.host.sync", { hostId: second.hostId, hostGeneration: second.hostGeneration, round: 1, sessions: [copy.manifestRow()] });
  await copy.write(userMessage("line 1"), userMessage("line 2"), userMessage("new on branch"));
  await append(remote, copy, 1, 1, true);
  const usage = await call(phone, PROJECT_USAGE_METHOD, {
    id: directory.projects[0]!.id, sessions: [fork.opened], revision: 2,
  }, projectUsageResultSchema);
  assert.equal(usage.rows[0]?.inherited, 2, "deduplicates even with the parent in a different batch");
  assert.equal(usage.rows[0]?.usage?.messages, 1);
  const fromCopy = await call(phone, branches, { ...fork.opened, op: "list" }, branchSnapshotSchema);
  assert.deepEqual(fromCopy.entries, fork.entries);
});

test("edit branches before the first user message, protects the prior session, sends once and restores its verified tip", async t => {
  const { h, session, web, phone, daemon, transcript, scope, status } = await queueFixture(t);
  const project = newProject([scope]);
  await projects(web, project);
  await projects(phone, { op: "coordinate", id: project.id, sessions: [scope], revision: 1 });
  const edit = { ...scope, op: "edit", text: "replacement", revision: 0, epoch: 1, head: 3,
    requestId: crypto.randomUUID(), at: { cursor: 1, hash: transcript.records(1)[0]!.hash } };
  assert.ok("error" in await web.call(branches, edit), "editing during work is refused");
  await status("ready", web);
  const pending = call(web, branches, edit, branchSnapshotSchema);
  const { params, sessionId } = await branchReply(daemon, scope.hostId, 0);
  assert.equal(params.before, true);
  assert.equal(params.expectedHead, 3);
  const assignment = await contextHop(daemon);
  assert.equal(assignment.params.sessionId, sessionId);
  assert.equal(assignment.params.role, "coordinator");
  assignment.accept();
  const prompt = await daemon.next() as { method: string; id: string; params: Record<string, unknown> };
  assert.equal(prompt.method, "axo.remote.session.prompt");
  assert.equal(prompt.params.commandId, edit.requestId);
  assert.equal(prompt.params.sessionId, sessionId);
  assert.equal(prompt.params.text, edit.text);
  daemon.send({ jsonrpc: "2.0", id: prompt.id, result: { accepted: true } });
  const snapshot = await pending;
  assert.equal(snapshot.entries[0]?.version, "edit");
  assert.equal(snapshot.entries[0]?.keep, 0);
  assert.equal(snapshot.entries[1]?.branchId, scope.sessionId);
  assert.deepEqual(await call(phone, branches, edit), snapshot);
  assert.deepEqual((await projects(web)).projects[0]?.sessions, [snapshot.opened]);
  assert.deepEqual((await projects(phone)).projects[0]?.coordinator, snapshot.opened);
  assert.ok("error" in await web.call("axo.client.queue", { ...scope, op: "enqueue", id: crypto.randomUUID(), text: "late", attachments: [], revision: 0 }));
  assert.ok("error" in await web.call("axo.client.command", { hostId: scope.hostId, method: prompt.method,
    params: { ...prompt.params, sessionId: scope.sessionId } }));
  const { client, hello } = await connectClient(h, session);
  t.after(() => client.close());
  assert.equal(hello.sessions.find(s => s.sessionId === scope.sessionId)?.metadata.archived, true);
  const child = await FakeTranscript.create(sessionId);
  await child.write(userMessage(edit.text));
  const target = params.target as { hostId: string; hostGeneration: string };
  await call(daemon, "axo.host.sync", { ...target, round: 2, sessions: [transcript.manifestRow(), child.manifestRow()] });
  await append(daemon, child, 1, 1, true);
  daemon.send({ jsonrpc: "2.0", method: "axo.host.session.status", params: { sessionId, status: "working", at: Math.floor(Date.now() / 1000) } });
  daemon.send({ jsonrpc: "2.0", method: "axo.host.session.status", params: { sessionId, status: "ready", at: Math.floor(Date.now() / 1000) } });
  for (;;) {
    const { sessions } = await until(client, "axo.client.sessions");
    if ((sessions as Array<{sessionId: string; status: string}>).some(s => s.sessionId === sessionId && s.status === "ready")) break;
  }
  const restore = call(client, branches, { ...scope, op: "restore", revision: 1, requestId: crypto.randomUUID(), epoch: 1, head: 3 }, branchSnapshotSchema);
  const restored = await branchReply(daemon, scope.hostId, 3);
  assert.equal(restored.params.whole, true);
  assert.equal(restored.params.hash, transcript.records(3)[0]?.hash);
  const history = await restore;
  assert.equal(history.entries[1]?.version, "restore");
  assert.equal(history.entries[2]?.branchId, scope.sessionId);
  assert.equal(history.opened?.sessionId, restored.sessionId);
  assert.deepEqual((await projects(phone)).projects[0]?.coordinator, history.opened);
  assert.deepEqual((await projects(web)).projects[0]?.sessions, [history.opened], "transfer from the current tip, not the saved version");
});

test("backtrack refuses pending follow-ups and stale heads and preserves the selected user message", async t => {
  const { web, phone, daemon, transcript, scope, status, enqueue, queue } = await queueFixture(t);
  const input = { ...scope, op: "backtrack", revision: 0, epoch: 1, head: 3,
    requestId: crypto.randomUUID(), at: { cursor: 2, hash: transcript.records(2)[0]!.hash } };
  const id = crypto.randomUUID();
  await enqueue(web, 0, id, "Pending");
  await queue(web, { op: "edit", revision: 1, id });
  await status("ready", web);
  assert.ok("error" in await web.call(branches, input));
  await queue(web, { op: "delete", revision: 2, id });
  assert.ok("error" in await web.call(branches, { ...input, head: 2 }));
  const pending = call(phone, branches, input, branchSnapshotSchema);
  const { params } = await branchReply(daemon, scope.hostId, 2);
  assert.equal(params.before, false);
  assert.equal(params.cursor, 2);
  const next = await pending;
  assert.equal(next.entries[0]?.version, "backtrack");
  assert.equal(next.entries[0]?.saved?.cursor, 3);
  assert.equal(next.entries[1]?.branchId, scope.sessionId);
});

test("branching locks the old session during a copy, and only a verified skill can run again", async t => {
  const { web, phone, daemon, transcript, scope, status } = await queueFixture(t);
  const expansion = '<skill name="mcpfs" location="/skills/mcpfs/SKILL.md">\nReferences are relative to /skills/mcpfs.\n\nRead help.\n</skill>\n\ncheck $mcpfs';
  await transcript.write(userMessage(expansion));
  await append(daemon, transcript, 4);
  await status("ready", web);
  const edit = { ...scope, op: "edit", text: "run $mcpfs again", skill: "mcpfs", revision: 0, epoch: 1, head: 4,
    requestId: crypto.randomUUID(), at: { cursor: 4, hash: transcript.records(4)[0]!.hash } };
  assert.ok("error" in await web.call(branches, { ...edit, text: "run $another", skill: "another" }));
  const editing = call(web, branches, edit, branchSnapshotSchema);
  const sent = await daemon.next() as { id: string; method: string };
  assert.equal(sent.method, "axo.remote.session.branch");
  assert.ok("error" in await phone.call(branches, { ...edit, requestId: crypto.randomUUID() }));
  assert.ok("error" in await phone.call("axo.client.queue", { ...scope, op: "enqueue", revision: 0, text: "later", id: crypto.randomUUID(), attachments: [] }));
  const sessionId = crypto.randomUUID();
  daemon.send({ jsonrpc: "2.0", id: sent.id, result: { session: { hostId: scope.hostId, sessionId, status: "ready", shells: [],
    layout: null, updatedAt: new Date().toISOString() }, keep: 3 } });
  const prompt = await daemon.next() as { id: string; params: { text: string } };
  assert.equal(prompt.params.text, "/skill:mcpfs run $mcpfs again");
  daemon.send({ jsonrpc: "2.0", id: prompt.id, result: { accepted: true } });
  assert.equal((await editing).opened?.sessionId, sessionId);
});

test("HostDO keeps session status working through live tool calls even if ephemeral status(working) is dropped", async (t) => {
  const { h, session, daemon, transcript } = await fixture(t, 1);
  const { client } = await connectClient(h, session);
  t.after(() => client.close());

  const waitForStatus = async (expected: string) => {
    for (;;) {
      const notice = await until(client, "axo.client.sessions");
      const match = (notice.sessions as Array<{ sessionId: string; status: string | null }>)
        .find((s) => s.sessionId === transcript.sessionId);
      if (match?.status === expected) return match;
    }
  };

  daemon.send({ jsonrpc: "2.0", method: "axo.host.session.status", params: { sessionId: transcript.sessionId, status: "ready", at: 1000 } });
  await waitForStatus("ready");

  // Append an assistant tool call without any ephemeral status("working") notification.
  const now = Date.now();
  await transcript.write({
    type: "message",
    message: {
      role: "assistant",
      stopReason: "toolUse",
      timestamp: now,
      content: [{ type: "toolCall", id: "tc-build", name: "bash", arguments: { command: "pnpm test" } }],
    },
  });
  assert.equal((await append(daemon, transcript, 2)).outcome, "committed");
  assert.equal((await waitForStatus("working")).status, "working", "open tool call must report working to clients");

  // Tool result lands; turn still awaits follow-up assistant reply -> status stays working.
  await transcript.write({
    type: "message",
    message: {
      role: "toolResult",
      toolCallId: "tc-build",
      timestamp: now + 1,
      content: [{ type: "text", text: "ok" }],
    },
  });
  assert.equal((await append(daemon, transcript, 3)).outcome, "committed");
  const afterToolResult = await until(client, "axo.client.sessions");
  const afterRow = (afterToolResult.sessions as Array<{ sessionId: string; status: string | null; head: number }>)
    .find((s) => s.sessionId === transcript.sessionId);
  assert.equal(afterRow?.head, 3);
  assert.equal(afterRow?.status, "working", "status must stay working between toolResult and final assistant reply");

  // Terminal assistant reply settles inferred working back to ready.
  await transcript.write({
    type: "message",
    message: {
      role: "assistant",
      stopReason: "stop",
      timestamp: now + 2,
      content: [{ type: "text", text: "Done." }],
    },
  });
  assert.equal((await append(daemon, transcript, 4)).outcome, "committed");
  assert.equal((await waitForStatus("ready")).status, "ready", "terminal assistant reply settles status back to ready");
});

test("HostDO promotes live progress to working and ignores stale progress frames after explicit ready", async (t) => {
  const { h, session, daemon, transcript, host } = await fixture(t, 1);
  const { client } = await connectClient(h, session);
  t.after(() => client.close());
  await call(client, "axo.client.session.open", { hostId: host.hostId, sessionId: transcript.sessionId });

  daemon.send({ jsonrpc: "2.0", method: "axo.host.session.status", params: { sessionId: transcript.sessionId, status: "ready", at: 1000 } });
  for (;;) {
    const notice = await until(client, "axo.client.sessions");
    const match = (notice.sessions as Array<{ sessionId: string; status: string | null }>)
      .find((s) => s.sessionId === transcript.sessionId);
    if (match?.status === "ready") break;
  }

  // Live progress arrives without status("working") -> HostDO reports working.
  daemon.send({
    jsonrpc: "2.0",
    method: "axo.host.session.progress",
    params: { sessionId: transcript.sessionId, slot: "message", snapshot: { message: { role: "assistant", content: [{ type: "text", text: "Streaming" }] } }, at: 2000 },
  });
  let sawWorking = false;
  let sawProgress = false;
  while (!sawWorking || !sawProgress) {
    const message = (await client.next()) as Notification;
    if (message.method === "axo.client.session.progress" && message.params?.slot === "message" && message.params?.snapshot !== null) sawProgress = true;
    if (message.method === "axo.client.sessions"
      && (message.params?.sessions as Array<{ sessionId: string; status: string | null }>).some((s) => s.sessionId === transcript.sessionId && s.status === "working")) {
      sawWorking = true;
    }
  }

  // Explicit ready at t=3000 clears lingering work progress and settles status to ready.
  daemon.send({ jsonrpc: "2.0", method: "axo.host.session.status", params: { sessionId: transcript.sessionId, status: "ready", at: 3000 } });
  let sawReady = false;
  let sawCleared = false;
  while (!sawReady || !sawCleared) {
    const message = (await client.next()) as Notification;
    if (message.method === "axo.client.session.progress" && message.params?.slot === "message" && message.params?.snapshot === null) sawCleared = true;
    if (message.method === "axo.client.sessions"
      && (message.params?.sessions as Array<{ sessionId: string; status: string | null }>).some((s) => s.sessionId === transcript.sessionId && s.status === "ready")) {
      sawReady = true;
    }
  }

  // An older out-of-order progress frame (at=2500 < 3000) is ignored and never re-enters working.
  daemon.send({
    jsonrpc: "2.0",
    method: "axo.host.session.progress",
    params: { sessionId: transcript.sessionId, slot: "message", snapshot: { message: { role: "assistant", content: [{ type: "text", text: "Stale" }] } }, at: 2500 },
  });
  assert.equal(await settles(until(client, "axo.client.session.progress"), 300), false, "older progress frame after ready must be ignored");
});

