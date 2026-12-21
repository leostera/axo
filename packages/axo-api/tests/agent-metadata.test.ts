import assert from "node:assert/strict";
import { test } from "node:test";
import { clientSessionSchema, clientSessionsParamsSchema, sessionMetadataSchema } from "../src/session-sync.ts";
import { sessionSnapshotSchema } from "../src/v1.ts";

const hostId = "00000000-0000-4000-8000-000000000001";
const sessionId = "00000000-0000-4000-8000-000000000002";
const metadata = { name: "Builder", emoji: null, folderName: null, hasAgent: true, createdAt: 1, lastMessageAt: 2, archived: false };
const snapshot = { hostId, sessionId, name: "Builder", shells: [], layout: null, updatedAt: "2026-12-21T00:00:00.000Z", status: "working" };

test("session summaries and live notices carry optional agent text without changing lifecycle", () => {
  const text = { purpose: "Ship a release", statusText: "Running tests" };
  const session = clientSessionSchema.parse({ hostId, sessionId, metadata: { ...metadata, ...text }, epoch: null, head: 0, status: "working" });
  assert.deepEqual(clientSessionsParamsSchema.parse({ hostId, sessions: [session] }).sessions[0]?.metadata, { ...metadata, ...text });
  assert.equal(session.status, "working");
  const parsed = sessionSnapshotSchema.parse({ ...snapshot, ...text });
  assert.equal(parsed.purpose, text.purpose);
  assert.equal(parsed.statusText, text.statusText);
  assert.equal(parsed.status, "working");
  assert.deepEqual(sessionMetadataSchema.parse(metadata), metadata, "old daemon metadata stays byte-equivalent");
  assert.equal(Object.hasOwn(sessionSnapshotSchema.parse(snapshot), "purpose"), false);
});

test("agent text is trimmed and bounded in both session summary contracts; null is update-only", () => {
  for (const field of ["purpose", "statusText"]) {
    for (const [schema, base] of [[sessionMetadataSchema, metadata], [sessionSnapshotSchema, snapshot]] as const) {
      assert.equal((schema.parse({ ...base, [field]: ` ${"x".repeat(200)} ` }) as Record<string, unknown>)[field], "x".repeat(200));
      for (const value of ["", " \t\n ", "x".repeat(201), null, 1, {}]) {
        assert.equal(schema.safeParse({ ...base, [field]: value }).success, false, `${field}: ${JSON.stringify(value)}`);
      }
    }
  }
});
