import assert from "node:assert/strict";
import { test } from "node:test";
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { harness, signIn, Peer, type AccountSession, type Harness } from "./harness";
import { connectHost, connectClient, pairHost, type PairedHost } from "./account-support";
import { objectRows } from "./storage";
import { ManagedAgentMetadata } from "../src/mcp/agent-metadata";
import type { SqlMetrics } from "./fixtures/counting-sql";

function hostSqlPath(h: Harness): string {
  const dir = join(h.storagePath, "do", "api-test-AxoHostDO");
  const file = readdirSync(dir).find((name) => name.endsWith(".sqlite") && name !== "metadata.sqlite");
  assert.ok(file, "expected AxoHostDO SQLite file");
  return join(dir, file);
}

const countingEntry = resolve(fileURLToPath(new URL(".", import.meta.url)), "fixtures/counting-sql.ts");

function makeSessionId(index: number): string {
  const hex = index.toString(16).padStart(12, "0");
  return `00000000-0000-4000-8000-${hex}`;
}

function makeMetadata(index: number) {
  return {
    name: `Session ${index}`,
    emoji: "🤖",
    folderName: "axo",
    hasAgent: true,
    createdAt: 1_700_000_000 + index,
    lastMessageAt: 1_700_010_000 + index,
    archived: false,
  };
}

const SAMPLE_CHAIN = `sha256:${"a".repeat(64)}`;

function makeManifestRow(index: number) {
  return {
    sessionId: makeSessionId(index),
    metadataVersion: 1,
    metadata: makeMetadata(index),
    format: "pi/3" as const,
    upload: { count: 5, chain: SAMPLE_CHAIN, heads: [] as string[] },
  };
}

