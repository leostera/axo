import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ELICITATION_ERRORS, ELICITATION_HISTORY_METHOD, SYNC, elicitationHistorySchema,
  type Elicitation, type ElicitationHistoryRequest,
} from "@axo/protocol";
import { Peer } from "../testing/client";
import { ElicitationReplay } from "../src/elicitation-replay";
import { deliverHostNoticeBatch } from "../src/host-notice-delivery";
import type { HostNotice } from "../src/host-do";
import { harness, signIn } from "./harness";
import { connectClient, connectHost, FakeTranscript, pairHost, userMessage } from "./account-support";
import { objectRows } from "./storage";

test("requests and resolution bypass a stalled legacy follower without reordering ordinary notices", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const direct: HostNotice[][] = [];
  const targets = { direct: async (batch: HostNotice[]) => { direct.push(batch); },
    legacy: async () => { await gate; }, urgentFailure: () => assert.fail("no delivery error") };
  const requested: HostNotice = { kind: "elicitationRequested", elicitation: {
    id: "6c4e2f0a-1b2c-4d3e-8f9a-0b1c2d3e4f93", sessionId: "2a76c3e1-8b42-4f8d-9c15-1a2b3c4d5e6f",
    kind: "confirm", askedBy: "agent", message: "Fixture", createdAt: 1, expiresAt: 10_000 } };
  const ordinary: HostNotice = { kind: "presence", online: false, hostGeneration: null };
  const asking = deliverHostNoticeBatch([ordinary, requested], targets);
  assert.deepEqual(direct, [[requested]], "the legacy gate has not retired");
  const resolved: HostNotice = { kind: "elicitationResolved", resolved: {
    id: requested.elicitation.id, sessionId: requested.elicitation.sessionId, action: "accept" } };
  const answering = deliverHostNoticeBatch([resolved], targets);
  assert.deepEqual(direct, [[requested], [resolved]], "resolution is not stuck behind the older flush");
  release();
  await Promise.all([asking, answering]);
  assert.deepEqual(direct, [[requested], [resolved], [ordinary]]);
});

test("failure of urgent direct delivery never skips the legacy recipients", async () => {
  let failures = 0, legacy = 0;
  await deliverHostNoticeBatch([{ kind: "elicitationResolved", resolved: {
    id: "6c4e2f0a-1b2c-4d3e-8f9a-0b1c2d3e4f94", sessionId: "2a76c3e1-8b42-4f8d-9c15-1a2b3c4d5e6f", action: "cancel" } }], {
    direct: async () => { throw new Error("Closed direct socket"); },
    legacy: async () => { legacy++; },
    urgentFailure: () => { failures++; },
  });
  assert.equal(failures, 1);
  assert.equal(legacy, 1);
});

test("resolution wins both before and after a delayed subscription snapshot", () => {
  for (const resolveFirst of [true, false]) {
    const replay = new ElicitationReplay();
    const reading = replay.begin();
    const question: Elicitation = { id: "6c4e2f0a-1b2c-4d3e-8f9a-0b1c2d3e4f91", sessionId: "2a76c3e1-8b42-4f8d-9c15-1a2b3c4d5e6f", kind: "confirm", askedBy: "agent", message: "Fixture", createdAt: 1, expiresAt: 10_000 };
    if (resolveFirst) replay.resolve(question.id);
    reading.add("host", question);
    assert.deepEqual(replay.take(), [], "never send an incomplete snapshot");
    if (!resolveFirst) replay.resolve(question.id);
    reading.finish();
    assert.deepEqual(replay.take(), []);
  }
});

test("superseding or disconnecting a snapshot retires its catch-up authority", () => {
  const replay = new ElicitationReplay();
  const question: Elicitation = { id: "6c4e2f0a-1b2c-4d3e-8f9a-0b1c2d3e4f92", sessionId: "2a76c3e1-8b42-4f8d-9c15-1a2b3c4d5e6f", kind: "confirm", askedBy: "agent", message: "Fixture", createdAt: 1, expiresAt: 10_000 };
  const obsolete = replay.begin();
  const current = replay.begin();
  obsolete.add("old-host", question);
  obsolete.finish();
  assert.deepEqual(replay.take(), []);
  current.add("host", question);
  current.finish();
  assert.deepEqual(replay.take(), [{ hostId: "host", elicitation: question }]);
  assert.deepEqual(replay.take(), [], "a ready snapshot is consumed once");
  const disconnected = replay.begin();
  replay.clear();
  disconnected.add("host", question);
  disconnected.finish();
  assert.deepEqual(replay.take(), []);
});

