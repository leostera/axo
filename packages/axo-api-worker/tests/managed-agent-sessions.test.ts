import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test, type TestContext } from "node:test";
import { Validator, type Schema } from "@cfworker/json-schema";
import { HOST_SYNC_METHODS, hostSyncResultSchema, branchSnapshotSchema } from "@axo/protocol";
import { EXTENSION_ID } from "../../../mcp/managed-agents/schema/draft/schema.ts";
import { Peer, harness, signIn, type Harness } from "./harness";
import { FakeTranscript, connectClient, connectHost, pairHost, userMessage, type PairedHost } from "./account-support";

type Agent = {
  id: string; sessionId?: string; name: string; harness: string; status: string; workspace: string;
  createdAt: string; updatedAt: string;
};
type Link = {
  id: string; role: "current" | "branch" | "previous" | "archived";
  parentSessionId?: string; createdAt?: string; updatedAt?: string;
};
type Data = {
  agent?: Agent; agents?: Agent[]; agentId?: string; currentSessionId?: string; sessions?: Link[];
  nextCursor?: string; session?: { id: string; parent?: { sessionId: string } };
  sessionId?: string; items?: Array<{ text: string }>; entries?: unknown[];
  error?: { code: string; message: string; retry: string };
};
type ToolResult = { isError?: boolean; content: Array<{ type: string; text: string }>; structuredContent: Data };
type DaemonCall = { name: string; args: Record<string, unknown>; clientId: string; access?: string };
const routes = [
  { name: "fleet", path: "/mcp", agentId: (id: string) => `studio:${id}`, workspace: "file://studio/tmp" },
  { name: "per-host", path: "/api/v1/account/hosts/studio/mcp", agentId: (id: string) => id, workspace: "/tmp" },
];
type Route = typeof routes[number];
const qualified = (id: string) => `studio:${id}`;

