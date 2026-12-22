import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_PROJECT_DEFAULTS,
  MAXIMIZE_PARALLELISM_DIRECTIVE,
  PROJECT_DEFAULTS_CHANGED,
  PROJECT_DEFAULTS_MAX_INSTRUCTIONS,
  PROJECT_DEFAULTS_METHOD,
  PROJECTS_METHOD,
  SESSION_CONTEXT_METHOD,
  appendResultSchema,
  hostSyncResultSchema,
  projectDefaultsSchema,
  projectSnapshotSchema,
  sessionContextSnapshotSchema,
} from "@axo/protocol";
import { APP_ORIGIN } from "../src/auth/account-access";
import { ProjectStore } from "../src/project-store";
import { harness, Peer, signIn, signInNative, type Harness } from "./harness";
import { FakeTranscript, connectHost, pairHost, userMessage } from "./account-support";
import { sqlStorage } from "./sql-storage";

async function mcpCall(
  h: Harness,
  headers: Record<string, string>,
  name: string,
  args: Record<string, unknown>,
  path = "/mcp",
): Promise<{ isError: boolean; data: Record<string, unknown> }> {
  const res = await fetch(new URL(path, h.url), {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  assert.equal(res.status, 200);
  const reply = (await res.json()) as {
    result?: { isError?: boolean; structuredContent?: Record<string, unknown> };
    error?: unknown;
  };
  assert.ok(reply.result, JSON.stringify(reply.error));
  return {
    isError: reply.result.isError === true,
    data: reply.result.structuredContent ?? {},
  };
}

async function syncTranscript(
  daemon: Peer,
  host: { hostId: string; hostGeneration: string },
  transcript: FakeTranscript,
  round: number,
) {
  const synced = await daemon.call("axo.host.sync", {
    hostId: host.hostId,
    hostGeneration: host.hostGeneration,
    round,
    sessions: [transcript.manifestRow()],
  });
  assert.ok("result" in synced);
  hostSyncResultSchema.parse(synced.result);
  const appended = await daemon.call("axo.host.session.append", {
    sessionId: transcript.sessionId,
    epoch: 1,
    from: 1,
    header: transcript.transcript.header,
    records: transcript.records(1),
  });
  assert.ok("result" in appended);
  appendResultSchema.parse(appended.result);
}

test("ProjectStore caches project_defaults with zero extra SQLite reads after warm-up", () => {
  const sql = sqlStorage();
  let reads = 0;
  let writes = 0;
  const wrappedSql = {
    exec: (query: string, ...bindings: unknown[]) => {
      const cursor = sql.exec(query, ...bindings);
      if (/project_defaults/i.test(query)) {
        reads += cursor.rowsRead;
        writes += cursor.rowsWritten;
      }
      return cursor;
    },
  };
  const storage = {
    sql: wrappedSql,
    transactionSync: <T>(fn: () => T) => fn(),
  } as unknown as DurableObjectStorage;

  const store = new ProjectStore(storage);
  reads = 0;
  writes = 0;

  assert.deepEqual(store.defaults(), DEFAULT_PROJECT_DEFAULTS);
  assert.ok(reads <= 1, `cold read should touch <= 1 row, got ${reads}`);
  assert.equal(writes, 0);

  reads = 0;
  for (let i = 0; i < 50; i++) {
    assert.deepEqual(store.defaults(), DEFAULT_PROJECT_DEFAULTS);
  }
  assert.equal(reads, 0, "warmed defaults() must perform 0 SQLite row reads");

  const updated = store.updateDefaults({
    maximizeParallelism: true,
    instructions: "Always run unit tests.",
    coordinatorModel: { agent: "codex", model: { provider: "openai", id: "o3" }, thinkingLevel: "high" },
  });
  assert.equal(updated.maximizeParallelism, true);
  assert.equal(updated.instructions, "Always run unit tests.");
  assert.equal(updated.sessionModel, null);
  assert.equal(writes, 1);

  reads = 0;
  for (let i = 0; i < 50; i++) {
    assert.deepEqual(store.defaults(), updated);
  }
  assert.equal(reads, 0, "warmed defaults() after update must perform 0 SQLite row reads");

  // A fresh ProjectStore instance over the same SQLite database reads back the persisted row in 1 read.
  const reloaded = new ProjectStore(storage);
  reads = 0;
  assert.deepEqual(reloaded.defaults(), updated);
  assert.equal(reads, 1, "reloaded cold read should touch exactly 1 row");
});

test("REST /api/v1/account/project-defaults enforces auth/origin/validation and fans out RPC updates", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const webSession = await signIn(h, "defaults-owner@example.com");
  const nativeSession = await signInNative(h, "defaults-owner@example.com");
  const endpoint = new URL("/api/v1/account/project-defaults", h.url);

  // Unauthenticated rejected
  const anon = await fetch(endpoint);
  assert.equal(anon.status, 401);

  // Disallowed HTTP method
  const badMethod = await fetch(endpoint, { method: "POST", headers: webSession.headers });
  assert.equal(badMethod.status, 405);
  assert.equal(badMethod.headers.get("Allow"), "GET, PUT");

  // Cookie PUT without Origin rejected (CSRF guard)
  const cookieHeader = webSession.headers.Cookie ?? webSession.headers.cookie ?? "";
  assert.ok(cookieHeader, "expected Cookie header from web signIn");
  const noOrigin = await fetch(endpoint, {
    method: "PUT",
    headers: { Cookie: cookieHeader, "Content-Type": "application/json" },
    body: JSON.stringify({ maximizeParallelism: true }),
  });
  assert.equal(noOrigin.status, 403);

  // Initial GET returns clean defaults
  const initialRes = await fetch(endpoint, { headers: webSession.headers });
  assert.equal(initialRes.status, 200);
  assert.deepEqual(projectDefaultsSchema.parse(await initialRes.json()), DEFAULT_PROJECT_DEFAULTS);

  // Subscribe a WebSocket client to projects & defaults
  const clientId = "tab-" + crypto.randomUUID();
  const web = await Peer.connectClient(h.url, clientId, webSession.headers);
  t.after(() => web.close());
  await web.call("axo.client.hello", { protocolVersion: 3, clientId });
  const rpcInitial = await web.call(PROJECT_DEFAULTS_METHOD, { op: "get" });
  assert.ok("result" in rpcInitial);
  assert.deepEqual(projectDefaultsSchema.parse(rpcInitial.result), DEFAULT_PROJECT_DEFAULTS);

  // Validation rejects invalid payloads
  for (const invalid of [
    { unknownField: true },
    { instructions: "a".repeat(PROJECT_DEFAULTS_MAX_INSTRUCTIONS + 1) },
    { coordinatorModel: { agent: "claude-code", model: { provider: "anthropic", id: "sonnet" } } },
    { sessionModel: { agent: "pi", thinkingLevel: "high" } },
  ]) {
    const res = await fetch(endpoint, {
      method: "PUT",
      headers: { ...nativeSession.headers, "Content-Type": "application/json" },
      body: JSON.stringify(invalid),
    });
    assert.equal(res.status, 400, JSON.stringify(invalid));
  }

  // PUT via cookie with valid Origin persists and broadcasts PROJECT_DEFAULTS_CHANGED
  const coordinatorModel = { agent: "codex" as const, model: { provider: "openai", id: "o3" }, thinkingLevel: "high" as const };
  const sessionModel = { agent: "pi" as const, model: { provider: "anthropic", id: "claude-sonnet" } };
  const putRes = await fetch(endpoint, {
    method: "PUT",
    headers: { Cookie: cookieHeader, Origin: APP_ORIGIN, "Content-Type": "application/json" },
    body: JSON.stringify({
      maximizeParallelism: true,
      instructions: "Keep diffs small and verified.",
      coordinatorModel,
      sessionModel,
    }),
  });
  assert.equal(putRes.status, 200);
  const expected = {
    maximizeParallelism: true,
    instructions: "Keep diffs small and verified.",
    coordinatorModel,
    sessionModel,
  };
  assert.deepEqual(projectDefaultsSchema.parse(await putRes.json()), expected);

  const notice = (await web.next()) as { method: string; params: unknown };
  assert.equal(notice.method, PROJECT_DEFAULTS_CHANGED);
  assert.deepEqual(projectDefaultsSchema.parse(notice.params), expected);

  // Partial update via RPC clears sessionModel while preserving other fields
  const rpcUpdated = await web.call(PROJECT_DEFAULTS_METHOD, { op: "update", sessionModel: null });
  assert.ok("result" in rpcUpdated);
  assert.deepEqual(projectDefaultsSchema.parse(rpcUpdated.result), { ...expected, sessionModel: null });

  const afterRes = await fetch(endpoint, { headers: nativeSession.headers });
  assert.equal(afterRes.status, 200);
  assert.deepEqual(projectDefaultsSchema.parse(await afterRes.json()), { ...expected, sessionModel: null });
});

test("project context composes maximizeParallelism (coordinators only) and global instructions, invalidating active sessions", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const session = await signIn(h, "context-defaults@example.com");
  const host = await pairHost(h, session, "Studio");
  const daemon = await connectHost(h, session, host);
  t.after(() => daemon.close());

  const lead = await FakeTranscript.create();
  await lead.write(userMessage("Coordinate work"));
  const member = await FakeTranscript.create();
  await member.write(userMessage("Execute subtask"));
  const synced = await daemon.call("axo.host.sync", {
    hostId: host.hostId,
    hostGeneration: host.hostGeneration,
    round: 1,
    sessions: [lead.manifestRow(), member.manifestRow()],
  });
  assert.ok("result" in synced);
  hostSyncResultSchema.parse(synced.result);
  for (const t of [lead, member]) {
    const appended = await daemon.call("axo.host.session.append", {
      sessionId: t.sessionId,
      epoch: 1,
      from: 1,
      header: t.transcript.header,
      records: t.records(1),
    });
    assert.ok("result" in appended);
    appendResultSchema.parse(appended.result);
  }

  const webId = "tab-" + crypto.randomUUID();
  const web = await Peer.connectClient(h.url, webId, session.headers);
  t.after(() => web.close());
  await web.call("axo.client.hello", { protocolVersion: 3, clientId: webId });

  const projectId = crypto.randomUUID();
  const created = await web.call(PROJECTS_METHOD, {
    op: "create",
    revision: 0,
    id: projectId,
    name: "Axo",
    icon: "folder",
    instructions: "Own packages/axo-api-worker.",
    pinned: false,
    sessions: [
      { hostId: host.hostId, sessionId: lead.sessionId },
      { hostId: host.hostId, sessionId: member.sessionId },
    ],
  });
  assert.ok("result" in created, JSON.stringify(created));
  const promoted = await web.call(PROJECTS_METHOD, {
    op: "promote",
    revision: 1,
    id: projectId,
    sessions: [{ hostId: host.hostId, sessionId: lead.sessionId }],
  });
  assert.ok("result" in promoted, JSON.stringify(promoted));

  const inspect = async (sessionId: string) => {
    const res = await web.call(SESSION_CONTEXT_METHOD, { hostId: host.hostId, sessionId });
    assert.ok("result" in res);
    return sessionContextSnapshotSchema.parse(res.result);
  };

  // Baseline: defaults off/empty -> exact per-project instructions
  const baseLead = await inspect(lead.sessionId);
  assert.equal(baseLead.current.role, "coordinator");
  assert.equal("instructions" in baseLead.current ? baseLead.current.instructions : "", "Own packages/axo-api-worker.");

  // Opt daemon into proactive context delivery
  daemon.send({ jsonrpc: "2.0", method: "axo.host.context.ready", params: {} });
  for (let i = 0; i < 2; i++) {
    const hop = (await daemon.next()) as { id: string; method: string; params: Record<string, unknown> };
    assert.equal(hop.method, "axo.remote.session.context");
    daemon.send({ jsonrpc: "2.0", id: hop.id, result: { applied: true, revision: hop.params.revision } });
  }

  // Enable maximizeParallelism + global instructions via REST
  const sessionCookie = session.headers.Cookie ?? session.headers.cookie ?? "";
  const put = await fetch(new URL("/api/v1/account/project-defaults", h.url), {
    method: "PUT",
    headers: { Cookie: sessionCookie, Origin: APP_ORIGIN, "Content-Type": "application/json" },
    body: JSON.stringify({
      maximizeParallelism: true,
      instructions: "Always verify typecheck and tests.",
    }),
  });
  assert.equal(put.status, 200);

  // Both coordinator and member sessions are proactively invalidated and redelivered!
  const updatedBySession = new Map<string, Record<string, unknown>>();
  for (let i = 0; i < 2; i++) {
    const hop = (await daemon.next()) as { id: string; method: string; params: Record<string, unknown> };
    assert.equal(hop.method, "axo.remote.session.context");
    updatedBySession.set(String(hop.params.sessionId), hop.params);
    daemon.send({ jsonrpc: "2.0", id: hop.id, result: { applied: true, revision: hop.params.revision } });
  }

  const leadDelivered = updatedBySession.get(lead.sessionId);
  const memberDelivered = updatedBySession.get(member.sessionId);
  assert.ok(leadDelivered && memberDelivered);
  assert.equal(
    leadDelivered.instructions,
    `${MAXIMIZE_PARALLELISM_DIRECTIVE}\n\nAlways verify typecheck and tests.\n\nOwn packages/axo-api-worker.`,
  );
  assert.equal(
    memberDelivered.instructions,
    "Always verify typecheck and tests.\n\nOwn packages/axo-api-worker.",
  );
  assert.ok(!String(memberDelivered.instructions).includes(MAXIMIZE_PARALLELISM_DIRECTIVE));
});

