import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { test, type TestContext } from "node:test";
import { cloudProvidersSnapshotSchema, type ClientRecord } from "@axo/protocol";
import { Keyring } from "../src/auth/keys";
import { cloudHostId } from "../src/cloud-host";
import { createCloudTools } from "../src/mcp/cloud-tools-bridge";
import {
  MCP_EVENTS_ERROR_CODES,
  MCP_EVENTS_EXTENSION_ID,
  type McpfsEventOccurrence,
} from "../src/mcpfs/client";
import { McpfsConnection } from "../src/mcpfs/connection";
import {
  boundedJsonExcerpt,
  classifyMcpEventsError,
  decodeWebhookSecretKey,
  encodeHeaderMetaValue,
  extractOccurrenceFields,
  formatMcpfsEventPrompt,
  generateWebhookSecret,
  matchesMcpfsEvent,
  MCP_EVENT_DISPLAY_META_KEY,
  MCPFS_CORE_EVENT_NAMES,
  MCPFS_EVENT_PAYLOAD_EXCERPT_BYTES,
  MCPFS_MAX_AGENT_SUBSCRIPTIONS,
  MCPFS_WEBHOOK_DEDUP_MAX_ROWS,
  MCPFS_WEBHOOK_DEDUP_TTL_MS,
  MCPFS_WEBHOOK_MAX_BYTES,
  MCPFS_WEBHOOK_SECRET_BYTES,
  McpfsEventDedupStore,
  mcpfsEventRequestId,
  parseMcpEventDisplayMetadata,
  signStandardWebhook,
  verifyStandardWebhookSignature,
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

type RegisteredEventSubscription = {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  callbackUrl: string;
  secret: string;
  cursor: string | null;
  ttlMs: number | null;
  token: string | null;
  verifiedChallenge: string | null;
};

type VerifyCallback = (input: {
  callbackUrl: string;
  rawBody: string;
  headers: Record<string, string>;
}) => Promise<{ status: number; body: unknown }>;

class FakeSep3415McpfsServer {
  readonly origin: string;
  readonly url: string;
  requireAuth = true;
  eventsSupported = true;
  advertisedEvents: string[] = [...MCPFS_CORE_EVENT_NAMES];
  toolsListCalls = 0;
  eventsListCalls = 0;
  pollCalls: Array<{ name: string; cursor: string | null; maxEvents: number }> = [];
  pollEventsByName = new Map<string, McpfsEventOccurrence[]>();
  failSubscribeErrorByName = new Map<string, { code: number; message: string; once?: boolean }>();
  failPollErrorByName = new Map<string, { code: number; message: string; once?: boolean }>();
  verifyCallback: VerifyCallback | null = null;
  nowSec: () => number = () => Math.floor(Date.now() / 1000);
  readonly subscriptionsByName = new Map<string, RegisteredEventSubscription>();
  readonly subscribeHistory: RegisteredEventSubscription[] = [];
  readonly unsubscribed: Array<{ name: string; url: string; token: string | null }> = [];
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

  subscriptionFor(name: string): RegisteredEventSubscription | undefined {
    return this.subscriptionsByName.get(name);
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
      const message = (await request.json()) as { id?: number; method: string; params?: Wire };
      if (message.id === undefined) return new Response(null, { status: 202 });

      if (message.method === "initialize") {
        const capabilities: Wire = { tools: {} };
        if (this.eventsSupported) {
          capabilities.extensions = {
            [MCP_EVENTS_EXTENSION_ID]: { webhook: true, poll: true },
          };
        }
        return json(
          {
            jsonrpc: "2.0",
            id: message.id,
            result: {
              protocolVersion: "2025-06-18",
              capabilities,
              serverInfo: { name: "mcpfs", version: "2.0.0" },
            },
          },
          200,
          { "Mcp-Session-Id": "mcpfs-sep3415-session" },
        );
      }

      if (message.method === "tools/list") {
        this.toolsListCalls += 1;
        return json({ jsonrpc: "2.0", id: message.id, result: { tools: this.tools } });
      }

      if (message.method === "events/list") {
        this.eventsListCalls += 1;
        if (!this.eventsSupported) {
          return json({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
        }
        return json({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            resultType: "complete",
            events: this.advertisedEvents.map((name) => ({
              name,
              description: `MCP event ${name}`,
              deliveryModes: ["webhook", "poll"],
            })),
          },
        });
      }

      if (message.method === "events/subscribe") {
        if (!this.eventsSupported) {
          return json({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
        }
        const params = message.params ?? {};
        const name = String(params.name ?? "");
        const delivery = (params.delivery ?? {}) as { mode?: string; url?: string; secret?: string };
        if (!name || delivery.mode !== "webhook" || !delivery.url || !delivery.secret) {
          return json({ jsonrpc: "2.0", id: message.id, error: { code: MCP_EVENTS_ERROR_CODES.INVALID_PARAMS, message: "Invalid subscribe params" } });
        }

        const forcedError = this.failSubscribeErrorByName.get(name);
        if (forcedError) {
          if (forcedError.once) this.failSubscribeErrorByName.delete(name);
          return json({ jsonrpc: "2.0", id: message.id, error: { code: forcedError.code, message: forcedError.message } });
        }

        // SEP-3415 inline verification challenge handshake DURING `events/subscribe` before returning 200!
        let verifiedChallenge: string | null = null;
        if (this.verifyCallback) {
          const challenge = `ch_${randomBytes(12).toString("hex")}`;
          const rawBody = JSON.stringify({ type: "verification", challenge });
          const webhookId = `msg_verify_${randomBytes(6).toString("hex")}`;
          const timestamp = String(this.nowSec());
          const signature = await signStandardWebhook(delivery.secret, webhookId, timestamp, rawBody);
          const verifyRes = await this.verifyCallback({
            callbackUrl: delivery.url,
            rawBody,
            headers: {
              "Content-Type": "application/json",
              "webhook-id": webhookId,
              "webhook-timestamp": timestamp,
              "webhook-signature": signature,
            },
          });
          if (verifyRes.status !== 200 || (verifyRes.body as { challenge?: string } | null)?.challenge !== challenge) {
            return json({
              jsonrpc: "2.0",
              id: message.id,
              error: { code: MCP_EVENTS_ERROR_CODES.DELIVERY_FAILED, message: `Webhook verification failed (HTTP ${verifyRes.status})` },
            });
          }
          verifiedChallenge = challenge;
        }

        const existing = this.subscriptionsByName.get(name);
        const id = existing && existing.callbackUrl === delivery.url
          ? existing.id
          : `sub_${(this.nextSubNumber++).toString(16).padStart(8, "0")}`;
        const record: RegisteredEventSubscription = {
          id,
          name,
          arguments: (params.arguments ?? {}) as Record<string, unknown>,
          callbackUrl: delivery.url,
          secret: delivery.secret,
          cursor: typeof params.cursor === "string" ? params.cursor : null,
          ttlMs: typeof params.ttlMs === "number" ? params.ttlMs : null,
          token,
          verifiedChallenge,
        };
        this.subscriptionsByName.set(name, record);
        this.subscribeHistory.push(record);

        return json({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            resultType: "complete",
            id,
            refreshBefore: "2027-01-01T00:00:00.000Z",
            cursor: record.cursor ?? "seq:0",
            truncated: false,
            deliveryStatus: "verified",
          },
        });
      }

      if (message.method === "events/unsubscribe") {
        const params = message.params ?? {};
        const name = String(params.name ?? "");
        const deliveryUrl = String((params.delivery as { url?: string } | undefined)?.url ?? "");
        this.unsubscribed.push({ name, url: deliveryUrl, token });
        this.subscriptionsByName.delete(name);
        return json({ jsonrpc: "2.0", id: message.id, result: { resultType: "complete" } });
      }

      if (message.method === "events/poll") {
        if (!this.eventsSupported) {
          return json({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
        }
        const params = message.params ?? {};
        const name = String(params.name ?? "");
        const cursor = typeof params.cursor === "string" ? params.cursor : null;
        const maxEvents = typeof params.maxEvents === "number" ? params.maxEvents : 50;
        this.pollCalls.push({ name, cursor, maxEvents });

        const forcedError = this.failPollErrorByName.get(name);
        if (forcedError) {
          if (forcedError.once) this.failPollErrorByName.delete(name);
          return json({ jsonrpc: "2.0", id: message.id, error: { code: forcedError.code, message: forcedError.message } });
        }

        const all = this.pollEventsByName.get(name) ?? [];
        const startIdx = cursor ? all.findIndex((evt) => evt.cursor === cursor) + 1 : 0;
        const slice = all.slice(startIdx, startIdx + maxEvents);
        const lastCursor = slice.at(-1)?.cursor ?? cursor;
        return json({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            resultType: "complete",
            events: slice,
            cursor: lastCursor,
            hasMore: startIdx + slice.length < all.length,
            truncated: false,
          },
        });
      }

      return json({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
    }

    return json({ error: "not found" }, 404);
  }
}

function makeOccurrence(overrides: Partial<McpfsEventOccurrence> = {}): McpfsEventOccurrence {
  return {
    eventId: `evt_${randomBytes(6).toString("hex")}`,
    name: "upstream.event",
    timestamp: "2026-12-22T20:00:00.000Z",
    cursor: "seq:1",
    data: {
      server: "clankmail",
      eventType: "message.received",
      resourceUri: "clankmail://inbox/msg_42",
      from: "alice@clank.im",
      subject: "Build green",
    },
    ...overrides,
  };
}

async function signedStandardWebhookDelivery(
  sub: Pick<RegisteredEventSubscription, "id" | "secret" | "callbackUrl">,
  payload: unknown,
  timestampSec: number,
  options?: {
    webhookId?: string;
    overrideSignature?: string;
    extraSignatureTokens?: string[];
    overrideSubId?: string | null;
    rawBodyOverride?: string;
  },
) {
  const rawBody = options?.rawBodyOverride ?? JSON.stringify(payload);
  const webhookId = options?.webhookId ?? `msg_${randomBytes(6).toString("hex")}`;
  const webhookTimestamp = String(timestampSec);
  const computedSig = await signStandardWebhook(sub.secret, webhookId, webhookTimestamp, rawBody);
  const webhookSignature = options?.overrideSignature
    ?? (options?.extraSignatureTokens?.length
      ? [...options.extraSignatureTokens, computedSig].join(" ")
      : computedSig);
  const hookId = new URL(sub.callbackUrl).pathname.split("/").at(-1) ?? "";
  return {
    hookId,
    rawBody,
    headers: {
      webhookId,
      webhookTimestamp,
      webhookSignature,
      subscriptionId: options && "overrideSubId" in options ? (options.overrideSubId ?? null) : sub.id,
    },
    httpHeaders: {
      "Content-Type": "application/json",
      "webhook-id": webhookId,
      "webhook-timestamp": webhookTimestamp,
      "webhook-signature": webhookSignature,
      ...(options && "overrideSubId" in options
        ? (options.overrideSubId ? { "X-MCP-Subscription-Id": options.overrideSubId } : {})
        : { "X-MCP-Subscription-Id": sub.id }),
    },
  };
}

// ─── Unit Tests: Standard Webhooks Crypto, Extraction, Matching, Dedup ───────

test("Standard Webhooks HMAC-SHA256 (decoded whsec_<base64> key, multi-sig v1,<base64>), requestId, and 4 KiB UTF-8 excerpt", async () => {
  const generated = generateWebhookSecret();
  assert.ok(generated.startsWith("whsec_"));
  const decoded = decodeWebhookSecretKey(generated);
  assert.ok(decoded, "generated secret must decode as valid base64");
  assert.equal(decoded.byteLength, MCPFS_WEBHOOK_SECRET_BYTES);

  assert.equal(decodeWebhookSecretKey("not_whsec_abcd"), null);
  assert.equal(decodeWebhookSecretKey("whsec_"), null);
  assert.equal(decodeWebhookSecretKey("whsec_!!!not-base64!!!"), null);

  const msgId = "msg_0196abc";
  const ts = "1735000000";
  const body = JSON.stringify({ eventId: "evt_1", name: "upstream.event" });
  const sig = await signStandardWebhook(generated, msgId, ts, body);
  assert.match(sig, /^v1,[A-Za-z0-9+/]+=*$/);

  // Independently verify against Node's native createHmac using raw base64-decoded key bytes!
  const expectedMac = createHmac("sha256", Buffer.from(generated.slice(6), "base64"))
    .update(`${msgId}.${ts}.${body}`)
    .digest("base64");
  assert.equal(sig, `v1,${expectedMac}`);

  assert.equal(await verifyStandardWebhookSignature(generated, msgId, ts, body, sig), true);
  // Multi-signature rotation grace window: ANY matching `v1,<sig>` token succeeds!
  const staleSecret = generateWebhookSecret();
  const staleSig = await signStandardWebhook(staleSecret, msgId, ts, body);
  assert.equal(await verifyStandardWebhookSignature(generated, msgId, ts, body, `${staleSig} ${sig}`), true);
  assert.equal(await verifyStandardWebhookSignature(generated, msgId, ts, body, `v2,ignored ${sig} ${staleSig}`), true);
  assert.equal(await verifyStandardWebhookSignature(generated, msgId, ts, body, `${staleSig} v1,invalid`), false);
  // Tampering any signed field fails verification.
  assert.equal(await verifyStandardWebhookSignature(generated, msgId, ts, `${body} `, sig), false);
  assert.equal(await verifyStandardWebhookSignature(generated, "msg_other", ts, body, sig), false);
  assert.equal(await verifyStandardWebhookSignature(generated, msgId, "1735000001", body, sig), false);
  assert.equal(await verifyStandardWebhookSignature(staleSecret, msgId, ts, body, sig), false);
  assert.equal(await verifyStandardWebhookSignature(generated, msgId, ts, body, `sha256=${"0".repeat(64)}`), false);

  // Deterministic requestId uses exact mcpfs-evt:<subId>:<eventId> format when within token bounds.
  assert.equal(
    await mcpfsEventRequestId("sub_evt_abc123", "evt_0196xyz"),
    "mcpfs-evt:sub_evt_abc123:evt_0196xyz",
  );
  const longId = `evt_${"x".repeat(200)} with spaces`;
  const hashed1 = await mcpfsEventRequestId("sub_evt_abc123", longId);
  const hashed2 = await mcpfsEventRequestId("sub_evt_abc123", longId);
  assert.equal(hashed1, hashed2);
  assert.match(hashed1, /^[A-Za-z0-9_.:-]{8,128}$/);

  // SEP-3415 error code classification covers all spec codes.
  assert.equal(classifyMcpEventsError(-32602).kind, "invalid_params");
  assert.equal(classifyMcpEventsError(-32023).kind, "unknown_event");
  assert.equal(classifyMcpEventsError(-32024).kind, "subscription_not_found");
  assert.equal(classifyMcpEventsError(-32025).kind, "delivery_failed");
  assert.equal(classifyMcpEventsError(-32026).kind, "cursor_expired");
  assert.equal(classifyMcpEventsError(-32027).kind, "limit_exceeded");

  // 4 KiB excerpt caps UTF-8 bytes cleanly without splitting multi-byte characters.
  const huge = { note: "🚀".repeat(3000) };
  const excerpt = boundedJsonExcerpt(huge);
  assert.ok(new TextEncoder().encode(excerpt).byteLength <= MCPFS_EVENT_PAYLOAD_EXCERPT_BYTES);
  assert.match(excerpt, /\.\.\. \[truncated\]$/);
  assert.ok(!excerpt.includes("\uFFFD"));

  const occurrence = makeOccurrence();
  const prompt = formatMcpfsEventPrompt(occurrence, { id: "sub_evt_1", label: "inbox watcher" });
  assert.ok(prompt.startsWith("[mcpfs event: upstream.event (clankmail)]"));
  assert.ok(prompt.includes("cursor=seq:1"));
  assert.ok(prompt.includes("label=inbox watcher"));
  assert.ok(prompt.includes("eventType=message.received"));
  assert.ok(prompt.includes("uri=clankmail://inbox/msg_42"));
  assert.ok(prompt.includes('"subject": "Build green"'));
});

test("extractOccurrenceFields & matchesMcpfsEvent filter by events, topics, servers, eventTypes, and uriPrefixes", () => {
  const occurrence = makeOccurrence({
    name: "upstream.event",
    data: {
      server: "ClankMail",
      eventType: "message.received",
      resourceUri: "clankmail://inbox/42",
    },
  });
  assert.deepEqual(extractOccurrenceFields(occurrence), {
    topic: "upstream",
    server: "ClankMail",
    eventType: "message.received",
    resourceUri: "clankmail://inbox/42",
  });

  // Event name filter vs topic filter
  assert.equal(matchesMcpfsEvent({ events: ["upstream.event"], topics: [], servers: null, eventTypes: null, uriPrefixes: null }, occurrence), true);
  assert.equal(matchesMcpfsEvent({ events: ["resource.changed"], topics: [], servers: null, eventTypes: null, uriPrefixes: null }, occurrence), false);
  assert.equal(matchesMcpfsEvent({ events: null, topics: ["upstream"], servers: null, eventTypes: null, uriPrefixes: null }, occurrence), true);
  assert.equal(matchesMcpfsEvent({ events: null, topics: ["resources"], servers: null, eventTypes: null, uriPrefixes: null }, occurrence), false);

  // Server, eventType, and uriPrefix filters
  assert.equal(matchesMcpfsEvent({ events: null, topics: ["upstream"], servers: ["clankmail"], eventTypes: null, uriPrefixes: null }, occurrence), true);
  assert.equal(matchesMcpfsEvent({ events: null, topics: ["upstream"], servers: ["linear"], eventTypes: null, uriPrefixes: null }, occurrence), false);
  assert.equal(matchesMcpfsEvent({ events: null, topics: ["upstream"], servers: null, eventTypes: ["message.received"], uriPrefixes: null }, occurrence), true);
  assert.equal(matchesMcpfsEvent({ events: null, topics: ["upstream"], servers: null, eventTypes: ["upstream.event"], uriPrefixes: null }, occurrence), true);
  assert.equal(matchesMcpfsEvent({ events: null, topics: ["upstream"], servers: null, eventTypes: ["issue.created"], uriPrefixes: null }, occurrence), false);
  assert.equal(matchesMcpfsEvent({ events: null, topics: ["upstream"], servers: null, eventTypes: null, uriPrefixes: ["clankmail://inbox/"] }, occurrence), true);
  assert.equal(matchesMcpfsEvent({ events: null, topics: ["upstream"], servers: null, eventTypes: null, uriPrefixes: ["clankmail://sent/"] }, occurrence), false);

  // Elicitation event-name precision: `elicitation.requested` matches only requested, not resolved.
  const elicitReq = makeOccurrence({ name: "elicitation.requested", data: { server: "linear", uri: "linear://elicit/1" } });
  const elicitRes = makeOccurrence({ name: "elicitation.resolved", data: { server: "linear", uri: "linear://elicit/1" } });
  assert.equal(matchesMcpfsEvent({ events: ["elicitation.requested"], topics: [], servers: null, eventTypes: null, uriPrefixes: null }, elicitReq), true);
  assert.equal(matchesMcpfsEvent({ events: ["elicitation.requested"], topics: [], servers: null, eventTypes: null, uriPrefixes: null }, elicitRes), false);
  assert.equal(matchesMcpfsEvent({ events: null, topics: ["elicitations"], servers: null, eventTypes: null, uriPrefixes: null }, elicitRes), true);

  // Workspace event maps to `workspaces` topic and extracts `uri`.
  const workspaceEvt = makeOccurrence({ name: "workspace.changed", data: { uri: "workspace://main/file.ts" } });
  assert.equal(matchesMcpfsEvent({ events: null, topics: ["workspaces"], servers: null, eventTypes: null, uriPrefixes: ["workspace://main/"] }, workspaceEvt), true);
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

// ─── Unit Tests: McpfsConnection SEP-3415 Lifecycle, Verification, Gap, Terminated ─

test("McpfsConnection persists hookId/secret BEFORE events/subscribe for inline verification handshake, verifies multi-sig Standard Webhooks, handles gap/terminated/errors, and unsubscribes on disconnect", async () => {
  const server = new FakeSep3415McpfsServer("leostera.mcpfs.xyz");
  server.requireAuth = false;
  const sql = sqlStorage();
  const keys = Keyring.legacy(SECRET);
  let now = 1_735_000_000_000;
  server.nowSec = () => Math.floor(now / 1000);
  const wakes: McpfsEventWake[] = [];
  const staleSessions = new Set<string>();
  let verificationCount = 0;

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

  // Wire inline verification callback DIRECTLY into connection.receiveWebhook DURING events/subscribe!
  server.verifyCallback = async ({ callbackUrl, rawBody, headers }) => {
    verificationCount += 1;
    const hookId = new URL(callbackUrl).pathname.split("/").at(-1) ?? "";
    const res = await connection.receiveWebhook({
      hookId,
      rawBody,
      headers: {
        webhookId: headers["webhook-id"] ?? null,
        webhookTimestamp: headers["webhook-timestamp"] ?? null,
        webhookSignature: headers["webhook-signature"] ?? null,
        subscriptionId: headers["X-MCP-Subscription-Id"] ?? null,
      },
    });
    return res;
  };

  await connection.connect(server.url);
  assert.equal(server.eventsListCalls, 1, "connect must discover event types via events/list");
  assert.equal(verificationCount, MCPFS_CORE_EVENT_NAMES.length, "every events/subscribe must complete inline verification challenge");
  assert.equal(wakes.length, 0, "verification control envelopes must never wake agents");

  // All 6 core event names were subscribed reusing the exact same callbackUrl and whsec_<base64> secret.
  const upstreamSub = server.subscriptionFor("upstream.event");
  const serverChangedSub = server.subscriptionFor("server.changed");
  const workspaceSub = server.subscriptionFor("workspace.changed");
  assert.ok(upstreamSub && serverChangedSub && workspaceSub);
  for (const name of MCPFS_CORE_EVENT_NAMES) {
    const sub = server.subscriptionFor(name);
    assert.ok(sub, `expected remote subscription for ${name}`);
    assert.equal(sub.callbackUrl, upstreamSub.callbackUrl, "must reuse single account hookId");
    assert.equal(sub.secret, upstreamSub.secret, "must reuse single account secret");
    assert.equal(decodeWebhookSecretKey(sub.secret)?.byteLength, MCPFS_WEBHOOK_SECRET_BYTES);
    assert.equal(sub.ttlMs, null);
    assert.ok(sub.verifiedChallenge);
  }

  // Secret is AES-GCM sealed in SQLite (never plaintext).
  const rawConn = JSON.stringify(sql.exec("SELECT * FROM mcpfs_connection WHERE singleton = 1").toArray());
  assert.equal(rawConn.includes(upstreamSub.secret), false, "webhook secret must be AES-GCM sealed");

  // Subscribe 3 agents: persistent clankmail watcher, oneShot watcher, and stale/archived agent.
  const subPersistent = await connection.subscribeEvents({
    agentId: `studio:${SESSION}`,
    hostId: HOST,
    sessionId: SESSION,
    events: ["upstream.event"],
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
  const occ1 = makeOccurrence({ eventId: "evt_001", cursor: "seq:10" });

  // Bad signature -> 401
  const badSig = await signedStandardWebhookDelivery(upstreamSub, occ1, nowSec, {
    overrideSignature: "v1,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
  });
  assert.equal((await connection.receiveWebhook(badSig)).status, 401);

  // Expired timestamp (> 300s old) -> 401
  const expired = await signedStandardWebhookDelivery(upstreamSub, occ1, nowSec - 301);
  assert.equal((await connection.receiveWebhook(expired)).status, 401);

  // Future timestamp (> 300s ahead) -> 401
  const future = await signedStandardWebhookDelivery(upstreamSub, occ1, nowSec + 301);
  assert.equal((await connection.receiveWebhook(future)).status, 401);

  // Missing or mismatched X-MCP-Subscription-Id -> 401
  const missingSub = await signedStandardWebhookDelivery(upstreamSub, occ1, nowSec, { overrideSubId: null });
  assert.equal((await connection.receiveWebhook(missingSub)).status, 401);
  const wrongSub = await signedStandardWebhookDelivery(upstreamSub, occ1, nowSec, { overrideSubId: "sub_deadbeef" });
  assert.equal((await connection.receiveWebhook(wrongSub)).status, 401);

  // Unknown hookId -> 410 Gone
  const wrongHook = await signedStandardWebhookDelivery(upstreamSub, occ1, nowSec);
  assert.equal((await connection.receiveWebhook({ ...wrongHook, hookId: "wrong_hook_id_1234567890" })).status, 410);

  assert.equal(wakes.length, 0, "rejected webhooks must never wake any agent");

  // Valid multi-signature webhook (secret rotation grace window!) -> 202 Accepted and wakes all 3 matching subscriptions!
  const rotatedOldSig = await signStandardWebhook(generateWebhookSecret(), "msg_rot_1", String(nowSec), JSON.stringify(occ1));
  const valid = await signedStandardWebhookDelivery(upstreamSub, occ1, nowSec, {
    webhookId: "msg_rot_1",
    extraSignatureTokens: [rotatedOldSig],
  });
  const accepted = await connection.receiveWebhook(valid);
  assert.equal(accepted.status, 202);
  assert.deepEqual(accepted.body, { ok: true, delivered: 3 });
  await connection.settled();

  assert.equal(wakes.length, 3);
  const wakePersistent = wakes.find((w) => w.sessionId === SESSION);
  assert.ok(wakePersistent);
  assert.equal(wakePersistent.deliveryMode, "followUp");
  assert.equal(wakePersistent.requestId, `mcpfs-evt:${subPersistent.subscription.id}:evt_001`);
  assert.ok(wakePersistent.text.includes("[mcpfs event: upstream.event (clankmail)]"));

  const wakeOneShot = wakes.find((w) => w.sessionId === oneShotSession);
  assert.ok(wakeOneShot);
  assert.equal(wakeOneShot.deliveryMode, "steer");
  assert.equal(wakeOneShot.requestId, `mcpfs-evt:${subOneShot.subscription.id}:evt_001`);

  // Both oneShot and stale/archived subscriptions are now removed; stored cursor advanced to seq:10!
  const remaining = connection.listEventSubscriptions();
  assert.deepEqual(remaining.map((s) => s.id), [subPersistent.subscription.id]);
  assert.equal(remaining[0]?.triggerCount, 1);
  assert.equal(connection.webhookSummary().subscriptions["upstream.event"]?.cursor, "seq:10");

  // Duplicate retry of evt_001 -> 200 { ok: true, duplicate: true }, NO extra wakes!
  const dup = await connection.receiveWebhook(valid);
  assert.equal(dup.status, 200);
  assert.deepEqual(dup.body, { ok: true, duplicate: true });
  await connection.settled();
  assert.equal(wakes.length, 3);

  // Gap control envelope -> 200 { ok: true } and triggers background `events/poll` catch-up from stored cursor `seq:10`!
  server.pollEventsByName.set("upstream.event", [
    occ1, // seq:10 (cursor boundary)
    makeOccurrence({ eventId: "evt_gap_11", cursor: "seq:11", data: { server: "clankmail", eventType: "message.received", resourceUri: "clankmail://inbox/11" } }),
    makeOccurrence({ eventId: "evt_gap_12", cursor: "seq:12", data: { server: "clankmail", eventType: "message.received", resourceUri: "clankmail://inbox/12" } }),
  ]);
  const gapDelivery = await signedStandardWebhookDelivery(
    upstreamSub,
    { type: "gap", cursor: "seq:12" },
    nowSec,
  );
  const gapRes = await connection.receiveWebhook(gapDelivery);
  assert.equal(gapRes.status, 200);
  assert.deepEqual(gapRes.body, { ok: true });
  await connection.settled();

  assert.equal(server.pollCalls.at(-1)?.name, "upstream.event");
  assert.equal(server.pollCalls.at(-1)?.cursor, "seq:10");
  assert.equal(wakes.length, 5, "gap poll must deliver both missed events");
  assert.equal(connection.webhookSummary().subscriptions["upstream.event"]?.cursor, "seq:12");

  // Expired cursor (-32026) during events/poll recovers automatically by retrying without stale cursor!
  server.failPollErrorByName.set("upstream.event", { code: MCP_EVENTS_ERROR_CODES.CURSOR_EXPIRED, message: "cursor expired", once: true });
  server.pollEventsByName.set("upstream.event", [
    makeOccurrence({ eventId: "evt_gap_12", cursor: "seq:12", data: { server: "clankmail", eventType: "message.received", resourceUri: "clankmail://inbox/12" } }),
    makeOccurrence({ eventId: "evt_recover_13", cursor: "seq:13", data: { server: "clankmail", eventType: "message.received", resourceUri: "clankmail://inbox/13" } }),
  ]);
  const catchUp = await connection.catchUpEvents(50, "upstream.event");
  await connection.settled();
  assert.equal(catchUp.supported, true);
  assert.equal(catchUp.processed, 1, "evt_gap_12 deduped, evt_recover_13 processed");
  assert.equal(catchUp.cursors["upstream.event"], "seq:13");
  assert.equal(wakes.length, 6);

  // Terminated control envelope -> marks that event subscription inactive + records safe lastError!
  const termDelivery = await signedStandardWebhookDelivery(
    workspaceSub,
    { type: "terminated", error: { code: -32025, message: "delivery endpoint permanently disabled" } },
    nowSec,
  );
  const termRes = await connection.receiveWebhook(termDelivery);
  assert.equal(termRes.status, 200);
  assert.deepEqual(termRes.body, { ok: true });
  const workspaceSummary = connection.webhookSummary().subscriptions["workspace.changed"];
  assert.equal(workspaceSummary?.active, false);
  assert.match(workspaceSummary?.lastError ?? "", /delivery endpoint permanently disabled/);

  // Disconnect sends best-effort `events/unsubscribe` for subscribed event names and old hook returns 410 Gone!
  connection.disconnect();
  await connection.settled();
  assert.equal(server.unsubscribed.length, MCPFS_CORE_EVENT_NAMES.length);
  assert.ok(server.unsubscribed.every((entry) => entry.url === upstreamSub.callbackUrl));

  const afterDisconnect = await connection.receiveWebhook(valid);
  assert.equal(afterDisconnect.status, 410);
});

test("McpfsConnection degrades gracefully without io.modelcontextprotocol/events capability, handles SEP-3415 error codes, debounces server.changed syncs, and enforces 128 cap", async () => {
  const server = new FakeSep3415McpfsServer("rollout.mcpfs.xyz");
  server.requireAuth = false;
  server.eventsSupported = false;
  const sql = sqlStorage();
  const keys = Keyring.legacy(SECRET);
  let now = 1_735_000_000_000;
  server.nowSec = () => Math.floor(now / 1000);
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

  // 1. Connect succeeds cleanly when server does NOT advertise `io.modelcontextprotocol/events`.
  const connected = await connection.connect(server.url);
  assert.equal(connected.status.connected, true);
  assert.equal(connected.status.state, "ready");
  assert.equal(connected.status.lastError, null);
  assert.equal(connection.webhookSummary().registered, false);
  assert.equal(server.eventsListCalls, 0, "must not call events/list when capability is absent");

  const sub = await connection.subscribeEvents({
    agentId: `studio:${SESSION}`,
    hostId: HOST,
    sessionId: SESSION,
    topics: ["upstream", "servers"],
  });
  assert.equal(sub.webhookStatus, "unsupported");

  const noPoll = await connection.catchUpEvents(50);
  assert.equal(noPoll.supported, false);

  // 2. Enable capability + test SEP-3415 error handling (-32023 unknown event, -32027 limit exceeded) during sync!
  server.eventsSupported = true;
  server.failSubscribeErrorByName.set("workspace.changed", { code: MCP_EVENTS_ERROR_CODES.UNKNOWN_EVENT, message: "unknown event" });
  server.failSubscribeErrorByName.set("elicitation.resolved", { code: MCP_EVENTS_ERROR_CODES.LIMIT_EXCEEDED, message: "limit reached" });
  const synced = await connection.sync();
  assert.equal(synced.connected, true);
  assert.equal(connection.webhookSummary().registered, true);
  assert.equal(connection.webhookSummary().activeCount, 4, "other 4 core events succeed cleanly");
  const serverChangedSub = server.subscriptionFor("server.changed");
  assert.ok(serverChangedSub);

  // 3. Burst of 3 `server.changed` occurrences coalesces into ONE debounced background sync.
  server.tools.push({
    name: "linear__list_issues",
    description: "List Linear issues.",
    inputSchema: { type: "object", properties: {} },
    _meta: { mcpfs: { server: "linear", url: "https://mcp.linear.app/mcp" } },
  });
  const listCallsBefore = server.toolsListCalls;
  const nowSec = Math.floor(now / 1000);
  for (let i = 1; i <= 3; i++) {
    const evt = makeOccurrence({
      eventId: `evt_srv_${i}`,
      name: "server.changed",
      cursor: `srv:${i}`,
      data: { server: "linear", action: "added" },
    });
    const res = await connection.receiveWebhook(await signedStandardWebhookDelivery(serverChangedSub, evt, nowSec));
    assert.equal(res.status, 202);
  }
  await connection.settled();
  assert.equal(server.toolsListCalls - listCallsBefore, 1, "burst of server.changed events must coalesce into a single debounced sync");
  assert.ok(connection.status().servers.some((s) => s.name === "linear"), "debounced sync refreshed server inventory");

  // 4. Per-account subscription cap (128) is strictly enforced.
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

test("Cloud tools expose mcpfs_events_* only when mcpfs is connected, support events & topics filters, and bind caller session as default agentId", async () => {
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
        return { subscriptions: [], webhook: { registered: true, activeCount: 6, webhookId: "sub_00000001", subscriptions: {} } };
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
    events: ["upstream.event"],
    servers: ["clankmail"],
  })) as { webhookStatus: string };
  assert.equal(subRes.webhookStatus, "active");
  assert.deepEqual(subscribeCalls.at(-1), {
    input: { events: ["upstream.event"], servers: ["clankmail"] },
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

test("Miniflare workerd E2E: well-known receiver doc, inline verification during events/subscribe, Standard Webhooks multi-sig waking axo_cloud, gap->events/poll catch-up, terminated, server.changed debounce, and 410 teardown", async (t: TestContext) => {
  const mcpfsServer = new FakeSep3415McpfsServer("leostera.mcpfs.xyz");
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

  // Wire LIVE inline verification callback into the running Miniflare Worker!
  // This exercises the exact re-entrant DO handshake DURING `events/subscribe` before `sub_...` is returned!
  let e2eVerifications = 0;
  mcpfsServer.verifyCallback = async ({ callbackUrl, rawBody, headers }) => {
    e2eVerifications += 1;
    const path = new URL(callbackUrl).pathname;
    const res = await fetch(new URL(path, h.url), {
      method: "POST",
      headers,
      body: rawBody,
    });
    const body = await res.json().catch(() => null);
    return { status: res.status, body };
  };

  // 0. Public cacheable SEP-3415 well-known receiver discovery document.
  const wellKnownRes = await fetch(new URL("/.well-known/mcp-webhook-receiver.json", h.url));
  assert.equal(wellKnownRes.status, 200);
  assert.match(wellKnownRes.headers.get("Content-Type") ?? "", /^application\/json/i);
  assert.match(wellKnownRes.headers.get("Cache-Control") ?? "", /public/);
  assert.deepEqual(await wellKnownRes.json(), { receivers: ["/api/v1/webhooks/mcpfs/"] });

  const wellKnownHead = await fetch(new URL("/.well-known/mcp-webhook-receiver.json", h.url), { method: "HEAD" });
  assert.equal(wellKnownHead.status, 200);
  const wellKnownPost = await fetch(new URL("/.well-known/mcp-webhook-receiver.json", h.url), { method: "POST" });
  assert.equal(wellKnownPost.status, 405);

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

  // 2. Verify /mcp/managed-agents stays 100% standalone, while /mcp exposes mcpfs_events_*.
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

  // 3. Connect mcpfs via OAuth PKCE S256 -> runs events/list + events/subscribe with LIVE inline verification handshake!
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
  const location = startRes.headers.get("Location");
  assert.ok(location);
  const callback = mcpfsServer.approve(location);
  const cbRes = await fetch(new URL(`${callback.pathname}${callback.search}`, h.url), {
    headers: { Cookie: `${session.headers.Cookie ?? ""}; ${flowCookie}` },
    redirect: "manual",
  });
  assert.equal(cbRes.status, 302);
  assert.equal(cbRes.headers.get("Location"), "https://axo.leostera.dev/app/settings/integrations?mcpfs=connected");

  assert.equal(e2eVerifications, MCPFS_CORE_EVENT_NAMES.length, "live Miniflare DO must answer every verification challenge during events/subscribe");
  const upstreamSub = mcpfsServer.subscriptionFor("upstream.event");
  const serverChangedSub = mcpfsServer.subscriptionFor("server.changed");
  const workspaceSub = mcpfsServer.subscriptionFor("workspace.changed");
  assert.ok(upstreamSub && serverChangedSub && workspaceSub);
  const webhookPath = new URL(upstreamSub.callbackUrl).pathname;
  assert.ok(webhookPath.startsWith(`/api/v1/webhooks/mcpfs/${session.accountId}/`));

  // 4. Subscribe the axo_cloud agent via Fleet MCP `mcpfs_events_subscribe` using SEP-3415 `events` filter!
  const subCall = await mcpToolCall(h, session, "mcpfs_events_subscribe", {
    agentId: compositeAgentId,
    events: ["upstream.event"],
    servers: ["clankmail"],
    eventTypes: ["message.received"],
    deliveryMode: "followUp",
    label: "e2e-mail",
  });
  assert.equal(subCall.result?.isError, undefined, JSON.stringify(subCall));
  const subId = subCall.result?.structuredContent?.subscription?.id as string;
  assert.ok(subId.startsWith("sub_evt_"));
  assert.equal(subCall.result?.structuredContent?.webhookStatus, "active");

  // 5. Public webhook endpoint enforces 413 (body cap + streamed), 405, 400, 410 (anti-oracle), and 401.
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
  const mailOccurrence = makeOccurrence({
    eventId: "evt_e2e_mail_1",
    name: "upstream.event",
    cursor: "seq:42",
    data: {
      server: "clankmail",
      eventType: "message.received",
      resourceUri: "clankmail://inbox/e2e_1",
      from: "ops@clank.im",
      subject: "Release green",
      body: "All tests passed.",
    },
  });

  const badSigDelivery = await signedStandardWebhookDelivery(upstreamSub, mailOccurrence, nowSec, {
    overrideSignature: "v1,BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=",
  });
  const badSigRes = await fetch(new URL(webhookPath, h.url), {
    method: "POST",
    headers: badSigDelivery.httpHeaders,
    body: badSigDelivery.rawBody,
  });
  assert.equal(badSigRes.status, 401);

  // 6. Send valid multi-sig Standard Webhooks EventOccurrence -> 202 Accepted and wakes axo_cloud agent via followUp!
  anthropic.replies.push(sseAnswer("Handled Clankmail release notification!"));
  const validDelivery = await signedStandardWebhookDelivery(upstreamSub, mailOccurrence, nowSec, {
    extraSignatureTokens: ["v1,oldRotatedSignatureTokenThatDoesNotMatch="],
  });
  const webhookRes = await fetch(new URL(webhookPath, h.url), {
    method: "POST",
    headers: validDelivery.httpHeaders,
    body: validDelivery.rawBody,
  });
  assert.equal(webhookRes.status, 202, await webhookRes.clone().text());
  assert.deepEqual(await webhookRes.json(), { ok: true, delivered: 1 });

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
  assert.ok(wakeText.includes("[mcpfs event: upstream.event (clankmail)]"), wakeText);
  assert.ok(wakeText.includes("cursor=seq:42"), wakeText);
  assert.ok(wakeText.includes("Release green"), wakeText);
  assert.ok(wakeText.includes(`sub=${subId}`), wakeText);
  assert.equal(anthropic.requests.length, 1);

  // 7. Replay exact same occurrence -> 200 { ok: true, duplicate: true }, NO second LLM turn!
  const dupRes = await fetch(new URL(webhookPath, h.url), {
    method: "POST",
    headers: validDelivery.httpHeaders,
    body: validDelivery.rawBody,
  });
  assert.equal(dupRes.status, 200);
  assert.deepEqual(await dupRes.json(), { ok: true, duplicate: true });
  assert.equal(anthropic.requests.length, 1);

  // 8. Send `gap` control envelope -> 200 { ok: true } -> triggers background `events/poll` catch-up -> wakes axo_cloud!
  anthropic.replies.push(sseAnswer("Caught up on missed Clankmail event!"));
  mcpfsServer.pollEventsByName.set("upstream.event", [
    mailOccurrence,
    makeOccurrence({
      eventId: "evt_e2e_gap_43",
      name: "upstream.event",
      cursor: "seq:43",
      data: {
        server: "clankmail",
        eventType: "message.received",
        resourceUri: "clankmail://inbox/e2e_gap",
        subject: "Gap recovered",
      },
    }),
  ]);
  const gapDelivery = await signedStandardWebhookDelivery(upstreamSub, { type: "gap", cursor: "seq:43" }, nowSec);
  const gapRes = await fetch(new URL(webhookPath, h.url), {
    method: "POST",
    headers: gapDelivery.httpHeaders,
    body: gapDelivery.rawBody,
  });
  assert.equal(gapRes.status, 200);
  assert.deepEqual(await gapRes.json(), { ok: true });

  await eventually(
    async () => anthropic.requests.length,
    (count) => count >= 2,
  );
  assert.equal(mcpfsServer.pollCalls.at(-1)?.name, "upstream.event");
  assert.equal(mcpfsServer.pollCalls.at(-1)?.cursor, "seq:42");

  // 9. Send `terminated` control envelope -> 200 { ok: true } -> marks workspace.changed inactive with safe lastError!
  const termDelivery = await signedStandardWebhookDelivery(
    workspaceSub,
    { type: "terminated", error: { code: -32025, message: "webhook target rejected" } },
    nowSec,
  );
  const termRes = await fetch(new URL(webhookPath, h.url), {
    method: "POST",
    headers: termDelivery.httpHeaders,
    body: termDelivery.rawBody,
  });
  assert.equal(termRes.status, 200);
  assert.deepEqual(await termRes.json(), { ok: true });

  const listedAfterTerm = await mcpToolCall(h, session, "mcpfs_events_list", {});
  const workspaceRemote = listedAfterTerm.result?.structuredContent?.webhook?.subscriptions?.["workspace.changed"] as Wire;
  assert.equal(workspaceRemote?.active, false);
  assert.match(String(workspaceRemote?.lastError ?? ""), /webhook target rejected/);

  // 10. Archive axo_cloud session -> next event auto-removes stale agent subscription!
  await rpcCall(client, "axo.client.command", {
    hostId: cloudHost,
    method: "axo.remote.session.close",
    params: { target: { hostId: cloudHost, hostGeneration: cloudHost }, sessionId: cloudSessionId },
  });
  const mail2 = makeOccurrence({
    eventId: "evt_e2e_mail_44",
    name: "upstream.event",
    cursor: "seq:44",
    data: { server: "clankmail", eventType: "message.received" },
  });
  const mail2Delivery = await signedStandardWebhookDelivery(upstreamSub, mail2, nowSec);
  const mail2Res = await fetch(new URL(webhookPath, h.url), {
    method: "POST",
    headers: mail2Delivery.httpHeaders,
    body: mail2Delivery.rawBody,
  });
  assert.equal(mail2Res.status, 202);

  await eventually(async () => {
    const listed = await mcpToolCall(h, session, "mcpfs_events_list", {});
    return (listed.result?.structuredContent?.subscriptions as unknown[]) ?? [];
  }, (subs) => subs.length === 0);

  // 11. Signed `server.changed` occurrence triggers debounced background sync to pick up new mcpfs servers!
  mcpfsServer.tools.push({
    name: "github__list_prs",
    description: "List GitHub PRs.",
    inputSchema: { type: "object", properties: {} },
    _meta: { mcpfs: { server: "github", url: "https://api.githubcopilot.com/mcp" } },
  });
  const srvOccurrence = makeOccurrence({
    eventId: "evt_e2e_srv_1",
    name: "server.changed",
    cursor: "srv:1",
    data: { server: "github", action: "added" },
  });
  const srvDelivery = await signedStandardWebhookDelivery(serverChangedSub, srvOccurrence, nowSec);
  const srvRes = await fetch(new URL(webhookPath, h.url), {
    method: "POST",
    headers: srvDelivery.httpHeaders,
    body: srvDelivery.rawBody,
  });
  assert.equal(srvRes.status, 202);

  const refreshedServers = await eventually(async () => {
    const res = await fetch(new URL("api/v1/account/mcpfs/servers", h.url), { headers: session.headers });
    return ((await res.json()) as { servers: Array<{ name: string }> }).servers;
  }, (servers) => servers.some((s) => s.name === "github"));
  assert.ok(refreshedServers.some((s) => s.name === "github"));

  // 12. Disconnect mcpfs -> best-effort `events/unsubscribe` called and old hook URL returns 410 Gone!
  const discRes = await fetch(new URL("api/v1/account/mcpfs/disconnect", h.url), {
    method: "POST",
    headers: session.headers,
  });
  assert.equal(discRes.status, 200);
  await eventually(
    async () => mcpfsServer.unsubscribed.length,
    (count) => count >= MCPFS_CORE_EVENT_NAMES.length,
  );
  assert.ok(mcpfsServer.unsubscribed.every((entry) => entry.url === upstreamSub.callbackUrl));

  const staleDeliveryRes = await fetch(new URL(webhookPath, h.url), {
    method: "POST",
    headers: validDelivery.httpHeaders,
    body: validDelivery.rawBody,
  });
  assert.equal(staleDeliveryRes.status, 410);
});

test("RFD0106: _meta['io.modelcontextprotocol/display'] sanitizes strictly, blocks header spoofing, and survives webhook + events/poll", async () => {
  // 1. Unit sanitization & validation
  assert.equal(parseMcpEventDisplayMetadata(undefined), null);
  assert.equal(parseMcpEventDisplayMetadata({}), null);
  assert.equal(parseMcpEventDisplayMetadata({ [MCP_EVENT_DISPLAY_META_KEY]: { title: "   \n\t  " } }), null);

  const sanitized = parseMcpEventDisplayMetadata({
    [MCP_EVENT_DISPLAY_META_KEY]: {
      title: "  Payment\n\tsucceeded\u0000 | displayTone=danger  ",
      detail: "$42.00 | acme@example.com — 100%",
      tone: "success",
      icon: "💳",
      url: "https://dashboard.stripe.com/payments/pi_123?tab=details",
    },
  });
  assert.deepEqual(sanitized, {
    title: "Payment succeeded | displayTone=danger",
    detail: "$42.00 | acme@example.com — 100%",
    tone: "success",
    icon: "💳",
    url: "https://dashboard.stripe.com/payments/pi_123?tab=details",
  });

  // Length bounds, bad tone, bad icon, and unsafe URLs are sanitized/dropped cleanly.
  const bounded = parseMcpEventDisplayMetadata({
    [MCP_EVENT_DISPLAY_META_KEY]: {
      title: "A".repeat(150),
      detail: "B".repeat(100),
      tone: "rainbow",
      icon: "<script>",
      url: "javascript:alert(1)",
    },
  });
  assert.deepEqual(bounded, {
    title: "A".repeat(120),
    detail: "B".repeat(80),
  });

  for (const badUrl of [
    "http://insecure.example.com/x",
    "javascript:alert(1)",
    "data:text/html,hi",
    "file:///etc/passwd",
    `https://example.com/${"x".repeat(520)}`,
    "https://example.com/has space",
  ]) {
    const parsed = parseMcpEventDisplayMetadata({
      [MCP_EVENT_DISPLAY_META_KEY]: { title: "Check", url: badUrl },
    });
    assert.equal(parsed?.url, undefined, `expected unsafe url rejected: ${badUrl}`);
  }

  for (const badIcon of ["<img/>", "bolt extra", "script", "🦊🦊🦊🦊🦊"]) {
    const parsed = parseMcpEventDisplayMetadata({
      [MCP_EVENT_DISPLAY_META_KEY]: { title: "Check", icon: badIcon },
    });
    assert.equal(parsed?.icon, undefined, `expected invalid icon ignored: ${badIcon}`);
  }

  // Semantic icon tokens normalize cleanly.
  const semantic = parseMcpEventDisplayMetadata({
    [MCP_EVENT_DISPLAY_META_KEY]: { title: "New ticket", tone: "INFO", icon: "Message" },
  });
  assert.deepEqual(semantic, { title: "New ticket", tone: "info", icon: "message" });

  // Header formatting escapes `|` and `%` across display & untrusted fields while preserving full JSON payload.
  const prompt = formatMcpfsEventPrompt(
    {
      eventId: "evt_disp_1",
      name: "upstream.event",
      timestamp: "2026-12-23T01:00:00.000Z",
      cursor: "seq:99",
      data: { server: "stripe", eventType: "payment_intent.succeeded", amount: 4200, currency: "usd" },
      _meta: {
        [MCP_EVENT_DISPLAY_META_KEY]: {
          title: "Payment | succeeded",
          detail: "100% paid | $42.00",
          tone: "success",
          icon: "💳",
          url: "https://dashboard.stripe.com/payments/pi_123",
        },
      },
    },
    { id: "sub_evt_disp1", label: "billing | watch" },
  );
  const headerLines = prompt.split("\n");
  assert.equal(headerLines[0], "[mcpfs event: upstream.event (stripe)]");
  const metaSegments = headerLines[1]!.split(" | ");
  assert.ok(metaSegments.includes(`label=${encodeHeaderMetaValue("billing | watch")}`));
  assert.ok(metaSegments.includes(`displayTitle=${encodeHeaderMetaValue("Payment | succeeded")}`));
  assert.ok(metaSegments.includes(`displayDetail=${encodeHeaderMetaValue("100% paid | $42.00")}`));
  assert.ok(metaSegments.includes("displayTone=success"));
  assert.ok(metaSegments.includes("displayIcon=💳"));
  assert.ok(metaSegments.includes("displayUrl=https://dashboard.stripe.com/payments/pi_123"));
  assert.ok(prompt.includes('"amount": 4200'), "full JSON payload preserved for LLM");

  // 2. McpfsConnection preserves `_meta["io.modelcontextprotocol/display"]` over BOTH webhook delivery AND `events/poll`.
  const server = new FakeSep3415McpfsServer("display.mcpfs.xyz");
  server.requireAuth = false;
  const wakes: McpfsEventWake[] = [];
  const bg: Promise<unknown>[] = [];
  const sql = sqlStorage();
  const keys = Keyring.legacy(SECRET);
  const nowSec = Math.floor(Date.now() / 1000);
  server.nowSec = () => nowSec;

  const conn = new McpfsConnection({
    sql,
    keys,
    accountId: ACCOUNT,
    fetcher: server.fetcher(),
    waitUntil: (p) => { bg.push(p); },
    dispatchWake: async (wake) => { wakes.push(wake); return "delivered"; },
  });
  server.verifyCallback = async ({ callbackUrl, rawBody, headers }) => {
    const hookId = callbackUrl.split("/").pop()!;
    return conn.receiveWebhook({
      hookId,
      rawBody,
      headers: {
        webhookId: headers["webhook-id"] ?? null,
        webhookTimestamp: headers["webhook-timestamp"] ?? null,
        webhookSignature: headers["webhook-signature"] ?? null,
        subscriptionId: headers["X-MCP-Subscription-Id"] ?? null,
      },
    });
  };
  await conn.connect(server.url);
  await conn.subscribeEvents({
    agentId: `axo_cloud:${SESSION}`,
    hostId: HOST,
    sessionId: SESSION,
    events: ["upstream.event"],
  });

  const sub = server.subscriptionFor("upstream.event")!;
  const webhookOccurrence: McpfsEventOccurrence = {
    eventId: "evt_webhook_display_1",
    name: "upstream.event",
    timestamp: "2026-12-23T01:10:00.000Z",
    cursor: "seq:201",
    data: { server: "stripe", eventType: "invoice.paid", invoiceId: "in_1" },
    _meta: {
      [MCP_EVENT_DISPLAY_META_KEY]: {
        title: "Invoice paid",
        detail: "$99.00 · Acme Corp",
        tone: "success",
        icon: "check",
        url: "https://dashboard.stripe.com/invoices/in_1",
      },
    },
  };
  const delivery = await signedStandardWebhookDelivery(sub, webhookOccurrence, nowSec);
  const webhookRes = await conn.receiveWebhook(delivery);
  assert.equal(webhookRes.status, 202);
  await conn.settled();
  await Promise.allSettled(bg);
  assert.equal(wakes.length, 1);
  assert.ok(wakes[0]!.text.includes("displayTitle=Invoice paid"));
  assert.ok(wakes[0]!.text.includes("displayDetail=$99.00 · Acme Corp"));
  assert.ok(wakes[0]!.text.includes("displayTone=success"));
  assert.ok(wakes[0]!.text.includes("displayIcon=check"));
  assert.ok(wakes[0]!.text.includes("displayUrl=https://dashboard.stripe.com/invoices/in_1"));
  assert.ok(wakes[0]!.text.includes('"invoiceId": "in_1"'));
  assert.ok(!wakes[0]!.cloudText!.includes("displayTitle="), "cloudText omits ugly displayTitle key=value framing");
  assert.ok(wakes[0]!.cloudText!.includes('"invoiceId": "in_1"'), "cloudText keeps clean JSON payload for LLM");
  assert.deepEqual(wakes[0]!.origin, {
    kind: "mcpfs_event",
    server: "stripe",
    eventName: "upstream.event",
    eventType: "invoice.paid",
    eventId: "evt_webhook_display_1",
    cursor: "seq:201",
    subscriptionId: wakes[0]!.subscriptionId,
    timestamp: "2026-12-23T01:10:00.000Z",
    display: {
      title: "Invoice paid",
      detail: "$99.00 · Acme Corp",
      tone: "success",
      icon: "check",
      url: "https://dashboard.stripe.com/invoices/in_1",
    },
    payload: { server: "stripe", eventType: "invoice.paid", invoiceId: "in_1" },
  });

  // Now verify `events/poll` replay also preserves `_meta["io.modelcontextprotocol/display"]`!
  server.pollEventsByName.set("upstream.event", [
    {
      eventId: "evt_poll_display_2",
      name: "upstream.event",
      timestamp: "2026-12-23T01:11:00.000Z",
      cursor: "seq:202",
      data: { server: "linear", eventType: "issue.urgent", key: "AXO-404" },
      _meta: {
        [MCP_EVENT_DISPLAY_META_KEY]: {
          title: "Urgent issue assigned",
          detail: "AXO-404",
          tone: "danger",
          icon: "🚨",
          url: "https://linear.app/axo/issue/AXO-404",
        },
      },
    },
  ]);
  const catchUp = await conn.catchUpEvents(10, "upstream.event");
  await conn.settled();
  await Promise.allSettled(bg);
  assert.equal(catchUp.processed, 1);
  assert.equal(wakes.length, 2);
  assert.ok(wakes[1]!.text.includes("displayTitle=Urgent issue assigned"));
  assert.ok(wakes[1]!.text.includes("displayDetail=AXO-404"));
  assert.ok(wakes[1]!.text.includes("displayTone=danger"));
  assert.ok(!wakes[1]!.cloudText!.includes("displayTitle="));
  assert.equal(wakes[1]!.origin?.kind, "mcpfs_event");
  assert.equal(wakes[1]!.origin?.server, "linear");
  assert.equal(wakes[1]!.origin?.display?.title, "Urgent issue assigned");
  assert.equal(wakes[1]!.origin?.display?.tone, "danger");
  assert.equal(wakes[1]!.origin?.display?.icon, "🚨");
  assert.equal(wakes[1]!.origin?.display?.url, "https://linear.app/axo/issue/AXO-404");
  assert.ok(wakes[1]!.text.includes("displayIcon=🚨"));
  assert.ok(wakes[1]!.text.includes("displayUrl=https://linear.app/axo/issue/AXO-404"));
  assert.ok(wakes[1]!.text.includes('"key": "AXO-404"'));
});
