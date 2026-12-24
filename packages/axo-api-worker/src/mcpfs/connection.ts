import { pkceChallenge } from "@axo/apps";
import {
  extractMcpAppResourceMeta,
  isMcpAppHtmlMimeType,
  MCP_APP_UPSTREAM_DETAILS_VERSION,
  MCP_APP_UPSTREAM_LIMITS,
  MCPFS_UI_TOOL_CALL_LIMITS,
  mcpAppUiUriSchema,
  mcpfsResourceReadPath,
  mcpfsServerNameSchema,
  mcpfsUiToolCallRequestSchema,
  normalizeMcpAppHtmlMimeType,
  sanitizeMcpAppCallToolResult,
  sanitizeMcpAppToolArguments,
  sanitizeMcpAppToolMeta,
  sanitizeMcpAppToolVisibility,
  type McpAppToolMeta,
  type McpAppUpstreamDetails,
  type McpfsServerState,
  type McpfsServerSummary,
  type McpfsServersResponse,
  type McpfsState,
  type McpfsStatus,
  type McpfsUiResourceResponse,
  type McpfsUiResourceSummary,
  type McpfsUiResourcesResponse,
  type McpfsUiToolCallRequest,
  type McpfsUiToolCallResponse,
  type McpfsUiToolsResponse,
} from "@axo/protocol";
import { recordApiEvent } from "../observability";
import { addColumns } from "../schema";
import {
  callMcpfsTool,
  callMcpfsToolRaw,
  decodeBoundedUtf8Base64,
  initializeMcpfs,
  listMcpfsEvents,
  listMcpfsResources,
  listMcpfsTools,
  MCP_EVENTS_ERROR_CODES,
  MCPFS_CALL_DEFAULT_TIMEOUT_MS,
  MCPFS_CALL_MAX_TIMEOUT_MS,
  MCPFS_SYNC_TIMEOUT_MS,
  McpfsAuthRequired,
  McpfsOutcomeUnknown,
  McpfsTransportError,
  pollMcpfsEvents,
  readMcpfsResource,
  subscribeMcpfsEvent,
  unsubscribeMcpfsEvent,
  type McpfsEventOccurrence,
  type McpfsSession,
  type McpfsUpstreamTool,
} from "./client";
import {
  classifyMcpEventsError,
  constantTimeEqual,
  decodeWebhookSecretKey,
  extractSafeTerminatedError,
  findRemoteSubscriptionById,
  buildMcpfsEventOrigin,
  formatMcpfsEventPrompt,
  generateWebhookHookId,
  generateWebhookSecret,
  isEventsUnsupportedError,
  MCPFS_CORE_EVENT_NAME_SET,
  MCPFS_SERVER_SYNC_DEBOUNCE_MS,
  MCPFS_WEBHOOK_PATH_PREFIX,
  MCPFS_WEBHOOK_SECRET_BYTES,
  MCPFS_WEBHOOK_TIMESTAMP_SKEW_SECONDS,
  mcpEventsGapEnvelopeSchema,
  mcpEventsOccurrenceSchema,
  mcpEventsTerminatedEnvelopeSchema,
  mcpEventsVerificationEnvelopeSchema,
  McpfsEventDedupStore,
  mcpfsEventRequestId,
  McpfsEventSubscriptionStore,
  parseRemoteSubscriptions,
  safeEventErrorText,
  verifyStandardWebhookSignature,
  type McpfsCatchUpResult,
  type McpfsEventDeliveryMode,
  type McpfsEventTopic,
  type McpfsEventWake,
  type McpfsEventWakeOutcome,
  type McpfsWebhookHeaders,
  type McpfsWebhookResult,
  type McpfsWebhookStatus,
  type McpfsWebhookSummary,
  type StoredMcpfsEventSubscription,
  type StoredRemoteEventSubscriptions,
} from "./events";
import {
  createMcpfsPkceVerifier,
  discoverMcpfsOAuth,
  MCPFS_CALLBACK_URL,
  MCPFS_SETTINGS_URL,
  MCPFS_START_PATH,
  mcpfsAuthorizationUrl,
  McpfsGrantRefused,
  normalizeMcpfsEndpoint,
  redeemMcpfsCode,
  refreshMcpfsGrant,
  registerMcpfsClient,
  type McpfsClientCredentials,
  type McpfsDiscovery,
  type McpfsGrant,
} from "./oauth";

/** Background refresh threshold for cached mcpfs server/tool inventory. */
export const MCPFS_STALE_MS = 15 * 60 * 1000;
/** Timeout for interactive MCP App `POST /api/v1/account/mcpfs/tools/call` requests. */
export const MCPFS_UI_TOOL_CALL_TIMEOUT_MS = 30_000;
/** OAuth flow validity window. */
export const MCPFS_FLOW_LIFETIME_MS = 10 * 60 * 1000;
/** How long expired flow nonces are remembered so re-opening starts a fresh flow. */
export const MCPFS_FLOW_REMEMBERED_MS = 30 * 24 * 60 * 60 * 1000;
/** Access tokens within this window of expiry are proactively renewed if refreshable. */
const EXPIRY_MARGIN_MS = 60_000;

const AXO_FLEET_SIGNATURE_TOOLS = new Set([
  "hosts_list",
  "agents_list",
  "agents_create",
  "agents_prompt",
  "sessions_list",
  "projects_list",
  "elicitation_create",
]);

type ConnectionRow = {
  singleton: number;
  endpoint_url: string;
  dashboard_url: string;
  discovery_json: string | null;
  client_sealed: string | null;
  grant_sealed: string | null;
  grant_generation: number;
  servers_json: string;
  tools_cache_json: string | null;
  synced_at: number | null;
  last_error: string | null;
  needs_sign_in: number;
  webhook_id: string | null;
  webhook_hook_id: string | null;
  webhook_secret_sealed: string | null;
  webhook_subscriptions_json: string | null;
  last_delivered_seq: number;
  created_at: number;
  updated_at: number;
};

type FlowRow = {
  nonce: string;
  endpoint_url: string;
  verifier: string;
  created_at: number;
  opened: number;
  redeemed: number;
};

export type CachedMcpfsTool = {
  server: string;
  tool: string;
  upstreamName: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  nativeInAxoCloud: boolean;
  ui?: McpAppToolMeta;
  /** Independent copy of `_meta.ui.visibility` so app-only tools stay hidden from the model even without `resourceUri`. */
  uiVisibility?: Array<"model" | "app">;
  /** Fail-closed flag set when `_meta.ui` is malformed or `_meta.ui.visibility` excludes `"model"`. */
  modelHidden?: boolean;
  /** Fail-closed flag set when `_meta.ui` is malformed or `_meta.ui.visibility` excludes `"app"`. */
  appHidden?: boolean;
  /** Marker confirming visibility flags were computed with fail-closed rules. */
  visibilityChecked?: boolean;
};

export type McpfsSearchQuery = {
  server?: string;
  query: string;
  limit?: number;
  offset?: number;
};

export type McpfsSearchResult = {
  tools: Array<{
    server: string;
    tool: string;
    title: string;
    description: string;
    inputSchema: Record<string, unknown>;
    _meta?: { ui: McpAppToolMeta };
  }>;
  total: number;
  nextOffset?: number;
  syncedAt: string | null;
};

export type McpfsToolCallDetailedResult = {
  output: unknown;
  _meta?: Record<string, unknown>;
  mcpApp?: McpAppUpstreamDetails;
};

export type McpfsReadUiResourceOutcome =
  | { ok: true; resource: McpfsUiResourceResponse }
  | { ok: false; status: number; error: string };

export type McpfsCallUiToolOutcome =
  | { ok: true; result: McpfsUiToolCallResponse }
  | { ok: false; status: 400 | 403 | 404 | 409 | 413 | 429 | 501 | 502 | 504; error: string };

export type McpfsCallRequest = {
  hostId: string;
  sessionId: string;
  callId: string;
  server: string;
  tool: string;
  args: Record<string, unknown>;
  timeoutMs?: number;
};

export type McpfsOpenedFlow = {
  authorizeUrl: string;
  nonce: string;
};

export type McpfsSealer = {
  seal(purpose: string, value: unknown): Promise<string>;
  unseal(purpose: string, token: string, maxBytes?: number): Promise<unknown>;
};

export type McpfsCallAuditLog = {
  start(
    call: {
      callId: string;
      sessionId: string | null;
      hostId: string | null;
      service: string;
      tool: string;
      targetHostId: string | null;
      input: unknown;
    },
    now?: number,
  ): Promise<void>;
  finish(callId: string, outcome: "ok" | "error" | "unknown", error: string | null, now?: number): Promise<void>;
};

export type McpfsConnectionDeps = {
  sql: SqlStorage;
  keys: McpfsSealer;
  accountId: string;
  fetcher: typeof fetch;
  waitUntil(promise: Promise<unknown>): void;
  log?: McpfsCallAuditLog;
  now?: () => number;
  axoOrigin?: string;
  serverSyncDebounceMs?: number;
  dispatchWake?: (wake: McpfsEventWake) => Promise<McpfsEventWakeOutcome>;
};

const WEBHOOK_HTTP_TIMEOUT_MS = 15_000;
const MAX_EVENTS_POLL_PAGES = 10;
const MAX_UI_BINDINGS = 512;
const MAX_CONCURRENT_UI_CALLS = 6;

/**
 * Owns the single account-level `mcpfs` connection inside `AxoAccountManager` (RFD0104)
 * and its signed webhook / agent event subscriptions (RFD0105).
 *
 * All OAuth clients, grants, webhook secrets, and PKCE verifiers remain inside the Durable Object
 * sealed with account-bound AAD (`mcpfs-client\0<accountId>`, `mcpfs-grant\0<accountId>`,
 * `mcpfs-webhook-secret\0<accountId>`).
 */
export class McpfsConnection {
  private rowCache: ConnectionRow | null | undefined = undefined;
  private sessionCache: McpfsSession | null = null;
  private syncInFlight: { running: Promise<void>; again: boolean } | null = null;
  private refreshInFlight: { generation: number; promise: Promise<McpfsGrant | null> } | null = null;
  private webhookEnsureInFlight: { generation: number; promise: Promise<McpfsWebhookStatus> } | null = null;
  private serverSyncPending: Promise<void> | null = null;
  private serverSyncStarted = false;
  private serverSyncDirty = false;
  private readonly gapPollsInFlight = new Map<string, Promise<void>>();
  private readonly pendingTasks = new Set<Promise<unknown>>();
  private readonly activeCalls = new Map<string, AbortController>();
  private activeUiCalls = 0;
  private readonly subscriptions: McpfsEventSubscriptionStore;
  private readonly dedup: McpfsEventDedupStore;