test("agents_create inherits Global Project Default sessionModel when project has none, and project overrides global", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const webSession = await signIn(h, "model-inherit@example.com");
  const owner = await signInNative(h, "model-inherit@example.com");
  const host = await pairHost(h, webSession, "Mac Studio");
  const daemon = await connectHost(h, webSession, host);
  t.after(() => daemon.close());

  let nextSessionId = crypto.randomUUID();
  const forwardedArgs: Array<Record<string, unknown>> = [];
  const modelWrites: Array<Record<string, unknown>> = [];
  daemon.answer("axo.remote.mcp", (rawParams) => {
    const { frame } = rawParams as { frame: Record<string, unknown> };
    if (frame.method === "tools/list") {
      return {
        response: {
          jsonrpc: "2.0",
          id: frame.id,
          result: {
            tools: [{ name: "agents_create", inputSchema: { type: "object", properties: { sessionId: { type: "string" } } } }],
          },
        },
      };
    }
    const toolParams = frame.params as { name?: string; arguments?: Record<string, unknown> } | undefined;
    if (frame.method === "tools/call" && toolParams?.name === "agents_create") {
      const args = toolParams.arguments ?? {};
      forwardedArgs.push(args);
      const agent = {
        id: nextSessionId,
        sessionId: nextSessionId,
        name: String(args.name ?? "Worker"),
        harness: String(args.harness ?? "pi"),
        status: "starting",
        workspace: String(args.workspace ?? "/tmp"),
      };
      return {
        response: {
          jsonrpc: "2.0",
          id: frame.id,
          result: {
            content: [{ type: "text", text: JSON.stringify({ agent, created: true }) }],
            structuredContent: { agent, created: true },
          },
        },
      };
    }
    return { response: { jsonrpc: "2.0", id: frame.id, result: {} } };
  });
  daemon.answer("axo.remote.session.model.set", (params) => {
    modelWrites.push(params as Record<string, unknown>);
    return { saved: true };
  });

  const created = await mcpCall(h, owner.headers, "projects_create", { name: "InheritProj", icon: "folder" });
  assert.equal(created.isError, false);
  const projectId = (created.data.project as { id: string }).id;

  // Set global sessionModel default
  const globalModel = { provider: "anthropic", id: "claude-sonnet" };
  const putGlobal = await fetch(new URL("/api/v1/account/project-defaults", h.url), {
    method: "PUT",
    headers: { ...owner.headers, "Content-Type": "application/json" },
    body: JSON.stringify({
      sessionModel: { agent: "pi", model: globalModel, thinkingLevel: "medium" },
    }),
  });
  assert.equal(putGlobal.status, 200);

  // 1. Project has no explicit sessionModel -> inherits Global Project Default
  const inherited = await mcpCall(h, owner.headers, "agents_create", {
    idempotencyKey: "inherit-global-1",
    workspace: "file://mac_studio/tmp",
    projectId,
  });
  assert.equal(inherited.isError, false, JSON.stringify(inherited.data));
  assert.equal(forwardedArgs.at(-1)?.harness, "pi");
  assert.deepEqual(modelWrites.at(-1), {
    target: { hostId: host.hostId, hostGeneration: host.hostGeneration },
    sessionId: nextSessionId,
    model: globalModel,
    thinkingLevel: "medium",
  });

  // 2. Project sets explicit sessionModel -> overrides Global Project Default
  const webId = "tab-" + crypto.randomUUID();
  const web = await Peer.connectClient(h.url, webId, webSession.headers);
  t.after(() => web.close());
  await web.call("axo.client.hello", { protocolVersion: 3, clientId: webId });
  const listRes = await web.call(PROJECTS_METHOD, { op: "list" });
  assert.ok("result" in listRes);
  const revision = projectSnapshotSchema.parse(listRes.result).revision;
  const projectModel = { provider: "openai", id: "o3" };
  const updateRes = await web.call(PROJECTS_METHOD, {
    op: "update",
    id: projectId,
    revision,
    sessionModel: { agent: "codex", model: projectModel, thinkingLevel: "high" },
  });
  assert.ok("result" in updateRes);

  nextSessionId = crypto.randomUUID();
  const overridden = await mcpCall(h, owner.headers, "agents_create", {
    idempotencyKey: "override-project-1",
    workspace: "file://mac_studio/tmp",
    projectId,
  });
  assert.equal(overridden.isError, false, JSON.stringify(overridden.data));
  assert.equal(forwardedArgs.at(-1)?.harness, "codex");
  assert.deepEqual(modelWrites.at(-1), {
    target: { hostId: host.hostId, hostGeneration: host.hostGeneration },
    sessionId: nextSessionId,
    model: projectModel,
    thinkingLevel: "high",
  });

  // 3. /mcp/managed-agents stays 100% standalone (rejects projectId)
  const standalone = await mcpCall(h, owner.headers, "agents_create", {
    idempotencyKey: "standalone-reject",
    harness: "pi",
    workspace: "file://mac_studio/tmp",
    projectId,
  }, "/mcp/managed-agents");
  assert.equal(standalone.isError, true);
  assert.equal((standalone.data.error as { code?: string }).code, "unsupported");
});
