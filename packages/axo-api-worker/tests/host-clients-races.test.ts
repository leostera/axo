import assert from "node:assert/strict";
import test from "node:test";
import { CLIENT_METHODS, type ClientRecord } from "@axo/protocol";
import { DIRECT_CLIENT_ROLE, HostClients, type HostClientsHost } from "../src/host-clients";
import type { ReadRequest, ReadResult } from "../src/session-store";
import { sqlStorage } from "./sql-storage";

const ACCOUNT_ID = "11111111-1111-4111-8111-111111111111";
const HOST_ID = "22222222-2222-4222-8222-222222222222";
const CLIENT_ID = "33333333-3333-4333-8333-333333333333";
const SOCKET_ID = "44444444-4444-4444-8444-444444444444";
const SESSION_ID = "55555555-5555-4555-8555-555555555555";

type OpenRow = { epoch: number | null; sent: number; acked: number; sent_at: number };

function harness() {
  const sql = sqlStorage();
  sql.exec(`CREATE TABLE client_opens (
    socket_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    epoch INTEGER,
    sent INTEGER NOT NULL,
    acked INTEGER NOT NULL,
    sent_at INTEGER NOT NULL,
    PRIMARY KEY (socket_id, session_id)
  )`);

  let hostEpoch = 1;
  let seq = 0;
  const makeRec = (cursor: number, epoch: number): ClientRecord => ({
    cursor,
    id: `r${++seq}`,
    format: "pi/3",
    line: JSON.stringify({ type: "message", id: `r${seq}`, epoch, cursor }),
    hash: `h-${epoch}-${cursor}-${seq}`,
  });
  let records: ClientRecord[] = [makeRec(1, 1), makeRec(2, 1)];
  const cuts: Array<{ epoch: number; keep: number }> = [];
  const deferred: Array<{ req: ReadRequest; res: ReadResult; resolve: (r: ReadResult) => void }> = [];
  const frames: Array<Record<string, any>> = [];

  const now = Date.now();
  let attachment: Record<string, unknown> = {
    kind: DIRECT_CLIENT_ROLE,
    accountId: ACCOUNT_ID,
    clientId: CLIENT_ID,
    socketId: SOCKET_ID,
    connection: 1,
    person: true,
    expiresAt: now + 3_600_000,
    signIn: { kind: "session", digest: "sess-1" },
    leaseUntil: now + 600_000,
    window: now,
    calls: 0,
  };
  const ws = {
    readyState: WebSocket.OPEN,
    serializeAttachment(v: Record<string, unknown>) {
      attachment = JSON.parse(JSON.stringify(v));
    },
    deserializeAttachment() {
      return JSON.parse(JSON.stringify(attachment));
    },
    send(raw: string) {
      frames.push(JSON.parse(raw));
    },
    close(this: { readyState: number }) {
      this.readyState = WebSocket.CLOSED;
    },
  } as unknown as WebSocket;

  const evalRead = (req: ReadRequest): ReadResult => {
    if (req.epoch !== null && req.epoch !== hostEpoch) {
      const relevant = cuts.filter((c) => c.epoch > req.epoch!);
      const keep = relevant.length ? Math.min(...relevant.map((c) => c.keep)) : 0;
      return { kind: "reset", epoch: hostEpoch, keep: req.epoch > hostEpoch ? 0 : keep };
    }
    const count = records.length;
    const from = req.after !== undefined ? req.after + 1 : Math.max(1, (req.before ?? count + 1) - (req.last ?? req.limit));
    const to = req.after !== undefined ? Math.min(count, req.after + req.limit) : Math.min(count, (req.before ?? count + 1) - 1);
    const slice = records.filter((r) => r.cursor >= from && r.cursor <= to).map((r) => ({ ...r }));
    const first = slice[0]?.cursor ?? (req.after !== undefined ? req.after + 1 : from);
    return { kind: "records", epoch: hostEpoch, count, records: slice, older: first > 1 ? first : null, header: "{}" };
  };

  const host: HostClientsHost = {
    hostId: () => HOST_ID,
    presence: () => ({ online: true, hostGeneration: "gen-1" }),
    sessions: () => [],
    head: (sid) => (sid === SESSION_ID ? { epoch: hostEpoch, head: records.length } : undefined),
    read: (_sid, req) => {
      const res = evalRead(req);
      return new Promise<ReadResult>((resolve) => {
        deferred.push({ req, res, resolve });
      });
    },
    progress: () => [],
    elicitations: () => [],
    command: async () => ({ result: {} }),
    resolveElicitation: async () => ({ result: {} }),
    confirmSignIn: async () => true,
    leaseMs: () => 600_000,
  };

  const clients = new HostClients(
    { storage: { sql }, getWebSockets: () => (ws.readyState === WebSocket.OPEN ? [ws] : []) } as unknown as DurableObjectState,
    host,
  );
  const flush = async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
  };
  const openRow = () =>
    sql.exec<OpenRow>("SELECT epoch, sent, acked, sent_at FROM client_opens WHERE socket_id = ? AND session_id = ?", SOCKET_ID, SESSION_ID).toArray()[0];

  return {
    ws,
    clients,
    deferred,
    frames,
    flush,
    openRow,
    addRecord: () => {
      const r = makeRec(records.length + 1, hostEpoch);
      records.push(r);
      return r;
    },
    commit: async () => {
      const r = makeRec(records.length + 1, hostEpoch);
      records.push(r);
      void clients.committed(SESSION_ID, hostEpoch, [r]);
      await flush();
      return r;
    },
    cut: (keep: number) => {
      hostEpoch += 1;
      records = records.slice(0, keep);
      cuts.push({ epoch: hostEpoch, keep });
      clients.cut(SESSION_ID, hostEpoch, keep);
    },
    ack: async (cursor: number) => {
      await clients.receive(ws, JSON.stringify({ jsonrpc: "2.0", method: CLIENT_METHODS.ack, params: { sessionId: SESSION_ID, cursor } }));
      await flush();
    },
    openAtHead: async () => {
      await clients.receive(
        ws,
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: CLIENT_METHODS.open,
          params: { hostId: HOST_ID, sessionId: SESSION_ID, have: { epoch: hostEpoch, cursor: records.length } },
        }),
      );
      await flush();
    },
  };
}