function seedSessions(h: Harness, count: number): void {
  const db = new DatabaseSync(hostSqlPath(h));
  try {
    db.exec("BEGIN");
    const insertIndex = db.prepare(`INSERT OR REPLACE INTO session_index
      (session_id, metadata_json, metadata_version, missing, epoch, head, chain, verified, stored, status_changed_at)
      VALUES (?, ?, 1, 0, 1, 5, ?, 1, 5, ?)`);
    const insertMeta = db.prepare(`INSERT OR REPLACE INTO managed_agent_metadata
      (session_id, purpose, status_text, updated_at, agent_json)
      VALUES (?, ?, ?, ?, NULL)`);
    const iso = "2026-04-01T00:00:00.000Z";
    for (let i = 1; i <= count; i++) {
      const id = makeSessionId(i);
      insertIndex.run(id, JSON.stringify(makeMetadata(i)), SAMPLE_CHAIN, iso);
      if (i % 4 === 0) insertMeta.run(id, `Purpose ${i}`, `Idle ${i}`, iso);
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

async function hostMetrics(h: Harness, session: AccountSession, host: PairedHost, reset = false): Promise<SqlMetrics> {
  const ns = (await h.mf.getDurableObjectNamespace("TEST_HOST_DO")) as unknown as {
    idFromName(name: string): unknown;
    get(id: unknown): { fetch(url: string): Promise<Response> };
  };
  const stub = ns.get(ns.idFromName(`${session.accountId}:${host.hostId}`));
  const res = await stub.fetch(`https://host.internal/_test/metrics?reset=${reset ? "1" : "0"}`);
  return (await res.json()) as SqlMetrics;
}

async function clientMetrics(h: Harness, session: AccountSession, clientId: string, reset = false): Promise<SqlMetrics> {
  const ns = (await h.mf.getDurableObjectNamespace("TEST_CLIENT_DO")) as unknown as {
    idFromName(name: string): unknown;
    get(id: unknown): { fetch(url: string): Promise<Response> };
  };
  const stub = ns.get(ns.idFromName(`${session.accountId}:${clientId}`));
  const res = await stub.fetch(`https://client.internal/_test/metrics?reset=${reset ? "1" : "0"}`);
  return (await res.json()) as SqlMetrics;
}

test("AxoHostDO stays within strict SQLite row budgets with 1,000 sessions across wakes, syncs, reconnects, ticks, and failing followers", async (t) => {
  const SESSION_COUNT = 1_000;
  const h = await harness({ entry: countingEntry });
  t.after(() => h.close());
  const session = await signIn(h);
  const host = await pairHost(h, session);

  // First connect to initialize schema & identity, then seed 1,000 verified sessions and restart (simulating eviction).
  const initialDaemon = await connectHost(h, session, host);
  initialDaemon.close();
  await h.restart(() => {
    seedSessions(h, SESSION_COUNT);
  });

  // 1. Cold wake + daemon connect + 5 idle heartbeats must NOT full-scan session_index.
  const daemon = await connectHost(h, session, host);
  t.after(() => daemon.close());
  for (let i = 0; i < 5; i++) {
    const beat = await daemon.call("axo.host.heartbeat", { hostId: host.hostId, hostGeneration: host.hostGeneration });
    assert.ok("result" in beat, JSON.stringify(beat));
  }
  const wakeAndHeartbeats = await hostMetrics(h, session, host, true);
  assert.ok(wakeAndHeartbeats.rowsRead < 50, `expected <50 rowsRead on cold wake + 5 heartbeats, got ${wakeAndHeartbeats.rowsRead}`);
  assert.ok(wakeAndHeartbeats.rowsWritten <= 10, `expected <=10 rowsWritten on cold wake + 5 heartbeats, got ${wakeAndHeartbeats.rowsWritten}`);

  // 2. Three unchanged 1,000-session syncs + 20 client reconnects (10 protocol-3 + 10 protocol-2).
  const manifest = Array.from({ length: SESSION_COUNT }, (_, idx) => makeManifestRow(idx + 1));
  for (let round = 1; round <= 3; round++) {
    const synced = await daemon.call("axo.host.sync", {
      hostId: host.hostId,
      hostGeneration: host.hostGeneration,
      round,
      sessions: manifest,
    });
    assert.ok("result" in synced, JSON.stringify(synced));
    assert.equal((synced.result as { sessions: unknown[] }).sessions.length, SESSION_COUNT);
  }
  for (let i = 0; i < 10; i++) {
    const client = await Peer.connectHostClient(h.url, host.hostId, `tab-p3-${i}`, session.headers);
    const reply = await client.call("axo.client.hello", { protocolVersion: 3, clientId: `tab-p3-${i}`, connection: i + 1 });
    assert.ok("result" in reply, JSON.stringify(reply));
    assert.equal((reply.result as { sessions: unknown[] }).sessions.length, SESSION_COUNT);
    client.close();
  }
  for (let i = 0; i < 10; i++) {
    const client = await connectClient(h, session, `tab-p2-${i}`);
    assert.equal(client.hello.sessions.length, SESSION_COUNT);
    client.client.close();
  }
  const syncAndReconnects = await hostMetrics(h, session, host, true);
  // Before fix: ~69,000+ rowsRead (3x sync = 9,000; 20x reconnects * 3,000 = 60,000).
  // After fix: 1 bulk load of session_index (1,000) + 1 bulk load of managed_agent_metadata (250) + fragment reassembly.
  assert.ok(syncAndReconnects.rowsRead <= 1_700, `expected <=1700 rowsRead for 3 syncs + 20 reconnects, got ${syncAndReconnects.rowsRead}`);
  assert.ok(syncAndReconnects.rowsWritten <= 120, `expected <=120 rowsWritten for 3 syncs + 20 reconnects, got ${syncAndReconnects.rowsWritten}`);

  // 3. 50 progress ticks + 50 duplicate status ticks + stuck throwing behind=1 legacy follower.
  const targetSession = makeSessionId(1);
  // Seed a throwing follower marked behind=1 (simulating clientDisconnected / RPC failure storm).
  daemon.close();
  await h.restart(() => {
    objectRows(h, "AxoHostDO", `INSERT OR REPLACE INTO followers (client_do, behind) VALUES ('${session.accountId}:always-throws', 1)`, true);
  });
  const daemon2 = await connectHost(h, session, host);
  t.after(() => daemon2.close());
  // Prime initial status="ready" so the throwing follower enters exponential backoff, then reset metrics.
  daemon2.send({ jsonrpc: "2.0", method: "axo.host.session.status", params: { sessionId: targetSession, status: "ready", at: 1_700_020_000 } });
  await new Promise((r) => setTimeout(r, 150));
  await hostMetrics(h, session, host, true);

  for (let i = 0; i < 50; i++) {
    daemon2.send({ jsonrpc: "2.0", method: "axo.host.session.status", params: { sessionId: targetSession, status: "ready", at: 1_700_020_001 + i } });
  }
  for (let i = 0; i < 50; i++) {
    daemon2.send({
      jsonrpc: "2.0",
      method: "axo.host.session.progress",
      params: {
        sessionId: targetSession,
        slot: "message",
        snapshot: { text: `chunk ${i}` },
        at: 1_700_020_100 + i,
      },
    });
  }
  // Wait past noticeMs (75ms) and PROGRESS_SAVE_MS (1000ms) so coalesced flush + saveProgress run.
  await new Promise((r) => setTimeout(r, 1_150));

  const ticks = await hostMetrics(h, session, host, true);
  // Zero full-index reads, zero per-frame setAlarm writes, zero duplicate status writes, at most 1 progress_slots save!
  assert.ok(ticks.rowsRead <= 20, `expected <=20 rowsRead for 100 status/progress ticks, got ${ticks.rowsRead}`);
  assert.ok(ticks.rowsWritten <= 10, `expected <=10 rowsWritten for 100 status/progress ticks, got ${ticks.rowsWritten}`);
  assert.equal(ticks.setAlarms, 0, `expected 0 setAlarm calls on progress/status ticks, got ${ticks.setAlarms}`);
});

test("ManagedAgentMetadata skips no-op writes and N+1 reads on repeated 1,000-agent agents_list sweeps", async () => {
  const db = new DatabaseSync(":memory:");
  let rowsRead = 0;
  let rowsWritten = 0;
  let queries = 0;
  const sql = {
    exec(query: string, ...bindings: unknown[]) {
      queries += 1;
      const stmt = db.prepare(query);
      const reader = /^\s*(SELECT|WITH|PRAGMA)\b/i.test(query) || /\bRETURNING\b/i.test(query);
      if (reader) {
        const rows = stmt.all(...(bindings as never[])) as Record<string, unknown>[];
        rowsRead += rows.length;
        return {
          toArray: () => rows,
          one: () => rows[0],
          rowsRead: rows.length,
          rowsWritten: 0,
          [Symbol.iterator]: () => rows[Symbol.iterator](),
        };
      }
      const { changes } = stmt.run(...(bindings as never[]));
      rowsWritten += Number(changes);
      return {
        toArray: () => [],
        one: () => { throw new Error("empty"); },
        rowsRead: 0,
        rowsWritten: Number(changes),
        [Symbol.iterator]: () => [][Symbol.iterator](),
      };
    },
  } as unknown as SqlStorage;

  ManagedAgentMetadata.migrate(sql);
  const store = new ManagedAgentMetadata(sql, () => [], () => {});
  const agents = Array.from({ length: 1_000 }, (_, i) => ({
    id: makeSessionId(i + 1),
    sessionId: makeSessionId(i + 1),
    name: `Agent ${i + 1}`,
    harness: "pi",
    status: "idle",
    updatedAt: "2026-04-01T00:00:00.000Z",
  }));

  const runSweep = async () => {
    for (let page = 0; page < 10; page++) {
      const slice = agents.slice(page * 100, (page + 1) * 100);
      await store.call(
        {
          accountId: "00000000-0000-4000-8000-000000000001",
          clientId: "mcp-client-1",
          frame: { jsonrpc: "2.0", id: page + 1, method: "tools/call", params: { name: "agents_list", arguments: {} } },
          deadlineMs: 5_000,
          access: "all",
        },
        true,
        async () => ({
          result: {
            response: {
              jsonrpc: "2.0",
              id: page + 1,
              result: { structuredContent: { agents: slice } },
            },
          },
        }),
      );
    }
  };

  // Sweep 1 populates cache & DB.
  await runSweep();
  rowsRead = 0;
  rowsWritten = 0;
  queries = 0;

  // Sweeps 2 & 3 (2,000 agents returned unchanged) must execute ZERO SQLite reads or writes!
  await runSweep();
  await runSweep();
  assert.equal(queries, 0, `expected 0 SQL queries on repeated unchanged agents_list sweeps, got ${queries}`);
  assert.equal(rowsRead, 0, `expected 0 rowsRead on repeated unchanged agents_list sweeps, got ${rowsRead}`);
  assert.equal(rowsWritten, 0, `expected 0 rowsWritten on repeated unchanged agents_list sweeps, got ${rowsWritten}`);
});

test("AxoClientDO stays within strict SQLite budgets on 1,000-session notify and Watch HTTP empty polls", async (t) => {
  const SESSION_COUNT = 1_000;
  const h = await harness({ entry: countingEntry });
  t.after(() => h.close());
  const session = await signIn(h);
  const host = await pairHost(h, session);
  const initialDaemon = await connectHost(h, session, host);
  initialDaemon.close();
  await h.restart(() => {
    seedSessions(h, SESSION_COUNT);
  });

  const daemon = await connectHost(h, session, host);
  t.after(() => daemon.close());
  const clientId = "watch-budget-client";
  const connId = randomUUID();
  const httpPost = async (body: Record<string, unknown>) => {
    const res = await fetch(new URL(`api/v1/account/client/http?clientId=${clientId}`, h.url), {
      method: "POST",
      headers: { ...session.headers, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (res.status !== 200) {
      assert.fail(`HTTP client request failed: ${res.status} ${await res.text()}`);
    }
    return (await res.json()) as { frames: Array<{ sequence: number; frame: string }> };
  };

  await httpPost({ connectionId: connId, action: "connect", after: 0 });
  const helloPage = await httpPost({
    connectionId: connId,
    action: "send",
    after: 0,
    frame: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "axo.client.hello", params: { protocolVersion: 2, clientId } }),
  });
  let after = helloPage.frames.at(-1)?.sequence ?? 0;
  // Drain any remaining fragments of the 1,000-session hello reply.
  for (;;) {
    const next = await httpPost({ connectionId: connId, action: "send", after, frame: JSON.stringify({ jsonrpc: "2.0", method: "axo.client.ack", params: { sessionId: makeSessionId(1), cursor: 0 } }) });
    const latest = next.frames.at(-1)?.sequence ?? after;
    if (latest === after) break;
    after = latest;
  }

  // Reset ClientDO metrics and simulate a 1,000-session notify() batch delivered to this ClientDO.
  await clientMetrics(h, session, clientId, true);
  const clientNs = (await h.mf.getDurableObjectNamespace("TEST_CLIENT_DO")) as unknown as {
    idFromName(name: string): unknown;
    get(id: unknown): { notify(hostId: string, notices: unknown[]): Promise<boolean> };
  };
  const stub = clientNs.get(clientNs.idFromName(`${session.accountId}:${clientId}`));
  const notices = Array.from({ length: SESSION_COUNT }, (_, i) => ({
    kind: "session",
    session: {
      hostId: host.hostId,
      sessionId: makeSessionId(i + 1),
      metadata: makeMetadata(i + 1),
      epoch: 1,
      head: 5,
      status: "ready",
    },
  }));
  assert.equal(await stub.notify(host.hostId, notices), true);
  const afterNotify = await clientMetrics(h, session, clientId, true);
  // Before fix: 2,000+ SELECT * FROM open_sessions WHERE session_id = ? queries!
  // After fix: 0 open_sessions queries (cached in RAM), only http_frames writes for the outbound message.
  assert.ok(afterNotify.rowsRead <= 20, `expected <=20 rowsRead on 1000-session notify(), got ${afterNotify.rowsRead}`);

  // Drain queued notify frames, then check 10 consecutive empty HTTP sends (no frames queued).
  for (;;) {
    const page = await httpPost({ connectionId: connId, action: "send", after, frame: JSON.stringify({ jsonrpc: "2.0", method: "axo.client.ack", params: { sessionId: makeSessionId(1), cursor: 0 } }) });
    const latest = page.frames.at(-1)?.sequence ?? after;
    if (latest === after) break;
    after = latest;
  }
  await clientMetrics(h, session, clientId, true);
  for (let i = 0; i < 10; i++) {
    const page = await httpPost({
      connectionId: connId,
      action: "send",
      after,
      frame: JSON.stringify({ jsonrpc: "2.0", method: "axo.client.ack", params: { sessionId: makeSessionId(1), cursor: 0 } }),
    });
    assert.equal(page.frames.length, 0);
  }
  const emptyHttp = await clientMetrics(h, session, clientId, true);
  // Zero attachment rewrites, zero redundant lease_until writes, zero http_frames deletes/reads!
  assert.equal(emptyHttp.rowsRead, 0, `expected 0 rowsRead on 10 empty HTTP frames, got ${emptyHttp.rowsRead}`);
  assert.equal(emptyHttp.rowsWritten, 0, `expected 0 rowsWritten on 10 empty HTTP frames, got ${emptyHttp.rowsWritten}`);
});
