import type { SessionContext, SessionContextRequest, SessionContextSnapshot } from "@axo/protocol";
import { SessionContexts } from "../session-context";
import type { BranchEntry } from "@axo/protocol";
import { CloudProviders, type ResolvedCloudProvider } from "../cloud-providers";
import { cloudProviderIdSchema, type CloudProviderId, type CloudProviderRequest, type CloudProviderResult, type CloudProviderTarget } from "@axo/protocol";
import { AssistantStore, type AssistantOutcome } from "../assistant-store";
import { cloudHostId, CLOUD_HOST_KIND, CLOUD_HOST_LABEL } from "../cloud-host";
import { ASSISTANT_SESSION_PENDING, type AssistantRequest } from "@axo/protocol";
import { BranchStore, sameSession, type BranchCommit, type BranchIntent, type Reference } from "../branch-store";
import { ProjectStore, type ProjectDefaultsOutcome, type ProjectOutcome } from "../project-store";
import {
  SupervisionStore,
  type StoredSupervision,
  type SupervisionListFilter,
  type SupervisionRemoveInput,
  type SupervisionUpsertInput,
  type SupervisionUpsertOutcome,
} from "../supervision-store";
import {
  PROJECT_CONFLICT,
  PROJECT_SESSION_PENDING,
  type ProjectDefaults,
  type ProjectDefaultsPatch,
  type ProjectDefaultsRequest,
  type ProjectRequest,
  type ProjectUsageRequest,
  type SessionUsage,
} from "@axo/protocol";
import { sessionDOName, type SessionBinding } from "../session-store";
import { sharedPrefixes, usageKey, type ProjectUsageOutcome } from "../project-usage";
import { DurableObject } from "cloudflare:workers";
import { addColumns, migrate, type SchemaStep } from "../schema";
import { accountAssets } from "../assets/store";
import { signInSchema, type SignIn } from "./sign-in-lease";
import { Keyring, type KeyEnvironment } from "./keys";
import { AccountShares, type Publication } from "./account-shares";
import { LIMITS, type SharedSnapshot, type SharePublishResult, type ClientHost } from "@axo/protocol";
import { hostModelSchema, hostRegisterSchema, hostSnapshotSchema, sessionIdSchema, type HostModel, type HostSnapshot } from "@axo/protocol/v1";
import { constantTimeEqual } from "./crypto";
import { hostDOName } from "../host-do-name";
import { AccountApps, serviceName, type CallOutcome, type AppsCall } from "../apps/account";
import type {
  CallRecord,
  McpfsServersResponse,
  McpfsStatus,
  McpfsUiResourcesResponse,
  McpfsUiToolCallRequest,
  McpfsUiToolsResponse,
  MessageOrigin,
} from "@axo/protocol";
import { CallLog, type ChainCheck } from "../audit/call-log";
import { retireLegacyAppTables } from "./retire-legacy-apps";
import {
  createModelTokenTables,
  ModelTokenStore,
  type ModelGatewayAuditEntry,
  type ModelGatewayLeaseOutcome,
  type ModelGatewayRateLimits,
  type ModelTokenCreateOutcome,
  type ModelTokenVerifyOutcome,
} from "./model-tokens";
import type { ModelTokenMetadata } from "@axo/protocol";
import {
  McpfsConnection,
  type McpfsCallRequest,
  type McpfsCallUiToolOutcome,
  type McpfsOpenedFlow,
  type McpfsReadUiResourceOutcome,
  type McpfsSearchQuery,
  type McpfsSearchResult,
  type McpfsToolCallDetailedResult,
} from "../mcpfs/connection";
import {
  formatWireSubscription,
  MCPFS_EVENTS_NOTIFY_CLIENT_ID,
  mcpfsEventsListInputSchema,
  mcpfsEventsSubscribeInputSchema,
  mcpfsEventsUnsubscribeInputSchema,
  type McpfsCatchUpResult,
  type McpfsEventWake,
  type McpfsEventWakeOutcome,
  type McpfsWebhookHeaders,
  type McpfsWebhookResult,
  type McpfsWebhookStatus,
  type McpfsWebhookSummary,
  type WireMcpfsEventSubscription,
} from "../mcpfs/events";
import { enqueueOfflinePrompt, hasKeystone, type KeystoneEnv } from "../mcp/inbox";

import type { AccountProfile } from "./account-access";
type PairingRow = {
  pairing_id: string;
  code_verifier: string;
  expires_at: number;
  consumed_host_id: string | null;
  consumed_host_generation: string | null;
  consumed_credential_id: string | null;
  consumed_credential_verifier: string | null;
};
type AccountHostRow = {
  host_id: string;
  host_generation: string;
  credential_id: string;
  credential_verifier: string;
  /** What the Mac reports, on every connect. */
  label: string;
  /** What a person named it; shown instead of `label` when set. */
  name: string | null;
  host_kind: string;
  /** What kind of Mac it reports itself to be (`HostModel`), as JSON; null until it says. */
  model_json: string | null;
  capabilities_json: string | null;
  linked_at: number;
  last_seen_at: number;
  revoked_at: number | null;
};
const MAX_SESSIONS = 20;
const MAX_PENDING_LOGIN_CODES = 10;
type HostStub = {
  initializeCloud(accountId: string): Promise<void>;
  flushContexts(generation: string): Promise<void>;
  assistantSessionState(sessionId: string): Promise<"active" | "archived" | "unavailable" | "unknown">;
  supervisionAgentState(sessionId: string): Promise<"active" | "archived" | "unknown">;
  hasProjectSessions(ids: string[], promoting: boolean): Promise<boolean>;
  disconnect(): Promise<void>;
  renamed(label: string): Promise<void>;
  presenceOf(): Promise<{ online: boolean; hostGeneration: string | null }>;
  callHost(request: { method: string; params: unknown; deadlineMs: number }): Promise<CallOutcome>;
  mcpCall(input: {
    accountId: string;
    clientId: string;
    frame: unknown;
    deadlineMs: number;
    access?: "all" | "owned";
    origin?: MessageOrigin;
  }): Promise<CallOutcome>;
};
type ClientStub = {
  hostsChanged(): Promise<boolean>;
  projectsChanged(revision: number): Promise<void>;
  projectDefaultsChanged(defaults: ProjectDefaults): Promise<void>;
  assistantChanged(): Promise<void>;
};

/** What kind of Mac it said it is, if it has said and it still reads as one. */
function modelOf(row: AccountHostRow): { model?: HostModel } {
  if (row.model_json === null) return {};
  const model = hostModelSchema.safeParse(JSON.parse(row.model_json));
  return model.success ? { model: model.data } : {};
}

/** A Mac is shown by the name a person gave it, or else by what it reports. */
function shownLabel(row: AccountHostRow): string {
  return row.name ?? row.label;
}

export type PairingCreationStatus = "created" | "collision" | "limited";
export type PairingRedemption =
  | { status: "invalid" }
  | { status: "linked"; hostId: string; hostGeneration: string; credentialId: string; linkedAt: number };
export type PairingRedemptionInput = {
  codeVerifier: string;
  pairingId: string;
  hostId: string;
  hostGeneration: string;
  credentialId: string;
  credentialVerifier: string;
  label: string;
  hostKind: string;
  now: number;
};

export type WorkerSupervisionsRoute = {
  workerHostName: string;
  workerHostLabel: string;
  supervisions: StoredSupervision[];
};

/**
 * One account's state: sign-ins, pairing and its hosts. Each host's socket, presence and
 * Sessions live in that host's HostDO (RFD0018), which reaches this object by RPC.
 */
const ACCOUNT_SCHEMA: readonly SchemaStep[] = [
  (sql) => {
    sql.exec(`CREATE TABLE IF NOT EXISTS account (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), account_id TEXT NOT NULL UNIQUE
    )`);
    sql.exec(`CREATE TABLE IF NOT EXISTS profile (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), email TEXT, name TEXT
    )`);
    sql.exec(`CREATE TABLE IF NOT EXISTS sessions (
      digest TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('web', 'native')),
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
    )`);
    sql.exec(`CREATE TABLE IF NOT EXISTS login_codes (
      digest TEXT PRIMARY KEY, challenge TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
    )`);
    sql.exec(`CREATE TABLE IF NOT EXISTS pairing_issuance (created_at INTEGER NOT NULL)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS pairings (
      pairing_id TEXT PRIMARY KEY, code_verifier TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL, consumed_host_id TEXT, consumed_host_generation TEXT,
      consumed_credential_id TEXT, consumed_credential_verifier TEXT
    )`);
    sql.exec(`CREATE TABLE IF NOT EXISTS account_hosts (
      host_id TEXT PRIMARY KEY, host_generation TEXT NOT NULL, credential_id TEXT NOT NULL UNIQUE,
      credential_verifier TEXT NOT NULL, label TEXT NOT NULL, host_kind TEXT NOT NULL, capabilities_json TEXT,
      linked_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, revoked_at INTEGER
    )`);
    // The ClientDOs listing this account's hosts, told when a host is paired or revoked (RFD0031).
    sql.exec("CREATE TABLE IF NOT EXISTS client_followers (client_do TEXT PRIMARY KEY)");
    addColumns(sql, "account_hosts", { capabilities_json: "TEXT", name: "TEXT", model_json: "TEXT" });
    addColumns(sql, "sessions", { scope: "TEXT" });
    // Each host's Session index moved to its HostDO (RFD0018), and the relay tables with it.
    for (const table of ["host_sessions_v1", "host_sessions_v2", "groups", "pending", "route", "fragments_in", "fragments_discarded", "outbox"])
      sql.exec(`DROP TABLE IF EXISTS ${table}`);
  },
  (sql) => {
    createModelTokenTables(sql);
  },
];

