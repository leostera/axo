import assert from "node:assert/strict";
import { test } from "node:test";
import { parseTranscript, validateTranscript } from "@leostera/atxf";
import { sharedSnapshotSchema, type SharedSnapshot } from "../src/share.ts";
import { shareToAtxf } from "../src/share-atxf.ts";

const shareId = "fuVgs7XzUJNX7wpVhCTqWg";

const tool = (callId: string | null, command: string, output: string, status: "completed" | "failed" | "running" = "completed") => ({
  callId, name: "bash", kind: "shell" as const, subtitle: null, command, status, output, outputTruncated: false,
});

// As packages/pi-axo/src/share.ts builds it: one assistant entry split into `#<piece>` messages.
const snapshot: SharedSnapshot = sharedSnapshotSchema.parse({
  version: 1,
  title: "riot: zcaml toolchain",
  emoji: "🐫",
  model: { provider: "anthropic", id: "claude-opus-4-5", name: "Claude Opus 4.5" },
  publishedAt: "2026-11-06T23:14:19.610Z",
  messages: [
    { id: "u1", role: "user", text: "could you explore [redacted:internal-resource-identifier]?", timestamp: 1_793_968_478_817, tool: null, images: [] },
    { id: "a1#0", role: "assistant", text: "Looking.", timestamp: 1_793_968_478_848, tool: null, images: [] },
    { id: "a1#1", role: "tool", text: "", timestamp: 1_793_968_478_848, tool: tool("toolu_1", "ls", "README.md"), images: [] },
    { id: "a1#2", role: "tool", text: "", timestamp: 1_793_968_478_848, tool: tool("toolu_2", "false", "", "failed"), images: [] },
    { id: "a2#0", role: "tool", text: "", timestamp: 1_793_968_479_000, tool: { ...tool(null, "cat big", "…"), outputTruncated: true }, images: [] },
    { id: "a2#1", role: "tool", text: "", timestamp: 1_793_968_479_000, tool: tool("toolu_4", "sleep 9", "", "running"), images: [] },
    { id: "a3#0", role: "assistant", text: "## Done\nIt **works**.", timestamp: 1_793_968_480_000, tool: null, images: [] },
  ],
});

test("a share downloads as a valid ATXF transcript", () => {
  const text = shareToAtxf(shareId, snapshot);
  const result = validateTranscript(text);
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.ok, true);
});

test("the transcript keeps the conversation's order, calls and results", () => {
  const { header, records } = parseTranscript(shareToAtxf(shareId, snapshot));
  assert.equal(header.id, shareId);
  assert.equal((header as { title?: string }).title, "riot: zcaml toolchain");
  assert.deepEqual(records.map(record => record.type === "message" ? `${record.role}:${record.id}` : record.type), [
    "settings", "user:u1", "assistant:a1", "tool:toolu_1:result", "tool:toolu_2:result",
    "assistant:a2", "tool:a2-call-0:result", "assistant:a3",
  ]);
  // Each record hangs off the one before it: the snapshot is one linear branch.
  records.forEach((record, index) => {
    if ("parentId" in record) assert.equal(record.parentId, index === 0 ? null : records[index - 1]!.id);
  });
  const first = records[2]!;
  assert.ok(first.type === "message" && first.role === "assistant");
  assert.deepEqual(first.content, [
    { type: "text", text: "Looking." },
    { type: "tool_call", id: "toolu_1", name: "bash", kind: "function", arguments: { command: "ls" } },
    { type: "tool_call", id: "toolu_2", name: "bash", kind: "function", arguments: { command: "false" } },
  ]);
  const failed = records[4]!;
  assert.ok(failed.type === "message" && failed.role === "tool");
  assert.equal(failed.isError, true);
  const truncated = records[6]!;
  assert.deepEqual(truncated.ext, { axo: { outputTruncated: true } });
});

const image = { asset: `sha256:${"a".repeat(64)}`, name: "diagram.png", mimeType: "image/png", size: 123 };
const imageUri = `https://axo.leostera.dev/api/public-sessions/${shareId}/images/${"a".repeat(64)}`;

test("recorded reasoning and user, assistant and tool images survive the download", () => {
  const withMedia = sharedSnapshotSchema.parse({
    ...snapshot,
    redaction: "none",
    messages: [
      { ...snapshot.messages[0], images: [image] },
      { id: "a1#reasoning", role: "thinking", text: "Recorded explanation from a synthetic transcript.", timestamp: 1_793_968_478_848, tool: null, images: [] },
      { ...snapshot.messages[1], images: [image] },
      ...snapshot.messages.slice(2).map((message, index) => index === 0
        ? { ...message, tool: { ...message.tool, output: "" }, images: [image] }
        : message),
    ],
  });
  const download = shareToAtxf(shareId, withMedia);
  assert.deepEqual(validateTranscript(download).diagnostics, []);
  const { header, records } = parseTranscript(download);
  assert.equal(header.fidelity?.reasoning, "raw");
  assert.equal((header.ext?.axo as { redaction: string }).redaction, "none");
  const user = records[1]!;
  assert.ok(user.type === "message" && user.role === "user");
  assert.deepEqual(user.content, [
    { type: "text", text: snapshot.messages[0]!.text },
    { type: "image", mediaType: "image/png", uri: imageUri },
  ]);
  const assistant = records[2]!;
  assert.ok(assistant.type === "message" && assistant.role === "assistant");
  assert.deepEqual(assistant.content.slice(0, 3), [
    { type: "reasoning", text: "Recorded explanation from a synthetic transcript." },
    { type: "text", text: "Looking." },
    { type: "image", mediaType: "image/png", uri: imageUri },
  ]);
  const result = records[3]!;
  assert.ok(result.type === "message" && result.role === "tool");
  assert.equal(result.toolCallId, "toolu_1");
  assert.deepEqual(result.content, [{ type: "image", mediaType: "image/png", uri: imageUri }]);
  assert.ok(!download.includes("replay"));
  assert.ok(!download.includes("/api/v1/account/assets/"));
});

test("legacy empty assistant text still exports a valid content block", () => {
  const empty = sharedSnapshotSchema.parse({
    ...snapshot,
    messages: [{ ...snapshot.messages[1], text: "" }],
  });
  const download = shareToAtxf(shareId, empty);
  assert.equal(validateTranscript(download).ok, true);
  const assistant = parseTranscript(download).records[1]!;
  assert.ok(assistant.type === "message" && assistant.role === "assistant");
  assert.deepEqual(assistant.content, [{ type: "text", text: "" }]);
});

test("image-only messages remain images, including downloadable HEIC", () => {
  const imageOnly = sharedSnapshotSchema.parse({
    ...snapshot,
    redaction: "redacted",
    messages: [{ ...snapshot.messages[0], text: "", images: [{ ...image, name: "photo.heic", mimeType: "image/heic" }] }],
  });
  const download = shareToAtxf(shareId, imageOnly);
  assert.equal(validateTranscript(download).ok, true);
  const { records } = parseTranscript(download);
  const user = records[1]!;
  assert.ok(user.type === "message" && user.role === "user");
  assert.deepEqual(user.content, [{ type: "image", mediaType: "image/heic", uri: imageUri }]);
});

test("a share published before emoji and model existed still converts", () => {
  const { emoji: _emoji, model: _model, ...old } = snapshot;
  const result = validateTranscript(shareToAtxf(shareId, old));
  assert.equal(result.ok, true);
  assert.equal(parseTranscript(shareToAtxf(shareId, old)).records[0]!.type, "message");
});
