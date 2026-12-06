import assert from "node:assert/strict";
import { mediaOf } from "../src/assets/share-media-plan";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { SHARE_LOOKUP_METHOD, SHARE_LIMITS, SHARE_PUBLISH_METHOD, accountShareListSchema, sharePublishResultSchema, sharedSnapshotSchema, type SharedSnapshot } from "@axo/protocol";
import { buildSharedMessages, redactSnapshot } from "@axo/pi-axo/share";
import { harness, signIn, type Harness } from "./harness";
import { objectRows } from "./storage";
import { connectHost, pairHost } from "./account-support";

const snapshot: SharedSnapshot = {
  version: 1,
  title: "Fix the [redacted:name] flaky test",
  publishedAt: "2026-10-30T13:00:00.000Z",
  messages: [
    { id: "a", role: "user", text: "why is this test flaky?", timestamp: 1, tool: null, images: [] },
    {
      id: "b#0",
      role: "tool",
      text: "",
      timestamp: 2,
      tool: {
        callId: "call-1",
        name: "bash",
        kind: "shell",
        subtitle: null,
        command: "cargo test",
        status: "completed",
        output: "ok",
        outputTruncated: false,
      },
      images: [],
    },
  ],
};

/** A paired Mac's registered socket, as axod opens it. */
async function registeredDaemon(h: Harness) {
  const session = await signIn(h);
  const host = await pairHost(h, session, "Share fixture");
  const daemon = await connectHost(h, session, host);
  return { daemon, session, hostId: host.hostId, hostGeneration: host.hostGeneration };
}

test("a registered host publishes a shared conversation into the public bucket", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const { daemon, hostId, hostGeneration } = await registeredDaemon(h);

  const reply = await daemon.call(SHARE_PUBLISH_METHOD, { hostId, hostGeneration, snapshot });
  assert.ok("result" in reply, JSON.stringify(reply));
  const { shareId, url } = sharePublishResultSchema.parse(reply.result);
  assert.equal(url, `https://axo.leostera.dev/s/${shareId}/fix-the-flaky-test`);

  const bucket = await h.mf.getR2Bucket("PUBLIC_SESSIONS") as unknown as R2Bucket;
  const stored = await bucket.get(`shares/${shareId}.json`);
  assert.ok(stored, "the snapshot is stored under its share ID");
  assert.deepEqual(JSON.parse(await stored.text()), snapshot);
  assert.equal(stored.httpMetadata?.contentType, "application/json; charset=utf-8");
  assert.equal(stored.customMetadata?.hostId, hostId);
  assert.ok(stored.customMetadata?.principal);

  const again = await daemon.call(SHARE_PUBLISH_METHOD, { hostId, hostGeneration, snapshot });
  assert.ok("result" in again);
  assert.notEqual(sharePublishResultSchema.parse(again.result).shareId, shareId, "every publish gets a new ID");
});

test("a share is refused for another host, a stale generation or a malformed snapshot", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const { daemon, hostId, hostGeneration } = await registeredDaemon(h);

  for (const params of [
    { hostId: crypto.randomUUID(), hostGeneration, snapshot },
    { hostId, hostGeneration: crypto.randomUUID(), snapshot },
    { hostId, hostGeneration, snapshot: { ...snapshot, messages: [] } },
    { hostId, hostGeneration, snapshot: { ...snapshot, extra: true } },
    { hostId, hostGeneration, snapshot: { ...snapshot, messages: [{ ...snapshot.messages[0], images: [{ url: "x" }] }] } },
  ]) {
    const reply = await daemon.call(SHARE_PUBLISH_METHOD, params);
    assert.ok("error" in reply, JSON.stringify(params).slice(0, 120));
  }
  const bucket = await h.mf.getR2Bucket("PUBLIC_SESSIONS") as unknown as R2Bucket;
  assert.equal((await bucket.list({ prefix: "shares/" })).objects.length, 0);
});

