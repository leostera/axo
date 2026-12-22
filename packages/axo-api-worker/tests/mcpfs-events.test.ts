import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test, type TestContext } from "node:test";
import { cloudProvidersSnapshotSchema, type ClientRecord } from "@axo/protocol";
import { Keyring } from "../src/auth/keys";
import { cloudHostId } from "../src/cloud-host";
import { createCloudTools } from "../src/mcp/cloud-tools-bridge";
import { McpfsConnection } from "../src/mcpfs/connection";
import {
  boundedJsonExcerpt,
  formatMcpfsEventPrompt,
  matchesMcpfsEvent,
  MCPFS_EVENT_PAYLOAD_EXCERPT_BYTES,
  MCPFS_MAX_AGENT_SUBSCRIPTIONS,
  MCPFS_WEBHOOK_DEDUP_MAX_ROWS,
  MCPFS_WEBHOOK_DEDUP_TTL_MS,
  MCPFS_WEBHOOK_MAX_BYTES,
  McpfsEventDedupStore,
  mcpfsEventRequestId,
  signMcpfsWebhook,
  verifyMcpfsWebhookSignature,
  type McpfsEventEnvelope,
  type McpfsEventWake,
  type McpfsEventWakeOutcome,
} from "../src/mcpfs/events";
import { MCPFS_CALLBACK_URL } from "../src/mcpfs/oauth";
import { MCPFS_FLOW_COOKIE } from "../src/http/mcpfs";
import type { Peer } from "../testing/client";
import { connectClient } from "./account-support";
import { harness, signIn, type AccountSession, type Harness } from "./harness";
import { sqlStorage } from "./sql-storage";

const ACCOUNT = "cdd8b0b9-f50a-42d2-8a9a-1eb58870042e";
const HOST = "2b6fd6d0-393e-4fa8-bc1a-0dc4294ac468";
const SESSION = "a74b2d64-2480-437f-b1c8-ec0da2e54ea2";
const GENERATION = "3ce68fda-2545-4497-9dd6-5a3301aa4171";
const SECRET = "mcpfs-events-test-keyring-secret-at-least-thirty-two-bytes";
const API_KEY = "test-anthropic-mcpfs-events-e2e-key";

type Wire = Record<string, any>;

type FakeToolDef = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  _meta?: Record<string, unknown>;
};

type RegisteredWebhook = {
  id: string;
  externalId: string;
  callbackUrl: string;
  secret: string;
  topics: string[];
  label: string;
  token: string | null;
};

class FakeMcpfsEventsServer {
  readonly origin: string;
  readonly url: string;
  requireAuth = true;
  eventsSupported = true;
  historySupported = true;
  toolsListCalls = 0;
  historyEvents: McpfsEventEnvelope[] = [];
  readonly subscriptionsCreated: RegisteredWebhook[] = [];
  readonly subscriptionsDeleted: Array<{ id: string; token: string | null }> = [];
  tools: FakeToolDef[] = [
    {
      name: "clankmail__list_messages",
      description: "List messages in Clankmail.",
      inputSchema: { type: "object", properties: {} },
      _meta: { mcpfs: { server: "clankmail", url: "https://clankmail.example.test/mcp" } },
    },
  ];
  private readonly clients = new Set<string>();
  private readonly codes = new Map<string, { challenge: string; clientId: string; used: boolean }>();
  private readonly accessTokens = new Set<string>();
  private nextSubNumber = 1;

  constructor(host = "leostera.mcpfs.xyz") {
    this.origin = `https://${host}`;
    this.url = `${this.origin}/mcp`;
  }

  latestWebhook(): RegisteredWebhook | undefined {
    return this.subscriptionsCreated.at(-1);
  }

  approve(authorizeUrl: string): URL {
    const url = new URL(authorizeUrl);
    const challenge = url.searchParams.get("code_challenge");
    const clientId = url.searchParams.get("client_id");
    const redirectUri = url.searchParams.get("redirect_uri");
    const state = url.searchParams.get("state");
    assert.ok(challenge && clientId && redirectUri && state);
    const code = randomBytes(12).toString("hex");
    this.codes.set(code, { challenge, clientId, used: false });
    const back = new URL(redirectUri);
    back.searchParams.set("code", code);
    back.searchParams.set("state", state);
    return back;
  }