  constructor(private readonly deps: McpfsConnectionDeps) {
    deps.sql.exec(`CREATE TABLE IF NOT EXISTS mcpfs_connection (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      endpoint_url TEXT NOT NULL,
      dashboard_url TEXT NOT NULL,
      discovery_json TEXT,
      client_sealed TEXT,
      grant_sealed TEXT,
      grant_generation INTEGER NOT NULL DEFAULT 0,
      servers_json TEXT NOT NULL DEFAULT '[]',
      tools_cache_json TEXT,
      synced_at REAL,
      last_error TEXT,
      needs_sign_in INTEGER NOT NULL DEFAULT 0,
      webhook_id TEXT,
      webhook_hook_id TEXT,
      webhook_secret_sealed TEXT,
      webhook_subscriptions_json TEXT,
      last_delivered_seq INTEGER NOT NULL DEFAULT 0,
      created_at REAL NOT NULL,
      updated_at REAL NOT NULL
    )`);
    addColumns(deps.sql, "mcpfs_connection", {
      webhook_id: "TEXT",
      webhook_hook_id: "TEXT",
      webhook_secret_sealed: "TEXT",
      webhook_subscriptions_json: "TEXT",
      last_delivered_seq: "INTEGER NOT NULL DEFAULT 0",
    });
    deps.sql.exec(`CREATE TABLE IF NOT EXISTS mcpfs_oauth_flows (
      nonce TEXT PRIMARY KEY,
      endpoint_url TEXT NOT NULL,
      verifier TEXT NOT NULL,
      created_at REAL NOT NULL,
      opened INTEGER NOT NULL DEFAULT 0,
      redeemed INTEGER NOT NULL DEFAULT 0
    )`);
    deps.sql.exec(`CREATE TABLE IF NOT EXISTS mcpfs_ui_bindings (
      resource_uri TEXT NOT NULL,
      server TEXT NOT NULL,
      seen_at REAL NOT NULL,
      PRIMARY KEY (resource_uri, server)
    )`);
    this.subscriptions = new McpfsEventSubscriptionStore(deps.sql);
    this.dedup = new McpfsEventDedupStore(deps.sql);
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private readRow(): ConnectionRow | null {
    if (this.rowCache !== undefined) return this.rowCache;
    const row = this.deps.sql.exec<ConnectionRow>("SELECT * FROM mcpfs_connection WHERE singleton = 1").toArray()[0] ?? null;
    this.rowCache = row;
    return row;
  }

  private invalidateCache(): void {
    this.rowCache = undefined;
  }

  /** Fast check used by Axo Cloud turn setup without forcing network I/O. */
  isConnected(): boolean {
    const row = this.readRow();
    return row !== null && deriveState(row) === "ready";
  }

  /** Current account-level status (secret-free). */
  status(): McpfsStatus {
    const row = this.readRow();
    if (!row) {
      return {
        connected: false,
        endpointUrl: null,
        dashboardUrl: null,
        state: "disconnected",
        servers: [],
        toolCount: 0,
        syncedAt: null,
        lastError: null,
      };
    }
    const state = deriveState(row);
    const servers = parseServers(row.servers_json);
    const tools = parseTools(row.tools_cache_json);
    return {
      connected: state === "ready",
      endpointUrl: row.endpoint_url,
      dashboardUrl: row.dashboard_url,
      state,
      servers,
      toolCount: tools.length,
      syncedAt: row.synced_at === null ? null : new Date(row.synced_at).toISOString(),
      lastError: row.last_error,
    };
  }

  /** Lightweight summary for `/api/v1/account/mcpfs/servers` and Cloud `mcpfs_servers`. */
  cloudServers(): McpfsServersResponse {
    const row = this.readRow();
    if (row && deriveState(row) === "ready" && (row.synced_at === null || this.now() - row.synced_at > MCPFS_STALE_MS)) {
      this.requestSync();
    }
    const current = this.status();
    return {
      connected: current.connected,
      endpointUrl: current.endpointUrl,
      dashboardUrl: current.dashboardUrl,
      state: current.state,
      servers: current.servers,
      syncedAt: current.syncedAt,
      lastError: current.lastError,
    };
  }

  /**
   * Connects or switches the account's `mcpfs` endpoint.
   * Tries an immediate sync first (for unauthenticated dev servers); on HTTP 401 discovers
   * RFC 9728/8414 metadata, registers a public OAuth client respecting `grant_types_supported`,
   * and returns a browser `signInUrl`.
   */
  async connect(rawUrl: string): Promise<{ status: McpfsStatus; signInUrl: string | null }> {
    const { endpointUrl, dashboardUrl } = normalizeMcpfsEndpoint(rawUrl);
    const now = this.now();
    const prior = this.readRow();
    if (prior?.webhook_hook_id && prior.endpoint_url !== endpointUrl) {
      const priorSubs = parseRemoteSubscriptions(prior.webhook_subscriptions_json);
      if (Object.keys(priorSubs).length > 0) {
        this.scheduleEventsUnsubscribe(prior.endpoint_url, prior.webhook_hook_id, Object.keys(priorSubs), prior.grant_sealed);
      }
    }
    const nextGeneration = (prior?.grant_generation ?? 0) + 1;

    this.deps.sql.exec("DELETE FROM mcpfs_oauth_flows");
    this.deps.sql.exec("DELETE FROM mcpfs_ui_bindings");
    this.dedup.clear();
    if (prior && prior.endpoint_url !== endpointUrl) {
      for (const controller of this.activeCalls.values()) {
        controller.abort(new Error("mcpfs endpoint changed"));
      }
      this.activeCalls.clear();
    }
    this.deps.sql.exec(
      `INSERT INTO mcpfs_connection (
        singleton, endpoint_url, dashboard_url, discovery_json, client_sealed, grant_sealed,
        grant_generation, servers_json, tools_cache_json, synced_at, last_error, needs_sign_in,
        webhook_id, webhook_hook_id, webhook_secret_sealed, webhook_subscriptions_json, last_delivered_seq,
        created_at, updated_at
      ) VALUES (1, ?, ?, NULL, NULL, NULL, ?, '[]', NULL, NULL, NULL, 0, NULL, NULL, NULL, NULL, 0, ?, ?)
      ON CONFLICT(singleton) DO UPDATE SET
        endpoint_url = excluded.endpoint_url,
        dashboard_url = excluded.dashboard_url,
        discovery_json = NULL,
        client_sealed = NULL,
        grant_sealed = NULL,
        grant_generation = excluded.grant_generation,
        servers_json = '[]',
        tools_cache_json = NULL,
        synced_at = NULL,
        last_error = NULL,
        needs_sign_in = 0,
        webhook_id = NULL,
        webhook_hook_id = NULL,
        webhook_secret_sealed = NULL,
        webhook_subscriptions_json = NULL,
        last_delivered_seq = 0,
        updated_at = excluded.updated_at`,
      endpointUrl,
      dashboardUrl,
      nextGeneration,
      now,
      now,
    );
    this.invalidateCache();
    this.sessionCache = null;
    this.webhookEnsureInFlight = null;

    try {
      await this.performSync(false);
      recordApiEvent({ event: "mcpfs_oauth", stage: "connect", outcome: "ok" });
      return { status: this.status(), signInUrl: null };
    } catch (error) {
      if (error instanceof McpfsAuthRequired) {
        const signInUrl = await this.prepareSignIn(error.wwwAuthenticate, true);
        recordApiEvent({ event: "mcpfs_oauth", stage: "connect", outcome: "needs_sign_in" });
        return { status: this.status(), signInUrl };
      }
      this.setError(error);
      recordApiEvent({ event: "mcpfs_oauth", stage: "connect", outcome: "error" });
      throw error;
    }
  }

  /** Mints a fresh OAuth sign-in URL for the configured mcpfs endpoint. */
  async reconnect(): Promise<{ status: McpfsStatus; signInUrl: string }> {
    const row = this.readRow();
    if (!row) throw new Error("No mcpfs server is configured yet.");
    try {
      const signInUrl = await this.prepareSignIn(null, row.needs_sign_in === 1);
      recordApiEvent({ event: "mcpfs_oauth", stage: "reconnect", outcome: "needs_sign_in" });
      return { status: this.status(), signInUrl };
    } catch (error) {
      this.setError(error);
      recordApiEvent({ event: "mcpfs_oauth", stage: "reconnect", outcome: "error" });
      throw error;
    }
  }

  /** Refreshes the cached server list and tool index from `mcpfs`. */
  async sync(): Promise<McpfsStatus> {
    const row = this.readRow();
    if (!row) throw new Error("No mcpfs server is configured yet.");
    const started = this.now();
    try {
      await this.performSync(true);
      const current = this.status();
      recordApiEvent({
        event: "mcpfs_sync",
        outcome: "ok",
        servers: current.servers.length,
        tools: current.toolCount,
        durationMs: Math.max(0, this.now() - started),
      });
      return current;
    } catch (error) {
      if (error instanceof McpfsAuthRequired) {
        const latest = this.readRow();
        if (latest) {
          this.dropGrant(latest.grant_generation, "mcpfs requires sign-in again");
        }
        recordApiEvent({ event: "mcpfs_sync", outcome: "needs_sign_in", durationMs: Math.max(0, this.now() - started) });
        return this.status();
      }
      this.setError(error);
      recordApiEvent({ event: "mcpfs_sync", outcome: "error", durationMs: Math.max(0, this.now() - started) });
      return this.status();
    }
  }

  /** Disconnects `mcpfs`, best-effort sends `events/unsubscribe`, and wipes all local credentials & webhook state. */
  disconnect(): McpfsStatus {
    const prior = this.readRow();
    if (prior?.webhook_hook_id) {
      const priorSubs = parseRemoteSubscriptions(prior.webhook_subscriptions_json);
      if (Object.keys(priorSubs).length > 0) {
        this.scheduleEventsUnsubscribe(prior.endpoint_url, prior.webhook_hook_id, Object.keys(priorSubs), prior.grant_sealed);
      }
    }
    this.deps.sql.exec("DELETE FROM mcpfs_connection");
    this.deps.sql.exec("DELETE FROM mcpfs_oauth_flows");
    this.deps.sql.exec("DELETE FROM mcpfs_ui_bindings");
    this.dedup.clear();
    this.invalidateCache();
    this.sessionCache = null;
    this.refreshInFlight = null;
    this.webhookEnsureInFlight = null;
    this.serverSyncDirty = false;
    this.gapPollsInFlight.clear();
    for (const controller of this.activeCalls.values()) {
      controller.abort(new Error("mcpfs disconnected"));
    }
    this.activeCalls.clear();
    return this.status();
  }

  /** Browser opened `/api/v1/account/mcpfs/oauth/start?flow=<nonce>`. */
  async openFlow(nonce: string): Promise<McpfsOpenedFlow | null> {
    const remembered = this.deps.sql.exec<{ endpoint_url: string }>(
      "SELECT endpoint_url FROM mcpfs_oauth_flows WHERE nonce = ?",
      nonce,
    ).toArray()[0];
    if (!remembered) return null;

    const row = this.readRow();
    if (!row || row.endpoint_url !== remembered.endpoint_url || !row.discovery_json || !row.client_sealed) {
      return null;
    }
    const client = await this.openClient(row.client_sealed);
    if (!client) return null;

    const live = this.readLiveFlow(nonce);
    if (!live || live.opened) {
      const freshNonce = this.createFlow(row.endpoint_url, createMcpfsPkceVerifier());
      return this.openFlow(freshNonce);
    }

    this.deps.sql.exec("UPDATE mcpfs_oauth_flows SET opened = 1 WHERE nonce = ?", nonce);
    const challenge = await pkceChallenge(live.verifier);
    const state = await this.deps.keys.seal("mcpfs-oauth-state", {
      accountId: this.deps.accountId,
      nonce,
    });
    const discovery = JSON.parse(row.discovery_json) as McpfsDiscovery;
    return {
      authorizeUrl: mcpfsAuthorizationUrl(discovery, client, challenge, state),
      nonce,
    };
  }

  /** Provider redirected browser back to `/api/v1/account/mcpfs/oauth/callback`. */
  async completeFlow(nonce: string, code: string): Promise<{ ok: true } | { error: string }> {
    const flow = this.readLiveFlow(nonce);
    if (!flow || !flow.opened || flow.redeemed) {
      recordApiEvent({ event: "mcpfs_oauth", stage: "callback", outcome: "refused" });
      return { error: "This mcpfs sign-in link was already used or has expired." };
    }
    this.deps.sql.exec("UPDATE mcpfs_oauth_flows SET redeemed = 1 WHERE nonce = ?", nonce);

    const row = this.readRow();
    if (!row || row.endpoint_url !== flow.endpoint_url || !row.discovery_json || !row.client_sealed) {
      recordApiEvent({ event: "mcpfs_oauth", stage: "callback", outcome: "error" });
      return { error: "This mcpfs connection was changed or removed before sign-in finished." };
    }
    const client = await this.openClient(row.client_sealed);
    if (!client) {
      recordApiEvent({ event: "mcpfs_oauth", stage: "callback", outcome: "error" });
      return { error: "mcpfs OAuth client credentials are unavailable; try connecting again." };
    }

    let grant: McpfsGrant;
    try {
      const discovery = JSON.parse(row.discovery_json) as McpfsDiscovery;
      grant = await redeemMcpfsCode(discovery, client, code, flow.verifier, this.deps.fetcher, this.now());
    } catch (error) {
      this.setError(error);
      recordApiEvent({
        event: "mcpfs_oauth",
        stage: "callback",
        outcome: error instanceof McpfsGrantRefused ? "refused" : "error",
      });
      return { error: "mcpfs did not accept the sign-in authorization code." };
    }

    const sealed = await this.seal("grant", grant);
    this.deps.sql.exec(
      `UPDATE mcpfs_connection
       SET grant_sealed = ?, grant_generation = grant_generation + 1, needs_sign_in = 0, last_error = NULL, updated_at = ?
       WHERE singleton = 1`,
      sealed,
      this.now(),
    );
    this.invalidateCache();
    this.sessionCache = null;
    recordApiEvent({ event: "mcpfs_oauth", stage: "callback", outcome: "ok" });

    // Populate server/tool index immediately so the Settings page renders live servers right away.
    try {
      await this.performSync(false);
    } catch (error) {
      // Sign-in succeeded; record sync error so the user sees it without failing OAuth callback.
      this.setError(error);
    }
    return { ok: true };
  }

  /** Searches the cached tool index; excludes Axo's self-mount by default unless `server` is explicitly passed. */
  searchCloudTools(input: McpfsSearchQuery): McpfsSearchResult {
    const row = this.readRow();
    if (!row || deriveState(row) !== "ready") {
      throw new Error(`mcpfs is not connected; connect it in Settings → Integrations (${MCPFS_SETTINGS_URL}).`);
    }
    if (row.synced_at === null || this.now() - row.synced_at > MCPFS_STALE_MS) {
      this.requestSync();
    }

    const limit = input.limit === undefined ? 10 : input.limit;
    if (!Number.isInteger(limit) || limit < 1 || limit > 10) {
      throw new Error("limit must be an integer from 1 to 10");
    }
    const offset = input.offset === undefined ? 0 : input.offset;
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new Error("offset must be a nonnegative safe integer");
    }
    if (typeof input.query !== "string") {
      throw new Error("query must be a string");
    }

    const explicitServer = typeof input.server === "string" && input.server.trim().length > 0
      ? input.server.trim().toLowerCase()
      : null;
    const terms = input.query.toLowerCase().trim().split(/\s+/).filter(Boolean);
    const tools = parseTools(row.tools_cache_json);

    const scored: Array<{ entry: CachedMcpfsTool; score: number }> = [];
    for (const entry of tools) {
      // MCP Apps spec: tools whose visibility excludes "model" (e.g. ["app"]) are app-only and hidden from the model.
      if (isModelHiddenTool(entry)) continue;
      if (explicitServer !== null) {
        if (entry.server.toLowerCase() !== explicitServer) continue;
      } else if (entry.nativeInAxoCloud) {
        // Deduplicate self-mounted Axo Fleet MCP unless the caller explicitly asks for `server: "axo"`.
        continue;
      }

      let score = 1;
      if (terms.length > 0) {
        score = 0;
        const serverLower = entry.server.toLowerCase();
        const toolLower = entry.tool.toLowerCase();
        const titleLower = entry.title.toLowerCase();
        const descLower = entry.description.toLowerCase();
        for (const term of terms) {
          if (toolLower === term) score += 6;
          else if (serverLower === term) score += 5;
          else if (serverLower.includes(term)) score += 4;
          else if (toolLower.includes(term)) score += 3;
          else if (titleLower.includes(term)) score += 2;
          else if (descLower.includes(term)) score += 1;
        }
      }
      if (score > 0) scored.push({ entry, score });
    }

    scored.sort((a, b) =>
      b.score - a.score
      || a.entry.server.localeCompare(b.entry.server)
      || a.entry.tool.localeCompare(b.entry.tool),
    );

    const page = scored.slice(offset, offset + limit);
    const nextOffset = offset + page.length;
    return {
      tools: page.map(({ entry }) => ({
        server: entry.server,
        tool: entry.tool,
        title: entry.title,
        description: entry.description,
        inputSchema: entry.inputSchema,
        ...(entry.ui ? { _meta: { ui: entry.ui } } : {}),
      })),
      total: scored.length,
      ...(nextOffset < scored.length ? { nextOffset } : {}),
      syncedAt: row.synced_at === null ? null : new Date(row.synced_at).toISOString(),
    };
  }

