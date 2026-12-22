import assert from "node:assert/strict";
import { test } from "node:test";
import { clientSessionSchema, clientSessionsParamsSchema } from "../src/session-sync.ts";
import { sessionSnapshotSchema } from "../src/v1.ts";

const hostId = "1e1e7f91-3d8f-4f97-8f71-4fc7d53313c6";
const sessionId = "00000001-0000-4000-8000-000000000001";
const metadata = { name: "Build", emoji: null, folderName: null, hasAgent: true, createdAt: null, lastMessageAt: null, archived: false };
const snapshot = { hostId, sessionId, shells: [], layout: null, updatedAt: "2026-10-16T12:00:00.000Z" };

test("clientSessionSchema and sessionSnapshotSchema accept optional ISO-8601 statusChangedAt", () => {
  const statusChangedAt = "2026-10-16T11:48:00.000Z";
  const listed = clientSessionSchema.parse({ hostId, sessionId, metadata, epoch: 1, head: 2, status: "working", statusChangedAt });
  assert.equal(listed.statusChangedAt, statusChangedAt);
  assert.equal(clientSessionsParamsSchema.parse({ hostId, sessions: [listed] }).sessions[0]?.statusChangedAt, statusChangedAt);

  const parsedSnapshot = sessionSnapshotSchema.parse({ ...snapshot, status: "working", statusChangedAt });
  assert.equal(parsedSnapshot.statusChangedAt, statusChangedAt);

  // Omitting statusChangedAt remains valid for pre-migration rows and older hosts.
  const withoutTimestamp = clientSessionSchema.parse({ hostId, sessionId, metadata, epoch: null, head: 0, status: "ready" });
  assert.equal(Object.hasOwn(withoutTimestamp, "statusChangedAt"), false);
  assert.equal(Object.hasOwn(sessionSnapshotSchema.parse(snapshot), "statusChangedAt"), false);

  // Non-ISO-8601 values (missing offset or invalid format) are rejected.
  for (const invalid of ["2026-10-16T11:48:00", "not-a-date", 1234567890]) {
    assert.equal(clientSessionSchema.safeParse({ hostId, sessionId, metadata, epoch: null, head: 0, status: "working", statusChangedAt: invalid }).success, false);
    assert.equal(sessionSnapshotSchema.safeParse({ ...snapshot, statusChangedAt: invalid }).success, false);
  }
});