/**
 * Elicitations through the cloud (RFD0029): what a Mac asks reaches every client its person has
 * open, including one that connects later; an answer goes from a person's client to the Mac and
 * nowhere else; and a Mac's own credential can neither see nor answer one.
 */

type Message = { id?: string | number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { code: number } };

async function until(peer: Peer, method: string): Promise<Record<string, unknown>> {
  for (;;) {
    const message = (await peer.next()) as Message;
    if (message.method === method) return message.params!;
  }
}

/** Whether `peer` gets a `method` notification within `ms`. */
async function hears(peer: Peer, method: string, ms = 400): Promise<boolean> {
  return Promise.race([until(peer, method).then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms))]);
}

async function fixture(t: { after(fn: () => unknown): void }) {
  const h = await harness();
  t.after(() => h.close());
  const session = await signIn(h);
  const host = await pairHost(h, session);
  const daemon = await connectHost(h, session, host);
  t.after(() => daemon.close());
  const elicitation: Elicitation = {
    id: crypto.randomUUID(), sessionId: crypto.randomUUID(), kind: "confirm", askedBy: "computerUse",
    message: "Delete the branch feat/old-ui?", createdAt: Date.now(), expiresAt: Date.now() + 300_000,
  };
  return { h, session, host, daemon, elicitation };
}

async function history(client: Peer, request: ElicitationHistoryRequest) {
  const reply = await client.call(ELICITATION_HISTORY_METHOD, request);
  assert.ok("result" in reply, JSON.stringify(reply));
  return elicitationHistorySchema.parse(reply.result);
}

test("history keeps the original transcript position and only the winning form reply in either delivery order", async t => {
  const { h, session, host, daemon, elicitation } = await fixture(t);
  const transcript = await FakeTranscript.create();
  const { sessionId } = transcript;
  const target = { hostId: host.hostId, sessionId };
  await transcript.write(userMessage("First"));
  assert.ok("result" in await daemon.call("axo.host.sync", { hostId: host.hostId, hostGeneration: host.hostGeneration,
    round: 1, sessions: [transcript.manifestRow()] }));
  const append = (from: number) => daemon.call("axo.host.session.append", {
    sessionId, epoch: 1, from, ...(from === 1 && { header: transcript.transcript.header }), records: transcript.records(from),
  });
  assert.ok("result" in await append(1));
  const clientId = "tab-" + crypto.randomUUID();
  const web = await Peer.connectHostClient(h.url, host.hostId, clientId, session.headers);
  t.after(() => web.close());
  assert.ok("result" in await web.call("axo.client.hello", { protocolVersion: 3, clientId, connection: 1 }));
  const fields = {
    plan: { type: "string", oneOf: [{ const: "a", title: "Alpha" }] },
    targets: { type: "array", title: "Targets", items: { anyOf: [{ const: "t", title: "Test" }, { const: "p", title: "Prod" }] } },
    ready: { type: "boolean" }, count: { type: "integer" },
  };
  const content = { plan: "a", targets: ["t", "p"], ready: false, count: 0 };
  for (const first of ["resolution", "ack"]) {
    const id = crypto.randomUUID();
    const form = { ...elicitation, sessionId, id, askedBy: "agent", kind: "form", title: "Deployment",
      form: { requestedSchema: { type: "object", properties: {
        ...fields, plan: { ...fields.plan, default: "unsubmitted" }, credential: { type: "string" }, link: { type: "string", format: "uri" },
      } } } };
    daemon.send({ jsonrpc: "2.0", method: "axo.elicitation.requested", params: form });
    await until(web, "axo.elicitation.requested");
    const read = async () => (await history(web, target)).entries.find(entry => entry.question.id === id);
    assert.equal(await read(), undefined);
    if (first === "resolution") {
      await transcript.write(userMessage("Second"));
      assert.ok("result" in await append(2));
    }

    const answer = web.call("axo.elicitation.resolve", { hostId: host.hostId, elicitationId: id, action: "accept",
      content: { ...content, credential: "private", link: "https://example.org", extra: "undeclared" } });
    const forwarded = await daemon.next() as Message;
    assert.equal(forwarded.method, "axo.elicitation.resolve");
    const resolve = async () => {
      daemon.send({ jsonrpc: "2.0", method: "axo.elicitation.resolved", params: { id, sessionId, action: "accept" } });
      return until(web, "axo.elicitation.resolved");
    };
    if (first === "resolution") {
      await resolve();
      assert.equal((await read())?.content, undefined, "an unconfirmed submission stays private");
    }
    daemon.send({ jsonrpc: "2.0", id: forwarded.id, result: { resolved: true } });
    assert.ok("result" in await answer);
    if (first === "ack") await resolve();
    else assert.deepEqual(await until(web, "axo.elicitation.resolved"), { ...target, id, action: "accept" });
    const entry = await read();
    assert.equal(entry?.epoch, 1);
    assert.equal(entry?.cursor, first === "resolution" ? 1 : 2);
    assert.deepEqual(entry?.question.form?.requestedSchema.properties, fields);
    assert.deepEqual(entry?.content, content);
  }
  const page = await history(web, target);
  assert.equal(page.entries.length, 2);
  assert.deepEqual(await history(web, { ...target, sessionId: crypto.randomUUID() }), { entries: [] });
  assert.ok("error" in await web.call(ELICITATION_HISTORY_METHOD, { ...target, hostId: crypto.randomUUID() }));
  daemon.close();
  await daemon.closed;
  const { client } = await connectClient(h, session);
  t.after(() => client.close());
  assert.deepEqual(await history(client, target), page);
});