  /**
   * Lists cached `mcpfs` tools that declare `_meta.ui.resourceUri` (fast SQLite read, zero network I/O).
   * Optionally filtered by `server` and/or `tool`.
   */
  listUiTools(filter?: { server?: string; tool?: string }): McpfsUiToolsResponse {
    const row = this.readRow();
    if (!row || deriveState(row) !== "ready") {
      return { connected: false, tools: [], syncedAt: null };
    }
    if (row.synced_at === null || this.now() - row.synced_at > MCPFS_STALE_MS) {
      this.requestSync();
    }
    const serverFilter = filter?.server?.trim().toLowerCase() || null;
    const toolFilter = filter?.tool?.trim() || null;
    const tools = parseTools(row.tools_cache_json);
    const out: McpfsUiToolsResponse["tools"] = [];
    for (const entry of tools) {
      const ui = entry.ui ? sanitizeMcpAppToolMeta({ ui: entry.ui }) : undefined;
      if (!ui) continue;
      if (serverFilter && entry.server.toLowerCase() !== serverFilter) continue;
      if (toolFilter && entry.tool !== toolFilter && entry.upstreamName !== toolFilter) continue;
      const title = entry.title.trim().slice(0, MCP_APP_UPSTREAM_LIMITS.maxTitleChars) || entry.tool.slice(0, MCP_APP_UPSTREAM_LIMITS.maxTitleChars);
      out.push({
        server: entry.server,
        tool: entry.tool,
        title,
        ui,
        readPath: mcpfsResourceReadPath(ui.resourceUri),
      });
    }
    return {
      connected: true,
      tools: out,
      syncedAt: row.synced_at === null ? null : new Date(row.synced_at).toISOString(),
    };
  }

  /**
   * Lists upstream `ui://` MCP App resources from `mcpfs` via `resources/list`.
   * Gracefully returns `{ connected: true, supported: false, resources: [] }` if the server does not
   * implement `resources/list`.
   */
  async listUiResources(filter?: { server?: string }): Promise<McpfsUiResourcesResponse> {
    const row = this.readRow();
    if (!row || deriveState(row) !== "ready") {
      return { connected: false, supported: false, resources: [] };
    }
    const generation = row.grant_generation;
    const serverFilter = filter?.server?.trim().toLowerCase() || null;

    let listed: Awaited<ReturnType<typeof listMcpfsResources>>;
    try {
      listed = await this.runWithSessionAuthRetry((active) =>
        listMcpfsResources(active, MCPFS_SYNC_TIMEOUT_MS, undefined, {
          filter: (item) => mcpAppUiUriSchema.safeParse(item.uri).success,
        }),
      );
    } catch (error) {
      if (isResourcesUnsupportedError(error)) {
        return { connected: true, supported: false, resources: [] };
      }
      if (error instanceof McpfsAuthRequired) {
        this.dropGrant(generation, "mcpfs requires sign-in again");
        return { connected: false, supported: false, resources: [] };
      }
      throw error;
    }

    const resources: McpfsUiResourceSummary[] = [];
    for (const item of listed.resources) {
      const parsedUri = mcpAppUiUriSchema.safeParse(item.uri);
      if (!parsedUri.success) continue;
      const meta = isRecord(item._meta) ? item._meta : {};
      const mcpfsMeta = isRecord(meta.mcpfs) ? meta.mcpfs : {};
      // Trust only gateway-stamped `_meta.mcpfs.server`, never self-declared generic `_meta.server`.
      const rawServer = asString(mcpfsMeta.server);
      const parsedServer = rawServer ? mcpfsServerNameSchema.safeParse(rawServer) : null;
      const server = parsedServer?.success ? parsedServer.data : undefined;
      if (serverFilter && server?.toLowerCase() !== serverFilter) continue;

      const ui = extractMcpAppResourceMeta(item._meta);
      const name =
        item.name.trim().slice(0, MCP_APP_UPSTREAM_LIMITS.maxToolNameChars)
        || parsedUri.data.slice(0, MCP_APP_UPSTREAM_LIMITS.maxToolNameChars);
      const title = typeof item.title === "string" && item.title.trim()
        ? item.title.trim().slice(0, MCP_APP_UPSTREAM_LIMITS.maxTitleChars)
        : undefined;
      const description = typeof item.description === "string" && item.description.trim()
        ? item.description.trim().slice(0, MCP_APP_UPSTREAM_LIMITS.maxDescriptionChars)
        : undefined;
      const mimeType = typeof item.mimeType === "string" && item.mimeType.trim()
        ? (isMcpAppHtmlMimeType(item.mimeType)
            ? normalizeMcpAppHtmlMimeType(item.mimeType)
            : item.mimeType.trim().slice(0, MCP_APP_UPSTREAM_LIMITS.maxMimeTypeChars))
        : undefined;

      resources.push({
        uri: parsedUri.data,
        name,
        ...(title ? { title } : {}),
        ...(description ? { description } : {}),
        ...(mimeType ? { mimeType } : {}),
        ...(server ? { server } : {}),
        ...(ui ? { ui } : {}),
        readPath: mcpfsResourceReadPath(parsedUri.data),
      });
    }

    return {
      connected: true,
      supported: true,
      resources,
      ...(listed.truncated ? { truncated: true } : {}),
    };
  }

  /**
   * Fetches one upstream `ui://` MCP App resource through the account's `mcpfs` connection via
   * `resources/read`, enforcing exact URI match, HTML MIME validation, 2 MiB size bounds, and
   * strict CSP/`_meta.ui` sanitization. Server provenance is taken only from upstream metadata.
   */
  async readUiResource(input: { uri: string }): Promise<McpfsReadUiResourceOutcome> {
    const parsedUri = mcpAppUiUriSchema.safeParse(input.uri);
    if (!parsedUri.success) {
      return { ok: false, status: 400, error: "Expected a valid ui:// MCP App resource URI" };
    }

    const row = this.readRow();
    if (!row || deriveState(row) !== "ready") {
      return {
        ok: false,
        status: 409,
        error: `mcpfs is not connected; connect it in Settings → Integrations (${MCPFS_SETTINGS_URL}).`,
      };
    }
    const generation = row.grant_generation;

    let contents: Awaited<ReturnType<typeof readMcpfsResource>>;
    try {
      contents = await this.runWithSessionAuthRetry((active) =>
        readMcpfsResource(active, parsedUri.data, MCPFS_SYNC_TIMEOUT_MS),
      );
    } catch (error) {
      if (error instanceof McpfsAuthRequired) {
        this.dropGrant(generation, "mcpfs rejected the access token; sign in again in Settings → Integrations");
        return {
          ok: false,
          status: 409,
          error: `mcpfs needs sign-in again; reconnect in Settings → Integrations (${MCPFS_SETTINGS_URL}).`,
        };
      }
      if (error instanceof McpfsOutcomeUnknown) {
        return { ok: false, status: 504, error: "mcpfs did not respond in time" };
      }
      if (error instanceof McpfsTransportError) {
        if (error.code === -32002) {
          return { ok: false, status: 404, error: `MCP App resource not found: ${parsedUri.data}` };
        }
        if (error.code === -32601 || error.httpStatus === 405 || error.httpStatus === 501) {
          return { ok: false, status: 501, error: "mcpfs server does not support resources/read" };
        }
        if (error.code === -32602) {
          return { ok: false, status: 400, error: error.message.slice(0, 300) || "Invalid resource URI" };
        }
        return { ok: false, status: 502, error: error.message.slice(0, 300) };
      }
      return { ok: false, status: 502, error: error instanceof Error ? error.message.slice(0, 300) : "mcpfs is unavailable" };
    }

    const validItems = contents.filter((item): item is (typeof contents)[number] => isRecord(item));
    if (validItems.length === 0) {
      return { ok: false, status: 404, error: `MCP App resource not found: ${parsedUri.data}` };
    }

    // Require an exact URI match so a misbehaving upstream cannot substitute a different document/CSP.
    const exactMatches = validItems.filter((item) => item.uri === parsedUri.data);
    if (exactMatches.length === 0) {
      return { ok: false, status: 502, error: "Upstream mcpfs returned a resource for a different URI" };
    }

    const chosen =
      exactMatches.find((item) => item.mimeType === undefined || isMcpAppHtmlMimeType(item.mimeType))
      ?? exactMatches[0]!;

    if (chosen.mimeType !== undefined && !isMcpAppHtmlMimeType(chosen.mimeType)) {
      return { ok: false, status: 415, error: "Upstream resource is not an HTML MCP App document" };
    }

    let html: string;
    if (typeof chosen.text === "string") {
      if (new TextEncoder().encode(chosen.text).byteLength > MCP_APP_UPSTREAM_LIMITS.maxHtmlBytes) {
        return {
          ok: false,
          status: 413,
          error: `MCP App HTML exceeds ${MCP_APP_UPSTREAM_LIMITS.maxHtmlBytes} byte limit`,
        };
      }
      html = chosen.text;
    } else if (typeof chosen.blob === "string") {
      const decoded = decodeBoundedUtf8Base64(chosen.blob, MCP_APP_UPSTREAM_LIMITS.maxHtmlBytes);
      if (!decoded.ok) {
        return decoded.reason === "tooLarge"
          ? { ok: false, status: 413, error: `MCP App HTML exceeds ${MCP_APP_UPSTREAM_LIMITS.maxHtmlBytes} byte limit` }
          : { ok: false, status: 502, error: "Upstream MCP App resource contained invalid base64 payload" };
      }
      html = decoded.text;
    } else {
      return { ok: false, status: 415, error: "Upstream MCP App resource contained no HTML content" };
    }

    const mimeType = normalizeMcpAppHtmlMimeType(chosen.mimeType);
    const ui = extractMcpAppResourceMeta(chosen._meta);
    const chosenMeta = isRecord(chosen._meta) ? chosen._meta : {};
    const chosenMcpfsMeta = isRecord(chosenMeta.mcpfs) ? chosenMeta.mcpfs : {};
    // Trust only gateway-stamped `_meta.mcpfs.server`, never self-declared generic `_meta.server`.
    const rawUpstreamServer = asString(chosenMcpfsMeta.server);
    const parsedUpstreamServer = rawUpstreamServer ? mcpfsServerNameSchema.safeParse(rawUpstreamServer) : null;
    const server = parsedUpstreamServer?.success ? parsedUpstreamServer.data : undefined;
    if (server) {
      this.recordUiResourceBinding(parsedUri.data, server);
    }

    return {
      ok: true,
      resource: {
        uri: parsedUri.data,
        ...(server ? { server } : {}),
        mimeType,
        html,
        ...(ui ? { ui } : {}),
      },
    };
  }