  fetcher(): typeof fetch {
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const response = await this.handle(request);
      return response ?? new Response("not found", { status: 404 });
    }) as typeof fetch;
  }

  async handle(request: Request): Promise<Response | undefined> {
    const url = new URL(request.url);
    if (url.origin !== this.origin) return undefined;
    const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json", ...headers },
      });

    if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
      return json({
        resource: this.url,
        authorization_servers: [this.origin],
        bearer_methods_supported: ["header"],
        scopes_supported: ["mcp"],
      });
    }
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return json({
        issuer: this.origin,
        authorization_endpoint: `${this.origin}/oauth/authorize`,
        token_endpoint: `${this.origin}/oauth/token`,
        registration_endpoint: `${this.origin}/oauth/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        scopes_supported: ["mcp"],
      });
    }
    if (url.pathname === "/oauth/register" && request.method === "POST") {
      const body = (await request.json()) as { redirect_uris?: string[] };
      assert.deepEqual(body.redirect_uris, [MCPFS_CALLBACK_URL]);
      const clientId = `mcpfs-evt-client-${randomBytes(4).toString("hex")}`;
      this.clients.add(clientId);
      return json({ ...body, client_id: clientId }, 201);
    }
    if (url.pathname === "/oauth/token" && request.method === "POST") {
      const form = new URLSearchParams(await request.text());
      const entry = this.codes.get(form.get("code") ?? "");
      const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
      if (!entry || entry.used || entry.challenge !== challenge || entry.clientId !== form.get("client_id")) {
        return json({ error: "invalid_grant" }, 400);
      }
      entry.used = true;
      const accessToken = `mcpfs-evt-at-${randomBytes(12).toString("hex")}`;
      this.accessTokens.add(accessToken);
      return json({ access_token: accessToken, token_type: "Bearer", expires_in: 3600 });
    }

    const token = /^Bearer (.+)$/.exec(request.headers.get("Authorization") ?? "")?.[1] ?? null;
    const isAuthed = !this.requireAuth || (token !== null && this.accessTokens.has(token));

    if (url.pathname === "/mcp" && request.method === "POST") {
      if (!isAuthed) {
        return json(
          { error: "unauthorized" },
          401,
          { "WWW-Authenticate": `Bearer resource_metadata="${this.origin}/.well-known/oauth-protected-resource/mcp"` },
        );
      }
      const message = (await request.json()) as { id?: number; method: string };
      if (message.id === undefined) return new Response(null, { status: 202 });
      if (message.method === "initialize") {
        return json(
          { jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "mcpfs", version: "1.0.0" } } },
          200,
          { "Mcp-Session-Id": "mcpfs-events-session" },
        );
      }
      if (message.method === "tools/list") {
        this.toolsListCalls += 1;
        return json({ jsonrpc: "2.0", id: message.id, result: { tools: this.tools } });
      }
      return json({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
    }

    if (url.pathname === "/api/events/subscriptions" && request.method === "POST") {
      if (!isAuthed) return json({ error: "unauthorized" }, 401);
      if (!this.eventsSupported) return json({ error: "not found" }, 404);
      const body = (await request.json()) as {
        externalId: string;
        callbackUrl: string;
        secret: string;
        topics: string[];
        label: string;
      };
      const existing = this.subscriptionsCreated.find((entry) => entry.externalId === body.externalId && entry.callbackUrl === body.callbackUrl);
      const id = existing?.id ?? `esub_${this.nextSubNumber++}`;
      const record: RegisteredWebhook = {
        id,
        externalId: body.externalId,
        callbackUrl: body.callbackUrl,
        secret: body.secret,
        topics: body.topics,
        label: body.label,
        token,
      };
      this.subscriptionsCreated.push(record);
      return json(
        {
          id,
          callbackUrl: body.callbackUrl,
          topics: body.topics,
          filters: {},
          label: body.label,
          active: true,
          lastDeliveredSeq: 0,
          createdAt: new Date().toISOString(),
        },
        201,
      );
    }

    if (url.pathname.startsWith("/api/events/subscriptions/") && request.method === "DELETE") {
      if (!isAuthed) return json({ error: "unauthorized" }, 401);
      if (!this.eventsSupported) return json({ error: "not found" }, 404);
      const id = decodeURIComponent(url.pathname.slice("/api/events/subscriptions/".length));
      this.subscriptionsDeleted.push({ id, token });
      return json({ ok: true, deleted: true });
    }

    if (url.pathname === "/api/events/history" && request.method === "GET") {
      if (!isAuthed) return json({ error: "unauthorized" }, 401);
      if (!this.historySupported) return json({ error: "not found" }, 404);
      const afterSeq = Number(url.searchParams.get("afterSeq") ?? "0");
      const limit = Number(url.searchParams.get("limit") ?? "50");
      const events = this.historyEvents.filter((evt) => evt.seq > afterSeq).slice(0, limit);
      return json({ events });
    }

    return json({ error: "not found" }, 404);
  }
}

function makeEnvelope(overrides: Partial<McpfsEventEnvelope> = {}): McpfsEventEnvelope {
  return {
    version: 1,
    id: `evt_${randomBytes(6).toString("hex")}`,
    seq: 1,
    accountId: ACCOUNT,
    subscriptionId: "esub_1",
    occurredAt: "2026-12-22T20:00:00.000Z",
    topic: "upstream",
    type: "upstream.event",
    server: "clankmail",
    eventType: "message.received",
    resourceUri: "clankmail://inbox/msg_42",
    event: { from: "alice@clank.im", subject: "Build green" },
    ...overrides,
  };
}

async function signedWebhookDelivery(
  webhook: Pick<RegisteredWebhook, "id" | "secret" | "callbackUrl">,
  envelope: McpfsEventEnvelope,
  timestampSec: number,
  options?: { overrideSignature?: string; overrideSubId?: string; overrideEventId?: string; overrideSeq?: string; rawBodyOverride?: string },
) {
  const rawBody = options?.rawBodyOverride ?? JSON.stringify(envelope);
  const timestamp = String(timestampSec);
  const signature = options?.overrideSignature ?? await signMcpfsWebhook(webhook.secret, timestamp, rawBody);
  const hookId = new URL(webhook.callbackUrl).pathname.split("/").at(-1)!;
  return {
    hookId,
    rawBody,
    headers: {
      eventId: options?.overrideEventId ?? envelope.id,
      seq: options?.overrideSeq ?? String(envelope.seq),
      timestamp,
      subscriptionId: options?.overrideSubId ?? webhook.id,
      signature,
    },
  };
}

// ─── Unit Tests: Crypto, Matching, Formatting, Dedup ─────────────────────────

test("HMAC-SHA256 signing & verification, deterministic requestId, and 4 KiB UTF-8 safe excerpt", async () => {
  const secret = "whsec_0123456789abcdef0123456789abcdef0123456789abcdef";
  const ts = "1735000000";
  const body = JSON.stringify({ hello: "world" });
  const sig = await signMcpfsWebhook(secret, ts, body);
  assert.match(sig, /^sha256=[0-9a-f]{64}$/);
  assert.equal(await verifyMcpfsWebhookSignature(secret, ts, body, sig), true);
  assert.equal(await verifyMcpfsWebhookSignature(secret, ts, body, sig.toUpperCase().replace("SHA256=", "sha256=")), true);
  assert.equal(await verifyMcpfsWebhookSignature(secret, ts, body + " ", sig), false);
  assert.equal(await verifyMcpfsWebhookSignature(secret, "1735000001", body, sig), false);
  assert.equal(await verifyMcpfsWebhookSignature("whsec_wrong", ts, body, sig), false);
  assert.equal(await verifyMcpfsWebhookSignature(secret, ts, body, "not-a-sig"), false);

  // Deterministic requestId uses exact mcpfs-evt:<subId>:<eventId> format when within token bounds.
  assert.equal(
    await mcpfsEventRequestId("sub_evt_abc123", "evt_0196xyz"),
    "mcpfs-evt:sub_evt_abc123:evt_0196xyz",
  );
  // Oversized or weird-character event IDs still produce deterministic valid requestIds <= 128 chars.
  const longId = "evt_" + "x".repeat(200) + " with spaces";
  const hashed1 = await mcpfsEventRequestId("sub_evt_abc123", longId);
  const hashed2 = await mcpfsEventRequestId("sub_evt_abc123", longId);
  assert.equal(hashed1, hashed2);
  assert.match(hashed1, /^[A-Za-z0-9_.:-]{8,128}$/);

  // 4 KiB excerpt caps UTF-8 bytes cleanly without splitting multi-byte characters.
  const huge = { note: "🚀".repeat(3000) };
  const excerpt = boundedJsonExcerpt(huge);
  assert.ok(new TextEncoder().encode(excerpt).byteLength <= MCPFS_EVENT_PAYLOAD_EXCERPT_BYTES);
  assert.match(excerpt, /\.\.\. \[truncated\]$/);
  assert.ok(!excerpt.includes("\uFFFD"));

  const env = makeEnvelope();
  const prompt = formatMcpfsEventPrompt(env, { id: "sub_evt_1", label: "inbox watcher" });
  assert.ok(prompt.startsWith("[mcpfs event: upstream/upstream.event (clankmail)]"));
  assert.ok(prompt.includes("label=inbox watcher"));
  assert.ok(prompt.includes("eventType=message.received"));
  assert.ok(prompt.includes("uri=clankmail://inbox/msg_42"));
  assert.ok(prompt.includes("\"subject\": \"Build green\""));
});

test("matchesMcpfsEvent filters by topics, servers, eventTypes (both eventType and type), and uriPrefixes", () => {
  const envelope = makeEnvelope({
    topic: "upstream",
    type: "upstream.event",
    server: "ClankMail",
    eventType: "message.received",
    resourceUri: "clankmail://inbox/42",
  });

  assert.equal(matchesMcpfsEvent({ topics: ["upstream"], servers: null, eventTypes: null, uriPrefixes: null }, envelope), true);
  assert.equal(matchesMcpfsEvent({ topics: ["resources"], servers: null, eventTypes: null, uriPrefixes: null }, envelope), false);
  assert.equal(matchesMcpfsEvent({ topics: ["upstream"], servers: ["clankmail"], eventTypes: null, uriPrefixes: null }, envelope), true);
  assert.equal(matchesMcpfsEvent({ topics: ["upstream"], servers: ["linear"], eventTypes: null, uriPrefixes: null }, envelope), false);
  assert.equal(matchesMcpfsEvent({ topics: ["upstream"], servers: null, eventTypes: ["message.received"], uriPrefixes: null }, envelope), true);
  assert.equal(matchesMcpfsEvent({ topics: ["upstream"], servers: null, eventTypes: ["upstream.event"], uriPrefixes: null }, envelope), true);
  assert.equal(matchesMcpfsEvent({ topics: ["upstream"], servers: null, eventTypes: ["issue.created"], uriPrefixes: null }, envelope), false);
  assert.equal(matchesMcpfsEvent({ topics: ["upstream"], servers: null, eventTypes: null, uriPrefixes: ["clankmail://inbox/"] }, envelope), true);
  assert.equal(matchesMcpfsEvent({ topics: ["upstream"], servers: null, eventTypes: null, uriPrefixes: ["clankmail://sent/"] }, envelope), false);
});

test("McpfsEventDedupStore rejects duplicates, prunes expired (>7d) entries, and caps at 2,000 rows", () => {
  const sql = sqlStorage();
  const dedup = new McpfsEventDedupStore(sql);
  const t0 = 1_735_000_000_000;

  assert.equal(dedup.claim("evt_1", t0), true);
  assert.equal(dedup.claim("evt_1", t0 + 1000), false);

  // After > 7 days, evt_1 is pruned and can be claimed again.
  assert.equal(dedup.claim("evt_2", t0 + MCPFS_WEBHOOK_DEDUP_TTL_MS + 1000), true);
  const remainingAfterTtl = sql.exec<{ event_id: string }>("SELECT event_id FROM mcpfs_event_dedup").toArray();
  assert.deepEqual(remainingAfterTtl.map((r) => r.event_id), ["evt_2"]);

  // Inserting > 2,000 rows bounds the table at 2,000 rows.
  const base = t0 + MCPFS_WEBHOOK_DEDUP_TTL_MS + 10_000;
  for (let i = 0; i < MCPFS_WEBHOOK_DEDUP_MAX_ROWS + 25; i++) {
    assert.equal(dedup.claim(`evt_bulk_${i}`, base + i), true);
  }
  const count = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM mcpfs_event_dedup").one().n;
  assert.equal(count, MCPFS_WEBHOOK_DEDUP_MAX_ROWS);
});

// ─── Unit Tests: McpfsConnection Outbound/Inbound/Dedup/Debounce/CatchUp ─────

test("McpfsConnection registers webhook, verifies signatures/skew/subId, deduplicates, cleans oneShot & stale agents, and disconnects with 410", async () => {
  const server = new FakeMcpfsEventsServer("leostera.mcpfs.xyz");
  server.requireAuth = false;
  const sql = sqlStorage();
  const keys = Keyring.legacy(SECRET);
  let now = 1_735_000_000_000;
  const wakes: McpfsEventWake[] = [];
  const staleSessions = new Set<string>();

  const connection = new McpfsConnection({
    sql,
    keys,
    accountId: ACCOUNT,
    fetcher: server.fetcher(),
    waitUntil: () => undefined,
    now: () => now,
    serverSyncDebounceMs: 10,
    dispatchWake: async (wake): Promise<McpfsEventWakeOutcome> => {
      wakes.push(wake);
      return staleSessions.has(wake.sessionId) ? "stale" : "delivered";
    },
  });

  await connection.connect(server.url);
  const registered = server.latestWebhook();
  assert.ok(registered, "connect must automatically register account webhook on mcpfs");
  assert.equal(registered.externalId, `axo:${ACCOUNT}`);
  assert.equal(registered.label, "axo-cloud");
  assert.ok(registered.secret.startsWith("whsec_") && registered.secret.length >= 38);
  assert.deepEqual(registered.topics, ["upstream", "resources", "servers", "elicitations"]);

  // Secret is sealed in SQLite (never stored in plaintext).
  const rawConn = JSON.stringify(sql.exec("SELECT * FROM mcpfs_connection WHERE singleton = 1").toArray());
  assert.equal(rawConn.includes(registered.secret), false, "webhook secret must be AES-GCM sealed");

  // Subscribe 3 agents: persistent clankmail watcher, oneShot watcher, and an agent we will mark stale.
  const subPersistent = await connection.subscribeEvents({
    agentId: `studio:${SESSION}`,
    hostId: HOST,
    sessionId: SESSION,
    topics: ["upstream"],
    servers: ["clankmail"],
    eventTypes: ["message.received"],
    uriPrefixes: ["clankmail://inbox/"],
    deliveryMode: "followUp",
    label: "persistent",
  });
  assert.equal(subPersistent.webhookStatus, "active");

  const oneShotSession = crypto.randomUUID();
  const subOneShot = await connection.subscribeEvents({
    agentId: `studio:${oneShotSession}`,
    hostId: HOST,
    sessionId: oneShotSession,
    topics: ["upstream"],
    servers: ["clankmail"],
    deliveryMode: "steer",
    oneShot: true,
    label: "once",
  });

  const archivedSession = crypto.randomUUID();
  await connection.subscribeEvents({
    agentId: `studio:${archivedSession}`,
    hostId: HOST,
    sessionId: archivedSession,
    topics: ["upstream"],
    servers: ["clankmail"],
  });
  staleSessions.add(archivedSession);

  const nowSec = Math.floor(now / 1000);
  const env1 = makeEnvelope({ id: "evt_001", seq: 10, subscriptionId: registered.id });

  // Bad signature -> 401
  const badSig = await signedWebhookDelivery(registered, env1, nowSec, {
    overrideSignature: `sha256=${"0".repeat(64)}`,
  });
  assert.equal((await connection.receiveWebhook(badSig)).status, 401);

  // Expired timestamp (> 300s old) -> 401
  const expired = await signedWebhookDelivery(registered, env1, nowSec - 301);
  assert.equal((await connection.receiveWebhook(expired)).status, 401);

  // Future timestamp (> 300s ahead) -> 401
  const future = await signedWebhookDelivery(registered, env1, nowSec + 301);
  assert.equal((await connection.receiveWebhook(future)).status, 401);

  // Subscription ID mismatch -> 401
  const wrongSub = await signedWebhookDelivery(registered, env1, nowSec, { overrideSubId: "esub_wrong" });
  assert.equal((await connection.receiveWebhook(wrongSub)).status, 401);

  // Unknown hookId -> 410 Gone
  const wrongHook = await signedWebhookDelivery(registered, env1, nowSec);
  assert.equal((await connection.receiveWebhook({ ...wrongHook, hookId: "wrong_hook_id_1234567890" })).status, 410);

  assert.equal(wakes.length, 0, "rejected webhooks must never wake any agent");

  // Valid signed webhook -> 202 Accepted and wakes all 3 matching subscriptions.
  const valid = await signedWebhookDelivery(registered, env1, nowSec);
  const accepted = await connection.receiveWebhook(valid);
  assert.equal(accepted.status, 202);
  assert.deepEqual(accepted.body, { ok: true, delivered: 3 });
  await connection.settled();

  assert.equal(wakes.length, 3);
  const wakePersistent = wakes.find((w) => w.sessionId === SESSION);
  assert.ok(wakePersistent);
  assert.equal(wakePersistent.deliveryMode, "followUp");
  assert.equal(wakePersistent.requestId, `mcpfs-evt:${subPersistent.subscription.id}:evt_001`);
  assert.ok(wakePersistent.text.includes("[mcpfs event: upstream/upstream.event (clankmail)]"));

  const wakeOneShot = wakes.find((w) => w.sessionId === oneShotSession);
  assert.ok(wakeOneShot);
  assert.equal(wakeOneShot.deliveryMode, "steer");
  assert.equal(wakeOneShot.requestId, `mcpfs-evt:${subOneShot.subscription.id}:evt_001`);

  // Both oneShot and stale/archived subscriptions are now automatically removed; only persistent remains!
  const remaining = connection.listEventSubscriptions();
  assert.deepEqual(remaining.map((s) => s.id), [subPersistent.subscription.id]);
  assert.equal(remaining[0]!.triggerCount, 1);
  assert.equal(connection.webhookSummary().lastDeliveredSeq, 10);

  // Duplicate retry of evt_001 -> 200 { ok: true, duplicate: true }, NO extra wakes!
  const dup = await connection.receiveWebhook(valid);
  assert.equal(dup.status, 200);
  assert.deepEqual(dup.body, { ok: true, duplicate: true });
  await connection.settled();
  assert.equal(wakes.length, 3);
  assert.equal(connection.listEventSubscriptions()[0]!.triggerCount, 1);

  // Disconnect sends best-effort DELETE, wipes local webhook state, and returns 410 Gone on old hook URL.
  connection.disconnect();
  await connection.settled();
  assert.equal(server.subscriptionsDeleted.length, 1);
  assert.equal(server.subscriptionsDeleted[0]!.id, registered.id);

  const afterDisconnect = await connection.receiveWebhook(valid);
  assert.equal(afterDisconnect.status, 410);
});

test("McpfsConnection degrades gracefully on 404 during rollout, debounces server.changed syncs, and catches up via /api/events/history", async () => {
  const server = new FakeMcpfsEventsServer("rollout.mcpfs.xyz");
  server.requireAuth = false;
  server.eventsSupported = false;
  server.historySupported = false;
  const sql = sqlStorage();
  const keys = Keyring.legacy(SECRET);
  let now = 1_735_000_000_000;
  const wakes: McpfsEventWake[] = [];

  const connection = new McpfsConnection({
    sql,
    keys,
    accountId: ACCOUNT,
    fetcher: server.fetcher(),
    waitUntil: () => undefined,
    now: () => now,
    serverSyncDebounceMs: 25,
    dispatchWake: async (wake) => {
      wakes.push(wake);
      return "delivered";
    },
  });

  // 1. Connect succeeds cleanly even when mcpfs returns 404 on /api/events/subscriptions.
  const connected = await connection.connect(server.url);
  assert.equal(connected.status.connected, true);
  assert.equal(connected.status.state, "ready");
  assert.equal(connected.status.lastError, null);
  assert.equal(connection.webhookSummary().registered, false);

  // Subscribing degrades gracefully with webhookStatus: "unsupported".
  const sub = await connection.subscribeEvents({
    agentId: `studio:${SESSION}`,
    hostId: HOST,
    sessionId: SESSION,
    topics: ["upstream", "servers"],
  });
  assert.equal(sub.webhookStatus, "unsupported");

  // Catch-up no-ops gracefully on 404.
  const noHistory = await connection.catchUpEvents(50);
  assert.deepEqual(noHistory, { supported: false, fetched: 0, processed: 0, delivered: 0, lastDeliveredSeq: 0 });

  // 2. Once mcpfs enables events, sync() registers the webhook automatically!
  server.eventsSupported = true;
  const synced = await connection.sync();
  assert.equal(synced.connected, true);
  assert.equal(connection.webhookSummary().registered, true);
  const webhook = server.latestWebhook()!;

  // 3. Burst of 3 `servers` / `server.changed` webhooks coalesces into ONE background sync.
  server.tools.push({
    name: "linear__list_issues",
    description: "List Linear issues.",
    inputSchema: { type: "object", properties: {} },
    _meta: { mcpfs: { server: "linear", url: "https://mcp.linear.app/mcp" } },
  });
  const listCallsBefore = server.toolsListCalls;
  const nowSec = Math.floor(now / 1000);
  for (let i = 1; i <= 3; i++) {
    const evt = makeEnvelope({
      id: `evt_srv_${i}`,
      seq: 20 + i,
      subscriptionId: webhook.id,
      topic: "servers",
      type: "server.changed",
      server: "linear",
      eventType: "server.changed",
      resourceUri: null,
      event: { server: "linear", action: "added" },
    });
    const res = await connection.receiveWebhook(await signedWebhookDelivery(webhook, evt, nowSec));
    assert.equal(res.status, 202);
  }
  await connection.settled();
  assert.equal(server.toolsListCalls - listCallsBefore, 1, "burst of server.changed events must coalesce into a single debounced sync");
  assert.ok(connection.status().servers.some((s) => s.name === "linear"), "debounced sync refreshed server inventory");

  // 4. Optional history catch-up processes missed events with dedup and advances lastDeliveredSeq.
  server.historySupported = true;
  server.historyEvents = [
    makeEnvelope({ id: "evt_srv_3", seq: 23, subscriptionId: webhook.id, topic: "servers", type: "server.changed" }), // already seen (seq <= 23 filtered by afterSeq)
    makeEnvelope({ id: "evt_hist_1", seq: 30, subscriptionId: webhook.id, topic: "upstream", type: "upstream.event", server: "clankmail" }),
    makeEnvelope({ id: "evt_hist_2", seq: 31, subscriptionId: webhook.id, topic: "upstream", type: "upstream.event", server: "clankmail" }),
  ];
  const wakesBeforeCatchup = wakes.length;
  const caughtUp = await connection.catchUpEvents(50);
  await connection.settled();
  assert.equal(caughtUp.supported, true);
  assert.equal(caughtUp.processed, 2);
  assert.equal(caughtUp.delivered, 2);
  assert.equal(caughtUp.lastDeliveredSeq, 31);
  assert.equal(wakes.length - wakesBeforeCatchup, 2);

  // Per-account subscription cap (128) is strictly enforced.
  for (let i = connection.listEventSubscriptions().length; i < MCPFS_MAX_AGENT_SUBSCRIPTIONS; i++) {
    await connection.subscribeEvents({
      agentId: `studio:${SESSION}`,
      hostId: HOST,
      sessionId: SESSION,
      topics: ["upstream"],
      label: `cap-${i}`,
    });
  }
  await assert.rejects(
    connection.subscribeEvents({
      agentId: `studio:${SESSION}`,
      hostId: HOST,
      sessionId: SESSION,
      topics: ["upstream"],
    }),
    /maximum of 128/,
  );
  now += 1000;
});

test("Cloud tools expose mcpfs_events_* only when mcpfs is connected and bind caller session as default agentId", async () => {
  const subscribeCalls: Array<{ input: unknown; source: unknown }> = [];
  const unsubscribeCalls: Array<{ input: unknown; source: unknown }> = [];
  const listCalls: Array<{ input: unknown; source: unknown }> = [];

  const makeTools = (connected: boolean) => {
    const controller = new AbortController();
    const manager = {
      clientHosts: async () => [{ hostId: HOST, hostGeneration: GENERATION, label: "Studio", hostKind: "macos" }],
      listCloudAppTools: async () => [],
      listCloudMcpfsServers: async () => ({
        connected,
        endpointUrl: connected ? "https://leostera.mcpfs.xyz/mcp" : null,
        dashboardUrl: connected ? "https://leostera.mcpfs.xyz/mcp_servers" : null,
        state: connected ? "ready" : "disconnected",
        servers: [],
        syncedAt: null,
        lastError: null,
      }),
      cloudMcpfsEventsSubscribe: async (input: unknown, source: unknown) => {
        subscribeCalls.push({ input, source });
        return { subscription: { id: "sub_evt_1", agentId: `axo_cloud:${SESSION}` }, webhookStatus: "active" };
      },
      cloudMcpfsEventsUnsubscribe: async (input: unknown, source: unknown) => {
        unsubscribeCalls.push({ input, source });
        return { removed: 1, subscriptionIds: ["sub_evt_1"] };
      },
      cloudMcpfsEventsList: async (input: unknown, source: unknown) => {
        listCalls.push({ input, source });
        return { subscriptions: [], webhook: { registered: true, webhookId: "esub_1", lastDeliveredSeq: 0 } };
      },
    };
    return createCloudTools({
      accountId: ACCOUNT,
      hostId: HOST,
      sessionId: SESSION,
      env: {} as Env,
      exports: {
        AxoAccountDirectory: { getByName: () => manager },
        AxoHostDO: { getByName: () => ({ presence: async () => ({ online: true, hostGeneration: GENERATION }) }) },
        AxoAssetsDO: { getByName: () => ({ list: async () => ({ assets: [], next: null, usage: { bytes: 0, count: 0 } }) }) },
      },
      signal: controller.signal,
    });
  };

  const disconnectedTools = await makeTools(false);
  const disconnectedNames = new Set(disconnectedTools.definitions.map((d) => d.name));
  assert.equal(disconnectedNames.has("mcpfs_events_subscribe"), false);
  assert.equal(disconnectedNames.has("mcpfs_events_unsubscribe"), false);
  assert.equal(disconnectedNames.has("mcpfs_events_list"), false);

  const connectedTools = await makeTools(true);
  const connectedNames = connectedTools.definitions.map((d) => d.name);
  assert.equal(connectedNames.filter((n) => n === "mcpfs_events_subscribe").length, 1, "no duplicate tool names");
  assert.equal(connectedNames.filter((n) => n === "mcpfs_events_unsubscribe").length, 1);
  assert.equal(connectedNames.filter((n) => n === "mcpfs_events_list").length, 1);

  const subRes = JSON.parse(await connectedTools.call("mcpfs_events_subscribe", {
    topics: ["upstream"],
    servers: ["clankmail"],
  })) as { webhookStatus: string };
  assert.equal(subRes.webhookStatus, "active");
  assert.deepEqual(subscribeCalls.at(-1), {
    input: { topics: ["upstream"], servers: ["clankmail"] },
    source: { hostId: HOST, sessionId: SESSION },
  });

  // Unknown argument rejected strictly.
  const badRes = JSON.parse(await connectedTools.call("mcpfs_events_subscribe", { unknownKey: true })) as { error?: string };
  assert.ok(badRes.error);

  await connectedTools.call("mcpfs_events_list", {});
  assert.deepEqual(listCalls.at(-1), { input: {}, source: { hostId: HOST, sessionId: SESSION } });

  await connectedTools.call("mcpfs_events_unsubscribe", { subscriptionId: "sub_evt_1" });
  assert.deepEqual(unsubscribeCalls.at(-1), {
    input: { subscriptionId: "sub_evt_1" },
    source: { hostId: HOST, sessionId: SESSION },
  });
});

// ─── Full Miniflare Workerd E2E Tests ────────────────────────────────────────

const sseEvent = (type: string, fields: Wire = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
const sseAnswer = (text: string) =>
  sseEvent("message_start", { message: { usage: { input_tokens: 12, output_tokens: 0 } } })
  + sseEvent("content_block_start", { index: 0, content_block: { type: "text", text: "" } })
  + sseEvent("content_block_delta", { index: 0, delta: { type: "text_delta", text } })
  + sseEvent("content_block_stop", { index: 0 })
  + sseEvent("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 8 } })
  + sseEvent("message_stop");

class FakeAnthropic {
  readonly requests: Array<{ body: Wire }> = [];
  readonly replies: string[] = [];
  async handle(request: Request): Promise<Response | undefined> {
    if (request.url === "https://api.anthropic.com/v1/models") {
      return Response.json({
        data: ["claude-sonnet-4-6"].map((id) => ({ id, display_name: id })),
      });
    }
    if (request.url !== "https://api.anthropic.com/v1/messages") return undefined;
    this.requests.push({ body: (await request.json()) as Wire });
    const reply = this.replies.shift() ?? sseAnswer("Acknowledged.");
    return new Response(reply, { headers: { "Content-Type": "text/event-stream" } });
  }
}

async function rpcCall<T = Wire>(peer: Peer, method: string, params: unknown): Promise<T> {
  const reply = await peer.call(method, params);
  assert.ok("result" in reply, `${method}: ${JSON.stringify(reply)}`);
  return reply.result as T;
}

async function eventually<T>(read: () => Promise<T>, matches: (value: T) => boolean, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value: T;
  do {
    value = await read();
    if (matches(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  } while (Date.now() < deadline);
  assert.fail(`condition not reached within ${timeoutMs}ms: ${JSON.stringify(value)}`);
}

async function mcpToolCall(
  h: Harness,
  session: AccountSession,
  name: string,
  args: Record<string, unknown>,
  path = "/mcp",
) {
  const res = await fetch(new URL(path, h.url), {
    method: "POST",
    headers: { ...session.headers, "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  assert.equal(res.status, 200);
  return (await res.json()) as { result?: { isError?: boolean; structuredContent?: Wire }; error?: Wire };
}

test("Miniflare workerd E2E: signed webhook wakes axo_cloud agent via followUp, deduplicates retries, cleans archived agent, refreshes servers, and enforces 413/410", async (t: TestContext) => {
  const mcpfsServer = new FakeMcpfsEventsServer("leostera.mcpfs.xyz");
  const anthropic = new FakeAnthropic();

  const h = await harness({
    outbound: async (request) => {
      const req = request as unknown as Request;
      const mcpfsAnswer = await mcpfsServer.handle(req);
      if (mcpfsAnswer) return mcpfsAnswer as never;
      const llmAnswer = await anthropic.handle(req);
      if (llmAnswer) return llmAnswer as never;
      return undefined as never;
    },
  });
  t.after(() => h.close());

  const session = await signIn(h, "mcpfs-events-e2e");
  const { client } = await connectClient(h, session);
  t.after(() => client.close());

  // 1. Connect Anthropic cloud provider and create an axo_cloud session.
  const provRes = await fetch(new URL("api/v1/account/providers", h.url), {
    method: "POST",
    headers: { ...session.headers, "Content-Type": "application/json" },
    body: JSON.stringify({ op: "connectApiKey", provider: "anthropic", apiKey: API_KEY }),
  });
  assert.equal(provRes.status, 200);
  cloudProvidersSnapshotSchema.parse(await provRes.json());

  const cloudHost = await cloudHostId(session.accountId);
  const created = await rpcCall(client, "axo.client.command", {
    hostId: cloudHost,
    method: "axo.remote.session.create",
    params: { target: { hostId: cloudHost, hostGeneration: cloudHost }, name: "Mail Watcher", agent: "pi" },
  });
  const cloudSessionId = created.session.sessionId as string;
  const compositeAgentId = `axo_cloud:${cloudSessionId}`;

  // 2. Verify /mcp/managed-agents stays 100% standalone (zero mcpfs_events_* tools), while /mcp exposes them.
  const managedToolsRes = await fetch(new URL("/mcp/managed-agents", h.url), {
    method: "POST",
    headers: { ...session.headers, "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  const managedTools = ((await managedToolsRes.json()) as { result: { tools: Array<{ name: string }> } }).result.tools;
  assert.equal(managedTools.some((tool) => tool.name.startsWith("mcpfs_")), false, "managed-agents profile must stay mcpfs-free");

  const allToolsRes = await fetch(new URL("/mcp", h.url), {
    method: "POST",
    headers: { ...session.headers, "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  const allTools = ((await allToolsRes.json()) as { result: { tools: Array<{ name: string }> } }).result.tools;
  for (const expected of ["mcpfs_events_subscribe", "mcpfs_events_unsubscribe", "mcpfs_events_list"]) {
    assert.ok(allTools.some((tool) => tool.name === expected), `expected ${expected} on /mcp`);
  }

  // 3. Connect mcpfs via OAuth PKCE S256 -> automatically registers account webhook on mcpfs!
  const connectRes = await fetch(new URL("api/v1/account/mcpfs/connect", h.url), {
    method: "POST",
    headers: { ...session.headers, "Content-Type": "application/json" },
    body: JSON.stringify({ url: "https://leostera.mcpfs.xyz" }),
  });
  assert.equal(connectRes.status, 200);
  const { signInUrl } = (await connectRes.json()) as { signInUrl: string };
  const startUrl = new URL(signInUrl);
  const startRes = await fetch(new URL(`${startUrl.pathname}${startUrl.search}`, h.url), {
    headers: { Cookie: session.headers.Cookie ?? "" },
    redirect: "manual",
  });
  assert.equal(startRes.status, 302);
  const flowCookie = (startRes.headers.get("Set-Cookie") ?? "").split(";")[0] ?? "";
  assert.ok(flowCookie.startsWith(`${MCPFS_FLOW_COOKIE}=`));
  const callback = mcpfsServer.approve(startRes.headers.get("Location")!);
  const cbRes = await fetch(new URL(`${callback.pathname}${callback.search}`, h.url), {
    headers: { Cookie: `${session.headers.Cookie ?? ""}; ${flowCookie}` },
    redirect: "manual",
  });
  assert.equal(cbRes.status, 302);
  assert.equal(cbRes.headers.get("Location"), "https://axo.leostera.dev/app/settings/integrations?mcpfs=connected");

  const webhook = mcpfsServer.latestWebhook();
  assert.ok(webhook, "OAuth completion must register webhook subscription on mcpfs");
  const webhookPath = new URL(webhook.callbackUrl).pathname;
  assert.ok(webhookPath.startsWith(`/api/v1/webhooks/mcpfs/${session.accountId}/`));

  // 4. Subscribe the axo_cloud agent via Fleet MCP `mcpfs_events_subscribe`.
  const subCall = await mcpToolCall(h, session, "mcpfs_events_subscribe", {
    agentId: compositeAgentId,
    topics: ["upstream"],
    servers: ["clankmail"],
    eventTypes: ["message.received"],
    deliveryMode: "followUp",
    label: "e2e-mail",
  });
  assert.equal(subCall.result?.isError, undefined, JSON.stringify(subCall));
  const subId = subCall.result?.structuredContent?.subscription?.id as string;
  assert.ok(subId.startsWith("sub_evt_"));
  assert.equal(subCall.result?.structuredContent?.webhookStatus, "active");

  // 5. Public webhook endpoint rejects > 256 KiB payload with 413, bad method with 405, bad params with 400, non-existent account UUID with 410, and bad sig with 401.
  const oversizedRes = await h.mf.dispatchFetch(new URL(webhookPath, h.url), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "x".repeat(MCPFS_WEBHOOK_MAX_BYTES + 100),
  });
  assert.equal(oversizedRes.status, 413);

  const chunkedOversized = new ReadableStream<Uint8Array>({
    start(controller) {
      const chunk = new Uint8Array(64 * 1024).fill(0x78);
      for (let i = 0; i < 5; i++) controller.enqueue(chunk);
      controller.close();
    },
  });
  const oversizedStreamRes = await h.mf.dispatchFetch(new URL(webhookPath, h.url), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: chunkedOversized,
    duplex: "half",
  } as never);
  assert.equal(oversizedStreamRes.status, 413);

  const methodNotAllowedRes = await fetch(new URL(webhookPath, h.url), { method: "GET" });
  assert.equal(methodNotAllowedRes.status, 405);

  const badParamsRes = await fetch(new URL("/api/v1/webhooks/mcpfs/not-a-uuid/short", h.url), {
    method: "POST",
    body: "{}",
  });
  assert.equal(badParamsRes.status, 400);

  const nonExistentAccountRes = await fetch(
    new URL(`/api/v1/webhooks/mcpfs/${crypto.randomUUID()}/valid_hook_id_1234567890`, h.url),
    { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
  );
  assert.equal(nonExistentAccountRes.status, 410);

  const nowSec = Math.floor(Date.now() / 1000);
  const mailEnvelope = makeEnvelope({
    id: "evt_e2e_mail_1",
    seq: 42,
    accountId: session.accountId,
    subscriptionId: webhook.id,
    topic: "upstream",
    type: "upstream.event",
    server: "clankmail",
    eventType: "message.received",
    resourceUri: "clankmail://inbox/e2e_1",
    event: { from: "ops@clank.im", subject: "Release green", body: "All tests passed." },
  });

  const badSigBody = JSON.stringify(mailEnvelope);
  const badSigRes = await fetch(new URL(webhookPath, h.url), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Mcpfs-Event-Id": mailEnvelope.id,
      "X-Mcpfs-Seq": String(mailEnvelope.seq),
      "X-Mcpfs-Timestamp": String(nowSec),
      "X-Mcpfs-Subscription-Id": webhook.id,
      "X-Mcpfs-Signature": `sha256=${"f".repeat(64)}`,
    },
    body: badSigBody,
  });
  assert.equal(badSigRes.status, 401);

  // 6. Send valid signed webhook -> 202 Accepted and wakes axo_cloud agent via followUp!
  anthropic.replies.push(sseAnswer("Handled Clankmail release notification!"));
  const validSig = await signMcpfsWebhook(webhook.secret, String(nowSec), badSigBody);
  const postHeaders = {
    "Content-Type": "application/json",
    "X-Mcpfs-Event-Id": mailEnvelope.id,
    "X-Mcpfs-Seq": String(mailEnvelope.seq),
    "X-Mcpfs-Timestamp": String(nowSec),
    "X-Mcpfs-Subscription-Id": webhook.id,
    "X-Mcpfs-Signature": validSig,
  };
  const webhookRes = await fetch(new URL(webhookPath, h.url), {
    method: "POST",
    headers: postHeaders,
    body: badSigBody,
  });
  assert.equal(webhookRes.status, 202, await webhookRes.clone().text());
  assert.deepEqual(await webhookRes.json(), { ok: true, delivered: 1 });

  // Wait for the real CloudAgentRuntime turn to finish and verify exact event summary message!
  const transcriptMessages = await eventually(async () => {
    const page = await rpcCall<{ records: ClientRecord[] }>(client, "axo.client.session.open", {
      hostId: cloudHost,
      sessionId: cloudSessionId,
      window: { last: 32 },
    });
    return page.records
      .map((rec) => JSON.parse(rec.line) as Wire)
      .filter((entry) => entry.type === "message")
      .map((entry) => entry.message as Wire);
  }, (msgs) => msgs.some((m) => m.role === "assistant" && m.stopReason === "stop"));

  const wakeUserMsg = transcriptMessages.find((m) => m.role === "user");
  assert.ok(wakeUserMsg, "expected user followUp message from mcpfs webhook");
  const wakeText = Array.isArray(wakeUserMsg.content)
    ? wakeUserMsg.content.map((b: Wire) => b.text ?? "").join("")
    : String(wakeUserMsg.content ?? "");
  assert.ok(wakeText.includes("[mcpfs event: upstream/upstream.event (clankmail)]"), wakeText);
  assert.ok(wakeText.includes("Release green"), wakeText);
  assert.ok(wakeText.includes(`sub=${subId}`), wakeText);
  assert.equal(anthropic.requests.length, 1);

  // 7. Replay exact same signed webhook -> 200 duplicate, NO second LLM turn!
  const dupRes = await fetch(new URL(webhookPath, h.url), {
    method: "POST",
    headers: postHeaders,
    body: badSigBody,
  });
  assert.equal(dupRes.status, 200);
  assert.deepEqual(await dupRes.json(), { ok: true, duplicate: true });
  assert.equal(anthropic.requests.length, 1);

  // 8. Archive the axo_cloud session -> next matching webhook auto-removes stale subscription cleanly!
  await rpcCall(client, "axo.client.command", {
    hostId: cloudHost,
    method: "axo.remote.session.close",
    params: { target: { hostId: cloudHost, hostGeneration: cloudHost }, sessionId: cloudSessionId },
  });
  const mail2 = makeEnvelope({
    id: "evt_e2e_mail_2",
    seq: 43,
    accountId: session.accountId,
    subscriptionId: webhook.id,
    topic: "upstream",
    type: "upstream.event",
    server: "clankmail",
    eventType: "message.received",
  });
  const mail2Body = JSON.stringify(mail2);
  const mail2Sig = await signMcpfsWebhook(webhook.secret, String(nowSec), mail2Body);
  const mail2Res = await fetch(new URL(webhookPath, h.url), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Mcpfs-Event-Id": mail2.id,
      "X-Mcpfs-Seq": String(mail2.seq),
      "X-Mcpfs-Timestamp": String(nowSec),
      "X-Mcpfs-Subscription-Id": webhook.id,
      "X-Mcpfs-Signature": mail2Sig,
    },
    body: mail2Body,
  });
  assert.equal(mail2Res.status, 202);

  // Wait for waitUntil wake cleanup to auto-remove the stale subscription.
  await eventually(async () => {
    const listed = await mcpToolCall(h, session, "mcpfs_events_list", {});
    return (listed.result?.structuredContent?.subscriptions as unknown[]) ?? [];
  }, (subs) => subs.length === 0);

  // 9. Signed `servers`/`server.changed` webhook triggers background sync to pick up new mcpfs servers.
  mcpfsServer.tools.push({
    name: "github__list_prs",
    description: "List GitHub PRs.",
    inputSchema: { type: "object", properties: {} },
    _meta: { mcpfs: { server: "github", url: "https://api.githubcopilot.com/mcp" } },
  });
  const serverChanged = makeEnvelope({
    id: "evt_e2e_srv_1",
    seq: 44,
    accountId: session.accountId,
    subscriptionId: webhook.id,
    topic: "servers",
    type: "server.changed",
    server: "github",
    eventType: "server.changed",
    resourceUri: null,
  });
  const srvBody = JSON.stringify(serverChanged);
  const srvSig = await signMcpfsWebhook(webhook.secret, String(nowSec), srvBody);
  const srvRes = await fetch(new URL(webhookPath, h.url), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Mcpfs-Event-Id": serverChanged.id,
      "X-Mcpfs-Seq": String(serverChanged.seq),
      "X-Mcpfs-Timestamp": String(nowSec),
      "X-Mcpfs-Subscription-Id": webhook.id,
      "X-Mcpfs-Signature": srvSig,
    },
    body: srvBody,
  });
  assert.equal(srvRes.status, 202);

  const refreshedServers = await eventually(async () => {
    const res = await fetch(new URL("api/v1/account/mcpfs/servers", h.url), { headers: session.headers });
    return ((await res.json()) as { servers: Array<{ name: string }> }).servers;
  }, (servers) => servers.some((s) => s.name === "github"));
  assert.ok(refreshedServers.some((s) => s.name === "github"));

  // 10. Disconnect mcpfs -> best-effort DELETE called and subsequent delivery to old hook URL returns 410 Gone!
  const discRes = await fetch(new URL("api/v1/account/mcpfs/disconnect", h.url), {
    method: "POST",
    headers: session.headers,
  });
  assert.equal(discRes.status, 200);
  await eventually(
    async () => mcpfsServer.subscriptionsDeleted.length,
    (count) => count >= 1,
  );
  assert.equal(mcpfsServer.subscriptionsDeleted.at(-1)?.id, webhook.id);

  const staleDeliveryRes = await fetch(new URL(webhookPath, h.url), {
    method: "POST",
    headers: postHeaders,
    body: badSigBody,
  });
  assert.equal(staleDeliveryRes.status, 410);
});
