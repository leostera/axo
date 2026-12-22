import { pkceChallenge } from "@axo/apps";
import type { McpfsServerState, McpfsServerSummary, McpfsServersResponse, McpfsState, McpfsStatus } from "@axo/protocol";
import { recordApiEvent } from "../observability";
import { addColumns } from "../schema";
import {
  callMcpfsTool,
  initializeMcpfs,
  listMcpfsTools,
  MCPFS_CALL_DEFAULT_TIMEOUT_MS,
  MCPFS_CALL_MAX_TIMEOUT_MS,
  MCPFS_SYNC_TIMEOUT_MS,
  McpfsAuthRequired,
  McpfsOutcomeUnknown,
  McpfsTransportError,
  type McpfsSession,
  type McpfsUpstreamTool,
} from "./client";
import {
  constantTimeEqual,
  formatMcpfsEventPrompt,
  generateWebhookHookId,
  generateWebhookSecret,
  MCPFS_EVENT_TOPICS,
  MCPFS_SERVER_SYNC_DEBOUNCE_MS,
  MCPFS_WEBHOOK_PATH_PREFIX,
  MCPFS_WEBHOOK_TIMESTAMP_SKEW_SECONDS,
  mcpfsEventEnvelopeSchema,
  McpfsEventDedupStore,
  mcpfsEventRequestId,
  McpfsEventSubscriptionStore,
  mcpfsOutboundSubscriptionResponseSchema,
  verifyMcpfsWebhookSignature,
  type McpfsCatchUpResult,
  type McpfsEventDeliveryMode,
  type McpfsEventEnvelope,
  type McpfsEventTopic,
  type McpfsEventWake,
  type McpfsEventWakeOutcome,
  type McpfsWebhookHeaders,
  type McpfsWebhookResult,
  type McpfsWebhookStatus,
  type StoredMcpfsEventSubscription,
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
  }>;
  total: number;
  nextOffset?: number;
  syncedAt: string | null;
};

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
  private readonly pendingTasks = new Set<Promise<unknown>>();
  private readonly activeCalls = new Map<string, AbortController>();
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
      last_delivered_seq INTEGER NOT NULL DEFAULT 0,
      created_at REAL NOT NULL,
      updated_at REAL NOT NULL
    )`);
    addColumns(deps.sql, "mcpfs_connection", {
      webhook_id: "TEXT",
      webhook_hook_id: "TEXT",
      webhook_secret_sealed: "TEXT",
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
    if (prior?.webhook_id && prior.endpoint_url !== endpointUrl) {
      this.scheduleWebhookDelete(prior.endpoint_url, prior.webhook_id, prior.grant_sealed);
    }
    const nextGeneration = (prior?.grant_generation ?? 0) + 1;

    this.deps.sql.exec("DELETE FROM mcpfs_oauth_flows");
    this.dedup.clear();
    this.deps.sql.exec(
      `INSERT INTO mcpfs_connection (
        singleton, endpoint_url, dashboard_url, discovery_json, client_sealed, grant_sealed,
        grant_generation, servers_json, tools_cache_json, synced_at, last_error, needs_sign_in,
        webhook_id, webhook_hook_id, webhook_secret_sealed, last_delivered_seq,
        created_at, updated_at
      ) VALUES (1, ?, ?, NULL, NULL, NULL, ?, '[]', NULL, NULL, NULL, 0, NULL, NULL, NULL, 0, ?, ?)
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

  /** Disconnects `mcpfs`, best-effort deletes the remote webhook, and wipes all local credentials & webhook state. */
  disconnect(): McpfsStatus {
    const prior = this.readRow();
    if (prior?.webhook_id) {
      this.scheduleWebhookDelete(prior.endpoint_url, prior.webhook_id, prior.grant_sealed);
    }
    this.deps.sql.exec("DELETE FROM mcpfs_connection");
    this.deps.sql.exec("DELETE FROM mcpfs_oauth_flows");
    this.dedup.clear();
    this.invalidateCache();
    this.sessionCache = null;
    this.refreshInFlight = null;
    this.webhookEnsureInFlight = null;
    this.serverSyncDirty = false;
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
      })),
      total: scored.length,
      ...(nextOffset < scored.length ? { nextOffset } : {}),
      syncedAt: row.synced_at === null ? null : new Date(row.synced_at).toISOString(),
    };
  }

  /**
   * Executes one external tool on the account's `mcpfs` server for Axo Cloud.
   *
   * - Enforces up to 120s per-call timeout.
   * - Verifies `authorize()` (cloud host identity) before dispatch.
   * - Logs start/finish in the account's tamper-evident `CallLog`.
   * - On HTTP 401 from `mcpfs`: attempts one single-flight refresh & retry; if refused, marks `needs_sign_in = 1`.
   * - On upstream JSON-RPC `isError: true`: NEVER invalidates Axo's `mcpfs` grant; returns structured tool error.
   * - On timeout/abort/network drop after send: NEVER replays; marks `CallLog` outcome `"unknown"`.
   */
  async callCloudTool(
    request: McpfsCallRequest,
    authorize?: () => Promise<boolean>,
  ): Promise<unknown> {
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
          if (parsed.isError) {
            // Upstream tool errors (including upstream 401s inside mcpfs) NEVER drop Axo's mcpfs grant.
            await this.deps.log?.finish(request.callId, "error", parsed.errorText, this.now());
            recordApiEvent({ event: "mcpfs_call", outcome: "tool_error", durationMs: Math.max(0, this.now() - started), timeoutMs });
            const upstreamAuth = looksLikeUpstreamAuthError(parsed.errorText);
            return {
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
            };
          }
          await this.deps.log?.finish(request.callId, "ok", null, this.now());
          recordApiEvent({ event: "mcpfs_call", outcome: "ok", durationMs: Math.max(0, this.now() - started), timeoutMs });
          return parsed.output;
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

  // ─── MCP Events: Outbound Webhook, Inbound Receiver & Agent Subscriptions ──

  /**
   * Registers or upserts the single account-level webhook subscription on `mcpfs`.
   * Gracefully returns `"unsupported"` on HTTP 404/405/501 without failing connect/sync.
   */
  async ensureWebhookSubscription(): Promise<McpfsWebhookStatus> {
    const row = this.readRow();
    if (!row || deriveState(row) !== "ready") return "pending";

    const generation = row.grant_generation;
    if (this.webhookEnsureInFlight && this.webhookEnsureInFlight.generation === generation) {
      return this.webhookEnsureInFlight.promise;
    }

    const promise = this.performEnsureWebhookSubscription(generation).finally(() => {
      if (this.webhookEnsureInFlight?.generation === generation) {
        this.webhookEnsureInFlight = null;
      }
    });
    this.webhookEnsureInFlight = { generation, promise };
    return promise;
  }

  private async performEnsureWebhookSubscription(generation: number): Promise<McpfsWebhookStatus> {
    const row = this.readRow();
    if (!row || row.grant_generation !== generation || deriveState(row) !== "ready") {
      return "pending";
    }

    const existingSecret = row.webhook_secret_sealed ? await this.openWebhookSecret(row.webhook_secret_sealed) : null;
    const hookId = row.webhook_hook_id ?? generateWebhookHookId();
    const secret = existingSecret ?? generateWebhookSecret();
    const mcpfsOrigin = new URL(row.endpoint_url).origin;
    const axoOrigin = (this.deps.axoOrigin ?? new URL(MCPFS_CALLBACK_URL).origin).replace(/\/+$/, "");
    const callbackUrl = `${axoOrigin}${MCPFS_WEBHOOK_PATH_PREFIX}/${this.deps.accountId}/${hookId}`;

    const payload = JSON.stringify({
      externalId: `axo:${this.deps.accountId}`,
      callbackUrl,
      secret,
      topics: [...MCPFS_EVENT_TOPICS],
      label: "axo-cloud",
    });

    for (let attempt = 0; attempt < 2; attempt++) {
      const grant = await this.renewGrant(attempt > 0);
      const token = grant?.accessToken ?? null;
      let response: Response;
      try {
        response = await this.deps.fetcher(`${mcpfsOrigin}/api/events/subscriptions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: payload,
          redirect: "manual",
          signal: AbortSignal.timeout(WEBHOOK_HTTP_TIMEOUT_MS),
        });
      } catch {
        return row.webhook_id ? "active" : "pending";
      }

      if (response.status === 401 && attempt === 0) {
        await response.body?.cancel();
        const refreshed = await this.renewGrant(true);
        if (refreshed) continue;
        return row.webhook_id ? "active" : "pending";
      }
      if (response.status === 404 || response.status === 405 || response.status === 501) {
        await response.body?.cancel();
        return "unsupported";
      }
      if (response.status !== 200 && response.status !== 201) {
        await response.body?.cancel();
        return row.webhook_id ? "active" : "pending";
      }

      let parsedBody: unknown;
      try {
        parsedBody = await response.json();
      } catch {
        return row.webhook_id ? "active" : "pending";
      }
      const parsed = mcpfsOutboundSubscriptionResponseSchema.safeParse(parsedBody);
      if (!parsed.success) {
        return row.webhook_id ? "active" : "pending";
      }

      const effectiveSecret = parsed.data.secret ?? secret;
      const sealedSecret = await this.seal("webhook-secret", { secret: effectiveSecret });
      const nextSeq = Math.max(row.last_delivered_seq ?? 0, parsed.data.lastDeliveredSeq ?? 0);
      const latest = this.readRow();
      if (!latest || latest.grant_generation !== generation) return "pending";

      this.deps.sql.exec(
        `UPDATE mcpfs_connection
         SET webhook_id = ?, webhook_hook_id = ?, webhook_secret_sealed = ?,
             last_delivered_seq = MAX(COALESCE(last_delivered_seq, 0), ?), updated_at = ?
         WHERE singleton = 1 AND grant_generation = ?`,
        parsed.data.id,
        hookId,
        sealedSecret,
        nextSeq,
        this.now(),
        generation,
      );
      this.invalidateCache();
      return "active";
    }
    return "pending";
  }

  /**
   * Verifies and processes one inbound signed webhook from `mcpfs`.
   * Dispatches agent wakes via `waitUntil` and returns promptly (`202 Accepted`).
   */
  async receiveWebhook(input: {
    hookId: string;
    rawBody: string;
    headers: McpfsWebhookHeaders;
  }): Promise<McpfsWebhookResult> {
    const row = this.readRow();
    if (
      !row
      || !row.webhook_id
      || !row.webhook_hook_id
      || !row.webhook_secret_sealed
      || !constantTimeEqual(row.webhook_hook_id, input.hookId)
    ) {
      return { status: 410, body: { error: "Webhook subscription is no longer active" } };
    }

    const { eventId, seq: seqHeader, timestamp, subscriptionId, signature } = input.headers;
    if (!timestamp || !/^\d+$/.test(timestamp.trim())) {
      return { status: 401, body: { error: "Missing or invalid X-Mcpfs-Timestamp header" } };
    }
    const timestampSec = Number(timestamp.trim());
    const nowMs = this.now();
    const nowSec = Math.floor(nowMs / 1000);
    if (!Number.isSafeInteger(timestampSec) || Math.abs(nowSec - timestampSec) > MCPFS_WEBHOOK_TIMESTAMP_SKEW_SECONDS) {
      return { status: 401, body: { error: "Webhook timestamp outside allowed skew window" } };
    }

    if (!subscriptionId || !constantTimeEqual(subscriptionId.trim(), row.webhook_id)) {
      return { status: 401, body: { error: "Webhook subscription ID mismatch" } };
    }

    if (!signature) {
      return { status: 401, body: { error: "Missing X-Mcpfs-Signature header" } };
    }
    const secret = await this.openWebhookSecret(row.webhook_secret_sealed);
    if (!secret) {
      return { status: 410, body: { error: "Webhook subscription is no longer active" } };
    }
    const validSignature = await verifyMcpfsWebhookSignature(secret, timestamp.trim(), input.rawBody, signature);
    if (!validSignature) {
      return { status: 401, body: { error: "Invalid webhook signature" } };
    }

    const cleanEventId = eventId?.trim() ?? "";
    if (!cleanEventId || cleanEventId.length > 128) {
      return { status: 400, body: { error: "Missing or invalid X-Mcpfs-Event-Id header" } };
    }
    if (!seqHeader || !/^\d+$/.test(seqHeader.trim())) {
      return { status: 400, body: { error: "Missing or invalid X-Mcpfs-Seq header" } };
    }
    const headerSeq = Number(seqHeader.trim());
    if (!Number.isSafeInteger(headerSeq) || headerSeq < 0) {
      return { status: 400, body: { error: "Invalid X-Mcpfs-Seq value" } };
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(input.rawBody);
    } catch {
      return { status: 400, body: { error: "Invalid JSON webhook payload" } };
    }
    const envelopeResult = mcpfsEventEnvelopeSchema.safeParse(parsedJson);
    if (!envelopeResult.success) {
      return { status: 400, body: { error: "Invalid mcpfs v1 event envelope" } };
    }
    const envelope = envelopeResult.data;
    if (!constantTimeEqual(envelope.subscriptionId, row.webhook_id)) {
      return { status: 401, body: { error: "Webhook subscription ID mismatch" } };
    }
    if (envelope.id !== cleanEventId) {
      return { status: 400, body: { error: "Webhook event ID header does not match payload id" } };
    }

    const processed = this.ingestVerifiedEvent(envelope, cleanEventId, Math.max(headerSeq, envelope.seq), nowMs);
    if (processed.duplicate) {
      return { status: 200, body: { ok: true, duplicate: true } };
    }
    return { status: 202, body: { ok: true, delivered: processed.matched } };
  }

  /**
   * Optional event history catch-up via `GET <mcpfsOrigin>/api/events/history?afterSeq=<lastSeq>&limit=<limit>`.
   * Gracefully no-ops if `mcpfs` returns `404`/`405`/`501`.
   */
  async catchUpEvents(limit = 50): Promise<McpfsCatchUpResult> {
    const row = this.readRow();
    const lastSeq = row?.last_delivered_seq ?? 0;
    if (!row || deriveState(row) !== "ready") {
      return { supported: false, fetched: 0, processed: 0, delivered: 0, lastDeliveredSeq: lastSeq };
    }
    const boundedLimit = Math.min(100, Math.max(1, Math.floor(limit)));
    const mcpfsOrigin = new URL(row.endpoint_url).origin;
    const url = `${mcpfsOrigin}/api/events/history?afterSeq=${lastSeq}&limit=${boundedLimit}`;

    for (let attempt = 0; attempt < 2; attempt++) {
      const grant = await this.renewGrant(attempt > 0);
      const token = grant?.accessToken ?? null;
      let response: Response;
      try {
        response = await this.deps.fetcher(url, {
          method: "GET",
          headers: token ? { Authorization: `Bearer ${token}` } : {},
          redirect: "manual",
          signal: AbortSignal.timeout(WEBHOOK_HTTP_TIMEOUT_MS),
        });
      } catch {
        return { supported: false, fetched: 0, processed: 0, delivered: 0, lastDeliveredSeq: this.readRow()?.last_delivered_seq ?? lastSeq };
      }

      if (response.status === 401 && attempt === 0) {
        await response.body?.cancel();
        const refreshed = await this.renewGrant(true);
        if (refreshed) continue;
        return { supported: false, fetched: 0, processed: 0, delivered: 0, lastDeliveredSeq: this.readRow()?.last_delivered_seq ?? lastSeq };
      }
      if (response.status === 404 || response.status === 405 || response.status === 501) {
        await response.body?.cancel();
        return { supported: false, fetched: 0, processed: 0, delivered: 0, lastDeliveredSeq: this.readRow()?.last_delivered_seq ?? lastSeq };
      }
      if (!response.ok) {
        await response.body?.cancel();
        return { supported: false, fetched: 0, processed: 0, delivered: 0, lastDeliveredSeq: this.readRow()?.last_delivered_seq ?? lastSeq };
      }

      let raw: unknown;
      try {
        raw = await response.json();
      } catch {
        return { supported: false, fetched: 0, processed: 0, delivered: 0, lastDeliveredSeq: this.readRow()?.last_delivered_seq ?? lastSeq };
      }

      const items = Array.isArray(raw)
        ? raw
        : isRecord(raw) && Array.isArray(raw.events)
          ? raw.events
          : [];
      const nowMs = this.now();
      let processed = 0;
      let delivered = 0;
      for (const item of items) {
        const parsed = mcpfsEventEnvelopeSchema.safeParse(item);
        if (!parsed.success) continue;
        const outcome = this.ingestVerifiedEvent(parsed.data, parsed.data.id, parsed.data.seq, nowMs);
        if (!outcome.duplicate) {
          processed += 1;
          delivered += outcome.matched;
        }
      }
      return {
        supported: true,
        fetched: items.length,
        processed,
        delivered,
        lastDeliveredSeq: this.readRow()?.last_delivered_seq ?? lastSeq,
      };
    }

    return { supported: false, fetched: 0, processed: 0, delivered: 0, lastDeliveredSeq: this.readRow()?.last_delivered_seq ?? lastSeq };
  }

  /** Creates a durable agent event subscription and ensures the account webhook is registered on `mcpfs`. */
  async subscribeEvents(input: {
    agentId: string;
    hostId: string;
    sessionId: string;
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

  /** Secret-free webhook registration state for diagnostics and tests. */
  webhookSummary(): { registered: boolean; webhookId: string | null; lastDeliveredSeq: number } {
    const row = this.readRow();
    return {
      registered: Boolean(row?.webhook_id && row.webhook_hook_id && row.webhook_secret_sealed),
      webhookId: row?.webhook_id ?? null,
      lastDeliveredSeq: row?.last_delivered_seq ?? 0,
    };
  }

  private ingestVerifiedEvent(
    envelope: McpfsEventEnvelope,
    eventId: string,
    seq: number,
    nowMs: number,
  ): { duplicate: boolean; matched: number } {
    if (!this.dedup.claim(eventId, nowMs)) {
      return { duplicate: true, matched: 0 };
    }

    const row = this.readRow();
    if (row && seq > (row.last_delivered_seq ?? 0)) {
      this.deps.sql.exec(
        "UPDATE mcpfs_connection SET last_delivered_seq = MAX(COALESCE(last_delivered_seq, 0), ?), updated_at = ? WHERE singleton = 1",
        seq,
        nowMs,
      );
      this.invalidateCache();
    }

    if (envelope.topic === "servers" && envelope.type === "server.changed") {
      this.scheduleDebouncedServerSync();
    }

    const matched = this.subscriptions.matching(envelope);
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
          const requestId = await mcpfsEventRequestId(sub.id, eventId);
          const text = formatMcpfsEventPrompt(envelope, sub);
          const outcome = await dispatch({
            subscriptionId: sub.id,
            eventId,
            hostId: sub.hostId,
            sessionId: sub.sessionId,
            deliveryMode: sub.deliveryMode,
            requestId,
            text,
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

  private scheduleWebhookDelete(endpointUrl: string, webhookId: string, grantSealed: string | null): void {
    const task = (async () => {
      try {
        const origin = new URL(endpointUrl).origin;
        const grant = grantSealed ? await this.openGrant(grantSealed) : null;
        const token = grant?.accessToken ?? null;
        const res = await this.deps.fetcher(`${origin}/api/events/subscriptions/${encodeURIComponent(webhookId)}`, {
          method: "DELETE",
          headers: token ? { Authorization: `Bearer ${token}` } : {},
          redirect: "manual",
          signal: AbortSignal.timeout(10_000),
        });
        await res.body?.cancel();
      } catch {
        // Best-effort cleanup on disconnect; stale hook deliveries also get 410 Gone.
      }
    })();
    this.trackBackgroundTask(task);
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
          // Best-effort outbound webhook registration/upsert; degrades gracefully on 404/405/501.
          await this.ensureWebhookSubscription().catch(() => "pending");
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

  const metaServer = asString(mcpfsMeta.server) ?? asString(meta.server);
  const metaTool = asString(mcpfsMeta.tool) ?? asString(meta.tool);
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

  return {
    server: server || "mcpfs",
    tool: tool || item.name,
    upstreamName: item.name,
    title: (item.title ?? tool ?? item.name).slice(0, 256),
    description: (item.description ?? "").slice(0, 16_384),
    inputSchema: isRecord(item.inputSchema) ? item.inputSchema : { type: "object" },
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

function looksLikeUpstreamAuthError(message: string): boolean {
  return /\b401\b|\bunauthori[sz]ed\b|\binvalid[_ ]token\b|\btoken (has )?expired\b|\bre-?auth(enticate)?\b|\bsign in\b/i.test(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}
