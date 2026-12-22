import assert from "node:assert/strict";
import { test } from "node:test";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hostSyncResultSchema } from "@axo/protocol";
import { Peer } from "../testing/client";
import { harness, signIn, type AccountSession, type Harness } from "./harness";
import { objectRows } from "./storage";
import { FakeTranscript, connectHost, pairHost, userMessage, type PairedHost } from "./account-support";

/**
 * RFD0032, Release P: the release a rollback from protocol 3 goes back to. Its HostDO closes the
 * client sockets protocol 3 left on it, and its schema is applied once per object.
 */

const foreignEntry = resolve(fileURLToPath(new URL(".", import.meta.url)), "fixtures/foreign-sockets.ts");

type HostStub = { fetch(input: string, init?: RequestInit): Promise<Response & { webSocket: MiniflareSocket | null }> };
type MiniflareSocket = {
  accept(): void;
  send(data: string): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
};

async function hostStub(h: Harness, session: AccountSession, host: PairedHost): Promise<HostStub> {
  const namespace = (await h.mf.getDurableObjectNamespace("TEST_HOST_DO")) as unknown as { idFromName(name: string): unknown; get(id: unknown): HostStub };
  return namespace.get(namespace.idFromName(`${session.accountId}:${host.hostId}`));
}

async function sync(daemon: Peer, host: PairedHost, transcript: FakeTranscript, round: number) {
  const reply = await daemon.call("axo.host.sync", { hostId: host.hostId, hostGeneration: host.hostGeneration, round, sessions: [transcript.manifestRow()] });
  assert.ok("result" in reply, JSON.stringify(reply));
  return hostSyncResultSchema.parse(reply.result);
}

/** Accepts a socket on the HostDO with `attachment`, as another release would have. */
async function foreignSocket(stub: HostStub, attachment: unknown) {
  const response = await stub.fetch("https://host.internal/", { headers: { Upgrade: "websocket", "X-Test-Foreign": JSON.stringify(attachment) } });
  assert.equal(response.status, 101);
  const socket = response.webSocket!;
  socket.accept();
  const messages: unknown[] = [];
  socket.addEventListener("message", (event) => messages.push(event.data));
  return { socket, messages };
}

test("a HostDO ignores the client sockets another release left on it, and closes them when it wakes", async (t) => {
  const h = await harness({ entry: foreignEntry });
  t.after(() => h.close());
  const session = await signIn(h);
  const host = await pairHost(h, session);
  const daemon = await connectHost(h, session, host);
  t.after(() => daemon.close());
  const transcript = await FakeTranscript.create();
  await transcript.write(userMessage("one"));
  await sync(daemon, host, transcript, 1);

  const stub = await hostStub(h, session, host);
  const now = Date.now();
  // What protocol 3 might leave: a client in today's peer shape, and one in a shape this release
  // has never seen.
  const clientPeer = { role: "client", identity: session.accountId, expiresAt: now + 3_600_000, connectionId: crypto.randomUUID(), machineId: host.hostId, negotiated: true, window: now, calls: 0, hostSubscriptions: [] };
  await foreignSocket(stub, clientPeer);
  const unknown = await foreignSocket(stub, { protocol: 3, clientId: "tab-0123456789", connection: 7 });

  // Until it wakes, they change nothing for the Mac: its calls and presence go on.
  unknown.socket.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "axo.client.hello", params: { protocolVersion: 3, clientId: "tab-0123456789", connection: 7 } }));
  assert.equal((await sync(daemon, host, transcript, 2)).sessions.length, 1);
  assert.deepEqual(unknown.messages, [], "a frame on a socket this release doesn't serve is not answered");

  // Waking closes both; the Mac's socket stays, and is still served.
  const woken = (await (await stub.fetch("https://host.internal/", { headers: { "X-Test-Wake": "1" } })).json()) as Array<{ state: number; attachment: { role?: string } }>;
  const states = (role: string | undefined) => woken.filter((socket) => socket.attachment.role === role).map((socket) => socket.state);
  const CLOSING = 2;
  const OPEN = 1;
  assert.deepEqual(states("client"), [CLOSING]);
  assert.deepEqual(states(undefined), [CLOSING]);
  assert.deepEqual(states("daemon"), [OPEN]);
  assert.equal((await sync(daemon, host, transcript, 3)).sessions.length, 1);
});

/** How many schema steps each object has in this release. */
const HOST_STEPS = 20;
const SESSION_STEPS = 8;
const version = (h: Harness, className: string) =>
  objectRows<{ version: number }>(h, className, "SELECT version FROM schema_version").map((row) => row.version);
const hasTable = (h: Harness, className: string, table: string) =>
  objectRows<{ name: string }>(h, className, `SELECT name FROM sqlite_master WHERE type = 'table' AND name = '${table}'`).length > 0;

