import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test, type TestContext } from "node:test";
import { ASSISTANT_METHOD, ELICITATION_HISTORY_METHOD, PROJECTS_METHOD, cloudProvidersSnapshotSchema, type CloudProvidersSnapshot, type ClientRecord } from "@axo/protocol";
import type { AtxfRead, SessionBinding } from "../src/session-store";
import { cloudHostId } from "../src/cloud-host";
import type { Peer } from "../testing/client";
import { connectClient, connectHost, FakeTranscript, pairHost, userMessage } from "./account-support";
import { harness, signIn, type AccountSession, type Harness } from "./harness";
import { objectRows } from "./storage";
import { AgentsCreateOutputSchema, AgentsPromptOutputSchema, AgentsSubmissionOutputSchema, AgentsHistoryOutputSchema, AgentsCancelOutputSchema } from "../../../mcp/managed-agents/schema/draft/schema";

const API_KEY = "test-anthropic-cloud-e2e-private-key";
type Wire = Record<string, any>;
type Ref = { hostId: string; sessionId: string };
const event = (type: string, fields: Wire = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
const start = () => event("message_start", { message: { usage: { input_tokens: 12, output_tokens: 0 } } });
const end = (tools = false) => event("message_delta", { delta: { stop_reason: tools ? "tool_use" : "end_turn" }, usage: { output_tokens: 8 } }) + event("message_stop");
function block(index: number, kind: "text" | "thinking", text: string) {
  return event("content_block_start", { index, content_block: { type: kind, [kind]: "" } })
    + event("content_block_delta", { index, delta: { type: `${kind}_delta`, [kind]: text } })
    + (kind === "thinking" ? event("content_block_delta", { index, delta: { type: "signature_delta", signature: "signed-thinking" } }) : "")
    + event("content_block_stop", { index });
}
function tool(index: number, name: string, args: Wire = {}) {
  return event("content_block_start", { index, content_block: { type: "tool_use", id: `call_${name}`, name, input: {} } })
    + event("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(args) } })
    + event("content_block_stop", { index });
}
const answer = (text: string) => start() + block(0, "text", text) + end();

/** The Worker uses its real fetch and SSE adapter, not a substituted runtime/provider. */
class Anthropic {
  readonly requests: Array<{ headers: Headers; body: Wire }> = [];
  readonly replies: Array<string | Response> = [];
  async handle(request: Request): Promise<Response | undefined> {
    if (request.url === "https://api.anthropic.com/v1/models") return Response.json({ data:
      ["claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-4-5"].map(id => ({ id, display_name: id })) });
    if (request.url !== "https://api.anthropic.com/v1/messages") return undefined;
    assert.equal(request.method, "POST");
    this.requests.push({ headers: request.headers, body: await request.json() as Wire });
    const reply = this.replies.shift();
    assert.notEqual(reply, undefined, "unexpected extra provider invocation");
    return typeof reply === "string" ? new Response(reply, { headers: { "Content-Type": "text/event-stream" } }) : reply;
  }
  stream(initial: string) {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let closed = false;
    const encoder = new TextEncoder();
    this.replies.push(new Response(new ReadableStream<Uint8Array>({
      start(c) { controller = c; c.enqueue(encoder.encode(initial)); },
      cancel() { closed = true; },
    }), { headers: { "Content-Type": "text/event-stream" } }));
    return {
      send(value: string) { if (!closed) controller.enqueue(encoder.encode(value)); },
      finish(value = end()) { if (!closed) { closed = true; controller.enqueue(encoder.encode(value)); controller.close(); } },
    };
  }
  /** A real response body held mid-turn, so ordering is tested without timing sleeps. */
  hold(text = "Working") {
    const stream = this.stream(start() + block(0, "text", text));
    return () => stream.finish();
  }
}

async function call<T = Wire>(peer: Peer, method: string, params: unknown): Promise<T> {
  const reply = await peer.call(method, params);
  assert.ok("result" in reply, `${method}: ${JSON.stringify(reply)}`);
  return reply.result as T;
}
function command(peer: Peer, hostId: string, method: string, params: Wire = {}) {
  return peer.call("axo.client.command", { hostId, method: `axo.remote.${method}`, params: { target: { hostId, hostGeneration: hostId }, ...params } });
}
async function remote(peer: Peer, hostId: string, method: string, params: Wire = {}): Promise<Wire> {
  const reply = await command(peer, hostId, method, params);
  assert.ok("result" in reply, `${method}: ${JSON.stringify(reply)}`);
  return reply.result as Wire;
}
function error(reply: Awaited<ReturnType<Peer["call"]>>, code: number) {
  assert.ok("error" in reply, JSON.stringify(reply));
  assert.equal(reply.error.code, code, JSON.stringify(reply));
}
async function eventually<T>(read: () => Promise<T>, matches: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 8_000;
  let value: T;
  do {
    value = await read();
    if (matches(value)) return value;
    await new Promise(resolve => setTimeout(resolve, 20));
  } while (Date.now() < deadline);
  assert.fail(`condition not reached: ${JSON.stringify(value)}`);
}
async function notification(client: Peer, method: string): Promise<Wire> {
  for (;;) {
    const received = await client.next();
    const match = ((Array.isArray(received) ? received : [received]) as Wire[]).find(frame => frame.method === method);
    if (match) return match.params;
  }
}
async function status(client: Peer, ref: Ref): Promise<string | null> {
  const index = await call(client, "axo.client.refresh", {});
  return index.sessions.find((row: Wire) => row.hostId === ref.hostId && row.sessionId === ref.sessionId)?.status ?? null;
}
async function connectProvider(h: Harness, session: AccountSession, apiKey = API_KEY) {
  const response = await fetch(new URL("api/v1/account/providers", h.url), {
    method: "POST", headers: { ...session.headers, "Content-Type": "application/json" },
    body: JSON.stringify({ op: "connectApiKey", provider: "anthropic", apiKey }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  return cloudProvidersSnapshotSchema.parse(await response.json());
}
function connectedAnthropicAccount(snapshot: CloudProvidersSnapshot) {
  const accounts = snapshot.providers.find(provider => provider.id === "anthropic")?.accounts.filter(account => account.connected) ?? [];
  assert.equal(accounts.length, 1, "test setup must identify one explicit connected Anthropic account");
  return accounts[0]!;
}
async function fixture(t: TestContext, connected = true) {
  const provider = new Anthropic();
  const h = await harness({ outbound: request => provider.handle(request) });
  t.after(() => h.close());
  const session = await signIn(h);
  const { client, hello } = await connectClient(h, session);
  t.after(() => client.close());
  const hostId = await cloudHostId(session.accountId);
  const providerAccount = connected ? connectedAnthropicAccount(await connectProvider(h, session)) : null;
  const providerIdentity = providerAccount ? `anthropic:${providerAccount.accountId}` : null;
  const create = async (name = "Ask Axo") => {
    const result = await remote(client, hostId, "session.create", { name, agent: "pi" });
    return { hostId, sessionId: result.session.sessionId };
  };
  return { h, session, client, hello, hostId, provider, providerAccount, providerIdentity, create };
}
async function records(client: Peer, ref: Ref): Promise<ClientRecord[]> {
  const page = await call(client, "axo.client.session.open", { ...ref, window: { last: 64 } });
  return page.records;
}
const entries = async (client: Peer, ref: Ref): Promise<Wire[]> => (await records(client, ref)).map(record => JSON.parse(record.line));
const messages = async (client: Peer, ref: Ref): Promise<Wire[]> => (await entries(client, ref)).filter(entry => entry.type === "message").map(entry => entry.message);
async function finished(client: Peer, ref: Ref, count = 1) {
  return eventually(() => messages(client, ref), values => values.filter(message => message.role === "assistant" && ["stop", "error", "aborted"].includes(message.stopReason)).length >= count);
}
async function prompt(client: Peer, ref: Ref, text: string, commandId = crypto.randomUUID(), delivery = "followUp") {
  assert.deepEqual(await remote(client, ref.hostId, "session.prompt", { sessionId: ref.sessionId, text, commandId, delivery }), { accepted: true });
  return commandId;
}
async function bind(client: Peer, ref: Ref) {
  const token = crypto.randomUUID();
  assert.deepEqual(await call(client, ASSISTANT_METHOD, { op: "claim", token }), { session: null, claimed: true });
  assert.deepEqual(await call(client, ASSISTANT_METHOD, { op: "bind", token, ...ref }), { session: ref, claimed: false });
}

test("zero physical hosts: stable online cloud UUIDv8, provider-free create/bind, explicit setup error and account-qualified model protocol", async t => {
  const f = await fixture(t, false);
  assert.equal(f.hello.hosts.length, 1);
  const { lastSeenAt, ...cloud } = f.hello.hosts[0] as Wire;
  assert.ok(lastSeenAt);
  assert.deepEqual(cloud, { hostId: f.hostId, hostGeneration: f.hostId, label: "Axo Cloud", hostKind: "cloud", online: true });
  assert.match(f.hostId, /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const list = await fetch(new URL("api/v1/account/hosts", f.h.url), { headers: f.session.headers });
  const hosts = (await list.json() as Wire).hosts;
  assert.equal(hosts.length, 1);
  assert.equal(hosts[0].status, "online");
  assert.equal(hosts[0].stale, false);
  const ref = await f.create();
  await bind(f.client, ref);
  const indexed = await call(f.client, "axo.client.refresh", {});
  assert.equal(indexed.sessions.find((row: Wire) => row.sessionId === ref.sessionId).metadata.pi.model, null);
  assert.deepEqual(await remote(f.client, f.hostId, "session.models", { sessionId: ref.sessionId }), { models: [{
    provider: "axo-auto", id: "automodel", name: "Auto", providerLabel: "Auto · Fallback Policy",
    thinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh"],
  }] });
  error(await command(f.client, f.hostId, "session.prompt", { sessionId: ref.sessionId, text: "Hello", commandId: crypto.randomUUID() }), -32010);
  assert.equal((await messages(f.client, ref)).length, 0, "missing provider does not consume the prompt");
  assert.equal(f.provider.requests.length, 0);
  error(await command(f.client, f.hostId, "session.model.set", { sessionId: ref.sessionId, model: { provider: "anthropic", id: "claude-sonnet-4-6" } }), -32010);
  const account = connectedAnthropicAccount(await connectProvider(f.h, f.session));
  const providerIdentity = `anthropic:${account.accountId}`;
  const models = await remote(f.client, f.hostId, "session.models", { sessionId: ref.sessionId });
  assert.equal(models.models[0].provider, "axo-auto");
  assert.ok(models.models.some((model: Wire) => model.provider === providerIdentity && model.id === "claude-sonnet-4-6"));
  assert.ok(!models.models.some((model: Wire) => model.provider === "anthropic"));
  assert.deepEqual(await remote(f.client, f.hostId, "session.model.set", { sessionId: ref.sessionId, model: { provider: providerIdentity, id: "claude-sonnet-4-6" }, thinkingLevel: "high" }), { saved: true });
  f.client.close();
  await f.h.restart();
  const { client, hello } = await connectClient(f.h, f.session); t.after(() => client.close());
  assert.equal(hello.hosts[0]?.hostId, f.hostId);
  assert.deepEqual(await call(client, ASSISTANT_METHOD, { op: "get" }), { session: ref, claimed: false });
});

test("real Worker SSE buffers until physical completion, publishes thinking/text/account tools, persists native records, and deduplicates across restart", async t => {
  const f = await fixture(t);
  const ref = await f.create();
  await bind(f.client, ref);
  await remote(f.client, f.hostId, "session.model.set", { sessionId: ref.sessionId, model: { provider: f.providerIdentity!, id: "claude-sonnet-4-6" }, thinkingLevel: "high" });
  const firstStream = f.provider.stream(start() + block(0, "thinking", "Inspect the account") + block(1, "text", "Checking your hosts"));
  const finalStream = f.provider.stream(start() + block(0, "text", "Axo Cloud is online; no Macs are connected."));
  t.after(() => { firstStream.finish(end(true)); finalStream.finish(); });
  await records(f.client, ref);
  const notifications: Wire[] = [];
  const listen = (async () => {
    for (;;) {
      const received = await f.client.next();
      for (const frame of (Array.isArray(received) ? received : [received]) as Wire[]) {
        notifications.push(frame);
        if (frame.method === "axo.client.session.records") f.client.send({ jsonrpc: "2.0", method: "axo.client.session.ack", params: { sessionId: ref.sessionId, cursor: frame.params.records.at(-1).cursor } });
        const finalRecord = notifications.some(n => n.method === "axo.client.session.records" && n.params.records.some((record: Wire) =>
          JSON.parse(record.line).message?.content?.some((part: Wire) => part.text?.includes("Axo Cloud is online"))));
        const cleared = notifications.some(n => n.method === "axo.client.session.progress" && n.params.slot === "message" && n.params.snapshot === null);
        if (finalRecord && cleared) return;
      }
    }
  })();
  void listen.catch(() => {}); // The normal await below reports failures; cleanup may close the peer first.
  // Committing a buffered completion clears its progress slot before the notice timer
  // may flush. Observe the actual publication in either progress or pushed durable records.
  const saw = (matches: (part: Wire) => boolean) => notifications.some(n =>
    n.params?.snapshot?.message?.content?.some(matches) || n.method === "axo.client.session.records"
      && n.params.records.some((record: Wire) => JSON.parse(record.line).message?.content?.some(matches)));
  // Duplicate requests race provider discovery and transcript acceptance on the same DO.
  const commandId = crypto.randomUUID();
  await Promise.all([1, 2].map(() => prompt(f.client, ref, "Which hosts and projects are available?", commandId)));
  await eventually(async () => f.provider.requests.length, count => count === 1);
  assert.equal(saw(part => part.type === "thinking"), false, "incomplete physical responses stay buffered");
  firstStream.send(tool(2, "hosts_list") + tool(3, "projects_list"));
  firstStream.finish(end(true));
  await eventually(async () => saw(part => part.type === "thinking"), Boolean);
  await eventually(async () => saw(part => part.type === "toolCall" && part.name === "projects_list"), Boolean);
  await eventually(async () => f.provider.requests.length, count => count === 2);
  assert.equal(saw(part => part.text?.includes("Axo Cloud is online")), false, "the tool follow-up also stays buffered until completion");
  finalStream.finish();
  await eventually(async () => saw(part => part.text?.includes("Axo Cloud is online")), Boolean);
  await listen;
  const saved = await finished(f.client, ref);
  assert.deepEqual(saved.map(message => message.role), ["user", "assistant", "toolResult", "toolResult", "assistant"]);
  assert.equal(saved[1].content.find((part: Wire) => part.type === "thinking").thinking, "Inspect the account");
  assert.equal(saved[1].content.find((part: Wire) => part.type === "thinking").thinkingSignature, "signed-thinking");
  assert.deepEqual(saved.slice(2, 4).map(message => [message.toolName, message.isError]), [["hosts_list", false], ["projects_list", false]]);
  assert.match(saved[2].content[0].text, /Axo Cloud/);
  assert.equal(saved[4].stopReason, "stop");
  assert.equal(saved[4].api, "axo-cloud");
  for (const message of [saved[1], saved[4]]) {
    assert.equal(message.provider, "anthropic", "transcripts retain the physical provider, not the selection encoding");
    assert.equal(message.accountId, f.providerAccount!.accountId);
    assert.equal(message.model, "claude-sonnet-4-6");
  }
  assert.equal(saved[4].usage.input, 12);
  const live = notifications.filter(n => n.method === "axo.client.session.progress");
  assert.ok(live.some(n => n.params.slot === "message" && n.params.snapshot === null));
  assert.deepEqual((await call(f.client, "axo.client.session.open", ref)).progress, [], "durable completions leave no stale progress preview");
  assert.ok(saw(part => part.type === "toolCall" && part.name === "hosts_list"));
  assert.ok(saw(part => part.type === "toolCall" && part.name === "projects_list"));
  assert.equal(f.provider.requests.length, 2);
  const first = f.provider.requests[0]!;
  assert.equal(first.headers.get("x-api-key"), API_KEY);
  assert.equal(first.body.stream, true);
  assert.equal(first.body.model, "claude-sonnet-4-6");
  assert.equal(first.body.thinking.type, "adaptive");
  assert.ok(first.body.tools.some((tool: Wire) => tool.name === "hosts_list"));
  const replay = f.provider.requests[1]!.body.messages;
  assert.ok(replay.some((message: Wire) => message.content.some((part: Wire) => part.type === "tool_result" && part.tool_use_id === "call_hosts_list")));
  assert.ok(!JSON.stringify(saved).includes(API_KEY));
  await prompt(f.client, ref, "Which hosts and projects are available?", commandId);
  assert.deepEqual(await messages(f.client, ref), saved);
  f.client.close();
  await f.h.restart();
  const { client } = await connectClient(f.h, f.session); t.after(() => client.close());
  await prompt(client, ref, "Which hosts and projects are available?", commandId);
  assert.deepEqual(await messages(client, ref), saved);
  assert.equal(f.provider.requests.length, 2);
  error(await command(client, f.hostId, "session.prompt", { sessionId: ref.sessionId, text: "Different payload", commandId }), -32602);
});

test("followUp waits, steer joins the current turn, and model changes are rejected while working then used on the next turn", async t => {
  const f = await fixture(t);
  const ref = await f.create();
  const finish = f.provider.hold(); t.after(finish);
  f.provider.replies.push(answer("Steering incorporated"), answer("Follow-up answered"), answer("Switched model"));
  await prompt(f.client, ref, "Start");
  await eventually(async () => f.provider.requests.length, count => count === 1);
  error(await command(f.client, f.hostId, "session.model.set", { sessionId: ref.sessionId, model: { provider: f.providerIdentity!, id: "claude-haiku-4-5" } }), -32009);
  await prompt(f.client, ref, "Later", crypto.randomUUID(), "followUp");
  await prompt(f.client, ref, "Change direction", crypto.randomUUID(), "steer");
  assert.equal(f.provider.requests.length, 1);
  finish();
  const saved = await finished(f.client, ref, 3);
  assert.deepEqual(saved.filter(message => message.role === "user").map(message => message.content[0].text), ["Start", "Change direction", "Later"]);
  assert.equal(f.provider.requests.length, 3);
  assert.ok(JSON.stringify(f.provider.requests[1]!.body.messages).includes("Change direction"));
  assert.ok(!JSON.stringify(f.provider.requests[1]!.body.messages).includes("Later"));
  const changed = await eventually(() => command(f.client, f.hostId, "session.model.set", { sessionId: ref.sessionId, model: { provider: f.providerIdentity!, id: "claude-haiku-4-5" }, thinkingLevel: "off" }), reply => "result" in reply);
  assert.ok("result" in changed);
  await prompt(f.client, ref, "Use the new model");
  await finished(f.client, ref, 4);
  assert.equal(f.provider.requests[3]!.body.model, "claude-haiku-4-5");
  assert.equal(f.provider.requests[3]!.body.thinking, undefined);
  const changes = await entries(f.client, ref);
  assert.ok(changes.some(entry => entry.type === "model_change" && entry.modelId === "claude-haiku-4-5"));
  assert.ok(changes.some(entry => entry.type === "thinking_level_change" && entry.thinkingLevel === "off"));
});

test("stops are scoped to the observed turn, cancel only named queued prompts, and cannot abort another session or its next turn", async t => {
  const f = await fixture(t);
  const ref = await f.create();
  f.provider.replies.push(answer("First done"));
  const old = await prompt(f.client, ref, "Old turn");
  await finished(f.client, ref);
  const oldRecords = await records(f.client, ref);
  const release = f.provider.hold("Current turn"); t.after(release);
  const current = await prompt(f.client, ref, "Current turn");
  await eventually(async () => f.provider.requests.length, count => count === 2);
  const queued = await prompt(f.client, ref, "Cancel this follow-up");
  assert.deepEqual(await remote(f.client, f.hostId, "session.stop", { sessionId: ref.sessionId, commandIds: [old, queued], seen: oldRecords.at(-1)!.id }), { stopped: false });
  const other = await f.create("Unrelated");
  assert.deepEqual(await remote(f.client, f.hostId, "session.stop", { sessionId: other.sessionId, commandIds: [current] }), { stopped: false });
  error(await command(f.client, f.hostId, "session.stop", { sessionId: ref.sessionId }), -32602);
  assert.deepEqual(await remote(f.client, f.hostId, "session.stop", { sessionId: ref.sessionId, commandIds: [current] }), { stopped: true });
  const saved = await finished(f.client, ref, 2);
  assert.equal(saved.at(-1)!.stopReason, "aborted");
  assert.ok(!saved.some(message => message.role === "user" && message.content[0].text === "Cancel this follow-up"));
  assert.ok((await entries(f.client, ref)).some(entry => entry.customType === "axo.command.cancelled" && entry.data.commandId === queued));
  assert.equal(f.provider.requests.length, 2);
  release();
  const next = f.provider.hold("New turn"); t.after(next);
  const nextId = await prompt(f.client, ref, "New turn");
  await eventually(async () => f.provider.requests.length, count => count === 3);
  assert.deepEqual(await remote(f.client, f.hostId, "session.stop", { sessionId: ref.sessionId, commandIds: [current] }), { stopped: false });
  const running = await records(f.client, ref);
  const user = running.find(record => { const entry = JSON.parse(record.line); return entry.message?.role === "user" && entry.message.content[0].text === "New turn"; });
  assert.ok(user);
  assert.deepEqual(await remote(f.client, f.hostId, "session.stop", { sessionId: ref.sessionId, turnId: user.id }), { stopped: true });
  await finished(f.client, ref, 3);
  assert.notEqual(nextId, current);
});

test("account cloud IDs, provider credentials, assistant bindings, session reads and command keys are tenant isolated", async t => {
  const f = await fixture(t);
  const ref = await f.create(); await bind(f.client, ref);
  const b = await signIn(f.h);
  const { client, hello } = await connectClient(f.h, b); t.after(() => client.close());
  const hostId = await cloudHostId(b.accountId);
  assert.notEqual(hostId, f.hostId);
  assert.equal(hello.hosts.length, 1);
  assert.equal(hello.hosts[0]?.hostId, hostId);
  const foreign = await client.call("axo.client.session.open", ref);
  assert.ok("error" in foreign);
  assert.ok("error" in await command(client, f.hostId, "session.prompt", { sessionId: ref.sessionId, text: "Stolen" }));
  assert.deepEqual(await call(client, ASSISTANT_METHOD, { op: "get" }), { session: null, claimed: false });
  await call(client, ASSISTANT_METHOD, { op: "claim", token: crypto.randomUUID() });
  assert.ok("error" in await client.call(ASSISTANT_METHOD, { op: "bind", token: crypto.randomUUID(), ...ref }));
  const own = (await remote(client, hostId, "session.create")).session;
  error(await command(client, hostId, "session.prompt", { sessionId: own.sessionId, text: "No credentials" }), -32010);
  const keyB = "test-anthropic-tenant-b-private-key";
  await connectProvider(f.h, b, keyB);
  f.provider.replies.push(answer("Account A"), answer("Account B"));
  const sharedId = crypto.randomUUID();
  await prompt(f.client, ref, "A private prompt", sharedId);
  await finished(f.client, ref);
  const refB = { hostId, sessionId: own.sessionId };
  await prompt(client, refB, "B private prompt", sharedId);
  const savedB = await finished(client, refB);
  assert.equal(f.provider.requests[0]!.headers.get("x-api-key"), API_KEY);
  assert.equal(f.provider.requests[1]!.headers.get("x-api-key"), keyB);
  assert.ok(!JSON.stringify(f.provider.requests[1]!.body).includes("A private prompt"));
  assert.ok(!JSON.stringify(savedB).includes("A private prompt"));
  assert.deepEqual(await call(f.client, ASSISTANT_METHOD, { op: "get" }), { session: ref, claimed: false });
});


test("cloud elicitation tool shows a needsAttention card, accepts a human form answer, resumes, and cancels a later card on stop", async t => {
  const f = await fixture(t);
  const ref = await f.create(); await bind(f.client, ref);
  const form = { mode: "form", title: "Choose environment", message: "Where should I deploy?", timeoutMs: 0,
    requestedSchema: { type: "object", properties: { environment: { type: "string", enum: ["staging", "production"] } }, required: ["environment"] } };
  f.provider.replies.push(start() + tool(0, "elicitation_create", form) + end(true), answer("Approved staging; continuing."));
  await prompt(f.client, ref, "Ask me before continuing");
  const card = await notification(f.client, "axo.elicitation.requested");
  assert.equal(card.hostId, ref.hostId);
  assert.equal(card.elicitation.sessionId, ref.sessionId);
  assert.equal(card.elicitation.kind, "form");
  assert.equal(card.elicitation.askedBy, "agent");
  assert.deepEqual(card.elicitation.form.requestedSchema, form.requestedSchema);
  await eventually(() => status(f.client, ref), value => value === "needsAttention");
  assert.equal(f.provider.requests.length, 1, "the model must wait for the person");
  const response = { hostId: f.hostId, elicitationId: card.elicitation.id, action: "accept" };
  assert.ok("error" in await f.client.call("axo.elicitation.resolve", { ...response, content: { environment: "invalid" } }));
  assert.equal(await status(f.client, ref), "needsAttention", "an invalid answer does not grant approval");
  const content = { environment: "staging" };
  assert.deepEqual(await call(f.client, "axo.elicitation.resolve", { ...response, content }), { resolved: true });
  const resolved = await notification(f.client, "axo.elicitation.resolved");
  assert.deepEqual(resolved, { ...ref, id: card.elicitation.id, action: "accept" }, "form values stay out of broadcasts");
  const saved = await finished(f.client, ref);
  const result = saved.find(message => message.role === "toolResult" && message.toolName === "elicitation_create");
  assert.ok(result);
  assert.deepEqual(JSON.parse(result.content[0].text), { id: card.elicitation.id, action: "accept", content });
  assert.equal(saved.at(-1)!.content[0].text, "Approved staging; continuing.");
  const history = await call(f.client, ELICITATION_HISTORY_METHOD, ref);
  assert.deepEqual(history.entries.find((entry: Wire) => entry.question.id === card.elicitation.id)?.content, content);
  assert.ok(JSON.stringify(f.provider.requests[1]!.body.messages).includes('"environment"'));
  await eventually(() => status(f.client, ref), value => value === "ready");

  f.provider.replies.push(start() + tool(0, "elicitation_create", { message: "Approve another action?", timeoutMs: 0 }) + end(true));
  const commandId = await prompt(f.client, ref, "Ask again, then I will stop");
  const pending = await notification(f.client, "axo.elicitation.requested");
  assert.notEqual(pending.elicitation.id, card.elicitation.id);
  await eventually(() => status(f.client, ref), value => value === "needsAttention");
  assert.deepEqual(await remote(f.client, f.hostId, "session.stop", { sessionId: ref.sessionId, commandIds: [commandId] }), { stopped: true });
  assert.deepEqual(await notification(f.client, "axo.elicitation.resolved"), { ...ref, id: pending.elicitation.id, action: "cancel" });
  assert.equal((await finished(f.client, ref, 2)).at(-1)!.stopReason, "aborted");
  await eventually(() => status(f.client, ref), value => value === "ready");
  assert.ok("error" in await f.client.call("axo.elicitation.resolve", { hostId: f.hostId, elicitationId: pending.elicitation.id, action: "accept" }), "a stopped approval cannot be reused");
  const cancelledHistory = await call(f.client, ELICITATION_HISTORY_METHOD, ref);
  assert.equal(cancelledHistory.entries.find((entry: Wire) => entry.question.id === pending.elicitation.id)?.action, "cancel");
  assert.equal(f.provider.requests.length, 3, "stop does not resume the model after the cancelled question");
  assert.equal(objectRows<{ id: string }>(f.h, "AxoHostDO", "SELECT id FROM pending_elicitations").length, 0, "no stale approval card remains");
});

test("provider failures redact secrets, disconnect rejects before acceptance, and explicit account reselection reuses the unconsumed command", async t => {
  const f = await fixture(t);
  const ref = await f.create();
  f.provider.replies.push(new Response(JSON.stringify({ error: { message: API_KEY } }), { status: 401 }));
  await prompt(f.client, ref, "Provider will reject");
  const failed = await finished(f.client, ref);
  assert.equal(failed.at(-1)!.stopReason, "error");
  assert.equal(failed.at(-1)!.accountId, f.providerAccount!.accountId);
  assert.match(failed.at(-1)!.errorMessage, /HTTP 401/);
  assert.ok(!JSON.stringify(failed).includes(API_KEY));
  const disconnect = await fetch(new URL("api/v1/account/providers", f.h.url), { method: "POST", headers: { ...f.session.headers, "Content-Type": "application/json" }, body: JSON.stringify({ op: "disconnect", provider: "anthropic", accountId: f.providerAccount!.accountId }) });
  assert.equal(disconnect.status, 200);
  const disconnected = cloudProvidersSnapshotSchema.parse(await disconnect.json());
  assert.ok(!disconnected.providers.flatMap(provider => provider.accounts).some(account => account.accountId === f.providerAccount!.accountId && account.connected));
  const commandId = crypto.randomUUID();
  error(await command(f.client, f.hostId, "session.prompt", { sessionId: ref.sessionId, commandId, text: "After reconnect" }), -32010);
  assert.ok(!(await entries(f.client, ref)).some(entry => entry.data?.commandId === commandId), "rejection must not consume the command");
  assert.deepEqual(await messages(f.client, ref), failed);
  assert.equal(f.provider.requests.length, 1, "a disconnected target cannot use old credentials");
  const reconnected = connectedAnthropicAccount(await connectProvider(f.h, f.session));
  assert.notEqual(reconnected.accountId, f.providerAccount!.accountId, "a new connection does not replace a removed account identity");
  const indexed = await call(f.client, "axo.client.refresh", {});
  assert.equal(indexed.sessions.find((row: Wire) => row.sessionId === ref.sessionId).metadata.pi.model.provider, f.providerIdentity);
  await remote(f.client, f.hostId, "session.model.set", { sessionId: ref.sessionId,
    model: { provider: `anthropic:${reconnected.accountId}`, id: "claude-opus-4-6" } });
  f.provider.replies.push(answer("Reconnected"));
  await prompt(f.client, ref, "After reconnect", commandId);
  const saved = await finished(f.client, ref, 2);
  assert.equal(saved.at(-1)!.content[0].text, "Reconnected");
  assert.equal(saved.at(-1)!.accountId, reconnected.accountId);
  assert.equal(f.provider.requests.length, 2);
  await prompt(f.client, ref, "After reconnect", commandId);
  assert.deepEqual(await messages(f.client, ref), saved, "only the accepted command is deduplicated");
  assert.equal(f.provider.requests.length, 2);
  assert.ok(!JSON.stringify(saved).includes(API_KEY));
});

test("restart marks an ambiguous running turn failed without replaying provider/tool work, and the conversation continues", async t => {
  const f = await fixture(t);
  const ref = await f.create(); await bind(f.client, ref);
  f.provider.replies.push(answer("An action may have completed"));
  const commandId = await prompt(f.client, ref, "Do something");
  const saved = await finished(f.client, ref);
  f.client.close();
  // Model the durable state at a crash after its external work and last append, but
  // before clearing the active turn. Recovery must never resubmit that work.
  await f.h.restart(() => {
    objectRows(f.h, "AxoHostDO", `UPDATE cloud_prompts SET state='running' WHERE id='${commandId}'; UPDATE cloud_sessions SET active_prompt='${commandId}' WHERE session_id='${ref.sessionId}'`, true);
  });
  const { client } = await connectClient(f.h, f.session); t.after(() => client.close());
  const recovered = await finished(client, ref, 2);
  assert.deepEqual(recovered.slice(0, saved.length), saved);
  assert.equal(recovered.at(-1)!.stopReason, "error");
  assert.match(recovered.at(-1)!.errorMessage, /restarted|interrupted/i);
  assert.equal(f.provider.requests.length, 1);
  await prompt(client, ref, "Do something", commandId);
  assert.equal(f.provider.requests.length, 1, "retry of interrupted work is acknowledged, never replayed");
  f.provider.replies.push(answer("Continuing safely"));
  await prompt(client, ref, "Continue without repeating the action");
  assert.equal((await finished(client, ref, 3)).at(-1)!.content[0].text, "Continuing safely");
  assert.equal(f.provider.requests.length, 2);
});

for (const op of ["get", "claim"] as const) test(`assistant ${op} migrates a legacy Mac shortcut without altering the Mac session index or transcript`, async t => {
  const f = await fixture(t, false);
  const mac = await pairHost(f.h, f.session);
  const daemon = await connectHost(f.h, f.session, mac);
  const transcript = await FakeTranscript.create(); await transcript.write(userMessage("Keep this Mac history"));
  await call(daemon, "axo.host.sync", { hostId: mac.hostId, hostGeneration: mac.hostGeneration, round: 1, sessions: [transcript.manifestRow()] });
  await call(daemon, "axo.host.session.append", { sessionId: transcript.sessionId, epoch: 1, from: 1, header: transcript.transcript.header, records: transcript.records(1) });
  const oldRef = { hostId: mac.hostId, sessionId: transcript.sessionId };
  const old = await call(f.client, "axo.client.session.open", oldRef);
  const oldIndex = (await call(f.client, "axo.client.refresh", {})).sessions.find((row: Wire) => row.sessionId === transcript.sessionId);
  assert.ok(oldIndex?.metadata);
  daemon.close(); f.client.close();
  // Public binding deliberately no longer accepts Macs. Seed only the pre-Slice2 durable
  // shortcut, using the existing stopped-storage helper; no production escape hatch.
  await f.h.restart(() => { objectRows(f.h, "AxoAccountDirectory", `INSERT OR REPLACE INTO account_assistant(singleton,token,expires,host_id,session_id) VALUES(1,NULL,NULL,'${mac.hostId}','${transcript.sessionId}')`, true); });
  const { client, hello } = await connectClient(f.h, f.session); t.after(() => client.close());
  const token = crypto.randomUUID();
  assert.deepEqual(await call(client, ASSISTANT_METHOD, { op, ...(op === "claim" ? { token } : {}) }), { session: null, claimed: op === "claim" });
  const restored = await call(client, "axo.client.session.open", oldRef);
  assert.deepEqual(restored.records, old.records);
  assert.deepEqual(hello.sessions.find(row => row.sessionId === transcript.sessionId)?.metadata, oldIndex.metadata);
  assert.ok(hello.hosts.some(host => host.hostId === mac.hostId && !host.online));
  const ref = { hostId: f.hostId, sessionId: (await remote(client, f.hostId, "session.create")).session.sessionId };
  if (op === "get") await call(client, ASSISTANT_METHOD, { op: "claim", token });
  assert.deepEqual(await call(client, ASSISTANT_METHOD, { op: "bind", token, ...ref }), { session: ref, claimed: false });
  assert.ok("error" in await client.call(ASSISTANT_METHOD, { op: "bind", token, ...oldRef }));
  const project = { op: "create", id: crypto.randomUUID(), name: "Kept Mac", icon: "orbit", instructions: "", pinned: false, revision: 0, sessions: [oldRef] };
  assert.ok("result" in await client.call(PROJECTS_METHOD, project), "old session is ordinary project-eligible history, not the reserved assistant");
});

test("restart repairs the first cloud release's derived model field without changing selections or history", async t => {
  const f = await fixture(t);
  const ref = await f.create("Keep this conversation");
  const before = await entries(f.client, ref);
  f.client.close();
  await f.h.restart(() => {
    objectRows(f.h, "AxoHostDO", `UPDATE session_index SET metadata_json=json_set(metadata_json,
      '$.pi.model.thinkingLevels',json('["off","high"]')),metadata_version=metadata_version+1 WHERE session_id='${ref.sessionId}'`, true);
  });
  const { client, hello } = await connectClient(f.h, f.session); t.after(() => client.close());
  const restored = hello.sessions.find(row => row.sessionId === ref.sessionId)!;
  assert.equal(restored.metadata.name, "Keep this conversation");
  assert.equal(restored.metadata.pi?.model?.id, "claude-opus-4-6");
  assert.equal((restored.metadata.pi?.model as Wire).thinkingLevels, undefined);
  assert.deepEqual(await entries(client, ref), before);
});

test("account Fleet MCP uses cloud modelId, normalized history and terminal submission/cancel contracts", async t => {
  const f = await fixture(t);
  const fleet = async (name: string, args: Wire): Promise<Wire> => {
    const response = await fetch(new URL("/mcp", f.h.url), { method: "POST",
      headers: { ...f.session.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
    assert.equal(response.status, 200);
    const wire = await response.json() as Wire;
    assert.ok(wire.result && !wire.result.isError, JSON.stringify(wire));
    return wire.result.structuredContent;
  };
  const created = await fleet("agents_create", { idempotencyKey: "fleet-cloud-smoke", harness: "pi",
    workspace: "file://axo_cloud/", name: "Fleet cloud", purpose: "Check the cloud protocol" });
  AgentsCreateOutputSchema.parse(created);
  const agentId = created.agent.id;
  const ref = { hostId: f.hostId, sessionId: agentId.split(":").at(-1) };
  const configured = await fleet("agents_configure", { agentId, provider: f.providerIdentity!, modelId: "claude-haiku-4-5", thinkingLevel: "low" });
  assert.equal(configured.agent.model, `${f.providerIdentity}/claude-haiku-4-5`);
  f.provider.replies.push(answer("Fleet cloud is online."));
  const accepted = await fleet("agents_prompt", { agentId, requestId: crypto.randomUUID(), text: "Check Fleet", delivery: "turn" });
  AgentsPromptOutputSchema.parse(accepted);
  await finished(f.client, ref);
  const completed = await eventually(() => fleet("agents_submission", { agentId, submissionId: accepted.submission.id }), value => value.submission.state === "completed");
  AgentsSubmissionOutputSchema.parse(completed);
  assert.equal(f.provider.requests[0]!.body.model, "claude-haiku-4-5");
  const history = await fleet("agents_history", { agentId, from: "end", limit: 1 });
  AgentsHistoryOutputSchema.parse(history);
  assert.equal(history.items[0].kind, "assistant");
  assert.equal(history.items[0].text, "Fleet cloud is online.");
  assert.ok(history.nextCursor);
  const earlier = await fleet("agents_history", { agentId, cursor: history.nextCursor, limit: 1 });
  assert.equal(earlier.items[0].kind, "user");
  const idle = await fleet("agents_list", { status: ["idle"] });
  assert.ok(idle.agents.some((agent: Wire) => agent.id === agentId));
  f.provider.hold();
  const active = await fleet("agents_prompt", { agentId, requestId: crypto.randomUUID(), text: "Then cancel", delivery: "turn" });
  await eventually(() => Promise.resolve(f.provider.requests.length), count => count === 2);
  const stopped = await fleet("agents_cancel", { agentId });
  AgentsCancelOutputSchema.parse(stopped);
  assert.equal(stopped.stopped, true);
  await finished(f.client, ref, 2);
  const cancelled = await eventually(() => fleet("agents_submission", { agentId, submissionId: active.submission.id }), value => value.submission.state === "cancelled");
  AgentsSubmissionOutputSchema.parse(cancelled);
});

test("structured axoOrigin flows end-to-end onto Axo Cloud pi/3 records for agents_prompt (with and without sender) and OTP supervision while keeping human prompts clean", async t => {
  const f = await fixture(t);
  const fleet = async (name: string, args: Wire): Promise<Wire> => {
    const response = await fetch(new URL("/mcp", f.h.url), {
      method: "POST",
      headers: { ...f.session.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    assert.equal(response.status, 200);
    const wire = await response.json() as Wire;
    assert.ok(wire.result && !wire.result.isError, JSON.stringify(wire));
    return wire.result.structuredContent;
  };

  // Create supervisor Cloud session.
  const created = await fleet("agents_create", {
    idempotencyKey: "cloud-origin-supervisor",
    harness: "pi",
    workspace: "file://axo_cloud/",
    name: "Cloud Inbox",
  });
  const agentId = created.agent.id as string;
  const ref: Ref = { hostId: f.hostId, sessionId: agentId.split(":").at(-1)! };

  // 1. Human composer prompt (`axo.remote.session.prompt`): NO axoOrigin.
  f.provider.replies.push(answer("Human prompt acknowledged."));
  await prompt(f.client, ref, "Hello from human composer");
  await finished(f.client, ref, 1);

  // 2. External MCP `agents_prompt` WITHOUT sender: clean prose + `axoOrigin: { kind: "agent" }`.
  f.provider.replies.push(answer("Noted anonymous agent prompt."));
  await fleet("agents_prompt", {
    agentId,
    requestId: crypto.randomUUID(),
    text: "Acknowledged — Clankmail Coordinator standing by.",
    delivery: "followUp",
  });
  await finished(f.client, ref, 2);

  // 3. External MCP `agents_prompt` WITH sender: clean prose + `axoOrigin: { kind: "agent", sender }`.
  const senderId = `axo_cloud:${crypto.randomUUID()}`;
  f.provider.replies.push(answer("Checking Stripe payment."));
  await fleet("agents_prompt", {
    agentId,
    requestId: crypto.randomUUID(),
    text: "Please inspect the Stripe payment event.",
    delivery: "followUp",
    sender: { id: senderId, name: "Ask Axo", emoji: "🦊" },
  });
  await finished(f.client, ref, 3);
  // Ephemeral LLM request includes sender attribution without polluting the stored transcript.
  const thirdRequestJson = JSON.stringify(f.provider.requests[2]!.body.messages);
  assert.ok(thirdRequestJson.includes(`[From agent: 🦊 Ask Axo (${senderId})]`));

  // 4. OTP supervision wakeup from a Cloud worker: `axoOrigin: { kind: "supervision", event: "completed", ... }`.
  const worker = await fleet("agents_create", {
    idempotencyKey: "cloud-origin-worker",
    harness: "pi",
    workspace: "file://axo_cloud/",
    name: "API Worker",
    emoji: "🧪",
    supervisor: agentId,
  });
  const workerId = worker.agent.id as string;
  const workerRef: Ref = { hostId: f.hostId, sessionId: workerId.split(":").at(-1)! };
  f.provider.replies.push(answer("All 42 tests passed."));
  f.provider.replies.push(answer("Worker completion received."));
  await fleet("agents_prompt", {
    agentId: workerId,
    requestId: crypto.randomUUID(),
    text: "Run the API test suite.",
    delivery: "turn",
  });
  await finished(f.client, workerRef, 1);
  await finished(f.client, ref, 4);

  // Read back durable `pi/3` ClientRecords and verify every user entry's text + structured `axoOrigin`.
  const allEntries = await entries(f.client, ref);
  const userEntries = allEntries.filter(e => e.type === "message" && e.message?.role === "user");
  assert.equal(userEntries.length, 4);

  // Turn 1: Human composer -> no `axoOrigin`.
  assert.equal(userEntries[0]!.message.content[0].text, "Hello from human composer");
  assert.equal(userEntries[0]!.axoOrigin, undefined);

  // Turn 2: Anonymous `agents_prompt` -> clean prose, no `[From agent]` prefix hack, structured `axoOrigin`.
  assert.equal(userEntries[1]!.message.content[0].text, "Acknowledged — Clankmail Coordinator standing by.");
  assert.deepEqual(userEntries[1]!.axoOrigin, { kind: "agent" });

  // Turn 3: Attributed `agents_prompt` -> clean prose, no `[From agent: ...]` prefix hack, structured `axoOrigin.sender`.
  assert.equal(userEntries[2]!.message.content[0].text, "Please inspect the Stripe payment event.");
  assert.deepEqual(userEntries[2]!.axoOrigin, {
    kind: "agent",
    sender: { id: senderId, name: "Ask Axo", emoji: "🦊" },
  });

  // Turn 4: OTP supervision completion -> structured `axoOrigin` with worker metadata and snippet.
  assert.equal(userEntries[3]!.axoOrigin?.kind, "supervision");
  assert.equal(userEntries[3]!.axoOrigin?.event, "completed");
  assert.equal(userEntries[3]!.axoOrigin?.workerId, workerId);
  assert.equal(userEntries[3]!.axoOrigin?.workerName, "API Worker");
  assert.equal(userEntries[3]!.axoOrigin?.workerEmoji, "🧪");
  assert.ok(typeof userEntries[3]!.axoOrigin?.supervisionId === "string" && userEntries[3]!.axoOrigin.supervisionId.length > 0);
  assert.equal(userEntries[3]!.axoOrigin?.reason, "All 42 tests passed.");

  // Verify ATXF translation also succeeded cleanly with additive `axoOrigin` fields intact in `native`.
  const sessionNs = (await f.h.mf.getDurableObjectNamespace("TEST_SESSION_HISTORY")) as unknown as {
    idFromName(name: string): unknown;
    get(id: unknown): { atxf(binding: SessionBinding, from?: number, limit?: number): Promise<AtxfRead> };
  };
  const binding: SessionBinding = { accountId: f.session.accountId, hostId: ref.hostId, sessionId: ref.sessionId };
  const sessionStub = sessionNs.get(sessionNs.idFromName(`${binding.accountId}:${binding.hostId}:${binding.sessionId}`));
  const atxf = await eventually(async () => {
    const raw = await sessionStub.atxf(binding, 1, 64);
    const copy = JSON.parse(JSON.stringify(raw)) as AtxfRead;
    (raw as Partial<Disposable> | undefined)?.[Symbol.dispose]?.();
    return copy;
  }, read => read.error !== null || (read.count > 0 && read.through >= read.count));
  assert.equal(atxf.error, null);
  assert.ok(atxf.records.length >= 4);
  const atxfOrigins = atxf.records
    .flatMap(record => ((record.native as { records?: Wire[] } | undefined)?.records ?? []))
    .map(entry => entry.axoOrigin)
    .filter((origin): origin is Wire => origin !== undefined);
  assert.equal(atxfOrigins.length, 3);
  assert.deepEqual(atxfOrigins[0], { kind: "agent" });
  assert.deepEqual(atxfOrigins[1], { kind: "agent", sender: { id: senderId, name: "Ask Axo", emoji: "🦊" } });
  assert.equal(atxfOrigins[2]?.kind, "supervision");
});

test("cloud file uploads e2e: multimodal hydration, steering, deleted asset degrade, cross-account isolation, and clamped app_assets tools", async t => {
  const f = await fixture(t);
  const ref = await f.create("Files");

  async function uploadAsset(session: AccountSession, name: string, mimeType: string, bytes: Uint8Array) {
    const hex = createHash("sha256").update(bytes).digest("hex");
    const response = await fetch(new URL(`api/v1/account/assets/${hex}`, f.h.url), {
      method: "PUT",
      headers: { ...session.headers, "Content-Type": mimeType, "X-Axo-Asset-Name": name },
      body: bytes as BodyInit,
    });
    assert.equal(response.status, 201, await response.clone().text());
    const stored = await response.json() as { asset: string; name: string; mimeType: string; size: number; version: number };
    return {
      attachment: { asset: stored.asset, name: stored.name, mimeType: stored.mimeType, size: stored.size },
      hex,
      version: stored.version,
    };
  }

  const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
  const pdfBytes = new TextEncoder().encode("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n");
  const bigTextBytes = new TextEncoder().encode("line-of-text\n".repeat(8000)); // ~104 KiB (> 64 KiB tool output cap)
  const steerPngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 9, 8, 7, 6]);

  const photo = await uploadAsset(f.session, "diagram.png", "image/png", pngBytes);
  const pdf = await uploadAsset(f.session, "spec.pdf", "application/pdf", pdfBytes);
  const bigText = await uploadAsset(f.session, "log.txt", "text/plain", bigTextBytes);
  const steerPhoto = await uploadAsset(f.session, "followup.png", "image/png", steerPngBytes);

  // Cross-account isolation: another account's uploaded asset MUST fail closed with -32010.
  const otherSession = await signIn(f.h, "other-account@example.test");
  const strangerAsset = await uploadAsset(otherSession, "secret.png", "image/png", new Uint8Array([137, 80, 78, 71, 99, 99]));
  error(await command(f.client, f.hostId, "session.prompt", {
    sessionId: ref.sessionId,
    text: "steal this",
    commandId: crypto.randomUUID(),
    attachments: [strangerAsset.attachment],
  }), -32010);
  assert.equal(f.provider.requests.length, 0);

  // Round 1: provider invokes app_assets_read (no length -> clamped!) and app_assets_save.
  // Hold round 1 so we can steer with a newly uploaded image mid-turn.
  const round1 = f.provider.stream(
    start()
    + tool(0, "app_assets_read", { asset: bigText.attachment.asset, as: "text" })
    + tool(1, "app_assets_save", { name: "summary.txt", mimeType: "text/plain", text: "All done." }),
  );
  t.after(() => round1.finish(end(true)));
  f.provider.replies.push(answer("Inspected image, PDF, steered image, and saved summary."));

  const cmd1 = crypto.randomUUID();
  assert.deepEqual(await remote(f.client, f.hostId, "session.prompt", {
    sessionId: ref.sessionId,
    text: "Review these files",
    commandId: cmd1,
    attachments: [photo.attachment, pdf.attachment, bigText.attachment],
  }), { accepted: true });

  await eventually(() => Promise.resolve(f.provider.requests.length), n => n >= 1);

  // Verify system prompt explains attached files & app_assets_* tools, and files_upload_prepare is hidden.
  const req1 = f.provider.requests[0]!;
  const systemText = JSON.stringify(req1.body.system);
  assert.match(systemText, /app_assets_read/);
  assert.match(systemText, /app_assets_save/);
  assert.equal((req1.body.tools as Wire[]).some(t => t.name === "files_upload_prepare"), false);

  // Verify outbound Anthropic request hydrated PNG image + PDF document + canonical text.
  const req1UserContent = req1.body.messages[0].content as Wire[];
  assert.equal(req1UserContent[0]!.type, "text");
  assert.match(req1UserContent[0]!.text, /\[Attached image: diagram\.png at axo:\/\/assets\//);
  assert.match(req1UserContent[0]!.text, /\[Attached file: spec\.pdf \(application\/pdf,/);
  assert.match(req1UserContent[0]!.text, /\[Attached file: log\.txt \(text\/plain,/);
  assert.deepEqual(req1UserContent[1], {
    type: "image",
    source: { type: "base64", media_type: "image/png", data: Buffer.from(pngBytes).toString("base64") },
  });
  assert.deepEqual(req1UserContent[2], {
    type: "document",
    source: { type: "base64", media_type: "application/pdf", data: Buffer.from(pdfBytes).toString("base64") },
    title: "spec.pdf",
  });

  // Steer mid-turn with an empty-text image-only prompt!
  const steerCmd = crypto.randomUUID();
  assert.deepEqual(await remote(f.client, f.hostId, "session.prompt", {
    sessionId: ref.sessionId,
    text: "",
    commandId: steerCmd,
    delivery: "steer",
    attachments: [steerPhoto.attachment],
  }), { accepted: true });

  // Finish round 1 so tools run and steering injects before round 2.
  round1.finish(end(true));
  await finished(f.client, ref, 1);
  assert.equal(f.provider.requests.length, 2);

  // Verify round 2 received valid un-truncated JSON tool results AND the hydrated steered image!
  const req2Messages = f.provider.requests[1]!.body.messages as Wire[];
  const toolAndSteer = req2Messages.at(-1)!;
  assert.equal(toolAndSteer.role, "user");
  const blocks = toolAndSteer.content as Wire[];
  const readResult = blocks.find(b => b.type === "tool_result" && b.tool_use_id === "call_app_assets_read");
  assert.ok(readResult);
  assert.equal(String(readResult.content).includes("[Tool output truncated]"), false);
  const parsedRead = JSON.parse(readResult.content);
  assert.equal(parsedRead.asset, bigText.attachment.asset);
  assert.equal(parsedRead.eof, false);
  assert.equal(parsedRead.as, "text");
  assert.ok(parsedRead.length > 0 && parsedRead.length <= 32 * 1024);

  const saveResult = blocks.find(b => b.type === "tool_result" && b.tool_use_id === "call_app_assets_save");
  assert.ok(saveResult);
  const parsedSave = JSON.parse(saveResult.content);
  assert.equal(parsedSave.type, "file");
  assert.equal(parsedSave.attachment.name, "summary.txt");
  assert.match(parsedSave.url, /^https:\/\/axo\.leostera\.dev\/api\/v1\/account\/assets\/[0-9a-f]{64}$/);

  const steeredImageBlock = blocks.find(b => b.type === "image");
  assert.deepEqual(steeredImageBlock, {
    type: "image",
    source: { type: "base64", media_type: "image/png", data: Buffer.from(steerPngBytes).toString("base64") },
  });

  // Verify transcript stays lightweight (no inline base64 data) and axo.command.queued carries attachments.
  const allEntries = await entries(f.client, ref);
  const queued1 = allEntries.find(e => e.customType === "axo.command.queued" && e.data?.commandId === cmd1);
  assert.deepEqual(queued1?.data.attachments, [photo.attachment, pdf.attachment, bigText.attachment]);
  const userEntries = allEntries.filter(e => e.type === "message" && e.message?.role === "user");
  assert.equal(userEntries.length, 2);
  assert.equal(JSON.stringify(userEntries).includes(Buffer.from(pngBytes).toString("base64")), false);
  assert.equal(JSON.stringify(userEntries).includes(Buffer.from(pdfBytes).toString("base64")), false);
  assert.deepEqual(userEntries[0]!.message.content[1], {
    type: "image",
    asset: photo.attachment.asset,
    mimeType: "image/png",
    name: "diagram.png",
    size: pngBytes.byteLength,
  });

  // Delete the first PNG asset between turns, then send a follow-up turn -> must degrade gracefully without failing!
  const delRes = await fetch(new URL(`api/v1/account/assets/${photo.hex}/delete`, f.h.url), {
    method: "POST",
    headers: { ...f.session.headers, "Content-Type": "application/json" },
    body: JSON.stringify({ version: photo.version }),
  });
  assert.equal(delRes.status, 200, await delRes.clone().text());

  f.provider.replies.push(answer("Continued gracefully even though diagram.png was deleted."));
  await prompt(f.client, ref, "What next?");
  await finished(f.client, ref, 2);
  assert.equal(f.provider.requests.length, 3);
  const req3FirstUser = f.provider.requests[2]!.body.messages[0].content as Wire[];
  assert.match(req3FirstUser[0]!.text, /Attachment unavailable: diagram\.png.*no longer in the account/);
  assert.equal(req3FirstUser.some(b => b.type === "image"), false, "deleted image is degraded to text marker");
  assert.equal(req3FirstUser.some(b => b.type === "document"), true, "surviving PDF is still hydrated");

  // Provider HTTP 400 on a multimodal payload (e.g. corrupt image or PDF page limit) automatically
  // degrades to text-only markers and retries once so the session is never permanently bricked!
  f.provider.replies.push(
    Response.json({ error: { type: "invalid_request_error", message: "Could not process image" } }, { status: 400 }),
    answer("Recovered cleanly via text-only fallback."),
  );
  await prompt(f.client, ref, "Try again with bad media");
  await finished(f.client, ref, 3);
  assert.equal(f.provider.requests.length, 5, "one 400 attempt + one text-only fallback retry");
  const fallbackMessages = f.provider.requests[4]!.body.messages as Wire[];
  assert.equal(
    fallbackMessages.some(m => Array.isArray(m.content) && m.content.some((b: Wire) => b.type === "image" || b.type === "document")),
    false,
    "fallback retry strips inline media parts",
  );
  assert.match(JSON.stringify(fallbackMessages), /Attachment omitted from inline provider payload/);
});

test("cloud host timers schedule, fire via the durable alarm, and support list/get/cancel through Fleet MCP", async t => {
  const f = await fixture(t);
  const fleet = async (name: string, args: Wire): Promise<Wire> => {
    const response = await fetch(new URL("/mcp", f.h.url), {
      method: "POST",
      headers: { ...f.session.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    assert.equal(response.status, 200);
    const wire = await response.json() as Wire;
    assert.ok(wire.result && !wire.result.isError, JSON.stringify(wire));
    return wire.result.structuredContent;
  };
  const created = await fleet("agents_create", {
    idempotencyKey: "cloud-timer-target",
    harness: "pi",
    workspace: "file://axo_cloud/",
    name: "Timer target",
  });
  const agentId = created.agent.id as string;
  const ref = { hostId: f.hostId, sessionId: agentId.split(":").at(-1)! };
  await fleet("agents_configure", { agentId, provider: f.providerIdentity!, modelId: "claude-haiku-4-5", thinkingLevel: "low" });

  const timer = await fleet("timers_create_after", {
    target: agentId,
    text: "Timer fired through alarm",
    delayMs: 80,
    delivery: "followUp",
    idempotencyKey: "cloud-timer-e2e-1",
    metadata: { label: "E2E timer" },
  });
  assert.ok(timer.timer.id.startsWith("axo_cloud:"));
  assert.equal(timer.timer.target, agentId);
  assert.equal(timer.timer.durable, true);
  assert.equal(timer.timer.text, undefined);

  const listed = await fleet("timers_list", { host: "axo_cloud" });
  assert.ok(listed.timers.some((item: Wire) => item.id === timer.timer.id));
  const fetched = await fleet("timers_get", { timerId: timer.timer.id });
  assert.equal(fetched.timer.id, timer.timer.id);

  const second = await fleet("timers_create_after", {
    target: agentId,
    text: "Never fire this one",
    delayMs: 60_000,
    idempotencyKey: "cloud-timer-e2e-2",
  });
  const cancelled = await fleet("timers_cancel", { timerId: second.timer.id });
  assert.equal(cancelled.cancelled, true);
  const afterCancel = await fleet("timers_list", { host: "axo_cloud" });
  assert.equal(afterCancel.timers.some((item: Wire) => item.id === second.timer.id), false);

  f.provider.replies.push(answer("Timer message received."));
  await finished(f.client, ref, 1);
  const allEntries = await entries(f.client, ref);
  const timerUser = allEntries.find(entry => entry.type === "message" && entry.message?.role === "user" && entry.message?.content?.[0]?.text === "Timer fired through alarm");
  assert.ok(timerUser, JSON.stringify(allEntries));
  const rawTimerId = timer.timer.id.split(":").at(-1);
  assert.deepEqual(timerUser.axoOrigin, { kind: "timer", timerId: rawTimerId, label: "E2E timer" });
  const completed = await eventually(
    () => fleet("timers_get", { timerId: timer.timer.id }),
    value => value.timer.status === "completed",
  );
  assert.equal(completed.timer.firedCount, 1);
});