test("a rejected submission cannot replace the local answer returned by the MCP tool", async t => {
  const { h, session, host, daemon, elicitation } = await fixture(t);
  const { client } = await connectClient(h, session);
  t.after(() => client.close());
  const { id, sessionId } = elicitation;
  const target = { hostId: host.hostId, sessionId };
  const requestedSchema = { type: "object", properties: { environment: { type: "string", title: "Environment" } } };
  const call = fetch(new URL("/mcp", h.url), {
    method: "POST", headers: { ...session.headers, "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
      name: "elicitation_create", arguments: { host: host.hostId, sessionId, mode: "form", requestedSchema, message: "Where?" },
    } }),
  });
  const forwarded = await daemon.next() as Message;
  assert.equal(forwarded.method, "axo.remote.mcp");
  daemon.send({ jsonrpc: "2.0", method: "axo.elicitation.requested", params: {
    ...elicitation, askedBy: "agent", kind: "form", message: "Where?", form: { requestedSchema },
  } });
  await until(client, "axo.elicitation.requested");
  daemon.answer("axo.elicitation.resolve", () => { throw { code: ELICITATION_ERRORS.notPending, message: "Already answered" }; });
  assert.ok("error" in await client.call("axo.elicitation.resolve", {
    hostId: host.hostId, elicitationId: id, action: "accept", content: { environment: "losing answer" },
  }));
  daemon.send({ jsonrpc: "2.0", method: "axo.elicitation.resolved", params: { sessionId, id, action: "accept" } });
  await until(client, "axo.elicitation.resolved");
  assert.equal((await history(client, target)).entries[0]?.content, undefined);
  const content = { environment: "Staging" };
  daemon.send({ jsonrpc: "2.0", id: forwarded.id, result: { response: {
    jsonrpc: "2.0", id: 1, result: { structuredContent: { id, action: "accept", content } },
  } } });
  assert.equal((await call).status, 200);
  await until(client, "axo.elicitation.resolved");
  assert.deepEqual((await history(client, target)).entries[0]?.content, content);
});

test("local form answers enrich only their already accepted request without exposing values in notifications", async t => {
  const { h, session, host, daemon, elicitation } = await fixture(t);
  const { client } = await connectClient(h, session);
  t.after(() => client.close());
  const { id, sessionId } = elicitation;
  const target = { hostId: host.hostId, sessionId };
  const requestedSchema = { type: "object", properties: { mode: { type: "string" } } };
  daemon.send({ jsonrpc: "2.0", method: "axo.elicitation.requested", params: {
    ...elicitation, kind: "form", form: { requestedSchema },
  } });
  await until(client, "axo.elicitation.requested");
  const send = (mode: string, sid = sessionId) => daemon.send({ jsonrpc: "2.0",
    method: "axo.elicitation.formAnswer", params: { id, sessionId: sid, content: { mode } } });
  send("early");
  daemon.send({ jsonrpc: "2.0", method: "axo.elicitation.resolved", params: { id, sessionId, action: "accept" } });
  await until(client, "axo.elicitation.resolved");
  assert.equal((await history(client, target)).entries[0]?.content, undefined);
  send("wrong session", crypto.randomUUID());
  send("local");
  assert.deepEqual(await until(client, "axo.elicitation.resolved"), { ...target, id, action: "accept" });
  send("replay");
  assert.deepEqual((await history(client, target)).entries[0]?.content, { mode: "local" });
});

