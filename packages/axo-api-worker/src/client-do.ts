import type { ProjectUsageOutcome } from "./project-usage";
import type { AssistantOutcome } from "./assistant-store";
import type { ProjectDefaultsOutcome, ProjectOutcome } from "./project-store";
import { DurableObject } from "cloudflare:workers";
import { ElicitationReplay } from "./elicitation-replay";
import { HTTPClientMailbox, closedHTTPClient, readHTTPClientRequest, type ClientConnection } from "./client-http";
import { json } from "./auth/account-access";
import { leaseFrom, signInLeaseMs, signInOf, signInSchema, type SignIn } from "./auth/sign-in-lease";
import { addColumns, migrate, type SchemaStep } from "./schema";
import {
  CLIENT_METHODS,
  SESSION_CONTEXT_METHOD, sessionContextRequestSchema, type SessionContextRequest, type SessionContextSnapshot,
  ASSISTANT_METHOD, ASSISTANT_CHANGED, assistantRequestSchema, type AssistantRequest,
  PROJECTS_METHOD, PROJECTS_V3_METHOD, PROJECTS_V2_METHOD, LEGACY_PROJECTS_METHOD,
  PROJECTS_CHANGED,
  PROJECT_DEFAULTS_METHOD,
  PROJECT_DEFAULTS_CHANGED,
  projectDefaultsRequestSchema,
  type ProjectDefaults,
  type ProjectDefaultsRequest,
  PROJECT_USAGE_METHOD,
  projectUsageRequestSchema,
  type ProjectUsageRequest,
  projectRequestSchema,
  type ProjectRequest,
  BRANCH_CHANGED,
  BRANCH_METHOD,
  branchRequestSchema,
  type BranchRequest,
  QUEUE_CHANGED,
  QUEUE_METHOD,
  ELICITATION_ERRORS,
  ELICITATION_HISTORY_METHOD,
  ELICITATION_METHODS,
  elicitationHistoryRequestSchema,
  type ElicitationHistoryRequest,
  clientElicitationResolveParamsSchema,
  DISCARD_METHOD,
  CLIENT_REASSEMBLY,
  FRAGMENT_METHOD,
  MemoryPartialStore,
  SYNC,
  callSchema,
  clientAckParamsSchema,
  clientCloseParamsSchema,
  clientCommandParamsSchema,
  clientHelloParamsSchema,
  clientHostRenameParamsSchema,
  clientOlderParamsSchema,
  clientOpenParamsSchema,
  decode,
  discardParamsSchema,
  failure,
  queueRequestSchema,
  receiveFragment,
  splitMessage,
  success,
  uuid,
  type Call,
  type ClientHost,
  type HostModel,
  type ClientOpenResult,
  type ClientRecord,
  type ClientSession,
  type QueueRequest,
  type Reply,
} from "@axo/protocol";
import { z } from "zod";
import { hostDOName, type HostCommandOutcome, type HostNotice, type HostSubscription } from "./host-do";
import { sessionDOName, type ReadRequest, type ReadResult, type SessionBinding } from "./session-store";
import { CLOUD_HOST_KIND } from "./cloud-host";
import { clientKind, recordApiEvent } from "./observability";
import { stripDatalessImageBlocksFromRecords } from "./peer-transcript";

/**
 * One connected client (RFD0018, ClientDO): a browser tab or an app instance, named by
 * (account, clientId). It holds that client's single socket, follows each of the account's hosts
 * on its HostDO for as long as the socket is open, and serves the windows of the Sessions the
 * client has open, one batch at a time: the next batch goes only after the client acknowledges
 * the last.
 *
 * It never wakes itself (RFD0031): it runs when its client sends a frame, or when a HostDO or the
 * account calls it. A call that fails is made again at once, while it is awake.
 */

export function clientDOName(accountId: string, clientId: string): string {
  return `${uuid.parse(accountId)}:${clientId}`;
}

/**
 * The client id of a paired Mac following its account's other Macs (RFD0022). The Mac signs in
 * with its host credential, and its own Sessions are left out: it has them already.
 */
export function peerClientId(hostId: string): string {
  return `host-${uuid.parse(hostId)}`;
}

/** Whether a client id is a Mac's; the Worker gives one only to a Mac signed in with its credential. */
export function isPeerClientId(clientId: string): boolean {
  return clientId.startsWith("host-");
}

function peerHostOf(clientId: string): string | null {
  return isPeerClientId(clientId) ? clientId.slice("host-".length) : null;
}

/** What a protocol 3 client asks of its account socket (RFD0032). */
const PROTOCOL_3_METHODS = new Set<string>([
  CLIENT_METHODS.hello, CLIENT_METHODS.refresh, CLIENT_METHODS.renameHost,
  SESSION_CONTEXT_METHOD, ASSISTANT_METHOD, PROJECTS_METHOD, PROJECTS_V3_METHOD, PROJECTS_V2_METHOD, LEGACY_PROJECTS_METHOD, PROJECT_DEFAULTS_METHOD, PROJECT_USAGE_METHOD,
]);

/** Frames a client may send per second; acknowledgements count. */
const FRAMES_PER_SECOND = 60;

const attachmentSchema = z.object({
  accountId: uuid,
  clientId: z.string(),
  expiresAt: z.number(),
  /**
   * What the socket is signed in with, and until when the account last confirmed it (RFD0071).
   * A socket accepted before leases has neither, and closes at its next frame, in or out.
   */
  signIn: signInSchema.optional(),
  leaseUntil: z.number().default(0),
  window: z.number(),
  calls: z.number(),
  /**
   * In protocol 3 (RFD0032) this socket handles account data, including host listings and
   * projects. The client opens a socket on each HostDO for its sessions.
   */
  protocol: z.union([z.literal(2), z.literal(3)]).default(2),
  assistant: z.boolean().optional(),
  projects: z.boolean().optional(),
}).strict();
type Attachment = z.infer<typeof attachmentSchema>;

type HostRow = {
  host_id: string; host_generation: string; label: string; host_kind: string; model_json: string | null; online: number; last_seen_at: string;
};
/**
 * A Session the client has open. `acked` is the last cursor the client acknowledged, `sent` the
 * last one sent: a batch is outstanding while they differ. `read_id` is no longer used: read ids
 * live in memory (RFD0031).
 */
type OpenRow = { session_id: string; host_id: string; epoch: number | null; sent: number; acked: number; read_id: number; sent_at: number };