  /**
   * Executes one interactive MCP App `tools/call` request proxied through `POST /api/v1/account/mcpfs/tools/call`.
   *
   * Authorization & visibility policy (MCP Apps `io.modelcontextprotocol/ui`, 2026-01-26):
   * - Requires a connected, ready `mcpfs` connection (`409` otherwise).
   * - Requires `resourceUri` and enforces positive server-side binding (`403` unless `resourceUri` is
   *   declared by a cached tool on `server` or was observed on `server` via `callCloudToolDetailed` or
   *   gateway-stamped `readUiResource`).
   * - Strictly scopes resolution to the connected `server` (`404` if server or tool does not exist on that server).
   * - Refuses Axo's self-mounted Fleet MCP (`nativeInAxoCloud === true`, `403`).
   * - Enforces `_meta.ui.visibility` fail-closed (re-syncing pre-deploy cache rows lacking `visibilityChecked`):
   *   - `["app"]` (app-only, hidden from model): allowed.
   *   - `["model", "app"]` or omitted `_meta.ui.visibility` (spec default): allowed on the bound server.
   *   - `["model"]` (model-only) or malformed `_meta.ui` / `_meta.ui.visibility`: rejected with `403`.
   * - Caps per-account concurrent interactive calls (`429`) and aborts in-flight calls on `disconnect()`.
   * - Retries once on upstream HTTP 401 (with single-flight OAuth refresh) or 404 session loss; never replays after timeout (`504`).
   * - Returns a sanitized, size-bounded MCP `CallToolResult` (`<= 256 KiB`, `413` if exceeded); upstream `isError: true` returns HTTP `200` without dropping the grant.
   */
  async callUiTool(
    input: McpfsUiToolCallRequest,
    context?: { hostId?: string; sessionId?: string },
  ): Promise<McpfsCallUiToolOutcome> {
    const parsed = mcpfsUiToolCallRequestSchema.safeParse(input);
    if (!parsed.success) {
      return {
        ok: false,
        status: 400,
        error: parsed.error.issues[0]?.message ?? "Invalid MCP App tool call request",
      };
    }
    const sanitizedArgs = sanitizeMcpAppToolArguments(parsed.data.arguments);
    if (!sanitizedArgs.ok) {
      return { ok: false, status: 400, error: sanitizedArgs.error };
    }

    let row = this.readRow();
    if (!row || deriveState(row) !== "ready") {
      return {
        ok: false,
        status: 409,
        error: `mcpfs is not connected; connect it in Settings → Integrations (${MCPFS_SETTINGS_URL}).`,
      };
    }

    if (!parsed.data.resourceUri) {
      return {
        ok: false,
        status: 403,
        error: "resourceUri is required to verify MCP App server binding",
      };
    }

    if (this.activeUiCalls >= MAX_CONCURRENT_UI_CALLS) {
      return {
        ok: false,
        status: 429,
        error: "Too many concurrent MCP App tool calls; try again shortly",
      };
    }

    const callId = crypto.randomUUID();
    const controller = new AbortController();
    this.activeCalls.set(callId, controller);
    this.activeUiCalls += 1;

    try {
      let servers = parseServers(row.servers_json);
      let tools = parseTools(row.tools_cache_json);
      const targetServer = parsed.data.server.toLowerCase();
      let matchedServer = servers.find((entry) => entry.name.toLowerCase() === targetServer);
      let serverHasTools = tools.some((entry) => entry.server.toLowerCase() === targetServer);
      if (!matchedServer && !serverHasTools) {
        return { ok: false, status: 404, error: `Unknown mcpfs server "${parsed.data.server}"` };
      }
      if (matchedServer?.nativeInAxoCloud) {
        return {
          ok: false,
          status: 403,
          error: "Self-mounted Axo Fleet tools cannot be invoked from an MCP App",
        };
      }

      let cached = findCachedTool(tools, parsed.data.server, parsed.data.name);
      // Pre-deploy cache rows lack fail-closed visibility markers; resync once before authorizing.
      if (cached && !cached.visibilityChecked) {
        try {
          await this.performSync(true);
        } catch (error) {
          if (error instanceof McpfsAuthRequired) {
            this.dropGrant(row.grant_generation, "mcpfs requires sign-in again");
            return {
              ok: false,
              status: 409,
              error: `mcpfs needs sign-in again; reconnect in Settings → Integrations (${MCPFS_SETTINGS_URL}).`,
            };
          }
          return { ok: false, status: 502, error: "Could not refresh mcpfs tool metadata before authorization" };
        }
        row = this.readRow();
        if (!row || deriveState(row) !== "ready") {
          return {
            ok: false,
            status: 409,
            error: `mcpfs is not connected; connect it in Settings → Integrations (${MCPFS_SETTINGS_URL}).`,
          };
        }
        servers = parseServers(row.servers_json);
        tools = parseTools(row.tools_cache_json);
        matchedServer = servers.find((entry) => entry.name.toLowerCase() === targetServer);
        serverHasTools = tools.some((entry) => entry.server.toLowerCase() === targetServer);
        if (!matchedServer && !serverHasTools) {
          return { ok: false, status: 404, error: `Unknown mcpfs server "${parsed.data.server}"` };
        }
        if (matchedServer?.nativeInAxoCloud) {
          return {
            ok: false,
            status: 403,
            error: "Self-mounted Axo Fleet tools cannot be invoked from an MCP App",
          };
        }
        cached = findCachedTool(tools, parsed.data.server, parsed.data.name);
      }

      if (!this.isResourceBoundToServer(tools, targetServer, parsed.data.resourceUri)) {
        return {
          ok: false,
          status: 403,
          error: `MCP App resource "${parsed.data.resourceUri}" is not bound to server "${parsed.data.server}"`,
        };
      }

      if (!cached) {
        return {
          ok: false,
          status: 404,
          error: `Unknown mcpfs tool "${parsed.data.server}.${parsed.data.name}"`,
        };
      }
      if (cached.nativeInAxoCloud) {
        return {
          ok: false,
          status: 403,
          error: "Self-mounted Axo Fleet tools cannot be invoked from an MCP App",
        };
      }
      if (isAppHiddenTool(cached)) {
        return {
          ok: false,
          status: 403,
          error: `mcpfs tool "${cached.server}.${cached.tool}" is not callable from an MCP App`,
        };
      }

      if (row.synced_at === null || this.now() - row.synced_at > MCPFS_STALE_MS) {
        this.requestSync();
      }

      const generation = row.grant_generation;
      const started = this.now();
      const auditTool = `${cached.server}.${cached.tool}`;

      if (this.deps.log) {
        await this.deps.log.start({
          callId,
          sessionId: context?.sessionId ?? "mcp-app-ui",
          hostId: context?.hostId ?? "web-ui",
          service: "mcpfs",
          tool: auditTool,
          targetHostId: null,
          input: {
            arguments: sanitizedArgs.value,
            resourceUri: parsed.data.resourceUri,
            ...(parsed.data.sourceTool ? { sourceTool: parsed.data.sourceTool } : {}),
          },
        }, started);
      }

      let rawResult: unknown;
      try {
        rawResult = await this.runWithSessionAuthRetry((active) =>
          callMcpfsToolRaw(active, cached.upstreamName, sanitizedArgs.value, MCPFS_UI_TOOL_CALL_TIMEOUT_MS, controller.signal),
        );
      } catch (error) {
        const durationMs = Math.max(0, this.now() - started);
        if (error instanceof McpfsAuthRequired) {
          this.dropGrant(generation, "mcpfs rejected the access token; sign in again in Settings → Integrations");
          await this.deps.log?.finish(callId, "error", "mcpfs authentication required", this.now());
          recordApiEvent({ event: "mcpfs_call", outcome: "auth_required", durationMs, timeoutMs: MCPFS_UI_TOOL_CALL_TIMEOUT_MS });
          return {
            ok: false,
            status: 409,
            error: `mcpfs needs sign-in again; reconnect in Settings → Integrations (${MCPFS_SETTINGS_URL}).`,
          };
        }
        if (error instanceof McpfsOutcomeUnknown || controller.signal.aborted) {
          await this.deps.log?.finish(callId, "unknown", "mcpfs did not respond in time", this.now());
          recordApiEvent({ event: "mcpfs_call", outcome: "unknown", durationMs, timeoutMs: MCPFS_UI_TOOL_CALL_TIMEOUT_MS });
          return { ok: false, status: 504, error: "mcpfs did not respond in time" };
        }
        const message = error instanceof Error ? error.message.slice(0, 300) : "mcpfs is unavailable";
        await this.deps.log?.finish(callId, "error", message, this.now());
        recordApiEvent({ event: "mcpfs_call", outcome: "error", durationMs, timeoutMs: MCPFS_UI_TOOL_CALL_TIMEOUT_MS });
        if (error instanceof McpfsTransportError) {
          if (error.code === -32002) {
            return { ok: false, status: 404, error: `mcpfs tool not found: ${cached.server}.${cached.tool}` };
          }
          if (error.code === -32601 || error.httpStatus === 405 || error.httpStatus === 501) {
            return { ok: false, status: 501, error: "mcpfs server does not support tools/call" };
          }
          if (error.code === -32602) {
            return { ok: false, status: 400, error: message || "Invalid tool arguments" };
          }
          return { ok: false, status: 502, error: message };
        }
        return { ok: false, status: 502, error: message };
      }

      const durationMs = Math.max(0, this.now() - started);
      const sanitized = sanitizeMcpAppCallToolResult(rawResult);
      if (!sanitized.ok) {
        const errorMessage = sanitized.reason === "tooLarge"
          ? `MCP App tool result exceeds ${MCPFS_UI_TOOL_CALL_LIMITS.maxResultBytes} byte limit`
          : "Upstream mcpfs returned an invalid tool result";
        await this.deps.log?.finish(callId, "error", errorMessage, this.now());
        recordApiEvent({ event: "mcpfs_call", outcome: "error", durationMs, timeoutMs: MCPFS_UI_TOOL_CALL_TIMEOUT_MS });
        return {
          ok: false,
          status: sanitized.reason === "tooLarge" ? 413 : 502,
          error: errorMessage,
        };
      }

      await this.deps.log?.finish(
        callId,
        sanitized.result.isError ? "error" : "ok",
        sanitized.result.isError ? "upstream tool returned isError" : null,
        this.now(),
      );
      recordApiEvent({
        event: "mcpfs_call",
        outcome: sanitized.result.isError ? "tool_error" : "ok",
        durationMs,
        timeoutMs: MCPFS_UI_TOOL_CALL_TIMEOUT_MS,
      });
      return { ok: true, result: sanitized.result };
    } finally {
      this.activeCalls.delete(callId);
      this.activeUiCalls = Math.max(0, this.activeUiCalls - 1);
    }
  }

  /**
   * Executes one external tool on the account's `mcpfs` server for Axo Cloud.
   * Returns only the tool output payload for backwards compatibility; use `callCloudToolDetailed`
   * to also receive sanitized `_meta` and `McpAppUpstreamDetails` for chat UI rendering.
   */
  async callCloudTool(
    request: McpfsCallRequest,
    authorize?: () => Promise<boolean>,
  ): Promise<unknown> {
    const detailed = await this.callCloudToolDetailed(request, authorize);
    return detailed.output;
  }

  /**
   * Executes one external tool on the account's `mcpfs` server for Axo Cloud and returns both the
   * tool output and any sanitized `_meta` / MCP Apps UI descriptor (`mcpApp`).
   *
   * - Enforces up to 120s per-call timeout.
   * - Verifies `authorize()` (cloud host identity) before dispatch.
   * - Logs start/finish in the account's tamper-evident `CallLog`.
   * - On HTTP 401 from `mcpfs`: attempts one single-flight refresh & retry; if refused, marks `needs_sign_in = 1`.
   * - On upstream JSON-RPC `isError: true`: NEVER invalidates Axo's `mcpfs` grant; returns structured tool error.
   * - On timeout/abort/network drop after send: NEVER replays; marks `CallLog` outcome `"unknown"`.
   */
  async callCloudToolDetailed(
    request: McpfsCallRequest,
    authorize?: () => Promise<boolean>,
  ): Promise<McpfsToolCallDetailedResult> {
    if (authorize && !(await authorize())) {
      throw new Error("Invalid cloud tool source");
    }
    const row = this.readRow();
    if (!row || deriveState(row) !== "ready") {
      throw new Error(`mcpfs needs sign-in; open Settings → Integrations (${MCPFS_SETTINGS_URL}).`);
    }
    const timeoutMs = request.timeoutMs === undefined ? MCPFS_CALL_DEFAULT_TIMEOUT_MS : request.timeoutMs;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > MCPFS_CALL_MAX_TIMEOUT_MS) {
      throw new Error(`timeoutMs must be an integer between 1000 and ${MCPFS_CALL_MAX_TIMEOUT_MS}`);
    }
    if (this.activeCalls.has(request.callId)) {
      throw new Error("mcpfs tool call is already running");
    }

    const cached = findCachedTool(parseTools(row.tools_cache_json), request.server, request.tool);
    if (!cached) {
      throw new Error(`Unknown mcpfs tool "${request.server}.${request.tool}"; call mcpfs_search to inspect available tools.`);
    }
    if (isModelHiddenTool(cached)) {
      throw new Error(`mcpfs tool "${cached.server}.${cached.tool}" is app-only and cannot be invoked by the model.`);
    }

    const controller = new AbortController();
    this.activeCalls.set(request.callId, controller);
    const started = this.now();
    const auditTool = `${cached.server}.${cached.tool}`;

    if (this.deps.log) {
      await this.deps.log.start({
        callId: request.callId,
        sessionId: request.sessionId,
        hostId: request.hostId,
        service: "mcpfs",
        tool: auditTool,
        targetHostId: null,
        input: request.args,
      }, started);
    }