export class AxoAccountManager extends DurableObject<Env> {
  private readonly shares: AccountShares;
  private readonly branches: BranchStore;
  private readonly projects: ProjectStore;
  private readonly supervisions: SupervisionStore;
  private readonly contexts: SessionContexts;
  private readonly assistant: AssistantStore;
  private readonly modelTokens: ModelTokenStore;

  sessionContextRequest(request: SessionContextRequest, signIn: SignIn): SessionContextSnapshot | null {
    if (signIn.kind !== "session" || this.verifySession([signIn.digest], Date.now())?.scope !== null
      || !this.activeHost(request.hostId)) return null;
    return this.contexts.inspect(request);
  }

  // Internal directory calls. A host asks about its own target, never supplies a role.
  contextForHost(ref: Reference, generation: string): SessionContext | null {
    return this.activeHost(ref.hostId)?.host_generation === generation ? this.contexts.current(ref) : null;
  }

  confirmContext(ref: SessionContextRequest, generation: string, revision: number): boolean {
    return this.activeHost(ref.hostId)?.host_generation === generation && this.contexts.confirm(ref, revision);
  }

  contextsReady(hostId: string, generation: string) {
    if (this.activeHost(hostId)?.host_generation === generation) this.contexts.ready(hostId, generation);
  }

  pendingContexts(hostId: string, generation: string, after: number) {
    return this.activeHost(hostId)?.host_generation === generation ? this.contexts.pending(hostId, after) : [];
  }

  // ─── Managed-Agents OTP Supervision ────────────────────────────────────────

  supervisionsUpsert(input: SupervisionUpsertInput): SupervisionUpsertOutcome {
    if (!this.activeHost(input.supervisor.hostId) || !this.activeHost(input.worker.hostId)) {
      return { ok: false, code: "unsupported", message: "Host is not linked to this account." };
    }
    return this.supervisions.upsert(input);
  }

  supervisionsRemove(input: SupervisionRemoveInput): { removed: boolean; supervisionId?: string } {
    return this.supervisions.remove(input);
  }

  supervisionsList(filter?: SupervisionListFilter): StoredSupervision[] {
    return this.supervisions.list(filter).filter(
      (sup) => Boolean(this.activeHost(sup.supervisor.hostId) && this.activeHost(sup.worker.hostId)),
    );
  }

  supervisionsForWorker(worker: Reference): WorkerSupervisionsRoute | null {
    if (!this.activeHost(worker.hostId)) return null;
    const activeSupervisions = this.supervisions.forWorker(worker).filter(
      (sup) =>
        Boolean(this.activeHost(sup.supervisor.hostId)) &&
        !(sup.supervisor.hostId === worker.hostId && sup.supervisor.sessionId === worker.sessionId),
    );
    if (activeSupervisions.length === 0) return null;

    // Match deterministic slug naming used by `listResolvedHosts` in managed-agents-mcp.ts.
    const rows = this.ctx.storage.sql.exec<AccountHostRow>(
      "SELECT * FROM account_hosts WHERE revoked_at IS NULL ORDER BY host_id LIMIT ?", LIMITS.machines,
    ).toArray();
    const taken = new Set<string>(["self"]);
    let workerHostName: string | null = null;
    let workerHostLabel = worker.hostId;
    for (const row of rows) {
      const label = shownLabel(row);
      const base = serviceName(label);
      let name = base;
      for (let n = 2; taken.has(name); n++) name = `${base}_${n}`;
      taken.add(name);
      if (row.host_id === worker.hostId) {
        workerHostName = name;
        workerHostLabel = label;
        break;
      }
    }
    if (!workerHostName) return null;
    return { workerHostName, workerHostLabel, supervisions: activeSupervisions };
  }

  supervisionConsumeOnce(supervisionId: string): boolean {
    return this.supervisions.consumeOnce(supervisionId);
  }

  supervisionsRemoveAgent(ref: Reference): number {
    return this.supervisions.removeAgent(ref);
  }

  private refreshContexts(refs: Reference[], projectId?: string) {
    for (const { hostId, generation } of this.contexts.invalidate(refs, projectId)) {
      this.ctx.waitUntil(this.hostDO(hostId)!.flushContexts(generation).catch(() => undefined));
    }
  }

  private refreshAllProjectContexts() {
    for (const { hostId, generation } of this.contexts.invalidateAllProjects()) {
      this.ctx.waitUntil(this.hostDO(hostId)!.flushContexts(generation).catch(() => undefined));
    }
  }

  async assistantRequest(request: AssistantRequest, signIn: SignIn): Promise<AssistantOutcome> {
    const invalid = { error: { code: -32602, message: "Choose an active session outside any project." } };
    const person = () => signIn.kind === "session" && this.verifySession([signIn.digest], Date.now())?.scope === null;
    if (!person()) return invalid;
    const cloudId = await this.ensureCloudHost();
    if (!person()) return invalid;
    if (request.op === "bind") {
      if (request.hostId !== cloudId || !this.activeHost(request.hostId)) return invalid;
      const state = await this.hostDO(request.hostId)!.assistantSessionState(request.sessionId);
      if (!person() || !this.activeHost(request.hostId) || this.projects.hasSession(request)) return invalid;
      // A lost bind reply may be retried after the host evicted its recent-create cache.
      // An already confirmed binding survives until an explicit archive or revocation.
      const prior = this.assistant.current();
      if (state !== "archived" && prior && sameSession(prior, request)) return { result: { session: prior, claimed: false } };
      if (state === "unknown")
        return { error: { code: ASSISTANT_SESSION_PENDING, message: "Waiting for the assistant session to sync." } };
      if (state !== "active") return invalid;
      const outcome = this.assistant.bind(request);
      if ("result" in outcome) {
        this.assistantChanged();
        this.refreshContexts([request]);
      }
      return outcome;
    }
    const previous = this.assistant.current();
    // Move the shortcut, not the conversation. The old host's transcript/index are untouched.
    if (previous && previous.hostId !== cloudId && request.op !== "release" && this.assistant.forget(previous)) {
      this.assistantChanged();
      this.refreshContexts([previous]);
    }
    const current = this.assistant.current();
    if (current && request.op !== "release") {
      // A missing index row or a dropped connection does not retire the assistant.
      // A branch replacement may have changed the reference while this read was in flight.
      const state = await this.hostDO(current.hostId)!.assistantSessionState(current.sessionId);
      if (!person()) return invalid;
      if (state === "archived" && this.assistant.forget(current)) {
        this.assistantChanged();
        this.refreshContexts([current]);
      }
    }
    return this.assistant.resolve(request);
  }

  coordinatorProject(ref: Reference): { projectId: string; projectName: string } | null {
    return this.projects.coordinatorProject(ref);
  }

  projectDefaultsGet(): ProjectDefaults {
    return this.projects.defaults();
  }

  projectDefaultsUpdate(patch: ProjectDefaultsPatch): ProjectDefaults {
    const before = this.projects.defaults();
    const next = this.projects.updateDefaults(patch);
    if (before.maximizeParallelism !== next.maximizeParallelism || before.instructions !== next.instructions) {
      this.refreshAllProjectContexts();
    }
    this.projectDefaultsChanged(next);
    return next;
  }

  projectDefaultsRequest(request: ProjectDefaultsRequest, signIn: SignIn): ProjectDefaultsOutcome {
    if (signIn.kind !== "session" || this.verifySession([signIn.digest], Date.now())?.scope !== null) {
      return { error: { code: -32602, message: "Invalid project defaults request." } };
    }
    if (request.op === "get") return { result: this.projectDefaultsGet() };
    const { op: _op, ...patch } = request;
    return { result: this.projectDefaultsUpdate(patch) };
  }

  async projectRequest(request: ProjectRequest, signIn: SignIn): Promise<ProjectOutcome> {
    return this.projectRequestAuthorized(request, () => signIn.kind === "session" && this.confirmSignIn(signIn, Date.now()));
  }

