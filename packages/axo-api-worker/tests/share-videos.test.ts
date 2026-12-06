import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  SHARE_LIMITS, SHARE_PUBLISH_METHOD, SHARE_LOOKUP_METHOD, accountShareListSchema, assetTypeOf,
  assetSchema, sharePublishResultSchema, type SharedVideo, type SharedSnapshot,
} from "@axo/protocol";
import { mediaOf } from "../src/assets/share-media-plan";
import { videoHeader, type VideoMime } from "../src/assets/video-signatures";
import { connectHost, pairHost } from "./account-support";
import { harness, signIn, type Harness } from "./harness";

const hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const mimeTypes = { mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm" } as const;
// Original fixtures: one 16x16 blue frame encoded by FFmpeg (MPEG-4 Part 2, VP9).
const file = (ext: keyof typeof mimeTypes) => readFile(new URL(`./fixtures/video.${ext}`, import.meta.url));

function snapshot(videos: SharedVideo[]): SharedSnapshot & {publicationId: string} {
  return { version: 1, title: "Recorded movies", publishedAt: "2026-11-28T00:00:00Z",
    publicationId: crypto.randomUUID(), redaction: "redacted",
    messages: [{ id: "1", role: "user", text: "", images: [], videos, timestamp: 1, tool: null }] };
}

async function host(h: Harness) {
  const session = await signIn(h);
  const paired = await pairHost(h, session);
  const { hostId, hostGeneration } = paired;
  const daemon = await connectHost(h, session, paired);
  return {
    session,
    publish: (body: SharedSnapshot) => daemon.call(SHARE_PUBLISH_METHOD, { hostId, hostGeneration, snapshot: body }),
    lookup: (publicationId: string) => daemon.call(SHARE_LOOKUP_METHOD, { hostId, hostGeneration, publicationId }),
  };
}

async function upload(h: Harness, owner: Awaited<ReturnType<typeof host>>, bytes: Uint8Array, mimeType: VideoMime, privateType: string, name: string) {
  const hash = hex(bytes);
  const url = new URL(`api/v1/account/assets/${hash}`, h.url);
  const headers = { ...owner.session.headers, "Content-Type": privateType, "X-Axo-Asset-Name": name };
  const stored = await fetch(url, { method: "PUT", body: new Uint8Array(bytes), headers });
  assert.equal(stored.status, 201);
  assert.equal(assetSchema.parse(await stored.json()).mimeType, "application/octet-stream");
  return { url, hash, video: { asset: `sha256:${hash}`, mimeType, size: bytes.length, name: "redacted-video" } };
}

test("video MIME and bounded container recognition agree for real single-frame fixtures", async () => {
  for (const ext of ["mp4", "webm", "mov"] as const) {
    const bytes = await file(ext);
    for (const mime of Object.values(mimeTypes)) {
      assert.equal(assetTypeOf(mime), "application/octet-stream");
      assert.equal(videoHeader(bytes, mime), mime === mimeTypes[ext]);
    }
  }
  assert.equal(assetTypeOf("video/mpeg"), "application/octet-stream");
  const latin = (s: string) => Buffer.from(s, "latin1");
  const m4v = latin("\x00\x00\x00\x14ftypM4V \x00\x00\x00\x00mp42");
  assert.equal(videoHeader(m4v, "video/mp4"), true);
  assert.equal(videoHeader(m4v, "video/quicktime"), false);
  for (const ftyp of [
    "\x00\x00\x00\x10ftypheicmp41", "\x00\x00\x00\x14ftypavif\x00\x00\x00\x00mp41",
    "\x00\x00\x00\x14ftypisom\x00\x00\x00\x00heic", "\x00\x00\x00\x18ftypmp41\x00\x00\x00\x00mp41",
    "\x00\x00\x01\x10ftypisom\x00\x00\x00\x00", "\x00\x00\x00\x10freeisom\x00\x00\x00\x00",
  ]) for (const mime of ["video/mp4", "video/quicktime"] as const) assert.equal(videoHeader(latin(ftyp), mime), false);
  for (const header of [
    "", "\xff\x42\x82\x84webm", "\x87\x42\x81\x84webm", "\x87\x42\x82\x84web",
    "\x8b\x42\x82\x88matroska", "\x8e\x42\x82\x84webm\x42\x82\x84webm", "\x80\x42\x82\x84webm",
  ]) assert.equal(videoHeader(latin("\x1a\x45\xdf\xa3" + header), "video/webm"), false);
});

test("videos share the distinct-count but not the image/widget byte budget and one hash cannot represent conflicting media", () => {
  const item: SharedVideo = { mimeType: "video/webm", asset: "sha256:" + "f".repeat(64), size: 32, name: "clip.webm" };
  const body = snapshot([item, item]);
  assert.equal(mediaOf(body)?.size, 1);
  const [message] = body.messages;
  assert.ok(message);
  message.images = [{...item, mimeType: "image/png"}];
  assert.equal(mediaOf(body), null);
  const image = {...item, asset: "sha256:" + "e".repeat(64), mimeType: "image/png" as const, size: SHARE_LIMITS.mediaBytes};
  message.images = [image];
  assert.equal(mediaOf(body)?.size, 2);
  message.images = [{...image, size: 1}];
  message.videos = Array.from({length: SHARE_LIMITS.mediaCount}, (_, i) => ({...item, asset: "sha256:" + i.toString(16).padStart(64, "0")}));
  assert.equal(mediaOf(body), null);
});

async function checkRangeRequests(url: URL, hash: string, mp4: Buffer) {
  const etag = `"${hash}"`;
  const head = await fetch(url, {method: "HEAD", headers: {Range: "bytes=2-5"}});
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), String(mp4.length));
  assert.equal(head.headers.get("accept-ranges"), "bytes");
  assert.equal(head.headers.get("etag"), etag);
  assert.equal(await head.text(), "");
  for (const [range, start, end] of [["bytes=2-5", 2, 6], ["bytes=5-", 5, mp4.length], ["bytes=-3", mp4.length - 3, mp4.length]] as const) {
    const r = await fetch(url, { headers: { Range: range, "If-Range": etag } });
    assert.equal(r.status, 206);
    assert.equal(r.headers.get("content-range"), `bytes ${start}-${end - 1}/${mp4.length}`);
    assert.equal(r.headers.get("content-length"), String(end - start));
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), mp4.subarray(start, end));
  }
  for (const range of ["bytes=-0", "bytes=9-4", `bytes=${mp4.length}-`]) {
    const r = await fetch(url, {headers: {Range: range}});
    assert.equal(r.status, 416);
    assert.equal(r.headers.get("content-range"), `bytes */${mp4.length}`);
    assert.equal(await r.text(), "");
  }
  for (const headers of [new Headers({Range: "bytes=9-10,2-4"}), ...['"different"', "W/" + etag, "Wed, 21 Oct 2015 07:28:00 GMT"].map(v => new Headers({Range: "bytes=1-2", "If-Range": v}))]) {
    const r = await fetch(url, {headers});
    assert.equal(r.status, 200);
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), mp4);
  }
}