test("what pi-axo builds and redacts is what the cloud accepts, even at its limits", async () => {
  const huge = "y".repeat(100_000);
  const branch = [
    { type: "message", id: "u1", message: { role: "user", timestamp: 1, content: [{ type: "text", text: huge }] } },
    {
      type: "message", id: "a1", message: {
        role: "assistant", timestamp: 2, content: [
          { type: "text", text: huge },
          { type: "toolCall", id: "t1", name: "bash", arguments: { command: huge } },
          { type: "toolCall", id: "t2", name: "read", arguments: { path: huge } },
        ],
      },
    },
    { type: "message", id: "r1", message: { role: "toolResult", toolCallId: "t1", content: [{ type: "text", text: huge }] } },
  ];
  const built = { version: 1 as const, title: huge, publishedAt: new Date().toISOString(), messages: buildSharedMessages(branch) };
  await redactSnapshot(built, {
    async triage() { return 1; },
    async findSensitive() { return [{ text: "yyy", category: "a-long-category-name" }]; },
  });
  const parsed = sharedSnapshotSchema.safeParse(built);
  assert.ok(parsed.success, JSON.stringify(parsed.error?.issues.slice(0, 3)));
});

test("a snapshot larger than a share may be is refused, and nothing is stored", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const { daemon, hostId, hostGeneration } = await registeredDaemon(h);
  const text = "z".repeat(40_000);
  const big: SharedSnapshot = {
    ...snapshot,
    messages: Array.from({ length: Math.ceil(SHARE_LIMITS.snapshotBytes / text.length) + 1 }, (_, i) =>
      ({ id: `m${i}`, role: "user" as const, text, timestamp: i, tool: null, images: [] })),
  };
  assert.ok(sharedSnapshotSchema.safeParse(big).success, "the snapshot is otherwise valid");
  const reply = await daemon.call(SHARE_PUBLISH_METHOD, { hostId, hostGeneration, snapshot: big });
  assert.ok("error" in reply, "refused");
  const bucket = await h.mf.getR2Bucket("PUBLIC_SESSIONS") as unknown as R2Bucket;
  assert.equal((await bucket.list({ prefix: "shares/" })).objects.length, 0);
});

test("share reservations charge counts but not aggregate bytes", async t => {
  const h = await harness();
  t.after(() => h.close());
  const session = await signIn(h);
  const host = await pairHost(h, session);
  await h.restart(() => {
    objectRows(h, "AxoAccountDirectory", `WITH RECURSIVE older(n) AS (
      VALUES(1) UNION ALL SELECT n+1 FROM older WHERE n < 999)
      INSERT INTO shares SELECT printf('%022d', n), 'old', 5368709120, 1 FROM older`, true);
  });
  const daemon = await connectHost(h, session, host);
  const publish = () => daemon.call(SHARE_PUBLISH_METHOD, {hostId: host.hostId, hostGeneration: host.hostGeneration, snapshot});
  assert.ok("result" in await publish());
  assert.ok("error" in await publish(), "the 1001st share is refused");
});

test("an account publishes at most SHARE_LIMITS.perHour shares an hour", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const { daemon, hostId, hostGeneration } = await registeredDaemon(h);
  for (let i = 0; i < SHARE_LIMITS.perHour; i++) {
    const reply = await daemon.call(SHARE_PUBLISH_METHOD, { hostId, hostGeneration, snapshot });
    assert.ok("result" in reply, `share ${i}: ${JSON.stringify(reply)}`);
  }
  const refused = await daemon.call(SHARE_PUBLISH_METHOD, { hostId, hostGeneration, snapshot });
  assert.ok("error" in refused, "one more is refused");
  const bucket = await h.mf.getR2Bucket("PUBLIC_SESSIONS") as unknown as R2Bucket;
  assert.equal((await bucket.list({ prefix: "shares/" })).objects.length, SHARE_LIMITS.perHour);
});

test("an account lists its shares and unpublishes one; another account cannot", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const { daemon, session, hostId, hostGeneration } = await registeredDaemon(h);
  const reply = await daemon.call(SHARE_PUBLISH_METHOD, { hostId, hostGeneration, snapshot });
  assert.ok("result" in reply);
  const { shareId } = sharePublishResultSchema.parse(reply.result);

  const listed = accountShareListSchema.parse(await (await fetch(new URL("api/v1/account/shares", h.url), { headers: session.headers })).json());
  assert.deepEqual(listed.shares.map((share) => [share.shareId, share.hostId]), [[shareId, hostId]]);
  assert.ok(listed.shares[0]!.bytes > 0);

  const other = await signIn(h);
  const otherList = accountShareListSchema.parse(await (await fetch(new URL("api/v1/account/shares", h.url), { headers: other.headers })).json());
  assert.deepEqual(otherList.shares, []);
  const stolen = await fetch(new URL(`api/v1/account/shares/${shareId}/delete`, h.url), { method: "POST", headers: other.headers });
  assert.equal(stolen.status, 404, "another account's share is not found");

  const bucket = await h.mf.getR2Bucket("PUBLIC_SESSIONS") as unknown as R2Bucket;
  assert.ok(await bucket.head(`shares/${shareId}.json`), "still published");
  const deleted = await fetch(new URL(`api/v1/account/shares/${shareId}/delete`, h.url), { method: "POST", headers: session.headers });
  assert.equal(deleted.status, 204);
  assert.equal(await bucket.head(`shares/${shareId}.json`), null, "unpublished");
  const after = accountShareListSchema.parse(await (await fetch(new URL("api/v1/account/shares", h.url), { headers: session.headers })).json());
  assert.deepEqual(after.shares, []);
});