  private async projectRequestAuthorized(request: ProjectRequest, authorized: () => boolean): Promise<ProjectOutcome> {
    const invalid = { error: { code: -32602, message: "Invalid project request." } };
    if (!authorized()) return invalid;
    if (request.op === "list") return { result: this.projects.list() };
    if ("sessions" in request && request.sessions.length) {
      // Check each actual host index once, including offline hosts. A UUID alone is
      // neither proof that a session exists nor proof that the account owns it.
      const groups = new Map<string, string[]>();
      for (const { hostId, sessionId } of request.sessions) {
        if (!groups.has(hostId)) {
          if (!this.activeHost(hostId)) return invalid;
          groups.set(hostId, []);
        }
        groups.get(hostId)!.push(sessionId);
      }
      const indexed = await Promise.all(Array.from(groups, ([id, ids]) => this.hostDO(id)!.hasProjectSessions(ids, request.op === "promote")));
      if (![...groups.keys()].every(id => this.activeHost(id)) || !authorized()) return invalid;
      const assistant = this.assistant.current();
      if (assistant && request.sessions.some(ref => sameSession(ref, assistant)))
        return { error: { code: -32602, message: "The account assistant cannot join a project." } };
      if (request.op === "promote" && !indexed.every(Boolean))
        return { error: { code: -32602, message: "Choose an available session in this project." } };
      if (!indexed.every(Boolean)) return { error: { code: PROJECT_SESSION_PENDING, message: "Session not found. Wait for it to sync and try again." } };
    }
    // A promotion changes only two roles, even for a project with thousands of sessions.
    const former = request.op === "promote" ? this.projects.coordinator(request.id) : undefined;
    const result = this.projects.change(request);
    if ("result" in result) {
      this.projectsChanged(result.result.revision);
      if (request.op === "promote" && former) {
        this.refreshContexts([...request.sessions, { hostId: former.host_id, sessionId: former.session_id }]);
      } else if (request.op === "update" &&
        (request.name !== undefined || request.instructions !== undefined || request.archived !== undefined)) {
        this.refreshContexts([], request.id);
      } else if ("sessions" in request) {
        this.refreshContexts(request.sessions);
      }
    }
    return result;
  }

  /** Only the signed-in account can resolve project members to their transcript stores. */
  async projectUsage(request: ProjectUsageRequest, signIn: SignIn): Promise<ProjectUsageOutcome> {
    return this.projectUsageAuthorized(request, () => signIn.kind === "session" && this.confirmSignIn(signIn, Date.now()));
  }

  private async projectUsageAuthorized(request: ProjectUsageRequest, authorized: () => boolean): Promise<ProjectUsageOutcome> {
    const invalid = { error: { code: -32602, message: "Project usage unavailable." } };
    const changed = { error: { code: PROJECT_CONFLICT, message: "Project changed. Refresh usage." } };
    const accountId = this.accountId();
    const { id, revision, sessions } = request;
    if (!accountId || !authorized()) return invalid;
    if (this.projects.revision() !== revision) return changed;
    const members = this.projects.membersWithin(id, sessions);
    if (!sessions.every(ref => this.activeHost(ref.hostId) && members.has(usageKey(ref)))) return invalid;

    const offsets = new Map<string, number>();
    for (const ref of sessions) {
      if (offsets.has(usageKey(ref))) continue;
      const { entries } = this.branches.list(ref);
      if (!entries.length) continue;
      const family = this.projects.membersWithin(id, entries);
      const shared = sharedPrefixes(entries, entry => family.has(usageKey(entry)));
      for (const entry of entries) offsets.set(usageKey(entry), shared.get(usageKey(entry)) ?? 0);
    }
    const rows = await Promise.all(sessions.map(async ref => {
      const inherited = offsets.get(usageKey(ref)) ?? 0;
      const name = sessionDOName(accountId, ref.hostId, ref.sessionId);
      const store = this.ctx.exports.AxoSessionDO.getByName(name) as unknown as {
        usage(binding: SessionBinding, after: number): Promise<SessionUsage | null>;
      };
      const usage = await store.usage({ accountId, ...ref }, inherited).catch(() => null);
      return { ...ref, inherited, usage };
    }));
    // A move, a removed host or a revoked sign-in can race the batch.
    if (!authorized() || !sessions.every(ref => this.activeHost(ref.hostId))) return invalid;
    if (this.projects.revision() !== revision) return changed;
    return { result: { revision, rows } };
  }

  private assistantChanged(): void {
    this.notifyClients(client => client.assistantChanged());
  }

  private projectsChanged(revision: number): void {
    this.notifyClients(client => client.projectsChanged(revision));
  }

  private projectDefaultsChanged(defaults: ProjectDefaults): void {
    this.notifyClients(client => client.projectDefaultsChanged(defaults));
  }

  private notifyClients(notify: (client: ClientStub) => Promise<void>): void {
    const followers = this.ctx.storage.sql.exec<{ client_do: string }>("SELECT client_do FROM client_followers").toArray();
    this.ctx.waitUntil(Promise.all(followers.map(async ({ client_do }) => {
      const client = this.ctx.exports.AxoClientDO.getByName(client_do) as unknown as ClientStub;
      await notify(client).catch(() => notify(client)).catch(() => undefined);
    })));
  }

  async branchList(target: Reference) { return this.branches.list(target); }
  async branchRecordFork(source: BranchEntry, child: BranchEntry, keep: number) { this.branches.recordFork(source, child, keep); }
  async branchClaim(intent: BranchIntent) { return this.branches.claim(intent); }
  async branchCommit(change: BranchCommit) {
    let revision: number | undefined;
    const changed: Reference[] = [];
    let assistantReplaced = false;
    const result = this.branches.commit(change, active => {
      if (!this.activeHost(change.child.hostId)) return;
      const assistant = this.assistant.current();
      if (assistant && sameSession(assistant, change.child)) throw new Error("Branch destination is the account assistant.");
      if (assistant && sameSession(assistant, active) && change.op !== "fork") {
        if (this.projects.hasSession(change.child)) throw new Error("The account assistant cannot join a project.");
        this.assistant.replace(active, change.child);
        assistantReplaced = true;
      }
      changed.push(active, change.child);
      revision = this.projects.branch(active, change.child, change.op === "fork");
      this.supervisions.branch(active, change.child, change.op === "fork");
    });
    if (assistantReplaced || revision !== undefined) this.refreshContexts(changed);
    if (assistantReplaced) this.assistantChanged();
    if (revision !== undefined) this.projectsChanged(revision);
    return result;
  }
  async branchRelease(requestId: string, digest: string) { this.branches.release(requestId, digest); }
  async branchDelivered(requestId: string) { this.branches.delivered(requestId); }