test("sealed inputs and out-of-band URLs stay out of durable question history", async t => {
  const { h, session, host, daemon, elicitation } = await fixture(t);
  const { client } = await connectClient(h, session);
  t.after(() => client.close());
  const key = Buffer.alloc(65).toString("base64");
  const input = { key, app: "Browser", window: "Login", fields: [{ id: "f0", label: "Login", kind: "password" }] };
  daemon.answer("axo.elicitation.resolve", () => ({ resolved: true }));
  for (const request of [
    { ...elicitation, kind: "input", input },
    { ...elicitation, id: crypto.randomUUID(), kind: "url", url: { url: "https://example.org/login" } },
  ]) {
    daemon.send({ jsonrpc: "2.0", method: "axo.elicitation.requested", params: request });
    await until(client, "axo.elicitation.requested");
    const reply = await client.call("axo.elicitation.resolve", {
      hostId: host.hostId, elicitationId: request.id, action: "accept",
      ...(request.kind === "input" && { sealed: { enc: key, ciphertext: Buffer.from("example").toString("base64") } }),
    });
    assert.ok("result" in reply);
    daemon.send({ jsonrpc: "2.0", method: "axo.elicitation.resolved",
      params: { id: request.id, sessionId: request.sessionId, action: "accept" } });
    await until(client, "axo.elicitation.resolved");
  }
  assert.deepEqual(objectRows(h, "AxoHostDO", "SELECT * FROM elicitation_history"), []);
});

test("earlier questions page without gaps after a worker restart", async t => {
  const { h, session, host, elicitation } = await fixture(t);
  const ids = Array.from({ length: SYNC.clientRecords + 2 }, () => crypto.randomUUID());
  const { expiresAt, ...question } = elicitation;
  await h.restart(() => {
    objectRows(h, "AxoHostDO", `INSERT INTO elicitation_history
      (id, session_id, epoch, cursor, question, expires_at, action, answered_at)
      SELECT value, '${question.sessionId}', 1, 0, json_set('${JSON.stringify(question)}', '$.id', value),
        ${expiresAt}, 'decline', ${Date.now()} FROM json_each('${JSON.stringify(ids)}')`, true);
  });
  const { client } = await connectClient(h, session);
  t.after(() => client.close());
  const target = { hostId: host.hostId, sessionId: question.sessionId };
  const latest = await history(client, target);
  assert.ok(latest.before);
  const early = await history(client, { ...target, before: latest.before });
  assert.equal(early.before, undefined);
  assert.deepEqual([...early.entries, ...latest.entries].map(entry => entry.question.id), ids);
});

test("what a Mac asks reaches its person's clients, and their answer reaches the Mac", async (t) => {
  const { h, session, host, daemon, elicitation } = await fixture(t);
  const { client: phone } = await connectClient(h, session);
  t.after(() => phone.close());

  daemon.send({ jsonrpc: "2.0", method: "axo.elicitation.requested", params: elicitation });
  assert.deepEqual(await until(phone, "axo.elicitation.requested"), { hostId: host.hostId, elicitation });

  // A client that connects later gets it right after its hello.
  const { client: browser } = await connectClient(h, session);
  t.after(() => browser.close());
  assert.deepEqual(await until(browser, "axo.elicitation.requested"), { hostId: host.hostId, elicitation });

  const answer = phone.call("axo.elicitation.resolve", { hostId: host.hostId, elicitationId: elicitation.id, action: "accept" });
  const forwarded = (await daemon.next()) as Message;
  assert.equal(forwarded.method, "axo.elicitation.resolve");
  assert.deepEqual(forwarded.params, {
    target: { hostId: host.hostId, hostGeneration: host.hostGeneration }, elicitationId: elicitation.id, action: "accept",
  });
  daemon.send({ jsonrpc: "2.0", id: forwarded.id, result: { resolved: true } });
  assert.deepEqual(((await answer) as Message).result, { resolved: true });

  // The Mac says it is settled, and every client dismisses the card.
  const resolved = { id: elicitation.id, sessionId: elicitation.sessionId, action: "accept" };
  daemon.send({ jsonrpc: "2.0", method: "axo.elicitation.resolved", params: resolved });
  assert.deepEqual(await until(phone, "axo.elicitation.resolved"), { hostId: host.hostId, ...resolved });
  assert.deepEqual(await until(browser, "axo.elicitation.resolved"), { hostId: host.hostId, ...resolved });

  // Settled: a late answer never reaches the Mac.
  const late = (await browser.call("axo.elicitation.resolve", { hostId: host.hostId, elicitationId: elicitation.id, action: "decline" })) as Message;
  assert.equal(late.error?.code, ELICITATION_ERRORS.notPending);
});