test("confirmed widget copies are account-owned, immutable, idempotent and revoked with the share", async t => {
  const h = await harness({
    entry: fileURLToPath(new URL("../../../sites/axo.leostera.dev/src/index.ts", import.meta.url)),
    outbound: request => new URL(request.url).pathname === "/" ? new Response("<html><head></head><body></body></html>") : undefined,
  });
  t.after(() => h.close());
  const owner = await registeredDaemon(h);
  const other = await registeredDaemon(h);
  const html = "<p>immutable graph</p>";
  const hash = createHash("sha256").update(html).digest("hex");
  const page = { webview: 1 as const, asset: `sha256:${hash}`, size: Buffer.byteLength(html), title: "Graph", alt: "A plot", height: 320 };
  const publicationId = crypto.randomUUID();
  const message = { ...snapshot.messages[1]!, tool: { ...snapshot.messages[1]!.tool!, name: "widget", page } };
  const withPage: SharedSnapshot = { ...snapshot, publicationId, redaction: "none", messages: [message] };
  const publish = (caller: typeof owner, snap = withPage) => caller.daemon.call(SHARE_PUBLISH_METHOD, {
    hostId: caller.hostId, hostGeneration: caller.hostGeneration, snapshot: snap,
  });
  const lookup = async (caller: typeof owner) => {
    const reply = await caller.daemon.call(SHARE_LOOKUP_METHOD, { hostId: caller.hostId, hostGeneration: caller.hostGeneration, publicationId });
    assert.ok("result" in reply);
    return reply.result;
  };
  assert.equal(await lookup(owner), null, "lookup never creates");
  const source = new URL(`api/v1/account/assets/${hash}`, h.url);
  const stored = await fetch(source, { method: "PUT", body: html, headers: { ...owner.session.headers, "Content-Type": "text/html", "X-Axo-Asset-Name": "graph.html" } });
  assert.equal(stored.status, 201);
  assert.ok("error" in await publish(other), "knowing the hash of another account's widget is not enough");
  const bucket = await h.mf.getR2Bucket("PUBLIC_SESSIONS") as unknown as R2Bucket;
  const missingPage = { ...message, tool: { ...message.tool, page: { ...page, asset: `sha256:${"0".repeat(64)}` } } };
  assert.ok("error" in await publish(owner, { ...withPage, messages: [message, missingPage] }));
  assert.equal((await bucket.list()).objects.length, 0, "no manifest or readable partial publication");
  assert.equal(await lookup(owner), null);
  for (const redaction of ["redacted", undefined] as const)
    assert.ok("error" in await publish(owner, { ...withPage, redaction }), "never implicitly share HTML as redacted");
  const reply = await publish(owner);
  assert.ok("result" in reply);
  const result = sharePublishResultSchema.parse(reply.result);
  assert.deepEqual(await lookup(owner), result);
  assert.equal(await lookup(other), null, "publication IDs are account-scoped");
  const removed = await fetch(new URL(source.pathname + "/delete", h.url), { method: "POST", headers: { ...owner.session.headers, "Content-Type": "application/json" }, body: JSON.stringify({ version: 1 }) });
  assert.equal(removed.status, 200);
  assert.ok("error" in await publish(owner, { ...withPage, title: "A different slug" }), "one ID cannot bind a second body");
  // Recreate the backend state of an ambiguous put: a durable reservation, staged widget
  // and no visible commit yet. A retry and the old writer must converge on one share.
  const manifestKey = `shares/${result.shareId}.json`;
  const originalBody = await (await bucket.get(manifestKey))!.text();
  await bucket.delete(manifestKey);
  assert.equal(await lookup(owner), null);
  const again = await publish(owner);
  await bucket.put(manifestKey, originalBody);
  assert.equal((await bucket.list({ prefix: "shares/" })).objects.length, 1);
  assert.ok("result" in again);
  assert.deepEqual(again.result, result, "retry reconciles original result even after private deletion");
  const url = new URL(`api/public-sessions/${result.shareId}/widgets/${hash}`, h.url);
  const response = await fetch(url);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.match(response.headers.get("content-security-policy")!, /default-src 'none'; sandbox/);
  assert.match(response.headers.get("content-disposition")!, /^attachment;/);
  assert.equal(await response.text(), html);
  assert.equal((await fetch(new URL(`api/public-widgets/${hash}`, h.url))).status, 404, "share confirmation doesn't publish a standalone widget");
  const unreferenced = "0".repeat(64);
  await bucket.put(`share-widgets/${result.shareId}/${unreferenced}`, "unreferenced object");
  assert.equal((await fetch(new URL(unreferenced, url))).status, 404, "having an object is not enough");
  const deleted = await fetch(new URL(`api/v1/account/shares/${result.shareId}/delete`, h.url), { method: "POST", headers: owner.session.headers });
  assert.equal(deleted.status, 204);
  assert.equal((await fetch(url)).status, 404);
  assert.equal((await bucket.list({ prefix: "share-widgets/" })).objects.length, 0);
  // An old in-flight writer can complete after delete. Raw objects, including a complete
  // manifest, cannot override a revocation marker on any public read.
  await bucket.put(manifestKey, originalBody);
  await bucket.put(`share-widgets/${result.shareId}/${hash}`, html);
  for (const path of [url.pathname, `/api/public-sessions/${result.shareId}`, `/s/${result.shareId}/graph`, `/s/${result.shareId}/graph.jsonl`]) {
    const hidden = await fetch(new URL(path, h.url));
    assert.equal(hidden.status, 404, path);
    assert.equal(hidden.headers.get("cache-control"), "no-store");
    await hidden.body?.cancel();
  }
  assert.equal(await lookup(owner), null);
  assert.ok("error" in await publish(owner, { ...withPage, messages: snapshot.messages }), "an old retry cannot republish a revoked share");
  assert.equal((await bucket.list({ prefix: "shares/" })).objects.length, 1, "no new share ID allocated");
});

