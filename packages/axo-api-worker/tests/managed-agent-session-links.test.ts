import assert from "node:assert/strict";
import test from "node:test";
import type { BranchEntry } from "@axo/protocol";
import { AgentsSessionsOutputSchema } from "../../../mcp/managed-agents/schema/draft/schema.ts";
import { agentSessions, type AgentSessionsBridge } from "../src/mcp/agent-sessions";

function fixture(access: "all" | "owned" = "all") {
  const host = { hostId: "h1", name: "studio", online: true };
  const remote = { hostId: "h2", name: "laptop", online: false };
  const entries: BranchEntry[] = [
    { hostId: "h2", sessionId: "fork", branchId: "fork", name: "Fork", createdAt: 2, parent: { hostId: "h1", sessionId: "current", cursor: 1 } },
    { hostId: "h1", sessionId: "old", branchId: "current", name: "Before edit", createdAt: 1, version: "edit" },
    { hostId: "h1", sessionId: "archived", branchId: "archived", name: "Archived", createdAt: 3, parent: { hostId: "h1", sessionId: "old", cursor: 1 } },
    { hostId: "revoked", sessionId: "secret", branchId: "secret", name: "Unpaired", createdAt: 4 },
    { hostId: "h1", sessionId: "current", branchId: "current", name: "Current", createdAt: 5 },
  ];
  const visible = new Set(["current", "old", "archived", "fork"]);
  const calls: string[] = [];
  let directoryReads = 0;
  const bridge: AgentSessionsBridge = { host, hosts: [host, remote], access,
    branchList: async () => { directoryReads++; return { revision: 4, entries }; },
    callHost: async (_hostId, name, args) => {
      assert.equal(name, "agents_get");
      calls.push(String(args.agentId));
      const data = visible.has(String(args.agentId)) ? { agent: {
        id: args.agentId, sessionId: args.agentId, status: args.agentId === "archived" ? "archived" : "idle",
        createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-02T00:00:00Z",
      } } : { error: { code: "unknownAgent", message: "Unknown agent", retry: "never" } };
      return { result: { response: { result: { ...(visible.has(String(args.agentId)) ? {} : { isError: true }),
        structuredContent: data, content: [{ type: "text", text: JSON.stringify(data) }] } } } };
    },
  };
  return { bridge, visible, entries, calls, directoryReads: () => directoryReads };
}

test("links include cross-host forks, previous versions, archived sessions and authorized parents; unpaired hosts are absent", async () => {
  const { bridge } = fixture();
  const result = await agentSessions(bridge, { agentId: "current" });
  const data = AgentsSessionsOutputSchema.parse(result.structuredContent);
  assert.equal(data.currentSessionId, "studio:current");
  assert.deepEqual(data.sessions.map(({ id, role, parentSessionId }) => ({ id, role, parentSessionId })), [
    { id: "studio:current", role: "current", parentSessionId: undefined },
    { id: "laptop:fork", role: "branch", parentSessionId: "studio:current" },
    { id: "studio:archived", role: "archived", parentSessionId: "studio:old" },
    { id: "studio:old", role: "previous", parentSessionId: undefined },
  ]);
  assert.ok(data.sessions.every(link => link.createdAt === "2026-12-01T00:00:00.000Z" && link.updatedAt === "2026-12-02T00:00:00.000Z"));
  assert.ok(Array.isArray(result.content));
  assert.deepEqual(JSON.parse(result.content[0]!.text), data);
});

test("owned visibility is checked per linked session; hidden parents cannot leak through a visible child", async () => {
  const { bridge, visible } = fixture("owned");
  visible.delete("old");
  visible.delete("fork");
  const data = AgentsSessionsOutputSchema.parse((await agentSessions(bridge, { agentId: "current" })).structuredContent);
  assert.deepEqual(data.sessions.map(({ id }) => id), ["studio:current", "studio:archived"]);
  assert.equal(data.sessions[1]!.parentSessionId, undefined);
});

test("pagination is deterministic, scoped to agent/current identity and independent of directory iteration order", async () => {
  const { bridge, entries } = fixture();
  const all = AgentsSessionsOutputSchema.parse((await agentSessions(bridge, { agentId: "current" })).structuredContent);
  let cursor: string | undefined;
  const ids: string[] = [];
  do {
    const data = AgentsSessionsOutputSchema.parse((await agentSessions(bridge, { agentId: "current", limit: 1, ...(cursor ? { cursor } : {}) })).structuredContent);
    ids.push(...data.sessions.map(link => link.id));
    cursor = data.nextCursor;
    entries.reverse();
  } while (cursor);
  assert.deepEqual(ids, all.sessions.map(link => link.id));
  const first = AgentsSessionsOutputSchema.parse((await agentSessions(bridge, { agentId: "current", limit: 1 })).structuredContent);
  assert.ok(first.nextCursor);
  const foreign = await agentSessions(bridge, { agentId: "archived", cursor: first.nextCursor });
  assert.equal("isError" in foreign && foreign.isError, true);
});

test("source authorization precedes reading the family, and malformed arguments precede any host calls", async () => {
  const { bridge, visible, calls, directoryReads } = fixture("owned");
  for (const args of [{ agentId: "current", unexpected: true }, { agentId: "current", limit: 0 }, { agentId: "current", limit: 101 }]) {
    const result = await agentSessions(bridge, args);
    assert.equal("isError" in result && result.isError, true);
  }
  assert.deepEqual(calls, []);
  visible.delete("current");
  const result = await agentSessions(bridge, { agentId: "current" });
  assert.equal("isError" in result && result.isError, true);
  assert.equal(directoryReads(), 0);
});