test("all simultaneous person clients hear requests and resolution without opening the Session", async (t) => {
  const { h, session, host, daemon, elicitation } = await fixture(t);
  const { client: legacy } = await connectClient(h, session);
  t.after(() => legacy.close());
  const direct = async () => {
    const clientId = `tab-${crypto.randomUUID()}`;
    const client = await Peer.connectHostClient(h.url, host.hostId, clientId, session.headers);
    t.after(() => client.close());
    const hello = await client.call("axo.client.hello", { protocolVersion: 3, clientId, connection: 1 });
    assert.ok("result" in hello);
    return client;
  };
  const phone = await direct();
  const browser = await direct();
  daemon.send({ jsonrpc: "2.0", method: "axo.elicitation.requested", params: elicitation });
  for (const client of [legacy, phone, browser])
    assert.deepEqual(await until(client, "axo.elicitation.requested"), { hostId: host.hostId, elicitation });
  const later = await direct();
  assert.deepEqual(await until(later, "axo.elicitation.requested"), { hostId: host.hostId, elicitation });
  const answer = phone.call("axo.elicitation.resolve", { hostId: host.hostId, elicitationId: elicitation.id, action: "decline" });
  const forwarded = (await daemon.next()) as Message;
  assert.equal(forwarded.method, "axo.elicitation.resolve");
  daemon.send({ jsonrpc: "2.0", id: forwarded.id, result: { resolved: true } });
  assert.deepEqual(((await answer) as Message).result, { resolved: true });
  const resolved = { id: elicitation.id, sessionId: elicitation.sessionId, action: "decline" };
  daemon.send({ jsonrpc: "2.0", method: "axo.elicitation.resolved", params: resolved });
  for (const client of [legacy, phone, browser, later])
    assert.deepEqual(await until(client, "axo.elicitation.resolved"), { hostId: host.hostId, ...resolved });
});

test("a Mac's own credential neither sees nor answers what another Mac asks", async (t) => {
  const { h, session, host, daemon, elicitation } = await fixture(t);
  const laptop = await pairHost(h, session, "MacBook Pro");
  const laptopDaemon = await connectHost(h, session, laptop);
  t.after(() => laptopDaemon.close());
  const peers = await Peer.connectHostPeers(h.url, session.accountId, laptop.hostId, {
    Authorization: `Bearer ${laptop.credential}`, "X-Axo-Credential-Id": laptop.credentialId,
  });
  t.after(() => peers.close());
  const hello = (await peers.call("axo.client.hello", { protocolVersion: 2, clientId: `host-${laptop.hostId}` })) as Message;
  assert.ok("result" in hello);

  daemon.send({ jsonrpc: "2.0", method: "axo.elicitation.requested", params: elicitation });
  assert.equal(await hears(peers, "axo.elicitation.requested"), false);
  const refused = (await peers.call("axo.elicitation.resolve", { hostId: host.hostId, elicitationId: elicitation.id, action: "accept" })) as Message;
  assert.equal(refused.error?.code, ELICITATION_ERRORS.notAPerson);
  const direct = await Peer.connectPeerHostClient(h.url, session.accountId, laptop.hostId, host.hostId, {
    Authorization: `Bearer ${laptop.credential}`, "X-Axo-Credential-Id": laptop.credentialId,
  });
  t.after(() => direct.close());
  assert.ok("result" in await direct.call("axo.client.hello", { protocolVersion: 3, clientId: `host-${laptop.hostId}`, connection: 1 }));
  for (const peer of [peers, direct]) {
    const read = await peer.call(ELICITATION_HISTORY_METHOD, { hostId: host.hostId, sessionId: elicitation.sessionId });
    assert.ok("error" in read && read.error.code === ELICITATION_ERRORS.notAPerson);
  }
  assert.equal(await hears(daemon, "axo.elicitation.resolve"), false, "nothing reaches the Mac");
});