test("only owned raster images become immutable share attachments; media limits are combined", async t => {
  const h = await harness({ entry: fileURLToPath(new URL("../../../sites/axo.leostera.dev/src/index.ts", import.meta.url)) });
  t.after(() => h.close());
  const owner = await registeredDaemon(h);
  const other = await registeredDaemon(h);
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+kD5kAAAAASUVORK5CYII=", "base64");
  const upload = async (bytes: Buffer) => {
    const hash = createHash("sha256").update(bytes).digest("hex");
    const source = new URL(`api/v1/account/assets/${hash}`, h.url);
    assert.equal((await fetch(source, { method: "PUT", body: new Uint8Array(bytes), headers: {
      ...owner.session.headers, "Content-Type": "image/png", "X-Axo-Asset-Name": "photo.png",
    } })).status, 201);
    return { source, hash, image: { asset: `sha256:${hash}`, name: "photo.png", mimeType: "image/png" as const, size: bytes.length } };
  };
  const { source, hash, image } = await upload(png);
  const meta = (await fetch(source, { method: "HEAD", headers: owner.session.headers })).headers.get("X-Axo-Attachment");
  assert.deepEqual(JSON.parse(Buffer.from(meta!, "base64").toString()), image);
  const imageOnly = { ...snapshot.messages[0]!, text: "", images: [image] };
  const thinking = { ...snapshot.messages[0]!, role: "thinking" as const, text: "Recorded summary" };
  const snap: SharedSnapshot = { ...snapshot, publicationId: crypto.randomUUID(), redaction: "none", messages: [thinking, imageOnly] };
  const publish = (caller: typeof owner, body = snap) => caller.daemon.call(SHARE_PUBLISH_METHOD, {
    hostId: caller.hostId, hostGeneration: caller.hostGeneration, snapshot: body,
  });
  assert.ok("error" in await publish(other));
  const bucket = await h.mf.getR2Bucket("PUBLIC_SESSIONS") as unknown as R2Bucket;
  const fake = await upload(Buffer.from("<html>not a PNG</html>"));
  for (const images of [[fake.image], [{ ...image, size: image.size + 1 }], [{ ...image, mimeType: "image/jpeg" as const }]])
    assert.ok("error" in await publish(owner, { ...snap, messages: [imageOnly, { ...imageOnly, images }] }));
  const widget = { ...snapshot.messages[1]!, tool: { ...snapshot.messages[1]!.tool!, name: "widget",
    page: { webview: 1 as const, asset: `sha256:${"a".repeat(64)}`, size: 1, title: "Page", alt: "Page", height: 80 },
  } };
  for (const images of [
    [{ ...image, size: SHARE_LIMITS.mediaBytes }],
    Array.from({ length: SHARE_LIMITS.mediaCount }, (_, i) => ({ ...image, asset: `sha256:${i.toString(16).padStart(64, "0")}` })),
  ]) {
    const oversized = { ...snap, messages: [widget, { ...imageOnly, images }] };
    assert.equal(mediaOf(oversized), null, "combined quota is checked before any account asset lookup");
    assert.ok("error" in await publish(owner, oversized));
  }
  assert.equal((await bucket.list()).objects.length, 0);
  const reply = await publish(owner);
  assert.ok("result" in reply);
  const result = sharePublishResultSchema.parse(reply.result);
  assert.equal((await fetch(new URL(source.pathname + "/delete", h.url), {
    method: "POST", headers: { ...owner.session.headers, "Content-Type": "application/json" }, body: JSON.stringify({ version: 1 }),
  })).status, 200);
  const root = new URL(`api/public-sessions/${result.shareId}`, h.url);
  assert.deepEqual(await (await fetch(root)).json(), snap);
  const read = () => fetch(new URL(root.pathname + "/images/" + hash, h.url));
  const photo = await read();
  assert.equal(photo.status, 200);
  assert.equal(photo.headers.get("content-type"), "image/png");
  assert.equal(photo.headers.get("x-content-type-options"), "nosniff");
  assert.equal(photo.headers.get("cache-control"), "no-store");
  assert.deepEqual(Buffer.from(await photo.arrayBuffer()), png);
  assert.deepEqual((await publish(owner) as {result: unknown}).result, result);
  assert.equal((await fetch(new URL(root.pathname + "/widgets/" + hash, h.url))).status, 404);
  const foreign = "c".repeat(64);
  await bucket.put(`share-images/${result.shareId}/${foreign}`, png);
  assert.equal((await fetch(new URL(root.pathname + "/images/" + foreign, h.url))).status, 404);
  await fetch(new URL(`api/v1/account/shares/${result.shareId}/delete`, h.url), { method: "POST", headers: owner.session.headers });
  assert.equal((await bucket.list({ prefix: "share-images/" })).objects.length, 0);
  await bucket.put(`shares/${result.shareId}.json`, JSON.stringify(snap));
  await bucket.put(`share-images/${result.shareId}/${hash}`, png);
  assert.equal((await read()).status, 404, "late writer cannot undo revocation");
});