type AccountStub = {
  clientHosts(clientDO?: string): Promise<Array<Omit<ClientHost, "online">>>;
  unfollow(clientDO: string): Promise<void>;
  sessionContextRequest(request: SessionContextRequest, signIn: SignIn): Promise<SessionContextSnapshot | null>;
  assistantRequest(request: AssistantRequest, signIn: SignIn): Promise<AssistantOutcome>;
  projectRequest(request: ProjectRequest, signIn: SignIn): Promise<ProjectOutcome>;
  projectDefaultsRequest(request: ProjectDefaultsRequest, signIn: SignIn): Promise<ProjectDefaultsOutcome>;
  projectUsage(request: ProjectUsageRequest, signIn: SignIn): Promise<ProjectUsageOutcome>;
  renameHost(hostId: string, name: string): Promise<string | null>;
  confirmSignIn(signIn: SignIn, now: number): Promise<boolean>;
};
type HostStub = {
  subscribe(clientDO: string): Promise<HostSubscription>;
  unsubscribe(clientDO: string): Promise<void>;
  watch(clientDO: string, sessionId: string): Promise<Array<{ slot: string; snapshot: unknown }>>;
  unwatch(clientDO: string, sessionId: string): Promise<void>;
  command(method: string, params: unknown): Promise<HostCommandOutcome>;
  branchRequest(params: BranchRequest): Promise<HostCommandOutcome>;
  queueRequest(params: QueueRequest): Promise<HostCommandOutcome>;
  elicitationHistory(params: ElicitationHistoryRequest): Promise<HostCommandOutcome>;
  resolveElicitation(params: unknown): Promise<HostCommandOutcome>;
};
/** The head a Session's notices or reads last reported, in its epoch. */
type KnownHead = { epoch: number | null; head: number };
type SessionStub = { read(binding: SessionBinding, request: ReadRequest): Promise<ReadResult> };

const CLIENT_SCHEMA: readonly SchemaStep[] = [
  (sql) => {
    HTTPClientMailbox.migrate(sql);
    sql.exec(`CREATE TABLE IF NOT EXISTS client_identity (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), account_id TEXT NOT NULL, client_id TEXT NOT NULL)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS hosts (host_id TEXT PRIMARY KEY, host_generation TEXT NOT NULL, label TEXT NOT NULL,
      host_kind TEXT NOT NULL, online INTEGER NOT NULL, last_seen_at TEXT NOT NULL)`);
    addColumns(sql, "hosts", { model_json: "TEXT" });
    sql.exec(`CREATE TABLE IF NOT EXISTS open_sessions (session_id TEXT PRIMARY KEY, host_id TEXT NOT NULL, epoch INTEGER,
      sent INTEGER NOT NULL, acked INTEGER NOT NULL, read_id INTEGER NOT NULL, sent_at REAL NOT NULL)`);
  },
];

