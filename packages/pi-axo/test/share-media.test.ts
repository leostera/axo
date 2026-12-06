import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { prepareSharedMessages, prepareShareMedia } from "../src/share.js";
import { checkMediaBudget, type MediaSelector, type SharedImage, type SharedVideo } from "../src/share-media.js";
import { attachmentLine, promptContent } from "../src/attachments.js";

const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aDy0AAAAASUVORK5CYII=", "base64");
const image: SharedImage = { asset: "sha256:" + createHash("sha256").update(bytes).digest("hex"), name: "Sketch.png", mimeType: "image/png", size: bytes.length };
const path = "/private/cache/sketch.png";
const photo: SharedImage = { asset: "sha256:" + "b".repeat(64), name: "Large photo.heic", size: 6_000_005, mimeType: "image/heic" };
const block = { type: "image", data: bytes.toString("base64"), mimeType: "image/png" };
const entry = (id: string, role: string, content: unknown, extra: Record<string, unknown> = {}) => ({ type: "message", id, message: { role, content, ...extra } });

test("image-only native prompts keep attachment order and exact metadata, never rounded bytes, paths or duplicate inline images", async () => {
  const content = promptContent("", [{ ...photo, path }, { ...image, path }], () => bytes);
  const plan = prepareSharedMessages([entry("u", "user", content)]);
  const calls: (readonly MediaSelector[])[] = [];
  const prepared = await prepareShareMedia(plan, false, async selectors => {
    calls.push(selectors);
    return { images: selectors.map(s => s.asset ? photo : image) };
  });
  assert.deepEqual(calls, [[{ entryId: "u", index: 0, asset: photo.asset }]], "preview only reads existing marker metadata");
  assert.deepEqual(prepared.messages.map(m => [m.role, m.text, m.images]), [["user", "", [photo, image]]]);
  assert.doesNotMatch(JSON.stringify(prepared.messages), /source|entryId|private\/cache|axo-asset:|iVBORw/);
  await prepared.materialize();
  assert.deepEqual(calls[1], [{ entryId: "u", index: 1 }], "post-approval store takes the actual inline block index");
});

test("literal attachment prose stays text; Windows marker locations never leave the transcript", async () => {
  const prose = "[Attached image: example]\n[Attached file: example (image/png, 10 KB) at C:\\notes.png]";
  const windows = "C:\\Users\\person\\Axo cache\\photo.heic";
  for (const marker of [
    `[Attached image: ${photo.name} at ${windows} axo-asset:${photo.asset}]`,
    `[Attached file: ${photo.name} (image/heic, 5.7 MB) at ${windows} axo-asset:${photo.asset}]`,
  ]) {
    const plan = prepareSharedMessages([entry("u", "user", prose + "\n" + marker)]);
    const prepared = await prepareShareMedia(plan, false, async selectors => {
      assert.deepEqual(selectors, [{ entryId: "u", index: 0, asset: photo.asset }]);
      return { images: [photo] };
    });
    assert.equal(prepared.messages[0]?.text, prose);
    assert.deepEqual(prepared.messages[0]?.images, [photo]);
    assert.throws(() => prepareSharedMessages([entry("u", "user", marker.replace(photo.asset, "sha256:broken"))]), /invalid/);
  }
});

test("tool-result and assistant images stay on their own pieces, even for an orphaned tool result", async () => {
  const entries = [entry("a", "assistant", [block, { type: "reasoning", text: "Recorded note" }, { type: "toolCall", id: "c", name: "read" }, block]),
    entry("r", "toolResult", [block], { toolCallId: "c", toolName: "read" }),
    entry("orphan", "toolResult", [block], { toolCallId: "lost", toolName: "other" })];
  let stored = 0;
  const prepared = await prepareShareMedia(prepareSharedMessages(entries), false, async selectors => {
    stored++;
    assert.equal(selectors.length, 1, "identical image bytes need storing only once");
    return { images: [image] };
  });
  assert.deepEqual(prepared.messages.map(m => [m.role, m.images.length]), [["assistant", 1], ["thinking", 0], ["tool", 1], ["assistant", 1], ["tool", 1]]);
  assert.equal(stored, 0);
  await prepared.materialize();
  assert.equal(stored, 1);
});

