import assert from "node:assert/strict";
import test from "node:test";
import {
  cancelInboxSubmission,
  drainHostInbox,
  enqueueOfflinePrompt,
  recordAgentOwnership,
  type DrainSendOutcome,
  type InboxSubmissionRecord,
  type KeystoneEnv,
  type KeystoneInboxTable,
} from "../src/mcp/inbox";

const ACCOUNT_ID = "00000000-0000-4000-8000-000000000001";
const HOST_ID = "00000000-0000-4000-8000-000000000002";
const CLIENT_ID = "client_test_1";
const AGENT_ID = "agt_test_1";

type StoredEntry = {
  key: unknown[];
  value: unknown;
  version: number;
  expiresAtMs?: number;
};

function createInMemoryKeystone() {
  let nowMs = 1_700_000_000_000;
  let lamport = 0;
  const store = new Map<string, StoredEntry>();
  let failQlenTx = 0;

  const encode = (key: readonly unknown[]) => JSON.stringify(key);
  const live = (k: string): StoredEntry | undefined => {
    const e = store.get(k);
    if (!e) return undefined;
    if (e.expiresAtMs !== undefined && e.expiresAtMs <= nowMs) {
      store.delete(k);
      return undefined;
    }
    return e;
  };
  const nextVer = () => ++lamport;

  const table: KeystoneInboxTable = {
    async get(key) {
      const e = live(encode(key));
      return (e ? { found: true, value: structuredClone(e.value), version: e.version } : { found: false }) as any;
    },
    async put(key, value, options) {
      const k = encode(key);
      const cur = live(k);
      if (options?.ifAbsent && cur) {
        return { swapped: false, value: cur.value, previous: cur.value, version: cur.version } as any;
      }
      if (options?.expectedVersion !== undefined && (!cur || cur.version !== options.expectedVersion)) {
        return { swapped: false, value: cur?.value, previous: cur?.value, version: cur?.version } as any;
      }
      const version = nextVer();
      const expiresAtMs = options?.ttlMs !== undefined ? nowMs + options.ttlMs : options?.expiresAtMs;
      store.set(k, { key: [...key], value: structuredClone(value), version, expiresAtMs });
      return { swapped: true, value: structuredClone(value), previous: cur?.value, version, expiresAtMs } as any;
    },
    async rm(key, options) {
      const k = encode(key);
      const cur = live(k);
      if (!cur) return { removed: false } as any;
      if (options?.expectedVersion !== undefined && cur.version !== options.expectedVersion) {
        return { removed: false, previous: cur.value, version: cur.version } as any;
      }
      store.delete(k);
      return { removed: true, previous: cur.value } as any;
    },
    async tx(request) {
      const checks = request.checks ?? [];
      for (let i = 0; i < checks.length; i++) {
        const chk = checks[i] as any;
        const cur = live(encode(chk.key));
        if (failQlenTx > 0 && Array.isArray(chk.key) && chk.key[2] === "qlen") {
          failQlenTx -= 1;
          if (cur) cur.version = nextVer();
          return {
            committed: false,
            conflict: { checkIndex: i, found: Boolean(cur), value: cur?.value, version: cur?.version },
          } as any;
        }
        if (chk.ifAbsent && cur) {
          return { committed: false, conflict: { checkIndex: i, found: true, value: cur.value, version: cur.version } } as any;
        }
        if (chk.ifExists && !cur) {
          return { committed: false, conflict: { checkIndex: i, found: false } } as any;
        }
        if ("expected" in chk && (!cur || JSON.stringify(cur.value) !== JSON.stringify(chk.expected))) {
          return { committed: false, conflict: { checkIndex: i, found: Boolean(cur), value: cur?.value, version: cur?.version } } as any;
        }
        if (chk.expectedVersion !== undefined && (!cur || cur.version !== chk.expectedVersion)) {
          return { committed: false, conflict: { checkIndex: i, found: Boolean(cur), value: cur?.value, version: cur?.version } } as any;
        }
      }
      const versions: number[] = [];
      for (const op of request.ops as any[]) {
        const k = encode(op.key);
        if (op.op === "put") {
          const version = nextVer();
          const expiresAtMs = op.ttlMs !== undefined ? nowMs + op.ttlMs : op.expiresAtMs;
          store.set(k, { key: [...op.key], value: structuredClone(op.value), version, expiresAtMs });
          versions.push(version);
        } else if (op.op === "rm") {
          store.delete(k);
          versions.push(nextVer());
        }
      }
      return { committed: true, version: versions.at(-1) ?? nextVer(), versions } as any;
    },
    async scan(target, options) {
      const prefix = Array.isArray(target) ? target : [];
      const entries: Array<{ key: unknown[]; value: unknown; version: number }> = [];
      for (const [k] of [...store.entries()]) {
        const e = live(k);
        if (!e) continue;
        if (prefix.every((seg, i) => e.key[i] === seg)) {
          entries.push({ key: e.key, value: structuredClone(e.value), version: e.version });
        }
      }
      entries.sort((a, b) => JSON.stringify(a.key).localeCompare(JSON.stringify(b.key)));
      return { entries: entries.slice(0, options?.limit ?? 64), cursor: null } as any;
    },
    async subscribe() {
      return { async next() { return { done: true, value: undefined }; }, close() {} } as any;
    },
  };

  const env: KeystoneEnv = { KEYSTONE: { open: () => table } };
  return {
    env,
    advanceMs: (ms: number) => { nowMs += ms; },
    setFailQlenTx: (n: number) => { failQlenTx = n; },
    peek: (key: unknown[]) => live(encode(key)),
  };
}