test("stale pump read completing after committed cache push and ack never rewinds sent below acked or stalls live delivery", async () => {
  const h = harness();
  await h.openAtHead();

  // Record 3 exists in SessionDO while RAM cache is cold; a session notice triggers pump() read(after: 2) -> [3].
  const r3 = h.addRecord();
  void h.clients.deliver([
    { kind: "session", session: { sessionId: SESSION_ID, epoch: 1, head: 3, updatedAt: Date.now(), cwd: "/w", title: "t" } as never },
  ]);
  await h.flush();
  assert.equal(h.deferred.length, 1);

  // While pump() read is in flight, committed() pushes [3, 4] from RecentRecords and the client acks cursor 4.
  const r4 = h.addRecord();
  void h.clients.committed(SESSION_ID, 1, [r3, r4]);
  await h.flush();
  await h.ack(4);
  assert.deepEqual({ sent: h.openRow()?.sent, acked: h.openRow()?.acked }, { sent: 4, acked: 4 });

  // Now the stale pump() read returning [3] resolves.
  const stale = h.deferred.shift()!;
  stale.resolve(stale.res);
  await h.flush();

  const row = h.openRow()!;
  assert.ok(row.sent >= row.acked, `sent (${row.sent}) must never rewind below acked (${row.acked})`);
  assert.equal(row.sent, 4);

  // Subsequent live commit (record 5) must be pushed immediately rather than stalling for SYNC.stallMs.
  const before = h.frames.filter((f) => f.method === CLIENT_METHODS.records).length;
  await h.commit();
  const after = h.frames.filter((f) => f.method === CLIENT_METHODS.records).length;
  assert.equal(after, before + 1, "record 5 must be delivered immediately after stale read settles");
});

