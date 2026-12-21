import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test, type TestContext } from "node:test";
import { Validator, type Schema } from "@cfworker/json-schema";
import { HOST_SYNC_METHODS, hostSyncResultSchema } from "@axo/protocol";
import { EXTENSION_ID } from "../../../mcp/managed-agents/schema/draft/schema.ts";
import { Peer, harness, signIn, type Harness } from "./harness";
import { FakeTranscript, connectClient, connectHost, pairHost, type PairedHost } from "./account-support";

type Agent = {
  id: string;
  sessionId: string;
  name: string;
  emoji?: string;
  harness: string;
  status: string;
  workspace: string;
  createdAt: string;
  updatedAt: string;
  purpose?: string;
  statusText?: string;
};
type ToolResult = {
  isError?: boolean;
  content: Array<{ type: string; text: string }>;
  structuredContent: { agent?: Agent; agents?: Agent[]; created?: boolean; error?: { code: string; message: string } };
};
type DaemonCall = {
  name: string;
  args: Record<string, unknown>;
  clientId: string;
  access?: string;
};

const routes = [
  { name: "fleet", path: "/mcp", agentId: (id: string) => `studio:${id}`, workspace: "file://studio/tmp" },
  { name: "per-host", path: "/api/v1/account/hosts/studio/mcp", agentId: (id: string) => id, workspace: "/tmp" },
];
type Route = typeof routes[number];