    try {
      for (let attempt = 0; ; attempt++) {
        controller.signal.throwIfAborted();
        const currentRow = this.readRow();
        if (!currentRow || deriveState(currentRow) !== "ready") {
          throw new Error(`mcpfs needs sign-in; open Settings → Integrations (${MCPFS_SETTINGS_URL}).`);
        }
        const generation = currentRow.grant_generation;
        try {
          const session = await this.acquireSession(attempt > 0);
          controller.signal.throwIfAborted();
          const parsed = await callMcpfsTool(session, cached.upstreamName, request.args, timeoutMs, controller.signal);
          const mcpApp = buildMcpAppUpstreamDetails(cached, parsed);
          if (mcpApp) {
            this.recordUiResourceBinding(mcpApp.resourceUri, cached.server);
            for (const res of mcpApp.resources ?? []) {
              this.recordUiResourceBinding(res.uri, cached.server);
            }
          }
          if (parsed.isError) {
            // Upstream tool errors (including upstream 401s inside mcpfs) NEVER drop Axo's mcpfs grant.
            await this.deps.log?.finish(request.callId, "error", parsed.errorText, this.now());
            recordApiEvent({ event: "mcpfs_call", outcome: "tool_error", durationMs: Math.max(0, this.now() - started), timeoutMs });
            const upstreamAuth = looksLikeUpstreamAuthError(parsed.errorText);
            return {
              output: {
                isError: true,
                error: parsed.errorText,
                server: cached.server,
                tool: cached.tool,
                ...(upstreamAuth
                  ? {
                      dashboardUrl: currentRow.dashboard_url,
                      hint: `This upstream server (${cached.server}) reported an authentication error inside mcpfs. Re-authenticate it at ${currentRow.dashboard_url}.`,
                    }
                  : {}),
              },
              ...(parsed._meta ? { _meta: parsed._meta } : {}),
              ...(mcpApp ? { mcpApp } : {}),
            };
          }
          await this.deps.log?.finish(request.callId, "ok", null, this.now());
          recordApiEvent({ event: "mcpfs_call", outcome: "ok", durationMs: Math.max(0, this.now() - started), timeoutMs });
          return {
            output: parsed.output,
            ...(parsed._meta ? { _meta: parsed._meta } : {}),
            ...(mcpApp ? { mcpApp } : {}),
          };
        } catch (error) {
          const unauthorized = error instanceof McpfsAuthRequired;
          const sessionLost = error instanceof McpfsTransportError && error.httpStatus === 404;
          if (attempt === 0 && sessionLost) {
            this.sessionCache = null;
            continue;
          }
          if (attempt === 0 && unauthorized) {
            const renewed = await this.renewGrant(true);
            if (renewed) {
              this.sessionCache = null;
              continue;
            }
            this.dropGrant(generation, "mcpfs rejected the access token; sign in again in Settings → Integrations");
            await this.deps.log?.finish(request.callId, "error", "mcpfs authentication required", this.now());
            recordApiEvent({ event: "mcpfs_call", outcome: "auth_required", durationMs: Math.max(0, this.now() - started), timeoutMs });
            throw new Error(`mcpfs needs sign-in again; reconnect in Settings → Integrations (${MCPFS_SETTINGS_URL}).`);
          }
          if (unauthorized) {
            this.dropGrant(generation, "mcpfs rejected the access token; sign in again in Settings → Integrations");
            await this.deps.log?.finish(request.callId, "error", "mcpfs authentication required", this.now());
            recordApiEvent({ event: "mcpfs_call", outcome: "auth_required", durationMs: Math.max(0, this.now() - started), timeoutMs });
            throw new Error(`mcpfs needs sign-in again; reconnect in Settings → Integrations (${MCPFS_SETTINGS_URL}).`);
          }
          const unknown = error instanceof McpfsOutcomeUnknown || controller.signal.aborted;
          const message = error instanceof Error ? error.message : String(error);
          await this.deps.log?.finish(request.callId, unknown ? "unknown" : "error", message, this.now());
          recordApiEvent({
            event: "mcpfs_call",
            outcome: unknown ? "unknown" : "error",
            durationMs: Math.max(0, this.now() - started),
            timeoutMs,
          });
          throw error;
        }
      }
    } finally {
      this.activeCalls.delete(request.callId);
    }
  }

  cancelCloudTool(callId: string): void {
    this.activeCalls.get(callId)?.abort(new Error("mcpfs tool cancelled; outcome may be unknown"));
  }

  /** Queues a single-flight background sync without blocking the caller. */
  requestSync(): void {
    if (this.syncInFlight) {
      this.syncInFlight.again = true;
      return;
    }
    const entry = { running: Promise.resolve(), again: false };
    entry.running = (async () => {
      do {
        entry.again = false;
        await this.performSync(true).catch((error) => {
          if (error instanceof McpfsAuthRequired) {
            const latest = this.readRow();
            if (latest) this.dropGrant(latest.grant_generation, "mcpfs requires sign-in again");
          } else {
            this.setError(error);
          }
        });
      } while (entry.again);
      this.syncInFlight = null;
    })();
    this.syncInFlight = entry;
    this.deps.waitUntil(entry.running);
  }

  /** Waits for any background sync, debounced server sync, disconnect delete, or wake dispatches to settle. */
  async settled(): Promise<void> {
    for (;;) {
      const pending: Promise<unknown>[] = [...this.pendingTasks];
      if (this.syncInFlight) pending.push(this.syncInFlight.running);
      if (this.serverSyncPending) pending.push(this.serverSyncPending);
      if (this.webhookEnsureInFlight) pending.push(this.webhookEnsureInFlight.promise);
      if (pending.length === 0) break;
      await Promise.allSettled(pending);
    }
  }

  // ─── MCP Events (SEP-3415): Outbound RPC, Standard Webhooks Receiver & Subscriptions ──

  /**
   * Discovers SEP-3415 (`io.modelcontextprotocol/events`) support via `initialize` capabilities +
   * `events/list`, persists `hookId` + AES-GCM sealed `whsec_<base64>` secret BEFORE calling
   * `events/subscribe` (so inline verification challenges succeed), and saves each returned `sub_...`
   * subscription immediately.
   *
   * Gracefully returns `"unsupported"` when the server does not advertise `io.modelcontextprotocol/events`
   * or returns `-32601` / HTTP 404/405/501 without failing connect/sync.
   */
  async ensureWebhookSubscription(providedSession?: McpfsSession): Promise<McpfsWebhookStatus> {
    const row = this.readRow();
    if (!row || deriveState(row) !== "ready") return "pending";

    const generation = row.grant_generation;
    if (this.webhookEnsureInFlight && this.webhookEnsureInFlight.generation === generation) {
      return this.webhookEnsureInFlight.promise;
    }

    const promise = this.performEnsureWebhookSubscription(generation, providedSession).finally(() => {
      if (this.webhookEnsureInFlight?.generation === generation) {
        this.webhookEnsureInFlight = null;
      }
    });
    this.webhookEnsureInFlight = { generation, promise };
    return promise;
  }

  private callbackUrlFor(hookId: string): string {
    const axoOrigin = (this.deps.axoOrigin ?? new URL(MCPFS_CALLBACK_URL).origin).replace(/\/+$/, "");
    return `${axoOrigin}${MCPFS_WEBHOOK_PATH_PREFIX}/${this.deps.accountId}/${hookId}`;
  }

  private async persistHookCredentialsBeforeSubscribe(
    generation: number,
    hookId: string,
    secret: string,
  ): Promise<boolean> {
    const sealedSecret = await this.seal("webhook-secret", { secret });
    const latest = this.readRow();
    if (!latest || latest.grant_generation !== generation) return false;
    const written = this.deps.sql.exec(
      `UPDATE mcpfs_connection
       SET webhook_hook_id = ?, webhook_secret_sealed = ?, updated_at = ?
       WHERE singleton = 1 AND grant_generation = ?`,
      hookId,
      sealedSecret,
      this.now(),
      generation,
    ).rowsWritten;
    this.invalidateCache();
    return written > 0;
  }

  private saveRemoteSubscriptions(
    generation: number,
    subscriptions: StoredRemoteEventSubscriptions,
    nowMs: number,
  ): boolean {
    const entries = Object.values(subscriptions);
    const primary = entries.find((entry) => entry.active)?.subscriptionId ?? entries[0]?.subscriptionId ?? null;
    const written = this.deps.sql.exec(
      `UPDATE mcpfs_connection
       SET webhook_subscriptions_json = ?, webhook_id = ?, updated_at = ?
       WHERE singleton = 1 AND grant_generation = ?`,
      JSON.stringify(subscriptions),
      primary,
      nowMs,
      generation,
    ).rowsWritten;
    this.invalidateCache();
    return written > 0;
  }

  private async performEnsureWebhookSubscription(
    generation: number,
    providedSession?: McpfsSession,
  ): Promise<McpfsWebhookStatus> {
    const initialRow = this.readRow();
    if (!initialRow || initialRow.grant_generation !== generation || deriveState(initialRow) !== "ready") {
      return "pending";
    }

    const hasActiveExisting = () => {
      const current = this.readRow();
      if (!current) return false;
      return Object.values(parseRemoteSubscriptions(current.webhook_subscriptions_json)).some((sub) => sub.active);
    };

    let session: McpfsSession;
    try {
      session = providedSession ?? await this.acquireSession(this.sessionCache?.eventsCapability === null);
    } catch (error) {
      if (error instanceof McpfsAuthRequired) {
        const renewed = await this.renewGrant(true);
        if (!renewed) return hasActiveExisting() ? "active" : "pending";
        try {
          session = await this.acquireSession(true);
        } catch {
          return hasActiveExisting() ? "active" : "pending";
        }
      } else {
        return hasActiveExisting() ? "active" : "pending";
      }
    }

    if (!session.eventsCapability) {
      return "unsupported";
    }

    let listed: Awaited<ReturnType<typeof listMcpfsEvents>>;
    try {
      listed = await this.withSessionAuthRetry(session, (active) => listMcpfsEvents(active, WEBHOOK_HTTP_TIMEOUT_MS));
    } catch (error) {
      if (isEventsUnsupportedError(error)) return "unsupported";
      return hasActiveExisting() ? "active" : "pending";
    }
    session = this.sessionCache ?? session;

    const targetEventNames: string[] = [];
    const seen = new Set<string>();
    for (const evt of listed) {
      if (!MCPFS_CORE_EVENT_NAME_SET.has(evt.name) || seen.has(evt.name)) continue;
      if (Array.isArray(evt.deliveryModes) && !evt.deliveryModes.includes("webhook")) continue;
      seen.add(evt.name);
      targetEventNames.push(evt.name);
    }
    if (targetEventNames.length === 0) {
      return "unsupported";
    }

    const row = this.readRow();
    if (!row || row.grant_generation !== generation || deriveState(row) !== "ready") {
      return "pending";
    }
    const existingRemoteSubs = parseRemoteSubscriptions(row.webhook_subscriptions_json);
    const existingSecret = row.webhook_secret_sealed ? await this.openWebhookSecret(row.webhook_secret_sealed) : null;
    const decodedExisting = existingSecret ? decodeWebhookSecretKey(existingSecret) : null;
    const reusableSecret =
      existingSecret && decodedExisting && (Object.keys(existingRemoteSubs).length > 0 || decodedExisting.byteLength === MCPFS_WEBHOOK_SECRET_BYTES)
        ? existingSecret
        : null;

    const hookId = row.webhook_hook_id ?? generateWebhookHookId();
    const secret = reusableSecret ?? generateWebhookSecret();

    // CRITICAL ORDERING (SEP-3415): persist hookId + sealed whsec_<base64> secret BEFORE calling
    // `events/subscribe`, because `mcpfs` sends `{ type: "verification", challenge }` inline during
    // `events/subscribe` before returning `sub_<hex>`.
    if (!row.webhook_hook_id || !row.webhook_secret_sealed || secret !== existingSecret) {
      const persisted = await this.persistHookCredentialsBeforeSubscribe(generation, hookId, secret);
      if (!persisted) return "pending";
    }

    const callbackUrl = this.callbackUrlFor(hookId);

    for (const eventName of targetEventNames) {
      const currentRow = this.readRow();
      if (!currentRow || currentRow.grant_generation !== generation || deriveState(currentRow) !== "ready") {
        return "pending";
      }
      const currentSubs = parseRemoteSubscriptions(currentRow.webhook_subscriptions_json);
      const existingSub = currentSubs[eventName];
      let cursorToSend: string | null = existingSub?.cursor ?? null;

      for (let cursorAttempt = 0; cursorAttempt < 2; cursorAttempt++) {
        try {
          const result = await this.withSessionAuthRetry(session, (active) =>
            subscribeMcpfsEvent(
              active,
              {
                name: eventName,
                arguments: {},
                callbackUrl,
                secret,
                cursor: cursorToSend,
                ttlMs: null,
              },
              WEBHOOK_HTTP_TIMEOUT_MS,
            ),
          );
          session = this.sessionCache ?? session;

          // Re-read after await so any concurrent inbound webhook cursor update is preserved.
          const latestRow = this.readRow();
          if (!latestRow || latestRow.grant_generation !== generation) return "pending";
          const latestSubs = parseRemoteSubscriptions(latestRow.webhook_subscriptions_json);
          const priorEntry = latestSubs[eventName];
          const nowMs = this.now();
          latestSubs[eventName] = {
            subscriptionId: result.id,
            cursor: result.cursor ?? priorEntry?.cursor ?? null,
            refreshBefore: result.refreshBefore,
            active: true,
            lastError: null,
            updatedAt: nowMs,
          };
          this.saveRemoteSubscriptions(generation, latestSubs, nowMs);
          break;
        } catch (error) {
          if (isEventsUnsupportedError(error)) {
            return hasActiveExisting() ? "active" : "unsupported";
          }
          if (error instanceof McpfsTransportError) {
            const classified = classifyMcpEventsError(error.code);
            if (classified.kind === "cursor_expired" && cursorToSend !== null && cursorAttempt === 0) {
              cursorToSend = null;
              continue;
            }
            if (classified.kind === "unknown_event") {
              break;
            }
            const latestRow = this.readRow();
            if (latestRow && latestRow.grant_generation === generation) {
              const latestSubs = parseRemoteSubscriptions(latestRow.webhook_subscriptions_json);
              const priorEntry = latestSubs[eventName];
              if (priorEntry) {
                const nowMs = this.now();
                latestSubs[eventName] = {
                  ...priorEntry,
                  lastError: safeEventErrorText(`${classified.summary}: ${error.message}`),
                  updatedAt: nowMs,
                };
                this.saveRemoteSubscriptions(generation, latestSubs, nowMs);
              }
            }
          }
          break;
        }
      }
    }

    return hasActiveExisting() ? "active" : "pending";
  }

  /**
   * Verifies and processes one inbound Standard Webhooks + SEP-3415 delivery from `mcpfs`.
   *
   * - Accepts `{ type: "verification", challenge }` as soon as `hookId` + Standard Webhooks
   *   signature match (even before `sub_<hex>` is stored in SQLite) and returns `200 { challenge }`.
   * - For all non-verification envelopes, verifies `X-MCP-Subscription-Id` matches one of this
   *   account's stored `sub_...` IDs.
   * - Handles `gap` (background `events/poll` catch-up via `waitUntil`), `terminated` (marks
   *   subscription inactive with safe `lastError`), and `EventOccurrence` (dedup, cursor advance,
   *   debounced `server.changed` sync, and agent wake dispatch returning `202 Accepted`).
   */
  async receiveWebhook(input: {
    hookId: string;
    rawBody: string;
    headers: McpfsWebhookHeaders;
  }): Promise<McpfsWebhookResult> {
    const row = this.readRow();
    if (
      !row
      || !row.webhook_hook_id
      || !row.webhook_secret_sealed
      || !constantTimeEqual(row.webhook_hook_id, input.hookId)
    ) {
      return { status: 410, body: { error: "Webhook subscription is no longer active" } };
    }

    const webhookId = input.headers.webhookId?.trim() ?? "";
    if (!webhookId || webhookId.length > 128) {
      return { status: 401, body: { error: "Missing or invalid webhook-id header" } };
    }

    const rawTimestamp = input.headers.webhookTimestamp?.trim() ?? "";
    if (!/^\d+$/.test(rawTimestamp)) {
      return { status: 401, body: { error: "Missing or invalid webhook-timestamp header" } };
    }
    const timestampSec = Number(rawTimestamp);
    const nowMs = this.now();
    const nowSec = Math.floor(nowMs / 1000);
    if (!Number.isSafeInteger(timestampSec) || Math.abs(nowSec - timestampSec) > MCPFS_WEBHOOK_TIMESTAMP_SKEW_SECONDS) {
      return { status: 401, body: { error: "Webhook timestamp outside allowed skew window" } };
    }

    const signatureHeader = input.headers.webhookSignature?.trim() ?? "";
    if (!signatureHeader) {
      return { status: 401, body: { error: "Missing webhook-signature header" } };
    }

    const secret = await this.openWebhookSecret(row.webhook_secret_sealed);
    if (!secret) {
      return { status: 410, body: { error: "Webhook subscription is no longer active" } };
    }
    const validSignature = await verifyStandardWebhookSignature(
      secret,
      webhookId,
      rawTimestamp,
      input.rawBody,
      signatureHeader,
    );
    if (!validSignature) {
      return { status: 401, body: { error: "Invalid webhook signature" } };
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(input.rawBody);
    } catch {
      return { status: 400, body: { error: "Invalid JSON webhook payload" } };
    }
    if (!isRecord(parsedJson)) {
      return { status: 400, body: { error: "Webhook payload must be a JSON object" } };
    }

    // Control envelopes have a top-level `type` field.
    if ("type" in parsedJson) {
      if (parsedJson.type === "verification") {
        const parsedVerification = mcpEventsVerificationEnvelopeSchema.safeParse(parsedJson);
        if (!parsedVerification.success) {
          return { status: 400, body: { error: "Invalid verification control envelope" } };
        }
        return { status: 200, body: { challenge: parsedVerification.data.challenge } };
      }

      const matchedSub = findRemoteSubscriptionById(row.webhook_subscriptions_json, input.headers.subscriptionId);
      if (!matchedSub) {
        return { status: 401, body: { error: "Missing or unknown X-MCP-Subscription-Id header" } };
      }

      if (parsedJson.type === "gap") {
        const parsedGap = mcpEventsGapEnvelopeSchema.safeParse(parsedJson);
        if (!parsedGap.success) {
          return { status: 400, body: { error: "Invalid gap control envelope" } };
        }
        this.scheduleGapPoll(matchedSub.eventName, parsedGap.data.cursor ?? null);
        return { status: 200, body: { ok: true } };
      }

      if (parsedJson.type === "terminated") {
        const parsedTerminated = mcpEventsTerminatedEnvelopeSchema.safeParse(parsedJson);
        if (!parsedTerminated.success) {
          return { status: 400, body: { error: "Invalid terminated control envelope" } };
        }
        this.markRemoteSubscriptionTerminated(
          row.grant_generation,
          matchedSub.eventName,
          extractSafeTerminatedError(parsedTerminated.data),
          nowMs,
        );
        return { status: 200, body: { ok: true } };
      }

      return { status: 400, body: { error: "Unsupported control envelope type" } };
    }

    // Event Occurrence envelope (no top-level `type` field).
    const matchedSub = findRemoteSubscriptionById(row.webhook_subscriptions_json, input.headers.subscriptionId);
    if (!matchedSub) {
      return { status: 401, body: { error: "Missing or unknown X-MCP-Subscription-Id header" } };
    }

    const parsedOccurrence = mcpEventsOccurrenceSchema.safeParse(parsedJson);
    if (!parsedOccurrence.success) {
      return { status: 400, body: { error: "Invalid SEP-3415 EventOccurrence payload" } };
    }

    const processed = this.ingestVerifiedOccurrence(parsedOccurrence.data, nowMs);
    if (processed.duplicate) {
      return { status: 200, body: { ok: true, duplicate: true } };
    }
    return { status: 202, body: { ok: true, delivered: processed.matched } };
  }

  /**
   * Replays missed events via SEP-3415 `events/poll` across all subscribed event names
   * (or a specific `eventName` when provided). Gracefully no-ops if events are unsupported.
   */
  async catchUpEvents(limit = 50, eventName?: string): Promise<McpfsCatchUpResult> {
    const row = this.readRow();
    const initialSubs = parseRemoteSubscriptions(row?.webhook_subscriptions_json ?? null);
    const snapshotCursors = (): Record<string, string | null> => {
      const latestSubs = parseRemoteSubscriptions(this.readRow()?.webhook_subscriptions_json ?? null);
      const out: Record<string, string | null> = {};
      for (const [name, entry] of Object.entries(latestSubs)) {
        out[name] = entry.cursor;
      }
      return out;
    };

    if (!row || deriveState(row) !== "ready") {
      return { supported: false, fetched: 0, processed: 0, delivered: 0, cursors: snapshotCursors() };
    }

    const namesToPoll = eventName
      ? (initialSubs[eventName] ? [eventName] : [eventName])
      : Object.entries(initialSubs)
          .filter(([, sub]) => sub.active)
          .map(([name]) => name);

    if (namesToPoll.length === 0) {
      return { supported: false, fetched: 0, processed: 0, delivered: 0, cursors: snapshotCursors() };
    }

    const boundedLimit = Math.min(100, Math.max(1, Math.floor(limit)));
    let supported = false;
    let totalFetched = 0;
    let totalProcessed = 0;
    let totalDelivered = 0;

    for (const name of namesToPoll) {
      const outcome = await this.pollEventCatchUp(name, null, boundedLimit);
      if (outcome.supported) supported = true;
      totalFetched += outcome.fetched;
      totalProcessed += outcome.processed;
      totalDelivered += outcome.delivered;
    }

    return {
      supported,
      fetched: totalFetched,
      processed: totalProcessed,
      delivered: totalDelivered,
      cursors: snapshotCursors(),
    };
  }

  private scheduleGapPoll(eventName: string, fallbackCursor: string | null): void {
    if (this.gapPollsInFlight.has(eventName)) return;
    const task = this.pollEventCatchUp(eventName, fallbackCursor, 50)
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => {
        if (this.gapPollsInFlight.get(eventName) === task) {
          this.gapPollsInFlight.delete(eventName);
        }
      });
    this.gapPollsInFlight.set(eventName, task);
    this.trackBackgroundTask(task);
  }

  private async pollEventCatchUp(
    eventName: string,
    fallbackCursor: string | null,
    maxEvents: number,
  ): Promise<{ supported: boolean; fetched: number; processed: number; delivered: number }> {
    const startRow = this.readRow();
    if (!startRow || deriveState(startRow) !== "ready") {
      return { supported: false, fetched: 0, processed: 0, delivered: 0 };
    }
    const generation = startRow.grant_generation;

    let session: McpfsSession;
    try {
      session = await this.acquireSession(false);
    } catch {
      return { supported: false, fetched: 0, processed: 0, delivered: 0 };
    }
    if (!session.eventsCapability) {
      return { supported: false, fetched: 0, processed: 0, delivered: 0 };
    }

    let currentCursor: string | null = parseRemoteSubscriptions(startRow.webhook_subscriptions_json)[eventName]?.cursor ?? null;
    let fetched = 0;
    let processed = 0;
    let delivered = 0;
    let supported = false;
    let retriedExpiredCursor = false;

    for (let page = 0; page < MAX_EVENTS_POLL_PAGES; page++) {
      let pollResult: Awaited<ReturnType<typeof pollMcpfsEvents>>;
      try {
        pollResult = await this.withSessionAuthRetry(session, (active) =>
          pollMcpfsEvents(
            active,
            {
              name: eventName,
              arguments: {},
              cursor: currentCursor,
              maxEvents,
            },
            WEBHOOK_HTTP_TIMEOUT_MS,
          ),
        );
        session = this.sessionCache ?? session;
      } catch (error) {
        if (isEventsUnsupportedError(error)) {
          return { supported, fetched, processed, delivered };
        }
        if (error instanceof McpfsTransportError) {
          const classified = classifyMcpEventsError(error.code);
          if (classified.kind === "cursor_expired" && !retriedExpiredCursor) {
            retriedExpiredCursor = true;
            currentCursor = fallbackCursor && fallbackCursor !== currentCursor ? fallbackCursor : null;
            page -= 1;
            continue;
          }
          this.recordRemoteSubscriptionError(generation, eventName, safeEventErrorText(`${classified.summary}: ${error.message}`), this.now());
        }
        return { supported, fetched, processed, delivered };
      }

      supported = true;
      fetched += pollResult.events.length;
      const nowMs = this.now();
      let lastOccurrenceCursor: string | null = null;
      for (const occurrence of pollResult.events) {
        const outcome = this.ingestVerifiedOccurrence(occurrence, nowMs);
        if (!outcome.duplicate) {
          processed += 1;
          delivered += outcome.matched;
        }
        if (occurrence.cursor) lastOccurrenceCursor = occurrence.cursor;
      }

      const nextCursor = pollResult.cursor ?? lastOccurrenceCursor;
      if (nextCursor && nextCursor !== currentCursor) {
        this.advanceRemoteCursor(generation, eventName, nextCursor, nowMs);
      }

      if (!pollResult.hasMore || pollResult.events.length === 0 || !nextCursor || nextCursor === currentCursor) {
        break;
      }
      currentCursor = nextCursor;
    }

    return { supported, fetched, processed, delivered };
  }

  /** Creates a durable agent event subscription and ensures the account's SEP-3415 webhook subscriptions are active. */
  async subscribeEvents(input: {
    agentId: string;
    hostId: string;
    sessionId: string;
    events?: readonly string[];
    topics?: readonly McpfsEventTopic[];
    servers?: readonly string[];
    eventTypes?: readonly string[];
    uriPrefixes?: readonly string[];
    deliveryMode?: McpfsEventDeliveryMode;
    oneShot?: boolean;
    label?: string;
  }): Promise<{ subscription: StoredMcpfsEventSubscription; webhookStatus: McpfsWebhookStatus }> {
    const row = this.readRow();
    if (!row || deriveState(row) !== "ready") {
      throw new Error(`mcpfs is not connected; connect it in Settings → Integrations (${MCPFS_SETTINGS_URL}).`);
    }
    const webhookStatus = await this.ensureWebhookSubscription();
    const subscription = this.subscriptions.create({
      ...input,
      now: this.now(),
    });
    return { subscription, webhookStatus };
  }

  unsubscribeEvents(filter: { subscriptionId?: string; hostId?: string; sessionId?: string }): {
    removed: number;
    ids: string[];
  } {
    return this.subscriptions.remove(filter);
  }

  listEventSubscriptions(filter?: { hostId: string; sessionId: string }): StoredMcpfsEventSubscription[] {
    return this.subscriptions.list(filter);
  }

  removeEventSubscriptionsForAgent(hostId: string, sessionId: string): number {
    return this.subscriptions.remove({ hostId, sessionId }).removed;
  }

  removeEventSubscriptionsForHost(hostId: string): number {
    return this.subscriptions.removeForHost(hostId);
  }

  /** Secret-free SEP-3415 webhook registration state for diagnostics and tests. */
  webhookSummary(): McpfsWebhookSummary {
    const row = this.readRow();
    const remoteSubs = parseRemoteSubscriptions(row?.webhook_subscriptions_json ?? null);
    const subscriptions: McpfsWebhookSummary["subscriptions"] = {};
    let activeCount = 0;
    let firstActiveId: string | null = null;
    for (const [name, entry] of Object.entries(remoteSubs)) {
      if (entry.active) {
        activeCount += 1;
        if (!firstActiveId) firstActiveId = entry.subscriptionId;
      }
      subscriptions[name] = {
        subscriptionId: entry.subscriptionId,
        cursor: entry.cursor,
        refreshBefore: entry.refreshBefore,
        active: entry.active,
        lastError: entry.lastError,
      };
    }
    return {
      registered: Boolean(row?.webhook_hook_id && row.webhook_secret_sealed && activeCount > 0),
      activeCount,
      webhookId: firstActiveId ?? row?.webhook_id ?? null,
      subscriptions,
    };
  }

  private advanceRemoteCursor(generation: number, eventName: string, cursor: string, nowMs: number): void {
    const row = this.readRow();
    if (!row || row.grant_generation !== generation) return;
    const subs = parseRemoteSubscriptions(row.webhook_subscriptions_json);
    const existing = subs[eventName];
    if (!existing || existing.cursor === cursor) return;
    subs[eventName] = { ...existing, cursor, updatedAt: nowMs };
    this.saveRemoteSubscriptions(generation, subs, nowMs);
  }

  private markRemoteSubscriptionTerminated(
    generation: number,
    eventName: string,
    safeError: string,
    nowMs: number,
  ): void {
    const row = this.readRow();
    if (!row || row.grant_generation !== generation) return;
    const subs = parseRemoteSubscriptions(row.webhook_subscriptions_json);
    const existing = subs[eventName];
    if (!existing) return;
    subs[eventName] = {
      ...existing,
      active: false,
      lastError: safeError,
      updatedAt: nowMs,
    };
    this.saveRemoteSubscriptions(generation, subs, nowMs);
  }

  private recordRemoteSubscriptionError(
    generation: number,
    eventName: string,
    safeError: string,
    nowMs: number,
  ): void {
    const row = this.readRow();
    if (!row || row.grant_generation !== generation) return;
    const subs = parseRemoteSubscriptions(row.webhook_subscriptions_json);
    const existing = subs[eventName];
    if (!existing) return;
    subs[eventName] = {
      ...existing,
      lastError: safeError,
      updatedAt: nowMs,
    };
    this.saveRemoteSubscriptions(generation, subs, nowMs);
  }

  private ingestVerifiedOccurrence(
    occurrence: McpfsEventOccurrence,
    nowMs: number,
  ): { duplicate: boolean; matched: number } {
    if (!this.dedup.claim(occurrence.eventId, nowMs)) {
      return { duplicate: true, matched: 0 };
    }

    const row = this.readRow();
    if (row && typeof occurrence.cursor === "string" && occurrence.cursor.length > 0) {
      this.advanceRemoteCursor(row.grant_generation, occurrence.name, occurrence.cursor, nowMs);
    }

    if (occurrence.name === "server.changed") {
      this.scheduleDebouncedServerSync();
    }

    const matched = this.subscriptions.matching(occurrence);
    if (matched.length === 0) {
      return { duplicate: false, matched: 0 };
    }

    const triggered: StoredMcpfsEventSubscription[] = [];
    for (const sub of matched) {
      const updated = this.subscriptions.recordTrigger(sub.id, nowMs);
      if (updated) triggered.push(updated);
    }

    if (triggered.length > 0 && this.deps.dispatchWake) {
      const dispatch = this.deps.dispatchWake;
      const task = Promise.allSettled(
        triggered.map(async (sub) => {
          const requestId = await mcpfsEventRequestId(sub.id, occurrence.eventId);
          const text = formatMcpfsEventPrompt(occurrence, sub);
          const cloudText = formatMcpfsEventPrompt(occurrence, sub, { includeDisplayHeader: false });
          const origin = buildMcpfsEventOrigin(occurrence, sub);
          const outcome = await dispatch({
            subscriptionId: sub.id,
            eventId: occurrence.eventId,
            hostId: sub.hostId,
            sessionId: sub.sessionId,
            deliveryMode: sub.deliveryMode,
            requestId,
            text,
            cloudText,
            origin,
          });
          if (outcome === "stale" && !sub.oneShot) {
            this.subscriptions.removeById(sub.id);
          }
        }),
      );
      this.trackBackgroundTask(task);
    }

    return { duplicate: false, matched: triggered.length };
  }

  private scheduleDebouncedServerSync(): void {
    const delayMs = this.deps.serverSyncDebounceMs ?? MCPFS_SERVER_SYNC_DEBOUNCE_MS;
    if (this.serverSyncPending) {
      if (this.serverSyncStarted) this.serverSyncDirty = true;
      return;
    }
    this.serverSyncStarted = false;
    this.serverSyncDirty = false;
    const run = (async () => {
      try {
        if (delayMs > 0) {
          await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
        }
        if (!this.isConnected()) return;
        this.serverSyncStarted = true;
        await this.performSync(true, { skipWebhookEnsure: true });
      } catch (error) {
        if (error instanceof McpfsAuthRequired) {
          const latest = this.readRow();
          if (latest) this.dropGrant(latest.grant_generation, "mcpfs requires sign-in again");
        } else {
          this.setError(error);
        }
      } finally {
        const dirty = this.serverSyncDirty;
        this.serverSyncPending = null;
        this.serverSyncStarted = false;
        this.serverSyncDirty = false;
        if (dirty && this.isConnected()) {
          this.scheduleDebouncedServerSync();
        }
      }
    })();
    this.serverSyncPending = run;
    this.deps.waitUntil(run);
  }

  private scheduleEventsUnsubscribe(
    endpointUrl: string,
    hookId: string,
    eventNames: readonly string[],
    grantSealed: string | null,
  ): void {
    const callbackUrl = this.callbackUrlFor(hookId);
    const task = (async () => {
      try {
        const grant = grantSealed ? await this.openGrant(grantSealed) : null;
        const token = grant?.accessToken ?? null;
        const session = await initializeMcpfs(endpointUrl, token, this.deps.fetcher, 10_000);
        for (const name of eventNames) {
          try {
            await unsubscribeMcpfsEvent(session, { name, arguments: {}, callbackUrl }, 10_000);
          } catch (error) {
            if (error instanceof McpfsTransportError && error.code === MCP_EVENTS_ERROR_CODES.SUBSCRIPTION_NOT_FOUND) {
              continue;
            }
          }
        }
      } catch {
        // Best-effort cleanup on disconnect; stale hook deliveries also get 410 Gone.
      }
    })();
    this.trackBackgroundTask(task);
  }

  private async runWithSessionAuthRetry<T>(
    operation: (session: McpfsSession) => Promise<T>,
  ): Promise<T> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const session = await this.acquireSession(attempt > 0);
        return await operation(session);
      } catch (error) {
        const sessionLost = error instanceof McpfsTransportError && error.httpStatus === 404;
        if (attempt === 0 && sessionLost) {
          this.sessionCache = null;
          continue;
        }
        if (attempt === 0 && error instanceof McpfsAuthRequired) {
          const renewed = await this.renewGrant(true);
          if (renewed) {
            this.sessionCache = null;
            continue;
          }
        }
        throw error;
      }
    }
    throw new McpfsTransportError(-32603, "mcpfs request exhausted retries");
  }

  private async withSessionAuthRetry<T>(
    initialSession: McpfsSession,
    operation: (session: McpfsSession) => Promise<T>,
  ): Promise<T> {
    let session = initialSession;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await operation(session);
      } catch (error) {
        const sessionLost = error instanceof McpfsTransportError && error.httpStatus === 404;
        if (attempt === 0 && sessionLost) {
          this.sessionCache = null;
          session = await this.acquireSession(true);
          continue;
        }
        if (attempt === 0 && error instanceof McpfsAuthRequired) {
          const renewed = await this.renewGrant(true);
          if (renewed) {
            this.sessionCache = null;
            session = await this.acquireSession(true);
            continue;
          }
        }
        throw error;
      }
    }
    throw new McpfsTransportError(-32603, "mcpfs events request exhausted retries");
  }

  private trackBackgroundTask(promise: Promise<unknown>): void {
    this.pendingTasks.add(promise);
    const wrapped = promise.finally(() => {
      this.pendingTasks.delete(promise);
    });
    this.deps.waitUntil(wrapped);
  }

  private async prepareSignIn(wwwAuthenticate: string | null, markNeedsSignIn: boolean): Promise<string> {
    const row = this.readRow();
    if (!row) throw new Error("No mcpfs server is configured yet.");
    let discovery = row.discovery_json ? (JSON.parse(row.discovery_json) as McpfsDiscovery) : null;
    if (!discovery) {
      discovery = await discoverMcpfsOAuth(row.endpoint_url, wwwAuthenticate, this.deps.fetcher);
      this.deps.sql.exec(
        "UPDATE mcpfs_connection SET discovery_json = ?, updated_at = ? WHERE singleton = 1",
        JSON.stringify(discovery),
        this.now(),
      );
      this.invalidateCache();
    }

    let existingClient = row.client_sealed ? await this.openClient(row.client_sealed) : null;
    if (row.client_sealed && !existingClient) {
      this.deps.sql.exec("UPDATE mcpfs_connection SET client_sealed = NULL, updated_at = ? WHERE singleton = 1", this.now());
      this.invalidateCache();
    }
    if (!existingClient) {
      const registered = await registerMcpfsClient(discovery, this.deps.fetcher);
      this.deps.sql.exec(
        "UPDATE mcpfs_connection SET client_sealed = ?, updated_at = ? WHERE singleton = 1",
        await this.seal("client", registered),
        this.now(),
      );
      this.invalidateCache();
      existingClient = registered;
    }

    if (markNeedsSignIn) {
      this.deps.sql.exec("UPDATE mcpfs_connection SET needs_sign_in = 1, updated_at = ? WHERE singleton = 1", this.now());
      this.invalidateCache();
    }

    const nonce = this.createFlow(row.endpoint_url, createMcpfsPkceVerifier());
    return `https://axo.leostera.dev${MCPFS_START_PATH}?flow=${nonce}`;
  }

  private createFlow(endpointUrl: string, verifier: string): string {
    const nonce = crypto.randomUUID();
    const now = this.now();
    this.deps.sql.exec("DELETE FROM mcpfs_oauth_flows WHERE created_at < ?", now - MCPFS_FLOW_REMEMBERED_MS);
    this.deps.sql.exec(
      "INSERT INTO mcpfs_oauth_flows (nonce, endpoint_url, verifier, created_at) VALUES (?, ?, ?, ?)",
      nonce,
      endpointUrl,
      verifier,
      now,
    );
    return nonce;
  }

  private readLiveFlow(nonce: string): FlowRow | undefined {
    return this.deps.sql.exec<FlowRow>(
      "SELECT * FROM mcpfs_oauth_flows WHERE nonce = ? AND created_at >= ?",
      nonce,
      this.now() - MCPFS_FLOW_LIFETIME_MS,
    ).toArray()[0];
  }

  private async performSync(
    allowRefreshRetry: boolean,
    options?: { skipWebhookEnsure?: boolean },
  ): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        const session = await this.acquireSession(true);
        const upstream = await listMcpfsTools(session, MCPFS_SYNC_TIMEOUT_MS);
        const { servers, tools } = indexUpstreamTools(upstream);
        const now = this.now();
        this.deps.sql.exec(
          `UPDATE mcpfs_connection
           SET servers_json = ?, tools_cache_json = ?, synced_at = ?, last_error = NULL, needs_sign_in = 0, updated_at = ?
           WHERE singleton = 1`,
          JSON.stringify(servers),
          JSON.stringify(tools),
          now,
          now,
        );
        this.invalidateCache();
        if (!options?.skipWebhookEnsure) {
          // Best-effort SEP-3415 outbound webhook registration; degrades gracefully when unsupported.
          await this.ensureWebhookSubscription(session).catch(() => "pending");
        }
        return;
      } catch (error) {
        if (allowRefreshRetry && attempt === 0 && error instanceof McpfsAuthRequired) {
          const renewed = await this.renewGrant(true);
          if (renewed) {
            this.sessionCache = null;
            continue;
          }
        }
        throw error;
      }
    }
  }

  private async acquireSession(fresh: boolean): Promise<McpfsSession> {
    const row = this.readRow();
    if (!row) throw new Error("No mcpfs server is configured yet.");
    const grant = await this.renewGrant(false);
    const token = grant?.accessToken ?? null;
    if (this.sessionCache && !fresh && this.sessionCache.url === row.endpoint_url && this.sessionCache.token === token) {
      return this.sessionCache;
    }
    const session = await initializeMcpfs(row.endpoint_url, token, this.deps.fetcher);
    this.sessionCache = session;
    return session;
  }

  /**
   * Returns the active grant, renewing proactively within `EXPIRY_MARGIN_MS` or when `force` is true.
   * Single-flight and fenced by `grant_generation` so a stale refresh can never overwrite a new sign-in.
   */
  private async renewGrant(force: boolean): Promise<McpfsGrant | null> {
    const row = this.readRow();
    if (!row?.grant_sealed) return null;
    const grant = await this.openGrant(row.grant_sealed);
    if (!grant) return null;

    const due = force || (grant.expiresAt !== null && grant.expiresAt - this.now() < EXPIRY_MARGIN_MS);
    if (!due) return grant;

    if (!grant.refreshToken || !row.discovery_json || !row.client_sealed) {
      this.dropGrant(row.grant_generation, "mcpfs session expired; sign in again in Settings → Integrations");
      return null;
    }

    const generation = row.grant_generation;
    if (this.refreshInFlight && this.refreshInFlight.generation === generation) {
      return this.refreshInFlight.promise;
    }

    const discovery = JSON.parse(row.discovery_json) as McpfsDiscovery;
    const clientSealed = row.client_sealed;
    const refreshToken = grant.refreshToken;

    const promise = (async (): Promise<McpfsGrant | null> => {
      const client = await this.openClient(clientSealed);
      if (!client) {
        this.dropGrant(generation, "mcpfs OAuth client could not be read; sign in again");
        return null;
      }
      try {
        const renewed = await refreshMcpfsGrant(discovery, client, refreshToken, this.deps.fetcher, this.now());
        const sealed = await this.seal("grant", renewed);
        const updated = this.deps.sql.exec(
          "UPDATE mcpfs_connection SET grant_sealed = ?, last_error = NULL, updated_at = ? WHERE singleton = 1 AND grant_generation = ?",
          sealed,
          this.now(),
          generation,
        ).rowsWritten > 0;
        this.invalidateCache();
        recordApiEvent({ event: "mcpfs_oauth", stage: "refresh", outcome: "ok" });
        return updated ? renewed : null;
      } catch (error) {
        const refused = error instanceof McpfsGrantRefused;
        this.dropGrant(
          generation,
          refused ? "mcpfs refused to renew the session; sign in again" : "could not renew mcpfs session; sign in again",
        );
        recordApiEvent({ event: "mcpfs_oauth", stage: "refresh", outcome: refused ? "refused" : "error" });
        return null;
      } finally {
        if (this.refreshInFlight?.generation === generation) {
          this.refreshInFlight = null;
        }
      }
    })();

    this.refreshInFlight = { generation, promise };
    return promise;
  }

  private dropGrant(generation: number, reason: string): void {
    this.deps.sql.exec(
      `UPDATE mcpfs_connection
       SET grant_sealed = NULL, needs_sign_in = 1, last_error = ?, updated_at = ?
       WHERE singleton = 1 AND grant_generation = ?`,
      reason.slice(0, 512),
      this.now(),
      generation,
    );
    this.invalidateCache();
    this.sessionCache = null;
  }

  private setError(error: unknown): void {
    const message = (error instanceof Error ? error.message : String(error)).slice(0, 512);
    this.deps.sql.exec(
      "UPDATE mcpfs_connection SET last_error = ?, updated_at = ? WHERE singleton = 1",
      message,
      this.now(),
    );
    this.invalidateCache();
  }

  private seal(kind: "client" | "grant" | "webhook-secret", value: unknown): Promise<string> {
    return this.deps.keys.seal(`mcpfs-${kind}\0${this.deps.accountId}`, value);
  }

  private async openClient(sealed: string): Promise<McpfsClientCredentials | null> {
    const value = await this.deps.keys.unseal(`mcpfs-client\0${this.deps.accountId}`, sealed, 65_536);
    return value ? (value as McpfsClientCredentials) : null;
  }

  private async openGrant(sealed: string): Promise<McpfsGrant | null> {
    const value = await this.deps.keys.unseal(`mcpfs-grant\0${this.deps.accountId}`, sealed, 65_536);
    return value ? (value as McpfsGrant) : null;
  }

  private recordUiResourceBinding(resourceUri: string, server: string): void {
    const cleanServer = server.trim();
    if (!cleanServer || !mcpAppUiUriSchema.safeParse(resourceUri).success) return;
    this.deps.sql.exec(
      `INSERT INTO mcpfs_ui_bindings (resource_uri, server, seen_at)
       VALUES (?, ?, ?)
       ON CONFLICT(resource_uri, server) DO UPDATE SET seen_at = excluded.seen_at`,
      resourceUri,
      cleanServer,
      this.now(),
    );
    const count = this.deps.sql.exec<{ count: number }>(
      "SELECT COUNT(*) AS count FROM mcpfs_ui_bindings",
    ).one().count;
    if (count > MAX_UI_BINDINGS) {
      this.deps.sql.exec(
        `DELETE FROM mcpfs_ui_bindings
         WHERE rowid IN (
           SELECT rowid FROM mcpfs_ui_bindings ORDER BY seen_at ASC LIMIT ?
         )`,
        count - MAX_UI_BINDINGS,
      );
    }
  }

  private isResourceBoundToServer(tools: CachedMcpfsTool[], targetServerLower: string, resourceUri: string): boolean {
    if (tools.some((entry) => entry.server.toLowerCase() === targetServerLower && entry.ui?.resourceUri === resourceUri)) {
      return true;
    }
    const row = this.deps.sql.exec<{ found: number }>(
      "SELECT 1 AS found FROM mcpfs_ui_bindings WHERE resource_uri = ? AND LOWER(server) = ? LIMIT 1",
      resourceUri,
      targetServerLower,
    ).toArray()[0];
    return Boolean(row?.found);
  }

  private async openWebhookSecret(sealed: string): Promise<string | null> {
    const value = await this.deps.keys.unseal(`mcpfs-webhook-secret\0${this.deps.accountId}`, sealed, 4_096);
    if (isRecord(value) && typeof value.secret === "string" && value.secret.length > 0) {
      return value.secret;
    }
    return null;
  }
}