  private cachedAccountId: string | null | undefined = undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.branches = new BranchStore(ctx.storage);
    this.projects = new ProjectStore(ctx.storage);
    this.supervisions = new SupervisionStore(ctx.storage);
    this.contexts = new SessionContexts(ctx.storage, () => this.projects.defaults());
    this.assistant = new AssistantStore(ctx.storage.sql);
    migrate(ctx.storage, ACCOUNT_SCHEMA);
    this.modelTokens = new ModelTokenStore(ctx.storage);
    this.shares = new AccountShares(ctx, env);
    // RFD0104 Phase 3: losslessly migrate any dormant apps.chatgpt grant into cloud_provider_accounts
    // before dropping the 11 retired legacy Apps SQLite tables (preserving audit CallLog tables).
    void ctx.blockConcurrencyWhile(async () => {
      await this.retireLegacyApps();
    });
  }

  private async retireLegacyApps(): Promise<void> {
    const canMigrate = Boolean(this.accountId() && Keyring.parse(this.env as KeyEnvironment));
    await retireLegacyAppTables({
      sql: this.ctx.storage.sql,
      migrateChatGPTApps: canMigrate ? () => this.cloudProviders().migrateChatGPTApps() : null,
      transaction: (work) => this.ctx.storage.transactionSync(work),
    });
  }

  /** Starts a sign-in: binds this object's account ID, keeps the profile current, and keeps at most 20. */
  establishSession(
    accountId: string,
    digest: string,
    kind: "web" | "native",
    now: number,
    expiresAt: number,
    profile: AccountProfile,
    scope: string | null = null,
  ): void {
    this.ctx.storage.transactionSync(() => {
      this.bindAccount(accountId);
      this.saveProfile(profile);
      const sql = this.ctx.storage.sql;
      sql.exec("DELETE FROM sessions WHERE expires_at <= ?", now);
      sql.exec(
        "INSERT INTO sessions (digest, kind, created_at, expires_at, scope) VALUES (?, ?, ?, ?, ?)",
        digest,
        kind,
        now,
        expiresAt,
        scope,
      );
      // The oldest sign-ins go first, so a forgotten phone never blocks a new one.
      sql.exec(`DELETE FROM sessions WHERE digest IN (
        SELECT digest FROM sessions ORDER BY created_at DESC, digest LIMIT -1 OFFSET ?)`, MAX_SESSIONS);
    });
  }

  /**
   * The profile, end, scope, and storage hash of a sign-in that is still good, or null.
   * `digests` are the token's hashes with each configured key (RFD0076).
   */
  verifySession(
    digests: string[],
    now: number,
  ): { profile: AccountProfile; expiresAt: number; digest: string; scope: string | null } | null {
    if (!this.accountId()) return null;
    const row = digests.slice(0, 2).map((digest) => this.ctx.storage.sql.exec<{ digest: string; expires_at: number; scope: string | null }>(
      "SELECT digest, expires_at, scope FROM sessions WHERE digest = ? AND expires_at > ?", digest, now).toArray()[0]).find(Boolean);
    if (!row) return null;
    const profile = this.ctx.storage.sql.exec<{ email: string | null; name: string | null }>(
      "SELECT email, name FROM profile WHERE singleton = 1").toArray()[0];
    return {
      profile: { email: profile?.email ?? null, name: profile?.name ?? null },
      expiresAt: row.expires_at,
      digest: row.digest,
      scope: row.scope ?? null,
    };
  }

  isPushHostActive(hostId: string): boolean {
    return this.ctx.storage.sql.exec("SELECT 1 FROM account_hosts WHERE host_id=? AND revoked_at IS NULL", hostId).toArray().length === 1;
  }

  /** Push enrollment never accepts host credentials or browser sessions. */
  verifyPushSession(digest: string, now: number): boolean {
    return this.ctx.storage.sql.exec("SELECT 1 FROM sessions WHERE digest=? AND kind='native' AND expires_at>?", digest, now).toArray().length === 1;
  }

  /**
   * Whether an open socket's sign-in still stands (RFD0071): the session is not signed out,
   * evicted or expired, or the Mac is still linked with that credential. A socket on a host's
   * HostDO also needs that host still linked.
   */
  confirmSignIn(signIn: SignIn, now: number, onHost?: string): boolean {
    const parsed = signInSchema.safeParse(signIn);
    if (!parsed.success || !this.accountId()) return false;
    if (onHost !== undefined && !this.activeHost(onHost)) return false;
    if (parsed.data.kind === "session") return this.verifySession([parsed.data.digest], now) !== null;
    return this.activeHost(parsed.data.hostId)?.credential_id === parsed.data.credentialId;
  }

  revokeSession(digest: string): void {
    this.ctx.storage.sql.exec("DELETE FROM sessions WHERE digest = ?", digest);
  }

  /** A one-time code the app trades, with its secret, for a session. At most 10 wait at once. */
  createLoginCode(accountId: string, digest: string, challenge: string, now: number, expiresAt: number, profile: AccountProfile): void {
    this.ctx.storage.transactionSync(() => {
      this.bindAccount(accountId);
      this.saveProfile(profile);
      const sql = this.ctx.storage.sql;
      sql.exec("DELETE FROM login_codes WHERE expires_at <= ?", now);
      sql.exec("INSERT INTO login_codes (digest, challenge, created_at, expires_at) VALUES (?, ?, ?, ?)", digest, challenge, now, expiresAt);
      sql.exec(`DELETE FROM login_codes WHERE digest IN (
        SELECT digest FROM login_codes ORDER BY created_at DESC, digest LIMIT -1 OFFSET ?)`, MAX_PENDING_LOGIN_CODES);
    });
  }

  /**
   * Uses up a login code. It is gone whatever the answer, so a wrong secret is one guess, not a
   * way to keep trying. The profile comes back only if the secret matches what the app started with.
   */
  /** `digests` are the code's hashes with each configured key (RFD0076); the one stored is burnt. */
  redeemLoginCode(digests: string[], challenge: string, now: number): AccountProfile | null {
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const row = digests.slice(0, 2).map((digest) => sql.exec<{ digest: string; challenge: string; expires_at: number }>(
        "SELECT digest, challenge, expires_at FROM login_codes WHERE digest = ?", digest).toArray()[0]).find(Boolean);
      if (row) sql.exec("DELETE FROM login_codes WHERE digest = ?", row.digest);
      if (!row || row.expires_at <= now || !constantTimeEqual(row.challenge, challenge)) return null;
      const profile = sql.exec<{ email: string | null; name: string | null }>(
        "SELECT email, name FROM profile WHERE singleton = 1").toArray()[0];
      return { email: profile?.email ?? null, name: profile?.name ?? null };
    });
  }

  private saveProfile(profile: AccountProfile): void {
    this.ctx.storage.sql.exec(`INSERT INTO profile (singleton, email, name) VALUES (1, ?, ?)
      ON CONFLICT(singleton) DO UPDATE SET email = excluded.email, name = excluded.name
      WHERE email IS NOT excluded.email OR name IS NOT excluded.name`, profile.email, profile.name);
  }

  createPairing(codeVerifier: string, pairingId: string, now: number, expiresAt: number): PairingCreationStatus {
    if (!Number.isSafeInteger(now) || !Number.isSafeInteger(expiresAt) || expiresAt <= now || expiresAt > now + 10 * 60 * 1000)
      throw new Error("Invalid pairing expiration");
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      sql.exec("DELETE FROM pairings WHERE expires_at <= ? AND (consumed_host_id IS NULL OR created_at <= ?)", now, now - 24 * 60 * 60 * 1000);
      sql.exec("DELETE FROM pairing_issuance WHERE created_at <= ?", now - 60 * 60 * 1000);
      if (sql.exec("SELECT pairing_id FROM pairings WHERE code_verifier = ?", codeVerifier).toArray().length)
        return "collision";
      const pending = sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM pairings WHERE consumed_host_id IS NULL AND expires_at > ?", now).one().count;
      const issued = sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM pairing_issuance").one().count;
      if (pending >= 3 || issued >= 5) return "limited";
      sql.exec(`INSERT INTO pairings (pairing_id, code_verifier, created_at, expires_at,
        consumed_host_id, consumed_host_generation, consumed_credential_id, consumed_credential_verifier)
        VALUES (?, ?, ?, ?, NULL, NULL, NULL, NULL)`, pairingId, codeVerifier, now, expiresAt);
      sql.exec("INSERT INTO pairing_issuance (created_at) VALUES (?)", now);
      return "created";
    });
  }

  cancelPairing(codeVerifier: string, pairingId: string): void {
    this.ctx.storage.sql.exec("DELETE FROM pairings WHERE code_verifier = ? AND pairing_id = ? AND consumed_host_id IS NULL", codeVerifier, pairingId);
  }

  redeemPairing(input: PairingRedemptionInput): PairingRedemption {
    let credentialRotated = false;
    let hostAdded = false;
    const result = this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const pairing = sql.exec<PairingRow>(
        "SELECT * FROM pairings WHERE pairing_id = ? AND code_verifier = ?",
        input.pairingId,
        input.codeVerifier,
      ).toArray()[0];
      if (!pairing) return { status: "invalid" } as const;

      if (pairing.consumed_host_id !== null) {
        const sameRedemption = pairing.consumed_host_id === input.hostId &&
          pairing.consumed_host_generation === input.hostGeneration &&
          pairing.consumed_credential_id === input.credentialId &&
          pairing.consumed_credential_verifier === input.credentialVerifier;
        const host = sql.exec<AccountHostRow>(
          "SELECT * FROM account_hosts WHERE host_id = ?",
          input.hostId,
        ).toArray()[0];
        if (!sameRedemption || !host || host.credential_id !== input.credentialId ||
            host.credential_verifier !== input.credentialVerifier ||
            host.host_generation !== input.hostGeneration || host.revoked_at !== null)
          return { status: "invalid" } as const;
        return {
          status: "linked",
          hostId: host.host_id,
          hostGeneration: host.host_generation,
          credentialId: host.credential_id,
          linkedAt: host.linked_at,
        } as const;
      }

      if (pairing.expires_at <= input.now) return { status: "invalid" } as const;
      const sqlHost = sql.exec<AccountHostRow>(
        "SELECT * FROM account_hosts WHERE host_id = ?",
        input.hostId,
      ).toArray()[0];
      if (sqlHost?.host_kind === CLOUD_HOST_KIND || input.hostKind === CLOUD_HOST_KIND) return { status: "invalid" } as const;
      const credentialOwner = sql.exec<{ host_id: string }>(
        "SELECT host_id FROM account_hosts WHERE credential_id = ?",
        input.credentialId,
      ).toArray()[0];
      if (credentialOwner && credentialOwner.host_id !== input.hostId)
        return { status: "invalid" } as const;
      // A revoked host linked again takes a place among the account's Macs, as a new one does.
      if (!sqlHost || sqlHost.revoked_at !== null) {
        const activeHosts = sql.exec<{ count: number }>(
          "SELECT COUNT(*) AS count FROM account_hosts WHERE revoked_at IS NULL",
        ).one().count;
        if (activeHosts >= LIMITS.machines) return { status: "invalid" } as const;
      }

      hostAdded = !sqlHost || sqlHost.revoked_at !== null;
      credentialRotated = Boolean(sqlHost && (
        sqlHost.credential_id !== input.credentialId ||
        sqlHost.credential_verifier !== input.credentialVerifier ||
        sqlHost.host_generation !== input.hostGeneration ||
        sqlHost.revoked_at !== null
      ));
      if (credentialRotated) this.contexts.rePair(input.hostId);
      const linkedAt = sqlHost?.linked_at ?? input.now;
      sql.exec(`INSERT INTO account_hosts (host_id, host_generation, credential_id, credential_verifier,
        label, host_kind, linked_at, last_seen_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
        ON CONFLICT(host_id) DO UPDATE SET host_generation = excluded.host_generation,
        credential_id = excluded.credential_id, credential_verifier = excluded.credential_verifier,
        label = excluded.label, host_kind = excluded.host_kind, last_seen_at = excluded.last_seen_at, revoked_at = NULL`,
        input.hostId, input.hostGeneration, input.credentialId, input.credentialVerifier,
        input.label, input.hostKind, linkedAt, input.now);
      sql.exec(`UPDATE pairings SET consumed_host_id = ?, consumed_host_generation = ?,
        consumed_credential_id = ?, consumed_credential_verifier = ?
        WHERE pairing_id = ? AND code_verifier = ? AND consumed_host_id IS NULL`,
        input.hostId, input.hostGeneration, input.credentialId, input.credentialVerifier,
        input.pairingId, input.codeVerifier);
      return {
        status: "linked",
        hostId: input.hostId,
        hostGeneration: input.hostGeneration,
        credentialId: input.credentialId,
        linkedAt,
      } as const;
    });

    if (result.status === "linked" && credentialRotated) this.disconnectHost(input.hostId);
    if (result.status === "linked" && hostAdded) this.hostsChanged();
    return result;
  }

  async listHosts(): Promise<{ hosts: HostSnapshot[] }> {
    await this.ensureCloudHost();
    // A revoked host's row is kept, not listed: revoking takes the Mac off the list.
    const rows = this.ctx.storage.sql.exec<AccountHostRow>(
      "SELECT * FROM account_hosts WHERE revoked_at IS NULL ORDER BY host_id LIMIT ?", LIMITS.machines).toArray();
    return { hosts: await Promise.all(rows.map((row) => this.hostSnapshot(row))) };
  }

  /**
   * The hosts a client follows: every host the account still owns. Presence comes from each
   * HostDO. A ClientDO that names itself is told when that list changes, until it unfollows.
   */
  async clientHosts(clientDO?: string): Promise<Array<Omit<ClientHost, "online">>> {
    await this.ensureCloudHost();
    if (clientDO) this.ctx.storage.sql.exec("INSERT OR IGNORE INTO client_followers (client_do) VALUES (?)", clientDO);
    return this.ctx.storage.sql.exec<AccountHostRow>(
      "SELECT * FROM account_hosts WHERE revoked_at IS NULL ORDER BY host_id LIMIT ?", LIMITS.machines,
    ).toArray().map((row) => ({
      hostId: row.host_id, hostGeneration: row.host_generation, label: shownLabel(row), hostKind: row.host_kind,
      ...modelOf(row), lastSeenAt: new Date(row.last_seen_at).toISOString(),
    }));
  }

  async unfollow(clientDO: string): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM client_followers WHERE client_do = ?", clientDO);
  }

  /**
   * Names a Mac (RFD0022): it is shown by that name everywhere, and reconnecting never undoes it.
   * An empty name shows what the Mac reports again. Returns the name shown.
   */
  async renameHost(hostId: string, name: string): Promise<string | null> {
    const host = this.activeHost(hostId);
    if (!host || host.host_kind === CLOUD_HOST_KIND) return null;
    const chosen = name.trim() || null;
    this.ctx.storage.sql.exec("UPDATE account_hosts SET name = ? WHERE host_id = ?", chosen, hostId);
    const label = chosen ?? host.label;
    await this.hostDO(hostId)?.renamed(label).catch(() => undefined);
    return label;
  }

  revokeHost(hostId: string, now = Date.now()): void {
    if (this.activeHost(hostId)?.host_kind === CLOUD_HOST_KIND) return;
    this.ctx.storage.sql.exec("UPDATE account_hosts SET revoked_at = ? WHERE host_id = ? AND revoked_at IS NULL", now, hostId);
    this.contexts.forgetHost(hostId);
    this.supervisions.revokeHost(hostId);
    this.mcpfs()?.removeEventSubscriptionsForHost(hostId);
    if (this.assistant.revokeHost(hostId)) this.assistantChanged();
    const revision = this.projects.revokeHost(hostId);
    if (revision !== undefined) this.projectsChanged(revision);
    // Its clients see it go offline, its Sessions still listed; they stop listing it when they
    // next say hello or refresh.
    this.disconnectHost(hostId);
  }

  /** Whether `credential` is the current credential of a host this account still owns. */
  async authorizeHost(hostId: string, credentialId: string, credential: string): Promise<boolean> {
    const host = this.activeHost(hostId);
    const keys = Keyring.parse(this.env as KeyEnvironment);
    if (!host || host.host_kind === CLOUD_HOST_KIND || !/^[A-Za-z0-9_-]{43}$/.test(credential) || credentialId !== host.credential_id || !keys)
      return false;
    const verified = await keys.verify("host-credential", credential, host.credential_verifier);
    // A Mac's credential made with the previous key is kept with the current one from its next
    // sign-in on, so the previous key can be dropped once every Mac has signed in (RFD0076).
    if (verified === "previous") this.ctx.storage.sql.exec(
      "UPDATE account_hosts SET credential_verifier = ? WHERE host_id = ? AND credential_id = ?",
      await keys.hash("host-credential", credential), hostId, credentialId);
    return verified !== false;
  }

  /** A host registered on its socket: keeps its boot generation, label and capabilities. */
  async registerHost(registration: unknown, now: number): Promise<HostSnapshot> {
    const input = hostRegisterSchema.parse(registration);
    const host = this.activeHost(input.hostId);
    if (!host || host.host_kind === CLOUD_HOST_KIND) throw new Error("Host is not linked to this account");
    // A Mac that does not say what it is (one too old to) keeps what it said before.
    const model = input.model === undefined ? host.model_json : JSON.stringify(input.model);
    this.ctx.storage.sql.exec(`UPDATE account_hosts SET host_generation = ?, label = ?, host_kind = ?, model_json = ?, capabilities_json = ?, last_seen_at = ?
      WHERE host_id = ? AND revoked_at IS NULL`, input.hostGeneration, input.label, input.hostKind, model,
      input.capabilities === undefined ? null : JSON.stringify(input.capabilities), now, input.hostId);
    // Clients list hosts as they were when they last said hello; one that changed what it is
    // shows as it is now.
    if (model !== host.model_json) this.hostsChanged();
    return hostSnapshotSchema.parse({ hostId: input.hostId, hostGeneration: input.hostGeneration, label: input.label,
      hostKind: input.hostKind, ...(input.model === undefined ? {} : { model: input.model }), ...(input.capabilities === undefined ? {} : { capabilities: input.capabilities }),
      status: "online", stale: false, lastSeenAt: new Date(now).toISOString(), sessions: [] });
  }

  async touchHost(hostId: string, hostGeneration: string, now: number): Promise<{ acknowledged: true; lastSeenAt: string }> {
    const row = this.activeHost(hostId);
    if (!row) throw new Error("Host is not linked to this account");
    if (row.host_generation !== hostGeneration) throw new Error("Host generation conflict");
    this.ctx.storage.sql.exec("UPDATE account_hosts SET last_seen_at = ? WHERE host_id = ?", now, hostId);
    return { acknowledged: true, lastSeenAt: new Date(now).toISOString() };
  }

  // ─── Shares ─────────────────────────────────────────────────────────────────

  publishShare(hostId: string, snapshot: SharedSnapshot): Promise<Publication> {
    return this.shares.exclusive(async () => {
      const accountId = this.accountId();
      if (!accountId || !this.activeHost(hostId)) return { refused: "Invalid shared conversation" };
      return this.shares.publish(accountId, hostId, snapshot);
    });
  }

  lookupShare(hostId: string, publicationId: string): Promise<SharePublishResult | null> {
    if (!this.activeHost(hostId)) throw new Error("Invalid host");
    return this.shares.lookup(publicationId);
  }

  listShares() { return this.shares.list(); }

  deleteShare(shareId: string): Promise<boolean> {
    return this.shares.exclusive(async () => {
      const id = this.accountId();
      return id !== null && this.shares.remove(id, shareId);
    });
  }

  /**
   * An `axo.apps.*` call from one of the account's Macs, forwarded by its HostDO
   * (RFD0016). Apps state stays here; the HostDO only carries calls.
   */
  async appsCall(call: AppsCall): Promise<CallOutcome> {
    const apps = this.apps();
    if (!apps) return { error: { code: -32002, message: "Stale host" } };
    return apps.call(call);
  }

  // Cloud provider credentials belong to this account, not a host or a browser.
  private cloudProvidersState: CloudProviders | null = null;
  private cloudProviders(): CloudProviders {
    if (this.cloudProvidersState) return this.cloudProvidersState;
    const accountId = this.accountId();
    const keys = Keyring.parse(this.env);
    if (!accountId || !keys) throw new Error("Cloud providers are unavailable");
    return this.cloudProvidersState = new CloudProviders({
      sql: this.ctx.storage.sql, keys, accountId,
      fetcher: (input, init) => fetch(input, init),
      waitUntil: promise => this.ctx.waitUntil(promise),
      transaction: work => this.ctx.storage.transactionSync(work),
    });
  }

  async cloudProviderRequest(request: CloudProviderRequest): Promise<CloudProviderResult> {
    return this.cloudProviders().request(request);
  }

  /** Worker-internal only. Never add to ClientDO, HTTP, Apps or MCP dispatch. */
  async resolveCloudProvider(provider?: CloudProviderId, accountId?: string): Promise<ResolvedCloudProvider | null> {
    if (provider !== undefined) cloudProviderIdSchema.parse(provider);
    return this.cloudProviders().resolve(provider, accountId);
  }

  /** Worker-internal routing feedback; duration is owned by the persisted fallback policy. */
  async recordCloudProviderCooldown(target: CloudProviderTarget, failure: { reason: string; statusCode?: number }): Promise<void> {
    await this.cloudProviders().recordCooldown(target, failure);
  }

  // ─── Scoped Model Gateway Tokens & Usage Audit ─────────────────────────────

  createModelToken(input: { name: string; prefix: string; digest: string; now?: number }): ModelTokenCreateOutcome {
    if (!this.accountId()) throw new Error("Account identity is not established");
    return this.modelTokens.create({
      name: input.name,
      prefix: input.prefix,
      digest: input.digest,
      now: input.now ?? Date.now(),
    });
  }

  listModelTokens(): ModelTokenMetadata[] {
    if (!this.accountId()) return [];
    return this.modelTokens.list();
  }

  revokeModelToken(id: string, now = Date.now()): boolean {
    if (!this.accountId()) return false;
    return this.modelTokens.revoke(id, now);
  }

  verifyModelToken(
    digests: string[],
    now = Date.now(),
    limits?: ModelGatewayRateLimits,
  ): ModelTokenVerifyOutcome {
    if (!this.accountId()) return { status: "unauthorized" };
    return this.modelTokens.verifyAndConsumeRateLimit(digests, now, limits);
  }

  acquireModelGatewayLease(input: {
    digests: string[];
    requestId: string;
    now?: number;
    limits?: ModelGatewayRateLimits;
  }): ModelGatewayLeaseOutcome {
    if (!this.accountId()) return { status: "unauthorized" };
    return this.modelTokens.acquireLease(input.digests, input.requestId, input.now ?? Date.now(), input.limits);
  }

  async releaseModelGatewayLease(requestId: string, audit?: ModelGatewayAuditEntry): Promise<void> {
    this.modelTokens.releaseLease(requestId);
    if (audit) await this.recordModelGatewayAudit(audit);
  }

  async recordModelGatewayAudit(audit: ModelGatewayAuditEntry): Promise<void> {
    const accountId = this.accountId();
    const log = this.callLog();
    if (!accountId || !log) return;
    await log.start({
      callId: audit.requestId,
      sessionId: null,
      hostId: null,
      service: "model_gateway",
      tool: audit.operation,
      targetHostId: null,
      input: {
        accountId,
        tokenId: audit.tokenId,
        tokenPrefix: audit.tokenPrefix,
        ...(audit.requestedModel !== undefined ? { model: audit.requestedModel } : {}),
        ...(audit.resolvedProvider !== undefined ? { resolvedProvider: audit.resolvedProvider } : {}),
        ...(audit.resolvedModel !== undefined ? { resolvedModel: audit.resolvedModel } : {}),
        ...(audit.stream !== undefined ? { stream: audit.stream } : {}),
        httpStatus: audit.httpStatus,
        ...(audit.usage !== undefined ? { usage: audit.usage } : {}),
      },
    }, audit.startedAt);
    await log.finish(audit.requestId, audit.outcome, audit.error, audit.finishedAt);
  }

  /** Worker-internal cloud RPCs. Never expose through HTTP, client or app dispatch. */
  listCloudAppTools() {
    return this.requireApps().cloudTools();
  }

  /** Worker-internal cloud mcpfs RPCs (RFD0104). */
  listCloudMcpfsServers(): McpfsServersResponse {
    return this.requireMcpfs().cloudServers();
  }

  searchCloudMcpfsTools(query: McpfsSearchQuery): McpfsSearchResult {
    return this.requireMcpfs().searchCloudTools(query);
  }

  async callCloudMcpfsTool(input: McpfsCallRequest): Promise<unknown> {
    return this.requireMcpfs().callCloudTool(input, () => this.cloudToolSource(input));
  }

  async callCloudMcpfsToolDetailed(input: McpfsCallRequest): Promise<McpfsToolCallDetailedResult> {
    return this.requireMcpfs().callCloudToolDetailed(input, () => this.cloudToolSource(input));
  }

  listMcpfsUiTools(filter?: { server?: string; tool?: string }): McpfsUiToolsResponse {
    return this.requireMcpfs().listUiTools(filter);
  }

  async listMcpfsUiResources(filter?: { server?: string }): Promise<McpfsUiResourcesResponse> {
    return this.requireMcpfs().listUiResources(filter);
  }

  async readMcpfsUiResource(input: { uri: string }): Promise<McpfsReadUiResourceOutcome> {
    return this.requireMcpfs().readUiResource(input);
  }

  async callMcpfsUiTool(
    input: McpfsUiToolCallRequest,
    context?: { hostId?: string; sessionId?: string },
  ): Promise<McpfsCallUiToolOutcome> {
    return this.requireMcpfs().callUiTool(input, context);
  }

  cancelCloudMcpfsTool(callId: string): void {
    this.mcpfs()?.cancelCloudTool(callId);
  }

  // ─── First-class mcpfs on the web (RFD0104) ────────────────────

  getMcpfs(): McpfsStatus {
    return this.requireMcpfs().status();
  }

  async connectMcpfs(url: string): Promise<{ status: McpfsStatus; signInUrl: string | null }> {
    return this.requireMcpfs().connect(url);
  }

  async reconnectMcpfs(): Promise<{ status: McpfsStatus; signInUrl: string }> {
    return this.requireMcpfs().reconnect();
  }

  async syncMcpfs(): Promise<McpfsStatus> {
    return this.requireMcpfs().sync();
  }

  disconnectMcpfs(): McpfsStatus {
    return this.requireMcpfs().disconnect();
  }

  async openMcpfsFlow(nonce: string): Promise<McpfsOpenedFlow | null> {
    return this.requireMcpfs().openFlow(nonce);
  }

  async completeMcpfsFlow(nonce: string, code: string): Promise<{ ok: true } | { error: string }> {
    return this.requireMcpfs().completeFlow(nonce, code);
  }

  // ─── MCP Events: Signed Webhooks & Agent Subscriptions (RFD0105) ───────────

  async receiveMcpfsWebhook(input: {
    hookId: string;
    rawBody: string;
    headers: McpfsWebhookHeaders;
  }): Promise<McpfsWebhookResult> {
    const connection = this.mcpfs();
    if (!connection) {
      return { status: 410, body: { error: "Webhook subscription is no longer active" } };
    }
    return connection.receiveWebhook(input);
  }

  async catchUpMcpfsEvents(limit?: number, eventName?: string): Promise<McpfsCatchUpResult> {
    return this.requireMcpfs().catchUpEvents(limit, eventName);
  }

  async mcpfsEventsSubscribe(rawInput: unknown): Promise<{
    subscription: WireMcpfsEventSubscription;
    webhookStatus: McpfsWebhookStatus;
    warning?: string;
  }> {
    return this.performMcpfsEventsSubscribe(rawInput, null);
  }

  async mcpfsEventsUnsubscribe(rawInput: unknown): Promise<{ removed: number; subscriptionIds: string[] }> {
    return this.performMcpfsEventsUnsubscribe(rawInput);
  }

  mcpfsEventsList(rawInput?: unknown): {
    subscriptions: WireMcpfsEventSubscription[];
    webhook: McpfsWebhookSummary;
  } {
    return this.performMcpfsEventsList(rawInput ?? {});
  }

  mcpfsEventsRemoveAgent(ref: Reference): number {
    return this.mcpfs()?.removeEventSubscriptionsForAgent(ref.hostId, ref.sessionId) ?? 0;
  }

  async cloudMcpfsEventsSubscribe(rawInput: unknown, source: Reference): Promise<{
    subscription: WireMcpfsEventSubscription;
    webhookStatus: McpfsWebhookStatus;
    warning?: string;
  }> {
    if (!await this.cloudToolSource(source)) throw new Error("Invalid cloud tool source");
    return this.performMcpfsEventsSubscribe(rawInput, source);
  }

  async cloudMcpfsEventsUnsubscribe(rawInput: unknown, source: Reference): Promise<{ removed: number; subscriptionIds: string[] }> {
    if (!await this.cloudToolSource(source)) throw new Error("Invalid cloud tool source");
    return this.performMcpfsEventsUnsubscribe(rawInput);
  }

  async cloudMcpfsEventsList(rawInput: unknown, source: Reference): Promise<{
    subscriptions: WireMcpfsEventSubscription[];
    webhook: McpfsWebhookSummary;
  }> {
    if (!await this.cloudToolSource(source)) throw new Error("Invalid cloud tool source");
    return this.performMcpfsEventsList(rawInput ?? {});
  }

  private resolvedHosts(): Array<{ hostId: string; name: string; label: string; hostKind: string }> {
    const rows = this.ctx.storage.sql.exec<AccountHostRow>(
      "SELECT * FROM account_hosts WHERE revoked_at IS NULL ORDER BY host_id LIMIT ?", LIMITS.machines,
    ).toArray();
    const taken = new Set<string>(["self"]);
    return rows.map((row) => {
      const label = shownLabel(row);
      const base = serviceName(label);
      let name = base;
      for (let n = 2; taken.has(name); n++) name = `${base}_${n}`;
      taken.add(name);
      return { hostId: row.host_id, name, label, hostKind: row.host_kind };
    });
  }

  private resolveEventAgentRef(
    rawAgentId: string,
    hosts: ReadonlyArray<{ hostId: string; name: string; label: string; hostKind: string }>,
  ): { hostId: string; sessionId: string; canonicalAgentId: string } {
    const trimmed = rawAgentId.trim();
    const sep = trimmed.indexOf(":");
    if (sep <= 0 || sep === trimmed.length - 1) {
      throw new Error(`Invalid agentId "${rawAgentId}". Expected <host>:<sessionId>.`);
    }
    const hostRef = trimmed.slice(0, sep);
    const rawSessionId = trimmed.slice(sep + 1);
    const hostRefLower = hostRef.toLowerCase();
    const host = hosts.find(
      (entry) =>
        entry.hostId === hostRef
        || entry.name.toLowerCase() === hostRefLower
        || entry.label.toLowerCase() === hostRefLower,
    );
    if (!host) {
      throw new Error(`Unknown host in agentId "${rawAgentId}".`);
    }
    const parsedSession = sessionIdSchema.safeParse(rawSessionId);
    if (!parsedSession.success) {
      throw new Error(`Invalid sessionId in agentId "${rawAgentId}".`);
    }
    return {
      hostId: host.hostId,
      sessionId: parsedSession.data,
      canonicalAgentId: `${host.name}:${parsedSession.data}`,
    };
  }

  private async performMcpfsEventsSubscribe(
    rawInput: unknown,
    defaultAgent: Reference | null,
  ): Promise<{
    subscription: WireMcpfsEventSubscription;
    webhookStatus: McpfsWebhookStatus;
    warning?: string;
  }> {
    const parsed = mcpfsEventsSubscribeInputSchema.safeParse(rawInput ?? {});
    if (!parsed.success) {
      throw new Error(parsed.error.issues.map((issue) => issue.message).join("; ") || "Invalid mcpfs_events_subscribe arguments.");
    }
    const input = parsed.data;
    const hosts = this.resolvedHosts();
    let target: { hostId: string; sessionId: string; canonicalAgentId: string };
    if (input.agentId !== undefined) {
      target = this.resolveEventAgentRef(input.agentId, hosts);
    } else if (defaultAgent) {
      const host = hosts.find((entry) => entry.hostId === defaultAgent.hostId);
      if (!host) throw new Error("Caller host is no longer active.");
      target = {
        hostId: host.hostId,
        sessionId: defaultAgent.sessionId,
        canonicalAgentId: `${host.name}:${defaultAgent.sessionId}`,
      };
    } else {
      throw new Error("agentId (<host>:<sessionId>) is required.");
    }

    const hostStub = this.hostDO(target.hostId);
    if (!hostStub) throw new Error("Target host is unavailable.");
    const state = await hostStub.supervisionAgentState(target.sessionId).catch(() => "unknown" as const);
    if (state === "archived") {
      throw new Error(`Target agent ${target.canonicalAgentId} is archived.`);
    }
    if (state !== "active") {
      throw new Error(`Unknown target agent ${target.canonicalAgentId}.`);
    }

    const { subscription, webhookStatus } = await this.requireMcpfs().subscribeEvents({
      agentId: target.canonicalAgentId,
      hostId: target.hostId,
      sessionId: target.sessionId,
      events: input.events,
      topics: input.topics,
      servers: input.servers,
      eventTypes: input.eventTypes,
      uriPrefixes: input.uriPrefixes,
      deliveryMode: input.deliveryMode,
      oneShot: input.oneShot,
      label: input.label,
    });
    const warning = webhookStatus === "unsupported"
      ? "Saved subscription, but your mcpfs server does not advertise the io.modelcontextprotocol/events extension yet; events will flow once MCP Events are enabled."
      : webhookStatus === "pending"
        ? "Saved subscription, but registering the account webhook via events/subscribe failed; it will retry on next sync."
        : undefined;
    return {
      subscription: formatWireSubscription(subscription, target.canonicalAgentId),
      webhookStatus,
      ...(warning ? { warning } : {}),
    };
  }

  private performMcpfsEventsUnsubscribe(rawInput: unknown): { removed: number; subscriptionIds: string[] } {
    const parsed = mcpfsEventsUnsubscribeInputSchema.safeParse(rawInput ?? {});
    if (!parsed.success) {
      throw new Error(parsed.error.issues.map((issue) => issue.message).join("; ") || "Invalid mcpfs_events_unsubscribe arguments.");
    }
    const { subscriptionId, agentId } = parsed.data;
    if (!subscriptionId && !agentId) {
      throw new Error("Provide subscriptionId, agentId (<host>:<sessionId>), or both.");
    }
    const hosts = this.resolvedHosts();
    const target = agentId ? this.resolveEventAgentRef(agentId, hosts) : undefined;
    const outcome = this.requireMcpfs().unsubscribeEvents({
      subscriptionId,
      hostId: target?.hostId,
      sessionId: target?.sessionId,
    });
    return { removed: outcome.removed, subscriptionIds: outcome.ids };
  }

  private performMcpfsEventsList(rawInput: unknown): {
    subscriptions: WireMcpfsEventSubscription[];
    webhook: McpfsWebhookSummary;
  } {
    const parsed = mcpfsEventsListInputSchema.safeParse(rawInput ?? {});
    if (!parsed.success) {
      throw new Error(parsed.error.issues.map((issue) => issue.message).join("; ") || "Invalid mcpfs_events_list arguments.");
    }
    const hosts = this.resolvedHosts();
    const hostNameById = new Map(hosts.map((host) => [host.hostId, host.name]));
    const filter = parsed.data.agentId ? this.resolveEventAgentRef(parsed.data.agentId, hosts) : undefined;
    const connection = this.requireMcpfs();
    const rows = connection.listEventSubscriptions(filter ? { hostId: filter.hostId, sessionId: filter.sessionId } : undefined);
    const subscriptions = rows
      .filter((row) => hostNameById.has(row.hostId))
      .map((row) => formatWireSubscription(row, `${hostNameById.get(row.hostId)!}:${row.sessionId}`));
    return {
      subscriptions,
      webhook: connection.webhookSummary(),
    };
  }

  private async dispatchMcpfsEventWake(wake: McpfsEventWake): Promise<McpfsEventWakeOutcome> {
    try {
      const accountId = this.accountId();
      if (!accountId) return "stale";
      const hostRow = this.activeHost(wake.hostId);
      if (!hostRow) return "stale";
      const host = this.hostDO(wake.hostId);
      if (!host) return "stale";

      const state = await host.supervisionAgentState(wake.sessionId).catch(() => "unknown" as const);
      if (state === "archived") return "stale";
      if (hostRow.host_kind === CLOUD_HOST_KIND && state === "unknown") return "stale";

      const isCloud = hostRow.host_kind === CLOUD_HOST_KIND;
      const presence = isCloud ? { online: true, hostGeneration: hostRow.host_generation } : await host.presenceOf().catch(() => null);
      const online = isCloud || Boolean(presence?.online);
      const wakeText = isCloud ? (wake.cloudText ?? wake.text) : wake.text;

      if (online) {
        const call = await host.mcpCall({
          accountId,
          clientId: MCPFS_EVENTS_NOTIFY_CLIENT_ID,
          access: "all",
          ...(wake.origin ? { origin: wake.origin } : {}),
          frame: {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "agents_prompt",
              arguments: {
                agentId: wake.sessionId,
                requestId: wake.requestId,
                text: wakeText,
                delivery: wake.deliveryMode,
              },
            },
          },
          deadlineMs: 15_000,
        }).catch(() => ({ error: { code: -32005, message: "Host unreachable" } }));

        if (!("error" in call)) {
          const resultObj = typeof call.result === "object" && call.result !== null
            ? (call.result as { response?: { result?: { isError?: boolean; structuredContent?: unknown; content?: unknown } } })
            : null;
          const toolResult = resultObj?.response?.result;
          if (toolResult && toolResult.isError !== true) return "delivered";
          const serialized = JSON.stringify(toolResult ?? resultObj ?? "");
          if (/unknownAgent|archived|no such session|unknown agent/i.test(serialized)) {
            return "stale";
          }
          return "error";
        }
        if (call.error.code !== -32005 && call.error.code !== -32002) {
          return "error";
        }
      }

      const keystoneEnv = this.env as unknown as KeystoneEnv;
      if (hasKeystone(keystoneEnv)) {
        const queued = await enqueueOfflinePrompt(keystoneEnv, {
          accountId,
          hostId: wake.hostId,
          clientId: MCPFS_EVENTS_NOTIFY_CLIENT_ID,
          access: "all",
          agentId: wake.sessionId,
          requestId: wake.requestId,
          text: wakeText,
          delivery: wake.deliveryMode,
          ...(wake.origin ? { origin: wake.origin } : {}),
        });
        return queued.ok ? "queued" : "error";
      }

      return "offline";
    } catch {
      return "error";
    }
  }

  async callCloudAppTool(input: {
    hostId: string; sessionId: string; callId: string; service: string; tool: string;
    args: Record<string, unknown>; timeoutMs: number;
  }): Promise<unknown> {
    return this.requireApps().callCloudTool(input, input.callId, input.service, input.tool, input.args, input.timeoutMs,
      () => this.cloudToolSource(input));
  }

  async cloudProjectRequest(request: ProjectRequest, source: Reference): Promise<ProjectOutcome> {
    if (!await this.cloudToolSource(source)) return { error: { code: -32602, message: "Invalid cloud tool source." } };
    return this.projectRequestAuthorized(request, () => this.activeHost(source.hostId)?.host_kind === CLOUD_HOST_KIND);
  }

  async cloudProjectUsage(request: ProjectUsageRequest, source: Reference): Promise<ProjectUsageOutcome> {
    if (!await this.cloudToolSource(source)) return { error: { code: -32602, message: "Invalid cloud tool source." } };
    return this.projectUsageAuthorized(request, () => this.activeHost(source.hostId)?.host_kind === CLOUD_HOST_KIND);
  }

  private async cloudToolSource(source: Reference): Promise<boolean> {
    const accountId = this.accountId();
    if (!accountId || !source || typeof source.sessionId !== "string" || !source.sessionId) return false;
    if (source.hostId !== await cloudHostId(accountId) || this.activeHost(source.hostId)?.host_kind !== CLOUD_HOST_KIND) return false;
    return await this.hostDO(source.hostId)!.hasProjectSessions([source.sessionId], false).catch(() => false);
  }

  cancelCloudAppTool(callId: string): void {
    this.requireApps().cancelCloudTool(callId);
  }

  // ─── Account activity & tamper-evident call audit log ──────────

  async appsLog(limit?: number, before?: string, service?: string): Promise<{ records: CallRecord[] }> {
    return { records: await this.requireCallLog().read(limit, before, service) };
  }

  async appsLogIntegrity(): Promise<ChainCheck> {
    return this.requireCallLog().verify();
  }

  private requireCallLog(): CallLog {
    const log = this.callLog();
    if (!log) throw new Error("Activity log is unavailable for this account");
    return log;
  }

  private requireApps(): AccountApps {
    const apps = this.apps();
    if (!apps) throw new Error("This account has no apps yet");
    return apps;
  }

  private callLogState: CallLog | null = null;

  private callLog(): CallLog | null {
    if (this.callLogState) return this.callLogState;
    const accountId = this.accountId();
    const keys = Keyring.parse(this.env as KeyEnvironment);
    if (!accountId || !keys) return null;
    this.callLogState = new CallLog(this.ctx.storage.sql, keys, accountId);
    return this.callLogState;
  }

  private mcpfsState: McpfsConnection | null = null;

  private mcpfs(): McpfsConnection | null {
    if (this.mcpfsState) return this.mcpfsState;
    const accountId = this.accountId();
    const keys = Keyring.parse(this.env as KeyEnvironment);
    if (!accountId || !keys) return null;
    this.mcpfsState = new McpfsConnection({
      sql: this.ctx.storage.sql,
      keys,
      accountId,
      fetcher: (input, init) => fetch(input, init),
      waitUntil: (promise) => this.ctx.waitUntil(promise),
      log: this.callLog() ?? undefined,
      dispatchWake: (wake) => this.dispatchMcpfsEventWake(wake),
    });
    return this.mcpfsState;
  }

  private requireMcpfs(): McpfsConnection {
    const connection = this.mcpfs();
    if (!connection) throw new Error("mcpfs is unavailable for this account");
    return connection;
  }

  private appsState: AccountApps | null = null;

  private apps(): AccountApps | null {
    if (this.appsState) return this.appsState;
    const accountId = this.accountId();
    const log = this.callLog();
    if (!accountId || !log) return null;
    return this.appsState = new AccountApps({
      accountId,
      loader: this.env.LOADER,
      hosts: () => this.ctx.storage.sql.exec<AccountHostRow>(
        "SELECT * FROM account_hosts WHERE revoked_at IS NULL ORDER BY linked_at, host_id LIMIT ?", LIMITS.machines,
      ).toArray().map((row) => ({ hostId: row.host_id, hostGeneration: row.host_generation, label: shownLabel(row), linkedAt: row.linked_at })),
      presence: async (hostId) => plain(await this.hostDO(hostId)!.presenceOf()),
      callHost: async (hostId, request) => plain(await this.hostDO(hostId)!.callHost(request)),
      waitUntil: (promise) => this.ctx.waitUntil(promise),
      assets: accountAssets(this.env.AXO_ASSETS, this.ctx.exports.AxoAssetsDO, accountId),
      notify: (from, input) => this.ctx.exports.AxoPushRegistry.getByName("sandbox-v1").notify({ accountId, ...from }, input),
      log,
    });
  }

  private cloudHostReady: Promise<string> | null = null;

  private ensureCloudHost(): Promise<string> {
    if (this.cloudHostReady) return this.cloudHostReady;
    this.cloudHostReady = (async () => {
      const accountId = this.accountId();
      if (!accountId) throw new Error("Account identity is not established");
      const hostId = await cloudHostId(accountId);
      const now = Date.now();
      // No usable daemon credential exists for this host; external relay admission also refuses it.
      this.ctx.storage.sql.exec(`INSERT OR IGNORE INTO account_hosts
        (host_id, host_generation, credential_id, credential_verifier, label, host_kind, linked_at, last_seen_at)
        VALUES (?, ?, ?, '', ?, ?, ?, ?)`, hostId, hostId, hostId, CLOUD_HOST_LABEL, CLOUD_HOST_KIND, now, now);
      await this.hostDO(hostId)!.initializeCloud(accountId);
      return hostId;
    })().catch(error => { this.cloudHostReady = null; throw error; });
    return this.cloudHostReady;
  }

  private activeHost(hostId: string): AccountHostRow | undefined {
    return this.ctx.storage.sql.exec<AccountHostRow>("SELECT * FROM account_hosts WHERE host_id = ? AND revoked_at IS NULL", hostId).toArray()[0];
  }

  private hostDO(hostId: string): HostStub | null {
    const accountId = this.accountId();
    return accountId ? this.ctx.exports.AxoHostDO.getByName(hostDOName(accountId, hostId)) as unknown as HostStub : null;
  }

  /** Tells every following ClientDO the account's hosts changed; one that is gone is dropped. */
  private hostsChanged(): void {
    const sql = this.ctx.storage.sql;
    const followers = sql.exec<{ client_do: string }>("SELECT client_do FROM client_followers").toArray();
    this.ctx.waitUntil(Promise.all(followers.map(async ({ client_do }) => {
      const client = this.ctx.exports.AxoClientDO.getByName(client_do) as unknown as ClientStub;
      const following = await client.hostsChanged().catch(() => client.hostsChanged()).catch(() => false);
      if (!following) sql.exec("DELETE FROM client_followers WHERE client_do = ?", client_do);
    })));
  }

  private disconnectHost(hostId: string): void {
    const host = this.hostDO(hostId);
    if (host) this.ctx.waitUntil(host.disconnect().catch(() => undefined));
  }

  private async hostSnapshot(row: AccountHostRow): Promise<HostSnapshot> {
    const presence = row.revoked_at === null ? await this.hostDO(row.host_id)?.presenceOf().catch(() => null) : null;
    const online = Boolean(presence?.online && presence.hostGeneration === row.host_generation);
    return hostSnapshotSchema.parse({
      hostId: row.host_id, hostGeneration: row.host_generation, label: shownLabel(row), hostKind: row.host_kind,
      ...modelOf(row), ...(row.capabilities_json === null ? {} : { capabilities: JSON.parse(row.capabilities_json) as unknown }),
      status: online ? "online" : "offline", stale: !online,
      lastSeenAt: new Date(row.last_seen_at).toISOString(), sessions: [],
    });
  }

  private bindAccount(accountId: string): void {
    const old = this.accountId();
    if (old && old !== accountId) throw new Error("Account identity conflict");
    if (!old) {
      this.ctx.storage.sql.exec("INSERT INTO account (singleton, account_id) VALUES (1, ?)", accountId);
      this.cachedAccountId = accountId;
    }
  }
  private accountId(): string | null {
    if (this.cachedAccountId === undefined) {
      this.cachedAccountId = this.ctx.storage.sql.exec<{ account_id: string }>("SELECT account_id FROM account WHERE singleton = 1").toArray()[0]?.account_id ?? null;
    }
    return this.cachedAccountId;
  }
}

/** RPC results arrive as proxies that hold resources; this keeps the plain value and lets them go. */
function plain<T>(value: T): T {
  const copy = JSON.parse(JSON.stringify(value)) as T;
  (value as Partial<Disposable>)[Symbol.dispose]?.();
  return copy;
}
