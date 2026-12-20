import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import {
  ELICITATION_METHODS,
  HOST_SYNC_METHODS,
  appendResultSchema,
  hostSyncResultSchema,
  type SessionMetadata,
} from "@axo/protocol";
import {
  AgentsSuperviseOutputSchema,
  AgentsSupervisionsOutputSchema,
  AgentsUnsuperviseOutputSchema,
  EXTENSION_ID,
} from "../../../mcp/managed-agents/schema/draft/schema.ts";
import { harness, signIn, signInNative, type Harness } from "./harness";
import { FakeTranscript, connectHost, pairHost, userMessage, type PairedHost } from "./account-support";
import type { Peer } from "../testing/client";

type RpcReply = {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
};

type CapturedPrompt = {
  accountId: string;
  clientId: string;
  access?: string;
  agentId: string;
  requestId: string;
  text: string;
  delivery: string;
};

function notify(daemon: Peer, method: string, params: unknown): void {
  daemon.send({ jsonrpc: "2.0", method, params });
}

async function mcpRpc(
  h: Harness,
  headers: Record<string, string>,
  method: string,
  params: Record<string, unknown> = {},
  path = "/mcp",
): Promise<RpcReply> {
  const res = await fetch(new URL(path, h.url), {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  assert.equal(res.status, 200, `${method} on ${path}: HTTP ${res.status}`);
  return (await res.json()) as RpcReply;
}

async function callTool(
  h: Harness,
  headers: Record<string, string>,
  name: string,
  args: Record<string, unknown> = {},
  path = "/mcp",
): Promise<{ isError: boolean; data: Record<string, unknown> }> {
  const reply = await mcpRpc(h, headers, "tools/call", { name, arguments: args }, path);
  assert.ok(reply.result, `${name} RPC error: ${JSON.stringify(reply.error)}`);
  return {
    isError: reply.result.isError === true,
    data: reply.result.structuredContent as Record<string, unknown>,
  };
}

async function issueScopedOAuthToken(
  h: Harness,
  webCookie: string,
  scope: string,
): Promise<Record<string, string>> {
  const redirectUri = "http://127.0.0.1:43123/callback";
  const reg = await fetch(new URL("/oauth/register", h.url), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Scoped Test Client", redirect_uris: [redirectUri] }),
  });
  assert.equal(reg.status, 201);
  const { client_id: clientId } = (await reg.json()) as { client_id: string };

  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const authUrl = new URL("/oauth/authorize", h.url);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("scope", scope);
  authUrl.searchParams.set("state", "st1");

  const authGet = await fetch(authUrl, { headers: { Cookie: webCookie }, redirect: "manual" });
  assert.equal(authGet.status, 200);
  const html = await authGet.text();
  const consentMatch = /name="consent"\s+value="([^"]+)"/.exec(html);
  assert.ok(consentMatch?.[1]);
  const csrfCookie = (authGet.headers.get("set-cookie") ?? "").split(";")[0]!;

  const approveRes = await fetch(new URL("/oauth/authorize", h.url), {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Cookie: `${webCookie}; ${csrfCookie}`,
    },
    body: new URLSearchParams({ consent: consentMatch[1]!, decision: "approve" }).toString(),
    redirect: "manual",
  });
  assert.equal(approveRes.status, 302);
  const oauthCode = new URL(approveRes.headers.get("location")!).searchParams.get("code")!;

  const tokenRes = await fetch(new URL("/oauth/token", h.url), {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: oauthCode,
      client_id: clientId,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    }),
  });
  assert.equal(tokenRes.status, 200);
  const { access_token: token } = (await tokenRes.json()) as { access_token: string };
  return { Authorization: `Bearer ${token}` };
}

