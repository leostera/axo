import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { prepareSharedMessages, prepareShareMedia } from "../src/share.js";
import { checkMediaBudget, type ImageSelector, type SharedImage } from "../src/share-images.js";
import { promptContent } from "../src/attachments.js";

const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aDy0AAAAASUVORK5CYII=", "base64");
const image: SharedImage = { asset: "sha256:" + createHash("sha256").update(bytes).digest("hex"), name: "Sketch.png", mimeType: "image/png", size: bytes.length };
const path = "/private/cache/sketch.png";
const photo: SharedImage = { asset: "sha256:" + "b".repeat(64), name: "Large photo.heic", size: 6_000_005, mimeType: "image/heic" };
const block = { type: "image", data: bytes.toString("base64"), mimeType: "image/png" };
const entry = (id: string, role: string, content: unknown, extra: Record<string, unknown> = {}) => ({ type: "message", id, message: { role, content, ...extra } });

test("image-only native prompts keep attachment order and exact metadata, never rounded bytes, paths or duplicate inline images", async () => {
  const content = promptContent("", [{ ...photo, path }, { ...image, path }], () => bytes);
  const plan = prepareSharedMessages([entry("u", "user", content)]);
  const calls: (readonly ImageSelector[])[] = [];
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