test("mif1 with a compatible HEIC brand is a download, but generic ftyp and disguised SVG are refused", async t => {
  const h = await harness();
  t.after(() => h.close());
  const owner = await registeredDaemon(h);
  const publish = async (bytes: string) => {
    const hash = createHash("sha256").update(bytes).digest("hex");
    assert.equal((await fetch(new URL(`api/v1/account/assets/${hash}`, h.url), {
      method: "PUT", headers: { ...owner.session.headers, "Content-Type": "image/heic", "X-Axo-Asset-Name": "photo.heic" }, body: bytes,
    })).status, 201);
    const image = { asset: `sha256:${hash}`, mimeType: "image/heic", name: "photo.heic", size: Buffer.byteLength(bytes) };
    const reply = await owner.daemon.call(SHARE_PUBLISH_METHOD, { hostId: owner.hostId, hostGeneration: owner.hostGeneration,
      snapshot: { ...snapshot, redaction: "none", messages: [{ ...snapshot.messages[0], images: [image] }] } });
    return { hash, reply };
  };
  for (const bytes of [
    "\x00\x00\x00\x14ftypmif1\x00\x00\x00\x00avif",
    "\x00\x00\x00\x10ftypmif1\x00\x00\x00\x00heic",
    "\x00\x00\x00\x14ftypmif1heicavif",
    "\x00\x00\x00\x18ftypmif1\x00\x00\x00\x00heic",
    "<svg onload='alert(1)'>heic</svg>",
  ]) assert.ok("error" in (await publish(bytes)).reply);
  const bytes = "\x00\x00\x00\x18ftypmif1\x00\x00\x00\x00mif1heic";
  const { hash, reply } = await publish(bytes);
  assert.ok("result" in reply);
  const { shareId } = sharePublishResultSchema.parse(reply.result);
  const response = await fetch(new URL(`api/public-sessions/${shareId}/images/${hash}`, h.url));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "image/heic");
  assert.match(response.headers.get("content-disposition") ?? "", /^attachment;/);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(await response.text(), bytes);
});