test("a Mac going offline dismisses what it asked; nothing is answered for it", async (t) => {
  const { h, session, host, daemon, elicitation } = await fixture(t);
  const { client } = await connectClient(h, session);
  t.after(() => client.close());
  daemon.send({ jsonrpc: "2.0", method: "axo.elicitation.requested", params: elicitation });
  await until(client, "axo.elicitation.requested");

  daemon.close();
  assert.deepEqual(await until(client, "axo.elicitation.resolved"), {
    hostId: host.hostId, id: elicitation.id, sessionId: elicitation.sessionId, action: "cancel",
  });
  const offline = (await client.call("axo.elicitation.resolve", { hostId: host.hostId, elicitationId: elicitation.id, action: "accept" })) as Message;
  assert.equal(offline.error?.code, -32005);
  assert.deepEqual(await history(client, { hostId: host.hostId, sessionId: elicitation.sessionId }), { entries: [] });
});

test("what a Mac asks outlives its object being evicted while its socket hibernates", async (t) => {
  const { h, session, host, daemon, elicitation } = await fixture(t);
  const { client: phone } = await connectClient(h, session);
  t.after(() => phone.close());
  daemon.send({ jsonrpc: "2.0", method: "axo.elicitation.requested", params: elicitation });
  await until(phone, "axo.elicitation.requested");

  // Production evicts an idle object and keeps its hibernated sockets: the Mac stays connected,
  // so it never sends what it asks again.
  for (const id of await h.mf.listDurableObjectIds("TEST_HOST_DO"))
    await h.mf.unsafeEvictDurableObject("api-test", "AxoHostDO", { id, webSockets: "hibernate" });

  // A client that connects now still hears what waits for its person.
  const { client: browser } = await connectClient(h, session);
  t.after(() => browser.close());
  assert.deepEqual(await until(browser, "axo.elicitation.requested"), { hostId: host.hostId, elicitation });

  // And an answer still reaches the Mac, over the socket that hibernated.
  const answer = browser.call("axo.elicitation.resolve", { hostId: host.hostId, elicitationId: elicitation.id, action: "accept" });
  const forwarded = (await daemon.next()) as Message;
  assert.equal(forwarded.method, "axo.elicitation.resolve");
  daemon.send({ jsonrpc: "2.0", id: forwarded.id, result: { resolved: true } });
  assert.deepEqual(((await answer) as Message).result, { resolved: true });

  // Once settled, it is gone for good: a client connecting after eviction does not hear it again.
  daemon.send({ jsonrpc: "2.0", method: "axo.elicitation.resolved", params: { id: elicitation.id, sessionId: elicitation.sessionId, action: "accept" } });
  await until(browser, "axo.elicitation.resolved");
  for (const id of await h.mf.listDurableObjectIds("TEST_HOST_DO"))
    await h.mf.unsafeEvictDurableObject("api-test", "AxoHostDO", { id, webSockets: "hibernate" });
  const { client: later } = await connectClient(h, session);
  t.after(() => later.close());
  assert.equal(await hears(later, "axo.elicitation.requested"), false);
});

test("a question past its expiry is not delivered, even if the Mac's resolved never came", async (t) => {
  const { h, session, daemon, elicitation } = await fixture(t);
  const soon = { ...elicitation, expiresAt: Date.now() + 300 };
  daemon.send({ jsonrpc: "2.0", method: "axo.elicitation.requested", params: soon });
  const { client: phone } = await connectClient(h, session);
  t.after(() => phone.close());
  await until(phone, "axo.elicitation.requested");

  await new Promise((done) => setTimeout(done, 400));
  const { client: later } = await connectClient(h, session);
  t.after(() => later.close());
  assert.equal(await hears(later, "axo.elicitation.requested"), false);
});