test("a HostDO and a SessionDO apply their schema once, and a newer release's version applies nothing", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const session = await signIn(h);
  const host = await pairHost(h, session);
  let daemon = await connectHost(h, session, host);
  const transcript = await FakeTranscript.create();
  await transcript.write(userMessage("one"));
  await sync(daemon, host, transcript, 1);
  const appended = await daemon.call("axo.host.session.append", { sessionId: transcript.sessionId, epoch: 1, from: 1, header: transcript.transcript.header, records: transcript.records(1) });
  assert.ok("result" in appended, JSON.stringify(appended));
  daemon.close();
  assert.deepEqual(version(h, "AxoHostDO"), [HOST_STEPS]);
  assert.deepEqual(version(h, "AxoSessionDO"), [SESSION_STEPS]);
  assert.ok(hasTable(h, "AxoHostDO", "client_opens"));
  assert.ok(hasTable(h, "AxoHostDO", "resolution_push"));
  assert.ok(hasTable(h, "AxoHostDO", "settled_requests"));
  assert.ok(hasTable(h, "AxoHostDO", "inbox_drain"));
  assert.ok(hasTable(h, "AxoHostDO", "session_queues"));
  assert.ok(hasTable(h, "AxoHostDO", "elicitation_history"));
  assert.ok(hasTable(h, "AxoHostDO", "supervision_dispatched"));
  assert.ok(hasTable(h, "AxoHostDO", "managed_agent_metadata"));
  assert.ok(hasTable(h, "AxoHostDO", "managed_agent_visibility"));
  assert.ok(hasTable(h, "AxoHostDO", "managed_agent_creations"));

  // Existing physical hosts gain the cloud marker table without becoming virtual hosts.
  await h.restart(() => {
    objectRows(h, "AxoHostDO", "UPDATE schema_version SET version=18; DROP TABLE cloud_host", true);
  });
  daemon = await connectHost(h, session, host);
  assert.deepEqual(version(h, "AxoHostDO"), [HOST_STEPS]);
  assert.ok(hasTable(h, "AxoHostDO", "cloud_host"));
  assert.deepEqual(objectRows(h, "AxoHostDO", "SELECT * FROM cloud_host"), []);
  assert.deepEqual(
    objectRows<{ status_changed_at: string | null }>(h, "AxoHostDO", "SELECT status_changed_at FROM session_index").map((row) => row.status_changed_at),
    [null],
  );
  daemon.close();

  // Existing hosts gain cloud-owned agent metadata without a new daemon or lost index rows.
  await h.restart(() => {
    objectRows(h, "AxoHostDO", "UPDATE schema_version SET version=17; DROP TABLE managed_agent_metadata; DROP TABLE managed_agent_visibility; DROP TABLE managed_agent_creations", true);
  });
  daemon = await connectHost(h, session, host);
  assert.deepEqual(version(h, "AxoHostDO"), [HOST_STEPS]);
  assert.ok(hasTable(h, "AxoHostDO", "managed_agent_metadata"));
  assert.ok(hasTable(h, "AxoHostDO", "managed_agent_visibility"));
  assert.ok(hasTable(h, "AxoHostDO", "managed_agent_creations"));
  assert.equal((await sync(daemon, host, transcript, 2)).sessions.length, 1);
  daemon.close();

  await h.restart(() => {
    objectRows(h, "AxoHostDO", "UPDATE schema_version SET version=16; DROP TABLE supervision_dispatched", true);
  });
  daemon = await connectHost(h, session, host);
  assert.ok(hasTable(h, "AxoHostDO", "supervision_dispatched"));
  daemon.close();

  await h.restart(() => {
    objectRows(h, "AxoHostDO", "UPDATE schema_version SET version=15; DROP TABLE elicitation_history", true);
  });
  daemon = await connectHost(h, session, host);
  assert.ok(hasTable(h, "AxoHostDO", "elicitation_history"));
  daemon.close();

  // A step 14 host has live queues and history but no saved versions.
  await h.restart(() => {
    objectRows(h, "AxoHostDO", "UPDATE schema_version SET version=14; DROP TABLE branch_versions", true);
  });
  daemon = await connectHost(h, session, host);
  assert.ok(hasTable(h, "AxoHostDO", "branch_versions"));
  daemon.close();

  // Upgrade an existing host from step 13. The queue starts empty and the synced history survives.
  await h.restart(() => {
    objectRows(h, "AxoHostDO", "UPDATE schema_version SET version=13; DROP TABLE session_queues", true);
  });
  daemon = await connectHost(h, session, host);
  assert.deepEqual((await sync(daemon, host, transcript, 2)).sessions.map(row => [row.state, "count" in row && row.count]), [["known", 1]]);
  daemon.close();
  assert.deepEqual(version(h, "AxoHostDO"), [HOST_STEPS]);
  assert.ok(hasTable(h, "AxoHostDO", "session_queues"));
  assert.deepEqual(objectRows(h, "AxoHostDO", "SELECT session_id FROM session_queues"), []);

  // Hosts already at step 12 must pick up inbox retries without losing session state.
  await h.restart(() => {
    objectRows(h, "AxoHostDO", "UPDATE schema_version SET version=12; DROP TABLE inbox_drain", true);
  });
  daemon = await connectHost(h, session, host);
  assert.equal((await sync(daemon, host, transcript, 2)).sessions.length, 1);
  daemon.close();
  assert.deepEqual(version(h, "AxoHostDO"), [HOST_STEPS]);
  assert.ok(hasTable(h, "AxoHostDO", "inbox_drain"));

  // Upgrade the prior release in place: new cleanup state is an appended migration,
  // not an edit to a migration that existing objects have already applied.
  await h.restart(() => {
    objectRows(h, "AxoHostDO", "UPDATE schema_version SET version=10; DROP TABLE resolution_push; DROP TABLE settled_requests", true);
  });
  daemon = await connectHost(h, session, host);
  assert.equal((await sync(daemon, host, transcript, 2)).sessions.length, 1);
  daemon.close();
  assert.deepEqual(version(h, "AxoHostDO"), [HOST_STEPS]);
  assert.ok(hasTable(h, "AxoHostDO", "resolution_push"));
  assert.ok(hasTable(h, "AxoHostDO", "settled_requests"));

  // An object from before the version existed has the tables but no version: it runs every
  // step once, and they change nothing it holds.
  await h.restart(() => {
    objectRows(h, "AxoHostDO", "DROP TABLE schema_version; DROP TABLE client_opens", true);
    objectRows(h, "AxoSessionDO", "DROP TABLE schema_version; ALTER TABLE storage_epochs DROP COLUMN header; ALTER TABLE storage_epochs DROP COLUMN header_hash", true);
  });
  daemon = await connectHost(h, session, host);
  assert.deepEqual((await sync(daemon, host, transcript, 2)).sessions.map((row) => [row.state, "count" in row && row.count]), [["known", 1]]);
  // The index answered that from the HostDO; an append wakes the SessionDO.
  await transcript.write(userMessage("two"));
  const second = await daemon.call("axo.host.session.append", { sessionId: transcript.sessionId, epoch: 1, from: 2, records: transcript.records(2) });
  assert.ok("result" in second && (second.result as { outcome: string }).outcome === "committed", JSON.stringify(second));
  daemon.close();
  assert.deepEqual(version(h, "AxoHostDO"), [HOST_STEPS]);
  assert.deepEqual(version(h, "AxoSessionDO"), [SESSION_STEPS]);
  assert.ok(hasTable(h, "AxoHostDO", "client_opens"));

  const epochColumns = objectRows<{ name: string }>(h, "AxoSessionDO", "PRAGMA table_info(storage_epochs)").map(row => row.name);
  assert.ok(epochColumns.includes("header") && epochColumns.includes("header_hash"));

  // A version past this release's steps was written by a newer release: nothing runs, so a table
  // this release would have created stays absent, and the object still serves its Mac.
  await h.restart(() => {
    objectRows(h, "AxoHostDO", "UPDATE schema_version SET version = 99; DROP TABLE client_opens", true);
  });
  daemon = await connectHost(h, session, host);
  t.after(() => daemon.close());
  assert.deepEqual((await sync(daemon, host, transcript, 3)).sessions.map((row) => [row.state, "count" in row && row.count]), [["known", 2]]);
  assert.deepEqual(version(h, "AxoHostDO"), [99]);
  assert.equal(hasTable(h, "AxoHostDO", "client_opens"), false);
});

test("a heartbeat within SYNC.lastSeenMs of registering leaves the account alone", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const session = await signIn(h);
  const host = await pairHost(h, session);
  const lastSeen = () => objectRows<{ last_seen_at: number }>(h, "AxoAccountDirectory", `SELECT last_seen_at FROM account_hosts WHERE host_id = '${host.hostId}'`)[0]!.last_seen_at;
  const daemon = await connectHost(h, session, host);
  t.after(() => daemon.close());
  const registered = lastSeen();
  await new Promise((done) => setTimeout(done, 20));
  for (let beat = 0; beat < 3; beat++) {
    const reply = await daemon.call("axo.host.heartbeat", { hostId: host.hostId, hostGeneration: host.hostGeneration });
    assert.ok("result" in reply, JSON.stringify(reply));
    assert.equal((reply.result as { lastSeenAt: string }).lastSeenAt, new Date(registered).toISOString());
  }
  assert.equal(lastSeen(), registered, "registering touched the account; the heartbeats after it don't");
  // When it was last touched is in SQLite, so an eviction between heartbeats doesn't lose it.
  assert.deepEqual(objectRows<{ at: number }>(h, "AxoHostDO", "SELECT at FROM account_touch").map((row) => row.at), [registered]);
});