export class AxoClientDO extends DurableObject<Env> {
  private readonly partials = new MemoryPartialStore();
  private readonly httpMailbox: HTTPClientMailbox;
  private readonly attachmentCache = new WeakMap<ClientConnection, Attachment | null>();
  private rateWindow = 0;
  private rateCalls = 0;
  private cachedIdentity: { accountId: string; clientId: string } | null | undefined = undefined;
  private hostsCache: Map<string, HostRow> | null = null;
  private openCache: Map<string, OpenRow> | null = null;
  /**
   * The latest read per open Session: a reply to an older one is ignored. In memory, since a read
   * in flight keeps the object in memory, so no row is written before each read.
   */
  private readonly reads = new Map<string, number>();
  /**
   * Each open Session's head as last reported, so a notice that brings nothing new reads nothing.
   * Lost on eviction, which only costs one read.
   */
  private readonly heads = new Map<string, KnownHead>();
  /** Sessions currently awaiting openSession(): notify() updates heads without preempting the open read. */
  private readonly opening = new Set<string>();
  /** Monotonic transport generation so concurrent reconnects and stale forget() calls stay serialized. */
  private transportEpoch = 0;
  private forgetting: Promise<void> = Promise.resolve();
  /** What the Macs were asking when last followed, sent once the listing has gone (RFD0029). */
  private readonly elicitationCatchup = new ElicitationReplay();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    migrate(ctx.storage, CLIENT_SCHEMA);
    this.httpMailbox = new HTTPClientMailbox(ctx.storage);
  }

  // ─── Socket ────────────────────────────────────────────────────────────────

  async fetch(request: Request): Promise<Response> {
    const now = Date.now();
    const http = new URL(request.url).pathname === "/http";
    const expiresAt = Number(request.headers.get("X-Axo-Expiry"));
    const attachment = attachmentSchema.safeParse({
      accountId: request.headers.get("X-Axo-Account"),
      clientId: request.headers.get("X-Axo-Client"),
      expiresAt,
      signIn: signInOf(request) ?? undefined,
      // Every HTTPS request is signed in on its own, so an HTTP client's sign-in needs no lease.
      leaseUntil: http ? expiresAt : leaseFrom(now, expiresAt, signInLeaseMs(this.env)),
      window: now,
      calls: 0,
    });
    if (!attachment.success || !attachment.data.signIn || attachment.data.expiresAt <= now ||
        !this.bind(attachment.data.accountId, attachment.data.clientId))
      return new Response("Invalid internal identity", { status: 403 });
    if (http) return this.httpTransport(request, attachment.data);
    const myEpoch = ++this.transportEpoch;
    this.httpMailbox.end();
    await this.ctx.storage.deleteAlarm?.();
    // One socket per client: a reconnect replaces the old one and starts afresh.
    for (const old of this.ctx.getWebSockets()) old.close(4000, "Replaced");
    await this.forget(myEpoch);
    if (this.transportEpoch !== myEpoch) return new Response("Replaced", { status: 409 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server!);
    server!.serializeAttachment(attachment.data);
    this.attachmentCache.set(server!, attachment.data);
    this.rateWindow = now;
    this.rateCalls = 0;
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(socket: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    await this.processMessage(socket, raw);
  }

  private async processMessage(socket: ClientConnection, raw: string | ArrayBuffer): Promise<void> {
    const peer = this.peer(socket);
    const now = Date.now();
    if (!peer || peer.expiresAt <= now) return socket.close(4001, "Sign-in expired");
    if (peer.leaseUntil <= now && !(await this.renewSignIn(socket, peer))) return;
    if (typeof raw !== "string") return socket.close(1003, "Text required");
    if (now - this.rateWindow >= 1000) {
      this.rateWindow = now;
      this.rateCalls = 0;
    }
    this.rateCalls += 1;
    if (this.rateCalls > FRAMES_PER_SECOND) return socket.close(1008, "Rate limit");

    let decoded = decode(raw);
    if ("error" in decoded) return void this.send(socket, decoded.error);
    const frame = decoded.batch ? undefined : callSchema.safeParse(decoded.entries[0]);
    if (frame?.success && frame.data.method === DISCARD_METHOD) {
      const notice = discardParamsSchema.safeParse(frame.data.params);
      if (notice.success) this.partials.discard(notice.data.messageId);
      return;
    }
    if (frame?.success && frame.data.method === FRAGMENT_METHOD) {
      const outcome = receiveFragment(this.partials, frame.data.params, CLIENT_REASSEMBLY);
      if (outcome.status === "invalid") return socket.close(1008, `Invalid fragment: ${outcome.reason}`);
      if (outcome.status !== "complete") return;
      decoded = decode(outcome.raw, CLIENT_REASSEMBLY.messageBytes);
      if ("error" in decoded) return void this.send(socket, decoded.error);
    }
    if (decoded.batch) return void this.send(socket, failure(null, -32600, "Batches are not supported"));
    const call = callSchema.safeParse(decoded.entries[0]);
    if (!call.success) return void this.send(socket, failure(null, -32600, "Invalid Request"));
    const reply = await this.receive(socket, peer, call.data);
    if (reply && call.data.id !== undefined) this.send(socket, reply);
    // What the Macs are asking now follows the listing, as if just asked (RFD0029).
    if ((call.data.method === CLIENT_METHODS.hello || call.data.method === CLIENT_METHODS.refresh) && reply && "result" in reply)
      this.sendElicitations(socket);
    // What the open did not return follows it, in batches.
    if (call.data.method === CLIENT_METHODS.open && reply && "result" in reply)
      await this.pump(clientOpenParamsSchema.parse(call.data.params).sessionId);
  }

  async webSocketClose(socket: WebSocket): Promise<void> {
    if (!this.ctx.getWebSockets().some((other) => other !== socket) && !this.httpMailbox.active()) await this.forget();
  }

  async webSocketError(socket: WebSocket): Promise<void> {
    await this.webSocketClose(socket);
  }

  /** Only HTTP clients need lease cleanup; WebSocket clients never schedule an alarm (RFD0031). */
  async alarm(): Promise<void> {
    if (this.ctx.getWebSockets().some((socket) => socket.readyState === WebSocket.OPEN)) return;
    const deadline = this.httpMailbox.deadline();
    if (deadline === undefined) return;
    if (this.httpMailbox.active() && deadline > Date.now()) {
      await this.ctx.storage.setAlarm(deadline);
    } else {
      const epoch = this.transportEpoch;
      this.httpMailbox.end();
      await this.forget(epoch);
    }
  }

  /**
   * Asks the account whether the socket's sign-in still stands, and renews its lease if so. A
   * sign-out, an eviction, a revoked Mac, or an account that cannot be asked closes it.
   */
  private async renewSignIn(socket: ClientConnection, peer: Attachment): Promise<boolean> {
    const confirmed = peer.signIn !== undefined &&
      await this.account().confirmSignIn(peer.signIn, Date.now()).catch(() => false);
    if (!confirmed) {
      socket.close(4001, "Signed out");
      return false;
    }
    peer.leaseUntil = leaseFrom(Date.now(), peer.expiresAt, signInLeaseMs(this.env));
    this.savePeer(socket, peer);
    return true;
  }

  /**
   * The socket to write to, its sign-in confirmed within its lease (RFD0071): nothing reaches a
   * socket whose sign-in has ended. Undefined if there is none, or it was just closed.
   */
  private async signedInSocket(): Promise<ClientConnection | undefined> {
    const socket = this.socket();
    const peer = socket && this.peer(socket);
    if (!socket || !peer) return undefined;
    return peer.leaseUntil > Date.now() || await this.renewSignIn(socket, peer) ? socket : undefined;
  }

  /**
   * The account's hosts changed (a Mac paired or revoked): list them again and follow any new
   * one. False tells the account this client is gone.
   */
  async hostsChanged(): Promise<boolean> {
    const socket = await this.signedInSocket();
    if (!socket || !this.identity()) return false;
    if (this.peer(socket)?.protocol === 3) {
      this.send(socket, { jsonrpc: "2.0", method: CLIENT_METHODS.hosts, params: { hosts: await this.listHosts() } });
      return true;
    }
    await this.followHosts(socket, false);
    this.sendElicitations(socket);
    return true;
  }

  async assistantChanged(): Promise<void> {
    const socket = await this.signedInSocket();
    if (!socket) return;
    const peer = this.peer(socket);
    if (peer?.assistant && peer.signIn?.kind === "session" && this.isPerson())
      this.send(socket, { jsonrpc: "2.0", method: ASSISTANT_CHANGED, params: {} });
  }

  /** Only a person who opened the directory on this connection opts in to notices. */
  async projectsChanged(revision: number): Promise<void> {
    const socket = await this.signedInSocket();
    if (!socket) return;
    const peer = this.peer(socket);
    if (peer?.projects && peer.signIn?.kind === "session" && this.isPerson())
      this.send(socket, { jsonrpc: "2.0", method: PROJECTS_CHANGED, params: { revision } });
  }

  async projectDefaultsChanged(defaults: ProjectDefaults): Promise<void> {
    const socket = await this.signedInSocket();
    if (!socket) return;
    const peer = this.peer(socket);
    if (peer?.projects && peer.signIn?.kind === "session" && this.isPerson())
      this.send(socket, { jsonrpc: "2.0", method: PROJECT_DEFAULTS_CHANGED, params: defaults });
  }

  /** HTTPS carries exactly the same protocol-2 frames without opening a socket on watchOS. */
  private async httpTransport(request: Request, peer: Attachment): Promise<Response> {
    const input = await readHTTPClientRequest(request);
    const digest = request.headers.get("X-Axo-SignIn");
    if (!input || !digest) return json({ error: "Invalid HTTP client request" }, 400);
    if (input.action === "connect") {
      const myEpoch = ++this.transportEpoch;
      for (const old of this.ctx.getWebSockets()) old.close(4000, "Replaced");
      this.httpMailbox.end();
      await this.forget(myEpoch);
      if (this.transportEpoch !== myEpoch) return closedHTTPClient();
      this.httpMailbox.connect(input.connectionId, digest, peer, peer.expiresAt);
      this.rateWindow = Date.now();
      this.rateCalls = 0;
      await this.ctx.storage.setAlarm(this.httpMailbox.deadline()!);
      return json({ frames: [] });
    }
    const socket = this.httpMailbox.authorize(input.connectionId, digest, peer.expiresAt);
    if (!socket) return closedHTTPClient();
    if (input.action === "close") {
      socket.close();
      await this.forget();
      return json({ frames: [] });
    }
    const initialPage = this.httpMailbox.page(input.connectionId, input.after);
    if (!initialPage) return closedHTTPClient();
    if (input.action === "send") {
      await this.processMessage(socket, input.frame!);
    } else if (initialPage.frames.length > 0) {
      return json(initialPage);
    } else {
      await this.httpMailbox.wait(input.connectionId, input.after, true);
    }
    const page = this.httpMailbox.page(input.connectionId, input.after);
    // A replaced poll owns no cleanup: clearing subscriptions here could erase its successor.
    if (!page) return closedHTTPClient();
    return json(page);
  }

  // ─── Notices from HostDOs ──────────────────────────────────────────────────

  /** Notices from a HostDO; false tells it this client no longer follows it. */
  async notify(hostId: string, notices: HostNotice[]): Promise<boolean> {
    const socket = await this.signedInSocket();
    const host = this.host(hostId);
    if (!socket || !host) return false;
    const sessions: ClientSession[] = [];
    for (const notice of notices) {
      switch (notice.kind) {
        case "presence": {
          const nextOnline = notice.online ? 1 : 0;
          const nextGen = notice.hostGeneration ?? host.host_generation;
          const currentHost = this.host(hostId)!;
          if (currentHost.online !== nextOnline || currentHost.host_generation !== nextGen) {
            this.ctx.storage.sql.exec("UPDATE hosts SET online = ?, host_generation = COALESCE(?, host_generation) WHERE host_id = ?",
              nextOnline, notice.hostGeneration, hostId);
            this.ensureHostsLoaded().set(hostId, { ...currentHost, online: nextOnline, host_generation: nextGen });
          }
          this.send(socket, { jsonrpc: "2.0", method: CLIENT_METHODS.hosts, params: { hosts: this.hosts() } });
          break;
        }
        case "session":
          sessions.push(notice.session);
          if (this.open(notice.session.sessionId)?.host_id === hostId)
            this.noteHead(notice.session.sessionId, notice.session.epoch, notice.session.head);
          break;
        case "progress":
          if (this.open(notice.sessionId)?.host_id === hostId)
            this.send(socket, { jsonrpc: "2.0", method: CLIENT_METHODS.progress, params: { sessionId: notice.sessionId, slot: notice.slot, snapshot: notice.snapshot } });
          break;
        case "branches": {
          const peer = this.peer(socket);
          if (peer?.protocol === 2 && peer.signIn?.kind === "session" && this.isPerson() && this.open(notice.sessionId)?.host_id === hostId)
            this.send(socket, { jsonrpc: "2.0", method: BRANCH_CHANGED, params: { hostId, sessionId: notice.sessionId } });
          break;
        }
        case "queue": {
          const peer = this.peer(socket);
          if (peer?.protocol === 2 && peer.signIn?.kind === "session" && this.isPerson() && this.open(notice.sessionId)?.host_id === hostId)
            this.send(socket, { jsonrpc: "2.0", method: QUEUE_CHANGED, params: { hostId, sessionId: notice.sessionId, revision: notice.revision } });
          break;
        }
        case "epoch":
          if (this.open(notice.sessionId)?.host_id === hostId) this.noteHead(notice.sessionId, notice.epoch, notice.head);
          break;
        case "label": {
          const currentHost = this.host(hostId)!;
          if (currentHost.label !== notice.label) {
            this.ctx.storage.sql.exec("UPDATE hosts SET label = ? WHERE host_id = ?", notice.label, hostId);
            this.ensureHostsLoaded().set(hostId, { ...currentHost, label: notice.label });
          }
          this.send(socket, { jsonrpc: "2.0", method: CLIENT_METHODS.hosts, params: { hosts: this.hosts() } });
          break;
        }
        // Only people see what a Mac asks: a Mac following its peers does not (RFD0029).
        case "elicitationRequested":
          if (this.isPerson()) this.send(socket, { jsonrpc: "2.0", method: ELICITATION_METHODS.requested, params: { hostId, elicitation: notice.elicitation } });
          break;
        case "elicitationResolved":
          this.elicitationCatchup.resolve(notice.resolved.id);
          if (this.isPerson()) this.send(socket, { jsonrpc: "2.0", method: ELICITATION_METHODS.resolved, params: { hostId, ...notice.resolved } });
          break;
      }
    }
    if (sessions.length) this.send(socket, { jsonrpc: "2.0", method: CLIENT_METHODS.sessions, params: { hostId, sessions } });
    // Anything that moved an open Session's head or epoch may have records for it.
    const touched = new Set(notices.flatMap((notice) =>
      notice.kind === "session" ? [notice.session.sessionId] : notice.kind === "epoch" ? [notice.sessionId] : []));
    for (const sessionId of touched) {
      const open = this.open(sessionId);
      if (!open || open.host_id !== hostId) continue;
      const epochMoved = notices.some((notice) => notice.kind === "epoch" && notice.sessionId === sessionId && notice.epoch !== open.epoch)
        || notices.some((notice) => notice.kind === "session" && notice.session.sessionId === sessionId && notice.session.epoch !== null && open.epoch !== null && notice.session.epoch !== open.epoch);
      await this.pump(sessionId, epochMoved);
    }
    return true;
  }

  // ─── Client requests ───────────────────────────────────────────────────────

  private async receive(socket: ClientConnection, peer: Attachment, call: Call): Promise<Reply | null> {
    const id = call.id ?? null;
    if (peer.protocol === 3 && !PROTOCOL_3_METHODS.has(call.method)) return call.id === undefined ? null : failure(id, -32601, "Method not found; protocol 3 sends it to the host's socket");
    try {
      switch (call.method) {
        case CLIENT_METHODS.hello: {
          const params = clientHelloParamsSchema.safeParse(call.params);
          if (!params.success) return failure(id, -32602, "Invalid params");
          if (params.data.clientId !== peer.clientId) return failure(id, -32602, "clientId does not match the socket");
          // What still speaks protocol 2, before it is removed.
          recordApiEvent({ event: "client_hello", protocol: params.data.protocolVersion, client: clientKind(peer.clientId) });
          if (params.data.protocolVersion === 3) {
            if (peer.protocol !== 3) {
              peer.protocol = 3;
              this.savePeer(socket, peer);
            }
            return success(id, { hosts: await this.listHosts(), sessions: [] });
          }
          const sessions = await this.followHosts(socket, true);
          return success(id, { hosts: this.hosts(), sessions });
        }
        case CLIENT_METHODS.refresh: {
          if (peer.protocol === 3) return success(id, { hosts: await this.listHosts(), sessions: [] });
          const sessions = await this.followHosts(socket, true);
          return success(id, { hosts: this.hosts(), sessions });
        }
        case CLIENT_METHODS.open: {
          const params = clientOpenParamsSchema.safeParse(call.params);
          // A Mac reads back its own Sessions too: the archived ones it deleted (RFD0027).
          const ownSession = params.success && params.data.hostId === peerHostOf(this.identity()!.clientId);
          if (!params.success || !(ownSession || this.host(params.data.hostId))) return failure(id, -32602, "Invalid params");
          return success(id, await this.openSession(socket, params.data));
        }
        case CLIENT_METHODS.ack: {
          const params = clientAckParamsSchema.safeParse(call.params);
          if (params.success) await this.ack(params.data.sessionId, params.data.cursor);
          return null;
        }
        case CLIENT_METHODS.older: {
          const params = clientOlderParamsSchema.safeParse(call.params);
          const open = params.success ? this.open(params.data.sessionId) : undefined;
          if (!params.success || !open) return failure(id, -32602, "Invalid params");
          const read = await this.read(open, { epoch: open.epoch, before: params.data.before, limit: params.data.limit });
          if (read.kind === "reset") {
            const current = this.open(params.data.sessionId);
            if (current && (current.epoch === null || read.epoch > current.epoch)) {
              this.reset(socket, current, read);
              void this.pump(params.data.sessionId);
            }
            return success(id, { epoch: read.epoch, records: [], older: null });
          }
          return success(id, { epoch: read.epoch, records: this.recordsForClient(open.host_id, read.records), older: read.older });
        }
        case CLIENT_METHODS.close: {
          const params = clientCloseParamsSchema.safeParse(call.params);
          const open = params.success ? this.open(params.data.sessionId) : undefined;
          if (!open) return null;
          this.ctx.storage.sql.exec("DELETE FROM open_sessions WHERE session_id = ?", open.session_id);
          this.ensureOpenLoaded().delete(open.session_id);
          this.reads.delete(open.session_id);
          this.heads.delete(open.session_id);
          if (this.host(open.host_id)) await this.hostStub(open.host_id).unwatch(this.name(), open.session_id).catch(() => undefined);
          return null;
        }
        case SESSION_CONTEXT_METHOD: {
          if (!this.isPerson() || peer.signIn?.kind !== "session")
            return failure(id, ELICITATION_ERRORS.notAPerson, "Only a person can inspect session instructions.");
          const params = sessionContextRequestSchema.safeParse(call.params);
          if (!params.success || call.id === undefined) return failure(id, -32602, "Invalid session reference.");
          const snapshot = await this.account().sessionContextRequest(params.data, peer.signIn).catch(() => null);
          return snapshot ? success(id, snapshot) : failure(id, -32004, "Could not confirm session instructions.");
        }
        case ASSISTANT_METHOD: {
          if (!this.isPerson() || peer.signIn?.kind !== "session")
            return failure(id, ELICITATION_ERRORS.notAPerson, "Only a person can open the account assistant.");
          const params = assistantRequestSchema.safeParse(call.params);
          if (!params.success || call.id === undefined) return failure(id, -32602, "Invalid assistant request.");
          const outcome = await this.account().assistantRequest(params.data, peer.signIn)
            .catch(() => ({ error: { code: -32004, message: "Could not confirm the assistant session. Try again." } }));
          if ("error" in outcome) return failure(id, outcome.error.code, outcome.error.message);
          const current = this.peer(socket);
          if (current && !current.assistant) this.savePeer(socket, { ...current, assistant: true });
          return success(id, outcome.result);
        }
        case PROJECT_DEFAULTS_METHOD: {
          if (!this.isPerson() || peer.signIn?.kind !== "session")
            return failure(id, ELICITATION_ERRORS.notAPerson, "Only a person can manage project defaults");
          const params = projectDefaultsRequestSchema.safeParse(call.params);
          if (!params.success || call.id === undefined) return failure(id, -32602, "Invalid project defaults request");
          if (!peer.projects) {
            peer.projects = true;
            this.savePeer(socket, peer);
          }
          const outcome = await this.account().projectDefaultsRequest(params.data, peer.signIn)
            .catch((): ProjectDefaultsOutcome => ({ error: { code: -32004, message: "Could not confirm project defaults." } }));
          return "error" in outcome ? failure(id, outcome.error.code, outcome.error.message) : success(id, outcome.result);
        }
        case PROJECT_USAGE_METHOD: {
          if (!this.isPerson() || peer.signIn?.kind !== "session")
            return failure(id, ELICITATION_ERRORS.notAPerson, "Only a person can view project usage");
          const params = projectUsageRequestSchema.safeParse(call.params);
          if (!params.success || call.id === undefined) return failure(id, -32602, "Invalid project usage request");
          const outcome = await this.account().projectUsage(params.data, peer.signIn)
            .catch(() => ({ error: { code: -32004, message: "Could not read project usage." } }));
          return "error" in outcome ? failure(id, outcome.error.code, outcome.error.message) : success(id, outcome.result);
        }
        case LEGACY_PROJECTS_METHOD:
        case PROJECTS_V2_METHOD:
        case PROJECTS_V3_METHOD:
        case PROJECTS_METHOD: {
          if (!this.isPerson() || peer.signIn?.kind !== "session") return failure(id, ELICITATION_ERRORS.notAPerson, "Only a person can manage projects");
          const params = projectRequestSchema.safeParse(call.params);
          const legacy = call.method === LEGACY_PROJECTS_METHOD;
          const supportsModels = call.method === PROJECTS_METHOD;
          const supportsSymbols = supportsModels || call.method === PROJECTS_V3_METHOD;
          if (!params.success || call.id === undefined || (!supportsSymbols && "symbol" in params.data)
            || (!supportsModels && ("coordinatorModel" in params.data || "sessionModel" in params.data))
            || (legacy && (params.data.op === "coordinate" || params.data.op === "promote")))
            return failure(id, -32602, "Invalid project request");
          if (!peer.projects) {
            peer.projects = true;
            this.savePeer(socket, peer);
          }
          const outcome = await this.account().projectRequest(params.data, peer.signIn)
            .catch((): ProjectOutcome => ({ error: { code: -32004, message: "Could not confirm the project state. Refresh projects." } }));
          if ("error" in outcome) return failure(id, outcome.error.code, outcome.error.message);
          // Older tabs strictly validate the project shape for their method.
          if (!supportsModels) for (const project of outcome.result.projects) {
            delete project.coordinatorModel;
            delete project.sessionModel;
            if (!supportsSymbols) delete project.symbol;
            if (legacy) delete project.coordinator;
          }
          return success(id, outcome.result);
        }
        case BRANCH_METHOD: {
          if (!this.isPerson() || peer.signIn?.kind !== "session") return failure(id, ELICITATION_ERRORS.notAPerson, "Only a person can manage branches");
          const params = branchRequestSchema.safeParse(call.params);
          if (!params.success || !this.host(params.data.hostId)) return failure(id, -32602, "Invalid params");
          const outcome = await this.hostStub(params.data.hostId).branchRequest(params.data)
            .catch((): HostCommandOutcome => ({ error: { code: -32004, message: "Branch outcome unknown. Refresh the session." } }));
          return "error" in outcome ? failure(id, outcome.error.code, outcome.error.message, outcome.error.data) : success(id, outcome.result);
        }
        case QUEUE_METHOD: {
          if (!this.isPerson() || peer.signIn?.kind !== "session") return failure(id, ELICITATION_ERRORS.notAPerson, "Only a person can manage the queue");
          const params = queueRequestSchema.safeParse(call.params);
          if (!params.success || !this.host(params.data.hostId)) return failure(id, -32602, "Invalid params");
          const outcome = await this.hostStub(params.data.hostId).queueRequest(params.data)
            .catch((): HostCommandOutcome => ({ error: { code: -32004, message: "Queue outcome unknown. Refresh the queue." } }));
          return "error" in outcome ? failure(id, outcome.error.code, outcome.error.message, outcome.error.data) : success(id, outcome.result);
        }
        case CLIENT_METHODS.command: {
          const params = clientCommandParamsSchema.safeParse(call.params);
          if (!params.success || !this.host(params.data.hostId)) return failure(id, -32602, "Invalid params");
          // A call that throws may have reached the host: its outcome is unknown, not an
          // invitation to try again with a new commandId (RFD0024).
          const outcome = await this.hostStub(params.data.hostId)
            .command(params.data.method, params.data.params)
            .catch((): HostCommandOutcome => ({ error: { code: -32004, message: "Outcome unknown; reconcile commandId" } }));
          return "error" in outcome ? failure(id, outcome.error.code, outcome.error.message, outcome.error.data) : success(id, outcome.result);
        }
        case ELICITATION_HISTORY_METHOD: {
          if (!this.isPerson() || peer.signIn?.kind !== "session")
            return failure(id, ELICITATION_ERRORS.notAPerson, "Only a person can read question history");
          const params = elicitationHistoryRequestSchema.safeParse(call.params);
          if (!params.success || !this.host(params.data.hostId)) return failure(id, -32602, "Invalid params");
          const outcome = await this.hostStub(params.data.hostId).elicitationHistory(params.data);
          return "error" in outcome ? failure(id, outcome.error.code, outcome.error.message) : success(id, outcome.result);
        }
        case ELICITATION_METHODS.resolve: {
          // Only a person answers: a Mac's own credential cannot, for any Mac (RFD0029).
          if (!this.isPerson()) return failure(id, ELICITATION_ERRORS.notAPerson, "Only a person answers");
          const params = clientElicitationResolveParamsSchema.safeParse(call.params);
          const host = params.success ? this.host(params.data.hostId) : undefined;
          if (!params.success || !host) return failure(id, -32602, "Invalid params");
          const { hostId, elicitationId, action, sealed, content, device } = params.data;
          const outcome = await this.hostStub(hostId)
            .resolveElicitation({
              target: { hostId, hostGeneration: host.host_generation },
              elicitationId,
              action,
              ...(sealed ? { sealed } : {}),
              ...(content ? { content } : {}),
              ...(device ? { device } : {}),
            })
            .catch(() => ({ error: { code: -32004, message: "Outcome unknown" } }));
          return "error" in outcome ? failure(id, outcome.error.code, outcome.error.message) : success(id, outcome.result);
        }
        case CLIENT_METHODS.renameHost: {
          const params = clientHostRenameParamsSchema.safeParse(call.params);
          // In protocol 3 no host is followed here; the account knows which are its own.
          if (!params.success || (peer.protocol !== 3 && !this.host(params.data.hostId))) return failure(id, -32602, "Invalid params");
          const label = await this.account().renameHost(params.data.hostId, params.data.name);
          if (label === null) return failure(id, -32602, "Invalid params");
          const existing = this.host(params.data.hostId);
          if (existing && existing.label !== label) {
            this.ctx.storage.sql.exec("UPDATE hosts SET label = ? WHERE host_id = ?", label, params.data.hostId);
            this.ensureHostsLoaded().set(params.data.hostId, { ...existing, label });
          }
          return success(id, { label });
        }
        default:
          return failure(id, -32601, "Method not found");
      }
    } catch {
      return failure(id, -32603, "Unavailable; try again");
    }
  }

  /**
   * Opens a Session: the records after `have`, or the last `window` of them. The open counts as
   * acknowledged, and anything past it follows in batches.
   */
  private async openSession(socket: ClientConnection, params: z.infer<typeof clientOpenParamsSchema>): Promise<ClientOpenResult> {
    const sql = this.ctx.storage.sql;
    const readId = this.nextRead(params.sessionId);
    this.opening.add(params.sessionId);
    try {
      const existingOpen = this.open(params.sessionId);
      if (!existingOpen || existingOpen.host_id !== params.hostId) {
        sql.exec(`INSERT INTO open_sessions (session_id, host_id, epoch, sent, acked, read_id, sent_at) VALUES (?, ?, NULL, 0, 0, 0, 0)
          ON CONFLICT(session_id) DO UPDATE SET host_id = excluded.host_id`, params.sessionId, params.hostId);
        this.ensureOpenLoaded().set(params.sessionId, existingOpen
          ? { ...existingOpen, host_id: params.hostId }
          : { session_id: params.sessionId, host_id: params.hostId, epoch: null, sent: 0, acked: 0, read_id: 0, sent_at: 0 });
      }
      const open = this.open(params.sessionId)!;
      // Progress goes only to the clients watching a Session (RFD0031). A Mac reading back its own
      // archived Session follows no HostDO for itself, and there is nothing in progress there.
      const progress = this.host(params.hostId) ? this.watch(params.hostId, params.sessionId) : Promise.resolve([]);
      let read = params.have
        ? await this.read(open, { epoch: params.have.epoch, after: params.have.cursor, limit: SYNC.clientRecords })
        : await this.read(open, { epoch: null, last: params.window?.last ?? SYNC.defaultWindow, limit: SYNC.clientRecords });
      if (read.kind === "reset") {
        if (this.reads.get(params.sessionId) !== readId || !this.open(params.sessionId)) throw new Error("superseded");
        // The client's copy is from an older epoch: it drops past the cut, then reads on from there.
        this.send(socket, { jsonrpc: "2.0", method: CLIENT_METHODS.reset, params: { sessionId: params.sessionId, epoch: read.epoch, keep: read.keep } });
        read = await this.read(open, { epoch: read.epoch, after: Math.min(params.have!.cursor, read.keep), limit: SYNC.clientRecords });
      }
      const currentOpen = this.open(params.sessionId);
      if (read.kind === "reset" || this.reads.get(params.sessionId) !== readId || !currentOpen) throw new Error("superseded");
      const cursor = read.records.at(-1)?.cursor ?? (params.have ? Math.min(params.have.cursor, read.count) : read.count);
      const sentAt = Date.now();
      sql.exec("UPDATE open_sessions SET epoch = ?, sent = ?, acked = ?, sent_at = ? WHERE session_id = ?", read.epoch, cursor, cursor, sentAt, params.sessionId);
      this.ensureOpenLoaded().set(params.sessionId, { ...currentOpen, epoch: read.epoch, sent: cursor, acked: cursor, sent_at: sentAt });
      this.noteHead(params.sessionId, read.epoch, read.count);
      recordApiEvent({ event: "client_open", records: read.records.length });
      return {
        epoch: read.epoch,
        records: this.recordsForClient(open.host_id, read.records),
        cursor,
        older: params.have ? null : read.older,
        progress: await progress,
        // A copy that starts from nothing needs Pi's header line too (RFD0022).
        ...(params.have?.cursor === 0 && read.header !== null ? { header: read.header } : {}),
      };
    } finally {
      this.opening.delete(params.sessionId);
    }
  }

  private async ack(sessionId: string, cursor: number): Promise<void> {
    const open = this.open(sessionId);
    if (!open || cursor < open.acked || cursor > open.sent) return;
    if (open.acked !== cursor) {
      this.ctx.storage.sql.exec("UPDATE open_sessions SET acked = ? WHERE session_id = ?", cursor, sessionId);
      this.ensureOpenLoaded().set(sessionId, { ...open, acked: cursor });
    }
    if (cursor === open.sent) await this.pump(sessionId);
  }

  /**
   * Sends the next batch of an open Session, reading only when there is something to send
   * (RFD0031): no batch is outstanding and the Session's head is past what was sent, or the head
   * is unknown. With `epochMoved` it reads at once, outstanding batch or not, to learn where the
   * Session was cut. A batch outstanding for `SYNC.stallMs` is sent again.
   */
  private async pump(sessionId: string, epochMoved = false): Promise<void> {
    if (this.opening.has(sessionId)) return;
    const socket = this.socket();
    let open = this.open(sessionId);
    if (!socket || !open) return;
    if (!epochMoved && open.sent !== open.acked) {
      if (Date.now() - open.sent_at < SYNC.stallMs) return;
      // The client never acknowledged it; it ignores records it already holds.
      this.ctx.storage.sql.exec("UPDATE open_sessions SET sent = acked WHERE session_id = ?", sessionId);
      open = { ...open, sent: open.acked };
      this.ensureOpenLoaded().set(sessionId, open);
      recordApiEvent({ event: "client_stalled" });
    }
    if (!epochMoved && !hasNews(open, this.heads.get(sessionId))) return;
    const readId = this.nextRead(sessionId);
    const read = await this.read(open, { epoch: open.epoch, after: open.acked, limit: SYNC.clientRecords });
    const current = this.open(sessionId);
    if (!current || this.reads.get(sessionId) !== readId) return;
    if (read.kind === "reset") {
      if (current.epoch !== null && read.epoch <= current.epoch) return;
      this.reset(socket, current, read);
      return this.pump(sessionId);
    }
    this.noteHead(sessionId, read.epoch, read.count);
    if (current.epoch !== open.epoch || current.acked !== open.acked) return;
    if (current.sent !== current.acked || read.records.length === 0) {
      if (current.epoch === null && read.epoch !== null) {
        this.ctx.storage.sql.exec("UPDATE open_sessions SET epoch = ? WHERE session_id = ?", read.epoch, sessionId);
        this.ensureOpenLoaded().set(sessionId, { ...current, epoch: read.epoch });
      }
      return;
    }
    const cursor = read.records.at(-1)!.cursor;
    if (cursor <= current.acked) return;
    const sentAt = Date.now();
    this.ctx.storage.sql.exec("UPDATE open_sessions SET epoch = ?, sent = ?, sent_at = ? WHERE session_id = ?", read.epoch, cursor, sentAt, sessionId);
    this.ensureOpenLoaded().set(sessionId, { ...current, epoch: read.epoch, sent: cursor, sent_at: sentAt });
    this.send(socket, {
      jsonrpc: "2.0",
      method: CLIENT_METHODS.records,
      params: { sessionId, epoch: read.epoch, records: this.recordsForClient(open.host_id, read.records), cursor },
    });
  }

  private recordsForClient(hostId: string, records: ClientRecord[]): ClientRecord[] {
    return !this.isPerson() && this.host(hostId)?.host_kind === CLOUD_HOST_KIND
      ? stripDatalessImageBlocksFromRecords(records)
      : records;
  }

  private noteHead(sessionId: string, epoch: number | null, head: number): void {
    const prev = this.heads.get(sessionId);
    if (!prev || prev.epoch === null || (epoch !== null && (epoch > prev.epoch || (epoch === prev.epoch && head > prev.head)))) {
      this.heads.set(sessionId, { epoch, head });
    }
  }

  private nextRead(sessionId: string): number {
    const id = (this.reads.get(sessionId) ?? 0) + 1;
    this.reads.set(sessionId, id);
    return id;
  }

  /** Tells the client its copy was cut back, and continues in the new epoch from the cut. */
  private reset(socket: ClientConnection, open: OpenRow, read: Extract<ReadResult, { kind: "reset" }>): void {
    if (open.epoch !== null && read.epoch <= open.epoch) return;
    this.nextRead(open.session_id);
    const keep = Math.min(open.acked, read.keep);
    this.ctx.storage.sql.exec("UPDATE open_sessions SET epoch = ?, sent = ?, acked = ? WHERE session_id = ?", read.epoch, keep, keep, open.session_id);
    this.ensureOpenLoaded().set(open.session_id, { ...open, epoch: read.epoch, sent: keep, acked: keep });
    this.send(socket, { jsonrpc: "2.0", method: CLIENT_METHODS.reset, params: { sessionId: open.session_id, epoch: read.epoch, keep: read.keep } });
  }

  private read(open: OpenRow, request: ReadRequest): Promise<ReadResult> {
    const { accountId } = this.identity()!;
    const binding = { accountId, hostId: open.host_id, sessionId: open.session_id };
    const stub = this.ctx.exports.AxoSessionDO.getByName(sessionDOName(accountId, open.host_id, open.session_id)) as unknown as SessionStub;
    return stub.read(binding, request);
  }

  /**
   * The account's hosts, in protocol 3: the account remembers this client and says when they
   * change (RFD0031). Presence is the host sockets' to tell, so every host is listed offline.
   */
  private async listHosts(): Promise<ClientHost[]> {
    const self = peerHostOf(this.identity()!.clientId);
    return (await this.account().clientHosts(this.name())).filter((host) => host.hostId !== self).map((host) => ({ ...host, online: false }));
  }

  /**
   * Lists the account's hosts and subscribes to each, which also returns each host's index. A
   * host the account no longer lists is let go.
   */
  private async followHosts(socket: ClientConnection, hello: boolean): Promise<ClientSession[]> {
    const account = this.account();
    const self = peerHostOf(this.identity()!.clientId);
    const name = this.name();
    // The account remembers this client, and says when its hosts change (RFD0031).
    const listed = (await account.clientHosts(name)).filter((host) => host.hostId !== self);
    const sql = this.ctx.storage.sql;
    const sessions: ClientSession[] = [];
    const followed = new Set<string>();
    const catchup = this.elicitationCatchup.begin();
    await Promise.all(listed.map(async (host) => {
      try {
        // Subscribed until the socket closes; a call that fails is made again at once (RFD0031).
        const subscription = await this.hostStub(host.hostId).subscribe(name)
          .catch(() => this.hostStub(host.hostId).subscribe(name));
        followed.add(host.hostId);
        const hostGen = subscription.hostGeneration ?? host.hostGeneration;
        const modelJson = host.model === undefined ? null : JSON.stringify(host.model);
        const online = subscription.online ? 1 : 0;
        const existingHost = this.host(host.hostId);
        if (
          !existingHost ||
          existingHost.host_generation !== hostGen ||
          existingHost.label !== host.label ||
          existingHost.host_kind !== host.hostKind ||
          existingHost.model_json !== modelJson ||
          existingHost.online !== online ||
          existingHost.last_seen_at !== host.lastSeenAt
        ) {
          sql.exec(`INSERT INTO hosts (host_id, host_generation, label, host_kind, model_json, online, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(host_id) DO UPDATE SET host_generation = excluded.host_generation, label = excluded.label,
            host_kind = excluded.host_kind, model_json = excluded.model_json, online = excluded.online, last_seen_at = excluded.last_seen_at`,
            host.hostId, hostGen, host.label, host.hostKind, modelJson, online, host.lastSeenAt);
          this.ensureHostsLoaded().set(host.hostId, {
            host_id: host.hostId,
            host_generation: hostGen,
            label: host.label,
            host_kind: host.hostKind,
            model_json: modelJson,
            online,
            last_seen_at: host.lastSeenAt,
          });
        }
        sessions.push(...subscription.sessions);
        for (const elicitation of subscription.elicitations ?? []) {
          catchup.add(host.hostId, elicitation);
        }
      } catch {
        recordApiEvent({ event: "client_follow_failed" });
      }
    }));
    const listedIds = new Set(listed.map((host) => host.hostId));
    for (const hostId of [...this.ensureHostsLoaded().keys()]) {
      if (listedIds.has(hostId)) continue;
      sql.exec("DELETE FROM hosts WHERE host_id = ?", hostId);
      this.ensureHostsLoaded().delete(hostId);
      await this.hostStub(hostId).unsubscribe(name).catch(() => undefined);
    }
    if (!hello) {
      this.send(socket, { jsonrpc: "2.0", method: CLIENT_METHODS.hosts, params: { hosts: this.hosts() } });
      for (const hostId of followed) {
        const hostSessions = sessions.filter((session) => session.hostId === hostId);
        if (hostSessions.length) this.send(socket, { jsonrpc: "2.0", method: CLIENT_METHODS.sessions, params: { hostId, sessions: hostSessions } });
      }
      // The index heals what a lost notice left behind: read whatever an open Session is missing.
      for (const session of sessions) {
        const open = this.open(session.sessionId);
        if (!open || open.host_id !== session.hostId) continue;
        this.noteHead(session.sessionId, session.epoch, session.head);
        await this.pump(session.sessionId, session.epoch !== null && open.epoch !== null && session.epoch !== open.epoch);
      }
    }
    catchup.finish();
    return sessions;
  }

  /** The socket closed: let go of every host, the account, and every open Session. */
  private async forget(expectedEpoch = this.transportEpoch): Promise<void> {
    const work = this.forgetting.catch(() => undefined).then(async () => {
      if (expectedEpoch !== this.transportEpoch) return;
      const identity = this.identity();
      const sql = this.ctx.storage.sql;
      const hostsMap = this.ensureHostsLoaded();
      const hosts = [...hostsMap.keys()];
      if (hosts.length > 0) {
        sql.exec("DELETE FROM hosts");
        hostsMap.clear();
      }
      const openMap = this.ensureOpenLoaded();
      if (openMap.size > 0) {
        sql.exec("DELETE FROM open_sessions");
        openMap.clear();
      }
      this.opening.clear();
      this.elicitationCatchup.clear();
      this.partials.clear();
      this.reads.clear();
      this.heads.clear();
      if (!identity) return;
      const name = this.name();
      await Promise.allSettled([
        this.account().unfollow(name),
        ...hosts.map((hostId) => this.hostStub(hostId).unsubscribe(name)),
      ]);
    });
    this.forgetting = work;
    await work;
  }

  // ─── Helpers ───────────────────────────────────────────────────────────────

  /** A signed-in person's client, not a Mac following its peers. */
  private isPerson(): boolean {
    const identity = this.identity();
    return Boolean(identity) && peerHostOf(identity!.clientId) === null;
  }

  private sendElicitations(socket: ClientConnection): void {
    const asked = this.elicitationCatchup.take();
    if (!this.isPerson()) return;
    for (const { hostId, elicitation } of asked)
      this.send(socket, { jsonrpc: "2.0", method: ELICITATION_METHODS.requested, params: { hostId, elicitation } });
  }

  private send(socket: ClientConnection, value: unknown): boolean {
    const frames = splitMessage(JSON.stringify(value), crypto.randomUUID().replaceAll("-", ""));
    if (!frames) {
      recordApiEvent({ event: "relay_send_failed", reason: "too_large" });
      return false;
    }
    try {
      for (const frame of frames) socket.send(frame);
      return true;
    } catch {
      return false;
    }
  }

  private ensureHostsLoaded(): Map<string, HostRow> {
    if (!this.hostsCache) {
      this.hostsCache = new Map();
      for (const row of this.ctx.storage.sql.exec<HostRow>("SELECT * FROM hosts ORDER BY host_id").toArray()) {
        this.hostsCache.set(row.host_id, row);
      }
    }
    return this.hostsCache;
  }

  private ensureOpenLoaded(): Map<string, OpenRow> {
    if (!this.openCache) {
      this.openCache = new Map();
      for (const row of this.ctx.storage.sql.exec<OpenRow>("SELECT * FROM open_sessions").toArray()) {
        this.openCache.set(row.session_id, row);
      }
    }
    return this.openCache;
  }

  private hosts(): ClientHost[] {
    return [...this.ensureHostsLoaded().values()]
      .sort((a, b) => (a.host_id < b.host_id ? -1 : a.host_id > b.host_id ? 1 : 0))
      .map((row) => ({
        hostId: row.host_id, hostGeneration: row.host_generation, label: row.label, hostKind: row.host_kind,
        ...(row.model_json === null ? {} : { model: JSON.parse(row.model_json) as HostModel }),
        online: row.online === 1, lastSeenAt: row.last_seen_at,
      }));
  }

  private host(hostId: string): HostRow | undefined {
    return this.ensureHostsLoaded().get(hostId);
  }

  private open(sessionId: string): OpenRow | undefined {
    return this.ensureOpenLoaded().get(sessionId);
  }

  private openRows(): OpenRow[] {
    return [...this.ensureOpenLoaded().values()];
  }

  /** This ClientDO's name, as HostDOs and the account call it back. */
  private name(): string {
    const { accountId, clientId } = this.identity()!;
    return clientDOName(accountId, clientId);
  }

  /** Watches an open Session on its host and returns its progress; a failed call is made again at once. */
  private watch(hostId: string, sessionId: string): Promise<Array<{ slot: string; snapshot: unknown }>> {
    const host = this.hostStub(hostId);
    return host.watch(this.name(), sessionId)
      .catch(() => host.watch(this.name(), sessionId))
      .catch(() => []);
  }

  private account(): AccountStub {
    return this.ctx.exports.AxoAccountDirectory.getByName(this.identity()!.accountId) as unknown as AccountStub;
  }

  private hostStub(hostId: string): HostStub {
    return this.ctx.exports.AxoHostDO.getByName(hostDOName(this.identity()!.accountId, hostId)) as unknown as HostStub;
  }

  private socket(): ClientConnection | undefined {
    return this.ctx.getWebSockets().find((socket) =>
      socket.readyState === WebSocket.OPEN && (this.peer(socket)?.expiresAt ?? 0) > Date.now()) ?? this.httpMailbox.active();
  }

  private savePeer(socket: ClientConnection, peer: Attachment): void {
    socket.serializeAttachment(peer);
    this.attachmentCache.set(socket, peer);
  }

  private peer(socket: ClientConnection): Attachment | null {
    const cached = this.attachmentCache.get(socket);
    if (cached !== undefined) return cached;
    const parsed = attachmentSchema.safeParse(socket.deserializeAttachment());
    const value = parsed.success ? parsed.data : null;
    this.attachmentCache.set(socket, value);
    return value;
  }

  private identity(): { accountId: string; clientId: string } | undefined {
    if (this.cachedIdentity === undefined) {
      const row = this.ctx.storage.sql.exec<{ account_id: string; client_id: string }>(
        "SELECT account_id, client_id FROM client_identity WHERE singleton = 1").toArray()[0];
      this.cachedIdentity = row ? { accountId: row.account_id, clientId: row.client_id } : null;
    }
    return this.cachedIdentity ?? undefined;
  }

  private bind(accountId: string, clientId: string): boolean {
    const identity = this.identity();
    if (!identity) {
      this.ctx.storage.sql.exec("INSERT INTO client_identity (singleton, account_id, client_id) VALUES (1, ?, ?)", accountId, clientId);
      this.cachedIdentity = { accountId, clientId };
      return true;
    }
    return identity.accountId === accountId && identity.clientId === clientId;
  }
}

/** Whether an open Session may have records its client doesn't: its head is past what was sent, or unknown. */
export function hasNews(open: Pick<OpenRow, "epoch" | "sent">, known: KnownHead | undefined): boolean {
  return known === undefined || known.epoch !== open.epoch || known.head > open.sent;
}
