import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CLIENT_METHODS,
  CLIENT_PROTOCOL,
  HOST_SYNC_METHODS,
  clientHelloResultSchema,
  clientSessionsParamsSchema,
  hostSyncResultSchema,
  type ClientSession,
} from "@axo/protocol";
import { Peer } from "../testing/client";
import { harness, signIn } from "./harness";
import { FakeTranscript, connectClient, connectHost, pairHost, userMessage } from "./account-support";

function notify(peer: Peer, method: string, params: unknown): void {
  peer.send({ jsonrpc: "2.0", method, params });
}

async function nextSessionNotice(peer: Peer, sessionId: string, predicate?: (session: ClientSession) => boolean): Promise<ClientSession> {
  for (;;) {
    const raw = await peer.next();
    if (!raw || typeof raw !== "object" || !("method" in raw) || !("params" in raw)) continue;
    if (raw.method !== CLIENT_METHODS.sessions || !raw.params) continue;
    const parsed = clientSessionsParamsSchema.parse(raw.params);
    const match = parsed.sessions.find((session) => session.sessionId === sessionId && (!predicate || predicate(session)));
    if (match) return match;
  }
}

async function nextDistinctTick(sinceIso: string): Promise<void> {
  const since = Date.parse(sinceIso);
  while (Date.now() <= since) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

test("HostDO stamps statusChangedAt on working/idle transitions, preserves it across working ticks, and leaves pre-migration rows nullable", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const account = await signIn(h);
  const host = await pairHost(h, account);
  const daemon = await connectHost(h, account, host);
  t.after(() => daemon.close());

  const transcript = await FakeTranscript.create();
  await transcript.write(userMessage("start task"));
  const syncReply = await daemon.call(HOST_SYNC_METHODS.sync, {
    hostId: host.hostId,
    hostGeneration: host.hostGeneration,
    round: 1,
    sessions: [transcript.manifestRow(1)],
  });
  assert.ok("result" in syncReply);
  hostSyncResultSchema.parse(syncReply.result);

  const appendReply = await daemon.call(HOST_SYNC_METHODS.append, {
    sessionId: transcript.sessionId,
    epoch: 1,
    from: 1,
    header: transcript.transcript.header,
    records: transcript.records(1),
  });
  assert.ok("result" in appendReply);

  const { client, clientId } = await connectClient(h, account);
  t.after(() => client.close());
  const helloReply = await client.call(CLIENT_METHODS.hello, { protocolVersion: CLIENT_PROTOCOL.relayed, clientId });
  assert.ok("result" in helloReply);
  const hello = clientHelloResultSchema.parse(helloReply.result);
  const initial = hello.sessions.find((session) => session.sessionId === transcript.sessionId);
  assert.ok(initial, "synced session appears in client hello");
  assert.equal(initial.status, null);
  assert.equal(initial.statusChangedAt, undefined, "pre-transition session omits statusChangedAt so clients fall back cleanly");

  // Initial ready report for an already-idle / pre-migration session leaves statusChangedAt unset.
  let at = 100;
  notify(daemon, HOST_SYNC_METHODS.status, { sessionId: transcript.sessionId, status: "ready", at: ++at });
  const initialReady = await nextSessionNotice(client, transcript.sessionId, (session) => session.status === "ready");
  assert.equal(initialReady.statusChangedAt, undefined, "null -> ready preserves null fallback");

  // Transitioning ready -> working stamps statusChangedAt and broadcasts it immediately.
  const beforeWorking = Date.now();
  notify(daemon, HOST_SYNC_METHODS.status, { sessionId: transcript.sessionId, status: "working", at: ++at });
  const enteredWorking = await nextSessionNotice(client, transcript.sessionId, (session) => session.status === "working");
  assert.ok(enteredWorking.statusChangedAt, "ready -> working stamps statusChangedAt");
  const workingStartedAt = enteredWorking.statusChangedAt;
  assert.ok(Date.parse(workingStartedAt) >= beforeWorking);

  // Repeated working ticks, progress updates, metadata lastMessageAt ticks, and tool-loop appends PRESERVE statusChangedAt.
  await nextDistinctTick(workingStartedAt);
  notify(daemon, HOST_SYNC_METHODS.status, { sessionId: transcript.sessionId, status: "working", at: ++at });
  notify(daemon, HOST_SYNC_METHODS.progress, {
    sessionId: transcript.sessionId,
    slot: "message",
    snapshot: { role: "assistant", content: [{ type: "text", text: "Still working..." }] },
    at: ++at,
  });
  notify(daemon, HOST_SYNC_METHODS.progress, {
    sessionId: transcript.sessionId,
    slot: "call-1",
    snapshot: { toolName: "bash", status: "running" },
    at: ++at,
  });

  const metaReply = await daemon.call(HOST_SYNC_METHODS.meta, {
    sessionId: transcript.sessionId,
    metadataVersion: 2,
    metadata: transcript.manifestRow(2, { name: "Working build", lastMessageAt: Math.floor(Date.now() / 1000) }).metadata,
  });
  assert.ok("result" in metaReply);
  const afterMeta = await nextSessionNotice(client, transcript.sessionId, (session) => session.metadata.name === "Working build");
  assert.equal(afterMeta.status, "working");
  assert.equal(afterMeta.statusChangedAt, workingStartedAt, "working ticks and metadata updates must preserve statusChangedAt");

  // Transcript tool-use append while working must also preserve statusChangedAt.
  await nextDistinctTick(workingStartedAt);
  await transcript.write({
    role: "assistant",
    content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "echo ok" } }],
    stopReason: "toolUse",
    timestamp: Date.now(),
  });
  const toolAppend = await daemon.call(HOST_SYNC_METHODS.append, {
    sessionId: transcript.sessionId,
    epoch: 1,
    from: 2,
    records: transcript.records(2),
  });
  assert.ok("result" in toolAppend);
  const afterToolAppend = await nextSessionNotice(client, transcript.sessionId, (session) => session.head === 2);
  assert.equal(afterToolAppend.status, "working");
  assert.equal(afterToolAppend.statusChangedAt, workingStartedAt, "tool-loop appends must preserve statusChangedAt");

  // Transitioning working -> needsAttention -> working updates statusChangedAt on each state boundary.
  await nextDistinctTick(workingStartedAt);
  notify(daemon, HOST_SYNC_METHODS.status, { sessionId: transcript.sessionId, status: "needsAttention", at: ++at });
  const waitingForUser = await nextSessionNotice(client, transcript.sessionId, (session) => session.status === "needsAttention");
  assert.ok(waitingForUser.statusChangedAt);
  assert.ok(Date.parse(waitingForUser.statusChangedAt) > Date.parse(workingStartedAt));

  await nextDistinctTick(waitingForUser.statusChangedAt);
  notify(daemon, HOST_SYNC_METHODS.status, { sessionId: transcript.sessionId, status: "working", at: ++at });
  const resumedWorking = await nextSessionNotice(client, transcript.sessionId, (session) => session.status === "working");
  assert.ok(resumedWorking.statusChangedAt);
  const resumedWorkingAt = resumedWorking.statusChangedAt;
  assert.ok(Date.parse(resumedWorkingAt) > Date.parse(waitingForUser.statusChangedAt));

  // Transitioning working -> ready resets statusChangedAt to the idle start time.
  await nextDistinctTick(resumedWorkingAt);
  notify(daemon, HOST_SYNC_METHODS.status, { sessionId: transcript.sessionId, status: "ready", at: ++at });
  const enteredIdle = await nextSessionNotice(client, transcript.sessionId, (session) => session.status === "ready");
  assert.ok(enteredIdle.statusChangedAt, "working -> ready stamps idle statusChangedAt");
  const idleStartedAt = enteredIdle.statusChangedAt;
  assert.ok(Date.parse(idleStartedAt) > Date.parse(resumedWorkingAt), "idle statusChangedAt advances past working start");

  // Repeated ready / metadata updates while idle preserve idleStartedAt.
  await nextDistinctTick(idleStartedAt);
  notify(daemon, HOST_SYNC_METHODS.status, { sessionId: transcript.sessionId, status: "ready", at: ++at });
  const renameReply = await daemon.call(HOST_SYNC_METHODS.meta, {
    sessionId: transcript.sessionId,
    metadataVersion: 3,
    metadata: transcript.manifestRow(3, { name: "Idle build" }).metadata,
  });
  assert.ok("result" in renameReply);
  const afterIdleMeta = await nextSessionNotice(client, transcript.sessionId, (session) => session.metadata.name === "Idle build");
  assert.equal(afterIdleMeta.status, "ready");
  assert.equal(afterIdleMeta.statusChangedAt, idleStartedAt, "idle metadata updates must preserve idle statusChangedAt");

  // A freshly connected client reads the persisted statusChangedAt on hello.
  const second = await connectClient(h, account);
  t.after(() => second.client.close());
  const secondHelloReply = await second.client.call(CLIENT_METHODS.hello, { protocolVersion: CLIENT_PROTOCOL.relayed, clientId: second.clientId });
  assert.ok("result" in secondHelloReply);
  const secondHello = clientHelloResultSchema.parse(secondHelloReply.result);
  const persisted = secondHello.sessions.find((session) => session.sessionId === transcript.sessionId);
  assert.equal(persisted?.statusChangedAt, idleStartedAt);
});

