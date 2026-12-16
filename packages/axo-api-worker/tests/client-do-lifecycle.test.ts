import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { WebSocket } from "ws";
import { harness, root, signInNative, type Harness, type NativeSession } from "./harness";
import { FakeTranscript, assistantMessage, connectHost, pairHost, userMessage } from "./account-support";

const FAULTY = resolve(root, "packages/axo-api-worker/tests/fixtures/client-do-faults.ts");

async function doStub<T>(h: Harness, binding: string, name: string): Promise<T> {
  const ns = (await h.mf.getDurableObjectNamespace(binding)) as unknown as {
    idFromName(n: string): unknown;
    get(id: unknown): T;
  };
  return ns.get(ns.idFromName(name));
}

class WsClient {
  readonly messages: Array<Record<string, any>> = [];
  private waiters: Array<() => void> = [];
  private nextId = 1;

  constructor(readonly ws: WebSocket) {
    ws.on("message", (raw) => {
      this.messages.push(JSON.parse(String(raw)));
      for (const w of this.waiters.splice(0)) w();
    });
  }

  static async open(h: Harness, session: NativeSession, clientId: string): Promise<WsClient> {
    const url = `${h.url.replace(/^http/, "ws")}api/v1/account/client?clientId=${encodeURIComponent(clientId)}`;
    const ws = new WebSocket(url, { headers: session.headers });
    await new Promise<void>((resolveOpen, reject) => {
      ws.once("open", () => resolveOpen());
      ws.once("error", reject);
    });
    return new WsClient(ws);
  }

  send(method: string, params: unknown, id?: number): void {
    this.ws.send(JSON.stringify({ jsonrpc: "2.0", method, params, ...(id === undefined ? {} : { id }) }));
  }

  async call(method: string, params: unknown): Promise<Record<string, any>> {
    const id = this.nextId++;
    this.send(method, params, id);
    return this.take((m) => m.id === id);
  }

  async take(predicate: (m: Record<string, any>) => boolean, timeoutMs = 2_500): Promise<Record<string, any>> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const idx = this.messages.findIndex(predicate);
      if (idx >= 0) return this.messages.splice(idx, 1)[0]!;
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`Timed out waiting for WS frame; seen=${JSON.stringify(this.messages)}`);
      await new Promise<void>((r) => {
        const t = setTimeout(r, Math.min(left, 200));
        this.waiters.push(() => { clearTimeout(t); r(); });
      });
    }
  }

  close(): void {
    this.ws.close();
  }
}

test("stale HTTP lease alarm firing after a WebSocket replaced the HTTP transport does not wipe live WebSocket subscriptions", async (t) => {
  const h = await harness({ entry: FAULTY });
  t.after(() => h.close());
  const session = await signInNative(h);
  const host = await pairHost(h, session);
  const daemon = await connectHost(h, session, host);
  t.after(() => daemon.close());
  const transcript = await FakeTranscript.create();
  await transcript.write(userMessage("first"));
  await daemon.call("axo.host.sync", { hostId: host.hostId, hostGeneration: host.hostGeneration, round: 1, sessions: [transcript.manifestRow()] });
  await daemon.call("axo.host.session.append", { sessionId: transcript.sessionId, epoch: 1, from: 1, header: transcript.transcript.header, records: transcript.records(1) });

  const clientId = `shared-${crypto.randomUUID()}`;
  const httpRes = await fetch(new URL(`api/v1/account/client/http?clientId=${clientId}`, h.url), {
    method: "POST",
    headers: { ...session.headers, "Content-Type": "application/json" },
    body: JSON.stringify({ connectionId: crypto.randomUUID(), action: "connect", after: 0 }),
  });
  assert.equal(httpRes.status, 200);

  const ws = await WsClient.open(h, session, clientId);
  t.after(() => ws.close());
  const hello = await ws.call("axo.client.hello", { protocolVersion: 2, clientId });
  assert.equal(hello.result.hosts[0].hostId, host.hostId);
  const opened = await ws.call("axo.client.session.open", { hostId: host.hostId, sessionId: transcript.sessionId, window: { last: 10 } });
  assert.equal(opened.result.records.length, 1);

  // Stale HTTP lease alarm fires while the WebSocket is live.
  const client = await doStub<{ runAlarm(): Promise<void> }>(h, "TEST_CLIENT_DO", `${session.accountId}:${clientId}`);
  await client.runAlarm();

  await transcript.write(assistantMessage("still alive after stale http alarm"));
  await daemon.call("axo.host.session.append", { sessionId: transcript.sessionId, epoch: 1, from: 2, records: transcript.records(2) });
  const live = await ws.take((m) => m.method === "axo.client.session.records", 2_500);
  assert.equal(live.params.records[0].cursor, 2);
});