async function rpc<T>(h: Harness, headers: Record<string, string>, route: Route, method: string, params: Record<string, unknown> = {}): Promise<T> {
  const response = await fetch(new URL(route.path, h.url), {
    method: "POST", headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  assert.equal(response.status, 200, `${method} on ${route.path}: HTTP ${response.status}`);
  const reply = await response.json() as { result?: T; error?: unknown };
  assert.ok(reply.result, `${method}: ${JSON.stringify(reply.error)}`);
  return reply.result;
}
async function expectSessionDiscovery(h: Harness, headers: Record<string, string>, route: Route): Promise<void> {
  const { tools } = await rpc<{ tools: Array<{ name: string; inputSchema: Schema }> }>(h, headers, route, "tools/list");
  const sessionTools = tools.filter(tool => tool.name === "agents_sessions");
  assert.equal(sessionTools.length, 1, "session discovery remains advertised without a physical daemon");
  assert.deepEqual(sessionTools[0]!.inputSchema.required, ["agentId"]);
  assert.equal(sessionTools[0]!.inputSchema.additionalProperties, false);
  for (const method of ["initialize", "server/discover"]) {
    const result = await rpc<{ capabilities: { extensions: Record<string, { sessions?: boolean }> } }>(h, headers, route, method);
    assert.equal(result.capabilities.extensions[EXTENSION_ID]?.sessions, true, `${method} advertises bridge-backed session discovery`);
  }
}
async function callTool(h: Harness, headers: Record<string, string>, route: Route, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const result = await rpc<ToolResult>(h, headers, route, "tools/call", { name, arguments: args });
  assert.ok(result.structuredContent, `${name}: missing structuredContent`);
  const text = result.content.find(item => item.type === "text")?.text;
  assert.ok(text, `${name}: missing text content`);
  assert.deepEqual(JSON.parse(text), result.structuredContent, `${name}: text and structured IDs agree`);
  return result;
}
function success(result: ToolResult): Data {
  assert.notEqual(result.isError, true, JSON.stringify(result.structuredContent));
  return result.structuredContent;
}
function agentOf(result: ToolResult): Agent {
  const agent = success(result).agent;
  assert.ok(agent);
  return agent;
}
function pageOf(result: ToolResult): Data & { agentId: string; currentSessionId: string; sessions: Link[] } {
  const data = success(result);
  assert.ok(data.agentId);
  assert.ok(data.currentSessionId);
  assert.ok(data.sessions);
  assert.equal(data.sessions.filter(link => link.role === "current").length <= 1, true);
  return data as Data & { agentId: string; currentSessionId: string; sessions: Link[] };
}
function expectError(result: ToolResult, code?: string): void {
  assert.equal(result.isError, true, JSON.stringify(result.structuredContent));
  assert.ok(result.structuredContent.error);
  if (code) assert.equal(result.structuredContent.error.code, code);
}

/** No external daemon: raw UUIDs and authorization are deliberately enforced at the daemon boundary. */
function attachDaemon(daemon: Peer) {
  const agents = new Map<string, Agent>();
  const calls: DaemonCall[] = [];
  const owned = new Map<string, Set<string>>();
  const readableOwned = new Set<string>();
  const creations = new Map<string, string>();
  const forks = new Map<string, string>();
  const controls = { supportsSessionId: false, failFork: false };
  let discoveries = 0;
  const visible = (agent: Agent, clientId: string, access?: string) =>
    access === "all" || owned.get(clientId)?.has(agent.id) === true || readableOwned.has(agent.id);
  const grant = (clientId: string, id: string) => {
    const ids = owned.get(clientId) ?? new Set<string>();
    ids.add(id); owned.set(clientId, ids);
  };
  function add(id: string = crypto.randomUUID(), sessionId: string = id): Agent {
    const agent: Agent = {
      id, sessionId, name: "Session test agent", harness: "pi", status: "idle", workspace: "/tmp",
      createdAt: "2026-10-30T00:00:00.000Z", updatedAt: "2026-10-30T00:00:01.000Z",
    };
    agents.set(id, agent);
    return agent;
  }
  daemon.answer("axo.remote.session.context", params => ({ applied: true, revision: (params as { revision: number }).revision }));
  daemon.answer("axo.remote.mcp", raw => {
    const { clientId, access, frame } = raw as {
      clientId: string; access?: string;
      frame: { id: unknown; method: string; params?: { name?: string; arguments?: Record<string, unknown> } };
    };
    const reply = (data: Record<string, unknown>, isError = false) => ({ response: {
      jsonrpc: "2.0", id: frame.id, result: {
        ...(isError ? { isError: true } : {}), content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data,
      },
    } });
    if (frame.method === "server/discover") return { response: { jsonrpc: "2.0", id: frame.id, result: {
      protocolVersion: "2026-07-28", capabilities: { tools: {}, extensions: { [EXTENSION_ID]: {
        harnesses: [{ id: "pi", deliveries: ["turn", "steer", "followUp"], instructions: true }],
        isolation: "workspace", workspaces: "path", delete: ["archive", "erase"], history: ["messages"],
      } } },
    } } };
    if (frame.method === "tools/list") {
      discoveries++;
      return { response: { jsonrpc: "2.0", id: frame.id, result: { tools: [
        { name: "agents_create", description: "Fake create", inputSchema: {
          type: "object", additionalProperties: false, required: ["idempotencyKey", "harness"], properties: {
            idempotencyKey: { type: "string", minLength: 8 }, harness: { type: "string" }, name: { type: "string" },
            ...(controls.supportsSessionId ? { sessionId: { type: "string" } } : {}),
          },
        } },
        { name: "agents_get", inputSchema: { type: "object", properties: { agentId: { type: "string" } } } },
        { name: "sessions_read", inputSchema: { type: "object", properties: { sessionId: { type: "string" } } } },
        { name: "sessions_fork", inputSchema: { type: "object", properties: { sourceSessionId: { type: "string" } } } },
      ] } } };
    }
    assert.equal(frame.method, "tools/call");
    const name = frame.params?.name ?? "";
    const args = frame.params?.arguments ?? {};
    calls.push({ name, args: { ...args }, clientId, access });
    assert.notEqual(name, "agents_sessions", "the Worker, not the daemon, owns session family discovery");
    for (const field of ["agentId", "sessionId", "sourceSessionId"]) {
      if (typeof args[field] === "string") assert.equal(args[field].includes(":"), false, `${field} must be raw at the daemon`);
    }
    const denied = () => reply({ error: { code: "unknownAgent", message: "No such agent.", retry: "never" } }, true);
    if (name === "agents_create") {
      assert.ok(controls.supportsSessionId || args.sessionId === undefined, "old daemon must never receive sessionId");
      if (typeof args.sessionId === "string") {
        const agent = [...agents.values()].find(row => (row.sessionId ?? row.id) === args.sessionId);
        return agent && visible(agent, clientId, access) ? reply({ agent: { ...agent }, created: false }) : denied();
      }
      const key = `${clientId}:${String(args.idempotencyKey)}`;
      const existing = creations.get(key);
      if (existing) return reply({ agent: { ...agents.get(existing)! }, created: false });
      const agent = add();
      if (typeof args.name === "string") agent.name = args.name;
      creations.set(key, agent.id); grant(clientId, agent.id);
      return reply({ agent: { ...agent }, created: true });
    }
    if (name === "agents_list") return reply({ agents: [...agents.values()].filter(agent => visible(agent, clientId, access)).map(agent => ({ ...agent })) });
    const rawId = String(args.agentId ?? args.sourceSessionId ?? args.sessionId);
    const agent = agents.get(rawId) ?? [...agents.values()].find(row => row.sessionId === rawId);
    if (!agent || !visible(agent, clientId, access)) return denied();
    if (name === "agents_get" || name === "agents_update") {
      if (typeof args.name === "string") agent.name = args.name;
      return reply({ agent: { ...agent } });
    }
    if (name === "sessions_read") return reply({ sessionId: rawId, head: 1, items: [{
      seq: 1, id: `entry-${rawId}`, kind: "user", at: agent.createdAt, text: `Transcript ${rawId}`,
    }] });
    if (name === "sessions_fork") {
      if (controls.failFork) return reply({ error: { code: "unsupported", message: "Fork refused", retry: "never" } }, true);
      const key = `${clientId}:${String(args.idempotencyKey)}`;
      const existing = forks.get(key);
      const child = existing ? agents.get(existing)! : add();
      if (!existing) { forks.set(key, child.id); grant(clientId, child.id); }
      return reply({ session: { id: child.sessionId, name: child.name, status: "active", head: 1,
        createdAt: child.createdAt, updatedAt: child.updatedAt,
        parent: { sessionId: rawId, atSeq: args.atSeq ?? 1, relation: "fork" },
      }, ...(existing ? { duplicate: true } : {}) });
    }
    assert.fail(`Unexpected fake-daemon tool ${name}`);
  });
  return { agents, calls, readableOwned, controls, add, get discoveries() { return discoveries; } };
}
async function sync(daemon: Peer, host: PairedHost, transcripts: FakeTranscript[], round: number): Promise<void> {
  const reply = await daemon.call(HOST_SYNC_METHODS.sync, {
    hostId: host.hostId, hostGeneration: host.hostGeneration, round,
    sessions: transcripts.map(tx => tx.manifestRow(round, { name: "Session test agent" })),
  });
  assert.ok("result" in reply, JSON.stringify(reply));
  hostSyncResultSchema.parse(reply.result);
}
async function fixture(t: TestContext, route: Route) {
  const h = await harness(); t.after(() => h.close());
  const owner = await signIn(h);
  const host = await pairHost(h, owner, "Studio");
  const daemon = await connectHost(h, owner, host); t.after(() => daemon.close());
  const fake = attachDaemon(daemon);
  const transcript = await FakeTranscript.create();
  fake.add(transcript.sessionId);
  await sync(daemon, host, [transcript], 1);
  const callAs = (headers: Record<string, string>, name: string, args: Record<string, unknown> = {}) => callTool(h, headers, route, name, args);
  const call = (name: string, args: Record<string, unknown> = {}) => callAs(owner.headers, name, args);
  const sessions = (id = transcript.sessionId, args: Record<string, unknown> = {}) => call("agents_sessions", { agentId: route.agentId(id), ...args });
  const fork = async (source = transcript.sessionId, key = crypto.randomUUID()) => {
    const result = success(await call("sessions_fork", { sourceSessionId: qualified(source), idempotencyKey: key, atSeq: 1 }));
    assert.ok(result.session);
    assert.ok(result.session.id.startsWith("studio:"));
    return { id: result.session.id.slice("studio:".length), key };
  };
  return { h, owner, host, daemon, fake, transcript, callAs, call, sessions, fork };
}

/** Real consent/token exchange: every agents:own caller has a distinct durable principal. */
async function ownedToken(h: Harness, cookie: string): Promise<Record<string, string>> {
  const redirectUri = "http://127.0.0.1:43123/callback";
  const registered = await fetch(new URL("/oauth/register", h.url), {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Session discovery ownership test", redirect_uris: [redirectUri] }),
  });
  assert.equal(registered.status, 201);
  const { client_id: clientId } = await registered.json() as { client_id: string };
  const verifier = randomBytes(32).toString("base64url");
  const url = new URL("/oauth/authorize", h.url);
  url.search = new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: redirectUri, scope: "agents:own", state: "sessions-test",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
  }).toString();
  const consent = await fetch(url, { headers: { Cookie: cookie }, redirect: "manual" });
  assert.equal(consent.status, 200);
  const match = /name="consent"\s+value="([^"]+)"/.exec(await consent.text());
  assert.ok(match?.[1]);
  const approved = await fetch(new URL("/oauth/authorize", h.url), {
    method: "POST", redirect: "manual", headers: {
      "Content-Type": "application/x-www-form-urlencoded", Cookie: `${cookie}; ${(consent.headers.get("set-cookie") ?? "").split(";")[0]}`,
    },
    body: new URLSearchParams({ consent: match[1], decision: "approve" }),
  });
  assert.equal(approved.status, 302);
  const code = new URL(approved.headers.get("location")!).searchParams.get("code")!;
  const tokens = await fetch(new URL("/oauth/token", h.url), {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: redirectUri, code_verifier: verifier }),
  });
  assert.equal(tokens.status, 200);
  const { access_token: token, scope } = await tokens.json() as { access_token: string; scope: string };
  assert.equal(scope, "agents:own");
  return { Authorization: `Bearer ${token}` };
}
async function waitForOffline(client: Peer, hostId: string): Promise<void> {
  for (;;) {
    const notice = await client.next() as { method?: string; params?: { hosts?: Array<{ hostId: string; online: boolean }> } };
    if (notice.method === "axo.client.hosts" && notice.params?.hosts?.some(host => host.hostId === hostId && !host.online)) return;
  }
}