async function mcpRpc<T>(
  h: Harness, headers: Record<string, string>, route: Route, method: string, params: Record<string, unknown> = {},
): Promise<T> {
  const response = await fetch(new URL(route.path, h.url), {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  assert.equal(response.status, 200, `${method} on ${route.path}: HTTP ${response.status}`);
  const reply = await response.json() as { result?: T; error?: unknown };
  assert.ok(reply.result, `${method}: ${JSON.stringify(reply.error)}`);
  return reply.result;
}

async function callTool(
  h: Harness, headers: Record<string, string>, route: Route, name: string, args: Record<string, unknown> = {},
): Promise<ToolResult> {
  const result = await mcpRpc<ToolResult>(h, headers, route, "tools/call", { name, arguments: args });
  assert.ok(result.structuredContent, `${name}: missing structuredContent`);
  // Clients using either representation must see the same overlay.
  const text = result.content.find(item => item.type === "text")?.text;
  assert.ok(text, `${name}: missing text content`);
  assert.deepEqual(JSON.parse(text), result.structuredContent);
  return result;
}

function agentOf(result: ToolResult): Agent {
  assert.notEqual(result.isError, true, JSON.stringify(result.structuredContent));
  assert.ok(result.structuredContent.agent);
  return result.structuredContent.agent;
}

function agentsOf(result: ToolResult): Agent[] {
  assert.notEqual(result.isError, true, JSON.stringify(result.structuredContent));
  assert.ok(result.structuredContent.agents);
  return result.structuredContent.agents;
}

function expectError(result: ToolResult, code?: string): void {
  assert.equal(result.isError, true, JSON.stringify(result.structuredContent));
  assert.ok(result.structuredContent.error);
  if (code) assert.equal(result.structuredContent.error.code, code);
}

function expectText(agent: Agent, purpose?: string, statusText?: string): void {
  assert.equal(agent.purpose, purpose);
  assert.equal(agent.statusText, statusText);
  if (purpose === undefined) assert.equal(Object.hasOwn(agent, "purpose"), false, "cleared purpose is omitted");
  if (statusText === undefined) assert.equal(Object.hasOwn(agent, "statusText"), false, "cleared statusText is omitted");
}

/** Deliberately implements the old daemon contract: it cannot store or accept the new fields. */
function attachOldDaemon(daemon: Peer) {
  const agents = new Map<string, Agent>();
  const calls: DaemonCall[] = [];
  const violations: string[] = [];
  const tools = { advertiseLegacyUpdate: false };
  const readableOwned = new Set<string>();
  const createdBy = new Map<string, Set<string>>();
  const creations = new Map<string, string>();
  const visible = (agent: Agent, clientId: string, access?: string) =>
    access === "all" || readableOwned.has(agent.id) || createdBy.get(clientId)?.has(agent.id) === true;

  function add(id: string = crypto.randomUUID(), name = "Old daemon agent"): Agent {
    const agent: Agent = {
      id, sessionId: id, name, emoji: "🔧", harness: "pi", status: "working", workspace: "/tmp",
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
    const respond = (data: Record<string, unknown>, isError = false) => ({ response: {
      jsonrpc: "2.0", id: frame.id, result: {
        ...(isError ? { isError: true } : {}),
        content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data,
      },
    } });
    if (frame.method === "server/discover") return { response: { jsonrpc: "2.0", id: frame.id, result: {
      protocolVersion: "2026-07-28", capabilities: { tools: {}, extensions: { [EXTENSION_ID]: {
        harnesses: [{ id: "pi", deliveries: ["turn", "steer", "followUp"], instructions: true }],
        isolation: "workspace", workspaces: "path", delete: ["archive", "erase"], history: ["messages"],
      } } },
    } } };

    if (frame.method === "tools/list") return { response: { jsonrpc: "2.0", id: frame.id, result: {
      tools: [
        { name: "agents_create", description: "Legacy create", inputSchema: {
          type: "object", additionalProperties: false, required: ["idempotencyKey", "harness"],
          properties: {
            idempotencyKey: { type: "string", minLength: 8 }, harness: { type: "string" },
            name: { type: "string", minLength: 1, maxLength: 80 },
          },
        } },
        { name: "agents_get", description: "Legacy get", inputSchema: {
          type: "object", additionalProperties: false, required: ["agentId"], properties: { agentId: { type: "string" } },
        } },
        ...(tools.advertiseLegacyUpdate ? [{ name: "agents_update", description: "Legacy rename only", inputSchema: {
          type: "object", additionalProperties: false, required: ["agentId", "name"],
          properties: { agentId: { type: "string" }, name: { type: "string", minLength: 1, maxLength: 80 } },
        } }] : []),
      ],
    } } };

    assert.equal(frame.method, "tools/call");
    const name = frame.params?.name ?? "";
    const args = frame.params?.arguments ?? {};
    calls.push({ name, args: { ...args }, clientId, access });
    for (const field of ["purpose", "statusText"]) {
      if (Object.hasOwn(args, field)) violations.push(`${name} forwarded ${field}`);
      assert.equal(Object.hasOwn(args, field), false, `${field} must never reach an old daemon`);
    }
    if (name === "agents_create") {
      const key = `${clientId}:${String(args.idempotencyKey)}`;
      const existing = creations.get(key);
      if (existing) return respond({ agent: { ...agents.get(existing)! }, created: false });
      const agent = add();
      if (typeof args.name === "string") agent.name = args.name;
      creations.set(key, agent.id);
      const owned = createdBy.get(clientId) ?? new Set<string>();
      owned.add(agent.id);
      createdBy.set(clientId, owned);
      return respond({ agent: { ...agent }, created: true });
    }
    if (name === "agents_list") {
      const status = args.status as string[] | undefined;
      return respond({ agents: [...agents.values()]
        .filter(agent => visible(agent, clientId, access) && (!status || status.includes(agent.status)))
        .map(agent => ({ ...agent })) });
    }
    if (name === "agents_get" || name === "agents_update") {
      const agent = agents.get(String(args.agentId));
      if (!agent || !visible(agent, clientId, access)) {
        return respond({ error: { code: "unknownAgent", message: "No such agent.", retry: "never" } }, true);
      }
      if (name === "agents_update") {
        assert.ok(typeof args.name === "string" || typeof args.emoji === "string", "metadata-only updates must use agents_get");
        if (typeof args.name === "string") agent.name = args.name;
        if (typeof args.emoji === "string") agent.emoji = args.emoji;
      }
      return respond({ agent: { ...agent } });
    }
    assert.fail(`Unexpected old-daemon tool: ${name}`);
  });
  return { agents, calls, violations, readableOwned, tools, add };
}

async function sync(daemon: Peer, host: PairedHost, transcripts: FakeTranscript[], round: number, version = 1): Promise<void> {
  const reply = await daemon.call(HOST_SYNC_METHODS.sync, {
    hostId: host.hostId, hostGeneration: host.hostGeneration, round,
    sessions: transcripts.map(transcript => transcript.manifestRow(version, { name: "Old daemon agent", emoji: "🔧" })),
  });
  assert.ok("result" in reply, JSON.stringify(reply));
  hostSyncResultSchema.parse(reply.result);
}

async function fixture(t: TestContext) {
  const h = await harness();
  t.after(() => h.close());
  const owner = await signIn(h);
  const host = await pairHost(h, owner, "Studio");
  const daemon = await connectHost(h, owner, host);
  t.after(() => daemon.close());
  const old = attachOldDaemon(daemon);
  t.after(() => assert.deepEqual(old.violations, [], "no cloud metadata may be forwarded"));
  const transcript = await FakeTranscript.create();
  old.add(transcript.sessionId);
  await sync(daemon, host, [transcript], 1);
  return { h, owner, host, daemon, old, transcript };
}

/** Real OAuth consent flow gives each owned-only caller a distinct, durable client identity. */
async function ownedToken(h: Harness, cookie: string): Promise<Record<string, string>> {
  const redirectUri = "http://127.0.0.1:43123/callback";
  const registered = await fetch(new URL("/oauth/register", h.url), {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Metadata owned test", redirect_uris: [redirectUri] }),
  });
  assert.equal(registered.status, 201);
  const { client_id: clientId } = await registered.json() as { client_id: string };
  const verifier = randomBytes(32).toString("base64url");
  const url = new URL("/oauth/authorize", h.url);
  url.search = new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: redirectUri, scope: "agents:own", state: "metadata-test",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
  }).toString();
  const consent = await fetch(url, { headers: { Cookie: cookie }, redirect: "manual" });
  assert.equal(consent.status, 200);
  const match = /name="consent"\s+value="([^"]+)"/.exec(await consent.text());
  assert.ok(match?.[1]);
  const approved = await fetch(new URL("/oauth/authorize", h.url), {
    method: "POST", redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: `${cookie}; ${(consent.headers.get("set-cookie") ?? "").split(";")[0]}` },
    body: new URLSearchParams({ consent: match[1], decision: "approve" }),
  });
  assert.equal(approved.status, 302);
  const code = new URL(approved.headers.get("location")!).searchParams.get("code")!;
  const tokens = await fetch(new URL("/oauth/token", h.url), {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: redirectUri, code_verifier: verifier }),
  });
  assert.equal(tokens.status, 200);
  const { access_token: token } = await tokens.json() as { access_token: string };
  return { Authorization: `Bearer ${token}` };
}

