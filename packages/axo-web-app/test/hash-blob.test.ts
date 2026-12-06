import assert from "node:assert/strict";
import { test } from "node:test";
import { hashBlob } from "../src/chat/hash-blob.ts";

test("incremental SHA-256 agrees with WebCrypto across padding and read boundaries", async () => {
  for (const length of [0, 1, 55, 56, 63, 64, 65, 4 * 1024 * 1024 + 1]) {
    const bytes = Uint8Array.from({ length }, (_, index) => index % 251);
    const expected = Buffer.from(await crypto.subtle.digest("SHA-256", bytes)).toString("hex");
    const progress: number[] = [];
    assert.equal(await hashBlob(new Blob([bytes]), percent => progress.push(percent)), expected);
    if (length) assert.equal(progress.at(-1), 100);
  }
});