for (const route of routes) {
  test(`${route.name}: agents_sessions schema and current session round-trip; Agent.sessionId is qualified on every CRUD response`, async t => {
    const f = await fixture(t, route);
    const { tools } = await rpc<{ tools: Array<{ name: string; inputSchema: Schema }> }>(f.h, f.owner.headers, route, "tools/list");
    const advertised = tools.filter(tool => tool.name === "agents_sessions");
    assert.equal(advertised.length, 1);
    const schema = advertised[0]!.inputSchema;
    assert.equal(schema.additionalProperties, false);
    assert.deepEqual(schema.required, ["agentId"]);
    assert.deepEqual(schema.properties?.limit, { type: "integer", minimum: 1, maximum: 100, default: 50 });
    const validator = new Validator(schema);
    const agentId = route.agentId(f.transcript.sessionId);
    assert.equal(validator.validate({ agentId }).valid, true);
    for (const args of [{}, { agentId, bogus: true }, { agentId, limit: 0 }, { agentId, limit: 101 }, { agentId, limit: 1.5 }, { agentId, cursor: "" }])
      assert.equal(validator.validate(args).valid, false, JSON.stringify(args));
    const page = pageOf(await f.sessions());
    assert.equal(page.agentId, agentId);
    assert.equal(page.currentSessionId, qualified(f.transcript.sessionId));
    assert.deepEqual(page.sessions, [{ id: page.currentSessionId, role: "current",
      createdAt: "2026-10-30T00:00:00.000Z", updatedAt: "2026-10-30T00:00:01.000Z" }]);
    assert.equal(Object.hasOwn(page, "nextCursor"), false);
    assert.deepEqual(f.fake.calls.at(-1)?.args, { agentId: f.transcript.sessionId }, "source agent_id is the raw daemon UUID");
    for (const id of [page.currentSessionId, ...page.sessions.map(link => link.id)]) {
      const read = success(await f.call("sessions_read", { sessionId: id }));
      assert.equal(read.sessionId, id);
      assert.equal(read.items?.[0]?.text, `Transcript ${f.transcript.sessionId}`);
      assert.deepEqual(f.fake.calls.at(-1)?.args, { sessionId: f.transcript.sessionId });
    }
    const get = agentOf(await f.call("agents_get", { agentId }));
    assert.equal(get.id, agentId);
    assert.equal(get.sessionId, page.currentSessionId);
    const updated = agentOf(await f.call("agents_update", { agentId, name: "Renamed" }));
    assert.equal(updated.sessionId, page.currentSessionId);
    const created = agentOf(await f.call("agents_create", { idempotencyKey: crypto.randomUUID(), harness: "pi", workspace: route.workspace }));
    const createdRaw = route.name === "fleet" ? created.id.slice("studio:".length) : created.id;
    assert.equal(created.sessionId, qualified(createdRaw));
    const listed = success(await f.call("agents_list")).agents!;
    for (const agent of listed) {
      const raw = route.name === "fleet" ? agent.id.slice("studio:".length) : agent.id;
      assert.equal(agent.sessionId, qualified(raw));
    }
    // Legacy daemons may omit sessionId entirely; the bridge still returns an explicit qualified fallback.
    delete f.fake.agents.get(f.transcript.sessionId)!.sessionId;
    assert.equal(agentOf(await f.call("agents_get", { agentId })).sessionId, page.currentSessionId);
    assert.equal(pageOf(await f.sessions()).currentSessionId, page.currentSessionId);
  });

  test(`${route.name}: successful MCP forks (including nested/replayed forks) join one family and every discovered ID reads on the same endpoint`, async t => {
    const f = await fixture(t, route);
    const a = await f.fork();
    const b = await f.fork(a.id);
    await f.fork(f.transcript.sessionId, a.key);
    f.fake.agents.get(b.id)!.status = "archived";
    f.fake.add(); // An unrelated session is not a family member merely because it shares the host.
    const page = pageOf(await f.sessions());
    const root = qualified(f.transcript.sessionId);
    assert.equal(page.sessions.length, 3, "forks are indexed before any manifest sync of their children");
    assert.deepEqual(new Set(page.sessions.map(link => link.id)), new Set([root, qualified(a.id), qualified(b.id)]));
    assert.equal(page.sessions[0]!.id, root);
    assert.equal(page.sessions.find(link => link.id === qualified(a.id))?.parentSessionId, root);
    assert.equal(page.sessions.find(link => link.id === qualified(a.id))?.role, "branch");
    assert.equal(page.sessions.find(link => link.id === qualified(b.id))?.parentSessionId, qualified(a.id));
    assert.equal(page.sessions.find(link => link.id === qualified(b.id))?.role, "archived");
    for (const link of page.sessions) {
      const read = success(await f.call("sessions_read", { sessionId: link.id }));
      assert.equal(read.sessionId, link.id);
      assert.equal(read.items?.[0]?.text, `Transcript ${link.id.slice("studio:".length)}`);
      if (link.createdAt) assert.ok(Number.isFinite(Date.parse(link.createdAt)));
    }
    const childPage = pageOf(await f.sessions(a.id));
    assert.equal(childPage.currentSessionId, qualified(a.id));
    assert.equal(childPage.sessions[0]!.role, "current");
    assert.deepEqual(new Set(childPage.sessions.map(link => link.id)), new Set(page.sessions.map(link => link.id)));
    f.fake.controls.failFork = true;
    expectError(await f.call("sessions_fork", { sourceSessionId: root, idempotencyKey: crypto.randomUUID() }), "unsupported");
    assert.deepEqual(pageOf(await f.sessions()).sessions, page.sessions, "failed forks do not alter the family");
  });

  test(`${route.name}: distinct agent and durable session IDs never confuse source authorization or session routing`, async t => {
    const f = await fixture(t, route);
    const current = f.fake.add();
    f.fake.agents.get(f.transcript.sessionId)!.sessionId = current.id;
    const child = await f.fork(current.id);
    const page = pageOf(await f.sessions());
    assert.equal(page.agentId, route.agentId(f.transcript.sessionId));
    assert.equal(page.currentSessionId, qualified(current.id));
    assert.deepEqual(new Set(page.sessions.map(link => link.id)), new Set([qualified(current.id), qualified(child.id)]));
    assert.equal(page.sessions.find(link => link.id === qualified(child.id))?.parentSessionId, qualified(current.id));
    const reads = f.fake.calls.filter(call => call.name === "agents_get");
    assert.equal(reads[0]!.args.agentId, f.transcript.sessionId, "authorize the raw agent UUID, not its durable session ID");
    assert.equal(agentOf(await f.call("agents_get", { agentId: page.agentId })).sessionId, page.currentSessionId);
    assert.equal(agentOf(await f.call("agents_update", { agentId: page.agentId, name: "Attached compute" })).sessionId, page.currentSessionId);
    for (const link of page.sessions) assert.equal(success(await f.call("sessions_read", { sessionId: link.id })).sessionId, link.id);
  });

  test(`${route.name}: interactive cross-host forks and backtracked previous versions share the MCP family with qualified parents`, async t => {
    const f = await fixture(t, route);
    await f.transcript.write(userMessage("first"), userMessage("second"));
    await sync(f.daemon, f.host, [f.transcript], 2);
    const appended = await f.daemon.call(HOST_SYNC_METHODS.append, {
      sessionId: f.transcript.sessionId, epoch: 1, from: 1,
      header: f.transcript.transcript.header, records: f.transcript.records(1),
    });
    assert.ok("result" in appended, JSON.stringify(appended));
    const { client } = await connectClient(f.h, f.owner); t.after(() => client.close());
    f.daemon.send({ jsonrpc: "2.0", method: HOST_SYNC_METHODS.status,
      params: { sessionId: f.transcript.sessionId, status: "ready", at: Math.floor(Date.now() / 1000) } });
    for (;;) {
      const notice = await client.next() as { method?: string; params?: { sessions?: Array<{ sessionId: string; status: string }> } };
      if (notice.method === "axo.client.sessions" && notice.params?.sessions?.some(row => row.sessionId === f.transcript.sessionId && row.status === "ready")) break;
    }
    const remoteHost = await pairHost(f.h, f.owner, "Satellite");
    const remote = await connectHost(f.h, f.owner, remoteHost); t.after(() => remote.close());
    const remoteFake = attachDaemon(remote);
    const child = remoteFake.add();
    remote.answer("axo.remote.session.branch", () => ({ session: {
      hostId: remoteHost.hostId, sessionId: child.id, shells: [], layout: null, updatedAt: child.updatedAt,
    }, keep: 1 }));
    const point = { hostId: f.host.hostId, sessionId: f.transcript.sessionId, epoch: 1, head: 2,
      at: { cursor: 1, hash: f.transcript.records(1)[0]!.hash } };
    const fork = await client.call("axo.client.branches", { ...point, op: "fork", revision: 0,
      requestId: crypto.randomUUID(), destinationHostId: remoteHost.hostId });
    assert.ok("result" in fork, JSON.stringify(fork));
    branchSnapshotSchema.parse(fork.result);
    const replacement = f.fake.add();
    f.daemon.answer("axo.remote.session.branch", () => ({ session: {
      hostId: f.host.hostId, sessionId: replacement.id, shells: [], layout: null, updatedAt: replacement.updatedAt,
    }, keep: 1 }));
    const backtrack = await client.call("axo.client.branches", { ...point, op: "backtrack", revision: 1, requestId: crypto.randomUUID() });
    assert.ok("result" in backtrack, JSON.stringify(backtrack));
    branchSnapshotSchema.parse(backtrack.result);
    const page = pageOf(await f.sessions(replacement.id));
    assert.deepEqual(new Set(page.sessions.map(link => link.id)), new Set([
      qualified(f.transcript.sessionId), qualified(replacement.id), `satellite:${child.id}`,
    ]));
    assert.equal(page.sessions[0]!.id, qualified(replacement.id));
    assert.equal(page.sessions.find(link => link.id === qualified(f.transcript.sessionId))?.role, "previous");
    assert.equal(page.sessions.find(link => link.id === `satellite:${child.id}`)?.parentSessionId, qualified(replacement.id));
    const read = success(await f.call("sessions_read", { sessionId: `satellite:${child.id}` }));
    assert.equal(read.sessionId, `satellite:${child.id}`);
    assert.equal(remoteFake.calls.at(-1)?.args.sessionId, child.id, "per-host endpoint routes another host's qualified ID through the account bridge");
  });

  test(`${route.name}: pagination is deterministic, gap-free and agent/current-session scoped`, async t => {
    const f = await fixture(t, route);
    for (let n = 0; n < 4; n++) await f.fork();
    const full = pageOf(await f.sessions(f.transcript.sessionId, { limit: 100 }));
    const expected = [full.currentSessionId, ...full.sessions.slice(1).map(link => link.id).sort()];
    assert.deepEqual(full.sessions.map(link => link.id), expected);
    const first = pageOf(await f.sessions(f.transcript.sessionId, { limit: 1 }));
    assert.ok(first.nextCursor);
    assert.deepEqual(pageOf(await f.sessions(f.transcript.sessionId, { limit: 1 })), first, "same inputs yield the same opaque cursor");
    const seen: Link[] = [...first.sessions];
    let cursor: string | undefined = first.nextCursor;
    for (let page = 0; cursor; page++) {
      assert.ok(page < 5, "pagination terminates");
      const next = pageOf(await f.sessions(f.transcript.sessionId, { limit: 2, cursor }));
      assert.equal(next.currentSessionId, full.currentSessionId);
      assert.ok(next.sessions.length <= 2);
      seen.push(...next.sessions); cursor = next.nextCursor;
    }
    assert.deepEqual(seen, full.sessions);
    assert.equal(new Set(seen.map(link => link.id)).size, expected.length);
    for (const id of [full.sessions[1]!.id.slice("studio:".length), f.fake.add().id])
      expectError(await f.sessions(id, { cursor: first.nextCursor }), "unsupported");
    const source = f.fake.agents.get(f.transcript.sessionId)!;
    source.sessionId = f.fake.add().id;
    expectError(await f.sessions(f.transcript.sessionId, { cursor: first.nextCursor }), "unsupported");
    source.sessionId = source.id;
    for (const cursor of ["not-base64!", btoa("not-json"), btoa("{}"), btoa(JSON.stringify({ v: 2, agentId: qualified(source.id), currentSessionId: full.currentSessionId, after: "0:x" }))])
      expectError(await f.sessions(source.id, { cursor }), "unsupported");
  });

  test(`${route.name}: unknown arguments and invalid limits fail strictly before any daemon calls`, async t => {
    const f = await fixture(t, route);
    for (const extra of [{ bogus: true }, { host: "studio" }, { accountId: f.owner.accountId }, { status: ["archived"] }, { sessionId: qualified(f.transcript.sessionId) }]) {
      const before = f.fake.calls.length;
      expectError(await f.sessions(f.transcript.sessionId, extra), "unsupported");
      assert.equal(f.fake.calls.length, before);
    }
    for (const limit of [0, -1, 101, 1.5, "1", null, true, [], {}]) {
      const before = f.fake.calls.length;
      expectError(await f.sessions(f.transcript.sessionId, { limit }), "unsupported");
      assert.equal(f.fake.calls.length, before, `limit=${JSON.stringify(limit)} rejected at the bridge`);
    }
    for (const cursor of ["", null, 1, true, [], {}]) {
      const before = f.fake.calls.length;
      expectError(await f.sessions(f.transcript.sessionId, { cursor }), "unsupported");
      assert.equal(f.fake.calls.length, before);
    }
    for (const limit of [1, 100]) assert.equal(pageOf(await f.sessions(f.transcript.sessionId, { limit })).sessions.length, 1);
    expectError(await f.sessions(crypto.randomUUID()), "unknownAgent");
    if (route.name === "fleet") expectError(await f.call("agents_sessions", { agentId: f.transcript.sessionId }), "unknownAgent");
  });

  test(`${route.name}: agents:own authorization isolates families, parent links, cached offline visibility and accounts`, async t => {
    const f = await fixture(t, route);
    const a = await ownedToken(f.h, f.owner.headers.Cookie!);
    const b = await ownedToken(f.h, f.owner.headers.Cookie!);
    const unseen = await ownedToken(f.h, f.owner.headers.Cookie!);
    const create = (headers: Record<string, string>) => f.callAs(headers, "agents_create", {
      idempotencyKey: crypto.randomUUID(), harness: "pi", workspace: route.workspace,
    });
    const root = agentOf(await create(a));
    const rootRaw = route.name === "fleet" ? root.id.slice("studio:".length) : root.id;
    const forkArgs = { sourceSessionId: qualified(rootRaw), idempotencyKey: crypto.randomUUID() };
    const child = success(await f.callAs(a, "sessions_fork", forkArgs)).session!;
    const hidden = await f.fork(rootRaw);
    const ownPage = pageOf(await f.callAs(a, "agents_sessions", { agentId: root.id }));
    assert.deepEqual(new Set(ownPage.sessions.map(link => link.id)), new Set([qualified(rootRaw), child.id]));
    assert.equal(ownPage.sessions.find(link => link.id === child.id)?.parentSessionId, qualified(rootRaw));
    assert.ok(f.fake.calls.filter(call => call.access === "owned").every(call => call.clientId !== ""));
    expectError(await f.callAs(unseen, "agents_sessions", { agentId: root.id }), "unknownAgent");
    const ownCalls = f.fake.calls.filter(call => call.access === "owned" && call.name === "agents_create");
    const aClient = ownCalls[0]!.clientId;
    assert.ok(f.fake.calls.some(call => call.access === "owned" && call.clientId !== aClient && call.name === "agents_get"));
    // A caller allowed to read only a child must not learn its hidden parent's ID from topology.
    f.fake.readableOwned.add(hidden.id);
    const bPage = pageOf(await f.callAs(b, "agents_sessions", { agentId: route.agentId(hidden.id) }));
    assert.deepEqual(bPage.sessions.map(link => ({ id: link.id, role: link.role, parent: link.parentSessionId })), [
      { id: qualified(hidden.id), role: "current", parent: undefined },
    ]);
    f.fake.readableOwned.clear();
    const other = await signIn(f.h);
    if (route.name === "fleet") expectError(await callTool(f.h, other.headers, route, "agents_sessions", { agentId: root.id }), "unknownAgent");
    else {
      const response = await fetch(new URL(route.path, f.h.url), { method: "POST", headers: { ...other.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "agents_sessions", arguments: { agentId: root.id } } }) });
      assert.equal(response.status, 404);
    }
    const unauthorized = await fetch(new URL(route.path, f.h.url), { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "agents_sessions", arguments: { agentId: root.id } } }) });
    assert.equal(unauthorized.status, 401);
    const txs = await Promise.all([rootRaw, child.id.slice("studio:".length), hidden.id].map(id => FakeTranscript.create(id)));
    await sync(f.daemon, f.host, [f.transcript, ...txs], 2);
    const watching = await connectClient(f.h, f.owner); t.after(() => watching.client.close());
    f.daemon.close(); await f.daemon.closed; await waitForOffline(watching.client, f.host.hostId);
    const before = f.fake.calls.length;
    const discoveries = f.fake.discoveries;
    await expectSessionDiscovery(f.h, f.owner.headers, route);
    await expectSessionDiscovery(f.h, a, route);
    assert.equal(f.fake.discoveries, discoveries, "offline schema discovery is local, not forwarded");
    const offline = pageOf(await f.callAs(a, "agents_sessions", { agentId: root.id }));
    assert.deepEqual(offline.sessions.map(link => link.id), ownPage.sessions.map(link => link.id));
    assert.deepEqual(pageOf(await f.callAs(b, "agents_sessions", { agentId: route.agentId(hidden.id) })).sessions.map(link => link.id), [qualified(hidden.id)]);
    expectError(await f.callAs(b, "agents_sessions", { agentId: root.id }), "unknownAgent");
    expectError(await f.callAs(unseen, "agents_sessions", { agentId: root.id }), "unknownAgent");
    const ownerPage = pageOf(await f.call("agents_sessions", { agentId: root.id }));
    assert.equal(ownerPage.sessions.length, 3, "owner can discover indexed family members offline");
    assert.equal(f.fake.calls.length, before, "offline discovery never forwards to a physical daemon");
    expectError(await f.call("sessions_read", { sessionId: ownerPage.currentSessionId }), "internal");
  });

  test(`${route.name}: existing-session create probes the daemon contract and rejects old daemons before creating compute`, async t => {
    const f = await fixture(t, route);
    const base = { idempotencyKey: crypto.randomUUID(), harness: "pi", workspace: route.workspace };
    const { tools } = await rpc<{ tools: Array<{ name: string; inputSchema: Schema }> }>(f.h, f.owner.headers, route, "tools/list");
    assert.ok(tools.find(tool => tool.name === "agents_create")?.inputSchema.properties?.sessionId, "Worker advertises its attach contract even over an old daemon");
    for (const sessionId of route.name === "fleet" ? [qualified(f.transcript.sessionId)] : [f.transcript.sessionId, qualified(f.transcript.sessionId)]) {
      const before = f.fake.calls.length;
      const probes = f.fake.discoveries;
      expectError(await f.call("agents_create", { ...base, sessionId }), "unsupported");
      assert.equal(f.fake.calls.length, before, "unsupported attach must not invoke agents_create or agents_get");
      assert.ok(f.fake.discoveries > probes, "support must come from actual daemon tools/list, not the decorated Worker schema");
      assert.equal(f.fake.agents.size, 1, "no orphan agent");
    }
    f.fake.controls.supportsSessionId = true;
    const attached = agentOf(await f.call("agents_create", { ...base, sessionId: qualified(f.transcript.sessionId) }));
    assert.equal(attached.id, route.agentId(f.transcript.sessionId));
    assert.equal(attached.sessionId, qualified(f.transcript.sessionId));
    assert.equal(f.fake.calls.at(-1)?.args.sessionId, f.transcript.sessionId);
    assert.equal(f.fake.agents.size, 1, "supported attach reuses existing compute/session identity");
  });
}

