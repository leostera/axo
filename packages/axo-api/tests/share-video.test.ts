import assert from "node:assert/strict";
import { test } from "node:test";
import { parseTranscript, validateTranscript } from "@leostera/atxf";
import { SHARE_LIMITS, sharedSnapshotSchema, type SharedSnapshot } from "../src/share.ts";
import { shareToAtxf } from "../src/share-atxf.ts";

const id = "fuVgs7XzUJNX7wpVhCTqWg";
const video = { asset: `sha256:${"b".repeat(64)}`, name: "demo.mp4", mimeType: "video/mp4", size: 123 };
const row = { id: "u1", role: "user", text: "", timestamp: null, tool: null, images: [] };
const snapshot = { version: 1, title: "Video demo", publishedAt: "2026-12-06T00:00:00.000Z", redaction: "none", messages: [{ ...row, videos: [video] }] };
const resource = {
  type: "resource", name: video.name, mediaType: video.mimeType,
  uri: `https://axo.leostera.dev/api/public-sessions/${id}/videos/${"b".repeat(64)}`,
};

for (const mimeType of ["video/mp4", "video/webm", "video/quicktime"]) {
  test(`${mimeType} video-only snapshots require explicit consent mode`, () => {
    const input = { ...snapshot, messages: [{ ...row, videos: [{ ...video, mimeType }] }] };
    assert.equal(sharedSnapshotSchema.safeParse(input).success, true);
    assert.equal(sharedSnapshotSchema.safeParse({ ...input, redaction: "redacted" }).success, true);
    const { redaction: _, ...withoutMode } = input;
    assert.equal(sharedSnapshotSchema.safeParse(withoutMode).success, false);
  });
}

test("legacy snapshot parsing does not inject fields or change publication-body serialization", () => {
  const { redaction: _, ...legacy } = { ...snapshot, messages: [row] };
  const parsed = sharedSnapshotSchema.parse(legacy);
  assert.equal(Object.hasOwn(parsed.messages[0]!, "videos"), false);
  assert.equal(JSON.stringify(parsed), JSON.stringify(legacy));
});

test("video and image domains are separate; arbitrary paths, URIs, types and excess bytes fail", () => {
  const accepts = (attachment: unknown) => sharedSnapshotSchema.safeParse({ ...snapshot, messages: [{ ...row, videos: [attachment] }] }).success;
  for (const mimeType of ["image/png", "application/octet-stream", "text/html", "video/ogg", "video/x-matroska", "image/svg+xml"]) {
    assert.equal(accepts({ ...video, mimeType }), false, mimeType);
  }
  for (const asset of ["/tmp/video.mp4", "https://example.com/video.mp4", "data:video/mp4;base64,AAAA", `sha256:${"A".repeat(64)}`]) {
    assert.equal(accepts({ ...video, asset }), false, asset);
  }
  assert.equal(accepts({ ...video, size: SHARE_LIMITS.mediaBytes + 1 }), true);
  assert.equal(accepts({ ...video, size: 5 * 1024 ** 3 }), true);
  for (const size of [0, -1, 0.5, 5 * 1024 ** 3 + 1]) assert.equal(accepts({ ...video, size }), false);
  for (const name of ["../video.mp4", "folder\\video.mp4", "video\n.mp4"]) assert.equal(accepts({ ...video, name }), false);
  assert.equal(accepts({ ...video, url: "https://example.com" }), false);
  assert.equal(sharedSnapshotSchema.safeParse({ ...snapshot, messages: [{ ...row, images: [video] }] }).success, false);
});

test("user and tool-result videos export as real ATXF resources in order", () => {
  const input: SharedSnapshot = sharedSnapshotSchema.parse({
    ...snapshot,
    messages: [
      { ...row, videos: [video] },
      { ...row, id: "a1#0", role: "tool", videos: [video], tool: {
        callId: "render-1", name: "render", kind: "generic", subtitle: null, command: null,
        status: "completed", output: "", outputTruncated: false,
      } },
    ],
  });
  const download = shareToAtxf(id, input);
  assert.deepEqual(validateTranscript(download).diagnostics, []);
  const { records } = parseTranscript(download);
  assert.deepEqual(records.map(r => r.type === "message" ? r.role : r.type), ["user", "assistant", "tool"]);
  const user = records[0]!, result = records[2]!;
  assert.ok(user.type === "message" && user.role === "user");
  assert.deepEqual(user.content, [resource]);
  assert.ok(result.type === "message" && result.role === "tool");
  assert.equal(result.toolCallId, "render-1");
  assert.deepEqual(result.content, [resource]);
  assert.ok(!download.includes("/api/v1/account/assets/"));
  assert.ok(!download.includes("file://"));
});

test("assistant videos use valid ATXF 0.1 links plus explicit resource metadata, not invented tool calls", () => {
  const input = sharedSnapshotSchema.parse({ ...snapshot, messages: [{ ...row, id: "a1#0", role: "assistant", videos: [video] }] });
  const download = shareToAtxf(id, input);
  assert.deepEqual(validateTranscript(download).diagnostics, []);
  const { records } = parseTranscript(download);
  assert.equal(records.length, 1);
  const assistant = records[0]!;
  assert.ok(assistant.type === "message" && assistant.role === "assistant");
  assert.deepEqual(assistant.content, [{ type: "text", text: `Video attachment: ${video.name}\n${resource.uri}` }]);
  assert.deepEqual(assistant.ext, { axo: { videos: [resource] } });
  assert.ok(!download.includes("tool_call"));
});
