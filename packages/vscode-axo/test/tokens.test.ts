import assert from "node:assert/strict";
import test from "node:test";
import { CHAT_ROLE_USER } from "../src/messages.ts";
import { countMessageTokens, estimateTextTokens } from "../src/tokens.ts";

test("estimates text tokens from characters", () => {
  assert.equal(estimateTextTokens(""), 0);
  assert.equal(estimateTextTokens("a"), 1);
  assert.equal(estimateTextTokens("abcd"), 1);
  assert.equal(estimateTextTokens("abcde"), 2);
  assert.equal(estimateTextTokens("x".repeat(400)), 100);
});

test("counts message tokens for text, images, tool results, and tool calls", () => {
  assert.equal(countMessageTokens({ role: CHAT_ROLE_USER, content: "hello world!" }), 4 + 3);
  assert.equal(
    countMessageTokens({
      role: CHAT_ROLE_USER,
      content: [{ value: "x".repeat(40) }],
    }),
    4 + 10,
  );
  const withImage = countMessageTokens({
    role: CHAT_ROLE_USER,
    content: [
      { value: "describe" },
      { mimeType: "image/png", data: new Uint8Array([1, 2, 3]) },
    ],
  });
  assert.equal(withImage, 4 + 2 + 85);

  const withToolResult = countMessageTokens({
    role: CHAT_ROLE_USER,
    content: [
      { callId: "call_1", content: [{ value: "abcdefgh" }] },
    ],
  });
  assert.equal(withToolResult, 4 + 4 + 2);

  const withToolCall = countMessageTokens({
    role: 2,
    content: [
      { callId: "call_1", name: "read", input: { path: "x" } },
    ],
  });
  assert.ok(withToolCall > 4);
});