test("video pins check private ownership, type, signature and size; only live members are seekable", async t => {
  // Exercise the production site's dispatch as well as the API Worker. The original
  // Request must reach the public handler (including Range, If-Range and method).
  const h = await harness({ entry: fileURLToPath(new URL("../../../sites/axo.leostera.dev/src/index.ts", import.meta.url)) });
  t.after(() => h.close());
  const owner = await host(h);
  const other = await host(h);
  const mp4 = await file("mp4"), mov = await file("mov"), webm = await file("webm");
  const first = await upload(h, owner, mp4, "video/mp4", "application/octet-stream", "original.bin");
  const second = await upload(h, owner, mov, "video/quicktime", "video/quicktime", "capture.mov");
  const third = await upload(h, owner, webm, "video/webm", "video/webm", "screen.webm");
  // Download names come from the approved snapshot, not the first private upload.
  const body = snapshot([
    {...first.video, name: "Café (reviewer's cut).M4V"},
    {...second.video, name: "capture.mov.exe"},
    {...third.video, name: "screen.webm"},
  ]);
  const { PUBLIC_SESSIONS: bucket, AXO_ASSETS: source } = await h.mf.getBindings<Pick<Env, "PUBLIC_SESSIONS" | "AXO_ASSETS">>();
  const invalid = await upload(h, owner, Buffer.from("not a WebM"), "video/webm", "application/octet-stream", "bad.webm");
  assert.ok("error" in await other.publish(body));
  for (const bad of [invalid.video, { ...first.video, size: 1 }, { ...first.video, mimeType: "video/webm" as const },
    { ...first.video, asset: "sha256:" + "0".repeat(64) }]) assert.ok("error" in await owner.publish(snapshot([bad])));
  assert.equal((await bucket.list()).objects.length, 0);
  const reply = await owner.publish(body);
  assert.ok("result" in reply, JSON.stringify(reply));
  const id = sharePublishResultSchema.parse(reply.result).shareId;
  const url = new URL(`api/public-sessions/${id}/videos/${first.hash}`, h.url);
  const staged = `share-videos/${id}/${first.hash}`;
  assert.equal(await bucket.head(staged), null);
  // Legacy matching never changes the type or filename on the private original.
  const meta = await fetch(first.url, {method: "HEAD", headers: owner.session.headers});
  const wire = meta.headers.get("X-Axo-Attachment");
  assert.ok(wire);
  const attachment = JSON.parse(Buffer.from(wire, "base64").toString());
  assert.equal(attachment.mimeType, "application/octet-stream");
  assert.equal(attachment.name, "original.bin");
  assert.equal((await fetch(new URL(first.url.pathname + "/delete", h.url), {method: "POST", headers: {
    ...owner.session.headers, "Content-Type": "application/json" }, body: JSON.stringify({version: 1})})).status, 200);
  const retry = await owner.publish(body), lookup = await owner.lookup(body.publicationId);
  assert.ok("result" in retry && "result" in lookup);
  assert.deepEqual(retry.result, reply.result);
  assert.deepEqual(lookup.result, reply.result);
  for (const [item, original, disposition] of [
    [first, mp4, `inline; filename="video.mp4"; filename*=UTF-8''Caf%C3%A9%20%28reviewer%27s%20cut%29.M4V`],
    [second, mov, 'inline; filename="video.mov"'],
    [third, webm, `inline; filename="video.webm"; filename*=UTF-8''screen.webm`],
  ] as const) {
    const response = await fetch(new URL(item.hash, url));
    assert.equal(response.headers.get("content-type"), item.video.mimeType);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.match(response.headers.get("content-security-policy") ?? "", /default-src 'none'/);
    assert.equal(response.headers.get("content-disposition"), disposition);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), original);
  }
  await checkRangeRequests(url, first.hash, mp4);
  const unlisted = "0".repeat(64);
  await bucket.put(`share-videos/${id}/${unlisted}`, new Uint8Array(mp4));
  assert.equal((await fetch(new URL(unlisted, url), {headers: { Range: "bytes=0-0" }})).status, 404);
  assert.equal((await fetch(first.url, { headers: owner.session.headers })).status, 404);
  const another = await owner.publish(snapshot([second.video]));
  assert.ok("result" in another);
  const anotherId = sharePublishResultSchema.parse(another.result).shareId;
  async function deletePrivate(item: typeof first) {
    const headers = owner.session.headers;
    const head = await fetch(item.url, {method: "HEAD", headers});
    assert.equal((await fetch(new URL(item.url.pathname + "/delete", h.url), {method: "POST", headers: {
      ...headers, "Content-Type": "application/json" }, body: JSON.stringify({version: Number(head.headers.get("X-Axo-Asset-Version"))})})).status, 200);
  }
  await deletePrivate(second);
  await deletePrivate(third);
  const revived = await fetch(third.url, {method: "PUT", headers: {...owner.session.headers,
    "X-Axo-Asset-Name": "revived.webm"}, body: new Uint8Array(webm)});
  assert.equal(revived.status, 200);
  const listed = accountShareListSchema.parse(await (await fetch(new URL("api/v1/account/shares", h.url), { headers: owner.session.headers })).json());
  assert.equal(listed.shares.length, 2);
  assert.equal((await fetch(new URL(`api/v1/account/shares/${id}/delete`, h.url), {method: "POST", headers: owner.session.headers})).status, 204);
  assert.equal((await bucket.list({ prefix: `share-videos/${id}/` })).objects.length, 0);
  const objectKey = (hash: string) => `accounts/${owner.session.accountId}/${hash}`;
  assert.equal(await source.head(objectKey(first.hash)), null, "last pin purges hidden bytes");
  assert.ok(await source.head(objectKey(second.hash)), "second pin retains hidden bytes");
  assert.ok(await source.head(objectKey(third.hash)), "revived asset remains ready");
  assert.equal((await fetch(new URL(`api/v1/account/shares/${anotherId}/delete`, h.url), {method: "POST", headers: owner.session.headers})).status, 204);
  assert.equal(await source.head(objectKey(second.hash)), null);
  const legacyId = "A".repeat(22);
  const legacyUrl = new URL(url.pathname.replace(id, legacyId), h.url);
  await bucket.put(`shares/${legacyId}.json`, JSON.stringify(body), {customMetadata: {principal: owner.session.accountId}});
  assert.equal((await fetch(legacyUrl)).status, 404, "legacy reads never fall back to private bytes");
  await bucket.put(`share-videos/${legacyId}/${first.hash}`, new Uint8Array(mp4));
  await checkRangeRequests(legacyUrl, first.hash, mp4);
  await bucket.put(`shares/${id}.json`, JSON.stringify(body));
  await bucket.put(staged, new Uint8Array(mp4));
  for (const method of ["GET", "HEAD"]) {
    const r = await fetch(url, { method, headers: { Range: "bytes=0-3" } });
    assert.equal(r.status, 404);
    assert.equal(r.headers.get("cache-control"), "no-store");
    assert.equal(r.headers.get("content-range"), null);
  }
  assert.ok("error" in await owner.publish(body));
});