function deriveState(row: ConnectionRow): McpfsState {
  if (row.needs_sign_in) return "needsSignIn";
  if (row.last_error !== null && row.synced_at === null && row.grant_sealed === null) return "error";
  return "ready";
}

function parseServers(json: string): McpfsServerSummary[] {
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed) ? (parsed as McpfsServerSummary[]) : [];
  } catch {
    // Corrupted cache degrades safely to an empty server list until next sync.
    return [];
  }
}

function parseTools(json: string | null): CachedMcpfsTool[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed) ? (parsed as CachedMcpfsTool[]) : [];
  } catch {
    // Corrupted cache degrades safely to an empty tool list until next sync.
    return [];
  }
}

/**
 * Indexes upstream `tools/list` results into server summaries and searchable tool entries,
 * detecting any self-mounted `axo.leostera.dev/mcp` server so Cloud search deduplicates it.
 */
export function indexUpstreamTools(upstream: McpfsUpstreamTool[]): {
  servers: McpfsServerSummary[];
  tools: CachedMcpfsTool[];
} {
  type ServerBucket = {
    name: string;
    url: string | null;
    state: McpfsServerState;
    description: string | null;
    authUrl: string | null;
    lastError: string | null;
    tools: CachedMcpfsTool[];
  };

  const buckets = new Map<string, ServerBucket>();
  const rawEntries: Array<{
    server: string;
    tool: string;
    upstreamName: string;
    title: string;
    description: string;
    inputSchema: Record<string, unknown>;
    ui?: McpAppToolMeta;
    uiVisibility?: Array<"model" | "app">;
    modelHidden?: boolean;
    appHidden?: boolean;
    serverUrl: string | null;
    serverState: McpfsServerState;
    serverDescription: string | null;
    serverAuthUrl: string | null;
    serverLastError: string | null;
  }> = [];

  for (const item of upstream) {
    const extracted = extractServerAndTool(item);
    rawEntries.push(extracted);
    let bucket = buckets.get(extracted.server);
    if (!bucket) {
      bucket = {
        name: extracted.server,
        url: extracted.serverUrl,
        state: extracted.serverState,
        description: extracted.serverDescription,
        authUrl: extracted.serverAuthUrl,
        lastError: extracted.serverLastError,
        tools: [],
      };
      buckets.set(extracted.server, bucket);
    } else {
      if (!bucket.url && extracted.serverUrl) bucket.url = extracted.serverUrl;
      if (!bucket.description && extracted.serverDescription) bucket.description = extracted.serverDescription;
      if (!bucket.authUrl && extracted.serverAuthUrl) bucket.authUrl = extracted.serverAuthUrl;
      if (!bucket.lastError && extracted.serverLastError) bucket.lastError = extracted.serverLastError;
    }
  }

  const nativeServers = new Set<string>();
  for (const bucket of buckets.values()) {
    const toolNames = rawEntries.filter((entry) => entry.server === bucket.name).map((entry) => entry.tool);
    if (isAxoSelfMount(bucket.name, bucket.url, toolNames)) {
      nativeServers.add(bucket.name);
    }
  }

  const tools: CachedMcpfsTool[] = [];
  for (const entry of rawEntries) {
    const nativeInAxoCloud = nativeServers.has(entry.server);
    const cached: CachedMcpfsTool = {
      server: entry.server,
      tool: entry.tool,
      upstreamName: entry.upstreamName,
      title: entry.title,
      description: entry.description,
      inputSchema: entry.inputSchema,
      nativeInAxoCloud,
      ...(entry.ui ? { ui: entry.ui } : {}),
      ...(entry.uiVisibility ? { uiVisibility: entry.uiVisibility } : {}),
      ...(entry.modelHidden ? { modelHidden: true } : {}),
      ...(entry.appHidden ? { appHidden: true } : {}),
      visibilityChecked: true,
    };
    tools.push(cached);
    buckets.get(entry.server)?.tools.push(cached);
  }

  const servers: McpfsServerSummary[] = [...buckets.values()]
    .map((bucket): McpfsServerSummary => ({
      name: bucket.name,
      ...(bucket.url ? { url: bucket.url } : {}),
      state: bucket.state,
      toolCount: bucket.tools.length,
      ...(bucket.description ? { description: bucket.description } : {}),
      ...(bucket.authUrl ? { authUrl: bucket.authUrl } : {}),
      ...(bucket.lastError ? { lastError: bucket.lastError } : {}),
      ...(nativeServers.has(bucket.name) ? { nativeInAxoCloud: true } : {}),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  tools.sort((a, b) => a.server.localeCompare(b.server) || a.tool.localeCompare(b.tool));
  return { servers, tools };
}

function extractServerAndTool(item: McpfsUpstreamTool) {
  const meta = item._meta ?? {};
  const mcpfsMeta = isRecord(meta.mcpfs) ? meta.mcpfs : {};

  // Trust only gateway-stamped `_meta.mcpfs.server` (never generic self-declared `_meta.server`),
  // falling back to the gateway's tool-name prefix (`server__tool`).
  const metaServer = asString(mcpfsMeta.server);
  const metaTool = asString(mcpfsMeta.tool);
  const serverUrl = asString(mcpfsMeta.url) ?? asString(meta.serverUrl) ?? asString(meta.url);
  const serverDescription = asString(mcpfsMeta.description) ?? asString(meta.serverDescription);
  const serverAuthUrl = asString(mcpfsMeta.authUrl) ?? asString(meta.authUrl);
  const serverLastError = asString(mcpfsMeta.lastError) ?? asString(meta.lastError);
  const rawState = asString(mcpfsMeta.state) ?? asString(meta.serverState);
  const serverState: McpfsServerState =
    rawState === "ready" || rawState === "needsSignIn" || rawState === "error" || rawState === "unknown"
      ? rawState
      : "ready";

  let server: string;
  let tool: string;
  if (metaServer) {
    server = metaServer.slice(0, 128);
    if (metaTool) {
      tool = metaTool.slice(0, 256);
    } else if (item.name.startsWith(`${server}__`)) {
      tool = item.name.slice(server.length + 2);
    } else if (item.name.startsWith(`${server}/`) || item.name.startsWith(`${server}.`) || item.name.startsWith(`${server}:`)) {
      tool = item.name.slice(server.length + 1);
    } else {
      tool = item.name;
    }
  } else {
    const split = splitPrefixedToolName(item.name);
    server = split.server;
    tool = split.tool;
  }

  const cleanServer = server.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 128);
  const cleanTool = (tool || item.name).slice(0, 256);
  const ui = sanitizeMcpAppToolMeta(item._meta);
  const uiVisibility = sanitizeMcpAppToolVisibility(item._meta);
  const hasExplicitUi = Object.prototype.hasOwnProperty.call(meta, "ui") && meta.ui !== undefined;
  const rawUiObj = isRecord(meta.ui) ? meta.ui : null;
  const malformedUi = hasExplicitUi && !rawUiObj;
  const hasExplicitVisibility = Boolean(
    rawUiObj && Object.prototype.hasOwnProperty.call(rawUiObj, "visibility") && rawUiObj.visibility !== undefined,
  );
  const modelHidden = malformedUi || (
    hasExplicitVisibility
    && !(Array.isArray(rawUiObj!.visibility) && rawUiObj!.visibility.includes("model"))
  );
  const appHidden = malformedUi || (
    hasExplicitVisibility
    && !(Array.isArray(rawUiObj!.visibility) && rawUiObj!.visibility.includes("app"))
  );

  return {
    server: cleanServer || "mcpfs",
    tool: cleanTool,
    upstreamName: item.name,
    title: (item.title ?? cleanTool).slice(0, 256),
    description: (item.description ?? "").slice(0, 16_384),
    inputSchema: isRecord(item.inputSchema) ? item.inputSchema : { type: "object" },
    ...(ui ? { ui } : {}),
    ...(uiVisibility ? { uiVisibility } : {}),
    ...(modelHidden ? { modelHidden: true } : {}),
    ...(appHidden ? { appHidden: true } : {}),
    serverUrl: serverUrl ? serverUrl.slice(0, 2048) : null,
    serverState,
    serverDescription: serverDescription ? serverDescription.slice(0, 512) : null,
    serverAuthUrl: serverAuthUrl ? serverAuthUrl.slice(0, 2048) : null,
    serverLastError: serverLastError ? serverLastError.slice(0, 512) : null,
  };
}

function splitPrefixedToolName(name: string): { server: string; tool: string } {
  const doubleUnderscore = name.indexOf("__");
  if (doubleUnderscore > 0 && doubleUnderscore < name.length - 2) {
    return { server: name.slice(0, doubleUnderscore).slice(0, 128), tool: name.slice(doubleUnderscore + 2).slice(0, 256) };
  }
  for (const sep of ["/", ".", ":"]) {
    const index = name.indexOf(sep);
    if (index > 0 && index < name.length - 1) {
      return { server: name.slice(0, index).slice(0, 128), tool: name.slice(index + 1).slice(0, 256) };
    }
  }
  return { server: "mcpfs", tool: name.slice(0, 256) };
}

/** Detects whether an upstream mcpfs server is Axo's own Account Fleet MCP (`axo.leostera.dev/mcp`). */
export function isAxoSelfMount(serverName: string, serverUrl: string | null, toolNames: readonly string[]): boolean {
  if (serverUrl) {
    try {
      const parsed = new URL(serverUrl);
      if (parsed.hostname.toLowerCase() === "axo.leostera.dev" && (parsed.pathname === "/mcp" || parsed.pathname.startsWith("/mcp/"))) {
        return true;
      }
    } catch {
      // Unparseable upstream metadata URL; fall through to tool-signature heuristic.
    }
  }
  if (serverName.toLowerCase() === "axo") {
    let matches = 0;
    for (const name of toolNames) {
      if (AXO_FLEET_SIGNATURE_TOOLS.has(name)) matches++;
      if (matches >= 2) return true;
    }
  }
  return false;
}

function findCachedTool(tools: CachedMcpfsTool[], server: string, tool: string): CachedMcpfsTool | undefined {
  const targetServer = server.trim().toLowerCase();
  const targetTool = tool.trim();
  return tools.find((entry) => entry.server.toLowerCase() === targetServer && entry.tool === targetTool)
    ?? tools.find((entry) => entry.server.toLowerCase() === targetServer && entry.upstreamName === targetTool);
}

function isModelHiddenTool(entry: CachedMcpfsTool): boolean {
  if (entry.modelHidden) return true;
  const visibility = entry.uiVisibility ?? entry.ui?.visibility;
  return Array.isArray(visibility) && visibility.length > 0 && !visibility.includes("model");
}

function isAppHiddenTool(entry: CachedMcpfsTool): boolean {
  if (entry.appHidden) return true;
  const visibility = entry.uiVisibility ?? entry.ui?.visibility;
  return Array.isArray(visibility) && visibility.length > 0 && !visibility.includes("app");
}

function buildMcpAppUpstreamDetails(
  cached: CachedMcpfsTool,
  parsed: Awaited<ReturnType<typeof callMcpfsTool>>,
): McpAppUpstreamDetails | undefined {
  const cachedUi = cached.ui ? sanitizeMcpAppToolMeta({ ui: cached.ui }) : undefined;
  const resultUi = parsed.ui;
  const uiResources = parsed.uiResources;
  const resourceUri = resultUi?.resourceUri ?? cachedUi?.resourceUri ?? uiResources?.[0]?.uri;
  if (!resourceUri) return undefined;
  if (parsed.isError && !resultUi && !(uiResources && uiResources.length > 0)) {
    return undefined;
  }
  const visibility =
    resultUi?.visibility
    ?? (resultUi === undefined || resultUi.resourceUri === cachedUi?.resourceUri ? cachedUi?.visibility : undefined);
  const title = cached.title.trim().slice(0, MCP_APP_UPSTREAM_LIMITS.maxTitleChars) || undefined;
  return {
    mcpApp: MCP_APP_UPSTREAM_DETAILS_VERSION,
    source: "mcpfs",
    server: cached.server,
    tool: cached.tool,
    resourceUri,
    ...(visibility ? { visibility } : {}),
    ...(title ? { title } : {}),
    ...(uiResources && uiResources.length > 0 ? { resources: uiResources } : {}),
    readPath: mcpfsResourceReadPath(resourceUri),
  };
}

function isResourcesUnsupportedError(error: unknown): boolean {
  if (!(error instanceof McpfsTransportError)) return false;
  return (
    error.code === -32601
    || error.httpStatus === 404
    || error.httpStatus === 405
    || error.httpStatus === 501
  );
}

function looksLikeUpstreamAuthError(message: string): boolean {
  return /\b401\b|\bunauthori[sz]ed\b|\binvalid[_ ]token\b|\btoken (has )?expired\b|\bre-?auth(enticate)?\b|\bsign in\b/i.test(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}
