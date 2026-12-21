import assert from "node:assert/strict";
import { test } from "node:test";
import { sessionDescription } from "../src/chat/session-description.ts";

test("session descriptions omit empty context and combine trimmed fields", () => {
  assert.deepEqual(sessionDescription(), { text: "", fullText: "" });
  assert.equal(sessionDescription({ purpose: "  ", statusText: null }).text, "");
  assert.equal(sessionDescription({ purpose: " Goal ", statusText: " Checking " }).text, "Goal · Checking");
  assert.equal(sessionDescription({ statusText: " Checking " }).text, "Checking");
});

test("256-character budget includes separator and ellipsis and retains the full tooltip", () => {
  for (const length of [255, 256, 257]) {
    const fullText = "x".repeat(length);
    const preview = sessionDescription({ purpose: fullText });
    assert.equal(preview.fullText, fullText);
    assert.equal(preview.text, length > 256 ? "x".repeat(255) + "…" : fullText);
  }
  const purpose = "p".repeat(200), statusText = "s".repeat(200);
  const preview = sessionDescription({ purpose, statusText });
  assert.equal(preview.fullText, purpose + " · " + statusText);
  assert.equal(preview.text, purpose + " · " + "s".repeat(52) + "…");
  assert.equal(Array.from(preview.text).length, 256);
  assert.equal(sessionDescription({ purpose: "x".repeat(254) + "  more" }).text, "x".repeat(254) + "…");
});

test("description truncation never splits an emoji", () => {
  const preview = sessionDescription({ statusText: "📝".repeat(257) });
  assert.equal(preview.text, "📝".repeat(255) + "…");
  assert.equal(Array.from(preview.text).length, 256);
});