test("a failed checksum after staging an image leaves no readable share; retry uses the same reservation", async t => {
  const h = await harness();
  t.after(() => h.close());
  const owner = await registeredDaemon(h);
  const source = await h.mf.getR2Bucket("AXO_ASSETS") as unknown as R2Bucket;
  const bucket = await h.mf.getR2Bucket("PUBLIC_SESSIONS") as unknown as R2Bucket;
  const images = [];
  for (const bytes of ["GIF89a1", "GIF89a2"]) {
    const hash = createHash("sha256").update(bytes).digest("hex");
    assert.equal((await fetch(new URL(`api/v1/account/assets/${hash}`, h.url), {
      method: "PUT", headers: { ...owner.session.headers, "Content-Type": "image/gif", "X-Axo-Asset-Name": "chart.gif" }, body: bytes,
    })).status, 201);
    images.push({ asset: `sha256:${hash}`, mimeType: "image/gif" as const, name: "chart.gif", size: bytes.length });
  }
  const secondKey = `accounts/${owner.session.accountId}/${images[1]!.asset.slice(7)}`;
  await source.put(secondKey, "GIF89aX"); // same MIME and size, wrong content-address
  const partial = { ...snapshot, redaction: "none", publicationId: crypto.randomUUID(), messages: [{ ...snapshot.messages[0], images }] };
  const publish = () => owner.daemon.call(SHARE_PUBLISH_METHOD, { hostId: owner.hostId, hostGeneration: owner.hostGeneration, snapshot: partial });
  assert.ok("error" in await publish());
  const { shares } = accountShareListSchema.parse(await (await fetch(new URL("api/v1/account/shares", h.url), { headers: owner.session.headers })).json());
  assert.equal(shares.length, 1, "failed put retains one charged reservation");
  const id = shares[0]!.shareId;
  assert.equal(await bucket.head(`shares/${id}.json`), null);
  const firstHash = images[0]!.asset.slice(7);
  assert.ok(await bucket.head(`share-images/${id}/${firstHash}`), "first image was staged");
  const url = new URL(`api/public-sessions/${id}/images/${firstHash}`, h.url);
  assert.equal((await fetch(url)).status, 404);
  await source.put(secondKey, "GIF89a2");
  const reply = await publish();
  assert.ok("result" in reply);
  assert.equal(sharePublishResultSchema.parse(reply.result).shareId, id);
  assert.equal(await (await fetch(url)).text(), "GIF89a1");
});

test("a share published before the account kept a list is unpublished by its publisher only", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const owner = await signIn(h);
  const other = await signIn(h);
  const shareId = "aaaaaaaaaaaaaaaaaaaaaa";
  const bucket = await h.mf.getR2Bucket("PUBLIC_SESSIONS") as unknown as R2Bucket;
  await bucket.put(`shares/${shareId}.json`, JSON.stringify(snapshot), { customMetadata: { principal: owner.accountId, hostId: crypto.randomUUID() } });

  const stolen = await fetch(new URL(`api/v1/account/shares/${shareId}/delete`, h.url), { method: "POST", headers: other.headers });
  assert.equal(stolen.status, 404);
  assert.ok(await bucket.head(`shares/${shareId}.json`));
  const deleted = await fetch(new URL(`api/v1/account/shares/${shareId}/delete`, h.url), { method: "POST", headers: owner.headers });
  assert.equal(deleted.status, 204);
  assert.equal(await bucket.head(`shares/${shareId}.json`), null);
});