test("expired drainer finally block does not delete a newer drainer's active drain-lock", async () => {
  const ks = createInMemoryKeystone();
  await recordAgentOwnership(ks.env, ACCOUNT_ID, HOST_ID, CLIENT_ID, [{ id: AGENT_ID, status: "active" }]);
  const enq = await enqueueOfflinePrompt(ks.env, {
    accountId: ACCOUNT_ID,
    hostId: HOST_ID,
    clientId: CLIENT_ID,
    agentId: AGENT_ID,
    requestId: "req_lock_000001",
    text: "hello",
    delivery: "followUp",
  });
  assert.equal(enq.ok, true);

  let d1Entered!: () => void;
  const d1Ready = new Promise<void>((r) => { d1Entered = r; });
  let d1Resolve!: (o: DrainSendOutcome) => void;
  const d1Send = new Promise<DrainSendOutcome>((r) => { d1Resolve = r; });

  const d1Done = drainHostInbox(ks.env, {
    accountId: ACCOUNT_ID,
    hostId: HOST_ID,
    sendToHost: async () => {
      d1Entered();
      return await d1Send;
    },
  });
  await d1Ready;

  // Lease expires (30s TTL) while d1 is still in flight.
  ks.advanceMs(31_000);

  let d2Entered!: () => void;
  const d2Ready = new Promise<void>((r) => { d2Entered = r; });
  let d2Resolve!: (o: DrainSendOutcome) => void;
  const d2Send = new Promise<DrainSendOutcome>((r) => { d2Resolve = r; });

  const d2Done = drainHostInbox(ks.env, {
    accountId: ACCOUNT_ID,
    hostId: HOST_ID,
    sendToHost: async () => {
      d2Entered();
      return await d2Send;
    },
  });
  await d2Ready;

  const d2Lock = ks.peek(["h", HOST_ID, "drain-lock"]);
  assert.ok(d2Lock, "d2 must hold the active drain-lock");

  // d1 finishes after its lease expired: its finally block must NOT delete d2's lock,
  // and its stale rollback must NOT revert d2's in-flight claiming record to queued.
  d1Resolve({ kind: "offline" });
  await d1Done;

  const lockAfterD1 = ks.peek(["h", HOST_ID, "drain-lock"]);
  assert.ok(lockAfterD1, "d2's active drain-lock must still be held after d1 exits");
  assert.equal(lockAfterD1.version, d2Lock.version);

  const subAfterD1 = ks.peek(["h", HOST_ID, "sub", enq.submission.id])?.value as InboxSubmissionRecord;
  assert.equal(subAfterD1.state, "claiming", "d1's stale offline rollback must not revert d2's in-flight claim");

  d2Resolve({ kind: "accepted", axodSubmissionId: "axod_1", deliveredAt: "2026-12-16T00:00:00.000Z" });
  await d2Done;
});