function attachManagedAgentsDaemon(daemon: Peer) {
  const prompts: CapturedPrompt[] = [];
  const createCalls: Array<Record<string, unknown>> = [];
  const waiters: Array<() => void> = [];

  daemon.answer("axo.remote.session.context", (params) => {
    const p = params as { revision: number };
    return { applied: true, revision: p.revision };
  });

  daemon.answer("axo.remote.mcp", (params) => {
    const p = params as {
      accountId: string;
      clientId: string;
      access?: string;
      frame: {
        id: unknown;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
    };
    const frame = p.frame;
    if (frame.method === "server/discover") {
      return {
        response: {
          jsonrpc: "2.0",
          id: frame.id,
          result: {
            protocolVersion: "2026-07-28",
            capabilities: {
              tools: {},
              extensions: {
                [EXTENSION_ID]: {
                  harnesses: [{ id: "pi", deliveries: ["turn", "steer", "followUp"], instructions: true }],
                  isolation: "workspace",
                  workspaces: "path",
                  delete: ["archive", "erase"],
                  history: ["messages"],
                },
              },
            },
          },
        },
      };
    }

    const args = frame.params?.arguments ?? {};
    const toolName = frame.params?.name;
    if (frame.method === "tools/call" && toolName === "agents_prompt") {
      prompts.push({
        accountId: p.accountId,
        clientId: p.clientId,
        access: p.access,
        agentId: String(args.agentId ?? ""),
        requestId: String(args.requestId ?? ""),
        text: String(args.text ?? ""),
        delivery: String(args.delivery ?? ""),
      });
      for (const wake of waiters.splice(0)) wake();
      return {
        response: {
          jsonrpc: "2.0",
          id: frame.id,
          result: {
            content: [{ type: "text", text: "{}" }],
            structuredContent: {
              submission: {
                id: `sub_${crypto.randomUUID()}`,
                agentId: args.agentId,
                requestId: args.requestId,
                delivery: args.delivery ?? "followUp",
                state: "queued",
                createdAt: new Date().toISOString(),
                deliveredAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
              },
            },
          },
        },
      };
    }

    if (frame.method === "tools/call" && toolName === "agents_create") {
      createCalls.push({ ...args });
      const createdId = crypto.randomUUID();
      const nowIso = new Date().toISOString();
      const agent = {
        id: createdId,
        sessionId: createdId,
        name: typeof args.name === "string" ? args.name : "Worker",
        harness: typeof args.harness === "string" ? args.harness : "pi",
        status: "starting",
        workspace: typeof args.workspace === "string" ? args.workspace : "/tmp",
        createdAt: nowIso,
        updatedAt: nowIso,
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

    if (frame.method === "tools/call" && toolName === "agents_delete") {
      return {
        response: {
          jsonrpc: "2.0",
          id: frame.id,
          result: {
            content: [{ type: "text", text: "{}" }],
            structuredContent: {},
          },
        },
      };
    }

    return {
      response: {
        jsonrpc: "2.0",
        id: frame.id,
        error: { code: -32601, message: `Unhandled MCP method: ${frame.method}/${String(toolName)}` },
      },
    };
  });

  async function waitForCount(expected: number, timeoutMs = 4_000): Promise<CapturedPrompt[]> {
    const deadline = Date.now() + timeoutMs;
    while (prompts.length < expected) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        assert.fail(`Timed out waiting for ${expected} signal(s); got ${prompts.length}: ${JSON.stringify(prompts)}`);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(remaining, 100));
        waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    return prompts;
  }

  return { prompts, createCalls, waitForCount };
}

async function syncSessions(
  daemon: Peer,
  host: PairedHost,
  entries: Array<{ transcript: FakeTranscript; version?: number; meta?: Partial<SessionMetadata> }>,
  round: number,
) {
  const synced = await daemon.call(HOST_SYNC_METHODS.sync, {
    hostId: host.hostId,
    hostGeneration: host.hostGeneration,
    round,
    sessions: entries.map(({ transcript, version = 1, meta }) => transcript.manifestRow(version, meta)),
  });
  assert.ok("result" in synced, JSON.stringify(synced));
  hostSyncResultSchema.parse(synced.result);
}

async function appendRecords(daemon: Peer, transcript: FakeTranscript, from: number, to = transcript.transcript.count) {
  const appended = await daemon.call(HOST_SYNC_METHODS.append, {
    sessionId: transcript.sessionId,
    epoch: 1,
    from,
    header: transcript.transcript.header,
    records: transcript.records(from, to),
  });
  assert.ok("result" in appended, JSON.stringify(appended));
  return appendResultSchema.parse(appended.result);
}

test("agents_supervise, agents_supervisions, agents_unsupervise CRUD, profile isolation, self-supervision rejection, and agents:own forbidden", async (t) => {
  const h: Harness = await harness();
  t.after(() => h.close());

  const subject = crypto.randomUUID();
  const webSession = await signIn(h, subject);
  const owner = await signInNative(h, subject);
  const ownOnlyHeaders = await issueScopedOAuthToken(h, webSession.headers.Cookie!, "agents:own");

  const hostA = await pairHost(h, owner, "Mac Studio");
  const hostB = await pairHost(h, owner, "MacBook Pro");
  const daemonA = await connectHost(h, owner, hostA);
  const daemonB = await connectHost(h, owner, hostB);
  t.after(() => {
    daemonA.close();
    daemonB.close();
  });
  attachManagedAgentsDaemon(daemonA);
  attachManagedAgentsDaemon(daemonB);

  const supTx = await FakeTranscript.create();
  const workerTx = await FakeTranscript.create();
  await syncSessions(daemonA, hostA, [{ transcript: supTx, meta: { name: "Supervisor" } }], 1);
  await syncSessions(daemonB, hostB, [{ transcript: workerTx, meta: { name: "Worker" } }], 1);

  const supervisorId = `mac_studio:${supTx.sessionId}`;
  const workerId = `macbook_pro:${workerTx.sessionId}`;

  // 1. /mcp/managed-agents advertises supervision: true and exposes supervision tools with zero project tools.
  const initManaged = await mcpRpc(h, owner.headers, "initialize", {}, "/mcp/managed-agents");
  assert.ok(initManaged.result);
  const extCaps = (initManaged.result.capabilities as { extensions: Record<string, Record<string, unknown>> }).extensions;
  assert.equal(extCaps[EXTENSION_ID]?.supervision, true);
  assert.equal(extCaps["dev.leostera.mcp/projects"], undefined);

  const toolsManaged = await mcpRpc(h, owner.headers, "tools/list", {}, "/mcp/managed-agents");
  const toolNames = ((toolsManaged.result?.tools ?? []) as Array<{ name: string }>).map((x) => x.name);
  assert.ok(toolNames.includes("agents_supervise"));
  assert.ok(toolNames.includes("agents_unsupervise"));
  assert.ok(toolNames.includes("agents_supervisions"));
  assert.equal(toolNames.some((n) => n.startsWith("projects_")), false);

  // 2. Narrow agents:own token is forbidden from supervision tools.
  for (const [tool, args] of [
    ["agents_supervise", { supervisor: supervisorId, worker: workerId }],
    ["agents_supervisions", {}],
    ["agents_unsupervise", { supervisor: supervisorId, worker: workerId }],
  ] as const) {
    const denied = await callTool(h, ownOnlyHeaders, tool, args as Record<string, unknown>, "/mcp/managed-agents");
    assert.equal(denied.isError, true, `${tool} should deny agents:own`);
    assert.equal((denied.data.error as { code: string }).code, "forbidden");
  }

  // 3. Self-supervision is rejected.
  const selfErr = await callTool(
    h,
    owner.headers,
    "agents_supervise",
    { supervisor: supervisorId, worker: supervisorId },
    "/mcp/managed-agents",
  );
  assert.equal(selfErr.isError, true);
  assert.equal((selfErr.data.error as { code: string }).code, "unsupported");

  // 4. Create supervision link (defaults: on=[completed,blocked,failed], delivery=followUp, once=false).
  const created = await callTool(
    h,
    owner.headers,
    "agents_supervise",
    { supervisor: supervisorId, worker: workerId },
    "/mcp/managed-agents",
  );
  assert.equal(created.isError, false, JSON.stringify(created.data));
  const createdParsed = AgentsSuperviseOutputSchema.parse(created.data);
  assert.equal(createdParsed.created, true);
  assert.equal(createdParsed.supervision.supervisor, supervisorId);
  assert.equal(createdParsed.supervision.worker, workerId);
  assert.deepEqual(createdParsed.supervision.on, ["completed", "blocked", "failed"]);
  assert.equal(createdParsed.supervision.delivery, "followUp");
  assert.equal(createdParsed.supervision.once, false);

  // 5. Idempotent upsert updates settings on the same supervision ID.
  const updated = await callTool(
    h,
    owner.headers,
    "agents_supervise",
    { supervisor: supervisorId, worker: workerId, on: ["completed", "failed"], delivery: "steer", once: true },
    "/mcp",
  );
  assert.equal(updated.isError, false);
  const updatedParsed = AgentsSuperviseOutputSchema.parse(updated.data);
  assert.equal(updatedParsed.created, false);
  assert.equal(updatedParsed.supervision.id, createdParsed.supervision.id);
  assert.deepEqual(updatedParsed.supervision.on, ["completed", "failed"]);
  assert.equal(updatedParsed.supervision.delivery, "steer");
  assert.equal(updatedParsed.supervision.once, true);

  // 6. Inspect supervision tree with filters.
  const listed = await callTool(h, owner.headers, "agents_supervisions", { supervisor: supervisorId }, "/mcp/managed-agents");
  assert.equal(listed.isError, false);
  const listedParsed = AgentsSupervisionsOutputSchema.parse(listed.data);
  assert.equal(listedParsed.supervisions.length, 1);
  assert.equal(listedParsed.supervisions[0]!.id, createdParsed.supervision.id);

  const emptyFilter = await callTool(h, owner.headers, "agents_supervisions", { worker: supervisorId });
  assert.equal(AgentsSupervisionsOutputSchema.parse(emptyFilter.data).supervisions.length, 0);

  // 7. Remove by supervisionId, then re-create and remove by (supervisor, worker).
  const removed = await callTool(
    h,
    owner.headers,
    "agents_unsupervise",
    { supervisionId: createdParsed.supervision.id },
    "/mcp/managed-agents",
  );
  assert.equal(removed.isError, false);
  assert.deepEqual(AgentsUnsuperviseOutputSchema.parse(removed.data), {
    removed: true,
    supervisionId: createdParsed.supervision.id,
  });

  const recreate = await callTool(h, owner.headers, "agents_supervise", { supervisor: supervisorId, worker: workerId });
  assert.equal(AgentsSuperviseOutputSchema.parse(recreate.data).created, true);

  const removedPair = await callTool(h, owner.headers, "agents_unsupervise", { supervisor: supervisorId, worker: workerId });
  assert.equal(AgentsUnsuperviseOutputSchema.parse(removedPair.data).removed, true);

  const afterRemove = await callTool(h, owner.headers, "agents_supervisions", {});
  assert.equal(AgentsSupervisionsOutputSchema.parse(afterRemove.data).supervisions.length, 0);
});

test("agents_create({ supervisor }) performs atomic spawn_monitor, strips supervision args before axod, and cleans up on agents_delete", async (t) => {
  const h: Harness = await harness();
  t.after(() => h.close());

  const subject = crypto.randomUUID();
  const webSession = await signIn(h, subject);
  const owner = await signInNative(h, subject);
  const ownOnlyHeaders = await issueScopedOAuthToken(h, webSession.headers.Cookie!, "agents:own");

  const hostA = await pairHost(h, owner, "Studio");
  const hostB = await pairHost(h, owner, "Builder");
  const daemonA = await connectHost(h, owner, hostA);
  const daemonB = await connectHost(h, owner, hostB);
  t.after(() => {
    daemonA.close();
    daemonB.close();
  });
  attachManagedAgentsDaemon(daemonA);
  const builderDaemon = attachManagedAgentsDaemon(daemonB);

  const supTx = await FakeTranscript.create();
  await syncSessions(daemonA, hostA, [{ transcript: supTx, meta: { name: "Orchestrator" } }], 1);
  const supervisorId = `studio:${supTx.sessionId}`;

  // 1. Unknown supervisor is rejected BEFORE calling axod (no orphan created).
  const badSup = await callTool(
    h,
    owner.headers,
    "agents_create",
    {
      idempotencyKey: "spawn-bad-sup-0001",
      harness: "pi",
      workspace: "file://builder/tmp",
      supervisor: `studio:${crypto.randomUUID()}`,
    },
    "/mcp/managed-agents",
  );
  assert.equal(badSup.isError, true);
  assert.equal((badSup.data.error as { code: string }).code, "unknownAgent");
  assert.equal(builderDaemon.createCalls.length, 0);

  // 2. agents:own cannot attach supervision on agents_create.
  const denied = await callTool(
    h,
    ownOnlyHeaders,
    "agents_create",
    {
      idempotencyKey: "spawn-own-sup-0001",
      harness: "pi",
      workspace: "file://builder/tmp",
      supervisor: supervisorId,
    },
    "/mcp/managed-agents",
  );
  assert.equal(denied.isError, true);
  assert.equal((denied.data.error as { code: string }).code, "forbidden");
  assert.equal(builderDaemon.createCalls.length, 0);

  // 3. Valid spawn_monitor creates agent and registers supervision atomically.
  const created = await callTool(
    h,
    owner.headers,
    "agents_create",
    {
      idempotencyKey: "spawn-monitor-0001",
      harness: "pi",
      name: "Compile Job",
      workspace: "file://builder/tmp",
      supervisor: supervisorId,
      superviseOn: ["completed", "failed"],
      superviseOnce: true,
    },
    "/mcp/managed-agents",
  );
  assert.equal(created.isError, false, JSON.stringify(created.data));
  assert.equal(builderDaemon.createCalls.length, 1);
  // Supervision fields must be stripped before forwarding to axod.
  assert.equal("supervisor" in builderDaemon.createCalls[0]!, false);
  assert.equal("superviseOn" in builderDaemon.createCalls[0]!, false);
  assert.equal("superviseOnce" in builderDaemon.createCalls[0]!, false);

  const workerId = (created.data.agent as { id: string }).id;
  const sup = created.data.supervision as { id: string; supervisor: string; worker: string; on: string[]; once: boolean };
  assert.ok(sup);
  assert.equal(sup.supervisor, supervisorId);
  assert.equal(sup.worker, workerId);
  assert.deepEqual(sup.on, ["completed", "failed"]);
  assert.equal(sup.once, true);

  const listed = await callTool(h, owner.headers, "agents_supervisions", { supervisor: supervisorId });
  assert.equal(AgentsSupervisionsOutputSchema.parse(listed.data).supervisions.length, 1);

  // 4. Deleting the worker cleans up its supervision link.
  const deleted = await callTool(h, owner.headers, "agents_delete", { agentId: workerId, mode: "archive" });
  assert.equal(deleted.isError, false);
  // Wait briefly for ctx.waitUntil cleanup to settle.
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const check = await callTool(h, owner.headers, "agents_supervisions", { supervisor: supervisorId });
    if (AgentsSupervisionsOutputSchema.parse(check.data).supervisions.length === 0) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  const afterDelete = await callTool(h, owner.headers, "agents_supervisions", { supervisor: supervisorId });
  assert.equal(AgentsSupervisionsOutputSchema.parse(afterDelete.data).supervisions.length, 0);
});

test("cross-host OTP signals: completed, blocked (elicitation), failed (error, unavailable, host disconnect), once vs persistent, and event filtering", async (t) => {
  const h: Harness = await harness();
  t.after(() => h.close());

  const owner = await signInNative(h, crypto.randomUUID());
  const hostA = await pairHost(h, owner, "Mac Studio");
  const hostB = await pairHost(h, owner, "MacBook Pro");
  const daemonA = await connectHost(h, owner, hostA);
  const daemonB = await connectHost(h, owner, hostB);
  t.after(() => {
    daemonA.close();
    daemonB.close();
  });

  const supDaemon = attachManagedAgentsDaemon(daemonA);
  attachManagedAgentsDaemon(daemonB);

  const supTx = await FakeTranscript.create();
  const persistentWorkerTx = await FakeTranscript.create();
  const onceWorkerTx = await FakeTranscript.create();
  const failOnlyWorkerTx = await FakeTranscript.create();
  const idleWorkerTx = await FakeTranscript.create();

  await syncSessions(daemonA, hostA, [{ transcript: supTx, meta: { name: "Supervisor", emoji: "🧭" } }], 1);
  await syncSessions(daemonB, hostB, [
    { transcript: persistentWorkerTx, meta: { name: "API Tests", emoji: "🧪" } },
    { transcript: onceWorkerTx, meta: { name: "One-Shot Job", emoji: "⚡" } },
    { transcript: failOnlyWorkerTx, meta: { name: "Error Watcher", emoji: "🔧" } },
    { transcript: idleWorkerTx, meta: { name: "Idle Helper", emoji: "💤" } },
  ], 1);

  const supervisorId = `mac_studio:${supTx.sessionId}`;
  const persistentWorkerId = `macbook_pro:${persistentWorkerTx.sessionId}`;
  const onceWorkerId = `macbook_pro:${onceWorkerTx.sessionId}`;
  const failOnlyWorkerId = `macbook_pro:${failOnlyWorkerTx.sessionId}`;
  const idleWorkerId = `macbook_pro:${idleWorkerTx.sessionId}`;

  // Register supervisions:
  // 1) persistent on all events (followUp)
  const sup1 = AgentsSuperviseOutputSchema.parse(
    (await callTool(h, owner.headers, "agents_supervise", {
      supervisor: supervisorId,
      worker: persistentWorkerId,
    })).data,
  ).supervision;

  // 2) one-shot (once: true, delivery: "steer")
  await callTool(h, owner.headers, "agents_supervise", {
    supervisor: supervisorId,
    worker: onceWorkerId,
    delivery: "steer",
    once: true,
  });

  // 3) failed-only filter
  await callTool(h, owner.headers, "agents_supervise", {
    supervisor: supervisorId,
    worker: failOnlyWorkerId,
    on: ["failed"],
  });

  // 4) idle worker monitored for disconnect test
  await callTool(h, owner.headers, "agents_supervise", {
    supervisor: supervisorId,
    worker: idleWorkerId,
  });

  const now = Date.now();

  // --- Turn 1 on persistent worker: completed + duplicate ready frames ignored ---
  notify(daemonB, HOST_SYNC_METHODS.status, { sessionId: persistentWorkerTx.sessionId, status: "working", at: now });
  notify(daemonB, HOST_SYNC_METHODS.progress, { sessionId: persistentWorkerTx.sessionId, slot: "reply", snapshot: { text: "running" }, at: now + 5 });
  notify(daemonB, HOST_SYNC_METHODS.progress, { sessionId: persistentWorkerTx.sessionId, slot: "reply", snapshot: null, at: now + 10 });
  await persistentWorkerTx.write(
    userMessage("Run suite"),
    {
      type: "message",
      message: {
        role: "assistant",
        stopReason: "stop",
        timestamp: now + 15,
        content: [{ type: "text", text: "All 14 integration tests passed." }],
      },
    },
  );
  await appendRecords(daemonB, persistentWorkerTx, 1, 2);
  notify(daemonB, HOST_SYNC_METHODS.status, { sessionId: persistentWorkerTx.sessionId, status: "ready", at: now + 20 });
  notify(daemonB, HOST_SYNC_METHODS.status, { sessionId: persistentWorkerTx.sessionId, status: "ready", at: now + 20 });
  notify(daemonB, HOST_SYNC_METHODS.status, { sessionId: persistentWorkerTx.sessionId, status: "ready", at: now + 25 });

  await supDaemon.waitForCount(1);
  assert.equal(supDaemon.prompts[0]!.agentId, supTx.sessionId);
  assert.equal(supDaemon.prompts[0]!.delivery, "followUp");
  assert.equal(supDaemon.prompts[0]!.access, "all");
  assert.equal(supDaemon.prompts[0]!.clientId, "axo-supervision");
  assert.match(supDaemon.prompts[0]!.requestId, /^sup_[a-f0-9]{32}$/);
  assert.ok(supDaemon.prompts[0]!.text.includes(`[Supervision: completed] 🧪 API Tests (${persistentWorkerId}) — supervision ${sup1.id}`), supDaemon.prompts[0]!.text);
  assert.ok(supDaemon.prompts[0]!.text.includes("All 14 integration tests passed."), supDaemon.prompts[0]!.text);

  // --- Turn 2 on persistent worker: live elicitation (blocked) + replay dedup ---
  const elic = {
    id: crypto.randomUUID(),
    sessionId: persistentWorkerTx.sessionId,
    kind: "confirm" as const,
    askedBy: "agent" as const,
    title: "Deploy Worker",
    message: "Approve production deploy?",
    createdAt: now + 30,
    expiresAt: now + 60_000,
  };
  notify(daemonB, HOST_SYNC_METHODS.status, { sessionId: persistentWorkerTx.sessionId, status: "working", at: now + 30 });
  notify(daemonB, ELICITATION_METHODS.requested, elic);
  notify(daemonB, ELICITATION_METHODS.requested, elic);
  notify(daemonB, HOST_SYNC_METHODS.status, { sessionId: persistentWorkerTx.sessionId, status: "needsAttention", at: now + 35 });

  await supDaemon.waitForCount(2);
  assert.ok(supDaemon.prompts[1]!.text.includes("[Supervision: blocked] 🧪 API Tests"), supDaemon.prompts[1]!.text);
  assert.ok(supDaemon.prompts[1]!.text.includes("Deploy Worker"), supDaemon.prompts[1]!.text);
  assert.ok(supDaemon.prompts[1]!.text.includes("Approve production deploy?"), supDaemon.prompts[1]!.text);
  assert.ok(supDaemon.prompts[1]!.text.includes(elic.id), supDaemon.prompts[1]!.text);

  // --- Turn 2 finishes -> persistent link fires AGAIN ---
  await persistentWorkerTx.write({
    type: "message",
    message: {
      role: "assistant",
      stopReason: "stop",
      timestamp: now + 40,
      content: [{ type: "text", text: "Deploy succeeded." }],
    },
  });
  await appendRecords(daemonB, persistentWorkerTx, 3, 3);
  notify(daemonB, HOST_SYNC_METHODS.status, { sessionId: persistentWorkerTx.sessionId, status: "working", at: now + 42 });
  await persistentWorkerTx.write({
    type: "message",
    message: {
      role: "assistant",
      stopReason: "stop",
      timestamp: now + 43,
      content: [{ type: "text", text: "Deploy verified." }],
    },
  });
  await appendRecords(daemonB, persistentWorkerTx, 4, 4);
  notify(daemonB, HOST_SYNC_METHODS.status, { sessionId: persistentWorkerTx.sessionId, status: "ready", at: now + 45 });

  await supDaemon.waitForCount(3);
  assert.ok(supDaemon.prompts[2]!.text.includes("Deploy verified."), supDaemon.prompts[2]!.text);

  // --- One-shot worker (`once: true`, `delivery: "steer"`): Turn 1 fires, auto-removes, Turn 2 is silent ---
  notify(daemonB, HOST_SYNC_METHODS.status, { sessionId: onceWorkerTx.sessionId, status: "working", at: now + 50 });
  await onceWorkerTx.write({
    type: "message",
    message: { role: "assistant", stopReason: "stop", timestamp: now + 55, content: [{ type: "text", text: "First done." }] },
  });
  await appendRecords(daemonB, onceWorkerTx, 1, 1);
  notify(daemonB, HOST_SYNC_METHODS.status, { sessionId: onceWorkerTx.sessionId, status: "ready", at: now + 60 });

  await supDaemon.waitForCount(4);
  assert.equal(supDaemon.prompts[3]!.delivery, "steer");
  assert.ok(supDaemon.prompts[3]!.text.includes("[Supervision: completed] ⚡ One-Shot Job"), supDaemon.prompts[3]!.text);

  // Verify the one-shot supervision link was automatically removed.
  const onceLeft = await callTool(h, owner.headers, "agents_supervisions", { worker: onceWorkerId });
  assert.equal(AgentsSupervisionsOutputSchema.parse(onceLeft.data).supervisions.length, 0);

  // Turn 2 on onceWorker must NOT signal.
  notify(daemonB, HOST_SYNC_METHODS.status, { sessionId: onceWorkerTx.sessionId, status: "working", at: now + 70 });
  await onceWorkerTx.write({
    type: "message",
    message: { role: "assistant", stopReason: "stop", timestamp: now + 75, content: [{ type: "text", text: "Second silent." }] },
  });
  await appendRecords(daemonB, onceWorkerTx, 2, 2);
  notify(daemonB, HOST_SYNC_METHODS.status, { sessionId: onceWorkerTx.sessionId, status: "ready", at: now + 80 });

  // --- Event filter (`on: ["failed"]`): completed is ignored; terminal error fires; unavailable fires ---
  notify(daemonB, HOST_SYNC_METHODS.status, { sessionId: failOnlyWorkerTx.sessionId, status: "working", at: now + 90 });
  await failOnlyWorkerTx.write({
    type: "message",
    message: { role: "assistant", stopReason: "stop", timestamp: now + 95, content: [{ type: "text", text: "Filtered out." }] },
  });
  await appendRecords(daemonB, failOnlyWorkerTx, 1, 1);
  notify(daemonB, HOST_SYNC_METHODS.status, { sessionId: failOnlyWorkerTx.sessionId, status: "ready", at: now + 100 });

  // Now terminal error on failOnlyWorker -> MUST fire.
  notify(daemonB, HOST_SYNC_METHODS.status, { sessionId: failOnlyWorkerTx.sessionId, status: "working", at: now + 110 });
  await failOnlyWorkerTx.write({
    type: "message",
    message: { role: "assistant", stopReason: "error", errorMessage: "Rate limit exceeded (429)", timestamp: now + 115, content: [] },
  });
  await appendRecords(daemonB, failOnlyWorkerTx, 2, 2);
  notify(daemonB, HOST_SYNC_METHODS.status, { sessionId: failOnlyWorkerTx.sessionId, status: "ready", at: now + 120 });

  await supDaemon.waitForCount(5);
  assert.ok(supDaemon.prompts[4]!.text.includes("[Supervision: failed] 🔧 Error Watcher"), supDaemon.prompts[4]!.text);
  assert.ok(supDaemon.prompts[4]!.text.includes("Rate limit exceeded (429)"), supDaemon.prompts[4]!.text);

  // working -> unavailable on failOnlyWorker -> MUST fire.
  notify(daemonB, HOST_SYNC_METHODS.status, { sessionId: failOnlyWorkerTx.sessionId, status: "working", at: now + 130 });
  notify(daemonB, HOST_SYNC_METHODS.status, { sessionId: failOnlyWorkerTx.sessionId, status: "unavailable", at: now + 140 });

  await supDaemon.waitForCount(6);
  assert.ok(supDaemon.prompts[5]!.text.includes("[Supervision: failed] 🔧 Error Watcher"), supDaemon.prompts[5]!.text);
  assert.ok(supDaemon.prompts[5]!.text.includes("unavailable while working"), supDaemon.prompts[5]!.text);

  // --- Host B disconnects while persistentWorker is working and idleWorker is ready ---
  notify(daemonB, HOST_SYNC_METHODS.status, { sessionId: idleWorkerTx.sessionId, status: "ready", at: now + 145 });
  notify(daemonB, HOST_SYNC_METHODS.status, { sessionId: persistentWorkerTx.sessionId, status: "working", at: now + 150 });
  await daemonB.call(HOST_SYNC_METHODS.meta, {
    sessionId: persistentWorkerTx.sessionId,
    metadataVersion: 2,
    metadata: persistentWorkerTx.manifestRow(2, { name: "API Tests", emoji: "🧪" }).metadata,
  });
  daemonB.close();

  await supDaemon.waitForCount(7);
  assert.ok(supDaemon.prompts[6]!.text.includes("[Supervision: failed] 🧪 API Tests"), supDaemon.prompts[6]!.text);
  assert.ok(supDaemon.prompts[6]!.text.includes("Host disconnected"), supDaemon.prompts[6]!.text);
  assert.equal(supDaemon.prompts.some((p) => p.text.includes("Idle Helper")), false);
  assert.equal(supDaemon.prompts.some((p) => p.text.includes("Second silent.")), false);
  assert.equal(supDaemon.prompts.some((p) => p.text.includes("Filtered out.")), false);
});

test("safety guards: no sync/catch-up spam, offline supervisor never breaks worker RPCs, and KeystoneDB delivers on reconnect", async (t) => {
  const h: Harness = await harness({ keystone: true });
  t.after(() => h.close());

  const owner = await signInNative(h, crypto.randomUUID());
  const hostA = await pairHost(h, owner, "Studio");
  const hostB = await pairHost(h, owner, "WorkerMac");
  let daemonA = await connectHost(h, owner, hostA);
  const daemonB = await connectHost(h, owner, hostB);
  t.after(() => {
    daemonA.close();
    daemonB.close();
  });

  const supDaemon = attachManagedAgentsDaemon(daemonA);
  attachManagedAgentsDaemon(daemonB);

  const supTx = await FakeTranscript.create();
  const workerTx = await FakeTranscript.create();
  const historicalTx = await FakeTranscript.create();

  const twoHoursAgo = Date.now() - 2 * 60 * 60_000;
  await historicalTx.write(
    { type: "message", message: { role: "user", timestamp: twoHoursAgo, content: [{ type: "text", text: "Old prompt" }] } },
    { type: "message", message: { role: "assistant", stopReason: "stop", timestamp: twoHoursAgo + 5_000, content: [{ type: "text", text: "Old reply" }] } },
  );

  await syncSessions(daemonA, hostA, [{ transcript: supTx, meta: { name: "Supervisor" } }], 1);
  await syncSessions(daemonB, hostB, [
    { transcript: workerTx, meta: { name: "Builder", emoji: "⚙️" } },
    { transcript: historicalTx, meta: { name: "Historical" } },
  ], 1);

  const supervisorId = `studio:${supTx.sessionId}`;
  await callTool(h, owner.headers, "agents_supervise", {
    supervisor: supervisorId,
    worker: `workermac:${workerTx.sessionId}`,
  });
  await callTool(h, owner.headers, "agents_supervise", {
    supervisor: supervisorId,
    worker: `workermac:${historicalTx.sessionId}`,
  });

  const now = Date.now();
  // 1. Historical catch-up + initial ready + starting -> ready without work must produce ZERO signals.
  await appendRecords(daemonB, historicalTx, 1, 2);
  notify(daemonB, HOST_SYNC_METHODS.status, { sessionId: historicalTx.sessionId, status: "ready", at: now });
  notify(daemonB, HOST_SYNC_METHODS.status, { sessionId: workerTx.sessionId, status: "starting", at: now });
  notify(daemonB, HOST_SYNC_METHODS.status, { sessionId: workerTx.sessionId, status: "ready", at: now + 5 });
  await daemonB.call(HOST_SYNC_METHODS.meta, {
    sessionId: workerTx.sessionId,
    metadataVersion: 2,
    metadata: workerTx.manifestRow(2, { name: "Builder", emoji: "⚙️" }).metadata,
  });
  assert.equal(supDaemon.prompts.length, 0);

  // 2. Disconnect supervisor host A -> worker append/status still succeed cleanly AND signal queues durably in KeystoneDB.
  daemonA.close();
  notify(daemonB, HOST_SYNC_METHODS.status, { sessionId: workerTx.sessionId, status: "working", at: now + 20 });
  await workerTx.write(
    userMessage("Build release"),
    { type: "message", message: { role: "assistant", stopReason: "stop", timestamp: now + 30, content: [{ type: "text", text: "Artifact ready." }] } },
  );
  const appended = await appendRecords(daemonB, workerTx, 1, 2);
  assert.equal(appended.outcome, "committed");
  notify(daemonB, HOST_SYNC_METHODS.status, { sessionId: workerTx.sessionId, status: "ready", at: now + 40 });
  await daemonB.call(HOST_SYNC_METHODS.meta, {
    sessionId: workerTx.sessionId,
    metadataVersion: 3,
    metadata: workerTx.manifestRow(3, { name: "Builder", emoji: "⚙️" }).metadata,
  });

  // 3. Supervisor host A reconnects and syncs -> KeystoneDB inbox drains the queued supervision signal!
  daemonA = await connectHost(h, owner, hostA);
  const reconnectedSup = attachManagedAgentsDaemon(daemonA);
  await syncSessions(daemonA, hostA, [{ transcript: supTx, meta: { name: "Supervisor" } }], 2);

  const drained = await reconnectedSup.waitForCount(1, 6_000);
  assert.equal(drained.length, 1);
  assert.equal(drained[0]!.agentId, supTx.sessionId);
  assert.equal(drained[0]!.delivery, "followUp");
  assert.ok(drained[0]!.text.includes("[Supervision: completed] ⚙️ Builder"), drained[0]!.text);
  assert.ok(drained[0]!.text.includes("Artifact ready."), drained[0]!.text);
});
