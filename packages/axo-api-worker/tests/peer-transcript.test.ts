import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test, type TestContext } from "node:test";
import {
  BRANCH_METHOD,
  PI3_FORMAT,
  pi3Entry,
  pi3HeaderHash,
  pi3RecordHash,
  type ClientRecord,
} from "@axo/protocol";
import { cloudHostId } from "../src/cloud-host";
import {
  computePeerBranchHash,
  hasDatalessImageBlock,
  stripDatalessImageBlocksFromLine,
  stripDatalessImageBlocksFromRecords,
} from "../src/peer-transcript";
import { Peer } from "../testing/client";
import { connectClient, connectHost, FakeTranscript, pairHost } from "./account-support";
import { harness, signIn, type AccountSession } from "./harness";

type Wire = Record<string, any>;
const API_KEY = "test-anthropic-peer-mitigation-key";
const event = (type: string, fields: Wire = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
const answer = (text: string) =>
  event("message_start", { message: { usage: { input_tokens: 10, output_tokens: 0 } } })
  + event("content_block_start", { index: 0, content_block: { type: "text", text: "" } })
  + event("content_block_delta", { index: 0, delta: { type: "text_delta", text } })
  + event("content_block_stop", { index: 0 })
  + event("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 6 } })
  + event("message_stop");

class FakeAnthropic {
  readonly requests: Wire[] = [];
  readonly replies: string[] = [];
  async handle(request: Request): Promise<Response | undefined> {
    if (request.url === "https://api.anthropic.com/v1/models") {
      return Response.json({ data: [{ id: "claude-sonnet-4-6", display_name: "claude-sonnet-4-6" }] });
    }
    if (request.url !== "https://api.anthropic.com/v1/messages") return undefined;
    this.requests.push(await request.json() as Wire);
    const body = this.replies.shift();
    assert.notEqual(body, undefined, "unexpected extra provider invocation");
    return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
  }
}

async function call<T = Wire>(peer: Peer, method: string, params: unknown): Promise<T> {
  const reply = await peer.call(method, params);
  assert.ok("result" in reply, `${method}: ${JSON.stringify(reply)}`);
  return reply.result as T;
}

async function waitFor<T>(read: () => Promise<T>, matches: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 8_000;
  let value: T;
  do {
    value = await read();
    if (matches(value)) return value;
    await new Promise(resolve => setTimeout(resolve, 20));
  } while (Date.now() < deadline);
  assert.fail(`condition not reached: ${JSON.stringify(value)}`);
}

test("stripDatalessImageBlocksFromLine strips Cloud asset image blocks, preserves inline base64 and text lines", () => {
  const hex = "a".repeat(64);
  const canonicalText = `check this\n\n[Attached image: shot.png at axo://assets/${hex} axo-asset:sha256:${hex}]`;

  // Cloud user message with canonical text + lightweight data-less image block.
  const cloudLine = JSON.stringify({
    type: "message",
    id: "m1",
    parentId: null,
    message: {
      role: "user",
      content: [
        { type: "text", text: canonicalText },
        { type: "image", asset: `sha256:${hex}`, mimeType: "image/png", name: "shot.png", size: 42 },
      ],
    },
  });
  assert.equal(hasDatalessImageBlock(cloudLine), true);
  const stripped = stripDatalessImageBlocksFromLine(cloudLine);
  const parsed = JSON.parse(stripped);
  assert.deepEqual(parsed.message.content, [{ type: "text", text: canonicalText }]);

  // Data-less image-only message (no text block) gets a safe placeholder text block.
  const imageOnly = JSON.stringify({
    type: "message",
    id: "m2",
    parentId: "m1",
    message: {
      role: "user",
      content: [
        { type: "image", asset: `sha256:${hex}`, mimeType: "image/png", name: "only.png", size: 10 },
        { type: "image", data: "", mimeType: "image/png" },
      ],
    },
  });
  const strippedOnly = JSON.parse(stripDatalessImageBlocksFromLine(imageOnly));
  assert.deepEqual(strippedOnly.message.content, [{ type: "text", text: "[Attached image omitted on fork]" }]);

  // Inline base64 image block is preserved verbatim (exact string reference).
  const inlineLine = JSON.stringify({
    type: "message",
    id: "m3",
    parentId: "m2",
    message: {
      role: "user",
      content: [
        { type: "text", text: "from mac" },
        { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
      ],
    },
  });
  assert.equal(hasDatalessImageBlock(inlineLine), false);
  assert.equal(stripDatalessImageBlocksFromLine(inlineLine), inlineLine);

  // Mixed inline base64 + data-less image preserves inline base64 and removes only data-less.
  const mixedLine = JSON.stringify({
    type: "message",
    id: "m4",
    parentId: "m3",
    message: {
      role: "user",
      content: [
        { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
        { type: "image", asset: `sha256:${hex}`, mimeType: "image/png", name: "cloud.png", size: 9 },
      ],
    },
  });
  assert.deepEqual(JSON.parse(stripDatalessImageBlocksFromLine(mixedLine)).message.content, [
    { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
  ]);

  // Non-message records are never touched.
  const custom = JSON.stringify({ type: "custom", id: "c1", parentId: "m4", customType: "axo.command.queued", data: { image: true } });
  assert.equal(stripDatalessImageBlocksFromLine(custom), custom);

  // stripDatalessImageBlocksFromRecords never mutates the source ClientRecord objects.
  const original: ClientRecord = { cursor: 1, id: "m1", format: PI3_FORMAT, line: cloudLine, hash: `sha256:${"b".repeat(64)}` };
  const result = stripDatalessImageBlocksFromRecords([original]);
  assert.equal(original.line, cloudLine);
  assert.notEqual(result[0]!.line, cloudLine);
  assert.equal(result[0]!.cursor, 1);
  assert.equal(result[0]!.id, "m1");
});

test("computePeerBranchHash computes the stripped pi/3 Merkle DAG hash across parentId chains", async () => {
  const header = JSON.stringify({ type: "session", version: 3, id: "s1", cwd: "/cloud" });
  const headerHash = await pi3HeaderHash(header);
  const hex = "c".repeat(64);

  const line1 = JSON.stringify({
    type: "message",
    id: "u1",
    parentId: null,
    message: {
      role: "user",
      content: [
        { type: "text", text: `look\n\n[Attached image: shot.png at axo://assets/${hex} axo-asset:sha256:${hex}]` },
        { type: "image", asset: `sha256:${hex}`, mimeType: "image/png", name: "shot.png", size: 12 },
      ],
    },
  });
  const line2 = JSON.stringify({
    type: "message",
    id: "a1",
    parentId: "u1",
    message: { role: "assistant", content: [{ type: "text", text: "Looks great" }] },
  });

  // Canonical (unstripped) hashes as stored in AxoSessionDO.
  const rawHashes = new Map<string, string>();
  const h1Raw = await pi3RecordHash(headerHash, line1, pi3Entry(line1)!, id => rawHashes.get(id));
  rawHashes.set("u1", h1Raw);
  const h2Raw = await pi3RecordHash(headerHash, line2, pi3Entry(line2)!, id => rawHashes.get(id));
  rawHashes.set("a1", h2Raw);

  // Expected stripped hashes as computed by PiForkHistory::branch on a peer daemon's mirror.
  const stripped1 = stripDatalessImageBlocksFromLine(line1);
  const strippedHashes = new Map<string, string>();
  const h1Stripped = await pi3RecordHash(headerHash, stripped1, pi3Entry(stripped1)!, id => strippedHashes.get(id));
  strippedHashes.set("u1", h1Stripped);
  const h2Stripped = await pi3RecordHash(headerHash, line2, pi3Entry(line2)!, id => strippedHashes.get(id));
  strippedHashes.set("a1", h2Stripped);

  assert.notEqual(h1Stripped, h1Raw);
  assert.notEqual(h2Stripped, h2Raw, "parentId Merkle chain propagates the stripped hash to later records");

  const records: ClientRecord[] = [
    { cursor: 1, id: "u1", format: PI3_FORMAT, line: line1, hash: h1Raw },
    { cursor: 2, id: "a1", format: PI3_FORMAT, line: line2, hash: h2Raw },
  ];
  const readPage = async (after: number, limit: number) => ({
    kind: "records" as const,
    epoch: 1,
    count: records.length,
    records: records.slice(after, after + limit),
    older: null,
    header,
  });

  assert.equal(await computePeerBranchHash(readPage, 1, 1), h1Stripped);
  assert.equal(await computePeerBranchHash(readPage, 1, 2), h2Stripped);
  assert.equal(await computePeerBranchHash(readPage, 2, 2), undefined, "wrong epoch returns undefined");
});

test("Cloud transcripts strip data-less image blocks for peer daemons while preserving Web, Cloud->Cloud, and Mac->Mac inline images", async (t: TestContext) => {
  const provider = new FakeAnthropic();
  const h = await harness({ outbound: request => provider.handle(request) });
  t.after(() => h.close());
  const session: AccountSession = await signIn(h);
  const cloudId = await cloudHostId(session.accountId);

  // Connect Anthropic provider for Axo Cloud.
  const connectRes = await fetch(new URL("api/v1/account/providers", h.url), {
    method: "POST",
    headers: { ...session.headers, "Content-Type": "application/json" },
    body: JSON.stringify({ op: "connectApiKey", provider: "anthropic", apiKey: API_KEY }),
  });
  assert.equal(connectRes.status, 200, await connectRes.clone().text());

  // Pair two physical hosts (Mac A and Mac B) to verify peer mirroring + branch + Mac->Mac inline images.
  const macA = await pairHost(h, session, "Mac A");
  const macB = await pairHost(h, session, "Mac B");
  const daemonA = await connectHost(h, session, macA);
  t.after(() => daemonA.close());
  const daemonB = await connectHost(h, session, macB);
  t.after(() => daemonB.close());

  const credA = { Authorization: `Bearer ${macA.credential}`, "X-Axo-Credential-Id": macA.credentialId };
  const credB = { Authorization: `Bearer ${macB.credential}`, "X-Axo-Credential-Id": macB.credentialId };

  // Upload a PNG asset to the account.
  const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
  const pngHex = createHash("sha256").update(pngBytes).digest("hex");
  const uploadRes = await fetch(new URL(`api/v1/account/assets/${pngHex}`, h.url), {
    method: "PUT",
    headers: { ...session.headers, "Content-Type": "image/png", "X-Axo-Asset-Name": "board.png" },
    body: pngBytes as BodyInit,
  });
  assert.equal(uploadRes.status, 201, await uploadRes.clone().text());
  const stored = await uploadRes.json() as { asset: string; name: string; mimeType: string; size: number };
  const storedAsset = { asset: stored.asset, name: stored.name, mimeType: stored.mimeType, size: stored.size };

  // Create a Cloud session and run a multimodal turn via a person client (protocol 2).
  const { client: webClient } = await connectClient(h, session, `tab-${crypto.randomUUID()}`);
  t.after(() => webClient.close());
  const created = await call<{ session: { sessionId: string } }>(webClient, "axo.client.command", {
    hostId: cloudId,
    method: "axo.remote.session.create",
    params: { target: { hostId: cloudId, hostGeneration: cloudId }, name: "Cloud Image Session" },
  });
  const cloudSessionId = created.session.sessionId;

  provider.replies.push(answer("I see the whiteboard diagram."));
  await call(webClient, "axo.client.command", {
    hostId: cloudId,
    method: "axo.remote.session.prompt",
    params: {
      target: { hostId: cloudId, hostGeneration: cloudId },
      sessionId: cloudSessionId,
      text: "What is on this board?",
      commandId: crypto.randomUUID(),
      attachments: [storedAsset],
    },
  });

  // Wait until the assistant response is committed on Axo Cloud.
  const waitHead = () => waitFor(
    async () => {
      const opened = await call<{ epoch: number; records: ClientRecord[]; cursor: number }>(webClient, "axo.client.session.open", {
        hostId: cloudId,
        sessionId: cloudSessionId,
        window: { last: 50 },
      });
      return opened;
    },
    opened => opened.records.some(r => {
      const e = JSON.parse(r.line);
      return e.type === "message" && e.message?.role === "assistant";
    }),
  );
  const webOpened = await waitHead();
  const cloudEpoch = webOpened.epoch;
  const cloudHead = webOpened.cursor;

  // 1. Web (person: true, protocol 2 & protocol 3) STILL sees the lightweight asset image block.
  const webUserRecord = webOpened.records.find(r => {
    const e = JSON.parse(r.line);
    return e.type === "message" && e.message?.role === "user";
  });
  assert.ok(webUserRecord, "expected user record in Web open");
  const webUserContent = JSON.parse(webUserRecord.line).message.content as Wire[];
  assert.equal(webUserContent.some(b => b.type === "image" && b.asset === storedAsset.asset), true);

  const webP3Id = `tab-${crypto.randomUUID()}`;
  const webDirect = await Peer.connectHostClient(h.url, cloudId, webP3Id, session.headers);
  t.after(() => webDirect.close());
  await call(webDirect, "axo.client.hello", { protocolVersion: 3, clientId: webP3Id, connection: 1 });
  const webDirectOpen = await call<{ records: ClientRecord[] }>(webDirect, "axo.client.session.open", {
    hostId: cloudId,
    sessionId: cloudSessionId,
    window: { last: 50 },
  });
  const webDirectUser = webDirectOpen.records.find(r => JSON.parse(r.line).type === "message" && JSON.parse(r.line).message?.role === "user");
  assert.ok(webDirectUser);
  assert.equal(
    (JSON.parse(webDirectUser.line).message.content as Wire[]).some(b => b.type === "image" && b.asset === storedAsset.asset),
    true,
    "person protocol-3 client still receives lightweight cloud image block",
  );

  // 2. Peer daemon (protocol 3, person: false) opening from cursor 0 receives STRIPPED line + canonical text line.
  const peerP3 = await Peer.connectPeerHostClient(h.url, session.accountId, macA.hostId, cloudId, credA);
  t.after(() => peerP3.close());
  await call(peerP3, "axo.client.hello", { protocolVersion: 3, clientId: `host-${macA.hostId}`, connection: 1 });
  const peerP3Open = await call<{ epoch: number; header?: string; records: ClientRecord[]; cursor: number }>(peerP3, "axo.client.session.open", {
    hostId: cloudId,
    sessionId: cloudSessionId,
    have: { epoch: cloudEpoch, cursor: 0 },
  });
  assert.ok(peerP3Open.header, "peer open from 0 includes pi/3 header");
  const peerP3User = peerP3Open.records.find(r => JSON.parse(r.line).type === "message" && JSON.parse(r.line).message?.role === "user");
  assert.ok(peerP3User);
  const peerP3Content = JSON.parse(peerP3User.line).message.content as Wire[];
  assert.equal(peerP3Content.some(b => b.type === "image"), false, "protocol-3 peer daemon must not receive data-less image blocks");
  assert.match(peerP3Content[0]!.text, /\[Attached image: board\.png at axo:\/\/assets\//);

  // 2b. Peer daemon `older` pagination also strips data-less image blocks.
  const peerOlder = await call<{ records: ClientRecord[] }>(peerP3, "axo.client.session.older", {
    sessionId: cloudSessionId,
    before: cloudHead + 1,
    limit: 50,
  });
  const peerOlderUser = peerOlder.records.find(r => JSON.parse(r.line).type === "message" && JSON.parse(r.line).message?.role === "user");
  assert.ok(peerOlderUser);
  assert.equal(
    (JSON.parse(peerOlderUser.line).message.content as Wire[]).some(b => b.type === "image"),
    false,
    "protocol-3 peer older() must not return data-less image blocks",
  );

  // 3. Peer daemon (protocol 2, AxoClientDO, isPeerClientId) also receives STRIPPED line.
  const peerP2 = await Peer.connectHostPeers(h.url, session.accountId, macA.hostId, credA);
  t.after(() => peerP2.close());
  await call(peerP2, "axo.client.hello", { protocolVersion: 2, clientId: `host-${macA.hostId}` });
  const peerP2Open = await call<{ records: ClientRecord[] }>(peerP2, "axo.client.session.open", {
    hostId: cloudId,
    sessionId: cloudSessionId,
    have: { epoch: cloudEpoch, cursor: 0 },
  });
  const peerP2User = peerP2Open.records.find(r => JSON.parse(r.line).type === "message" && JSON.parse(r.line).message?.role === "user");
  assert.ok(peerP2User);
  assert.equal(
    (JSON.parse(peerP2User.line).message.content as Wire[]).some(b => b.type === "image"),
    false,
    "protocol-2 peer daemon must not receive data-less image blocks",
  );

  // 4. Shared RAM cache safety: a person client opening AFTER the peer daemon still gets the unstripped image block.
  const webAfterPeerId = `tab-${crypto.randomUUID()}`;
  const webAfterPeer = await Peer.connectHostClient(h.url, cloudId, webAfterPeerId, session.headers);
  t.after(() => webAfterPeer.close());
  await call(webAfterPeer, "axo.client.hello", { protocolVersion: 3, clientId: webAfterPeerId, connection: 1 });
  const webAfterOpen = await call<{ records: ClientRecord[] }>(webAfterPeer, "axo.client.session.open", {
    hostId: cloudId,
    sessionId: cloudSessionId,
    window: { last: 50 },
  });
  const webAfterUser = webAfterOpen.records.find(r => JSON.parse(r.line).type === "message" && JSON.parse(r.line).message?.role === "user");
  assert.ok(webAfterUser);
  assert.equal(
    (JSON.parse(webAfterUser.line).message.content as Wire[]).some(b => b.type === "image" && b.asset === storedAsset.asset),
    true,
    "HostClients.recent cache stays unmutated for person clients",
  );

  // 5. Live push (committed -> sendBatch) strips newly appended Cloud image turns for connected peer daemons.
  provider.replies.push(answer("Second turn with image."));
  const livePrompt = call(webClient, "axo.client.command", {
    hostId: cloudId,
    method: "axo.remote.session.prompt",
    params: {
      target: { hostId: cloudId, hostGeneration: cloudId },
      sessionId: cloudSessionId,
      text: "Check again",
      commandId: crypto.randomUUID(),
      attachments: [storedAsset],
    },
  });
  const livePeerRecords: ClientRecord[] = [];
  await livePrompt;
  const collectUntilTurn2 = async () => {
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      const frame = await peerP3.next() as Wire;
      if (frame.method === "axo.client.session.records" && frame.params?.sessionId === cloudSessionId) {
        const batch = frame.params.records as ClientRecord[];
        livePeerRecords.push(...batch);
        peerP3.send({ jsonrpc: "2.0", method: "axo.client.session.ack", params: { sessionId: cloudSessionId, cursor: frame.params.cursor } });
        if (livePeerRecords.some(r => JSON.parse(r.line).type === "message" && JSON.parse(r.line).message?.role === "assistant")) {
          return;
        }
      }
    }
    assert.fail("did not receive live turn 2 records on peer socket");
  };
  await collectUntilTurn2();
  const liveUser = livePeerRecords.find(r => JSON.parse(r.line).type === "message" && JSON.parse(r.line).message?.role === "user");
  assert.ok(liveUser);
  assert.equal(
    (JSON.parse(liveUser.line).message.content as Wire[]).some(b => b.type === "image"),
    false,
    "live sendBatch strips data-less image blocks for peer daemons",
  );

  // 6. Pre-deploy mirror self-healing: Mac B reconnects claiming have: { epoch, cursor: cloudHead } without ever
  //    having been sanitized -> Cloud HostDO sends axo.client.session.reset (keep: 0) and streams stripped records;
  //    a second reconnect from Mac B hits openAtHead with NO reset!
  const peerB = await Peer.connectPeerHostClient(h.url, session.accountId, macB.hostId, cloudId, credB);
  t.after(() => peerB.close());
  await call(peerB, "axo.client.hello", { protocolVersion: 3, clientId: `host-${macB.hostId}`, connection: 1 });
  const peerBFrames: Wire[] = [];
  const openPromise = peerB.call("axo.client.session.open", {
    hostId: cloudId,
    sessionId: cloudSessionId,
    have: { epoch: cloudEpoch, cursor: cloudHead },
  });
  const resetFrame = await peerB.next() as Wire;
  peerBFrames.push(resetFrame);
  assert.equal(resetFrame.method, "axo.client.session.reset");
  assert.deepEqual(resetFrame.params, { sessionId: cloudSessionId, epoch: cloudEpoch, keep: 0 });
  const peerBReply = await openPromise;
  assert.ok("result" in peerBReply, JSON.stringify(peerBReply));
  const peerBOpen = peerBReply.result as { records: ClientRecord[]; cursor: number };
  assert.ok(peerBOpen.records.length > 0 && peerBOpen.records[0]!.cursor === 1);
  assert.equal(
    peerBOpen.records.some(r => hasDatalessImageBlock(r.line)),
    false,
    "reset re-streamed only sanitized records",
  );
  peerB.close();

  // Second reconnect for Mac B at current head: already sanitized -> no reset, records: [].
  const finalHead = peerBOpen.cursor;
  const peerB2 = await Peer.connectPeerHostClient(h.url, session.accountId, macB.hostId, cloudId, credB);
  t.after(() => peerB2.close());
  await call(peerB2, "axo.client.hello", { protocolVersion: 3, clientId: `host-${macB.hostId}`, connection: 2 });
  const secondOpen = await call<{ records: ClientRecord[]; cursor: number }>(peerB2, "axo.client.session.open", {
    hostId: cloudId,
    sessionId: cloudSessionId,
    have: { epoch: cloudEpoch, cursor: finalHead },
  });
  assert.deepEqual(secondOpen.records, [], "second reconnect hits openAtHead with no redundant reset");

  // 6b. Clean Cloud session (no data-less image blocks): peer daemon reconnecting with have.cursor > 0
  //     does NOT trigger a reset and hits openAtHead cleanly.
  const cleanCreated = await call<{ session: { sessionId: string } }>(webClient, "axo.client.command", {
    hostId: cloudId,
    method: "axo.remote.session.create",
    params: { target: { hostId: cloudId, hostGeneration: cloudId }, name: "Clean Text Session" },
  });
  const cleanId = cleanCreated.session.sessionId;
  provider.replies.push(answer("Plain text reply."));
  await call(webClient, "axo.client.command", {
    hostId: cloudId,
    method: "axo.remote.session.prompt",
    params: {
      target: { hostId: cloudId, hostGeneration: cloudId },
      sessionId: cleanId,
      text: "Hello plain text",
      commandId: crypto.randomUUID(),
    },
  });
  const cleanOpened = await waitFor(
    () => call<{ epoch: number; records: ClientRecord[]; cursor: number }>(webClient, "axo.client.session.open", {
      hostId: cloudId,
      sessionId: cleanId,
      window: { last: 20 },
    }),
    opened => opened.records.some(r => JSON.parse(r.line).type === "message" && JSON.parse(r.line).message?.role === "assistant"),
  );
  const cleanPeerOpen = await call<{ records: ClientRecord[]; cursor: number }>(peerB2, "axo.client.session.open", {
    hostId: cloudId,
    sessionId: cleanId,
    have: { epoch: cleanOpened.epoch, cursor: cleanOpened.cursor },
  });
  assert.deepEqual(cleanPeerOpen.records, [], "clean text-only Cloud session never triggers a peer mirror reset");

  // 7. Cloud -> Daemon branch-at-message sends the stripped pi/3 hash so PiForkHistory::branch matches the daemon mirror.
  const assistantRecord = webOpened.records.find(r => {
    const e = JSON.parse(r.line);
    return e.type === "message" && e.message?.role === "assistant";
  })!;
  assert.ok(assistantRecord);
  const expectedStrippedHash = await computePeerBranchHash(
    async (after, limit) => ({
      kind: "records",
      epoch: cloudEpoch,
      count: peerP3Open.records.length,
      records: webOpened.records.slice(after, after + limit),
      older: null,
      header: peerP3Open.header!,
    }),
    cloudEpoch,
    assistantRecord.cursor,
  );
  assert.ok(expectedStrippedHash && expectedStrippedHash !== assistantRecord.hash);

  const listed = await call<{ revision: number }>(webDirect, BRANCH_METHOD, {
    op: "list",
    hostId: cloudId,
    sessionId: cloudSessionId,
  });
  const branchPending = webDirect.call(BRANCH_METHOD, {
    op: "fork",
    hostId: cloudId,
    sessionId: cloudSessionId,
    revision: listed.revision,
    epoch: cloudEpoch,
    head: finalHead,
    requestId: crypto.randomUUID(),
    at: { cursor: assistantRecord.cursor, hash: assistantRecord.hash },
    destinationHostId: macA.hostId,
  });
  const daemonBranchCall = await daemonA.next() as { id: string; method: string; params: Wire };
  assert.equal(daemonBranchCall.method, "axo.remote.session.branch");
  assert.equal(
    daemonBranchCall.params.hash,
    expectedStrippedHash,
    "Cloud->Daemon branch RPC carries the stripped pi/3 hash matching the peer mirror",
  );
  const childId = crypto.randomUUID();
  daemonA.send({
    jsonrpc: "2.0",
    id: daemonBranchCall.id,
    result: {
      keep: assistantRecord.cursor,
      session: {
        hostId: macA.hostId,
        sessionId: childId,
        shells: [],
        layout: null,
        updatedAt: "2026-12-24T12:00:00Z",
      },
    },
  });
  const branchResult = await branchPending;
  assert.ok("result" in branchResult, JSON.stringify(branchResult));

  // 8. Cloud -> Cloud branch/fork is completely unaffected: child keeps lightweight image blocks intact.
  const listed2 = await call<{ revision: number }>(webDirect, BRANCH_METHOD, {
    op: "list",
    hostId: cloudId,
    sessionId: cloudSessionId,
  });
  const cloudBranched = await call<{ entries: Array<{ hostId: string; sessionId: string }> }>(webDirect, BRANCH_METHOD, {
    op: "fork",
    hostId: cloudId,
    sessionId: cloudSessionId,
    revision: listed2.revision,
    epoch: cloudEpoch,
    head: finalHead,
    requestId: crypto.randomUUID(),
    at: { cursor: assistantRecord.cursor, hash: assistantRecord.hash },
  });
  const cloudForkChild = cloudBranched.entries.find(e => e.hostId === cloudId && e.sessionId !== cloudSessionId);
  assert.ok(cloudForkChild, "expected Cloud->Cloud fork child entry");
  const forkedOpen = await call<{ records: ClientRecord[] }>(webDirect, "axo.client.session.open", {
    hostId: cloudId,
    sessionId: cloudForkChild.sessionId,
    window: { last: 50 },
  });
  const forkedUser = forkedOpen.records.find(r => JSON.parse(r.line).type === "message" && JSON.parse(r.line).message?.role === "user");
  assert.ok(forkedUser);
  assert.equal(
    (JSON.parse(forkedUser.line).message.content as Wire[]).some(b => b.type === "image" && b.asset === storedAsset.asset),
    true,
    "Cloud->Cloud fork preserves lightweight cloud image blocks",
  );

  // 9. Mac -> Mac inline base64 image (and any non-Cloud record) is preserved untouched for peer daemons
  //    so physical-host peer mirrors stay byte-identical to their canonical pi/3 hashes.
  const macTranscript = await FakeTranscript.create();
  const inlineImageEntry = {
    type: "message",
    id: "mac-img-1",
    parentId: null,
    message: {
      role: "user",
      content: [
        { type: "text", text: "inline mac screenshot" },
        { type: "image", data: Buffer.from(pngBytes).toString("base64"), mimeType: "image/png" },
      ],
    },
  };
  const legacyDatalessOnMac = {
    type: "message",
    id: "mac-legacy-2",
    parentId: "mac-img-1",
    message: {
      role: "user",
      content: [
        { type: "text", text: "legacy mac record" },
        { type: "image", asset: storedAsset.asset, mimeType: "image/png", name: "board.png", size: pngBytes.byteLength },
      ],
    },
  };
  await macTranscript.write(inlineImageEntry);
  await macTranscript.write(legacyDatalessOnMac);
  await call(daemonA, "axo.host.sync", {
    hostId: macA.hostId,
    hostGeneration: macA.hostGeneration,
    round: 1,
    sessions: [macTranscript.manifestRow()],
  });
  await call(daemonA, "axo.host.session.append", {
    sessionId: macTranscript.sessionId,
    epoch: 1,
    from: 1,
    header: macTranscript.transcript.header,
    records: macTranscript.records(1),
  });
  const peerOnMacA = await Peer.connectPeerHostClient(h.url, session.accountId, macB.hostId, macA.hostId, credB);
  t.after(() => peerOnMacA.close());
  await call(peerOnMacA, "axo.client.hello", { protocolVersion: 3, clientId: `host-${macB.hostId}`, connection: 1 });
  const macMirrored = await call<{ records: ClientRecord[] }>(peerOnMacA, "axo.client.session.open", {
    hostId: macA.hostId,
    sessionId: macTranscript.sessionId,
    have: { epoch: 1, cursor: 0 },
  });
  assert.equal(macMirrored.records.length, 2);
  const mirroredContent = JSON.parse(macMirrored.records[0]!.line).message.content as Wire[];
  assert.deepEqual(mirroredContent[1], {
    type: "image",
    data: Buffer.from(pngBytes).toString("base64"),
    mimeType: "image/png",
  });
  assert.equal(
    macMirrored.records[1]!.line,
    macTranscript.records(2)[0]!.line,
    "non-Cloud host peer mirror preserves canonical bytes to match canonical pi/3 branch hashes",
  );
});
