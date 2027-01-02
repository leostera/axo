import assert from "node:assert/strict";
import test from "node:test";
import {
  CHAT_ROLE_ASSISTANT,
  CHAT_ROLE_SYSTEM,
  CHAT_ROLE_USER,
  TOOL_MODE_AUTO,
  TOOL_MODE_REQUIRED,
  convertMessages,
  convertToolChoice,
  convertTools,
} from "../src/messages.ts";

function text(value: string): { value: string } {
  return { value };
}

function toolCall(callId: string, name: string, input: unknown): { callId: string; name: string; input: unknown } {
  return { callId, name, input };
}

function toolResult(callId: string, content: unknown[]): { callId: string; content: unknown[] } {
  return { callId, content };
}

function dataPart(mimeType: string, bytes: Uint8Array): { mimeType: string; data: Uint8Array } {
  return { mimeType, data: bytes };
}

test("converts plain user and assistant messages", () => {
  assert.deepEqual(
    convertMessages([
      { role: CHAT_ROLE_USER, content: "hello" },
      { role: CHAT_ROLE_USER, content: [text("part one "), text("part two")] },
      { role: CHAT_ROLE_ASSISTANT, content: [text("hi there")] },
    ]),
    [
      { role: "user", content: "hello" },
      { role: "user", content: "part one part two" },
      { role: "assistant", content: "hi there" },
    ],
  );
});

test("converts assistant tool calls with JSON string arguments", () => {
  const converted = convertMessages([
    {
      role: CHAT_ROLE_ASSISTANT,
      content: [text("Let me check."), toolCall("call_1", "read_file", { path: "a.txt", line: 2 })],
    },
    {
      role: CHAT_ROLE_ASSISTANT,
      content: [toolCall("", "noop", {})],
    },
  ]);
  assert.deepEqual(converted, [
    {
      role: "assistant",
      content: "Let me check.",
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: { name: "read_file", arguments: JSON.stringify({ path: "a.txt", line: 2 }) },
        },
      ],
    },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "call_0",
          type: "function",
          function: { name: "noop", arguments: "{}" },
        },
      ],
    },
  ]);
});

test("converts user tool results into tool messages and keeps user text", () => {
  const converted = convertMessages([
    {
      role: CHAT_ROLE_USER,
      content: [
        toolResult("call_1", [text("result A")]),
        toolResult("call_2", [text("result "), text("B")]),
        text("now continue"),
      ],
    },
  ]);
  assert.deepEqual(converted, [
    { role: "tool", tool_call_id: "call_1", content: "result A" },
    { role: "tool", tool_call_id: "call_2", content: "result B" },
    { role: "user", content: "now continue" },
  ]);
});

test("converts image and text data parts for user messages", () => {
  const png = new Uint8Array([137, 80, 78, 71]);
  const converted = convertMessages([
    {
      role: CHAT_ROLE_USER,
      content: [
        text("look at this"),
        dataPart("image/png", png),
        dataPart("text/plain", new TextEncoder().encode("extra text")),
        dataPart("image/svg+xml", new TextEncoder().encode("<svg/>")),
      ],
    },
  ]);
  assert.deepEqual(converted, [
    {
      role: "user",
      content: [
        { type: "text", text: "look at this" },
        { type: "image_url", image_url: { url: `data:image/png;base64,${Buffer.from(png).toString("base64")}` } },
        { type: "text", text: "extra text" },
        { type: "text", text: "[image/svg+xml data: 6 bytes]" },
      ],
    },
  ]);
});

test("converts images inside tool results into a follow-up user message", () => {
  const jpeg = new Uint8Array([255, 216, 255]);
  const converted = convertMessages([
    {
      role: CHAT_ROLE_USER,
      content: [
        toolResult("call_shot", [text("screenshot:"), dataPart("image/jpeg", jpeg)]),
      ],
    },
  ]);
  assert.deepEqual(converted, [
    { role: "tool", tool_call_id: "call_shot", content: "screenshot:" },
    {
      role: "user",
      content: [
        { type: "text", text: "Image(s) from tool results:" },
        { type: "image_url", image_url: { url: `data:image/jpeg;base64,${Buffer.from(jpeg).toString("base64")}` } },
      ],
    },
  ]);
});

test("converts tool declarations and tool choice", () => {
  assert.deepEqual(
    convertTools([
      {
        name: "read_file",
        description: "Read a file",
        inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      },
      { name: "no_schema" },
    ]),
    [
      {
        type: "function",
        function: {
          name: "read_file",
          description: "Read a file",
          parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
        },
      },
      {
        type: "function",
        function: {
          name: "no_schema",
          parameters: { type: "object", properties: {} },
        },
      },
    ],
  );
  assert.equal(convertTools([]), undefined);
  assert.equal(convertTools(undefined), undefined);
  assert.equal(convertToolChoice(TOOL_MODE_AUTO, true), "auto");
  assert.equal(convertToolChoice(TOOL_MODE_REQUIRED, true), "required");
  assert.equal(convertToolChoice(TOOL_MODE_REQUIRED, false), undefined);
  assert.equal(convertToolChoice(undefined, true), "auto");
});

test("ignores unknown parts and empty messages", () => {
  assert.deepEqual(
    convertMessages([
      { role: CHAT_ROLE_USER, content: [text(""), { weird: true }] },
      { role: CHAT_ROLE_USER, content: "" },
    ]),
    [],
  );
});

test("converts system messages (role 3) to OpenAI system messages", () => {
  assert.deepEqual(
    convertMessages([
      { role: CHAT_ROLE_SYSTEM, content: [text("You are helpful."), text(" Be brief.")] },
      { role: CHAT_ROLE_SYSTEM, content: "Plain system prompt" },
      { role: CHAT_ROLE_SYSTEM, content: [{ weird: true }] },
    ]),
    [
      { role: "system", content: "You are helpful. Be brief." },
      { role: "system", content: "Plain system prompt" },
    ],
  );
});

test("excludes thinking parts from text and preserves assistant reasoning_content", () => {
  const thinking = (value: string) => ({ value, id: undefined, metadata: undefined });
  assert.deepEqual(
    convertMessages([
      {
        role: CHAT_ROLE_ASSISTANT,
        content: [thinking("secret plan"), text("final answer")],
      },
      {
        role: CHAT_ROLE_USER,
        content: [thinking("ignored"), text("question")],
      },
      {
        role: CHAT_ROLE_USER,
        content: [{ callId: "call_1", content: [thinking("hidden"), text("tool output")] }],
      },
    ]),
    [
      { role: "assistant", content: "final answer", reasoning_content: "secret plan" },
      { role: "user", content: "question" },
      { role: "tool", tool_call_id: "call_1", content: "tool output" },
    ],
  );
});

test("normalizes image/jpg and emits placeholders for unsupported data parts", () => {
  const jpg = new Uint8Array([255, 216, 255, 224]);
  const converted = convertMessages([
    {
      role: CHAT_ROLE_USER,
      content: [
        dataPart("image/jpg", jpg),
        dataPart("application/pdf", new Uint8Array([1, 2, 3])),
      ],
    },
  ]);
  assert.deepEqual(converted, [
    {
      role: "user",
      content: [
        { type: "image_url", image_url: { url: `data:image/jpeg;base64,${Buffer.from(jpg).toString("base64")}` } },
        { type: "text", text: "[application/pdf data: 3 bytes]" },
      ],
    },
  ]);
});