test("missing metadata, invalid inline data and mismatched returns stop the whole preparation", async () => {
  assert.throws(() => prepareSharedMessages([entry("bad", "user", [{ ...block, data: "!" }])]), /invalid/);
  assert.throws(() => prepareSharedMessages([entry("bad", "assistant", [{ ...block, mimeType: "image/svg+xml" }])]), /invalid/);
  const marker = `[Attached image: Large photo.heic at ${path} axo-asset:${photo.asset}]`;
  const plan = prepareSharedMessages([entry("u", "user", marker)]);
  for (const result of [null, { images: [] }, { images: [image] }, { images: [{ ...photo, name: path }] }]) {
    await assert.rejects(prepareShareMedia(plan, false, async () => result), /invalid|unavailable/);
  }
  await assert.rejects(prepareShareMedia(plan, false, async () => ({ images: [{ ...photo, size: 32 * 1024 * 1024 + 1 }] })), /32 MiB/);
});

test("widget and image bytes count together, with repeated bytes counted once", async () => {
  checkMediaBudget([photo, photo, { asset: "other", size: 32 * 1024 * 1024 - photo.size }]);
  assert.throws(() => checkMediaBudget(Array.from({ length: 33 }, (_, i) => ({ asset: String(i), size: 1 }))), /32 distinct/);
  const page = { webview: 1, asset: "sha256:" + "c".repeat(64), title: "Page", alt: "Page description", height: 320, size: 8 * 1024 * 1024 };
  const plan = prepareSharedMessages([entry("u", "user", `[Attached image: ${photo.name} at ${path} axo-asset:${photo.asset}]`),
    entry("a", "assistant", [{ type: "toolCall", name: "widget", id: "w" }]), entry("r", "toolResult", "stored", { toolCallId: "w", details: page })]);
  const store = async () => ({ images: [{ ...photo, size: 25 * 1024 * 1024 }] });
  await assert.rejects(prepareShareMedia(plan, true, store), /32 MiB/);
  assert.equal((await prepareShareMedia(plan, false, store)).messages[0]?.images.length, 1);
});

const mp4: SharedVideo = { asset: "sha256:" + "1".repeat(64), name: "Scene (1).mp4", mimeType: "video/mp4", size: 1_000_001 };
const webm: SharedVideo = { asset: "sha256:" + "2".repeat(64), name: "Demo.WEBM", mimeType: "video/webm", size: 20 };
const mov: SharedVideo = { asset: "sha256:" + "3".repeat(64), name: "Screen recording.MOV", mimeType: "video/quicktime", size: 50 };
const generic = "application/octet-stream";
const line = (media: SharedVideo, mimeType: string = media.mimeType) => attachmentLine({ ...media, mimeType, path });

test("video-only messages, ordered videos and tool output survive; only canonical user and tool markers select assets", async () => {
  const json = JSON.stringify({ type: "file", attachment: mp4, url: "https://example.invalid/demo.mp4" });
  const entries = [entry("u", "user", [webm, mp4].map(v => ({ type: "text", text: line(v, generic) }))),
    entry("a", "assistant", [{ type: "text", text: line(mp4) }, { type: "toolCall", name: "apps_run", id: "c" }]),
    entry("r", "toolResult", "before\n" + line(mov) + "\nafter\n" + json, { toolCallId: "c" }),
    entry("orphan", "toolResult", line(mp4), { toolName: "other", toolCallId: "lost" })];
  const calls: (readonly MediaSelector[])[] = [];
  const media = await prepareShareMedia(prepareSharedMessages(entries), false, async selectors => {
    calls.push(selectors);
    return { images: [{ ...webm, mimeType: generic }, mp4, mov] };
  });
  assert.deepEqual(media.messages.map(m => [m.role, m.text, m.videos]), [
    ["user", "", [webm, mp4]], ["assistant", line(mp4), undefined], ["tool", "", [mov]], ["tool", "", [mp4]],
  ]);
  assert.equal(media.messages[2]?.tool?.output, "before\nafter\n" + json);
  assert.ok(media.messages.every(m => m.images.length === 0));
  await media.materialize();
  assert.deepEqual(calls, [[{ entryId: "u", index: 0, asset: webm.asset }, { entryId: "u", index: 1, asset: mp4.asset }, { entryId: "r", index: 0, asset: mov.asset }]]);
});