test("cancelInboxSubmission returns busy rather than notFound under CAS contention or active claiming", async () => {
  const ks = createInMemoryKeystone();
  await recordAgentOwnership(ks.env, ACCOUNT_ID, HOST_ID, CLIENT_ID, [{ id: AGENT_ID, status: "active" }]);
  const enq = await enqueueOfflinePrompt(ks.env, {
    accountId: ACCOUNT_ID,
    hostId: HOST_ID,
    clientId: CLIENT_ID,
    agentId: AGENT_ID,
    requestId: "req_cancel_0001",
    text: "cancel me",
    delivery: "followUp",
  });
  assert.equal(enq.ok, true);

  // Case 1: CAS contention on qlen exhausts retries.
  ks.setFailQlenTx(10);
  const contended = await cancelInboxSubmission(ks.env, {
    accountId: ACCOUNT_ID,
    hostId: HOST_ID,
    clientId: CLIENT_ID,
    agentId: AGENT_ID,
    submissionId: enq.submission.id,
  });
  ks.setFailQlenTx(0);
  assert.notEqual(contended.kind, "notFound", "contended cancel must not misreport notFound for an existing submission");
  assert.equal(contended.kind, "busy");

  // Case 2: Submission is actively claiming while cancel runs.
  let entered!: () => void;
  const ready = new Promise<void>((r) => { entered = r; });
  let resolveSend!: (o: DrainSendOutcome) => void;
  const sendPromise = new Promise<DrainSendOutcome>((r) => { resolveSend = r; });
  const drainDone = drainHostInbox(ks.env, {
    accountId: ACCOUNT_ID,
    hostId: HOST_ID,
    sendToHost: async () => {
      entered();
      return await sendPromise;
    },
  });
  await ready;

  const whileClaiming = await cancelInboxSubmission(ks.env, {
    accountId: ACCOUNT_ID,
    hostId: HOST_ID,
    clientId: CLIENT_ID,
    agentId: AGENT_ID,
    submissionId: enq.submission.id,
  });
  assert.notEqual(whileClaiming.kind, "notFound", "cancel on claiming submission must not misreport notFound");
  assert.equal(whileClaiming.kind, "busy");

  resolveSend({ kind: "accepted", axodSubmissionId: "axod_2", deliveredAt: "2026-12-16T00:00:00.000Z" });
  await drainDone;
});

test("uncertain delivery outcome and settle CAS contention preserve claiming state and request retry", async () => {
  const ks = createInMemoryKeystone();
  await recordAgentOwnership(ks.env, ACCOUNT_ID, HOST_ID, CLIENT_ID, [{ id: AGENT_ID, status: "active" }]);
  const enq = await enqueueOfflinePrompt(ks.env, {
    accountId: ACCOUNT_ID,
    hostId: HOST_ID,
    clientId: CLIENT_ID,
    agentId: AGENT_ID,
    requestId: "req_retry_00001",
    text: "deliver me",
    delivery: "followUp",
  });
  assert.equal(enq.ok, true);

  // Settle fails CAS retries after host accepted: drain MUST request retryNeeded=true!
  ks.setFailQlenTx(10);
  const res = await drainHostInbox(ks.env, {
    accountId: ACCOUNT_ID,
    hostId: HOST_ID,
    sendToHost: async () => ({
      kind: "accepted",
      axodSubmissionId: "axod_3",
      deliveredAt: "2026-12-16T00:00:00.000Z",
    }),
  });
  ks.setFailQlenTx(0);
  assert.equal(res.retryNeeded, true, "failed settleInboxItem must set retryNeeded so HostDO schedules a retry");

  // Crash-recovered claiming record hitting offline on next drain must NOT roll back to queued
  // (otherwise cancelInboxSubmission would falsely report cancelled with no deliveredAt after axod ran it).
  const res2 = await drainHostInbox(ks.env, {
    accountId: ACCOUNT_ID,
    hostId: HOST_ID,
    sendToHost: async () => ({ kind: "offline" }),
  });
  assert.equal(res2.delivered, 0);
  const rec = ks.peek(["h", HOST_ID, "sub", enq.submission.id])?.value as InboxSubmissionRecord;
  assert.equal(rec.state, "claiming", "crash-recovered claiming item must not roll back to queued on offline");
});