test("HostDO preserves idle statusChangedAt across host reconnect and resets working sessions on disconnect", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const account = await signIn(h);
  const host = await pairHost(h, account);
  const daemon = await connectHost(h, account, host);

  const idleTx = await FakeTranscript.create();
  const busyTx = await FakeTranscript.create();
  await idleTx.write(userMessage("idle"));
  await busyTx.write(userMessage("busy"));
  await daemon.call(HOST_SYNC_METHODS.sync, {
    hostId: host.hostId,
    hostGeneration: host.hostGeneration,
    round: 1,
    sessions: [idleTx.manifestRow(1), busyTx.manifestRow(1)],
  });

  const { client, clientId } = await connectClient(h, account);
  t.after(() => client.close());
  await client.call(CLIENT_METHODS.hello, { protocolVersion: CLIENT_PROTOCOL.relayed, clientId });

  // Move idleTx working -> ready so it has an idle statusChangedAt; move busyTx -> working.
  notify(daemon, HOST_SYNC_METHODS.status, { sessionId: idleTx.sessionId, status: "working", at: 1 });
  await nextSessionNotice(client, idleTx.sessionId, (session) => session.status === "working");
  notify(daemon, HOST_SYNC_METHODS.status, { sessionId: idleTx.sessionId, status: "ready", at: 2 });
  const idleSettled = await nextSessionNotice(client, idleTx.sessionId, (session) => session.status === "ready");
  assert.ok(idleSettled.statusChangedAt);

  notify(daemon, HOST_SYNC_METHODS.status, { sessionId: busyTx.sessionId, status: "working", at: 3 });
  const busyStarted = await nextSessionNotice(client, busyTx.sessionId, (session) => session.status === "working");
  assert.ok(busyStarted.statusChangedAt);

  await nextDistinctTick(busyStarted.statusChangedAt);
  daemon.close();
  const busyOffline = await nextSessionNotice(client, busyTx.sessionId, (session) => session.status === null);
  assert.ok(busyOffline.statusChangedAt);
  assert.ok(Date.parse(busyOffline.statusChangedAt) > Date.parse(busyStarted.statusChangedAt), "disconnecting while working updates statusChangedAt");

  // Reconnect the host and report idleTx as ready again: its idle statusChangedAt must survive reconnect.
  const reconnectedHost = { ...host, hostGeneration: crypto.randomUUID() };
  const daemon2 = await connectHost(h, account, reconnectedHost);
  t.after(() => daemon2.close());
  await daemon2.call(HOST_SYNC_METHODS.sync, {
    hostId: host.hostId,
    hostGeneration: reconnectedHost.hostGeneration,
    round: 2,
    sessions: [idleTx.manifestRow(1), busyTx.manifestRow(1)],
  });
  notify(daemon2, HOST_SYNC_METHODS.status, { sessionId: idleTx.sessionId, status: "ready", at: 4 });
  const idleAfterReconnect = await nextSessionNotice(client, idleTx.sessionId, (session) => session.status === "ready");
  assert.equal(idleAfterReconnect.statusChangedAt, idleSettled.statusChangedAt, "idle duration survives host reconnect");
});
