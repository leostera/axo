import assert from "node:assert/strict";
import { test } from "node:test";
import { projectRequestSchema, projectSnapshotSchema, projectSymbols } from "../src/projects.ts";

const id = "00000001-0000-4000-8000-000000000001";
const update = { op: "update", id, revision: 1 };
const project = { id, icon: "folder", name: "Axo", sessions: [], instructions: "", pinned: true, archived: false };

test("project symbols are one icon or emoji, including flags, modifiers, keycaps and joined sequences", () => {
  for (const symbol of [...projectSymbols, "🦀", "❤", "❤️", "🇦🇷", "1️⃣", "👩🏽‍💻", "🏳️‍🌈", "👨‍👩‍👧‍👦"]) {
    assert.equal(projectRequestSchema.parse({ ...update, symbol }).op, "update");
    const snapshot = { revision: 1, projects: [{ ...project, symbol }] };
    assert.deepEqual(projectSnapshotSchema.parse(snapshot), snapshot);
  }
  for (const symbol of ["", "3", "folder", "abc", "🛰️🚀", "🌱\n", "🚀launch", "🌟".repeat(500)]) {
    assert.equal(projectRequestSchema.safeParse({ ...update, symbol }).success, false);
  }
  assert.deepEqual(projectRequestSchema.parse({ ...update, symbol: null }), { ...update, symbol: null });
});
