import assert from "node:assert/strict";
import test from "node:test";
import { UsageTracker } from "../src/status.ts";

test("UsageTracker accumulates usage and errors", () => {
  const tracker = new UsageTracker();
  assert.deepEqual(tracker.get(), {
    requests: 0,
    errors: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
  });

  tracker.recordRequest("axo-auto/automodel", { promptTokens: 10, completionTokens: 5, totalTokens: 15 }, 100);
  tracker.recordRequest("p/m", { promptTokens: 20, completionTokens: 7, totalTokens: 27 }, 200);
  tracker.recordRequest("p/no-usage", undefined, 300);
  tracker.recordError("p/m", new Error("boom"), 400);

  const snapshot = tracker.get();
  assert.equal(snapshot.requests, 3);
  assert.equal(snapshot.errors, 1);
  assert.equal(snapshot.promptTokens, 30);
  assert.equal(snapshot.completionTokens, 12);
  assert.equal(snapshot.totalTokens, 42);
  assert.equal(snapshot.lastModel, "p/m");
  assert.equal(snapshot.lastRequestAt, 400);
  assert.equal(snapshot.lastError, "boom");
  assert.deepEqual(snapshot.lastUsage, { promptTokens: 20, completionTokens: 7, totalTokens: 27 });

  snapshot.totalTokens = 999;
  assert.equal(tracker.get().totalTokens, 42);
});