for (const path of ["/mcp", "/api/v1/account/hosts/axo_cloud/mcp"]) {
  test(`cloud ${path}: current-session discovery, qualified reads/attach and OAuth owned-token isolation without physical daemons`, async t => {
    const h = await harness(); t.after(() => h.close());
    const owner = await signIn(h);
    const route: Route = { ...routes[0]!, path };
    await expectSessionDiscovery(h, owner.headers, route);
    const call = (name: string, args: Record<string, unknown> = {}) => callTool(h, owner.headers, route, name, args);
    const created = agentOf(await call("agents_create", { idempotencyKey: crypto.randomUUID(), harness: "pi",
      ...(path === "/mcp" ? { workspace: "file://axo_cloud/tmp" } : {}) }));
    assert.ok(created.sessionId);
    assert.ok(created.sessionId.startsWith("axo_cloud:"));
    const raw = created.sessionId.slice("axo_cloud:".length);
    assert.equal(created.id, path === "/mcp" ? `axo_cloud:${raw}` : raw);
    const page = pageOf(await call("agents_sessions", { agentId: created.id }));
    assert.equal(page.agentId, created.id);
    assert.equal(page.currentSessionId, created.sessionId);
    assert.deepEqual(page.sessions.map(link => ({ id: link.id, role: link.role })), [{ id: created.sessionId, role: "current" }]);
    success(await call("sessions_read", { sessionId: page.currentSessionId }));
    const attached = agentOf(await call("agents_create", { idempotencyKey: crypto.randomUUID(), harness: "pi", sessionId: page.currentSessionId }));
    assert.equal(attached.id, created.id);
    assert.equal(attached.sessionId, created.sessionId);
    assert.equal(agentOf(await call("agents_get", { agentId: created.id })).sessionId, created.sessionId);
    assert.equal(agentOf(await call("agents_update", { agentId: created.id, name: "Cloud discovery" })).sessionId, created.sessionId);
    assert.equal(success(await call("agents_list")).agents?.find(agent => agent.id === created.id)?.sessionId, created.sessionId);
    // Cloud daemon errors historically use human-readable text, not serialized structuredContent.
    const missing = await rpc<ToolResult>(h, owner.headers, route, "tools/call", { name: "agents_sessions",
      arguments: { agentId: path === "/mcp" ? `missing:${raw}` : crypto.randomUUID() } });
    expectError(missing);
    const a = await ownedToken(h, owner.headers.Cookie!);
    const b = await ownedToken(h, owner.headers.Cookie!);
    expectError(await callTool(h, a, route, "agents_sessions", { agentId: created.id }), "unknownAgent");
    const ownKey = crypto.randomUUID();
    const own = agentOf(await callTool(h, a, route, "agents_create", { idempotencyKey: ownKey, harness: "pi",
      ...(path === "/mcp" ? { workspace: "file://axo_cloud/tmp" } : {}) }));
    const ownPage = pageOf(await callTool(h, a, route, "agents_sessions", { agentId: own.id }));
    assert.equal(ownPage.currentSessionId, own.sessionId);
    success(await callTool(h, a, route, "sessions_read", { sessionId: ownPage.currentSessionId }));
    expectError(await callTool(h, b, route, "agents_sessions", { agentId: own.id }), "unknownAgent");
    expectError(await callTool(h, b, route, "sessions_read", { sessionId: ownPage.currentSessionId }), "unknownSession");
    expectError(await callTool(h, b, route, "agents_get", { agentId: own.id }), "unknownAgent");
    expectError(await callTool(h, b, route, "agents_create", {
      idempotencyKey: crypto.randomUUID(), harness: "pi", sessionId: ownPage.currentSessionId,
    }), "unknownSession");
    expectError(await rpc<ToolResult>(h, b, route, "tools/call", { name: "agents_create", arguments: {
      idempotencyKey: ownKey, harness: "pi", ...(path === "/mcp" ? { workspace: "file://axo_cloud/tmp" } : {}),
    } }));
    assert.deepEqual(success(await callTool(h, b, route, "agents_list")).agents, [], "denied discovery/read/attach/replay never primes visibility");
    assert.deepEqual(success(await callTool(h, a, route, "agents_list")).agents?.map(agent => agent.id), [own.id]);
    const otherOwn = agentOf(await callTool(h, b, route, "agents_create", { idempotencyKey: crypto.randomUUID(), harness: "pi",
      ...(path === "/mcp" ? { workspace: "file://axo_cloud/tmp" } : {}) }));
    assert.equal(pageOf(await callTool(h, b, route, "agents_sessions", { agentId: otherOwn.id })).currentSessionId, otherOwn.sessionId);
    expectError(await callTool(h, a, route, "agents_sessions", { agentId: otherOwn.id }), "unknownAgent");
    assert.deepEqual(success(await callTool(h, b, route, "agents_list")).agents?.map(agent => agent.id), [otherOwn.id]);
    assert.deepEqual(success(await callTool(h, a, route, "agents_list")).agents?.map(agent => agent.id), [own.id]);
    assert.equal(pageOf(await call("agents_sessions", { agentId: own.id })).currentSessionId, own.sessionId, "owner access does not depend on OAuth principal visibility");
    const durable = success(await callTool(h, a, route, "sessions_create", { idempotencyKey: crypto.randomUUID(),
      ...(path === "/mcp" ? { workspace: "file://axo_cloud/tmp" } : {}) })).session;
    assert.ok(durable);
    const durableId = durable.id.startsWith("axo_cloud:") ? durable.id : `axo_cloud:${durable.id}`;
    const attachedDurable = agentOf(await callTool(h, a, route, "agents_create", {
      idempotencyKey: crypto.randomUUID(), harness: "pi", sessionId: durableId,
    }));
    assert.equal(pageOf(await callTool(h, a, route, "agents_sessions", { agentId: attachedDurable.id })).currentSessionId, durableId);
    success(await callTool(h, a, route, "sessions_read", { sessionId: durableId }));
    expectError(await callTool(h, b, route, "agents_sessions", { agentId: attachedDurable.id }), "unknownAgent");
  });
}
