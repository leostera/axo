import { SessionBranches, type BranchCall } from "./session-branches";
import { accountAssets } from "./assets/store";
import { cloudHostId } from "./cloud-host";
import { CloudAgentError, CloudAgentRuntime, type CloudAccount } from "./cloud-agent/runtime";
import { cloudMcpCall } from "./cloud-agent/mcp";
import { CloudElicitations, type CloudElicitationAnswer } from "./cloud-agent/elicitations";
import { createCloudTools } from "./mcp/cloud-tools-bridge";
import type { BranchDirectory } from "./branch-store";
import { SessionQueues } from "./session-queue";
import { ElicitationHistoryStore } from "./elicitation-history";
import { deliverHostNoticeBatch } from "./host-notice-delivery";
import type { PushRoute } from "./push/registry";
import { questionDigest } from "./push/content";
import { notificationTextInput, textInputDigest } from "./push/text-input";
import type { ShareAccount } from "./axo-host-relay";
import { signInLeaseMs, type SignIn } from "./auth/sign-in-lease";
import {
  type SessionContext, type SessionContextRequest,
  APPS_LIMITS,
  ELICITATION_ERRORS,
  ELICITATION_LIMITS,
  ELICITATION_METHODS,
  elicitationContentSchema,
  elicitationHistoryRequestSchema,
  elicitationOutcomeSchema,
  elicitationResolveResultSchema,
  elicitationResolvedSchema,
  elicitationSchema,
  deviceProofSchema,
  sealedSchema,
  hostElicitationResolveParamsSchema,
  HOST_SYNC_METHODS,
  LIMITS,
  isAppsMethod,
  SYNC,
  JSONRPCErrorException,
  appendParamsSchema,
  chainAtParamsSchema,
  hostSyncParamsSchema,
  metaParamsSchema,
  progressParamsSchema,
  queueRequestSchema,
  type QueueRequest,
  type BranchRequest,
  type BranchEntry,
  sessionMetadataSchema,
  sessionStatusSchema,
  statusParamsSchema,
  truncateParamsSchema,
  uuid,
  type AppendParams,
  type AppendResult,
  type Call,
  type ClientSession,
  type CloudSessionState,
  type Elicitation,
  type ElicitationHistoryRequest,
  type ElicitationResolved,
  type HostSyncResult,
  type JSONRPCServer,
  type MessageOrigin,
  type Reply,
  type SessionMetadata,
  type SessionStatus,
} from "@axo/protocol";
import { forkHarnessUnavailableSchema, hostV1Methods, hostV1Results, sessionIdSchema, type ForkHarnessUnavailable, type HostSnapshot, type HostMethod } from "@axo/protocol/v1";
import { AxoHostRelay } from "./axo-host-relay";
import type { CallerContext, Peer } from "./relay/peer";
import { sessionDOName, type SessionBinding, type SessionHead } from "./session-store";
import { recordApiEvent } from "./observability";
import {
  drainHostInbox,
  enqueueOfflinePrompt,
  hasKeystone,
  inboxRecordOrigin,
  isPermanentRefusalCode,
  type DrainSendOutcome,
  type InboxSubmissionRecord,
} from "./mcp/inbox";
import type { WorkerSupervisionsRoute } from "./auth/account-manager";
import type { SupervisionDelivery, SupervisionEvent } from "./supervision-store";
import {
  SUPERVISION_NOTIFY_CLIENT_ID,
  buildSupervisionOrigin,
  extractAssistantTextSnippet,
  extractQuestionProgressDetail,
  formatSupervisionSignal,
  formatWorkerLabel,
  supervisionRequestId,
  type TerminalAssistantOutcome,
  type WorkerLifecycleSignal,
} from "./supervision-signals";
import { addColumns, migrate, type SchemaStep } from "./schema";
import { DIRECT_CLIENT_ROLE, HostClients, isDirectClient } from "./host-clients";
import { computePeerBranchHash, hasDatalessImageBlock } from "./peer-transcript";
import { withoutWorkspace } from "./stored-metadata";
import { ManagedAgentMetadata } from "./mcp/agent-metadata";
import { PI3_FORMAT, type ClientRecord } from "@axo/protocol";
import { z } from "zod";

/**
 * One paired host (RFD0018, HostDO): owns the host's socket and presence, runs the sync
 * handshake, keeps the host's index of Sessions, routes appends to SessionDOs, forwards commands
 * from ClientDOs, and sends change notices to the ClientDOs following it.
 *
 * ClientDOs follow it from hello until their socket closes; progress goes only to watchers.
 * Its alarm composes transport leases with bounded request-push work. There is no idle polling.
 *
 * The socket transport (negotiation, registration, heartbeats, fragments, shares) is the daemon
 * side of AxoHostRelay. Account state lives in AxoAccountManager, reached by RPC.
 */

import { hostDOName } from "./host-do-name";
export { hostDOName } from "./host-do-name";

/** What a ClientDO learns from a HostDO, in batches. Only the newest per key is kept. */
export type HostNotice =
  | { kind: "session"; session: ClientSession }
  | { kind: "progress"; sessionId: string; slot: string; snapshot: unknown }
  | { kind: "epoch"; sessionId: string; epoch: number; head: number }
  | { kind: "branches"; sessionId: string }
  | { kind: "queue"; sessionId: string; revision: number }
  | { kind: "presence"; online: boolean; hostGeneration: string | null }
  /** The Mac was named (RFD0022). */
  | { kind: "label"; label: string }
  /** The Mac asks the person (RFD0029); people's clients show a card. */
  | { kind: "elicitationRequested"; elicitation: Elicitation }
  /** It settled, or the Mac went offline: clients dismiss the card. */
  | { kind: "elicitationResolved"; resolved: ElicitationResolved };

export type HostSubscription = {
  online: boolean;
  hostGeneration: string | null;
  sessions: ClientSession[];
  progress: Array<{ sessionId: string; slot: string; snapshot: unknown }>;
  /** What the Mac is asking now (RFD0029). */
  elicitations: Elicitation[];
};

export type { HostCommandOutcome } from "./cloud-contracts/session";
import type { HostCommandOutcome } from "./cloud-contracts/session";

/** The longest a `callHost` waits for its reply: the longest a bash may run, and a margin. */
export const CALL_HOST_MAX_MS = APPS_LIMITS.bashMaxTimeoutMs + 30_000;

export type AppsCall = { hostId: string; hostGeneration: string; method: string; params: unknown };
export type CallHostRequest = { method: string; params: unknown; deadlineMs: number };

const outcomeSchema = z.union([
  z.object({ result: z.unknown() }).refine((value) => "result" in value),
  z.object({ error: z.object({ code: z.number().int(), message: z.string() }) }),
]);

// A local answer to a cloud MCP form can arrive only in the tool's successful reply.
const elicitationToolResultSchema = z.object({
  response: z.object({
    error: z.never().optional(),
    result: z.object({
      isError: z.literal(false).optional(),
      structuredContent: z.object({
        id: uuid, action: elicitationOutcomeSchema, content: elicitationContentSchema.optional(),
      }).strict(),
    }),
  }),
});

type IndexRow = {
  session_id: string;
  metadata_json: string;
  metadata_version: number;
  missing: number;
  epoch: number | null;
  head: number;
  chain: string | null;
  /** The row was last set from an answer that carried the SessionDO's fence, and no write to it is out since. */
  verified: number;
  /** Records of the epoch R2 gave back, as the SessionDO last said (RFD0044); null when it did not say. */
  stored: number | null;
  /** ISO-8601 timestamp when the session entered its current working/idle state; null prior to first transition. */
  status_changed_at: string | null;
};

type ClientStub = { notify(hostId: string, notices: HostNotice[]): Promise<boolean> };
type AccountStub = ShareAccount & BranchDirectory & CloudAccount & {
  contextsReady(hostId: string, generation: string): Promise<void>;
  pendingContexts(hostId: string, generation: string, after: number): Promise<{ cursor: number; sessionId: string }[]>;
  contextForHost(ref: SessionContextRequest, generation: string): Promise<SessionContext | null>;
  confirmContext(ref: SessionContextRequest, generation: string, revision: number): Promise<boolean>;
  authorizeHost(hostId: string, credentialId: string, credential: string): Promise<boolean>;
  registerHost(registration: unknown, now: number): Promise<HostSnapshot>;
  touchHost(hostId: string, hostGeneration: string, now: number): Promise<{ acknowledged: true; lastSeenAt: string }>;
  appsCall(call: AppsCall): Promise<HostCommandOutcome>;
  clientHosts(): Promise<Array<{ hostId: string; hostGeneration: string }>>;
  coordinatorProject(ref: { hostId: string; sessionId: string }): Promise<{ projectId: string; projectName: string } | null>;
  confirmSignIn(signIn: SignIn, now: number, onHost?: string): Promise<boolean>;
  supervisionsForWorker(worker: { hostId: string; sessionId: string }): Promise<WorkerSupervisionsRoute | null>;
  supervisionConsumeOnce(supervisionId: string): Promise<boolean>;
};

/** The HostDO's schema, one step per change (RFD0032, Release P). */
const HOST_SCHEMA: readonly SchemaStep[] = [
  (sql) => {
    sql.exec(`CREATE TABLE IF NOT EXISTS host_identity (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), account_id TEXT NOT NULL, host_id TEXT NOT NULL)`);
    // `missing` marks a Session the last manifest did not list: archived, never deleted.
    sql.exec(`CREATE TABLE IF NOT EXISTS session_index (
      session_id TEXT PRIMARY KEY, metadata_json TEXT NOT NULL, metadata_version INTEGER NOT NULL,
      missing INTEGER NOT NULL DEFAULT 0, epoch INTEGER, head INTEGER NOT NULL DEFAULT 0, chain TEXT)`);
    sql.exec("CREATE TABLE IF NOT EXISTS sync_round (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), round INTEGER NOT NULL)");
    // RFD0031: followers stay until their socket closes; `behind` marks one a notice failed to reach.
    sql.exec("DROP TABLE IF EXISTS subscribers");
    sql.exec("CREATE TABLE IF NOT EXISTS followers (client_do TEXT PRIMARY KEY, behind INTEGER NOT NULL DEFAULT 0)");
    sql.exec(`CREATE TABLE IF NOT EXISTS watchers (
      client_do TEXT NOT NULL, session_id TEXT NOT NULL, PRIMARY KEY (client_do, session_id))`);
  },
  (sql) => {
    // RFD0032, Host sync from the index: rows start distrusted; the fence only grows.
    addColumns(sql, "session_index", { verified: "INTEGER NOT NULL DEFAULT 0" });
    sql.exec("CREATE TABLE IF NOT EXISTS sync_fence (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), fence INTEGER NOT NULL)");
  },
  (sql) => {
    // RFD0032, release P: created so a rollback from protocol 3 finds the table; never read.
    sql.exec(`CREATE TABLE IF NOT EXISTS client_opens (
      socket_id TEXT NOT NULL, session_id TEXT NOT NULL, epoch INTEGER NOT NULL,
      sent INTEGER NOT NULL, acked INTEGER NOT NULL, PRIMARY KEY (socket_id, session_id))`);
  },
  (sql) => {
    // RFD0032, protocol 3: what each client socket has of each Session it opened (HostClients).
    // Release P's table was never written, and allowed no Session without records yet.
    sql.exec("DROP TABLE IF EXISTS client_opens");
    sql.exec(`CREATE TABLE client_opens (
      socket_id TEXT NOT NULL, session_id TEXT NOT NULL, epoch INTEGER, sent INTEGER NOT NULL,
      acked INTEGER NOT NULL, sent_at REAL NOT NULL, PRIMARY KEY (socket_id, session_id))`);
    sql.exec("CREATE INDEX IF NOT EXISTS client_opens_by_session ON client_opens(session_id)");
  },
  (sql) => {
    // When the account last recorded this host as seen, so an eviction doesn't lose the throttle.
    sql.exec(`CREATE TABLE IF NOT EXISTS account_touch (singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      host_generation TEXT NOT NULL, at REAL NOT NULL, last_seen_at TEXT NOT NULL)`);
  },
  (sql) => {
    // The relay's client calls, from before the private fleet went: only role "client" sockets
    // wrote them, and a HostDO never had one. A rollback's constructor creates them again.
    sql.exec("DROP TABLE IF EXISTS groups");
    sql.exec("DROP TABLE IF EXISTS pending");
  },
  (sql) => {
    // RFD0038: Workspaces are gone; a Session has a folder. Stored metadata names its folder by the
    // last component of the path its git state records, the folder the Mac would send now.
    const rows = sql.exec<{ session_id: string; metadata_json: string }>(
      "SELECT session_id, metadata_json FROM session_index").toArray();
    for (const row of rows) sql.exec(
      "UPDATE session_index SET metadata_json = ? WHERE session_id = ?",
      JSON.stringify(withoutWorkspace(JSON.parse(row.metadata_json))), row.session_id);
  },
  (sql) => {
    // RFD0029: what the Mac is asking now. Kept here, not in memory: an idle object is evicted while
    // the Mac's socket hibernates, and the Mac only asks again on a new socket. Oldest first, by rowid.
    sql.exec(`CREATE TABLE IF NOT EXISTS pending_elicitations (
      id TEXT PRIMARY KEY, elicitation_json TEXT NOT NULL, expires_at INTEGER NOT NULL)`);
  },
  (sql) => {
    // What each Session is doing, as the Mac last said, kept so an eviction while the Mac's socket
    // hibernates loses neither. Progress is saved at most every PROGRESS_SAVE_MS (saveProgress).
    sql.exec(`CREATE TABLE IF NOT EXISTS session_statuses (session_id TEXT PRIMARY KEY, status TEXT NOT NULL)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS progress_slots (
      session_id TEXT NOT NULL, slot TEXT NOT NULL, snapshot_json TEXT NOT NULL, PRIMARY KEY (session_id, slot))`);
  },
  (sql) => {
    sql.exec("CREATE TABLE IF NOT EXISTS request_push (id TEXT PRIMARY KEY, next_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0)");
  },
  (sql) => {
    sql.exec("CREATE TABLE IF NOT EXISTS resolution_push (id TEXT PRIMARY KEY, route_json TEXT NOT NULL, next_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0)");
    sql.exec("CREATE TABLE IF NOT EXISTS settled_requests (id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)");
  },
  (sql) => {
    // RFD0044: what R2 holds of each Session, as its SessionDO last said; added only.
    addColumns(sql, "session_index", { stored: "INTEGER" });
  },
  (sql) => {
    // Durable retry deadline for KeystoneDB inbox drain, composed with transport and push alarms.
    sql.exec("CREATE TABLE IF NOT EXISTS inbox_drain (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), next_at INTEGER NOT NULL)");
  },
  (sql) => {
    sql.exec(`CREATE TABLE IF NOT EXISTS session_queues (
      session_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, items TEXT NOT NULL, gate TEXT, next_at INTEGER)`);
    sql.exec("CREATE INDEX IF NOT EXISTS queue_deadlines ON session_queues(next_at) WHERE next_at IS NOT NULL");
  },
  (sql) => {
    sql.exec("CREATE TABLE IF NOT EXISTS branch_versions (session_id TEXT PRIMARY KEY)");
  },
  ElicitationHistoryStore.migrate,
  (sql) => {
    // Persistent dedup keys for OTP supervision signals dispatched from this host's workers.
    sql.exec(`CREATE TABLE IF NOT EXISTS supervision_dispatched (
      dedup_key TEXT PRIMARY KEY, dispatched_at INTEGER NOT NULL)`);
  },
  ManagedAgentMetadata.migrate,
  sql => { sql.exec("CREATE TABLE IF NOT EXISTS cloud_host (singleton INTEGER PRIMARY KEY CHECK(singleton=1))"); },
  (sql) => {
    // Track when each session entered its current working or idle state so durations survive ticks and restarts.
    addColumns(sql, "session_index", { status_changed_at: "TEXT" });
  },
  (sql) => {
    // Partial index for active session queues and timestamp index for supervision dedup pruning.
    sql.exec("CREATE INDEX IF NOT EXISTS queue_active ON session_queues(session_id) WHERE gate IS NOT NULL OR items <> '[]'");
    sql.exec("CREATE INDEX IF NOT EXISTS supervision_dispatched_at ON supervision_dispatched(dispatched_at)");
  },
];
/** How long a progress snapshot may wait to be saved; an idle object is evicted after longer. */
const PROGRESS_SAVE_MS = 1_000;
/** A snapshot longer than this is held but not saved: a row holds at most 2 MB. */
const MAX_SAVED_SNAPSHOT_CHARS = 512 * 1024;
/** Ignore transcript records older than this when inferring live turn activity on catch-up. */
const LIVE_TURN_RECORD_WINDOW_MS = 10 * 60_000;
/** Epoch-millisecond floor distinguishing real wall-clock timestamps from synthetic test counters. */
const REAL_TIMESTAMP_MIN_MS = 1_000_000_000_000;


/** What a client may ask the Mac to do, through `command`, and the params each takes. */
const hostRemoteMethods = {
  "axo.remote.agents.list": hostV1Methods["axo.remote.agents.list"],
  "axo.remote.agents.models": hostV1Methods["axo.remote.agents.models"],
  "axo.remote.session.create": hostV1Methods["axo.remote.session.create"],
  "axo.remote.session.fork": hostV1Methods["axo.remote.session.fork"],
  "axo.remote.session.fork.plan": hostV1Methods["axo.remote.session.fork.plan"],
  "axo.remote.session.close": hostV1Methods["axo.remote.session.close"],
  "axo.remote.shell.create": hostV1Methods["axo.remote.shell.create"],
  "axo.remote.shell.close": hostV1Methods["axo.remote.shell.close"],
  "axo.remote.session.rename": hostV1Methods["axo.remote.session.rename"],
  "axo.remote.session.layout.set": hostV1Methods["axo.remote.session.layout.set"],
  "axo.remote.terminal.input": hostV1Methods["axo.remote.terminal.input"],
  "axo.remote.session.prompt": hostV1Methods["axo.remote.session.prompt"],
  "axo.remote.session.key": hostV1Methods["axo.remote.session.key"],
  "axo.remote.session.stop": hostV1Methods["axo.remote.session.stop"],
  "axo.remote.session.restart": hostV1Methods["axo.remote.session.restart"],
  "axo.remote.session.commands": hostV1Methods["axo.remote.session.commands"],
  "axo.remote.session.models": hostV1Methods["axo.remote.session.models"],
  "axo.remote.session.model.set": hostV1Methods["axo.remote.session.model.set"],
  "axo.remote.terminal.resize": hostV1Methods["axo.remote.terminal.resize"],
} as const;
type HostRemoteMethod = keyof typeof hostRemoteMethods;