test("video metadata is exact or narrowly normalized from legacy storage, never inferred from paths or other generic types", async () => {
  for (const video of [mp4, { ...mp4, name: "Teaser.M4V" }, webm, mov]) {
    const plan = prepareSharedMessages([entry("u", "user", line(video, generic))]);
    const prepare = (item: unknown) => prepareShareMedia(plan, false, async () => ({ images: [item] }));
    const stored = { ...video, name: "first-upload.bin", mimeType: generic };
    assert.deepEqual((await prepare(stored)).messages[0]?.videos, [video]);
    assert.equal(stored.mimeType, generic);
    assert.equal(stored.name, "first-upload.bin");
    for (const bad of [{ ...video, size: 0 }, { ...video, name: path }, { ...video, mimeType: "image/jpeg" },
      { ...video, mimeType: "application/pdf" }, { ...stored, name: path }]) {
      await assert.rejects(prepare(bad), /invalid/);
    }
  }
  const ordinary = [line({ ...mov, name: "source.ts" }, generic).replace(path, "/cache/movie.mkv"), line(mov, "text/plain"), "https://example.invalid/movie.mp4"].join("\n");
  const plain = await prepareShareMedia(prepareSharedMessages([entry("u", "user", ordinary)]), true, () => assert.fail("no locator"));
  assert.equal(plain.messages[0]?.text, ordinary);
  assert.ok(plain.messages[0] && !("videos" in plain.messages[0]));
});

test("malformed video markers fail the whole branch instead of leaking the marker or omitting its attachment", async () => {
  for (const role of ["user", "toolResult"]) {
    for (const marker of [line(mov).replace(mov.asset, "broken"), line(mov, generic).replace(/ axo-asset:.*$/, "]"),
      line(mp4).replace("976.6 KB", "bad"), line({ ...mov, name: "../private.mov" })]) {
      assert.throws(() => prepareSharedMessages([entry("u", role, "existing text\n" + marker, { toolName: "apps_run" })]), /invalid/);
    }
  }
  const conflicting = prepareSharedMessages([entry("u", "user", line(mp4) + "\n" + line({ ...mp4, mimeType: "video/webm" }))]);
  await assert.rejects(prepareShareMedia(conflicting, true, async () => ({ images: [mp4] })), /invalid/);
  const imageMarker = prepareSharedMessages([entry("u", "user", `[Attached image: not-an-image at nowhere axo-asset:${mp4.asset}]`)]);
  await assert.rejects(prepareShareMedia(imageMarker, true, async () => ({ images: [mp4] })), /invalid/);
});

test("image, video and widget share one budget; repeated video bytes count once", async () => {
  const size = 32 * 1024 * 1024 - 42 - bytes.length;
  const page = { webview: 1, asset: "sha256:" + "c".repeat(64), title: "Page", alt: "Page description", height: 320, size: 42 };
  const entries = [entry("u", "user", [block, { type: "text", text: line(mov) + "\n" + line(mov) }]),
    entry("a", "assistant", [{ type: "toolCall", name: "widget", id: "w" }]), entry("r", "toolResult", "", { toolCallId: "w", details: page })];
  const plan = prepareSharedMessages(entries);
  const prepare = (bytes: number) => prepareShareMedia(plan, true, async () => ({ images: [{ ...mov, size: bytes }] }));
  assert.equal((await prepare(size)).messages[0]?.videos?.length, 2);
  await assert.rejects(prepare(size + 1), /32 MiB/);
  const many = [block, ...Array.from({ length: 32 }, (_, i) => ({ type: "text", text: line({ ...mov, asset: "sha256:" + i.toString(16).padStart(64, "0") }) }))];
  await assert.rejects(prepareShareMedia(prepareSharedMessages([entry("u", "user", many)]), false, () => assert.fail("quota before lookup")), /32 distinct/);
});