async function waitForMetadata(client: Peer, sessionId: string, purpose?: string, statusText?: string): Promise<void> {
  for (;;) {
    const notice = await client.next() as {
      method?: string; params?: { sessions?: Array<{ sessionId: string; metadata: { purpose?: string; statusText?: string } }> };
    };
    if (notice.method !== "axo.client.sessions") continue;
    const metadata = notice.params?.sessions?.find(session => session.sessionId === sessionId)?.metadata;
    if (metadata && metadata.purpose === purpose && metadata.statusText === statusText) return;
  }
}

async function waitForOffline(client: Peer, hostId: string): Promise<void> {
  for (;;) {
    const notice = await client.next() as { method?: string; params?: { hosts?: Array<{ hostId: string; online: boolean }> } };
    if (notice.method === "axo.client.hosts" && notice.params?.hosts?.some(host => host.hostId === hostId && !host.online)) return;
  }
}

for (const route of routes) {
  test(`${route.name}: tools/list advertises bounded create text and nullable, nonempty metadata updates`, async t => {
    const { h, owner, old, transcript } = await fixture(t);
    for (const advertiseLegacyUpdate of [false, true]) {
      old.tools.advertiseLegacyUpdate = advertiseLegacyUpdate;
      const { tools } = await mcpRpc<{ tools: Array<{ name: string; inputSchema: Schema }> }>(h, owner.headers, route, "tools/list");
      assert.equal(tools.filter(tool => tool.name === "agents_update").length, 1, "insert or replace, never duplicate, the legacy update tool");
      const create = tools.find(tool => tool.name === "agents_create")?.inputSchema;
      const update = tools.find(tool => tool.name === "agents_update")?.inputSchema;
      assert.ok(create);
      assert.ok(update);
      assert.equal(create.additionalProperties, false);
      assert.equal(update.additionalProperties, false);
      assert.deepEqual(update.required, ["agentId"]);
      assert.deepEqual(update.anyOf, ["name", "emoji", "purpose", "statusText"].map(field => ({ required: [field] })));
      assert.ok(create.properties?.idempotencyKey, "legacy create fields are preserved");
      assert.ok(create.properties?.harness);
      assert.ok(tools.some(tool => tool.name === "agents_get"), "unrelated daemon tools survive decoration");
      for (const field of ["purpose", "statusText"]) {
        const property: Schema | boolean | undefined = create.properties?.[field];
        assert.ok(property && typeof property === "object");
        assert.equal(property.type, "string");
        assert.equal(property.minLength, 1);
        assert.equal(property.maxLength, 200);
        assert.equal(property.pattern, "\\S");
        assert.equal(create.required?.includes(field) ?? false, false, `${field} is optional on create`);
        assert.deepEqual(update.properties?.[field], { anyOf: [property, { type: "null" }] });
      }

      // Validate the actual advertised schemas, not a separately maintained input definition.
      const createValidator = new Validator(create);
      const updateValidator = new Validator(update);
      const createBase = { idempotencyKey: "schema-create-key", harness: "pi" };
      const updateBase = { agentId: route.agentId(transcript.sessionId) };
      assert.equal(createValidator.validate(createBase).valid, true, "both create metadata fields are optional");
      assert.equal(updateValidator.validate(updateBase).valid, false, "agentId alone fails anyOf");
      assert.equal(updateValidator.validate({ purpose: "Missing agent ID" }).valid, false);
      assert.equal(updateValidator.validate({ ...updateBase, name: "Builder" }).valid, true);
      assert.equal(updateValidator.validate({ ...updateBase, emoji: "🧪" }).valid, true);
      for (const field of ["purpose", "statusText"]) {
        assert.equal(updateValidator.validate({ ...updateBase, [field]: null }).valid, true, `${field} can be cleared without name/emoji`);
        assert.equal(createValidator.validate({ ...createBase, [field]: null }).valid, false, `${field} cannot be null on create`);
        for (const value of ["x", "x".repeat(200)]) {
          assert.equal(createValidator.validate({ ...createBase, [field]: value }).valid, true);
          assert.equal(updateValidator.validate({ ...updateBase, [field]: value }).valid, true);
        }
        for (const value of ["", " \t\n", "x".repeat(201), 42]) {
          assert.equal(createValidator.validate({ ...createBase, [field]: value }).valid, false);
          assert.equal(updateValidator.validate({ ...updateBase, [field]: value }).valid, false);
        }
      }
      assert.equal(updateValidator.validate({ ...updateBase, purpose: "Valid", bogus: true }).valid, false);
      assert.equal(createValidator.validate({ ...createBase, purpose: "Valid", bogus: true }).valid, false);
    }
    assert.deepEqual(old.calls, [], "schema discovery has no agent effects");
  });

  test(`${route.name}: cloud metadata create/update/get/list, live notices, null clearing and old-daemon re-sync`, async t => {
    const { h, owner, host, daemon, old, transcript } = await fixture(t);
    const call = (name: string, args: Record<string, unknown> = {}) => callTool(h, owner.headers, route, name, args);
    const create = (args: Record<string, unknown> = {}) => call("agents_create", {
      idempotencyKey: crypto.randomUUID(), harness: "pi", workspace: route.workspace, ...args,
    });
    expectText(agentOf(await create()));
    expectText(agentOf(await create({ purpose: " \tKeep tests green\n" })), "Keep tests green");
    expectText(agentOf(await create({ statusText: ` ${"s".repeat(200)} ` })), undefined, "s".repeat(200));
    const created = agentOf(await create({ purpose: "  Build a release ", statusText: " Waiting for CI\n" }));
    expectText(created, "Build a release", "Waiting for CI");
    expectText(agentOf(await call("agents_get", { agentId: created.id })), "Build a release", "Waiting for CI");
    expectText(agentsOf(await call("agents_list")).find(agent => agent.id === created.id)!, "Build a release", "Waiting for CI");

    const { client } = await connectClient(h, owner);
    t.after(() => client.close());
    const agentId = route.agentId(transcript.sessionId);
    const before = old.calls.length;
    const updated = agentOf(await call("agents_update", { agentId, purpose: "  Compile artifacts ", statusText: " Building\n" }));
    expectText(updated, "Compile artifacts", "Building");
    assert.equal(updated.status, "working", "statusText never replaces lifecycle status");
    assert.deepEqual(old.calls.slice(before).map(({ name, args, access }) => ({ name, args, access })), [
      { name: "agents_get", args: { agentId: transcript.sessionId }, access: "all" },
    ], "metadata-only online updates must authorize with a real daemon get");
    await waitForMetadata(client, transcript.sessionId, "Compile artifacts", "Building");

    const combined = agentOf(await call("agents_update", { agentId, name: "Release builder", emoji: "🧪", purpose: "Verify artifacts" }));
    assert.equal(combined.name, "Release builder");
    assert.equal(combined.emoji, "🧪");
    assert.equal(combined.status, "working");
    expectText(combined, "Verify artifacts", "Building");
    assert.deepEqual(old.calls.at(-1)?.args, { agentId: transcript.sessionId, name: "Release builder", emoji: "🧪" });
    expectText(agentOf(await call("agents_update", { agentId, name: "Renamed only", emoji: "📦" })), "Verify artifacts", "Building");

    // A newer legacy session snapshot has no purpose/statusText. Its version is independent of the overlay.
    await sync(daemon, host, [transcript], 2, 20);
    const meta = await daemon.call(HOST_SYNC_METHODS.meta, {
      sessionId: transcript.sessionId, metadataVersion: 21,
      metadata: transcript.manifestRow(21, { name: "Daemon rename", emoji: "🔧" }).metadata,
    });
    assert.ok("result" in meta, JSON.stringify(meta));
    expectText(agentOf(await call("agents_get", { agentId })), "Verify artifacts", "Building");
    expectText(agentsOf(await call("agents_list")).find(agent => agent.id === agentId)!, "Verify artifacts", "Building");
    const fresh = await connectClient(h, owner);
    t.after(() => fresh.client.close());
    const persisted = fresh.hello.sessions.find(session => session.sessionId === transcript.sessionId)?.metadata;
    assert.ok(persisted);
    assert.equal((persisted as { purpose?: string }).purpose, "Verify artifacts");
    assert.equal((persisted as { statusText?: string }).statusText, "Building");
    assert.equal(persisted.name, "Daemon rename", "daemon-owned name still syncs independently");

    expectText(agentOf(await call("agents_update", { agentId, purpose: null })), undefined, "Building");
    await waitForMetadata(client, transcript.sessionId, undefined, "Building");
    expectText(agentOf(await call("agents_update", { agentId, statusText: null })), undefined, undefined);
    await waitForMetadata(client, transcript.sessionId);
    expectText(agentOf(await call("agents_get", { agentId })));
    expectText(agentsOf(await call("agents_list")).find(agent => agent.id === agentId)!);
    await sync(daemon, host, [transcript], 3, 22);
    expectText(agentOf(await call("agents_get", { agentId })), undefined, undefined);
  });

  test(`${route.name}: metadata validation and unknown arguments fail before daemon or overlay effects`, async t => {
    const { h, owner, old, transcript } = await fixture(t);
    const call = (name: string, args: Record<string, unknown>) => callTool(h, owner.headers, route, name, args);
    const agentId = route.agentId(transcript.sessionId);
    agentOf(await call("agents_update", { agentId, purpose: "Original purpose", statusText: "Original status" }));
    for (const field of ["purpose", "statusText"]) {
      for (const value of ["", " \t\n ", "x".repeat(201), 42, false, [], {}]) {
        for (const name of ["agents_create", "agents_update"]) {
          const before = old.calls.length;
          const args = name === "agents_create"
            ? { idempotencyKey: crypto.randomUUID(), harness: "pi", workspace: route.workspace, [field]: value }
            : { agentId, [field]: value };
          expectError(await call(name, args), "unsupported");
          assert.equal(old.calls.length, before, `${name} ${field}=${JSON.stringify(value)} must fail before forwarding`);
        }
      }
      const before = old.calls.length;
      expectError(await call("agents_create", {
        idempotencyKey: crypto.randomUUID(), harness: "pi", workspace: route.workspace, [field]: null,
      }), "unsupported");
      assert.equal(old.calls.length, before, "null is only valid for updates");
    }
    for (const [name, args] of [
      ["agents_create", { idempotencyKey: crypto.randomUUID(), harness: "pi", workspace: route.workspace, purpose: "Orphan", statusText: "No side effects", bogus: true }],
      ["agents_update", { agentId, name: "Must not rename", emoji: "❌", purpose: "Must not overwrite", statusText: null, bogus: true }],
      ["agents_get", { agentId, bogus: true }],
      ["agents_list", { bogus: true }],
    ] as Array<[string, Record<string, unknown>]>) {
      const before = old.calls.length;
      expectError(await call(name, args), "unsupported");
      assert.equal(old.calls.length, before, `${name}: unknown args rejected before any daemon effect`);
    }
    expectError(await call("agents_update", { agentId }), "unsupported");
    const unchanged = agentOf(await call("agents_get", { agentId }));
    expectText(unchanged, "Original purpose", "Original status");
    assert.equal(unchanged.name, "Old daemon agent");
    assert.equal(unchanged.emoji, "🔧");
    assert.equal(old.agents.size, 1, "invalid creates leave no orphan");
    for (const field of ["purpose", "statusText"]) {
      for (const value of [" x ", ` ${"x".repeat(200)} `]) {
        const result = agentOf(await call("agents_update", { agentId, [field]: value }));
        assert.equal(result[field as "purpose" | "statusText"], value.trim());
      }
    }
  });

  test(`${route.name}: offline owner access and fail-closed owned visibility from successful get/list/create only`, async t => {
    const { h, owner, host, daemon, old, transcript } = await fixture(t);
    const getHeaders = await ownedToken(h, owner.headers.Cookie!);
    const listHeaders = await ownedToken(h, owner.headers.Cookie!);
    const createHeaders = await ownedToken(h, owner.headers.Cookie!);
    const unseenHeaders = await ownedToken(h, owner.headers.Cookie!);
    const callAs = (headers: Record<string, string>, name: string, args: Record<string, unknown> = {}) => callTool(h, headers, route, name, args);
    const agentId = route.agentId(transcript.sessionId);

    // A guessed ID and failed daemon authorization must not prime offline visibility or mutate metadata.
    const before = old.calls.length;
    expectError(await callAs(unseenHeaders, "agents_update", { agentId, purpose: "Unauthorized write" }), "unknownAgent");
    assert.deepEqual(old.calls.slice(before).map(call => [call.name, call.access, call.args]), [
      ["agents_get", "owned", { agentId: transcript.sessionId }],
    ]);
    expectError(await callAs(unseenHeaders, "agents_get", { agentId }), "unknownAgent");
    assert.deepEqual(agentsOf(await callAs(unseenHeaders, "agents_list")), []);

    old.readableOwned.add(transcript.sessionId);
    expectText(agentOf(await callAs(getHeaders, "agents_get", { agentId })));
    const listedTx = await FakeTranscript.create();
    old.add(listedTx.sessionId, "Visible through list only");
    old.readableOwned.clear();
    old.readableOwned.add(listedTx.sessionId);
    const listedId = route.agentId(listedTx.sessionId);
    assert.deepEqual(agentsOf(await callAs(listHeaders, "agents_list")).map(agent => agent.id), [listedId]);
    old.readableOwned.clear();
    const created = agentOf(await callAs(createHeaders, "agents_create", {
      idempotencyKey: crypto.randomUUID(), harness: "pi", workspace: route.workspace,
      purpose: "Created by narrow caller", statusText: "Waiting",
    }));
    const createdRaw = route.name === "fleet" ? created.id.slice("studio:".length) : created.id;
    const createdTx = await FakeTranscript.create(createdRaw);
    // Merely syncing a private agent into the account index must not grant an owned caller visibility.
    const privateTx = await FakeTranscript.create();
    old.add(privateTx.sessionId, "Never authorized");
    await sync(daemon, host, [transcript, listedTx, createdTx, privateTx], 2);
    const privateId = route.agentId(privateTx.sessionId);
    const watching = await connectClient(h, owner);
    t.after(() => watching.client.close());
    daemon.close();
    await daemon.closed;
    await waitForOffline(watching.client, host.hostId);
    const offlineCalls = old.calls.length;

    // Full owner cookie can edit even a synced agent never read through MCP before disconnect.
    const offline = agentOf(await callAs(owner.headers, "agents_update", {
      agentId: privateId, purpose: "  Offline purpose ", statusText: " Waiting for host ",
    }));
    expectText(offline, "Offline purpose", "Waiting for host");
    assert.equal(offline.status, "unavailable");
    await waitForMetadata(watching.client, privateTx.sessionId, "Offline purpose", "Waiting for host");
    expectText(agentOf(await callAs(owner.headers, "agents_get", { agentId: privateId })), "Offline purpose", "Waiting for host");
    const ownerList = agentsOf(await callAs(owner.headers, "agents_list"));
    assert.deepEqual(new Set(ownerList.map(agent => agent.id)), new Set([agentId, listedId, created.id, privateId]));
    expectText(ownerList.find(agent => agent.id === privateId)!, "Offline purpose", "Waiting for host");
    expectError(await callAs(owner.headers, "agents_update", { agentId: privateId, purpose: "Must not apply", name: "Offline rename" }), "agentUnavailable");
    expectText(agentOf(await callAs(owner.headers, "agents_get", { agentId: privateId })), "Offline purpose", "Waiting for host");

    for (const [headers, visibleId] of [[getHeaders, agentId], [listHeaders, listedId], [createHeaders, created.id]] as const) {
      const visible = agentOf(await callAs(headers, "agents_get", { agentId: visibleId }));
      assert.equal(visible.id, visibleId);
      assert.equal(visible.status, "unavailable");
      assert.deepEqual(agentsOf(await callAs(headers, "agents_list")).map(agent => agent.id), [visibleId]);
      expectText(agentOf(await callAs(headers, "agents_update", { agentId: visibleId, purpose: "Cached owned edit", statusText: null })), "Cached owned edit");
      expectError(await callAs(headers, "agents_get", { agentId: privateId }), "unknownAgent");
      expectError(await callAs(headers, "agents_update", { agentId: privateId, purpose: "Cannot cross ownership" }), "unknownAgent");
    }
    assert.deepEqual(agentsOf(await callAs(unseenHeaders, "agents_list")), [], "owner-wide index and other principals' cache never grant access");
    expectError(await callAs(unseenHeaders, "agents_get", { agentId }), "unknownAgent");
    expectError(await callAs(unseenHeaders, "agents_update", { agentId, statusText: "Still unauthorized" }), "unknownAgent");
    expectText(agentOf(await callAs(owner.headers, "agents_get", { agentId: privateId })), "Offline purpose", "Waiting for host");
    expectText(agentOf(await callAs(owner.headers, "agents_update", { agentId: privateId, purpose: null, statusText: null })));
    expectText(agentsOf(await callAs(owner.headers, "agents_list")).find(agent => agent.id === privateId)!);
    assert.equal(old.calls.length, offlineCalls, "offline metadata operations never forward to a daemon");
  });
}