export class AxoHostDO extends AxoHostRelay {
  private cloudRuntime: CloudAgentRuntime | null = null;
  private cloudReady: Promise<void> | null = null;
  private cloudQuestions: CloudElicitations | null = null;

  /** Worker-internal: a deterministic virtual host cannot be registered by a daemon. */
  async initializeCloud(accountId: string): Promise<void> {
    const hostId = await cloudHostId(accountId);
    if (!this.bind(accountId, hostId)) throw new Error("Cloud host identity conflict");
    if (this.cachedIsCloud !== true) {
      this.ctx.storage.sql.exec("INSERT OR IGNORE INTO cloud_host VALUES(1)");
      this.cachedIsCloud = true;
    }
    this.cloud();
  }

  private isCloud(): boolean {
    if (this.cachedIsCloud !== null) return this.cachedIsCloud;
    this.cachedIsCloud = this.ctx.storage.sql.exec("SELECT singleton FROM cloud_host").toArray().length > 0;
    return this.cachedIsCloud;
  }

  private cloud(): CloudAgentRuntime {
    if (this.cloudRuntime) return this.cloudRuntime;
    const identity = this.identity()!;
    // In-memory approvals never survive eviction. Cancel old cards before recovering turns.
    for (const question of this.pendingElicitations())
      this.settleQuestion({ id: question.id, sessionId: question.sessionId, action: "cancel" });
    this.cloudQuestions = new CloudElicitations({
      publish: question => this.publishQuestion(question),
      settle: answer => this.settleQuestion(answer),
      status: (id, status) => this.reportStatus(id, status, Date.now()),
      active: id => this.cloudRuntime?.busy(id) ?? false,
    });
    this.cloudRuntime = new CloudAgentRuntime({
      sql: this.ctx.storage.sql, accountId: identity.account_id, hostId: identity.host_id,
      env: this.env, exports: this.ctx.exports, account: this.account(),
      assets: accountAssets(this.env.AXO_ASSETS, this.ctx.exports.AxoAssetsDO, identity.account_id),
      transcript: {
        binding: id => this.binding(id), store: id => this.session(id),
        commit: async params => {
          const result = await this.appendRecords(params);
          if (result.outcome !== "committed") throw new Error(`Cloud append refused: ${result.outcome}`);
        },
      },
      metadata: id => { const row = this.indexRow(id); return row ? this.clientSession(row).metadata : undefined; },
      update: (id, metadata) => this.upsertMetadata(id, (this.indexRow(id)?.metadata_version ?? 0) + 1, metadata, false),
      progress: (id, slot, snapshot) => {
        const before = this.effectiveStatus(id);
        this.setProgress(id, slot, snapshot);
        this.queue({ kind: "progress", sessionId: id, slot, snapshot });
        const after = this.effectiveStatus(id);
        this.noteStatusTransition(id, before, after);
        if (before !== after) this.queueSession(id);
      },
      status: (id, status) => this.reportStatus(id, status, Date.now()),
      currentStatus: id => this.effectiveStatus(id),
      statusChangedAt: id => this.statusChangedAt.get(id) ?? this.indexRow(id)?.status_changed_at ?? undefined,
      waitUntil: promise => this.ctx.waitUntil(promise),
      workChanged: () => this.ctx.waitUntil(this.schedule()),
      tools: (sessionId, signal) => createCloudTools({ accountId: identity.account_id, hostId: identity.host_id, sessionId,
        env: this.env, exports: this.ctx.exports, signal,
        elicitation: (args, signal) => this.cloudQuestions!.create(args, sessionId, signal) }),
      event: outcome => recordApiEvent({ event: "cloud_turn", outcome }),
      context: async (sessionId, commandId) => {
        const ref = { hostId: identity.host_id, sessionId, ...(commandId ? { commandId } : {}) };
        const context = await this.account().contextForHost(ref, identity.host_id);
        if (!context) throw new Error("Cloud session assignment could not be confirmed");
        if (context.revision && !await this.account().confirmContext(ref, identity.host_id, context.revision))
          throw new Error("Cloud session assignment changed");
        return context;
      },
      readSource: async (hostId, sessionId, epoch, through) => {
        const hosts = await this.account().clientHosts();
        if (!hosts.some(host => host.hostId === hostId)) throw new CloudAgentError("Source host is not in this account");
        const binding = { accountId: identity.account_id, hostId, sessionId };
        const store = this.ctx.exports.AxoSessionDO.getByName(sessionDOName(identity.account_id, hostId, sessionId));
        // Walk backwards from `through` so giant sessions still fork cleanly by keeping the newest
        // suffix (including the latest compaction / recent turns) instead of failing on old bytes.
        const maxCopyBytes = 12 * 1024 * 1024;
        const chunks: ClientRecord[][] = [];
        let bytes = 0;
        let before = through + 1;
        while (before > 1) {
          const page = await store.read(binding, { epoch, before, limit: Math.min(64, before - 1) });
          if (page.kind !== "records" || page.epoch !== epoch || !page.records.length)
            throw new CloudAgentError("The source conversation changed. Refresh and try again.", -32009);
          const kept: ClientRecord[] = [];
          let full = false;
          for (let i = page.records.length - 1; i >= 0; i--) {
            const record = page.records[i]!;
            const size = record.line.length;
            if ((chunks.length > 0 || kept.length > 0) && bytes + size > maxCopyBytes) {
              full = true;
              break;
            }
            bytes += size;
            kept.push(record);
          }
          kept.reverse();
          if (kept.length) chunks.push(kept);
          if (full) break;
          before = page.records[0]!.cursor;
        }
        chunks.reverse();
        return chunks.flat();
      },
    });
    this.cloudReady = this.cloudRuntime.recover().then(() => this.schedule());
    this.ctx.waitUntil(this.cloudReady);
    return this.cloudRuntime;
  }
  /** The newest progress snapshot per Session and slot; never stored (RFD0018, Ephemeral progress). */
  /**
   * What each Session's agent is doing (progress slots) and its status, as the Mac last said. Held
   * here and kept in SQLite (`progress_slots`, `session_statuses`), read back when the object wakes:
   * an idle object is evicted while the Mac's socket hibernates, and the Mac does not send them again.
   */
  private readonly progress = new Map<string, Map<string, unknown>>();
  private readonly statuses = new Map<string, SessionStatus>();
  private activityLoaded = false;
  private readonly savedProgressJson = new Map<string, string>();
  /** ISO-8601 timestamp of the last working/idle state transition per session, mirrored to `session_index.status_changed_at`. */
  private readonly statusChangedAt = new Map<string, string>();
  /** Write-through caches for hot SQLite state, loaded lazily so idle hibernation wakes scan nothing. */
  private cachedIdentity: { account_id: string; host_id: string } | null | undefined = undefined;
  private cachedIsCloud: boolean | null = null;
  private peerSanitizedTableReady = false;
  private cachedFence: number | null = null;
  private cachedSyncRound: number | null = null;
  private cachedAccountTouch: { host_generation: string; at: number; last_seen_at: string } | null | undefined = undefined;
  private cachedElicitations: Elicitation[] | null = null;
  private cachedFollowers: Map<string, number> | null = null;
  private cachedWatchers: Map<string, Set<string>> | null = null;
  private readonly followerFailures = new Map<string, { count: number; nextRetryAt: number }>();
  private readonly rowCache = new Map<string, IndexRow | null>();
  private indexFullyLoaded = false;
  private readonly parsedMetaCache = new Map<string, { json: string; metadata: SessionMetadata }>();
  private supervisionInsertsSincePrune = 0;
  /** Timestamp (`at`) of the last applied host status per session, to ignore older out-of-order updates. */
  private readonly statusUpdatedAt = new Map<string, number>();
  /** Unfinished tool calls in the current live turn, inferred from committed transcript records. */
  private readonly activeToolCalls = new Map<string, Set<string>>();
  /** Sessions whose latest committed live turn is mid-tool-loop (awaiting tool results or follow-up reply). */
  private readonly activeTurns = new Set<string>();
  /** Sessions that performed live work while `starting` or `working`; cleared once settled or offline. */
  private readonly workedSinceStart = new Set<string>();
  /** Latest live terminal assistant record per session; cleared when a new turn begins. */
  private readonly lastLiveAssistant = new Map<string, TerminalAssistantOutcome>();
  /** In-flight worker event keys to avoid duplicate concurrent supervision lookups. */
  private readonly inFlightSupervisionEvents = new Set<string>();
  /** Coalesce timers for bare `working -> needsAttention` transitions without a remote elicitation yet. */
  private readonly pendingAttentionTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Slots changed since they were last saved, as `[sessionId, slot]`, keyed by both. */
  private readonly unsavedProgress = new Map<string, [string, string]>();
  private progressSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly notices = new Map<string, HostNotice>();
  private noticeTimer: ReturnType<typeof setTimeout> | null = null;
  // A create or fork can complete before the host pushes its next manifest. Keep
  // only recently confirmed IDs until the index catches up. Loss on eviction is
  // safe: an assignment must then wait for the authoritative index.
  private readonly recentCreations = new Map<string, number>();
  /**
   * Commands waiting for the host's reply, by the id they were sent with, and the connection they
   * went out on: only that connection's end leaves their outcome unknown.
   */
  private readonly commands = new Map<string, { method: HostRemoteMethod; generation: string; connectionId: string; resolve: (outcome: HostCommandOutcome) => void }>();
  /** `callHost` hops waiting for the daemon's reply, with the socket they were sent on. */
  private readonly hops = new Map<string, { connectionId: string; resolve: (outcome: HostCommandOutcome) => void }>();
  /** `axo.apps.*` calls from the daemon waiting for the account. */
  private appsCalls = 0;
  /** Protocol 3's client sockets (RFD0032). */
  private readonly clients: HostClients;
  private readonly queues: SessionQueues;
  private readonly history: ElicitationHistoryStore;
  private readonly branches: SessionBranches;
  private readonly agentMetadata: ManagedAgentMetadata;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    migrate(ctx.storage, HOST_SCHEMA);
    this.agentMetadata = new ManagedAgentMetadata(ctx.storage.sql,
      () => this.allClientSessions(),
      sessionId => this.queueSession(sessionId));
    this.history = new ElicitationHistoryStore(ctx.storage.sql, resolved =>
      this.queue({ kind: "elicitationResolved", resolved }, true));
    this.branches = new SessionBranches(ctx.storage.sql, {
      directory: () => this.account(),
      session: id => {
        const row = this.indexRow(id);
        return row && this.clientSession(row);
      },
      read: async (id, epoch, cursor) => {
        const page = await this.session(id).read(this.binding(id), { epoch, after: cursor - 1, limit: 1 });
        if (page.kind === "records" && page.epoch === epoch && page.records[0]?.cursor === cursor) return page.records[0];
      },
      peerHash: async (id, epoch, cursor, canonicalHash) => {
        if (!this.isCloud()) return canonicalHash;
        const binding = this.binding(id);
        const store = this.session(id);
        return computePeerBranchHash((after, limit) => store.read(binding, { epoch, after, limit }), epoch, cursor);
      },
      idle: id => {
        this.ensureActivityLoaded();
        return this.queueEligible(id) && this.statuses.get(id) === "ready" && !this.queues.hasPending(id)
          && !this.pendingElicitations().some(request => request.sessionId === id);
      },
      copy: params => this.branchHost(params.target.hostId).copyBranch(params),
      changed: entries => this.notifyBranches(entries),
      save: (id, requestId, child, edit) => {
        this.queueSession(id);
        return !edit || this.queues.enqueueEdit(child.hostId, child.sessionId, requestId, edit, child.status === "ready");
      },
    });
    this.queues = new SessionQueues(ctx, {
      status: (sessionId) => {
        const id = this.identity()?.host_id;
        if (!id || (!this.isCloud() && !this.active(id)) || !this.queueEligible(sessionId)) return;
        if (this.pendingElicitations().some(request => request.sessionId === sessionId)) return;
        this.ensureActivityLoaded();
        return this.statuses.get(sessionId);
      },
      changed: (sessionId, revision) => this.queue({ kind: "queue", sessionId, revision }, true),
      schedule: () => this.schedule(),
      dispatch: (sessionId, commandId, text, attachments, steer) => {
        const hostId = this.identity()!.host_id;
        const hostGeneration = this.presence().hostGeneration;
        if (!hostGeneration) return Promise.resolve({ error: { code: -32005, message: "Host offline" } });
        return this.command("axo.remote.session.prompt", {
          target: { hostId, hostGeneration }, sessionId, commandId, text,
          ...(attachments.length ? { attachments } : {}), ...(steer ? { delivery: "steer" } : {}),
        });
      },
    });
    this.clients = new HostClients(ctx, {
      hostId: () => this.identity()?.host_id,
      presence: () => this.presence(),
      sessions: () => this.allClientSessions(),
      head: (sessionId) => {
        const row = this.indexRow(sessionId);
        return row && { epoch: row.epoch, head: row.head };
      },
      read: (sessionId, request) => this.session(sessionId).read(this.binding(sessionId), request),
      progress: (sessionId) => {
        this.ensureActivityLoaded();
        return [...(this.progress.get(sessionId) ?? [])].map(([slot, snapshot]) => ({ slot, snapshot }));
      },
      elicitations: () => this.pendingElicitations(),
      elicitationHistory: params => this.elicitationHistory(params),
      command: (method, params) => this.command(method, params),
      branchRequest: params => this.branchRequest(params),
      queueRequest: (params) => this.queueRequest(params),
      resolveElicitation: (params) => this.resolveElicitation(params),
      confirmSignIn: (signIn) => this.account().confirmSignIn(signIn, Date.now(), this.identity()!.host_id),
      leaseMs: () => signInLeaseMs(this.env),
      shouldResetPeerMirror: (clientId, sessionId, haveEpoch, haveCursor) =>
        this.shouldResetPeerMirror(clientId, sessionId, haveEpoch, haveCursor),
      markPeerMirrorSanitized: (clientId, sessionId) => this.markPeerMirrorSanitized(clientId, sessionId),
      stripPeerDatalessImages: () => this.isCloud(),
    });
    this.reconcile();
    if (this.isCloud()) this.cloud();
  }

  private ensurePeerSanitizedTable(): void {
    if (this.peerSanitizedTableReady) return;
    this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS cloud_peer_sanitized (
      client_id TEXT NOT NULL, session_id TEXT NOT NULL, PRIMARY KEY (client_id, session_id))`);
    this.peerSanitizedTableReady = true;
  }

  private markPeerMirrorSanitized(clientId: string, sessionId: string): void {
    if (!this.isCloud()) return;
    this.ensurePeerSanitizedTable();
    this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO cloud_peer_sanitized (client_id, session_id) VALUES (?, ?)",
      clientId,
      sessionId,
    );
  }

  private async shouldResetPeerMirror(
    clientId: string,
    sessionId: string,
    _haveEpoch: number,
    haveCursor: number,
  ): Promise<boolean> {
    if (!this.isCloud() || haveCursor <= 0) return false;
    this.ensurePeerSanitizedTable();
    const seen = this.ctx.storage.sql
      .exec("SELECT 1 FROM cloud_peer_sanitized WHERE client_id = ? AND session_id = ?", clientId, sessionId)
      .toArray();
    if (seen.length > 0) return false;
    const row = this.indexRow(sessionId);
    if (!row || row.epoch === null || row.head === 0) {
      this.markPeerMirrorSanitized(clientId, sessionId);
      return false;
    }
    const target = Math.min(haveCursor, row.head);
    const binding = this.binding(sessionId);
    const store = this.session(sessionId);
    let after = 0;
    while (after < target) {
      const page = await store.read(binding, { epoch: row.epoch, after, limit: Math.min(64, target - after) });
      if (page.kind !== "records" || page.epoch !== row.epoch || page.records.length === 0) {
        throw new Error("Cloud session changed during peer mirror check");
      }
      for (const record of page.records) {
        if (record.cursor !== after + 1) {
          throw new Error("Cloud session changed during peer mirror check");
        }
        if (hasDatalessImageBlock(record.line)) return true;
        after = record.cursor;
        if (after >= target) break;
      }
    }
    this.markPeerMirrorSanitized(clientId, sessionId);
    return false;
  }

  // ─── Socket admission and registration ─────────────────────────────────────

  /** Protocol 3's client sockets are this class's own (RFD0032). */
  protected override keeps(attachment: unknown): boolean {
    return isDirectClient(attachment);
  }

  /**
   * A protocol 3 client socket, which the Worker forwards once it has checked that the signed-in
   * account owns this host; anything else is the daemon's, through the relay.
   */
  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("X-Axo-Role") !== DIRECT_CLIENT_ROLE) return super.fetch(request);
    const account = uuid.safeParse(request.headers.get("X-Axo-Account"));
    const host = uuid.safeParse(request.headers.get("X-Axo-Machine"));
    if (!account.success || !host.success || !this.bind(account.data, host.data)) return new Response("Invalid internal identity", { status: 403 });
    return this.clients.accept(request);
  }

  override async webSocketMessage(socket: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    if (this.clients.serves(socket)) return this.clients.receive(socket, raw);
    return super.webSocketMessage(socket, raw);
  }

  override webSocketClose(socket: WebSocket): void {
    if (this.clients.serves(socket)) return this.clients.closed(socket);
    super.webSocketClose(socket);
  }

  override webSocketError(socket: WebSocket): void {
    if (this.clients.serves(socket)) return this.clients.closed(socket);
    super.webSocketError(socket);
  }

  /** The Mac's credential is checked before anything is written: a refused socket leaves nothing behind. */
  protected override async authorizeRelayPeer(request: Request, peer: Peer): Promise<boolean> {
    const identity = this.identity();
    if (identity && (identity.account_id !== peer.identity || identity.host_id !== peer.machineId)) return false;
    const account = this.ctx.exports.AxoAccountDirectory.getByName(peer.identity) as unknown as AccountStub;
    const authorized = await account.authorizeHost(
      peer.machineId,
      request.headers.get("X-Axo-Credential-Id") ?? "",
      request.headers.get("X-Axo-Credential") ?? "",
    );
    return authorized && this.bind(peer.identity, peer.machineId);
  }

  protected override async storeHostRegistration(registration: unknown): Promise<HostSnapshot> {
    const now = Date.now();
    const snapshot = await this.account().registerHost(registration, now);
    // Registering records the host as seen, as a heartbeat's touch does.
    this.touched(snapshot.hostGeneration, now, snapshot.lastSeenAt);
    return snapshot;
  }

  protected override async storeHostHeartbeat(reference: unknown): Promise<{ acknowledged: true; lastSeenAt: string }> {
    // The account's last-seen time only needs SYNC.lastSeenMs resolution; presence is here (RFD0031).
    // It is kept in SQLite: kept in memory, every eviction between heartbeats cost a touch.
    const { hostId, hostGeneration } = reference as { hostId: string; hostGeneration: string };
    if (this.cachedAccountTouch === undefined) {
      this.cachedAccountTouch = this.ctx.storage.sql.exec<{ host_generation: string; at: number; last_seen_at: string }>(
        "SELECT host_generation, at, last_seen_at FROM account_touch WHERE singleton = 1").toArray()[0] ?? null;
    }
    const last = this.cachedAccountTouch;
    if (last && last.host_generation === hostGeneration && Date.now() - last.at < SYNC.lastSeenMs)
      return { acknowledged: true, lastSeenAt: last.last_seen_at };
    const now = Date.now();
    const reply = await this.account().touchHost(hostId, hostGeneration, now);
    this.touched(hostGeneration, now, reply.lastSeenAt);
    return reply;
  }

  private touched(hostGeneration: string, at: number, lastSeenAt: string): void {
    this.ctx.storage.sql.exec(`INSERT INTO account_touch (singleton, host_generation, at, last_seen_at) VALUES (1, ?, ?, ?)
      ON CONFLICT(singleton) DO UPDATE SET host_generation = excluded.host_generation, at = excluded.at, last_seen_at = excluded.last_seen_at`,
      hostGeneration, at, lastSeenAt);
    this.cachedAccountTouch = { host_generation: hostGeneration, at, last_seen_at: lastSeenAt };
  }

  protected override presenceChanged(hostGeneration: string, status: "online" | "offline"): void {
    if (status === "offline") {
      const working = this.liveWorkingSessions();
      const offlineAt = new Date().toISOString();
      this.forgetActivity();
      for (const sessionId of working) {
        this.setStatusChangedAt(sessionId, offlineAt);
        this.queueSession(sessionId);
      }
      const pending = this.pendingElicitations();
      if (pending.length > 0) {
        for (const elicitation of pending)
          this.queue({ kind: "elicitationResolved", resolved: { id: elicitation.id, sessionId: elicitation.sessionId, action: "cancel" } });
        this.ctx.storage.sql.exec("DELETE FROM pending_elicitations");
        this.cachedElicitations = [];
      }
      for (const sessionId of working) {
        this.scheduleSupervisionSignal(sessionId, {
          kind: "failed",
          eventKey: `offline:${sessionId}:${hostGeneration}`,
          detail: "Host disconnected while agent was working.",
        });
      }
    }
    this.queue({ kind: "presence", online: status === "online", hostGeneration }, true);
  }

  protected override fence(connectionId: string): void {
    super.fence(connectionId);
    for (const [id, hop] of this.hops) {
      if (hop.connectionId !== connectionId) continue;
      this.hops.delete(id);
      hop.resolve({ error: { code: -32004, message: "Host disconnected; the call may have run" } });
    }
    for (const [id, command] of this.commands) {
      if (command.connectionId !== connectionId) continue;
      this.commands.delete(id);
      command.resolve({ error: { code: -32004, message: "Outcome unknown; reconcile commandId" } });
    }
  }

  // ─── Upload: Axod → HostDO ─────────────────────────────────────────────────

  protected override hostMethodNames(): string[] {
    return [...Object.values(HOST_SYNC_METHODS), "axo.host.context.ready", ELICITATION_METHODS.requested, ELICITATION_METHODS.resolved];
  }

  protected override addHostMethods(server: JSONRPCServer<CallerContext>): void {
    server.addMethod(HOST_SYNC_METHODS.sync, (params, caller) => this.sync(params, caller));
    server.addMethod(HOST_SYNC_METHODS.append, (params, caller) => this.append(params, caller));
    server.addMethod(HOST_SYNC_METHODS.chainAt, (params, caller) => this.chainAt(params, caller));
    server.addMethod(HOST_SYNC_METHODS.truncate, (params, caller) => this.truncate(params, caller));
    server.addMethod(HOST_SYNC_METHODS.meta, (params, caller) => this.meta(params, caller));
  }

  protected override async receiveHostNotification(_socket: WebSocket, peer: Peer, call: Call): Promise<boolean> {
    if (call.method === "axo.host.context.ready") {
      const generation = this.ready(peer) && this.admittedDaemon(peer).generation;
      if (generation) this.ctx.waitUntil(this.account().contextsReady(peer.machineId, generation)
        .then(() => this.flushContexts(generation)));
      return true;
    }
    if (call.method === HOST_SYNC_METHODS.progress) {
      const parsed = progressParamsSchema.safeParse(call.params);
      if (!parsed.success || !this.ready(peer)) return true;
      this.ensureActivityLoaded();
      const { sessionId, slot, snapshot, at } = parsed.data;
      const reported = this.statuses.get(sessionId);
      const settledAt = this.statusUpdatedAt.get(sessionId);
      if (snapshot !== null && snapshot !== undefined
        && (reported === "ready" || reported === "unavailable")
        && settledAt !== undefined && at < settledAt) {
        return true;
      }
      const before = this.effectiveStatus(sessionId);
      if (snapshot !== null && snapshot !== undefined && slot !== "question") {
        this.workedSinceStart.add(sessionId);
      }
      this.setProgress(sessionId, slot, snapshot ?? null);
      this.queue({ kind: "progress", sessionId, slot, snapshot: snapshot ?? null });
      const after = this.effectiveStatus(sessionId);
      this.noteStatusTransition(sessionId, before, after);
      if (before !== after) this.queueSession(sessionId);
      return true;
    }
    if (call.method === ELICITATION_METHODS.requested) {
      const parsed = elicitationSchema.safeParse(call.params);
      if (!parsed.success || !this.ready(peer)) return true;
      this.publishQuestion(parsed.data);
      return true;
    }
    if (call.method === "axo.elicitation.formAnswer") {
      // A local Mac answer can bypass both the web submitter and hosted MCP.
      // The daemon sends values after resolution, never on the client event.
      const parsed = z.strictObject({ id: uuid, sessionId: sessionIdSchema, content: elicitationContentSchema }).safeParse(call.params);
      if (parsed.success && this.ready(peer))
        this.history.settled({ ...parsed.data, action: "accept" }, { alreadyResolved: true });
      return true;
    }
    if (call.method === ELICITATION_METHODS.resolved) {
      const parsed = elicitationResolvedSchema.safeParse(call.params);
      if (!parsed.success || !this.ready(peer)) return true;
      this.settleQuestion(parsed.data);
      return true;
    }
    if (call.method === HOST_SYNC_METHODS.status) {
      const parsed = statusParamsSchema.safeParse(call.params);
      if (!parsed.success || !this.ready(peer)) return true;
      const { sessionId, status, at } = parsed.data;
      this.reportStatus(sessionId, status, at);
      return true;
    }
    return false;
  }

  private currentSyncRound(): number {
    if (this.cachedSyncRound === null) {
      this.cachedSyncRound = this.ctx.storage.sql.exec<{ round: number }>(
        "SELECT round FROM sync_round WHERE singleton = 1").toArray()[0]?.round ?? 0;
    }
    return this.cachedSyncRound;
  }

  /**
   * The handshake: upserts every manifest row into the index, marks rows the manifest left out
   * as missing (never deleted), and answers with what each SessionDO holds. A manifest from an
   * older round than the last one applied changes nothing.
   */
  private async sync(params: unknown, { peer }: CallerContext): Promise<HostSyncResult> {
    const input = hostSyncParamsSchema.safeParse(params);
    if (!input.success || !this.ready(peer) || input.data.hostId !== peer.machineId)
      throw new JSONRPCErrorException("Invalid sync manifest", -32602);
    const { round, sessions } = input.data;
    const sql = this.ctx.storage.sql;
    const last = this.currentSyncRound();
    if (round < last) return { round, applied: false, sessions: [], serverOnly: [] };
    // Preload the full index once so upsertMetadata, serverOnly, and agrees hit RAM instead of O(N) queries.
    this.allIndexRows();
    const listed = new Set(sessions.map((session) => session.sessionId));
    const serverOnly: string[] = [];
    this.ctx.storage.transactionSync(() => {
      if (round !== last) {
        sql.exec("INSERT INTO sync_round (singleton, round) VALUES (1, ?) ON CONFLICT(singleton) DO UPDATE SET round = excluded.round", round);
        this.cachedSyncRound = round;
      }
      for (const session of sessions) this.upsertMetadata(session.sessionId, session.metadataVersion, session.metadata, false);
      for (const row of this.allIndexRows()) {
        if (listed.has(row.session_id)) continue;
        serverOnly.push(row.session_id);
        if (!row.missing) {
          sql.exec("UPDATE session_index SET missing = 1 WHERE session_id = ?", row.session_id);
          this.rowCache.set(row.session_id, { ...row, missing: 1 });
          this.queueSession(row.session_id);
        }
      }
    });
    // A verified row that agrees with the manifest is the answer (RFD0032, answerFromIndex); the
    // rest are read from their SessionDO, with a fence raised once for this handshake.
    const states = new Map<string, CloudSessionState>();
    const toRead: string[] = [];
    for (const { sessionId, upload } of sessions) {
      const row = this.indexRow(sessionId);
      // A row behind on what R2 holds is read again, so a Mac learns when its copy may go (RFD0044).
      const agrees = row !== undefined && row.verified === 1 && (row.stored === null || row.stored >= row.head) &&
        (upload === null || (row.epoch !== null && row.head === upload.count && row.chain === upload.chain));
      if (agrees) states.set(sessionId, indexState(row));
      else toRead.push(sessionId);
    }
    const fence = toRead.length > 0 ? this.raiseFence() : this.currentFence();
    for (let start = 0; start < toRead.length; start += 16) {
      await Promise.all(toRead.slice(start, start + 16).map(async (sessionId) => {
        const read = await this.syncHead(sessionId, fence);
        this.refreshHead(sessionId, read.head ? read.head.epoch : null, read.head?.count ?? 0, read.head?.chain ?? null, read.fenced, read.head?.stored);
        states.set(sessionId, read.head ? { sessionId, state: "known", ...read.head } : { sessionId, state: "unknown" });
      }));
    }
    this.renewRoute(peer);
    const answered = sessions.map(({ sessionId }) => states.get(sessionId)!);
    recordApiEvent({ event: "host_sync", sessions: sessions.length, read: toRead.length, unknown: answered.filter((state) => state.state === "unknown").length });
    if (hasKeystone(this.env)) {
      this.ctx.waitUntil(this.drainMcpInbox());
    }
    return { round, applied: true, sessions: answered, serverOnly: serverOnly.slice(0, SYNC.manifestSessions) };
  }

  /** A SessionDO's head for the handshake, raising its fence. */
  private async syncHead(sessionId: string, fence: number): Promise<{ head: SessionHead | null; fenced: boolean }> {
    const read = await this.session(sessionId).syncHead(this.binding(sessionId), fence);
    this.adoptFence(read.fence);
    return {
      head: read.head && { epoch: read.head.epoch, count: read.head.count, chain: read.head.chain, heads: [...read.head.heads], ...(read.head.stored === undefined ? {} : { stored: read.head.stored }) },
      fenced: read.fence >= fence,
    };
  }

  private currentFence(): number {
    if (this.cachedFence === null) {
      this.cachedFence = this.ctx.storage.sql.exec<{ fence: number }>("SELECT fence FROM sync_fence WHERE singleton = 1").toArray()[0]?.fence ?? 0;
    }
    return this.cachedFence;
  }

  /** Raises the fence in SQLite, so it outlives a reset, and returns it. */
  private raiseFence(): number {
    const fence = this.currentFence() + 1;
    this.ctx.storage.sql.exec("INSERT INTO sync_fence (singleton, fence) VALUES (1, ?) ON CONFLICT(singleton) DO UPDATE SET fence = excluded.fence", fence);
    this.cachedFence = fence;
    return fence;
  }

  /**
   * A SessionDO holds at most the fence this object gave it, so this changes nothing unless that
   * was lost. If it was, writes would be refused for good while the index went on answering; so
   * the HostDO takes up any higher fence an answer carries.
   */
  private adoptFence(fence: number | undefined): void {
    if (fence === undefined || fence <= this.currentFence()) return;
    this.ctx.storage.sql.exec("INSERT INTO sync_fence (singleton, fence) VALUES (1, ?) ON CONFLICT(singleton) DO UPDATE SET fence = excluded.fence", fence);
    this.cachedFence = fence;
  }

  /** Marks a row distrusted before a write goes out: only the SessionDO's answer verifies it again (distrustWhileWriting). */
  private distrust(sessionId: string): void {
    const row = this.indexRow(sessionId);
    if (!row || row.verified === 0) return;
    this.ctx.storage.sql.exec("UPDATE session_index SET verified = 0 WHERE session_id = ? AND verified <> 0", sessionId);
    this.rowCache.set(sessionId, { ...row, verified: 0 });
  }

  private async append(params: unknown, { peer }: CallerContext): Promise<AppendResult> {
    const input = appendParamsSchema.safeParse(params);
    if (!input.success || !this.ready(peer)) throw new JSONRPCErrorException("Invalid append", -32602);
    const { sessionId } = input.data;
    if (!this.indexRow(sessionId)) throw new JSONRPCErrorException("Unknown Session; sync first", -32602);
    this.renewRoute(peer);
    return this.appendRecords(input.data);
  }

  /** The physical relay and cloud runtime share exactly the same commit/fanout/activity path. */
  private async appendRecords(params: AppendParams): Promise<AppendResult> {
    const { sessionId } = params;
    this.distrust(sessionId);
    const result = await this.session(sessionId).append(this.binding(sessionId), params, this.currentFence());
    recordApiEvent({ event: "session_append", outcome: result.outcome, records: params.records.length });
    // Whatever the outcome, the answer says what the SessionDO holds, fenced: it verifies the row.
    this.adoptFence(result.fence);
    if (result.outcome !== "committed") {
      this.refreshHead(sessionId, result.epoch, result.count, result.chain, true);
      // A fenced write reaches axod as the conflict it already handles by handshaking again.
      if (result.outcome === "fenced") return { outcome: "conflict", epoch: result.epoch, count: result.count, chain: result.chain };
      return { outcome: result.outcome, epoch: result.epoch, count: result.count, chain: result.chain };
    }
    this.ensureActivityLoaded();
    const before = this.effectiveStatus(sessionId);
    for (const slot of result.cleared) {
      if (!this.progress.get(sessionId)?.has(slot)) continue;
      this.setProgress(sessionId, slot, null);
      this.queue({ kind: "progress", sessionId, slot, snapshot: null });
    }
    // The records it just committed go to protocol 3's sockets from here, with no read
    // (pushFromAppend). Those sends happen before the first await; axod's answer waits for no read.
    const committed = committedRecords(params, result.count, result.added);
    const liveTerminal = this.noteCommittedActivity(sessionId, result.epoch, committed);
    const after = this.effectiveStatus(sessionId);
    this.noteStatusTransition(sessionId, before, after);
    this.refreshHead(sessionId, result.epoch, result.count, result.chain, true, result.stored);
    if (before !== after) this.queueSession(sessionId);
    if (before === "working" && after === "ready" && liveTerminal) {
      this.lastLiveAssistant.delete(sessionId);
      this.workedSinceStart.delete(sessionId);
      this.notifyWorkerTurnSettled(sessionId, liveTerminal);
    }
    this.queues.committed(sessionId, committed);
    void this.clients.committed(sessionId, result.epoch, committed).catch(() => undefined);
    return { outcome: "committed", epoch: result.epoch, count: result.count, chain: result.chain, ...(result.stored === undefined ? {} : { stored: result.stored }) };
  }

  private async chainAt(params: unknown, { peer }: CallerContext) {
    const input = chainAtParamsSchema.safeParse(params);
    if (!input.success || !this.ready(peer)) throw new JSONRPCErrorException("Invalid chainAt", -32602);
    const { sessionId, round, positions } = input.data;
    const result = await this.session(sessionId).chains(this.binding(sessionId), positions);
    return { round, ...result };
  }

  private async truncate(params: unknown, { peer }: CallerContext) {
    const input = truncateParamsSchema.safeParse(params);
    if (!input.success || !this.ready(peer)) throw new JSONRPCErrorException("Invalid truncate", -32602);
    const { sessionId, round, keep, expectedChain } = input.data;
    this.distrust(sessionId);
    const result = await this.session(sessionId).truncate(this.binding(sessionId), keep, expectedChain, this.currentFence());
    recordApiEvent({ event: "session_truncate", outcome: result.outcome });
    this.adoptFence(result.fence);
    // A cut starts an epoch whose R2 copy the SessionDO has not described yet.
    this.refreshHead(sessionId, result.epoch, result.count, result.chain, true, undefined);
    if (result.outcome !== "truncated") return { round, outcome: "mismatch" as const };
    const before = this.effectiveStatus(sessionId);
    this.activeToolCalls.delete(sessionId);
    this.activeTurns.delete(sessionId);
    this.workedSinceStart.delete(sessionId);
    this.lastLiveAssistant.delete(sessionId);
    this.cancelPendingAttentionTimer(sessionId);
    const after = this.effectiveStatus(sessionId);
    this.noteStatusTransition(sessionId, before, after);
    if (before !== after) this.queueSession(sessionId);
    // This HostDO made the cut, so protocol 3's sockets learn where with no read.
    this.clients.cut(sessionId, result.epoch, keep);
    this.queue({ kind: "epoch", sessionId, epoch: result.epoch, head: result.count }, true);
    // axod's schema is strict: only what it reads, never the fence.
    return { round, outcome: "truncated" as const, epoch: result.epoch, count: result.count, chain: result.chain };
  }

  private meta(params: unknown, { peer }: CallerContext) {
    const input = metaParamsSchema.safeParse(params);
    if (!input.success || !this.ready(peer)) throw new JSONRPCErrorException("Invalid metadata", -32602);
    const applied = this.upsertMetadata(input.data.sessionId, input.data.metadataVersion, input.data.metadata, true);
    return { applied };
  }

  /** Applies metadata newer than what the index holds; returns whether it did. */
  private upsertMetadata(sessionId: string, version: number, metadata: SessionMetadata, alone: boolean): boolean {
    const sql = this.ctx.storage.sql;
    const row = this.indexRow(sessionId);
    if (row && row.metadata_version >= version) {
      if (row.missing && !alone) {
        sql.exec("UPDATE session_index SET missing = 0 WHERE session_id = ?", sessionId);
        this.rowCache.set(sessionId, { ...row, missing: 0 });
        this.queueSession(sessionId);
      }
      return false;
    }
    const json = JSON.stringify(metadata);
    const nextMissing = row ? (alone ? row.missing : 0) : 0;
    const nextStatusChangedAt = row?.status_changed_at ?? this.statusChangedAt.get(sessionId) ?? null;
    sql.exec(`INSERT INTO session_index (session_id, metadata_json, metadata_version, missing, status_changed_at) VALUES (?, ?, ?, 0, ?)
      ON CONFLICT(session_id) DO UPDATE SET metadata_json = excluded.metadata_json,
      metadata_version = excluded.metadata_version, missing = CASE WHEN ? THEN missing ELSE 0 END,
      status_changed_at = COALESCE(session_index.status_changed_at, excluded.status_changed_at)`,
      sessionId, json, version, nextStatusChangedAt, alone ? 1 : 0);
    const updated: IndexRow = row
      ? { ...row, metadata_json: json, metadata_version: version, missing: nextMissing, status_changed_at: nextStatusChangedAt }
      : {
          session_id: sessionId,
          metadata_json: json,
          metadata_version: version,
          missing: 0,
          epoch: null,
          head: 0,
          chain: null,
          verified: 0,
          stored: null,
          status_changed_at: nextStatusChangedAt,
        };
    this.rowCache.set(sessionId, updated);
    this.parsedMetaCache.set(sessionId, { json, metadata });
    this.queueSession(sessionId);
    return true;
  }

  /**
   * The index caches each Session's head; subscribers hear when it changes. `verified` when the
   * head came in an answer carrying the SessionDO's fence. Optionally updates `stored` in the same
   * SQL write (when `stored` is passed via `arguments.length >= 6`).
   */
  private refreshHead(
    sessionId: string,
    epoch: number | null,
    head: number,
    chain: string | null,
    verified = false,
    ...storedArg: [number | undefined] | []
  ): void {
    const row = this.indexRow(sessionId);
    if (!row) return;
    const headChanged = row.epoch !== epoch || row.head !== head || row.chain !== chain;
    const verifiedValue = verified ? 1 : 0;
    const hasStoredArg = storedArg.length > 0;
    const nextStored = hasStoredArg ? (storedArg[0] ?? null) : row.stored;
    const storedChanged = hasStoredArg && row.stored !== nextStored;
    if (headChanged || row.verified !== verifiedValue || storedChanged) {
      if (storedChanged) {
        this.ctx.storage.sql.exec(
          "UPDATE session_index SET epoch = ?, head = ?, chain = ?, verified = ?, stored = ? WHERE session_id = ?",
          epoch, head, chain, verifiedValue, nextStored, sessionId,
        );
      } else {
        this.ctx.storage.sql.exec(
          "UPDATE session_index SET epoch = ?, head = ?, chain = ?, verified = ? WHERE session_id = ?",
          epoch, head, chain, verifiedValue, sessionId,
        );
      }
      this.rowCache.set(sessionId, { ...row, epoch, head, chain, verified: verifiedValue, stored: nextStored });
    }
    if (!headChanged) return;
    if (row.epoch !== null && epoch !== null && epoch > row.epoch) {
      // Memory is per epoch: what was held may be past the cut.
      this.clients.epochMoved(sessionId);
      this.queue({ kind: "epoch", sessionId, epoch, head }, true);
    }
    this.queueSession(sessionId);
  }

  // ─── Delivery: ClientDO ↔ HostDO ───────────────────────────────────────────

  private rememberCreation(sessionId: string): void {
    const now = Date.now();
    for (const [id, until] of this.recentCreations) if (until <= now) this.recentCreations.delete(id);
    if (this.recentCreations.size >= LIMITS.pendingPerMachine) this.recentCreations.delete(this.recentCreations.keys().next().value!);
    this.recentCreations.set(sessionId, now + 60_000);
  }

  /** A confirmed create can precede the manifest. Absence alone never proves an archive. */
  assistantSessionState(sessionId: string): "active" | "archived" | "unavailable" | "unknown" {
    if (this.branches.archived(sessionId)) return "archived";
    if (this.branches.blocked(sessionId)) return "unavailable";
    const row = this.indexRow(sessionId);
    if (!row) return (this.recentCreations.get(sessionId) ?? 0) > Date.now() ? "active" : "unknown";
    const { metadata } = this.clientSession(row);
    if (metadata.archived) return "archived";
    return metadata.hasAgent ? "active" : "unavailable";
  }

  /** Authoritative check for whether an agent exists on this host and is not archived. */
  supervisionAgentState(sessionId: string): "active" | "archived" | "unknown" {
    if (this.branches.archived(sessionId)) return "archived";
    const row = this.indexRow(sessionId);
    if (!row) return (this.recentCreations.get(sessionId) ?? 0) > Date.now() ? "active" : "unknown";
    const { metadata } = this.clientSession(row);
    if (metadata.archived) return "archived";
    return "active";
  }

  /** A single index lookup per host, independent of its online presence. */
  hasProjectSessions(ids: string[], promoting = false): boolean {
    // Only a visible, indexed session can take the role. A host can be offline.
    if (promoting) {
      const row = ids.length === 1 && this.indexRow(ids[0]!);
      return !!row && !this.clientSession(row).metadata.archived;
    }
    const now = Date.now();
    if (this.indexFullyLoaded || ids.length <= 8) {
      return ids.every((id) => (this.indexRow(id) !== undefined || (this.recentCreations.get(id) ?? 0) > now) && !this.branches.archived(id));
    }
    const missing = this.ctx.storage.sql.exec<{ value: string }>(
      "SELECT value FROM json_each(?) WHERE NOT EXISTS (SELECT 1 FROM session_index WHERE session_id=value)",
      JSON.stringify(ids)).toArray();
    return missing.every(({ value }) => (this.recentCreations.get(value) ?? 0) > now)
      && ids.every(id => !this.branches.archived(id));
  }

  /** Adds a ClientDO as a follower until its socket closes, and returns the host's index. */
  async subscribe(clientDO: string): Promise<HostSubscription> {
    const followers = this.ensureFollowersLoaded();
    if (followers.get(clientDO) !== 0) {
      this.ctx.storage.sql.exec(`INSERT INTO followers (client_do, behind) VALUES (?, 0)
        ON CONFLICT(client_do) DO UPDATE SET behind = 0`, clientDO);
      followers.set(clientDO, 0);
    }
    this.followerFailures.delete(clientDO);
    this.ensureActivityLoaded();
    const presence = this.presence();
    return {
      online: presence.online,
      hostGeneration: presence.hostGeneration,
      sessions: this.allClientSessions(),
      progress: [...this.progress].flatMap(([sessionId, slots]) => [...slots].map(([slot, snapshot]) => ({ sessionId, slot, snapshot }))),
      elicitations: this.pendingElicitations(),
    };
  }

  /**
   * A person's answer to what the Mac asked (RFD0029), from a ClientDO, which takes it only from
   * a signed-in person's client. The Mac decides: the first answer it takes wins.
   */
  async resolveElicitation(params: unknown): Promise<HostCommandOutcome> {
    const parsed = hostElicitationResolveParamsSchema.safeParse(params);
    if (!parsed.success) return { error: { code: -32602, message: "Invalid params" } };
    const presence = this.presence();
    if (!presence.online) return { error: { code: -32005, message: "Host offline; nothing sent" } };
    if (parsed.data.target.hostGeneration !== presence.hostGeneration) return { error: { code: -32002, message: "Stale host" } };
    if (parsed.data.target.hostId !== this.identity()?.host_id) return { error: { code: -32002, message: "Stale host" } };
    if (this.isCloud()) {
      this.cloud();
      if (parsed.data.sealed || parsed.data.device || !this.cloudQuestions!.resolve({
        elicitationId: parsed.data.elicitationId, action: parsed.data.action, ...(parsed.data.content !== undefined ? { content: parsed.data.content } : {}),
      })) return { error: { code: ELICITATION_ERRORS.notPending, message: "Already answered, invalid answer, or no longer asked" } };
      return { result: { resolved: true } };
    }
    const question = this.pendingElicitations().find(elicitation => elicitation.id === parsed.data.elicitationId);
    if (!question)
      return { error: { code: ELICITATION_ERRORS.notPending, message: "Already answered, or no longer asked" } };
    const outcome = await this.callHost({ method: ELICITATION_METHODS.resolve, params: parsed.data, deadlineMs: 15_000 });
    if ("error" in outcome) return outcome;
    if (!elicitationResolveResultSchema.safeParse(outcome.result).success)
      return { error: { code: -32004, message: "Invalid host outcome" } };
    const { elicitationId, action, content, sealed } = parsed.data;
    if (!sealed && !question.input && !question.url)
      this.history.settled({ id: elicitationId, sessionId: question.sessionId, action, content });
    return outcome;
  }

  async elicitationHistory(params: ElicitationHistoryRequest): Promise<HostCommandOutcome> {
    const parsed = elicitationHistoryRequestSchema.safeParse(params);
    if (!parsed.success || parsed.data.hostId !== this.identity()?.host_id)
      return { error: { code: -32602, message: "Invalid history request" } };
    return { result: this.history.page(parsed.data) };
  }

  async unsubscribe(clientDO: string): Promise<void> {
    this.forgetFollower(clientDO);
  }

  /**
   * A follower opened a Session: its progress goes to that ClientDO from now on. Returns the
   * current snapshots.
   */
  async watch(clientDO: string, sessionId: string): Promise<Array<{ slot: string; snapshot: unknown }>> {
    const followers = this.ensureFollowersLoaded();
    if (followers.has(clientDO)) {
      let watched = this.cachedWatchers!.get(clientDO);
      if (!watched?.has(sessionId)) {
        this.ctx.storage.sql.exec("INSERT OR IGNORE INTO watchers (client_do, session_id) VALUES (?, ?)", clientDO, sessionId);
        if (!watched) {
          watched = new Set();
          this.cachedWatchers!.set(clientDO, watched);
        }
        watched.add(sessionId);
      }
    }
    this.ensureActivityLoaded();
    return [...(this.progress.get(sessionId) ?? [])].map(([slot, snapshot]) => ({ slot, snapshot }));
  }

  async unwatch(clientDO: string, sessionId: string): Promise<void> {
    this.ensureFollowersLoaded();
    const watched = this.cachedWatchers!.get(clientDO);
    if (!watched?.delete(sessionId)) return;
    if (watched.size === 0) this.cachedWatchers!.delete(clientDO);
    this.ctx.storage.sql.exec("DELETE FROM watchers WHERE client_do = ? AND session_id = ?", clientDO, sessionId);
  }

  /** Background updates also cover local turns. Drain bounded batches without blocking
   * a project edit, and keep failures pending for the next reconnect or prompt. */
  async flushContexts(generation: string): Promise<void> {
    const hostId = this.identity()?.host_id;
    if (!hostId) return;
    let cursor = 0;
    while (this.active(hostId)?.route.generation === generation) {
      const batch = await this.account().pendingContexts(hostId, generation, cursor);
      if (!batch.length) return;
      await Promise.all(batch.map(({ sessionId }) => this.prepareContext(hostId, generation, sessionId)));
      cursor = batch[batch.length - 1]!.cursor;
    }
  }

  /** A separate relay-only RPC keeps client text, receipts, and transcript hashes intact.
   * All deliveries (including queue drain, edited branches and managed prompts) come here.
   * Never downgrade to putting system instructions into a user's message on older hosts. */
  private async prepareContext(hostId: string, hostGeneration: string, sessionId: string, commandId?: string) {
    const ref = { hostId, sessionId, commandId };
    const failed = { error: { code: -32011, message: "Could not confirm session instructions. Nothing sent. Check the host and retry." } };
    try {
      const directory = this.account();
      for (let attempt = 0; attempt < 2; attempt++) {
        const context = await directory.contextForHost(ref, hostGeneration);
        if (!context) return failed;
        if (!context.revision) return;
        const reply = await this.callHost({
          method: "axo.remote.session.context", deadlineMs: 5000,
          params: { target: { hostId, hostGeneration }, sessionId, ...context },
        });
        if ("error" in reply) return reply.error.code === -32601
          ? { error: { code: -32011, message: "Update Axo on this computer to use session instructions. Nothing sent." } }
          : failed;
        if (!isPlainObject(reply.result) || reply.result.applied !== true || reply.result.revision !== context.revision)
          return failed;
        if (await directory.confirmContext(ref, hostGeneration, context.revision)) return;
      }
    } catch {
      return failed;
    }
    return failed;
  }

  /**
   * Forwards a command to the host and returns its reply. An offline host fails at once and
   * nothing is queued; a socket that drops first leaves the outcome unknown.
   */
  async command(method: string, params: unknown): Promise<HostCommandOutcome> {
    if (!Object.hasOwn(hostRemoteMethods, method)) return { error: { code: -32601, message: "Method not found" } };
    const remote = method as HostRemoteMethod;
    const parsed = hostRemoteMethods[remote].safeParse(params);
    if (!parsed.success) return { error: { code: -32602, message: "Invalid params" } };
    const identity = this.identity();
    if (!identity) return { error: { code: -32005, message: "Host offline; nothing queued" } };
    if ("sessionId" in parsed.data && typeof parsed.data.sessionId === "string" && !("sourceHostId" in parsed.data) && this.branches.blocked(parsed.data.sessionId))
      return { error: { code: -32009, message: "This version is read-only. Open the current session." } };
    if ("sourceHostId" in parsed.data) {
      const { sourceHostId, target } = parsed.data;
      if (target.hostId !== identity.host_id) return { error: { code: -32002, message: "Stale host" } };
      if (sourceHostId === target.hostId) return { error: { code: -32602, message: "Fork requires a different destination host" } };
      // Both hosts must still belong to this account. A paired Mac's own host is not in its
      // follower index, so authorize against the account directory, not the client socket's list.
      const hosts = await this.account().clientHosts().catch(() => null);
      if (!hosts) return { error: { code: -32005, message: "Could not verify fork hosts; nothing sent" } };
      if (!hosts.some(({ hostId }) => hostId === sourceHostId) || !hosts.some(({ hostId }) => hostId === target.hostId))
        return { error: { code: -32602, message: "Invalid fork hosts" } };
    }
    if (this.isCloud()) {
      if (parsed.data.target.hostId !== identity.host_id || parsed.data.target.hostGeneration !== identity.host_id)
        return { error: { code: -32002, message: "Stale cloud host" } };
      if (remote === "axo.remote.session.close") {
        const coordinator = await this.account().coordinatorProject({ hostId: identity.host_id, sessionId: (parsed.data as z.infer<typeof hostRemoteMethods["axo.remote.session.close"]>).sessionId });
        if (coordinator) return { error: { code: -32602, message: "Choose another coordinator in Projects before archiving this session." } };
      }
      const runtime = this.cloud();
      await this.cloudReady;
      const outcome = await runtime.remote(remote, parsed.data);
      if ((remote === "axo.remote.session.create" || remote === "axo.remote.session.fork")
        && "result" in outcome && outcome.result && typeof outcome.result === "object"
        && "session" in outcome.result && outcome.result.session && typeof outcome.result.session === "object"
        && "sessionId" in outcome.result.session && typeof outcome.result.session.sessionId === "string") {
        this.rememberCreation(outcome.result.session.sessionId);
      }
      return outcome;
    }
    const active = this.active(identity.host_id);
    if (!active) return { error: { code: -32005, message: "Host offline; nothing queued" } };
    if (parsed.data.target.hostId !== identity.host_id || parsed.data.target.hostGeneration !== active.route.generation)
      return { error: { code: -32002, message: "Stale host" } };
    if (remote === "axo.remote.session.close") {
      const { sessionId } = parsed.data as z.infer<typeof hostRemoteMethods["axo.remote.session.close"]>;
      const coordinator = await this.account()
        .coordinatorProject({ hostId: identity.host_id, sessionId })
        .catch(() => "error" as const);
      if (coordinator === "error") {
        return { error: { code: -32005, message: "Could not verify coordinator status; nothing sent." } };
      }
      if (coordinator) {
        return {
          error: {
            code: -32602,
            message: "Choose another coordinator in Projects before archiving this session.",
          },
        };
      }
      if (this.active(identity.host_id)?.route.connection_id !== active.route.connection_id) {
        return { error: { code: -32002, message: "Host changed. Nothing sent." } };
      }
    }
    if (remote === "axo.remote.session.prompt") {
      const { sessionId, commandId, target } = parsed.data as z.infer<typeof hostRemoteMethods["axo.remote.session.prompt"]>;
      const failure = await this.prepareContext(identity.host_id, target.hostGeneration, sessionId, commandId);
      if (failure) return failure;
      if (this.active(identity.host_id)?.route.connection_id !== active.route.connection_id || this.branches.blocked(sessionId))
        return { error: { code: -32002, message: "Session or host changed. Nothing sent." } };
    }
    if (this.commands.size >= LIMITS.pendingPerMachine) return { error: { code: -32006, message: "Pending capacity" } };
    const id = crypto.randomUUID();
    return new Promise<HostCommandOutcome>((resolve) => {
      const timer = setTimeout(() => {
        if (this.commands.delete(id)) resolve({ error: { code: -32004, message: "Outcome unknown; reconcile commandId" } });
      }, LIMITS.deadlineMs);
      this.commands.set(id, {
        method: remote,
        generation: active.route.generation!,
        connectionId: active.route.connection_id,
        resolve: (outcome) => {
          clearTimeout(timer);
          resolve(outcome);
        },
      });
      if (!this.send(active.socket, { jsonrpc: "2.0", id, method, params: parsed.data })) {
        this.commands.delete(id);
        clearTimeout(timer);
        resolve({ error: { code: -32004, message: "Outcome unknown; reconcile commandId" } });
      }
    });
  }

  protected override receiveReply(socket: WebSocket, reply: Reply): void {
    const hop = typeof reply.id === "string" ? this.hops.get(reply.id) : undefined;
    if (hop) {
      // A reply on a later socket answers nothing: that hop already failed as disconnected.
      if (this.peer(socket).connectionId !== hop.connectionId) return;
      this.hops.delete(reply.id as string);
      return hop.resolve("error" in reply ? { error: { code: reply.error.code, message: reply.error.message } } : { result: reply.result });
    }
    const command = typeof reply.id === "string" ? this.commands.get(reply.id) : undefined;
    if (!command || this.peer(socket).connectionId !== command.connectionId) return;
    this.commands.delete(reply.id as string);
    // Only a definitive fork rejection can carry the typed no-child outcome.
    if ("error" in reply) {
      const { code, message, data } = reply.error;
      const rejection = command.method === "axo.remote.session.fork" && code !== -32004
        ? forkHarnessUnavailableSchema.safeParse(data)
        : undefined;
      return command.resolve({ error: {
        code,
        message: message.slice(0, 256) || "Host rejected operation",
        ...(rejection?.success ? { data: rejection.data } : {}),
      } });
    }
    const result = hostV1Results[command.method as HostMethod].safeParse(reply.result);
    const generation = (result.data as { hostGeneration?: unknown } | undefined)?.hostGeneration;
    if (!result.success || (generation !== undefined && generation !== command.generation))
      return command.resolve({ error: { code: -32004, message: "Invalid host outcome; reconcile commandId" } });
    if ((command.method === "axo.remote.session.create" || command.method === "axo.remote.session.fork")
      && "session" in result.data && result.data.session.hostId === this.identity()?.host_id)
      this.rememberCreation(result.data.session.sessionId);
    command.resolve({ result: reply.result });
  }

  /**
   * Calls `method` on the host and waits for its reply, for the account (RFD0016, Apps).
   * It is sent once, never retried: a socket that ends or a deadline that passes first leaves the
   * outcome unknown, and a reply that comes later, on another socket, is ignored.
   */
  async callHost({ method, params, deadlineMs }: CallHostRequest): Promise<HostCommandOutcome> {
    const identity = this.identity();
    if (identity && this.isCloud()) {
      const runtime = this.cloud();
      await this.cloudReady;
      if (method === "axo.remote.mcp" && isPlainObject(params)) return cloudMcpCall(runtime, params.frame, args => this.cloudElicitation(args));
      return runtime.remote(method, isPlainObject(params) ? params : {});
    }
    const active = identity ? this.active(identity.host_id) : undefined;
    if (!active || !active.route.ready || !active.route.generation) {
      recordApiEvent({ event: "host_call", outcome: "offline" });
      return { error: { code: -32005, message: "Host offline; nothing sent" } };
    }
    const id = crypto.randomUUID();
    const frame = method === "axo.remote.mcp" && isPlainObject(params) ? params.frame : undefined;
    const waitsForAnswer = deadlineMs === 0 && isPlainObject(frame) && frame.method === "tools/call"
      && isPlainObject(frame.params) && frame.params.name === "elicitation_create"
      && isPlainObject(frame.params.arguments) && frame.params.arguments.timeoutMs === 0;
    const outcome = await new Promise<HostCommandOutcome>((resolve) => {
      // An indefinite question is still tied to this daemon socket. Losing it clears the hop.
      const timer = waitsForAnswer ? undefined : setTimeout(() => {
        if (this.hops.delete(id)) resolve({ error: { code: -32004, message: "No answer in time; the call may have run" } });
      }, Math.min(Math.max(Math.floor(deadlineMs), 1), CALL_HOST_MAX_MS));
      this.hops.set(id, {
        connectionId: active.route.connection_id,
        resolve: (outcome) => {
          clearTimeout(timer);
          resolve(outcome);
        },
      });
      if (!this.send(active.socket, { jsonrpc: "2.0", id, method, params }) && this.hops.delete(id)) {
        clearTimeout(timer);
        resolve({ error: { code: -32004, message: "Host disconnected; the call may have run" } });
      }
    });
    recordApiEvent({ event: "host_call", outcome: "result" in outcome ? "result" : outcomeKind(outcome.error) });
    return outcome;
  }

  /**
   * Forwards one opaque MCP JSON-RPC 2.0 frame (`axo.remote.mcp`) to the paired host daemon as
   * `Principal::Remote` (`access: "owned"`) or `Principal::RemoteOwner` (`access: "all"`).
   *
   * Targets the live `(host_id, host_generation)` on the active daemon socket and sends once
   * with no retry: callers retry with their idempotency `requestId` when `retry: "unknown"`.
   */
  async mcpCall(input: {
    accountId: string;
    clientId: string;
    frame: unknown;
    deadlineMs: number;
    access?: "all" | "owned";
    origin?: MessageOrigin;
    caller?: { hostId: string; sessionId: string };
  }): Promise<HostCommandOutcome> {
    const identity = this.identity();
    if (!identity || identity.account_id !== input.accountId)
      return { error: { code: -32005, message: "Host unavailable; nothing sent" } };
    const outcome = await this.agentMetadata.call(input, this.presence().online, forwarded => this.forwardMcpCall(forwarded));
    await this.indexMcpFork(input.frame, outcome);
    // Durable logs created before attaching compute belong to the creating principal too.
    if (this.isCloud() && "result" in outcome) {
      const createdId = extractMcpCreatedSessionId(input.frame, outcome.result);
      if (createdId) this.agentMetadata.authorizeCreation(input.clientId, createdId);
    }
    return outcome;
  }

  /** Both the virtual daemon and physical daemons contribute forks to the same account index. */
  private async indexMcpFork(frame: unknown, outcome: HostCommandOutcome): Promise<void> {
    if (!isPlainObject(frame) || frame.method !== "tools/call" || !isPlainObject(frame.params)
      || frame.params.name !== "sessions_fork" || !isPlainObject(frame.params.arguments)
      || !("result" in outcome)) return;
    const sourceId = sessionIdSchema.safeParse(frame.params.arguments.sourceSessionId);
    const childId = extractMcpCreatedSessionId(frame, outcome.result);
    const identity = this.identity();
    if (!sourceId.success || !childId || !identity) return;
    const entry = (id: string): BranchEntry => {
      const row = this.indexRow(id);
      const metadata = row && this.clientSession(row).metadata;
      return { hostId: identity.host_id, sessionId: id, branchId: id,
        name: metadata?.name ?? "Session", createdAt: metadata?.createdAt ?? 0 };
    };
    await this.account().branchRecordFork(entry(sourceId.data), entry(childId),
      typeof frame.params.arguments.atSeq === "number" ? frame.params.arguments.atSeq : 0);
  }

  private async forwardMcpCall(input: {
    accountId: string;
    clientId: string;
    frame: unknown;
    deadlineMs: number;
    access?: "all" | "owned";
    origin?: MessageOrigin;
    caller?: { hostId: string; sessionId: string };
  }): Promise<HostCommandOutcome> {
    const identity = this.identity();
    if (identity && this.isCloud()) {
      if (input.accountId !== identity.account_id) return { error: { code: -32602, message: "Account identity conflict" } };
      const runtime = this.cloud();
      await this.cloudReady;
      const frame = input.frame;
      if (isPlainObject(frame) && frame.method === "tools/call" && isPlainObject(frame.params)
        && (frame.params.name === "agents_delete" || frame.params.name === "sessions_delete") && isPlainObject(frame.params.arguments)) {
        const id = frame.params.arguments.agentId ?? frame.params.arguments.sessionId;
        if (typeof id === "string" && await this.account().coordinatorProject({ hostId: identity.host_id, sessionId: id }))
          return { error: { code: -32602, message: "Choose another coordinator in Projects before archiving this session." } };
      }
      const caller = input.caller
        ? { ...input.caller, ownerKey: `session:${input.caller.sessionId}`, ownerSeesAll: false }
        : {
            ownerKey: input.access === "all" ? `remote_owner:${input.clientId}` : `remote:${input.clientId}`,
            ownerSeesAll: input.access === "all",
          };
      return cloudMcpCall(runtime, frame, args => this.cloudElicitation(args),
        id => input.access === "all" || this.agentMetadata.visible(input.clientId, id), input.origin, caller);
    }
    const active = identity ? this.active(identity.host_id) : undefined;
    if (!identity || !active || !active.route.ready || !active.route.generation) {
      recordApiEvent({ event: "host_call", outcome: "offline" });
      return { error: { code: -32005, message: "Host offline; nothing sent" } };
    }
    const frame = input.frame;
    if (isPlainObject(frame) && frame.method === "tools/call" && isPlainObject(frame.params)
      && isPlainObject(frame.params.arguments)) {
      if (frame.params.name === "agents_delete" || frame.params.name === "sessions_delete") {
        const rawTargetId = frame.params.name === "agents_delete"
          ? frame.params.arguments.agentId
          : frame.params.arguments.sessionId;
        const parsedId = sessionIdSchema.safeParse(rawTargetId);
        if (parsedId.success) {
          const coordinator = await this.account()
            .coordinatorProject({ hostId: identity.host_id, sessionId: parsedId.data })
            .catch(() => "error" as const);
          if (coordinator === "error") {
            return { error: { code: -32005, message: "Could not verify coordinator status; nothing sent." } };
          }
          if (coordinator) {
            const verb = frame.params.arguments.mode === "erase" ? "deleting" : "archiving";
            return {
              error: {
                code: -32602,
                message: `Choose another coordinator in Projects before ${verb} this session.`,
              },
            };
          }
          if (this.active(identity.host_id)?.route.connection_id !== active.route.connection_id) {
            return { error: { code: -32002, message: "Host changed. Nothing sent." } };
          }
        }
      } else if (frame.params.name === "agents_prompt") {
        const id = sessionIdSchema.safeParse(frame.params.arguments.agentId);
        if (id.success) {
          const failure = await this.prepareContext(identity.host_id, active.route.generation, id.data);
          if (failure) return failure;
          if (this.active(identity.host_id)?.route.connection_id !== active.route.connection_id)
            return { error: { code: -32002, message: "Host changed. Nothing sent." } };
        }
      }
    }
    const outcome = await this.callHost({
      method: "axo.remote.mcp",
      params: {
        target: {
          hostId: identity.host_id,
          hostGeneration: active.route.generation,
        },
        accountId: input.accountId,
        clientId: input.clientId,
        frame: input.frame,
        ...(input.access ? { access: input.access } : {}),
      },
      deadlineMs: input.deadlineMs,
    });
    if ("result" in outcome) {
      const createdId = extractMcpCreatedSessionId(input.frame, outcome.result);
      if (createdId) this.rememberCreation(createdId);
      if (isPlainObject(input.frame) && input.frame.method === "tools/call"
        && isPlainObject(input.frame.params) && input.frame.params.name === "elicitation_create") {
        const parsed = elicitationToolResultSchema.safeParse(outcome.result);
        if (parsed.success) this.history.settled(parsed.data.response.result.structuredContent);
      }
    }
    return outcome;
  }

  /**
   * Drains durable offline MCP prompt submissions from KeystoneDB into this host daemon
   * in per-agent FIFO order, stamping `deliveredAt` read receipts on acceptance.
   */
  async drainMcpInbox(): Promise<void> {
    if (!hasKeystone(this.env)) return;
    const identity = this.identity();
    const active = identity ? this.active(identity.host_id) : undefined;
    if (!identity || !active || !active.route.ready || !active.route.generation) return;

    const result = await drainHostInbox(this.env, {
      accountId: identity.account_id,
      hostId: identity.host_id,
      sendToHost: async (record: InboxSubmissionRecord): Promise<DrainSendOutcome> => {
        const recordOrigin = inboxRecordOrigin(record);
        const outcome = await this.mcpCall({
          accountId: identity.account_id,
          clientId: record.clientId,
          access: record.access ?? "owned",
          ...(recordOrigin ? { origin: recordOrigin } : {}),
          frame: {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "agents_prompt",
              arguments: {
                agentId: record.agentId,
                requestId: record.requestId,
                text: record.text,
                delivery: record.delivery,
              },
            },
          },
          deadlineMs: 20_000,
        });

        if ("error" in outcome) {
          if (outcome.error.code === -32005 || outcome.error.code === -32002) {
            return { kind: "offline" };
          }
          if (outcome.error.code === -32601) {
            return { kind: "permanentRefusal", code: "unsupported", message: "Host does not support managed agents." };
          }
          return { kind: "unknown" };
        }

        const rawResult = outcome.result as Record<string, unknown> | null;
        const resp = rawResult && typeof rawResult === "object" ? (rawResult.response as Record<string, unknown> | undefined) : undefined;
        if (!resp || typeof resp !== "object") return { kind: "offline" };
        if ("error" in resp) {
          const err = resp.error as { code?: number; message?: string };
          if (err?.code === -32601) {
            return { kind: "permanentRefusal", code: "unsupported", message: err.message ?? "Unsupported" };
          }
          return { kind: "offline" };
        }

        const toolRes = resp.result as Record<string, unknown> | undefined;
        const sc = toolRes && typeof toolRes === "object" ? (toolRes.structuredContent as Record<string, unknown> | undefined) : undefined;
        if (toolRes?.isError) {
          const errObj = sc && typeof sc.error === "object" && sc.error !== null ? (sc.error as { code?: string; message?: string }) : null;
          const code = errObj?.code ?? "internal";
          const message = errObj?.message ?? "Host rejected prompt.";
          if (code === "busy" || code === "rateLimited") return { kind: "busy" };
          if (isPermanentRefusalCode(code)) return { kind: "permanentRefusal", code, message };
          return { kind: "offline" };
        }

        const sub = sc && typeof sc.submission === "object" && sc.submission !== null ? (sc.submission as { id?: string; deliveredAt?: string }) : null;
        if (sub && typeof sub.id === "string") {
          return {
            kind: "accepted",
            axodSubmissionId: sub.id,
            deliveredAt: typeof sub.deliveredAt === "string" ? sub.deliveredAt : new Date().toISOString(),
          };
        }
        return { kind: "offline" };
      },
    });

    if (result.retryNeeded) {
      this.ctx.storage.sql.exec(
        "INSERT INTO inbox_drain (singleton, next_at) VALUES (1, ?) ON CONFLICT(singleton) DO UPDATE SET next_at = excluded.next_at",
        Date.now() + 2_500,
      );
      await this.schedule();
    } else {
      this.ctx.storage.sql.exec("DELETE FROM inbox_drain WHERE singleton = 1");
    }
  }

  /**
   * An `axo.apps.*` call from the daemon goes to the account unchanged, and its outcome
   * back to the daemon. It is awaited without holding the socket: other messages keep flowing
   * while a slow one (an execute) runs.
   */
  protected override async receiveHostCall(socket: WebSocket, peer: Peer, call: Call): Promise<boolean> {
    if (!isAppsMethod(call.method)) return false;
    const answer = (outcome: HostCommandOutcome) => {
      if (socket.readyState !== WebSocket.OPEN) return;
      this.send(socket, "result" in outcome
        ? { jsonrpc: "2.0", id: call.id, result: outcome.result }
        // A reply's error message is at most 256 characters on the wire; a longer one would be refused by the Mac.
        : { jsonrpc: "2.0", id: call.id, error: { code: outcome.error.code, message: outcome.error.message.slice(0, 256) } });
    };
    const route = this.ready(peer) ? this.admittedDaemon(peer) : undefined;
    if (!route?.generation) {
      recordApiEvent({ event: "host_apps_call", outcome: "refused" });
      answer({ error: { code: -32002, message: "Stale lease" } });
      return true;
    }
    if (this.appsCalls >= LIMITS.pendingPerMachine) {
      recordApiEvent({ event: "host_apps_call", outcome: "refused" });
      answer({ error: { code: -32006, message: "Pending capacity" } });
      return true;
    }
    this.appsCalls += 1;
    let outcome: HostCommandOutcome;
    try {
      const reply = outcomeSchema.safeParse(await this.account().appsCall({
        hostId: peer.machineId, hostGeneration: route.generation, method: call.method, params: call.params,
      }));
      outcome = reply.success ? reply.data as HostCommandOutcome : { error: { code: -32004, message: "Outcome unknown; the call may have run" } };
    } catch {
      outcome = { error: { code: -32004, message: "Outcome unknown; the call may have run" } };
    } finally {
      this.appsCalls -= 1;
    }
    recordApiEvent({ event: "host_apps_call", outcome: "result" in outcome ? "result" : outcome.error.code === -32004 ? "unknown" : "error" });
    answer(outcome);
    return true;
  }

  /** Ends the host's connection (4003) because it was revoked; its credential no longer admits it. */
  async disconnect(): Promise<void> {
    const identity = this.identity();
    if (!identity) return;
    const active = this.active(identity.host_id);
    // Protocol 3's clients keep their sockets: they see the Mac go offline, its Sessions still
    // listed, until their next hello, which no longer lists it (as in protocol 2).
    if (active) this.drop(active.socket, 4003, "Host revoked");
    else this.endLease(identity.host_id);
  }

  /** Tells the clients following this Mac its new name at once. */
  async renamed(label: string): Promise<void> {
    this.queue({ kind: "label", label }, true);
  }

  async presenceOf(): Promise<{ online: boolean; hostGeneration: string | null }> {
    return this.presence();
  }

  presence() {
    const identity = this.identity();
    if (identity && this.isCloud()) return { online: true, hostGeneration: identity.host_id };
    return identity ? this.presenceOfMachine(identity.host_id) : { online: false, hostGeneration: null };
  }

  // ─── What each Session is doing ────────────────────────────────────────────

  /** Reads back what the Mac last said each Session is doing, when the object wakes. */
  private reportStatus(sessionId: string, status: SessionStatus, at: number): void {
    this.ensureActivityLoaded();
    const previousAt = this.statusUpdatedAt.get(sessionId);
    if (previousAt !== undefined && at < previousAt) return;
    const previousStatus = this.statuses.get(sessionId);
    const before = this.effectiveStatus(sessionId);
    const hadWork = before === "working" || (before === "starting" && this.workedSinceStart.has(sessionId));
    this.statusUpdatedAt.set(sessionId, at);
    if (previousStatus !== status) {
      this.statuses.set(sessionId, status);
      this.ctx.storage.sql.exec(`INSERT INTO session_statuses (session_id, status) VALUES (?, ?)
        ON CONFLICT(session_id) DO UPDATE SET status = excluded.status`, sessionId, status);
    }
    if (status === "ready" || status === "unavailable") {
      this.activeToolCalls.delete(sessionId);
      this.activeTurns.delete(sessionId);
      this.clearWorkProgress(sessionId);
    }
    const after = this.effectiveStatus(sessionId);
    const transitionChanged = this.noteStatusTransition(sessionId, before, after);
    if (before !== after || transitionChanged) this.queueSession(sessionId);
    this.queues.status(sessionId, status);
    this.handleSupervisionStatusTransition(sessionId, before, status, hadWork, at);
  }

  private setStatusChangedAt(sessionId: string, iso: string): void {
    this.statusChangedAt.set(sessionId, iso);
    const row = this.indexRow(sessionId);
    if (!row || row.status_changed_at === iso) return;
    this.ctx.storage.sql.exec(
      "UPDATE session_index SET status_changed_at = ? WHERE session_id = ?",
      iso,
      sessionId,
    );
    this.rowCache.set(sessionId, { ...row, status_changed_at: iso });
  }

  /**
   * Stamps `statusChangedAt` only on state transitions so elapsed working/idle durations advance
   * monotonically instead of resetting on repeated ticks, progress chunks, or metadata updates.
   */
  private noteStatusTransition(sessionId: string, before: SessionStatus | null, after: SessionStatus | null, now = Date.now()): boolean {
    const wasWorking = isWorkingStatus(before);
    const nowWorking = isWorkingStatus(after);
    if (!wasWorking && nowWorking) {
      this.setStatusChangedAt(sessionId, new Date(now).toISOString());
      return true;
    }
    if (wasWorking && !nowWorking) {
      this.setStatusChangedAt(sessionId, new Date(now).toISOString());
      return true;
    }
    if ((before === "needsAttention" && after === "ready") || (before === "ready" && after === "needsAttention")) {
      this.setStatusChangedAt(sessionId, new Date(now).toISOString());
      return true;
    }
    return false;
  }

  private ensureActivityLoaded(): void {
    if (this.activityLoaded) return;
    this.activityLoaded = true;
    const sql = this.ctx.storage.sql;
    for (const row of sql.exec<{ session_id: string; status: string }>("SELECT session_id, status FROM session_statuses").toArray()) {
      const status = sessionStatusSchema.safeParse(row.status);
      if (status.success) this.statuses.set(row.session_id, status.data);
    }
    for (const row of sql.exec<{ session_id: string; slot: string; snapshot_json: string }>(
      "SELECT session_id, slot, snapshot_json FROM progress_slots").toArray()) {
      const slots = this.progress.get(row.session_id) ?? new Map<string, unknown>();
      slots.set(row.slot, JSON.parse(row.snapshot_json));
      this.progress.set(row.session_id, slots);
      this.savedProgressJson.set(JSON.stringify([row.session_id, row.slot]), row.snapshot_json);
    }
  }

  /** The Mac went offline: what it said its Sessions were doing no longer holds. */
  private forgetActivity(): void {
    const hadStatuses = !this.activityLoaded || this.statuses.size > 0;
    const hadProgress = !this.activityLoaded || this.savedProgressJson.size > 0;
    this.activityLoaded = true;
    this.progress.clear();
    this.savedProgressJson.clear();
    this.statuses.clear();
    this.statusUpdatedAt.clear();
    this.activeToolCalls.clear();
    this.activeTurns.clear();
    this.workedSinceStart.clear();
    this.lastLiveAssistant.clear();
    for (const timer of this.pendingAttentionTimers.values()) clearTimeout(timer);
    this.pendingAttentionTimers.clear();
    this.unsavedProgress.clear();
    if (this.progressSaveTimer) clearTimeout(this.progressSaveTimer);
    this.progressSaveTimer = null;
    if (hadProgress) this.ctx.storage.sql.exec("DELETE FROM progress_slots");
    if (hadStatuses) this.ctx.storage.sql.exec("DELETE FROM session_statuses");
  }

  private liveWorkingSessions(): string[] {
    this.ensureActivityLoaded();
    const candidates = new Set<string>([
      ...this.statuses.keys(),
      ...this.progress.keys(),
      ...this.activeTurns,
      ...this.activeToolCalls.keys(),
    ]);
    const working: string[] = [];
    for (const sessionId of candidates) {
      if (this.effectiveStatus(sessionId) === "working") working.push(sessionId);
    }
    return working;
  }

  private cancelPendingAttentionTimer(sessionId: string): void {
    const timer = this.pendingAttentionTimers.get(sessionId);
    if (!timer) return;
    clearTimeout(timer);
    this.pendingAttentionTimers.delete(sessionId);
  }

  private handleSupervisionStatusTransition(
    sessionId: string,
    before: SessionStatus | null,
    status: SessionStatus,
    hadWork: boolean,
    at: number,
  ): void {
    if (status === "working") {
      this.workedSinceStart.add(sessionId);
      this.cancelPendingAttentionTimer(sessionId);
      if (before !== "working") this.lastLiveAssistant.delete(sessionId);
      return;
    }
    if (status === "ready") {
      this.cancelPendingAttentionTimer(sessionId);
      const outcome = this.lastLiveAssistant.get(sessionId) ?? null;
      this.lastLiveAssistant.delete(sessionId);
      this.workedSinceStart.delete(sessionId);
      if (hadWork) this.notifyWorkerTurnSettled(sessionId, outcome, at);
      return;
    }
    if (status === "unavailable") {
      this.cancelPendingAttentionTimer(sessionId);
      const outcome = this.lastLiveAssistant.get(sessionId) ?? null;
      this.lastLiveAssistant.delete(sessionId);
      this.workedSinceStart.delete(sessionId);
      if (!hadWork) return;
      const row = this.indexRow(sessionId);
      const eventKey = `unavailable:${sessionId}:e${row?.epoch ?? 0}:c${row?.head ?? 0}:at${at}`;
      this.scheduleSupervisionSignal(sessionId, {
        kind: "failed",
        eventKey,
        detail: "Agent became unavailable while working.",
        errorMessage: outcome?.stopReason === "error" ? outcome.errorMessage : null,
        snippet: outcome?.snippet ?? null,
      });
      return;
    }
    if (status === "needsAttention" && hadWork) {
      if (this.pendingElicitations().some((request) => request.sessionId === sessionId)) return;
      const question = this.progress.get(sessionId)?.get("question");
      if (question !== undefined) {
        const detail = extractQuestionProgressDetail(question);
        this.scheduleSupervisionSignal(sessionId, {
          kind: "blocked",
          eventKey: `attention:${sessionId}:at${at}`,
          title: detail.title,
          message: detail.message,
        });
        return;
      }
      // Coalesce briefly so a back-to-back `axo.elicitation.requested` carries the rich prompt instead of double-signalling.
      this.cancelPendingAttentionTimer(sessionId);
      const timer = setTimeout(() => {
        this.pendingAttentionTimers.delete(sessionId);
        if (this.statuses.get(sessionId) !== "needsAttention") return;
        if (this.pendingElicitations().some((request) => request.sessionId === sessionId)) return;
        const latestQuestion = this.progress.get(sessionId)?.get("question");
        const detail = latestQuestion !== undefined ? extractQuestionProgressDetail(latestQuestion) : { title: null, message: null };
        this.scheduleSupervisionSignal(sessionId, {
          kind: "blocked",
          eventKey: `attention:${sessionId}:at${at}`,
          title: detail.title,
          message: detail.message,
        });
      }, 100);
      this.pendingAttentionTimers.set(sessionId, timer);
    }
  }

  private notifyWorkerTurnSettled(sessionId: string, outcome: TerminalAssistantOutcome | null, statusAt?: number): void {
    const row = this.indexRow(sessionId);
    const epoch = outcome?.epoch ?? row?.epoch ?? 0;
    const head = outcome?.cursor ?? row?.head ?? 0;
    const eventKey = head > 0
      ? `settled:${sessionId}:e${epoch}:c${head}`
      : `settled:${sessionId}:e0:c0:at${statusAt ?? Date.now()}`;
    if (outcome?.stopReason === "error") {
      this.scheduleSupervisionSignal(sessionId, {
        kind: "failed",
        eventKey,
        detail: "Turn ended with an error.",
        errorMessage: outcome.errorMessage ?? "Turn ended with an error.",
        snippet: outcome.snippet,
      });
      return;
    }
    if (outcome?.stopReason === "aborted") {
      this.scheduleSupervisionSignal(sessionId, {
        kind: "failed",
        eventKey,
        detail: "Turn was aborted.",
        snippet: outcome.snippet,
      });
      return;
    }
    this.scheduleSupervisionSignal(sessionId, {
      kind: "completed",
      eventKey,
      snippet: outcome?.snippet ?? null,
    });
  }

  private claimSupervisionDispatch(dedupKey: string): boolean {
    const now = Date.now();
    const sql = this.ctx.storage.sql;
    const inserted = sql.exec(
      "INSERT OR IGNORE INTO supervision_dispatched (dedup_key, dispatched_at) VALUES (?, ?)",
      dedupKey, now,
    );
    if (!inserted.rowsWritten) return false;
    this.supervisionInsertsSincePrune += 1;
    if (this.supervisionInsertsSincePrune >= 64) {
      this.supervisionInsertsSincePrune = 0;
      sql.exec("DELETE FROM supervision_dispatched WHERE dispatched_at < ?", now - 24 * 60 * 60_000);
      sql.exec(`DELETE FROM supervision_dispatched WHERE dedup_key IN (
        SELECT dedup_key FROM supervision_dispatched ORDER BY dispatched_at DESC LIMIT -1 OFFSET 1000)`);
    }
    return true;
  }

  private scheduleSupervisionSignal(sessionId: string, event: WorkerLifecycleSignal): void {
    if (!this.identity()) return;
    if (this.branches.archived(sessionId)) return;
    const row = this.indexRow(sessionId);
    if (row && this.clientSession(row).metadata.archived && event.kind !== "failed") return;
    const flightKey = `${sessionId}:${event.eventKey}`;
    if (this.inFlightSupervisionEvents.has(flightKey)) return;
    this.inFlightSupervisionEvents.add(flightKey);
    this.ctx.waitUntil(this.dispatchSupervisionSignals(sessionId, event, flightKey));
  }

  private async dispatchSupervisionSignals(
    sessionId: string,
    event: WorkerLifecycleSignal,
    flightKey: string,
  ): Promise<void> {
    try {
      const identity = this.identity();
      if (!identity) return;
      const route = await this.account().supervisionsForWorker({ hostId: identity.host_id, sessionId }).catch(() => null);
      if (!route || route.supervisions.length === 0) return;

      const matching = route.supervisions.filter(
        (sup) =>
          sup.on.includes(event.kind) &&
          !(sup.supervisor.hostId === identity.host_id && sup.supervisor.sessionId === sessionId),
      );
      if (matching.length === 0) return;

      const row = this.indexRow(sessionId);
      let metadata: SessionMetadata | null = null;
      if (row) {
        const parsed = sessionMetadataSchema.safeParse(JSON.parse(row.metadata_json));
        if (parsed.success) metadata = parsed.data;
      }
      const workerCompositeId = `${route.workerHostName}:${sessionId}`;
      const workerLabel = formatWorkerLabel(metadata, sessionId);

      await Promise.allSettled(
        matching.map(async (sup) => {
          const dedupKey = `${sup.id}:${event.eventKey}`;
          if (!this.claimSupervisionDispatch(dedupKey)) return;
          if (sup.once) {
            const consumed = await this.account().supervisionConsumeOnce(sup.id).catch(() => false);
            if (!consumed) return;
          }
          const text = formatSupervisionSignal({
            supervisionId: sup.id,
            event,
            workerCompositeId,
            workerLabel,
          });
          const origin = buildSupervisionOrigin({
            supervisionId: sup.id,
            event,
            workerCompositeId,
            metadata,
            sessionId,
          });
          const requestId = await supervisionRequestId(dedupKey);
          const targetHost = sup.supervisor.hostId === identity.host_id
            ? this
            : (this.ctx.exports.AxoHostDO.getByName(
                hostDOName(identity.account_id, sup.supervisor.hostId),
              ) as unknown as Pick<AxoHostDO, "deliverSupervisionSignal">);
          await targetHost.deliverSupervisionSignal({
            accountId: identity.account_id,
            supervisorSessionId: sup.supervisor.sessionId,
            requestId,
            text,
            delivery: sup.delivery,
            eventKind: event.kind,
            origin,
          });
        }),
      );
    } catch {
      // Fault-isolated: supervision delivery errors must never impact the worker.
    } finally {
      this.inFlightSupervisionEvents.delete(flightKey);
    }
  }

  /**
   * Internal RPC delivering an OTP `[Supervision: ...]` signal prompt to a supervisor agent on
   * this host (or queueing in KeystoneDB's durable inbox when this host is offline). Never throws.
   */
  async deliverSupervisionSignal(input: {
    accountId: string;
    supervisorSessionId: string;
    requestId: string;
    text: string;
    delivery: SupervisionDelivery;
    eventKind: SupervisionEvent;
    origin?: MessageOrigin;
  }): Promise<{ outcome: "delivered" | "queued" | "offline" | "error" }> {
    try {
      const identity = this.identity();
      if (!identity || identity.account_id !== input.accountId) {
        return { outcome: "offline" };
      }
      if (this.branches.blocked(input.supervisorSessionId)) {
        return { outcome: "error" };
      }
      const row = this.indexRow(input.supervisorSessionId);
      if (row && this.clientSession(row).metadata.archived) {
        return { outcome: "error" };
      }

      const active = this.active(identity.host_id);
      const online = this.isCloud() || Boolean(active?.route.ready && active.route.generation);
      if (online) {
        const call = await this.mcpCall({
          accountId: input.accountId,
          clientId: SUPERVISION_NOTIFY_CLIENT_ID,
          access: "all",
          ...(input.origin ? { origin: input.origin } : {}),
          frame: {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "agents_prompt",
              arguments: {
                agentId: input.supervisorSessionId,
                requestId: input.requestId,
                text: input.text,
                delivery: input.delivery,
              },
            },
          },
          deadlineMs: 15_000,
        });
        if (!("error" in call)) {
          const raw = isPlainObject(call.result) && isPlainObject(call.result.response) ? call.result.response : null;
          const toolResult = raw && isPlainObject(raw.result) ? raw.result : null;
          const outcome = toolResult && toolResult.isError !== true ? "delivered" : "error";
          recordApiEvent({ event: "supervision_signal", kind: input.eventKind, outcome });
          return { outcome };
        }
        if (call.error.code !== -32005 && call.error.code !== -32002) {
          recordApiEvent({ event: "supervision_signal", kind: input.eventKind, outcome: "error" });
          return { outcome: "error" };
        }
      }

      if (hasKeystone(this.env)) {
        const queued = await enqueueOfflinePrompt(this.env, {
          accountId: input.accountId,
          hostId: identity.host_id,
          clientId: SUPERVISION_NOTIFY_CLIENT_ID,
          access: "all",
          agentId: input.supervisorSessionId,
          requestId: input.requestId,
          text: input.text,
          delivery: input.delivery,
          ...(input.origin ? { origin: input.origin } : {}),
        });
        const outcome = queued.ok ? "queued" : "error";
        recordApiEvent({ event: "supervision_signal", kind: input.eventKind, outcome });
        return { outcome };
      }

      recordApiEvent({ event: "supervision_signal", kind: input.eventKind, outcome: "offline" });
      return { outcome: "offline" };
    } catch {
      recordApiEvent({ event: "supervision_signal", kind: input.eventKind, outcome: "error" });
      return { outcome: "error" };
    }
  }

  private hasWorkProgress(sessionId: string): boolean {
    const slots = this.progress.get(sessionId);
    if (!slots) return false;
    for (const slot of slots.keys()) {
      if (slot !== "question") return true;
    }
    return false;
  }

  private clearWorkProgress(sessionId: string): void {
    const slots = this.progress.get(sessionId);
    if (!slots) return;
    for (const slot of [...slots.keys()]) {
      if (slot === "question") continue;
      this.setProgress(sessionId, slot, null);
      this.queue({ kind: "progress", sessionId, slot, snapshot: null });
    }
  }

  private effectiveStatus(sessionId: string): SessionStatus | null {
    this.ensureActivityLoaded();
    const reported = this.statuses.get(sessionId) ?? null;
    if (reported === "unavailable" || reported === "needsAttention" || reported === "working") return reported;
    if (this.hasWorkProgress(sessionId) || this.activeTurns.has(sessionId) || (this.activeToolCalls.get(sessionId)?.size ?? 0) > 0) {
      return "working";
    }
    return reported;
  }

  /**
   * Tracks live tool-loop activity from newly committed transcript records so a dropped or delayed
   * ephemeral `status("working")` notification cannot leave clients thinking a running turn is ready.
   * Returns the latest live terminal assistant outcome in the batch, if any.
   */
  private noteCommittedActivity(sessionId: string, epoch: number, records: readonly ClientRecord[]): TerminalAssistantOutcome | null {
    const now = Date.now();
    let liveTerminal: TerminalAssistantOutcome | null = null;
    for (const record of records) {
      if (!record.line.includes('"message"')) continue;
      let parsed: unknown;
      try { parsed = JSON.parse(record.line); } catch { continue; }
      if (!parsed || typeof parsed !== "object") continue;
      const entry = parsed as { type?: unknown; message?: unknown };
      if (entry.type !== "message" || !entry.message || typeof entry.message !== "object") continue;
      const message = entry.message as Record<string, unknown>;
      const role = message.role;
      const ts = typeof message.timestamp === "number" ? message.timestamp : null;
      const isHistorical = ts !== null && ts >= REAL_TIMESTAMP_MIN_MS && now - ts > LIVE_TURN_RECORD_WINDOW_MS;
      if (role === "user") {
        this.activeToolCalls.delete(sessionId);
        if (!isHistorical) {
          this.lastLiveAssistant.delete(sessionId);
          liveTerminal = null;
          const reported = this.statuses.get(sessionId);
          if (reported === "starting" || reported === "working") this.workedSinceStart.add(sessionId);
        }
        continue;
      }
      if (role === "toolResult") {
        const callId = message.toolCallId;
        if (typeof callId === "string") {
          const open = this.activeToolCalls.get(sessionId);
          open?.delete(callId);
          if (open && open.size === 0) this.activeToolCalls.delete(sessionId);
        }
        if (!isHistorical) {
          this.activeTurns.add(sessionId);
          this.workedSinceStart.add(sessionId);
        }
        continue;
      }
      if (role === "assistant") {
        const stopReason = typeof message.stopReason === "string" ? message.stopReason : null;
        if (stopReason === "aborted" || stopReason === "error") {
          this.activeToolCalls.delete(sessionId);
          this.activeTurns.delete(sessionId);
          if (!isHistorical) {
            const errorMessage = typeof message.errorMessage === "string" && message.errorMessage.trim()
              ? message.errorMessage
              : null;
            const outcome: TerminalAssistantOutcome = {
              epoch,
              cursor: record.cursor,
              stopReason,
              errorMessage,
              snippet: extractAssistantTextSnippet(message),
            };
            this.lastLiveAssistant.set(sessionId, outcome);
            liveTerminal = outcome;
            const reported = this.statuses.get(sessionId);
            if (reported === "starting" || reported === "working") this.workedSinceStart.add(sessionId);
          }
          continue;
        }
        const callIds = toolCallIdsIn(message);
        if (callIds.length > 0 || stopReason === "toolUse") {
          if (!isHistorical) {
            this.activeTurns.add(sessionId);
            this.workedSinceStart.add(sessionId);
            if (callIds.length > 0) {
              const open = this.activeToolCalls.get(sessionId) ?? new Set<string>();
              for (const id of callIds) open.add(id);
              this.activeToolCalls.set(sessionId, open);
            }
          }
        } else {
          this.activeToolCalls.delete(sessionId);
          this.activeTurns.delete(sessionId);
          if (!isHistorical) {
            const outcome: TerminalAssistantOutcome = {
              epoch,
              cursor: record.cursor,
              stopReason,
              errorMessage: null,
              snippet: extractAssistantTextSnippet(message),
            };
            this.lastLiveAssistant.set(sessionId, outcome);
            liveTerminal = outcome;
            const reported = this.statuses.get(sessionId);
            if (reported === "starting" || reported === "working") this.workedSinceStart.add(sessionId);
          }
        }
      }
    }
    return liveTerminal;
  }

  /**
   * A slot's snapshot, or `null` for none. Held at once; saved at most every PROGRESS_SAVE_MS, as
   * a reply sends one every 200 ms and an object is only evicted after seconds without events.
   */
  private setProgress(sessionId: string, slot: string, snapshot: unknown): void {
    this.ensureActivityLoaded();
    const slots = this.progress.get(sessionId) ?? new Map<string, unknown>();
    if (snapshot === null) slots.delete(slot);
    else slots.set(slot, snapshot);
    if (slots.size) this.progress.set(sessionId, slots);
    else this.progress.delete(sessionId);
    const key = JSON.stringify([sessionId, slot]);
    if (snapshot === null && !this.savedProgressJson.has(key)) {
      this.unsavedProgress.delete(key);
      return;
    }
    this.unsavedProgress.set(key, [sessionId, slot]);
    this.progressSaveTimer ??= setTimeout(() => {
      this.progressSaveTimer = null;
      this.saveProgress();
    }, PROGRESS_SAVE_MS);
  }

  private saveProgress(): void {
    if (this.unsavedProgress.size === 0) return;
    const sql = this.ctx.storage.sql;
    const toWrite: Array<[string, string, string, string | null]> = [];
    for (const [key, [sessionId, slot]] of this.unsavedProgress.entries()) {
      const snapshot = this.progress.get(sessionId)?.get(slot);
      const json = snapshot === undefined ? null : JSON.stringify(snapshot);
      const stored = json === null || json.length > MAX_SAVED_SNAPSHOT_CHARS ? null : json;
      const previous = this.savedProgressJson.get(key) ?? null;
      if (stored === previous) continue;
      toWrite.push([key, sessionId, slot, stored]);
    }
    this.unsavedProgress.clear();
    if (toWrite.length === 0) return;
    this.ctx.storage.transactionSync(() => {
      for (const [key, sessionId, slot, stored] of toWrite) {
        if (stored === null) {
          // Gone, or too big for a row: an eviction then forgets it, and the next update brings it back.
          sql.exec("DELETE FROM progress_slots WHERE session_id = ? AND slot = ?", sessionId, slot);
          this.savedProgressJson.delete(key);
        } else {
          sql.exec(`INSERT INTO progress_slots (session_id, slot, snapshot_json) VALUES (?, ?, ?)
            ON CONFLICT(session_id, slot) DO UPDATE SET snapshot_json = excluded.snapshot_json`, sessionId, slot, stored);
          this.savedProgressJson.set(key, stored);
        }
      }
    });
  }

  // ─── What the Mac asks (RFD0029) ───────────────────────────────────────────

  /**
   * What the Mac is asking now, oldest first. One past its expiry is dropped: the Mac gives it up
   * then, and its `resolved` may have been lost with a socket.
   */
  private cloudElicitation(args: Record<string, unknown>) {
    const sessionId = sessionIdSchema.parse(args.sessionId);
    if (this.assistantSessionState(sessionId) !== "active") throw new Error("Unknown or archived cloud session");
    return this.cloudQuestions!.create(args, sessionId);
  }

  private publishQuestion(question: Elicitation): boolean {
    const remembered = this.rememberElicitation(question);
    if (remembered === "rejected") return false;
    this.ctx.waitUntil(this.schedule());
    recordApiEvent({ event: "elicitation_requested", kind: question.kind });
    this.queue({ kind: "elicitationRequested", elicitation: question }, true);
    if (remembered === "added" && question.expiresAt > Date.now()) {
      this.cancelPendingAttentionTimer(question.sessionId);
      this.scheduleSupervisionSignal(question.sessionId, {
        kind: "blocked", eventKey: `elicitation:${question.sessionId}:${question.id}`,
        elicitationId: question.id, elicitationKind: question.kind,
        title: question.title ?? null, message: question.message,
      });
    }
    return true;
  }

  private settleQuestion(answer: ElicitationResolved | CloudElicitationAnswer): void {
    const pending = this.pendingElicitations().find(question => question.id === answer.id);
    if (pending && pending.sessionId !== answer.sessionId) return;
    const identity = this.identity();
    this.cancelPendingAttentionTimer(answer.sessionId);
    this.ctx.storage.transactionSync(() => {
      this.history.settled(answer);
      if (pending && identity) {
        this.ctx.storage.sql.exec("INSERT OR REPLACE INTO settled_requests (id, expires_at) VALUES (?, ?)", pending.id, Date.now() + 24 * 60 * 60_000);
        const route: PushRoute = { accountId: identity.account_id, hostId: identity.host_id,
          sessionId: pending.sessionId, requestId: pending.id, expiresAt: Date.now() + 24 * 60 * 60_000 };
        this.ctx.storage.sql.exec("INSERT OR IGNORE INTO resolution_push (id, route_json, next_at) VALUES (?, ?, ?)",
          pending.id, JSON.stringify(route), Date.now() + 1);
      }
      this.ctx.storage.sql.exec("DELETE FROM pending_elicitations WHERE id=?", answer.id);
      if (this.cachedElicitations) {
        this.cachedElicitations = this.cachedElicitations.filter(question => question.id !== answer.id);
      }
    });
    this.ctx.waitUntil(this.schedule());
    recordApiEvent({ event: "elicitation_resolved", outcome: answer.action });
    // Field values remain in authenticated history/tool results, never resolution broadcasts.
    this.queue({ kind: "elicitationResolved", resolved: { id: answer.id, sessionId: answer.sessionId, action: answer.action } }, true);
    this.ensureActivityLoaded();
    if (this.statuses.get(answer.sessionId) === "ready") this.queues.status(answer.sessionId, "ready");
  }

  private pendingElicitations(): Elicitation[] {
    const now = Date.now();
    if (this.cachedElicitations === null) {
      const sql = this.ctx.storage.sql;
      const rows = sql.exec<{ id: string; elicitation_json: string; expires_at: number }>(
        "SELECT id, elicitation_json, expires_at FROM pending_elicitations ORDER BY rowid").toArray();
      const active: Elicitation[] = [];
      let hasExpired = false;
      for (const row of rows) {
        if (row.expires_at <= now) {
          hasExpired = true;
          continue;
        }
        const parsed = elicitationSchema.safeParse(JSON.parse(row.elicitation_json));
        if (parsed.success) active.push(parsed.data);
      }
      if (hasExpired) sql.exec("DELETE FROM pending_elicitations WHERE expires_at <= ?", now);
      this.cachedElicitations = active;
      return active;
    }
    if (this.cachedElicitations.some(item => item.expiresAt <= now)) {
      this.ctx.storage.sql.exec("DELETE FROM pending_elicitations WHERE expires_at <= ?", now);
      this.cachedElicitations = this.cachedElicitations.filter(item => item.expiresAt > now);
    }
    return this.cachedElicitations;
  }

  /**
   * Keeps what the Mac asks; asked again (a new socket), it keeps its place. Returns `"added"`
   * for a brand-new elicitation, `"replayed"` for an identical replay, or `"rejected"` when settled/full.
   */
  private rememberElicitation(elicitation: Elicitation): "added" | "replayed" | "rejected" {
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM settled_requests WHERE expires_at<=?", Date.now());
    if (sql.exec("SELECT 1 FROM settled_requests WHERE id=?", elicitation.id).toArray().length) return "rejected";
    const pending = this.pendingElicitations();
    const existingIndex = pending.findIndex(item => item.id === elicitation.id);
    const known = existingIndex >= 0;
    if (known) {
      if (JSON.stringify(pending[existingIndex]) !== JSON.stringify(elicitation)) return "rejected";
    } else if (pending.length >= ELICITATION_LIMITS.pendingPerHost) {
      return "rejected";
    }
    this.ctx.storage.transactionSync(() => {
      sql.exec(`INSERT INTO pending_elicitations (id, elicitation_json, expires_at) VALUES (?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET elicitation_json = excluded.elicitation_json, expires_at = excluded.expires_at`,
        elicitation.id, JSON.stringify(elicitation), elicitation.expiresAt);
      this.history.asked(elicitation);
      // A replay updates pending state but never re-arms an already attempted request.
      sql.exec("INSERT OR IGNORE INTO request_push (id, next_at) VALUES (?, ?)", elicitation.id, Date.now() + 1);
    });
    if (!known) this.cachedElicitations = [...pending, elicitation];
    return known ? "replayed" : "added";
  }

  /** Generic routing data from current authoritative state; no question text crosses to APNs. */
  async pendingPush(requestId: string): Promise<PushRoute | null> {
    const identity = this.identity();
    if (!identity) return null;
    const account = this.ctx.exports.AxoAccountDirectory.getByName(identity.account_id);
    if (!await account.isPushHostActive(identity.host_id)) return null;
    const pending = this.pendingElicitations().find(value => value.id === requestId);
    if (!pending) return null;
    return { accountId: identity.account_id, hostId: identity.host_id, sessionId: pending.sessionId,
      requestId: pending.id, expiresAt: pending.expiresAt };
  }

  /** Only confirmations and complete, non-secret single-text-field requests support inline actions. */
  async notificationQuestion(requestId: string): Promise<{ elicitation: Elicitation; hostGeneration: string } | null> {
    if (!await this.pendingPush(requestId)) return null;
    const pending = this.pendingElicitations().find(value => value.id === requestId);
    const presence = this.presence();
    if (!pending || !presence.online || !presence.hostGeneration) return null;
    if (!(pending.kind === "confirm" && pending.input === undefined) && !notificationTextInput(pending)) return null;
    return { elicitation: pending, hostGeneration: presence.hostGeneration };
  }

  async answerNotification(input: unknown): Promise<HostCommandOutcome> {
    const parsed = z.strictObject({ requestId: z.uuid(), digest: z.string().regex(/^[a-f0-9]{64}$/),
      expiresAt: z.number().int().positive(), action: z.enum(["accept", "decline"]), device: deviceProofSchema.optional() }).safeParse(input);
    if (!parsed.success) return { error: { code: -32602, message: "Invalid notification answer" } };
    const current = await this.notificationQuestion(parsed.data.requestId);
    if (!current || current.elicitation.kind !== "confirm" || current.elicitation.input !== undefined
      || Array.from(current.elicitation.message).length > 240 || current.elicitation.expiresAt !== parsed.data.expiresAt
      || await questionDigest(current.elicitation.message) !== parsed.data.digest)
      return { error: { code: ELICITATION_ERRORS.notPending, message: "Request changed or is no longer pending" } };
    return this.resolveElicitation({ target: { hostId: this.identity()!.host_id, hostGeneration: current.hostGeneration },
      elicitationId: parsed.data.requestId, action: parsed.data.action, device: parsed.data.device });
  }

  async replyToNotification(input: unknown): Promise<HostCommandOutcome> {
    const parsed = z.strictObject({ requestId: z.uuid(), digest: z.string().regex(/^[a-f0-9]{64}$/),
      expiresAt: z.number().int().positive(), sealed: sealedSchema }).safeParse(input);
    if (!parsed.success) return { error: { code: -32602, message: "Invalid notification reply" } };
    const current = await this.notificationQuestion(parsed.data.requestId);
    const eligible = current && notificationTextInput(current.elicitation);
    if (!current || !eligible || current.elicitation.expiresAt !== parsed.data.expiresAt
      || await textInputDigest(eligible) !== parsed.data.digest)
      return { error: { code: ELICITATION_ERRORS.notPending, message: "Request changed or is no longer pending" } };
    return this.resolveElicitation({ target: { hostId: this.identity()!.host_id, hostGeneration: current.hostGeneration },
      elicitationId: parsed.data.requestId, action: "accept", sealed: parsed.data.sealed });
  }

  async branchRequest(request: BranchRequest) {
    return this.branches.request(request);
  }

  private branchHost(hostId: string): Pick<AxoHostDO, "copyBranch" | "branchesChanged"> {
    const self = this.identity()!;
    if (hostId === self.host_id) return this;
    return this.ctx.exports.AxoHostDO.getByName(hostDOName(self.account_id, hostId)) as unknown as Pick<AxoHostDO, "copyBranch" | "branchesChanged">;
  }

  /** Only called from the source HostDO, after checking both computers against the account. */
  async copyBranch(params: BranchCall): Promise<HostCommandOutcome> {
    const { hostId, hostGeneration } = params.target;
    if (hostId !== this.identity()?.host_id || this.presence().hostGeneration !== hostGeneration)
      return { error: { code: -32005, message: "Destination computer is offline or has reconnected." } };
    const outcome = await this.callHost({ method: "axo.remote.session.branch", params, deadlineMs: 60_000 });
    if ("result" in outcome) {
      const result = hostV1Results["axo.remote.session.branch"].safeParse(outcome.result);
      if (result.success && result.data.session.hostId === hostId) this.rememberCreation(result.data.session.sessionId);
    }
    return outcome;
  }

  private notifyBranches(entries: BranchEntry[]) {
    const groups = new Map<string, string[]>();
    for (const { hostId, sessionId } of entries) {
      const ids = groups.get(hostId) ?? [];
      ids.push(sessionId);
      groups.set(hostId, ids);
    }
    for (const [hostId, ids] of groups)
      this.ctx.waitUntil(this.branchHost(hostId).branchesChanged(ids).catch(() => {}));
  }

  async branchesChanged(ids: string[]) {
    for (const sessionId of ids) this.queue({ kind: "branches", sessionId });
  }

  private queueEligible(sessionId: string): boolean {
    const row = this.indexRow(sessionId);
    if (!row || row.missing) return false;
    const { metadata } = this.clientSession(row);
    return metadata.hasAgent && !metadata.archived;
  }

  async queueRequest(params: QueueRequest): Promise<HostCommandOutcome> {
    const parsed = queueRequestSchema.safeParse(params);
    if (!parsed.success || parsed.data.hostId !== this.identity()?.host_id || !this.indexRow(parsed.data.sessionId))
      return { error: { code: -32602, message: "Unknown session or invalid queue request" } };
    const request = parsed.data;
    if (request.op !== "list" && request.op !== "delete" && (this.branches.blocked(request.sessionId) || !this.queueEligible(request.sessionId)))
      return { error: { code: -32602, message: "This session is unavailable" } };
    return this.queues.request(request);
  }

  protected override nextWorkDeadline(): number | null {
    const deadline = this.ctx.storage.sql.exec<{ deadline: number | null }>(
      "SELECT MIN(next_at) AS deadline FROM (SELECT next_at FROM request_push UNION ALL SELECT next_at FROM resolution_push UNION ALL SELECT next_at FROM inbox_drain UNION ALL SELECT next_at FROM session_queues WHERE next_at IS NOT NULL)").one().deadline;
    // An admitted cloud turn keeps a durable wakeup even if this isolate disappears. The
    // constructor reconciles interrupted work on that wakeup; idle hosts never poll.
    const cloudDeadline = this.cloudRuntime?.hasWork() ? Date.now() + 30_000 : null;
    const timerDeadline = this.cloudRuntime?.nextTimerDeadline() ?? null;
    const deadlines = [deadline, cloudDeadline, timerDeadline].filter((value): value is number => value !== null);
    return deadlines.length === 0 ? null : Math.min(...deadlines);
  }

  protected override async runScheduledWork(): Promise<void> {
    this.queues.expire();
    if (this.cloudRuntime) {
      await this.cloudReady;
      await this.cloudRuntime.runDueTimers();
    }
    const sql = this.ctx.storage.sql;
    const resolutions = sql.exec<{ id: string; route_json: string; attempts: number }>(
      "SELECT id, route_json, attempts FROM resolution_push WHERE next_at<=? LIMIT 4", Date.now()).toArray();
    for (const work of resolutions) {
      const route = JSON.parse(work.route_json) as PushRoute;
      let next: number | null = null;
      if (route.expiresAt > Date.now() && work.attempts < 8) {
        try { next = await this.ctx.exports.AxoPushRegistry.getByName("sandbox-v1").resolve(route); }
        catch { next = Date.now() + 30_000; }
      }
      if (next === null || next >= route.expiresAt) sql.exec("DELETE FROM resolution_push WHERE id=?", work.id);
      else sql.exec("UPDATE resolution_push SET next_at=?, attempts=attempts+1 WHERE id=?", next, work.id);
    }
    sql.exec("DELETE FROM request_push WHERE id NOT IN (SELECT id FROM pending_elicitations WHERE expires_at>?)", Date.now());
    const due = sql.exec<{ id: string; attempts: number }>(
      "SELECT id, attempts FROM request_push WHERE next_at<=? LIMIT 4", Date.now()).toArray();
    for (const work of due) {
      const route = await this.pendingPush(work.id);
      let next: number | null = null;
      if (route && work.attempts < 8) {
        try { next = await this.ctx.exports.AxoPushRegistry.getByName("sandbox-v1").dispatch(route); }
        catch { next = Date.now() + 30_000; }
      }
      if (route && next !== null && next >= route.expiresAt) next = null;
      sql.exec("UPDATE request_push SET next_at=?, attempts=attempts+1 WHERE id=?", next, work.id);
    }
    const inboxDue = sql.exec<{ next_at: number }>(
      "SELECT next_at FROM inbox_drain WHERE singleton = 1 AND next_at <= ?", Date.now()).toArray();
    if (inboxDue.length > 0) {
      sql.exec("DELETE FROM inbox_drain WHERE singleton = 1 AND next_at <= ?", Date.now());
      await this.drainMcpInbox();
    }
  }

  // ─── Notices ───────────────────────────────────────────────────────────────

  private queueSession(sessionId: string): void {
    const row = this.indexRow(sessionId);
    if (row) this.queue({ kind: "session", session: this.clientSession(row) });
  }

  /** Gathers notices for `SYNC.noticeMs`, keeping the newest per key; `now` sends at once. */
  private queue(notice: HostNotice, now = false): void {
    const key = notice.kind === "presence" ? "presence"
      : notice.kind === "label" ? "label"
      : notice.kind === "elicitationRequested" ? `elicitation:${notice.elicitation.id}`
      : notice.kind === "elicitationResolved" ? `elicitation:${notice.resolved.id}`
      : notice.kind === "session" ? `session:${notice.session.sessionId}`
      : notice.kind === "branches" ? "branches:" + notice.sessionId
      : notice.kind === "queue" ? `queue:${notice.sessionId}`
      : notice.kind === "epoch" ? `epoch:${notice.sessionId}`
      : `progress:${notice.sessionId}:${notice.slot}`;
    this.notices.delete(key);
    this.notices.set(key, notice);
    if (now) {
      if (this.noticeTimer) clearTimeout(this.noticeTimer);
      this.noticeTimer = null;
      void this.flushNotices();
    } else if (!this.noticeTimer) {
      this.noticeTimer = setTimeout(() => {
        this.noticeTimer = null;
        void this.flushNotices();
      }, SYNC.noticeMs);
    }
  }

  private async flushNotices(): Promise<void> {
    const identity = this.identity();
    if (!identity || this.notices.size === 0) return;
    const notices = [...this.notices.values()];
    this.notices.clear();
    await deliverHostNoticeBatch(notices, {
      direct: batch => this.clients.deliver(batch),
      legacy: batch => this.deliverLegacyNotices(identity.host_id, batch),
      urgentFailure: () => recordApiEvent({ event: "client_notice_failed", protocol: 3 }),
    });
  }

  private ensureFollowersLoaded(): Map<string, number> {
    if (!this.cachedFollowers) {
      const sql = this.ctx.storage.sql;
      this.cachedFollowers = new Map();
      for (const row of sql.exec<{ client_do: string; behind: number }>("SELECT client_do, behind FROM followers").toArray()) {
        this.cachedFollowers.set(row.client_do, row.behind);
      }
      this.cachedWatchers = new Map();
      for (const row of sql.exec<{ client_do: string; session_id: string }>("SELECT client_do, session_id FROM watchers").toArray()) {
        let watched = this.cachedWatchers.get(row.client_do);
        if (!watched) {
          watched = new Set();
          this.cachedWatchers.set(row.client_do, watched);
        }
        watched.add(row.session_id);
      }
    }
    return this.cachedFollowers;
  }

  private async deliverLegacyNotices(hostId: string, notices: HostNotice[]): Promise<void> {
    const followers = this.ensureFollowersLoaded();
    if (followers.size === 0) return;
    const sql = this.ctx.storage.sql;
    const watching = this.cachedWatchers!;
    const now = Date.now();
    let sharedEverythingPrefix: HostNotice[] | null = null;
    let sent = 0;
    await Promise.all([...followers.entries()].map(async ([client_do, behind]) => {
      if (behind) {
        const failure = this.followerFailures.get(client_do);
        if (failure && now < failure.nextRetryAt) return;
      }
      const watches = watching.get(client_do) ?? new Set<string>();
      // Progress and epochs are for the ClientDOs with that Session open (RFD0031).
      let batch: HostNotice[];
      if (behind) {
        if (sharedEverythingPrefix === null) {
          const presence = this.presence();
          sharedEverythingPrefix = [
            { kind: "presence", online: presence.online, hostGeneration: presence.hostGeneration },
            ...this.allClientSessions().map((session): HostNotice => ({ kind: "session", session })),
            ...this.pendingElicitations().map((elicitation): HostNotice => ({ kind: "elicitationRequested", elicitation })),
          ];
        }
        batch = this.everything(watches, sharedEverythingPrefix);
        batch.push(...notices.filter((notice) => notice.kind === "elicitationResolved"
          || (notice.kind === "epoch" && watches.has(notice.sessionId))));
      } else {
        batch = notices.filter((notice) =>
          notice.kind !== "progress" && notice.kind !== "epoch" && notice.kind !== "queue" && notice.kind !== "branches" ? true : watches.has(notice.sessionId));
      }
      if (batch.length === 0) return;
      sent += 1;
      const client = this.client(client_do);
      // A fresh failure retries once at once; a behind follower retries once per backoff window so a
      // dead or oversized client cannot spin full-index broadcasts on every 75ms tick.
      const following = behind
        ? await client.notify(hostId, batch).catch(() => null)
        : await client.notify(hostId, batch).catch(() => client.notify(hostId, batch)).catch(() => null);
      if (following === false) {
        this.forgetFollower(client_do);
      } else if (following === null) {
        const count = (this.followerFailures.get(client_do)?.count ?? 0) + 1;
        if (count >= 6) {
          this.forgetFollower(client_do);
        } else {
          this.followerFailures.set(client_do, { count, nextRetryAt: Date.now() + Math.min(60_000, 2_000 * 2 ** (count - 1)) });
          if (!behind) {
            sql.exec("UPDATE followers SET behind = 1 WHERE client_do = ?", client_do);
            followers.set(client_do, 1);
          }
        }
      } else {
        this.followerFailures.delete(client_do);
        if (behind) {
          sql.exec("UPDATE followers SET behind = 0 WHERE client_do = ?", client_do);
          followers.set(client_do, 0);
        }
      }
    }));
    if (sent) recordApiEvent({ event: "notice_batch", subscribers: sent, notices: notices.length });
  }

  /** What a follower a notice failed to reach needs: the index, presence, and its Sessions' progress. */
  private everything(watches: Set<string>, sharedPrefix?: HostNotice[]): HostNotice[] {
    this.ensureActivityLoaded();
    const base = sharedPrefix
      ? [...sharedPrefix]
      : (() => {
          const presence = this.presence();
          return [
            { kind: "presence", online: presence.online, hostGeneration: presence.hostGeneration } as HostNotice,
            ...this.allClientSessions().map((session): HostNotice => ({ kind: "session", session })),
            ...this.pendingElicitations().map((elicitation): HostNotice => ({ kind: "elicitationRequested", elicitation })),
          ];
        })();
    if (watches.size === 0) return base;
    for (const sessionId of watches) {
      const revision = this.queues.revision(sessionId);
      if (revision !== undefined) base.push({ kind: "queue", sessionId, revision });
      const slots = this.progress.get(sessionId);
      if (slots) {
        for (const [slot, snapshot] of slots) base.push({ kind: "progress", sessionId, slot, snapshot });
      }
    }
    return base;
  }

  private forgetFollower(clientDO: string): void {
    const followers = this.ensureFollowersLoaded();
    const hadFollower = followers.delete(clientDO);
    const hadWatchers = this.cachedWatchers!.delete(clientDO);
    this.followerFailures.delete(clientDO);
    const sql = this.ctx.storage.sql;
    if (hadFollower) sql.exec("DELETE FROM followers WHERE client_do = ?", clientDO);
    if (hadWatchers) sql.exec("DELETE FROM watchers WHERE client_do = ?", clientDO);
  }

  // ─── Helpers ───────────────────────────────────────────────────────────────

  private allIndexRows(): IndexRow[] {
    if (!this.indexFullyLoaded) {
      this.rowCache.clear();
      for (const row of this.ctx.storage.sql.exec<IndexRow>("SELECT * FROM session_index").toArray()) {
        this.rowCache.set(row.session_id, row);
      }
      this.indexFullyLoaded = true;
    }
    const rows: IndexRow[] = [];
    for (const row of this.rowCache.values()) {
      if (row) rows.push(row);
    }
    return rows;
  }

  private allClientSessions(): ClientSession[] {
    this.agentMetadata.preloadAll();
    return this.allIndexRows().map((row) => this.clientSession(row));
  }

  private parseSessionMetadata(row: IndexRow): SessionMetadata {
    const cached = this.parsedMetaCache.get(row.session_id);
    if (cached && cached.json === row.metadata_json) return cached.metadata;
    const raw = JSON.parse(row.metadata_json) as unknown;
    let json = row.metadata_json;
    // The first cloud release could spread catalog-only thinkingLevels into pi.model. Repair
    // lazily on first read instead of scanning session_index on every cloud DO wake.
    if (this.isCloud() && isPlainObject(raw) && isPlainObject(raw.pi) && isPlainObject(raw.pi.model) && "thinkingLevels" in raw.pi.model) {
      delete raw.pi.model.thinkingLevels;
      const repaired = sessionMetadataSchema.parse(raw);
      json = JSON.stringify(repaired);
      const nextVersion = row.metadata_version + 1;
      this.ctx.storage.sql.exec(
        "UPDATE session_index SET metadata_json = ?, metadata_version = ? WHERE session_id = ?",
        json, nextVersion, row.session_id,
      );
      this.rowCache.set(row.session_id, { ...row, metadata_json: json, metadata_version: nextVersion });
      this.parsedMetaCache.set(row.session_id, { json, metadata: repaired });
      return repaired;
    }
    const parsed = sessionMetadataSchema.parse(raw);
    this.parsedMetaCache.set(row.session_id, { json, metadata: parsed });
    return parsed;
  }

  private clientSession(row: IndexRow): ClientSession {
    const { purpose: _purpose, statusText: _statusText, ...hostMetadata } = this.parseSessionMetadata(row);
    const metadata = { ...hostMetadata, ...this.agentMetadata.fields(row.session_id) };
    const statusChangedAt = row.status_changed_at ?? this.statusChangedAt.get(row.session_id);
    return {
      hostId: this.identity()!.host_id,
      sessionId: row.session_id,
      metadata: this.branches.archived(row.session_id) ? { ...metadata, archived: true, hasAgent: false } : row.missing ? { ...metadata, archived: true } : metadata,
      epoch: row.epoch,
      head: row.head,
      status: this.effectiveStatus(row.session_id),
      ...(statusChangedAt ? { statusChangedAt } : {}),
    };
  }

  private indexRow(sessionId: string): IndexRow | undefined {
    const cached = this.rowCache.get(sessionId);
    if (cached !== undefined) return cached ?? undefined;
    if (this.indexFullyLoaded) return undefined;
    const row = this.ctx.storage.sql.exec<IndexRow>("SELECT * FROM session_index WHERE session_id = ?", sessionId).toArray()[0];
    this.rowCache.set(sessionId, row ?? null);
    return row;
  }

  private ready(peer: Peer): boolean {
    try {
      return Boolean(this.admittedDaemon(peer).ready);
    } catch {
      return false;
    }
  }

  private identity(): { account_id: string; host_id: string } | undefined {
    if (this.cachedIdentity === undefined) {
      this.cachedIdentity = this.ctx.storage.sql.exec<{ account_id: string; host_id: string }>(
        "SELECT account_id, host_id FROM host_identity WHERE singleton = 1").toArray()[0] ?? null;
    }
    return this.cachedIdentity ?? undefined;
  }

  /** Binds this object to (account, host) on first use; false if it belongs to another. */
  private bind(accountId: string, hostId: string): boolean {
    const identity = this.identity();
    if (!identity) {
      this.ctx.storage.sql.exec("INSERT INTO host_identity (singleton, account_id, host_id) VALUES (1, ?, ?)", accountId, hostId);
      this.cachedIdentity = { account_id: accountId, host_id: hostId };
      return true;
    }
    return identity.account_id === accountId && identity.host_id === hostId;
  }

  private binding(sessionId: string): SessionBinding {
    const identity = this.identity()!;
    return { accountId: identity.account_id, hostId: identity.host_id, sessionId };
  }

  private session(sessionId: string) {
    const { accountId, hostId } = this.binding(sessionId);
    return this.ctx.exports.AxoSessionDO.getByName(sessionDOName(accountId, hostId, sessionId));
  }

  protected override account(): AccountStub {
    return this.ctx.exports.AxoAccountDirectory.getByName(this.identity()!.account_id) as unknown as AccountStub;
  }

  private client(name: string): ClientStub {
    return this.ctx.exports.AxoClientDO.getByName(name) as unknown as ClientStub;
  }
}

/**
 * The records an append committed, as clients see them: the last `added` of the batch, which end
 * at `count`. The SessionDO checked each one's line, id and hash before it committed them.
 */
export function committedRecords(params: { records: Array<{ id: string | null; line: string; hash: string }> }, count: number, added: number): ClientRecord[] {
  return params.records.slice(params.records.length - added).map((record, index) => ({
    cursor: count - added + index + 1, id: record.id, format: PI3_FORMAT, line: record.line, hash: record.hash,
  }));
}

/** A verified index row as the handshake's answer; axod ignores `heads`, which the index doesn't keep. */
function indexState(row: IndexRow): CloudSessionState {
  if (row.epoch === null || row.chain === null) return { sessionId: row.session_id, state: "unknown" };
  return {
    sessionId: row.session_id, state: "known", epoch: row.epoch, count: row.head, chain: row.chain, heads: [],
    ...(row.stored === null ? {} : { stored: Math.min(row.stored, row.head) }),
  };
}

function outcomeKind(error: { code: number; message: string }): "error" | "disconnected" | "timeout" {
  if (error.code !== -32004) return "error";
  return error.message.startsWith("No answer") ? "timeout" : "disconnected";
}

function isWorkingStatus(status: SessionStatus | null): boolean {
  return status === "working" || status === "starting";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toolCallIdsIn(message: Record<string, unknown>): string[] {
  const ids: string[] = [];
  if (Array.isArray(message.content)) {
    for (const block of message.content) {
      if (!isPlainObject(block) || block.type !== "toolCall") continue;
      const id = typeof block.id === "string" ? block.id : typeof block.callId === "string" ? block.callId : null;
      if (id) ids.push(id);
    }
  }
  if (Array.isArray(message.toolCalls)) {
    for (const call of message.toolCalls) {
      if (!isPlainObject(call)) continue;
      const id = typeof call.id === "string" ? call.id : typeof call.callId === "string" ? call.callId : null;
      if (id) ids.push(id);
    }
  }
  return ids;
}

/** Extracts a newly created local sessionId from a successful `axo.remote.mcp` tool reply. */
function extractMcpCreatedSessionId(frame: unknown, result: unknown): string | null {
  if (!isPlainObject(frame) || frame.method !== "tools/call" || !isPlainObject(frame.params)) return null;
  const toolName = frame.params.name;
  if (toolName !== "agents_create" && toolName !== "sessions_create" && toolName !== "sessions_fork") return null;
  if (!isPlainObject(result) || !isPlainObject(result.response)) return null;
  const resp = result.response;
  if (!isPlainObject(resp.result) || resp.result.isError === true) return null;
  const sc = resp.result.structuredContent;
  if (!isPlainObject(sc)) return null;
  let candidate: unknown;
  if (toolName === "agents_create" && isPlainObject(sc.agent)) {
    candidate = typeof sc.agent.sessionId === "string" ? sc.agent.sessionId : sc.agent.id;
  } else if (isPlainObject(sc.session)) {
    candidate = typeof sc.session.id === "string" ? sc.session.id : sc.session.sessionId;
  }
  const parsed = sessionIdSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}
