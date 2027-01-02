import assert from "node:assert/strict";
import test from "node:test";
import { parseSseStream, parseSseText, type SseEvent } from "../src/sse.ts";

async function collect(chunks: Array<string | Uint8Array>): Promise<SseEvent[]> {
  async function* source(): AsyncGenerator<string | Uint8Array> {
    for (const chunk of chunks) yield chunk;
  }
  const events: SseEvent[] = [];
  for await (const event of parseSseStream(source())) events.push(event);
  return events;
}

test("parses data frames, comments, event names, ids, retries, and multiline data", async () => {
  const events = await parseSseText(
    [
      ": keepalive",
      "",
      "data: {\"a\":1}",
      "",
      "event: custom",
      "id: 42",
      "retry: 1500",
      "data: line one",
      "data: line two",
      "",
      "data:no-space",
      "",
    ].join("\n"),
  );
  assert.deepEqual(events, [
    { event: "message", data: "{\"a\":1}" },
    { event: "custom", data: "line one\nline two", id: "42", retry: 1500 },
    { event: "message", data: "no-space" },
  ]);
});

test("handles CRLF and CR line endings and final event without trailing blank line", async () => {
  const events = await parseSseText("data: a\r\n\r\ndata: b\r\rdata: c");
  assert.deepEqual(events.map(event => event.data), ["a", "b", "c"]);
});

test("handles chunk boundaries including split CRLF and multibyte UTF-8", async () => {
  const encoder = new TextEncoder();
  const text = "data: héllo 🌊\r\n\r\ndata: second\n\n";
  const bytes = encoder.encode(text);
  const chunks: Uint8Array[] = [];
  // Split every byte to exercise CRLF and UTF-8 boundary handling.
  for (let index = 0; index < bytes.length; index++) chunks.push(bytes.slice(index, index + 1));
  const events = await collect(chunks);
  assert.deepEqual(events.map(event => event.data), ["héllo 🌊", "second"]);
});

test("handles empty input and ignores comment-only blocks", async () => {
  assert.deepEqual(await parseSseText(""), []);
  assert.deepEqual(await parseSseText(": only comment\n\n"), []);
  assert.deepEqual(await collect(["data: ", "\n\n"]), [{ event: "message", data: "" }]);
});