test("stale older() read returning reset after cut() and new-epoch progress does not emit duplicate reset or rewind acked", async () => {
  const h = harness();
  await h.openAtHead();

  // Client requests older records while in epoch 1; SessionDO read is delayed.
  void h.clients.receive(
    h.ws,
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: CLIENT_METHODS.older, params: { sessionId: SESSION_ID, before: 2, limit: 10 } }),
  );
  await h.flush();
  const olderRead = h.deferred.shift()!;

  // Host cuts to epoch 2 (keep=1), commits records 2 and 3 in epoch 2, and client acks 3.
  h.cut(1);
  await h.commit();
  await h.ack(2);
  await h.commit();
  await h.ack(3);
  assert.deepEqual({ epoch: h.openRow()?.epoch, acked: h.openRow()?.acked }, { epoch: 2, acked: 3 });

  const resetsBefore = h.frames.filter((f) => f.method === CLIENT_METHODS.reset).length;
  // Stale older() read resolves with reset(epoch=2, keep=1) from when epoch 1 was cut.
  olderRead.resolve({ kind: "reset", epoch: 2, keep: 1 });
  await h.flush();

  const resetsAfter = h.frames.filter((f) => f.method === CLIENT_METHODS.reset).length;
  assert.equal(resetsAfter, resetsBefore, "must not send a duplicate reset when socket is already in epoch 2");
  assert.deepEqual({ epoch: h.openRow()?.epoch, acked: h.openRow()?.acked }, { epoch: 2, acked: 3 });
});

test("stale pump() read returning reset after cut() and new-epoch progress does not emit duplicate reset or rewind acked", async () => {
  const h = harness();
  await h.openAtHead();

  // Trigger an in-flight pump() read for epoch 1.
  h.addRecord();
  void h.clients.deliver([
    { kind: "session", session: { sessionId: SESSION_ID, epoch: 1, head: 3, updatedAt: Date.now(), cwd: "/w", title: "t" } as never },
  ]);
  await h.flush();
  const pumpRead = h.deferred.shift()!;

  // Cut moves the socket to epoch 2, and new-epoch records 2 and 3 are pushed from RecentRecords and acked.
  h.cut(1);
  await h.commit();
  await h.ack(2);
  await h.commit();
  await h.ack(3);

  const resetsBefore = h.frames.filter((f) => f.method === CLIENT_METHODS.reset).length;
  pumpRead.resolve({ kind: "reset", epoch: 2, keep: 1 });
  await h.flush();

  const resetsAfter = h.frames.filter((f) => f.method === CLIENT_METHODS.reset).length;
  assert.equal(resetsAfter, resetsBefore, "stale pump reset must not reset a socket already in epoch 2");
  assert.deepEqual({ epoch: h.openRow()?.epoch, acked: h.openRow()?.acked }, { epoch: 2, acked: 3 });
});

test("stale open() read completing after cut() neither poisons RecentRecords with dead epoch nor rewinds client_opens", async () => {
  const h = harness();
  await h.openAtHead();

  // Re-open window starts an async SessionDO read at epoch 1 (records 1..2).
  void h.clients.receive(
    h.ws,
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: CLIENT_METHODS.open, params: { hostId: HOST_ID, sessionId: SESSION_ID, window: { last: 10 } } }),
  );
  await h.flush();
  const openRead = h.deferred.shift()!;

  // While open() awaits SessionDO, host cuts to epoch 2 (keep=1) and commits record 2 in epoch 2.
  h.cut(1);
  await h.commit();
  await h.ack(2);
  const resetsBefore = h.frames.filter((f) => f.method === CLIENT_METHODS.reset).length;

  // Stale epoch-1 open() read resolves.
  openRead.resolve(openRead.res);
  await h.flush();
  while (h.deferred.length > 0) {
    const d = h.deferred.shift()!;
    d.resolve(d.res);
    await h.flush();
  }

  assert.equal(h.clients.recent.after(SESSION_ID, 1, 0), null, "RecentRecords must not be poisoned with dead epoch 1");
  assert.deepEqual(
    h.clients.recent.after(SESSION_ID, 2, 1)?.map((r) => r.cursor),
    [2],
    "RecentRecords must retain live epoch 2 records",
  );
  assert.equal(h.openRow()?.epoch, 2, "client_opens must remain on epoch 2");
  assert.equal(h.frames.filter((f) => f.method === CLIENT_METHODS.reset).length, resetsBefore, "must not emit a duplicate reset");
});