test("a slow webSocketClose forget() does not unsubscribe a reconnected WebSocket from its hosts", async (t) => {
  const h = await harness({ entry: FAULTY });
  t.after(() => h.close());
  const session = await signInNative(h);
  const host = await pairHost(h, session);
  const daemon = await connectHost(h, session, host);
  t.after(() => daemon.close());
  const transcript = await FakeTranscript.create();
  await transcript.write(userMessage("first"));
  await daemon.call("axo.host.sync", { hostId: host.hostId, hostGeneration: host.hostGeneration, round: 1, sessions: [transcript.manifestRow()] });
  await daemon.call("axo.host.session.append", { sessionId: transcript.sessionId, epoch: 1, from: 1, header: transcript.transcript.header, records: transcript.records(1) });

  const clientId = `reconn-${crypto.randomUUID()}`;
  const ws1 = await WsClient.open(h, session, clientId);
  await ws1.call("axo.client.hello", { protocolVersion: 2, clientId });

  const hostDo = await doStub<{ injectHostFaults(f: { delayUnsubscribeMs?: number }): Promise<void> }>(
    h,
    "TEST_HOST_DO",
    `${session.accountId}:${host.hostId}`,
  );
  await hostDo.injectHostFaults({ delayUnsubscribeMs: 350 });
  ws1.close();
  await new Promise((r) => setTimeout(r, 40));

  const ws2 = await WsClient.open(h, session, clientId);
  t.after(() => ws2.close());
  await ws2.call("axo.client.hello", { protocolVersion: 2, clientId });
  await ws2.call("axo.client.session.open", { hostId: host.hostId, sessionId: transcript.sessionId, window: { last: 10 } });

  await new Promise((r) => setTimeout(r, 450));

  await transcript.write(assistantMessage("live after fast reconnect"));
  await daemon.call("axo.host.session.append", { sessionId: transcript.sessionId, epoch: 1, from: 2, records: transcript.records(2) });
  const live = await ws2.take((m) => m.method === "axo.client.session.records", 2_500);
  assert.equal(live.params.records[0].cursor, 2);
});

test("a concurrent append notice arriving while openSession awaits SessionDO.read is not hidden by a stale heads overwrite", async (t) => {
  const h = await harness({ entry: FAULTY });
  t.after(() => h.close());
  const session = await signInNative(h);
  const host = await pairHost(h, session);
  const daemon = await connectHost(h, session, host);
  t.after(() => daemon.close());
  const transcript = await FakeTranscript.create();
  await transcript.write(userMessage("first"));
  await daemon.call("axo.host.sync", { hostId: host.hostId, hostGeneration: host.hostGeneration, round: 1, sessions: [transcript.manifestRow()] });
  await daemon.call("axo.host.session.append", { sessionId: transcript.sessionId, epoch: 1, from: 1, header: transcript.transcript.header, records: transcript.records(1) });

  const clientId = `heads-${crypto.randomUUID()}`;
  const ws = await WsClient.open(h, session, clientId);
  t.after(() => ws.close());
  await ws.call("axo.client.hello", { protocolVersion: 2, clientId });

  const sessionDo = await doStub<{ injectSessionFaults(f: { delayReadReplyMs?: number }): Promise<void> }>(
    h,
    "TEST_SESSION_HISTORY",
    `${session.accountId}:${host.hostId}:${transcript.sessionId}`,
  );
  await sessionDo.injectSessionFaults({ delayReadReplyMs: 300 });
  const openPromise = ws.call("axo.client.session.open", { hostId: host.hostId, sessionId: transcript.sessionId, window: { last: 10 } });

  await new Promise((r) => setTimeout(r, 80));
  await transcript.write(assistantMessage("arrived mid-open"));
  await daemon.call("axo.host.session.append", { sessionId: transcript.sessionId, epoch: 1, from: 2, records: transcript.records(2) });

  const opened = await openPromise;
  assert.ok("result" in opened, `open must not fail when an append notice arrives mid-open: ${JSON.stringify(opened)}`);
  assert.equal(opened.result.records.length, 1, "open returned the pre-append snapshot (cursor 1)");
  const live = await ws.take((m) => m.method === "axo.client.session.records", 2_500);
  assert.equal(live.params.records[0].cursor, 2, "post-open pump must deliver record 2 instead of trusting regressed heads");
});
