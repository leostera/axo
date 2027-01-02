import { QueuePreference, maxMessageBytes, revisedFollowUp, type FollowUp } from "./follow-ups.ts";
import { QUEUE_CONFLICT, type BranchMutation, type BranchRequest, type BranchSnapshot, type QueueRequest, type QueueSnapshot } from "@axo/protocol";
import { PROJECT_CONFLICT, PROJECT_SESSION_PENDING, resolveProjectModel, type Project, type ProjectDefaults, type ProjectDefaultsPatch, type ProjectDefaultsRequest, type ProjectModel, type ProjectRef, type ProjectRequest, type ProjectSnapshot, type ProjectUsageRequest, type ProjectUsageResult } from "@axo/protocol";
import type { AssistantRequest, AssistantSnapshot, SessionContextRequest, SessionContextSnapshot } from "@axo/protocol";
import { assistantFailure, cloudProviderMessage, cloudProviderRequired, prepareAssistant, type AssistantRef } from "./assistant.ts";
import { hasConnectedCloudModels } from "./providers.ts";
import { matchingSkills, mentionsSkill, skillName, skillPrompt } from "./skills.ts";
import { ChatTranscript, type Delivery, type TranscriptRecord } from "./transcript.ts";
import { ConversationFeed } from "./feed.ts";
import type { ElicitationHistory, ElicitationHistoryRequest } from "@axo/protocol";
import { ChatCache, type ChatSnapshot } from "./cache.ts";
import type {
  AccountEvents,
  AppRemoteResult,
  ClientHello,
  ClientHost,
  ClientOpenResult,
  ClientSession,
  Elicitation,
  ElicitationAnswer,
  HostRef,
  OlderPage,
  OpenRequest,
  SessionStatus,
} from "@axo/app";
import { AxoRpcError, sealInput, type DeviceProof } from "@axo/app";
import { ASSET_LIMITS, ELICITATION_ERRORS, assetTypeOf, forkHarnessUnavailableSchema, hostV1Methods, type AgentKind, type Attachment, type ElicitationContent, type HostMethodParams, type HostModel, type MessageOrigin, type PiCommand, type PiModel, type PiRuntime, type Sealed, type ThinkingLevel } from "@axo/protocol";
import { AssetTransfer, assetSizeError } from "./asset-transfer.ts";
import { safeFileName, type UploadAsset } from "./assets.ts";

/** The coding agents a chat can run, as a Mac names them (RFD0072). */
export type CodingAgent = AgentKind;
export const CODING_AGENTS: readonly { agent: CodingAgent; label: string }[] = [
  { agent: "pi", label: "Pi" },
  { agent: "codex", label: "Codex" },
  { agent: "opencode", label: "OpenCode" },
  { agent: "claude-code", label: "Claude Code" },
];
const agentLabels = new Map(CODING_AGENTS.map(({ agent, label }) => [agent, label]));

export function agentLabel(agent: CodingAgent | undefined): string {
  return agent ? agentLabels.get(agent) ?? agent : "Unknown";
}

/**
 * The browser's chats: a port of the phone's `PhoneWorkbench` and `HostWorkbenchModel`, on the
 * account's one socket (RFD0018). Every Mac and every chat is listed and kept current; the chat
 * on screen is open, so its new records arrive as they are written. A chat is a Session with an
 * agent in it; a new chat exists only once its first message is sent. History is read newest
 * first, a page at a time, and only as far back as the person scrolls.
 */

export { maxMessageBytes };
/** Sessions active within this window (or working / needing attention) stay warm in memory. */
export const ACTIVE_RETENTION_WINDOW_MS = 15 * 60_000;
/** Upper safety cap on hydrated active sessions kept in JS memory. */
export const MAX_HYDRATED_ACTIVE_CHATS = 24;
/** Bounded LRU of opened Earlier (inactive) sessions kept warm in JS memory. */
export const MAX_HYDRATED_EARLIER_CHATS = 10;
/** Short debounce for the first snapshot after load; steady-state writes are throttled below. */
const CACHE_INITIAL_DEBOUNCE_MS = 300;
/**
 * Minimum interval between background localStorage writes.
 * Safari backs localStorage with a SQLite WAL that does not checkpoint under continuous writes;
 * keeping 30s of quiet between background flushes lets WebKit checkpoint cleanly while pagehide
 * and visibilitychange still flush synchronously on reload/tab-switch.
 */
const CACHE_MIN_INTERVAL_MS = 30_000;

/** A chat as the menu and the conversation show it. */
export interface Session {
  readonly hostId: string;
  readonly sessionId: string;
  readonly name: string | null;
  readonly emoji: string | null;
  readonly purpose?: string;
  readonly statusText?: string;
  /** The last component of its folder on the Mac; never the path (RFD0038). */
  readonly folderName: string | null;
  readonly hasAgent: boolean;
  readonly agent?: CodingAgent;
  /** Unix seconds. */
  readonly createdAt: number | null;
  /** Unix seconds of the latest completed message. */
  readonly lastMessageAt: number | null;
  readonly archived: boolean;
  readonly status: SessionStatus | null;
  /** ISO-8601 timestamp when the session entered its current working or idle state. */
  readonly statusChangedAt?: string;
  /** Runtime-only cloud epoch & cursor head from the live listing (never persisted to cache). */
  readonly epoch?: number | null;
  readonly head?: number;
  /** The model and thinking level its Pi runs, once Pi has said (RFD0033). */
  readonly pi?: PiRuntime;
}

/** A linked computer of the account, with its chats. */
export interface Host {
  readonly hostId: string;
  readonly hostGeneration: string;
  readonly label: string;
  readonly hostKind: string;
  /** Hardware model, when the host reports one. */
  readonly model?: HostModel;
  readonly status: "online" | "offline";
  readonly lastSeenAt: string;
  readonly sessions: Session[];
}

type CreatedSession = {
  sessionId: string;
  name?: string;
  emoji?: string | null;
  folderName?: string | null;
  createdAt?: number;
};

type ForkSnapshot = HostMethodParams<"axo.remote.session.fork.plan">;
type ForkPlan = AppRemoteResult<"axo.remote.session.fork.plan">;
type ForkParams = HostMethodParams<"axo.remote.session.fork">;
type ForkAttempt = { params: ForkParams; agent: CodingAgent };

type ForkStage =
  | { kind: "planning" }
  | { kind: "planFailed" }
  | { kind: "ready"; plan: ForkPlan; chosen?: CodingAgent }
  | { kind: "sending" | "uncertain"; attempt: ForkAttempt };

interface HostFork {
  readonly destination: string;
  readonly source: HostRef;
  readonly selection: Extract<Selection, { kind: "chat" }>;
  readonly snapshot: ForkSnapshot;
  readonly needsFolder: boolean;
  readonly stage: ForkStage;
  readonly error?: string;
}

function forkHarnessRejected(error: unknown): boolean {
  return error instanceof AxoRpcError && error.code !== -32004
    && forkHarnessUnavailableSchema.safeParse(error.data).success;
}

function forkKey(source: HostRef, snapshot: ForkSnapshot): string {
  return [source.hostId, source.hostGeneration, snapshot.sessionId, snapshot.target.hostId, snapshot.target.hostGeneration].join("/");
}

const chooseDestinationFolder = "Choose a destination folder";

/** What the workbench needs of the account's socket (`AccountConnection`). */
export interface AccountLink {
  readonly hello: ClientHello;
  readonly active: boolean;
  refresh(): Promise<ClientHello>;
  renameHost(hostId: string, name: string): Promise<string>;
  open(request: OpenRequest): Promise<ClientOpenResult>;
  queue?(request: QueueRequest): Promise<QueueSnapshot>;
  elicitationHistory?(request: ElicitationHistoryRequest): Promise<ElicitationHistory>;
  branches?(request: BranchRequest): Promise<BranchSnapshot>;
  sessionContext?(request: SessionContextRequest): Promise<SessionContextSnapshot>;
  assistant?(request: AssistantRequest): Promise<AssistantSnapshot>;
  projects?(request: ProjectRequest): Promise<ProjectSnapshot>;
  projectDefaults?(request: ProjectDefaultsRequest): Promise<ProjectDefaults>;
  projectUsage?(request: ProjectUsageRequest): Promise<ProjectUsageResult>;
  older(sessionId: string, before: number, limit: number): Promise<OlderPage>;
  closeSession(sessionId: string): void;
  resolveElicitation(hostId: string, elicitationId: string, action: ElicitationAnswer, device: DeviceProof | undefined, sealed?: Sealed, content?: ElicitationContent): Promise<void>;
  command(method: "axo.remote.agents.list", params: { target: HostRef }): Promise<{ agents: CodingAgent[] }>;
  command(method: "axo.remote.agents.models", params: { target: HostRef; agent: CodingAgent }): Promise<{ models: PiModel[] }>;
  command(method: "axo.remote.session.create", params: { target: HostRef; agent?: CodingAgent }): Promise<{ session: CreatedSession }>;
  command(method: "axo.remote.session.fork.plan", params: ForkSnapshot): Promise<ForkPlan>;
  command(method: "axo.remote.session.fork", params: ForkParams): Promise<{ session: CreatedSession }>;
  command(method: "axo.remote.session.prompt", params: { target: HostRef; sessionId: string; text: string; commandId: string; attachments?: Attachment[]; delivery?: Delivery }): Promise<unknown>;
  command(method: "axo.remote.session.close", params: { target: HostRef; sessionId: string }): Promise<AppRemoteResult<"axo.remote.session.close">>;
  command(method: "axo.remote.session.restart", params: { target: HostRef; sessionId: string }): Promise<unknown>;
  command(method: "axo.remote.session.commands", params: { target: HostRef; sessionId: string }): Promise<{ commands: PiCommand[] }>;
  command(method: "axo.remote.session.models", params: { target: HostRef; sessionId: string }): Promise<{ models: PiModel[] }>;
  command(method: "axo.remote.session.model.set", params: { target: HostRef; sessionId: string } & ModelChange): Promise<unknown>;
  command(method: "axo.remote.session.key", params: { target: HostRef; sessionId: string; key: "escape" | "enter" }): Promise<unknown>;
  command(method: "axo.remote.session.stop", params: { target: HostRef; sessionId: string; turnId?: string; seen?: string; commandIds?: string[] }): Promise<{ stopped: boolean }>;
  close(): void;
}

/** What the workbench needs of the account's API (`RemoteAxoApi`). */
export interface ChatBackend {
  connect(clientId: string, events: AccountEvents): Promise<AccountLink>;
}

/** This tab's client id: kept while the tab lives, and renewed when another tab took it. */
export interface ClientIdentity {
  current(): string;
  renew(): string;
}

export type Link = "connecting" | "connected" | "reconnecting" | "idle";

/** What a Mac's agent asks the person (RFD0029), until it is resolved. */
export interface AskedQuestion {
  readonly hostId: string;
  readonly elicitation: Elicitation;
  /** This tab sent an answer and waits to hear it was taken. */
  answering: ElicitationAnswer | null;
}

export type PendingState =
  /** On its way to the Mac. */
  | "sending"
  /** The Mac took it; the agent will record it shortly. */
  | "sent"
  /** Taken while the agent was busy: in the log, waiting for the reply to end or for its next step. */
  | "queued"
  /** The agent is still starting and could not take it yet: sent again, with its commandId, until it can. */
  | "waking"
  /** The Mac did not say whether it took it: it is sent again, with its commandId, until it does. */
  | "uncertain"
  /** Refused; retained when restoring it would overwrite the next draft. */
  | "failed";

interface Submission {
  key: string;
  selection: Selection;
  readonly draft: string;
  readonly files: readonly DraftAttachment[];
  prompt: PendingPrompt;
}

export interface PendingPrompt {
  /** Its commandId: the Mac takes it at most once, and its receipt in the log retires it. */
  readonly id: string;
  readonly text: string;
  /** Frozen at submission so retries use the same command even after navigating. */
  readonly skill?: string;
  /** Files already in the account's assets, fetched by the Mac before Pi gets the prompt (RFD0030). */
  readonly attachments: readonly Attachment[];
  /** Whether a busy agent takes it after its reply or at its next step. */
  readonly delivery: Delivery;
  state: PendingState;
}

/** A message the agent has not recorded yet, as the conversation shows it. */
export interface WaitingPrompt {
  /** Its commandId. */
  readonly id: string;
  readonly text: string;
  readonly files: readonly string[];
  readonly delivery: Delivery;
  readonly state: PendingState;
  /** Sent from this tab: it can be taken off the screen once its fate is unknown. */
  readonly mine: boolean;
  /** Optional first-class structured origin carried from queued host entries. */
  readonly origin?: MessageOrigin;
}

/** A new model, thinking level, or both, for a Session's Pi. */
export type ModelChange = { model?: { provider: string; id: string }; thinkingLevel?: ThinkingLevel };

/** What a Session's Pi can run or switch to, as last read, while it is read, or why it could not be. */
export type Loadable<T> = { kind: "loading" } | { kind: "loaded"; items: T[] } | { kind: "failed"; message: string };

/** A file in the message box: uploading to the account, ready to send, or refused. */
export interface DraftAttachment {
  readonly id: string;
  readonly file: Blob;
  readonly name: string;
  readonly mimeType: string;
  readonly size: number;
  readonly transfer: AssetTransfer;
  progress: string;
  state: "uploading" | "ready" | "failed";
  uploaded: Attachment | null;
  error: string | null;
}

/** How long an uncertain message waits before it is sent again, and how often it is. */
export const RETRY_DELAY_MS = 3_000;
export const MAX_RETRIES = 40;
/** How long "Restarting…" shows when no listing ever shows the agent leave ready. */
export const RESTART_SETTLE_MS = 20_000;

export type HistoryState =
  | { kind: "none" }
  | { kind: "loading" }
  | { kind: "loaded"; records: number; hasOlder: boolean }
  | { kind: "loadingOlder"; records: number }
  | { kind: "failed"; message: string };

export class Chat {
  /** Cached records are a preview, replaced by a fresh socket snapshot before interaction. */
  cached = false;
  transcript: ChatTranscript | null = null;
  /** Its conversation's rows, kept while it is on screen (RFD0040). */
  readonly feed = new ConversationFeed();
  pending: PendingPrompt[] = [];
  history: HistoryState = { kind: "none" };
  stopping = false;
  /** Working was inferred locally from live progress or live unsettled records while host status lagged. */
  inferredWorking = false;
  /** A restart was asked for and the agent is not ready again yet. */
  restarting = false;
  /** The restart has been seen to take the agent down (or start it); its next `ready` ends it. */
  restartLeftReady = false;
  /** The slash commands its Pi runs, read when the `/` list opens. */
  commands: Loadable<PiCommand> | null = null;
  /** The models its Pi can switch to, read when the model menu opens. */
  models: Loadable<PiModel> | null = null;
  /** The epoch the records held belong to. */
  epoch: number | null = null;
  /** The `before` of the next older page, or null when the start is held. */
  older: number | null = null;
  /** Only the newest open operation may install its snapshot. */
  openRequest: object | null = null;
  /** Only the newest older-history page request may update the transcript. */
  olderRequest: object | null = null;

  /** Keep the host's order, substituting the original text for commands sent by this tab. */
  get waiting(): WaitingPrompt[] {
    const mine = new Map(this.pending.map(p => [p.id, p]));
    const rows = (this.transcript?.queued ?? []).map((prompt): WaitingPrompt => {
      const original = mine.get(prompt.commandId);
      mine.delete(prompt.commandId);
      return {
        id: prompt.commandId,
        text: original?.text ?? prompt.text,
        files: original?.attachments.map(f => f.name) ?? prompt.files,
        delivery: prompt.delivery,
        state: "queued",
        mine: !!original,
        ...(prompt.origin ? { origin: prompt.origin } : {}),
      };
    });
    for (const prompt of mine.values()) {
      rows.push({ id: prompt.id, text: prompt.text, files: prompt.attachments.map(file => file.name),
        delivery: prompt.delivery, state: prompt.state, mine: true });
    }
    return rows;
  }

  /** Queued commands stay by the input while the transcript scrolls. */
  get feedPending(): WaitingPrompt[] {
    return this.waiting.filter(prompt => prompt.state !== "queued");
  }
}

/**
 * The open chat, or a new one waiting for its first message on the open Mac, in its home folder.
 */
export type Selection = { kind: "chat"; sessionId: string } | { kind: "new"; projectId?: string; coordinator?: boolean; assistant?: true; draftScope?: string; ignoreProjectModel?: true };

export type SendOutcome =
  | { kind: "sent" }
  /** Nothing was sent; the words are back in the box and `failure` says why. */
  | { kind: "failed" }
  /** The connection dropped while sending: it may have arrived. Not sent again on its own. */
  | { kind: "uncertain" };

export type Answer = { kind: "yes" } | { kind: "no" } | { kind: "text"; text: string };

export interface ChatMenuEntry {
  readonly host: Host;
  readonly session: Session;
}

/** Small initial tail window on open so switching sessions stays O(1) and paints immediately. */
export const initialPageSize = 20;
/** Page size when scrolling up for older history. */
export const historyPageSize = 50;
const defaultReconnectDelays = [500, 1_000, 2_000, 5_000, 15_000];

export function isChat(session: Session): boolean {
  return session.hasAgent && !session.archived;
}

export function chatTitle(session: Session | null | undefined): string {
  return session ? session.name ?? "Session" : "New chat";
}

/**
 * When a chat was last active, in milliseconds: its latest completed message, or its creation for
 * a chat with none yet, as the Mac's recent list orders them. Activity is a finished message, not
 * streaming, so chats move when a turn produces something rather than on every token.
 */
export function lastActivity(session: Session): number {
  return Math.max(session.lastMessageAt ?? 0, session.createdAt ?? 0) * 1000;
}
const activity = lastActivity;

/** Last active first; among chats as recent, the newer one first. */
function moreRecent(a: ChatMenuEntry, b: ChatMenuEntry): number {
  return activity(b.session) - activity(a.session)
    || (b.session.createdAt ?? 0) - (a.session.createdAt ?? 0)
    || b.session.sessionId.localeCompare(a.session.sessionId)
    || a.host.hostId.localeCompare(b.host.hostId);
}

/** Every chat on every Mac, the most recently active first: the menu's recent list. */
export function recentChatList(hosts: readonly Host[]): ChatMenuEntry[] {
  return hosts.flatMap(host => host.sessions.filter(isChat).map(session => ({ host, session }))).sort(moreRecent);
}

export const sessionStatusNames = {
  working: "Working", needsAttention: "Needs you", ready: "Ready", starting: "Starting",
  unavailable: "Unavailable", offline: "Offline", unknown: "Unknown",
} as const;

export interface SessionActivity {
  readonly status: keyof typeof sessionStatusNames;
  readonly working: boolean;
}

/** A pending question and a running command are independent. Silence doesn't end a run. */
export function sessionActivity(
  { host, session }: ChatMenuEntry,
  asking?: ReadonlySet<string>,
  running?: ReadonlySet<string>,
): SessionActivity {
  if (host.status === "offline") return { status: "offline", working: false };
  const reported = session.status ?? "unknown";
  const needsYou = Boolean(asking?.has(session.sessionId));
  if (reported === "unavailable") {
    return { status: needsYou ? "needsAttention" : "unavailable", working: false };
  }
  const working = reported === "working" || reported === "starting" || Boolean(running?.has(session.sessionId));
  const status = needsYou
    ? "needsAttention"
    : reported === "needsAttention"
      ? "needsAttention"
      : reported === "starting"
        ? "starting"
        : working
          ? "working"
          : reported;
  return { status, working };
}

/** Display-title order must not depend on live activity timestamps, even when titles compare equal. */
export function compareChatTitles(a: ChatMenuEntry, b: ChatMenuEntry): number {
  return chatTitle(a.session).trimStart().localeCompare(chatTitle(b.session).trimStart(), undefined, { sensitivity: "base", numeric: true })
    || a.host.hostId.localeCompare(b.host.hostId)
    || a.session.sessionId.localeCompare(b.session.sessionId);
}

/** Workspace priority group index: 0 = Needs you, 1 = Working, 2 = Idle. */
export function workspaceGroupRank(status: keyof typeof sessionStatusNames): 0 | 1 | 2 {
  switch (status) {
    case "needsAttention": return 0;
    case "working":
    case "starting": return 1;
    default: return 2;
  }
}

export type ProjectArchiveTarget =
  | { readonly kind: "chat"; readonly hostId: string; readonly sessionId: string }
  | { readonly kind: "new"; readonly projectId: string };

/**
 * Fallback destination after archiving or losing the currently active session in an active project:
 * 1. The project's non-archived coordinator (if it exists and isn't the archived session).
 * 2. Otherwise, the next non-archived session in the project in workspace order (Needs you -> Working A–Z -> Idle recent).
 * 3. Otherwise, the project's own New Chat so the user stays in the project workspace.
 */
export function projectArchiveFallback(
  project: Project | undefined,
  recentChats: readonly ChatMenuEntry[],
  archived: ProjectRef,
  asking?: ReadonlySet<string>,
  working?: ReadonlySet<string>,
): ProjectArchiveTarget | null {
  if (!project || project.archived) return null;
  const isArchived = (hostId: string, sessionId: string) =>
    hostId === archived.hostId && sessionId === archived.sessionId;
  const memberKeys = new Set(project.sessions.map(ref => `${ref.hostId}/${ref.sessionId}`));
  const remaining = recentChats.filter(entry =>
    memberKeys.has(chatKey(entry)) && !isArchived(entry.host.hostId, entry.session.sessionId),
  );

  const lead = project.coordinator;
  if (lead && !isArchived(lead.hostId, lead.sessionId)) {
    const coordinator = remaining.find(entry =>
      entry.host.hostId === lead.hostId && entry.session.sessionId === lead.sessionId,
    ) ?? recentChats.find(entry =>
      entry.host.hostId === lead.hostId && entry.session.sessionId === lead.sessionId && !isArchived(entry.host.hostId, entry.session.sessionId),
    );
    if (coordinator) {
      return { kind: "chat", hostId: coordinator.host.hostId, sessionId: coordinator.session.sessionId };
    }
  }

  if (remaining.length > 0) {
    const groups: [ChatMenuEntry[], ChatMenuEntry[], ChatMenuEntry[]] = [[], [], []];
    for (const entry of remaining) {
      groups[workspaceGroupRank(sessionActivity(entry, asking, working).status)].push(entry);
    }
    groups[1].sort(compareChatTitles);
    const next = groups[0][0] ?? groups[1][0] ?? groups[2][0];
    if (next) return { kind: "chat", hostId: next.host.hostId, sessionId: next.session.sessionId };
  }

  return { kind: "new", projectId: project.id };
}

/** A chat's key in the menu. */
export function chatKey(entry: ChatMenuEntry): string {
  return `${entry.host.hostId}/${entry.session.sessionId}`;
}

/** A short age for a row, as the Mac's sidebar shows: "now", "5m", "3h", "2d", "4w". */
export function shortAge(time: number, now: number): string {
  const elapsed = Math.max(0, Math.floor((now - time) / 1000));
  if (elapsed < 60) return "now";
  if (elapsed < 3_600) return `${Math.floor(elapsed / 60)}m`;
  if (elapsed < 86_400) return `${Math.floor(elapsed / 3_600)}h`;
  if (elapsed < 604_800) return `${Math.floor(elapsed / 86_400)}d`;
  return `${Math.floor(elapsed / 604_800)}w`;
}

export interface SessionDuration {
  /** Anchor timestamp in epoch milliseconds, or 0 when unavailable. */
  readonly since: number;
  /** Compact duration label: "now", "1m", "12m", "2h", "3d", "4w", or "" when unavailable. */
  readonly label: string;
  /** Tooltip phrasing, e.g. "Working for 12m" or "Idle for 3h". */
  readonly title: string;
  readonly kind: "working" | "idle";
}

/**
 * Computes how long a session has been working (when working) or idle (when idle).
 * Anchors on server-tracked `statusChangedAt`, falling back to `lastActivity(session)` for
 * pre-migration rows. Purely optimistic local sends anchor at `now` until the server confirms.
 */
export function sessionDuration(session: Session, activity: SessionActivity, now: number): SessionDuration {
  const kind: "working" | "idle" = activity.working ? "working" : "idle";
  const serverWorking = session.status === "working" || session.status === "starting";
  const changedAt = session.statusChangedAt ? Date.parse(session.statusChangedAt) : Number.NaN;
  const hasChangedAt = Number.isFinite(changedAt) && changedAt > 0;
  const since = activity.working && !serverWorking
    ? now
    : hasChangedAt
      ? changedAt
      : lastActivity(session);
  if (!(since > 0)) return { since: 0, label: "", title: "", kind };
  const label = shortAge(since, now);
  const span = label === "now" ? "<1m" : label;
  const title = kind === "working" ? `Working for ${span}` : `Idle for ${span}`;
  return { since, label, title, kind };
}

/** The request may have reached the Mac although no answer came back. */
function deliveryUncertain(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "number") return code === -32004;
  return /timed out|closed|WebSocket/i.test(error.message);
}

/** The agent is starting and took nothing: the same commandId can go again. */
function agentWaking(error: unknown): boolean {
  return error instanceof Error && (error as { code?: unknown }).code === -32008;
}

function hostOffline(error: unknown): boolean {
  return error instanceof Error && (error as { code?: unknown }).code === -32005;
}

function describe(error: unknown): string {
  if (error instanceof Error && "status" in error && error.status === 401) return "Your sign-in expired. Sign in again.";
  return error instanceof Error ? error.message : String(error);
}

function sessionOf(session: ClientSession): Session {
  return {
    hostId: session.hostId,
    sessionId: session.sessionId,
    status: session.status,
    ...(session.statusChangedAt ? { statusChangedAt: session.statusChangedAt } : {}),
    epoch: session.epoch,
    head: session.head,
    ...session.metadata,
  };
}

function bySessionOrder(a: Session, b: Session): number {
  return (a.createdAt ?? 0) - (b.createdAt ?? 0) || a.sessionId.localeCompare(b.sessionId);
}

/** A client id for a tab: unguessable, and as the ClientDO names it. */
export function randomClientId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** A client id that lives as long as the tab. */
export function tabClientIdentity(storage: Storage | null = globalThis.sessionStorage ?? null): ClientIdentity {
  const key = "axo.clientId";
  const renew = () => {
    const id = randomClientId();
    try { storage?.setItem(key, id); } catch { /* private mode: the id lives in memory */ }
    memory = id;
    return id;
  };
  let memory: string | null = null;
  try { memory = storage?.getItem(key) ?? null; } catch { /* no storage */ }
  return { current: () => memory ?? renew(), renew };
}

export type BranchSource = { hostId: string; sessionId: string; revision: number; epoch: number; head: number };
export type BranchFocus = { cursor: number; offset?: number } | { cursor: "end"; notice?: string };

interface OpenChat {
  hostId: string;
  sessionId: string;
  answers?: ElicitationHistory;
  readingAnswers?: object;
  queue?: { revision: number; items: readonly FollowUp[] };
  /** Includes revisions already announced while a snapshot is still on the wire. */
  queueRevision: number;
  branches?: BranchSnapshot;
  changingBranch?: boolean;
}

export class ChatWorkbench {
  hosts: Host[] = [];
  /** Every chat across every Mac, most recently active first; recomputed only when hosts/sessions change. */
  recentChats: readonly ChatMenuEntry[] = [];
  hostsPhase: "loading" | "cached" | "loaded" | "failed" = "loading";
  /** Explicit navigation supersedes a startup deep link, even while the socket is opening. */
  navigationRevision = 0;
  openHostId: string | null = null;
  link: Link = "idle";
  /** Incremented each time the socket recovers from a disconnect. */
  reconnectCount = 0;
  selection: Selection | null = { kind: "new" };
  /** The coding agent a new chat starts with (RFD0072); a Mac without it refuses the chat. */
  private preferredAgent: CodingAgent = "pi";
  get projectModel(): ProjectModel | undefined {
    const draft = this.selection;
    if (draft?.kind !== "new" || !draft.projectId || draft.ignoreProjectModel) return;
    const project = this.projectSnapshot?.projects.find(item => item.id === draft.projectId);
    const explicit = draft.coordinator ? project?.coordinatorModel : project?.sessionModel;
    const fallback = draft.coordinator ? this.projectDefaults?.coordinatorModel : this.projectDefaults?.sessionModel;
    return resolveProjectModel(explicit, fallback);
  }
  get newChatAgent(): CodingAgent {
    if (this.selection?.kind === "new" && this.selection.assistant) return "pi";
    const settings = this.projectModel;
    if (settings) return settings.agent;
    // Switching roles on the same machine reuses its catalog. Its default may differ
    // from the last harness chosen on another machine.
    const available = this.availableCodingAgents;
    return available?.length && !available.includes(this.preferredAgent) ? available[0]! : this.preferredAgent;
  }

  private agentCatalog: CodingAgent[] | null = null;
  private agentCatalogHost: string | null = null;
  private agentCatalogRequest = 0;
  agentCatalogFailure: string | null = null;

  private get agentHostKey(): string { return `${this.openHostId}/${this.openHost?.hostGeneration}`; }
  get availableCodingAgents(): CodingAgent[] | null {
    return this.agentCatalogHost === this.agentHostKey ? this.agentCatalog : null;
  }

  async refreshAvailableCodingAgents(): Promise<void> {
    const host = this.openHost;
    const connection = this.connection;
    if (!host || !connection || this.selection?.kind !== "new" || this.link !== "connected" || host.status !== "online") return;
    const key = this.agentHostKey, request = ++this.agentCatalogRequest;
    this.agentCatalogHost = key; this.agentCatalog = null; this.agentCatalogFailure = null; this.changed();
    try {
      const result = await connection.command("axo.remote.agents.list", { target: this.reference(host) });
      if (request !== this.agentCatalogRequest || this.agentHostKey !== key || this.connection !== connection) return;
      this.agentCatalog = CODING_AGENTS.filter(choice => result.agents.includes(choice.agent)).map(choice => choice.agent);
      if (!this.projectModel && this.selection?.kind === "new" && this.newChatAgent !== this.preferredAgent) {
        this.draftSkills.delete(this.draftKey(this.selection));
      }
    } catch {
      if (request !== this.agentCatalogRequest || this.agentHostKey !== key || this.connection !== connection) return;
      this.agentCatalogFailure = "Could not check agents. Retry";
    }
    this.changed();
  }
  failure: string | null = null;
  get isSending(): boolean { return this.submissions.size > 0; }
  private readonly submissions = new Set<Submission>();
  private readonly draftPending = new Map<string, PendingPrompt[]>();
  private sendTail: Promise<unknown> = Promise.resolve();
  private fork: HostFork | null = null;
  /** Keep exact unresolved operations if the dialog is dismissed and reopened during this visit. */
  private readonly forkAttempts = new Map<string, { attempt: ForkAttempt; sending: boolean }>();

  get hostFork(): HostFork | null {
    const fork = this.fork;
    return fork && fork.selection === this.selection && fork.source.hostId === this.openHostId ? fork : null;
  }
  /** Creation needs one destination; established chats can accept ordered submissions immediately. */
  get canSubmit(): boolean {
    return !this.isSending || this.selection?.kind === "chat";
  }

  get startingPrompts(): readonly WaitingPrompt[] {
    if (this.selection?.kind !== "new" || !this.selectedDraftKey) return [];
    return (this.draftPending.get(this.selectedDraftKey) ?? []).map(prompt => ({
      ...prompt, files: prompt.attachments.map(file => file.name), mine: true,
    }));
  }

  dismissStartingPrompt(id: string): void {
    const key = this.selectedDraftKey;
    if (!key) return;
    this.draftPending.set(key, (this.draftPending.get(key) ?? []).filter(prompt => prompt.id !== id));
    this.changed();
  }
  /** Bumped on every change, for `useSyncExternalStore`. */
  version = 0;
  /** Whether the page is seen (see `setVisible`). */
  private visible = true;
  /** The feed currently animated on screen (only while visible). */
  private screenFeed: ConversationFeed | null = null;
  /** The feed of the selected chat; cleared when switching to another chat so only one feed holds rows. */
  private activeFeed: { sessionId: string; feed: ConversationFeed } | null = null;

  private readonly chats = new Map<string, Chat>();
  /** Sessions protected from interruption after an elicitation until they settle, without allocating Chat objects. */
  private readonly protectedSessions = new Set<string>();
  /** Keys (`hostId/sessionId`) that may have an on-disk preview in `ChatCache` for lazy hydration. */
  private readonly cachedPreviewKeys = new Set<string>();
  private readonly maxHydratedEarlierChats: number;
  /** Terminal requests stay suppressed until their expiry, including reconnect/catch-up replay. */
  private readonly settledQuestions = new Map<string, number>();
  private readonly answersInFlight = new Map<string, { hostId: string; sessionId: string; result: Promise<boolean> }>();
  /** What the Macs ask, by elicitation id, oldest first (RFD0029). */
  private readonly asked = new Map<string, AskedQuestion>();
  private readonly drafts = new Map<string, string>();
  private readonly draftSkills = new Map<string, string>();
  private readonly draftModelChoices = new Map<string, { model: PiModel; thinkingLevel?: ThinkingLevel }>();
  private readonly initialModelChoices = new Map<string, { model: PiModel; thinkingLevel?: ThinkingLevel }>();
  private readonly preparedChats = new Map<string, string>();
  private draftCatalog: { scope: string; state: Loadable<PiModel> } | null = null;
  private readonly draftFiles = new Map<string, DraftAttachment[]>();
  private readonly listeners = new Set<() => void>();
  private connection: AccountLink | null = null;
  /** Each connection attempt's own number: what an older attempt finishes is ignored. */
  private generation = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  /** The Sessions of each host, as last told. */
  private sessions = new Map<string, Map<string, Session>>();
  private listedHosts: ClientHost[] = [];
  /** The chat open on the socket: its new records arrive as they are written. */
  private opened: OpenChat | null = null;

  private readonly backend: ChatBackend;
  private readonly identity: ClientIdentity;
  private readonly reconnectDelays: readonly number[];
  private readonly newId: () => string;
  private readonly retryDelay: number;
  private readonly retries = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly restartTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly uploadAsset: UploadAsset;
  private readonly queuePreference: QueuePreference;
  private stopWatchingPreference: (() => void) | null = null;
  private cache: ChatCache | null;
  private cacheTimer: ReturnType<typeof setTimeout> | null = null;
  private lastCacheWriteAt = 0;
  private stopWatchingCache: (() => void) | null = null;


  constructor(
    backend: ChatBackend,
    identity: ClientIdentity = tabClientIdentity(),
    reconnectDelays: readonly number[] = defaultReconnectDelays,
    newId: () => string = () => crypto.randomUUID(),
    retryDelay: number = RETRY_DELAY_MS,
    uploadAsset: UploadAsset = () => Promise.reject(new Error("Attachments are unavailable here.")),
    cache: ChatCache | null = null,
    maxHydratedEarlierChats: number = MAX_HYDRATED_EARLIER_CHATS,
  ) {
    this.uploadAsset = uploadAsset;
    this.backend = backend;
    this.identity = identity;
    this.reconnectDelays = reconnectDelays;
    this.newId = newId;
    this.retryDelay = retryDelay;
    this.cache = cache;
    this.queuePreference = new QueuePreference(cache?.accountId);
    this.maxHydratedEarlierChats = Math.max(1, maxHydratedEarlierChats);
    const saved = cache?.read();
    if (saved) this.restoreCache(saved);
  }

  // MARK: - Observing

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getVersion = (): number => this.version;

  private changed(persist = true): void {
    if (persist && this.cache) this.scheduleCache();
    this.keepFeed();
    this.version += 1;
    for (const listener of this.listeners) listener();
  }

  private scheduleCache(): void {
    if (!this.cache || this.cacheTimer) return;
    const elapsed = this.lastCacheWriteAt === 0 ? CACHE_MIN_INTERVAL_MS : Date.now() - this.lastCacheWriteAt;
    const delay = elapsed >= CACHE_MIN_INTERVAL_MS ? CACHE_INITIAL_DEBOUNCE_MS : CACHE_MIN_INTERVAL_MS - elapsed;
    this.cacheTimer = setTimeout(() => this.flushCache(), delay);
  }

  private restoreCache(saved: ChatSnapshot): void {
    this.applyListing(saved.listing, false);
    this.hostsPhase = "cached";
    this.filedSessions = saved.filed ?? new Set();
    this.cachedProjects = saved.projects ?? [];
    this.cachedPreviewKeys.clear();
    for (const savedChat of saved.chats) {
      this.cachedPreviewKeys.add(`${savedChat.hostId}/${savedChat.sessionId}`);
    }
    for (const [key, text] of saved.drafts) this.drafts.set(key, text);
    if (saved.selected) {
      this.openHostId = saved.selected.hostId;
      this.selection = saved.selected.sessionId ? { kind: "chat", sessionId: saved.selected.sessionId } : { kind: "new" };
      // Only hydrate the selected chat on startup; other cached chats hydrate lazily on selection.
      if (saved.selected.sessionId) {
        const selectedPreview = saved.chats.find(chat => chat.hostId === saved.selected!.hostId && chat.sessionId === saved.selected!.sessionId);
        if (selectedPreview) this.installCachedPreview(selectedPreview.sessionId, selectedPreview.records);
      }
    }
    this.keepFeed();
  }

  private installCachedPreview(sessionId: string, records: readonly TranscriptRecord[], target?: Chat): void {
    const chat = target ?? this.chat(sessionId);
    chat.transcript = new ChatTranscript();
    chat.transcript.append(records);
    chat.transcript.settle(false);
    chat.inferredWorking = false;
    chat.cached = true;
    // Never use browser data as a trusted epoch/cursor: open a fresh window on reconnect.
    chat.epoch = null;
    chat.older = null;
    chat.olderRequest = null;
    chat.history = { kind: "loaded", records: records.length, hasOlder: false };
  }

  private hydrateCachedPreview(hostId: string, sessionId: string, chat: Chat): void {
    if (chat.transcript || !this.cache || !this.cachedPreviewKeys.has(`${hostId}/${sessionId}`)) return;
    const records = this.cache.readChat(hostId, sessionId);
    if (records) this.installCachedPreview(sessionId, records, chat);
    else this.cachedPreviewKeys.delete(`${hostId}/${sessionId}`);
  }

  /** Flush on pagehide/visibilitychange as well as the throttle: refreshing must not lose the last update. */
  flushCache(): void {
    if (this.cacheTimer) clearTimeout(this.cacheTimer);
    this.cacheTimer = null;
    if (!this.cache) return;
    this.lastCacheWriteAt = Date.now();
    const sessions: ClientSession[] = [];
    const hostBySession = new Map<string, string>();
    for (const rows of this.sessions.values()) {
      for (const session of rows.values()) {
        const { hostId, sessionId, status: _status, statusChangedAt, epoch: _epoch, head: _head, ...metadata } = session;
        sessions.push({ hostId, sessionId, status: null, ...(statusChangedAt ? { statusChangedAt } : {}), epoch: null, head: 0, metadata });
        hostBySession.set(sessionId, hostId);
      }
    }
    const chats = [...this.chats.entries()].flatMap(([sessionId, chat]) => {
      const hostId = hostBySession.get(sessionId);
      if (!hostId || !chat.transcript) return [];
      this.cachedPreviewKeys.add(`${hostId}/${sessionId}`);
      return [{ hostId, sessionId, records: chat.transcript.records }];
    });
    this.cache.writeMerged({ listing: { hosts: this.listedHosts, sessions }, chats, filed: this.filedSessions,
      projects: this.projectSnapshot?.projects ?? (this.cachedProjects.length ? this.cachedProjects : undefined),
      selected: this.openHostId ? { hostId: this.openHostId, sessionId: this.selection?.kind === "chat" ? this.selection.sessionId : null } : null,
      drafts: [...this.drafts] });
  }

  forgetCache(): void {
    this.stopWatchingPreference?.();
    this.opened = null;
    this.stopWatchingCache?.();
    this.stopWatchingCache = null;
    if (this.cacheTimer) clearTimeout(this.cacheTimer);
    this.cacheTimer = null;
    this.cachedPreviewKeys.clear();
    this.cachedProjects = [];
    this.cache?.clear();
    this.cache = null; // In-flight socket callbacks must not repopulate a signed-out account.
  }

  /** Whether the page is seen: a hidden tab lets nothing out, and shows what arrives as it is. */
  setVisible(visible: boolean): void {
    if (visible === this.visible) return;
    this.visible = visible;
    if (visible && this.connection?.projects) void this.refreshProjects();
    if (visible && this.isAssistant) void this.refreshAssistant();
    this.changed(false);
  }

  /**
   * Keeps the rows of the chat on screen: brought up to date with every change, and told when it
   * comes on screen or leaves it. Switching chats clears the previous chat's feed so only one
   * feed retains FeedItem trees and RevealState in memory; hiding the tab on the same chat only
   * pauses reveals (RFD0040).
   */
  private keepFeed(): void {
    const selection = this.selection;
    const sessionId = selection?.kind === "chat" ? selection.sessionId : null;
    const chat = sessionId ? this.chats.get(sessionId) ?? null : null;
    if (this.activeFeed && this.activeFeed.sessionId !== sessionId) {
      if (this.screenFeed === this.activeFeed.feed) this.screenFeed = null;
      this.activeFeed.feed.clear();
      this.activeFeed = null;
    }
    if (chat && sessionId && this.activeFeed?.feed !== chat.feed) {
      this.activeFeed = { sessionId, feed: chat.feed };
    }
    const feed = chat && this.visible ? chat.feed : null;
    if (feed !== this.screenFeed) {
      this.screenFeed?.closed();
      this.screenFeed = feed;
      if (chat && feed) {
        feed.animates = !reducedMotion();
        feed.update(chat.transcript, chat.feedPending);
        feed.opened();
      }
      return;
    }
    if (chat && feed) feed.update(chat.transcript, chat.feedPending);
  }

  get openHost(): Host | null {
    return this.hosts.find(host => host.hostId === this.openHostId) ?? null;
  }

  get selectedSession(): Session | null {
    const selection = this.selection;
    if (selection?.kind !== "chat") return null;
    return this.openHost?.sessions.find(session => session.sessionId === selection.sessionId) ?? null;
  }

  /** Read-only lookup that never allocates a Chat object for an inactive session. */
  peekChat(sessionId: string): Chat | null {
    return this.chats.get(sessionId) ?? null;
  }

  /** Number of sessions currently holding a hydrated transcript in JS memory. */
  get hydratedChatCount(): number {
    let count = 0;
    for (const chat of this.chats.values()) if (chat.transcript !== null) count += 1;
    return count;
  }

  chat(sessionId: string): Chat {
    let chat = this.chats.get(sessionId);
    if (!chat) {
      chat = new Chat();
      this.chats.set(sessionId, chat);
    }
    return chat;
  }

  private isPinnedInMemory(sessionId: string): boolean {
    if (this.selection?.kind === "chat" && this.selection.sessionId === sessionId) return true;
    if (this.opened?.sessionId === sessionId) return true;
    return false;
  }

  private hasLiveOperationalState(chat: Chat): boolean {
    return chat.pending.length > 0 || chat.restarting || chat.stopping || chat.openRequest !== null;
  }

  private releaseChatData(sessionId: string, chat: Chat, rememberBeforeRelease = true): void {
    if (rememberBeforeRelease && this.cache && chat.transcript && chat.transcript.records.length > 0) {
      const hostId = this.findSession(sessionId)?.hostId;
      if (hostId) {
        this.cachedPreviewKeys.add(`${hostId}/${sessionId}`);
        this.cache.rememberChat(hostId, sessionId, chat.transcript.records);
      }
    }
    if (this.screenFeed === chat.feed) this.screenFeed = null;
    if (this.activeFeed?.feed === chat.feed) this.activeFeed = null;
    chat.feed.clear();
    chat.transcript = null;
    chat.inferredWorking = false;
    chat.commands = null;
    chat.models = null;
    chat.epoch = null;
    chat.older = null;
    chat.cached = false;
    chat.history = { kind: "none" };
    if (!this.hasLiveOperationalState(chat) && !this.isPinnedInMemory(sessionId)) {
      this.chats.delete(sessionId);
    }
  }

  private findSession(sessionId: string): Session | null {
    for (const rows of this.sessions.values()) {
      const session = rows.get(sessionId);
      if (session) return session;
    }
    return null;
  }

  /** Whether this tab knows a session currently has live work in flight. */
  isSessionWorking(sessionId: string): boolean {
    const chat = this.chats.get(sessionId);
    if (!chat || chat.cached) return false;
    if (chat.transcript?.working || chat.transcript?.hasLiveProgress) return true;
    if (chat.pending.some(p => p.state === "sending" || p.state === "sent" || p.state === "waking" || p.state === "queued")) return true;
    if (this.opened?.sessionId === sessionId && this.opened.queue?.items.some(item => item.state === "sending")) return true;
    return false;
  }

  /** Session ids currently known locally to have live work in flight (for sidebar/project markers). */
  get workingSessionIds(): string[] {
    const ids: string[] = [];
    for (const sessionId of this.chats.keys()) {
      if (this.isSessionWorking(sessionId)) ids.push(sessionId);
    }
    if (this.opened && !this.chats.has(this.opened.sessionId) && this.isSessionWorking(this.opened.sessionId)) {
      ids.push(this.opened.sessionId);
    }
    return ids;
  }

  /** Whether a session is currently Active (working, asking, or recently active) and should stay warm. */
  private isActiveSession(sessionId: string, now = Date.now()): boolean {
    if (this.questions(sessionId).length > 0 || this.isSessionWorking(sessionId)) return true;
    const session = this.findSession(sessionId);
    if (!session) return false;
    if (session.status === "working" || session.status === "needsAttention" || session.status === "starting") return true;
    const activeAt = lastActivity(session);
    return activeAt > 0 && now - activeAt < ACTIVE_RETENTION_WINDOW_MS;
  }

  /**
   * Keeps opened Active sessions warm in memory (up to a safety cap) plus a bounded LRU of opened
   * Earlier sessions so switching stays snappy without loading or retaining every session.
   */
  private evictInactiveChats(): void {
    const now = Date.now();
    const activeHydrated: Array<[string, Chat]> = [];
    const earlierHydrated: Array<[string, Chat]> = [];
    for (const [sessionId, chat] of [...this.chats]) {
      if (chat.transcript !== null) {
        if (this.isActiveSession(sessionId, now)) activeHydrated.push([sessionId, chat]);
        else earlierHydrated.push([sessionId, chat]);
      } else if (!this.hasLiveOperationalState(chat) && !this.isPinnedInMemory(sessionId)) {
        chat.feed.clear();
        this.chats.delete(sessionId);
      }
    }
    const evictOverflow = (bucket: Array<[string, Chat]>, cap: number) => {
      let count = bucket.length;
      for (const [sessionId, chat] of bucket) {
        if (count <= cap) break;
        if (this.isPinnedInMemory(sessionId)) continue;
        this.releaseChatData(sessionId, chat, true);
        count -= 1;
      }
    };
    evictOverflow(earlierHydrated, this.maxHydratedEarlierChats);
    evictOverflow(activeHydrated, MAX_HYDRATED_ACTIVE_CHATS);
  }

  /** Releases cached state belonging to hosts or sessions removed from the live listing. */
  private pruneUnlistedSessions(): void {
    const listedHosts = new Set(this.listedHosts.map(host => host.hostId));
    const listedSessions = new Set<string>();
    const listedSessionKeys = new Set<string>();
    for (const [hostId, rows] of this.sessions) {
      for (const sessionId of rows.keys()) {
        listedSessions.add(sessionId);
        listedSessionKeys.add(`${hostId}/${sessionId}`);
      }
    }
    for (const [sessionId, chat] of [...this.chats]) {
      if (listedSessions.has(sessionId) || chat.pending.length > 0) continue;
      const timer = this.restartTimers.get(sessionId);
      if (timer !== undefined) {
        clearTimeout(timer);
        this.restartTimers.delete(sessionId);
      }
      if (this.screenFeed === chat.feed) this.screenFeed = null;
      if (this.activeFeed?.feed === chat.feed) this.activeFeed = null;
      chat.feed.dispose();
      this.chats.delete(sessionId);
    }
    for (const sessionId of [...this.protectedSessions]) {
      if (!listedSessions.has(sessionId)) this.protectedSessions.delete(sessionId);
    }
    for (const key of [...this.cachedPreviewKeys]) {
      if (!listedSessionKeys.has(key)) this.cachedPreviewKeys.delete(key);
    }
    for (const key of [...this.initialModelChoices.keys()]) {
      const hostId = key.split("/")[0] ?? "";
      const sessionId = key.split("/")[2] ?? "";
      if (!listedHosts.has(hostId) || !listedSessions.has(sessionId)) this.initialModelChoices.delete(key);
    }
    for (const key of [...this.forkAttempts.keys()]) {
      const [sourceHostId, , sessionId] = key.split("/");
      if (!sourceHostId || !sessionId || !listedHosts.has(sourceHostId) || !listedSessions.has(sessionId)) {
        this.forkAttempts.delete(key);
      }
    }
  }

  // MARK: - The account's socket

  /** Connects, and stays connected until `dispose`. */
  start(): void {
    if (this.link !== "idle") return;
    this.stopWatchingPreference = this.queuePreference.watch(() => this.changed(false));
    this.stopWatchingCache = this.cache?.watchClear(() => this.forgetCache()) ?? null;
    this.connect();
    this.changed();
  }

  private connect(): void {
    this.clearReconnect();
    const generation = ++this.generation;
    const mine = <T extends unknown[]>(handle: (...args: T) => void) =>
      (...args: T) => { if (generation === this.generation) handle(...args); };
    this.link = this.link === "reconnecting" ? "reconnecting" : "connecting";
    void this.backend.connect(this.identity.current(), {
      hosts: mine(hosts => this.listHosts(hosts)),
      sessions: mine((hostId, sessions) => this.updateSessions(hostId, sessions)),
      assistantChanged: mine(() => { void this.refreshAssistant(); }),
      projectsReady: mine(list => this.useProjectList(list)),
      projectsChanged: mine(revision => {
        if (revision <= (this.projectSnapshot?.revision ?? -1)) return;
        this.projectNotice = Math.max(revision, this.projectNotice);
        if (!this.projectPending) void this.refreshProjects();
      }),
      projectDefaultsChanged: mine(defaults => {
        this.setProjectDefaults(defaults);
      }),
      branchesChanged: mine((hostId, sessionId) => {
        const opened = this.opened;
        if (opened?.hostId === hostId && opened.sessionId === sessionId) void this.refreshBranches(opened);
      }),
      queueChanged: mine((hostId, sessionId, revision) => {
        const opened = this.opened;
        if (opened?.hostId !== hostId || opened.sessionId !== sessionId || revision <= opened.queueRevision) return;
        opened.queueRevision = revision;
        void this.refreshQueue(opened);
      }),
      records: mine((sessionId, epoch, records) => this.receiveRecords(sessionId, epoch, records)),
      progress: mine((sessionId, slot, snapshot) => this.receiveProgress(sessionId, slot, snapshot)),
      reset: mine((sessionId, epoch, keep) => this.receiveReset(sessionId, epoch, keep)),
      elicitationRequested: mine((hostId, elicitation) => {
        for (const [id, expiry] of this.settledQuestions) if (expiry <= Date.now()) this.settledQuestions.delete(id);
        if (this.settledQuestions.has(elicitation.id)) return;
        this.protectedSessions.add(elicitation.sessionId);
        if (!this.asked.has(elicitation.id)) this.asked.set(elicitation.id, { hostId, elicitation, answering: null });
        this.changed();
      }),
      elicitationResolved: mine((hostId, resolved) => {
        const known = this.asked.get(resolved.id);
        // The relay also dismisses prompts as cancelled on disconnect. A waiting
        // daemon can replay those on reconnect. Only fence real answers.
        if (known && resolved.action !== "cancel")
          this.settledQuestions.set(resolved.id, Math.min(known.elicitation.expiresAt, Date.now() + 86_400_000));
        if (this.asked.delete(resolved.id)) this.changed();
        // The host can confirm the selected form values after the initial settlement.
        const opened = this.opened;
        if (opened?.hostId === hostId && opened.sessionId === resolved.sessionId) void this.readAnswers(opened);
      }),
      closed: mine(error => this.connectionLost(error)),
    }).then(connection => {
      if (generation !== this.generation) {
        connection.close();
        return;
      }
      const reconnected = this.link === "reconnecting";
      this.connection = connection;
      this.link = "connected";
      if (reconnected) this.reconnectCount += 1;
      this.failure = null;
      this.reconnectAttempt = 0;
      this.applyListing(connection.hello);
      // Backends without an early account hello expose the directory only once connected.
      if (!this.listProjects && connection.projects) void this.refreshProjects();
      if (connection.projectDefaults) void this.refreshProjectDefaults();
      if (!this.openHost) {
        const next = this.selection?.kind === "new" && this.selection.assistant ? this.assistantHost
          : this.hosts.find(host => host.status === "online") ?? this.hosts[0];
        if (next) this.openMac(next.hostId);
      }
      if (connection.assistant) void this.refreshAssistant();
      // What was open before the gap opens again from what is held.
      const opened = this.opened;
      this.opened = null;
      const selection = this.selection;
      if (selection?.kind === "chat") void this.openChat(selection.sessionId);
      else if (opened) {
        const previous = this.chats.get(opened.sessionId);
        if (previous) previous.history = { kind: "none" };
      }
      this.changed();
    }, error => {
      if (generation !== this.generation) return;
      if (this.hostsPhase === "loading") this.hostsPhase = "failed";
      this.useProjectList(null);
      this.failure = describe(error);
      this.scheduleReconnect();
      this.changed();
    });
  }

  private connectionLost(error: Error): void {
    this.assistantReady = false;
    this.connection = null;
    this.useProjectList(null);
    if (this.projectPending) this.projectError = "Connection lost. Check the project's state before trying again.";
    // What is still asked comes again with the next hello.
    this.asked.clear();
    // Another tab with this tab's id took the socket: this tab takes a new one.
    if (error.message === "Replaced") this.identity.renew();
    this.scheduleReconnect();
    this.changed();
  }

  /** Tries again with growing pauses. Records written meanwhile come when the chat opens again. */
  private scheduleReconnect(): void {
    this.link = "reconnecting";
    this.clearReconnect();
    const delay = this.reconnectDelays[Math.min(this.reconnectAttempt, this.reconnectDelays.length - 1)] ?? 15_000;
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
      this.changed();
    }, delay);
  }

  private clearReconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  dispose(): void {
    this.stopWatchingPreference?.();
    for (const files of this.draftFiles.values()) for (const file of files) file.transfer.cancel();
    this.stopWatchingCache?.();
    this.stopWatchingCache = null;
    this.flushCache();
    this.screenFeed?.dispose();
    this.screenFeed = null;
    this.activeFeed = null;
    for (const chat of this.chats.values()) chat.feed.dispose();
    this.generation += 1;
    this.clearReconnect();
    for (const timer of this.retries.values()) clearTimeout(timer);
    this.retries.clear();
    for (const timer of this.restartTimers.values()) clearTimeout(timer);
    this.restartTimers.clear();
    this.connection?.close();
    this.connection = null;
    this.useProjectList(null);
    this.link = "idle";
    this.listeners.clear();
  }

  private reference(host: Host): HostRef {
    return { hostId: host.hostId, hostGeneration: host.hostGeneration };
  }

  // MARK: - Account assistant

  assistantSession: AssistantRef | null = null;
  assistantReady = false;
  assistantError: string | null = null;
  private assistantRead = 0;
  private assistantReturnHostId: string | null = null;
  private cloudNeedsProvider = false;

  get assistantNeedsProvider(): boolean {
    if (!this.isAssistant) return false;
    const models = this.selection?.kind === "chat" ? this.peekChat(this.selection.sessionId)?.models : this.draftModels;
    return this.cloudNeedsProvider || (models?.kind === "loaded" && !hasConnectedCloudModels(models.items));
  }

  private providerMissing(host: Host, error: unknown): boolean {
    if (!cloudProviderRequired(host, error)) return false;
    this.cloudNeedsProvider = true;
    return true;
  }

  private receiveCloudModels(host: Host, models: readonly PiModel[]): void {
    if (host.hostKind !== "cloud") return;
    this.cloudNeedsProvider = !hasConnectedCloudModels(models);
    if (!this.cloudNeedsProvider && this.failure === cloudProviderMessage) this.failure = null;
  }

  get isAssistant(): boolean {
    const selection = this.selection;
    return selection?.kind === "new" ? !!selection.assistant : selection?.kind === "chat"
      && this.assistantSession?.hostId === this.openHostId && this.assistantSession.sessionId === selection.sessionId;
  }

  /** Cloud identity comes from the authenticated directory, never an editable host label. */
  get assistantHost(): Host | null {
    return this.hosts.find(host => host.hostKind === "cloud") ?? null;
  }

  /** Even a first visit has a separate draft. Opening the assistant never starts an agent. */
  openAssistant(): void {
    if (!this.isAssistant) this.assistantReturnHostId = this.openHostId;
    this.branchFocus = undefined;
    this.navigationRevision++;
    this.closeOpened();
    this.selection = { kind: "new", assistant: true };
    this.openHostId = this.assistantHost?.hostId ?? null;
    this.failure = null;
    this.assistantReady = false;
    this.assistantError = null;
    this.changed();
    void this.refreshAssistant();
  }

  private async refreshAssistant(): Promise<void> {
    const connection = this.connection;
    if (!connection?.active || this.creatingAssistant) return;
    const read = ++this.assistantRead;
    const current = () => this.connection === connection && read === this.assistantRead;
    try {
      if (!connection.assistant) throw new Error("This server does not support Ask Axo.");
      const { session } = await connection.assistant({ op: "get" });
      if (!current()) return;
      if (session && !this.sessions.get(session.hostId)?.has(session.sessionId)) {
        // A bind notification can beat the first session listing on a different client.
        await this.refreshHosts();
        if (!current()) return;
      }
      const follow = this.isAssistant;
      this.assistantSession = session;
      this.refreshRecentChats();
      this.assistantError = null;
      this.assistantReady = true;
      if (follow && !this.isAssistant) {
        // Keep the ordinary draft destination when an account-side migration changes the binding.
        this.selection = { kind: "new", assistant: true };
        this.openAssistant();
      } else if (this.selection?.kind === "new" && this.selection.assistant && session) {
        if (!this.showAssistant(session)) throw new Error("Waiting for your assistant to sync.");
      } else if (this.selection?.kind === "new" && this.selection.assistant) {
        this.openHostId = this.assistantHost?.hostId ?? null;
        if (!this.openHost) throw new Error("Axo Cloud is unavailable. Try again in a moment.");
      }
    } catch (error) {
      if (!current()) return;
      this.assistantReady = false;
      this.assistantError = assistantFailure(error);
    }
    this.changed(false);
  }

  private showAssistant(ref: AssistantRef): boolean {
    const session = this.sessions.get(ref.hostId)?.get(ref.sessionId);
    if (!session || !isChat(session)) return false;
    const draft = this.selection;
    if (draft?.kind === "new" && draft.assistant && this.hasDraft(this.draftKey(draft))) {
      const source = this.draftKey(draft);
      const dest = this.draftKey({ kind: "chat", sessionId: ref.sessionId }, ref.hostId);
      if (this.hasDraft(dest)) throw new Error("The existing assistant already has a draft.");
      const skill = this.draftSkills.get(source);
      if (skill && session.agent && session.agent !== "pi") throw new Error("Remove the skill to resume on another harness.");
      if (skill) this.draftSkills.set(dest, skill);
      const files = this.draftFiles.get(source);
      if (files) this.draftFiles.set(dest, files);
      this.draftFiles.delete(source);
      this.writeDraft(dest, this.draft(draft));
      this.writeDraft(source, "");
    }
    this.selectChat(ref.hostId, ref.sessionId);
    return true;
  }

  private creatingAssistant = false;

  private refreshRecentChats(): void {
    const ref = this.assistantSession;
    this.recentChats = recentChatList(this.hosts).filter(({ host, session }) =>
      !ref || host.hostId !== ref.hostId || session.sessionId !== ref.sessionId);
  }

  // MARK: - Projects

  projectSnapshot: ProjectSnapshot | null = null;
  projectDefaults: ProjectDefaults | null = null;
  cachedProjects: Project[] = [];
  filedSessions?: ReadonlySet<string>;
  projectError: string | null = null;
  projectPending = false;
  private projectRead = 0;
  private projectDefaultsVersion = 0;
  private listProjects: (() => Promise<ProjectSnapshot>) | null = null;
  private projectLoad: Promise<void> | null = null;
  private projectNotice = -1;

  setProjectDefaults(defaults: ProjectDefaults): void {
    this.projectDefaultsVersion += 1;
    this.projectDefaults = defaults;
    this.changed(false);
  }

  async refreshProjectDefaults(): Promise<ProjectDefaults | null> {
    const connection = this.connection;
    if (!connection?.active || !connection.projectDefaults) return this.projectDefaults;
    const version = this.projectDefaultsVersion;
    try {
      const defaults = await connection.projectDefaults({ op: "get" });
      if (connection !== this.connection || version !== this.projectDefaultsVersion) return this.projectDefaults;
      this.projectDefaults = defaults;
      this.changed(false);
      return defaults;
    } catch {
      return this.projectDefaults;
    }
  }

  async updateProjectDefaults(patch: ProjectDefaultsPatch): Promise<ProjectDefaults> {
    const connection = this.connection;
    if (!connection?.active || !connection.projectDefaults) {
      throw new Error("Reconnect to update project defaults.");
    }
    const defaults = await connection.projectDefaults({ op: "update", ...patch });
    this.setProjectDefaults(defaults);
    return defaults;
  }

  get newProjectId(): string | null {
    return this.selection?.kind === "new" ? this.selection.projectId ?? null : null;
  }

  /** Only the account socket can confirm membership. The display cache never supplies instructions. */
  private receiveProjects(snapshot: ProjectSnapshot): void {
    if (this.projectSnapshot && snapshot.revision <= this.projectSnapshot.revision) return;
    this.projectSnapshot = snapshot;
    this.cachedProjects = [];
    this.filedSessions = new Set(snapshot.projects.flatMap(p => p.sessions.map(s => `${s.hostId}/${s.sessionId}`)));
    this.scheduleCache();
  }

  /** A direct connection can fall back to a new relayed account socket during startup. */
  private useProjectList(list: (() => Promise<ProjectSnapshot>) | null): void {
    this.listProjects = list;
    this.projectLoad = null;
    this.projectNotice = -1;
    if (list) void this.refreshProjects();
  }

  refreshProjects(): Promise<void> {
    const connection = this.connection;
    if (!this.listProjects && connection?.active && connection.projects) {
      this.listProjects = () => connection.projects!({ op: "list" });
    }
    const list = this.listProjects;
    if (!list) return Promise.resolve();
    if (this.projectLoad) return this.projectLoad;
    this.projectLoad = this.readProjects(list).finally(() => {
      if (this.listProjects === list) this.projectLoad = null;
    });
    return this.projectLoad;
  }

  private async readProjects(list: () => Promise<ProjectSnapshot>): Promise<void> {
    const read = ++this.projectRead;
    while (list === this.listProjects) {
      const notice = this.projectNotice;
      try {
        const snapshot = await list();
        if (list !== this.listProjects) return;
        if (snapshot.revision < this.projectNotice) throw new Error("Project directory behind account notice");
        this.receiveProjects(snapshot);
        if (read === this.projectRead && !this.projectPending) this.projectError = null;
      } catch {
        if (list !== this.listProjects) return;
        // Coalesce a burst of notices, retrying only if a change arrived during this read.
        if (notice < this.projectNotice) continue;
        if (read !== this.projectRead || this.projectPending) return;
        this.projectError = "Could not load projects. Try refreshing.";
      }
      this.changed(false);
      return;
    }
  }

  async sessionContext(request: SessionContextRequest): Promise<SessionContextSnapshot> {
    const connection = this.connection;
    if (!connection?.active || !connection.sessionContext) throw new Error("Connect to Axo to inspect instructions.");
    return connection.sessionContext(request);
  }

  /** Never replay a stale edit against a newer revision. Only a lagging host index is retryable. */
  async projectUsage(request: ProjectUsageRequest): Promise<ProjectUsageResult> {
    const connection = this.connection;
    if (!connection?.active || !connection.projectUsage) throw new Error("Connect to Axo to load usage.");
    if (this.projectSnapshot?.revision !== request.revision) throw new Error("Project changed. Refresh usage.");
    return connection.projectUsage(request);
  }

  async updateProjects(request: Exclude<ProjectRequest, { op: "list" }>): Promise<boolean> {
    const connection = this.connection;
    if (this.projectPending || !this.projectSnapshot || !connection?.active || !connection.projects) {
      this.projectError = this.projectPending ? "Another project change is in progress. Try again." : "Reconnect to change projects.";
      this.changed(false);
      return false;
    }
    this.projectPending = true;
    this.projectError = null;
    this.changed(false);
    try {
      for (const delay of [0, 150, 500, 1000]) {
        if (delay) await new Promise(resolve => setTimeout(resolve, delay));
        if (connection !== this.connection) return false;
        try {
          const snapshot = await connection.projects(request);
          if (connection !== this.connection) return false;
          this.receiveProjects(snapshot);
          this.projectError = null;
          return true;
        } catch (error) {
          if (!(error instanceof AxoRpcError && error.code === PROJECT_SESSION_PENDING)) throw error;
        }
      }
      this.projectError = "A session is still syncing. Give it a moment and try again.";
      return false;
    } catch (error) {
      if (connection !== this.connection) return false;
      await this.refreshProjects();
      if (connection !== this.connection) return false;
      this.projectError = error instanceof AxoRpcError && error.code === PROJECT_CONFLICT
        ? "Projects changed elsewhere. Review the latest version and try again."
        : `Could not confirm the project change. ${describe(error)}`;
      return false;
    } finally {
      this.projectRead++;
      this.projectPending = false;
      if (this.projectNotice > (this.projectSnapshot?.revision ?? -1)) void this.refreshProjects();
      this.changed(false);
    }
  }

  private currentProjects(): readonly Project[] {
    return this.projectSnapshot?.projects ?? this.cachedProjects;
  }

  private projectOf({ hostId, sessionId }: ProjectRef): Project | undefined {
    return this.projectSnapshot?.projects.find(p => p.sessions.some(ref => ref.hostId === hostId && ref.sessionId === sessionId));
  }

  private projectForSession({ hostId, sessionId }: ProjectRef): Project | undefined {
    return this.currentProjects().find(p => p.sessions.some(ref => ref.hostId === hostId && ref.sessionId === sessionId));
  }

  private resolveArchiveProject(ref: ProjectRef, fallbackId?: string): Project | undefined {
    return this.projectForSession(ref) ?? (fallbackId ? this.currentProjects().find(p => p.id === fallbackId) : undefined);
  }

  private askingSessionIds(): ReadonlySet<string> {
    return new Set(this.questions().map(question => question.elicitation.sessionId));
  }

  private selectFallbackAfterArchive(project: Project | undefined, archived: ProjectRef): void {
    const target = projectArchiveFallback(
      project,
      this.recentChats,
      archived,
      this.askingSessionIds(),
      new Set(this.workingSessionIds),
    );
    if (target?.kind === "chat") {
      this.selectChat(target.hostId, target.sessionId);
    } else if (target?.kind === "new") {
      this.newChat(null, target.projectId);
    } else {
      this.selection = { kind: "new" };
      this.branchFocus = undefined;
      this.navigationRevision += 1;
      this.changed();
    }
  }

  /** A retry can find the session already filed. Never move it back from someone else's choice. */
  private async fileNewSession(ref: ProjectRef, project: Project, revision: number): Promise<boolean> {
    const existing = this.projectOf(ref);
    if (!existing && !await this.updateProjects({ op: "move", id: project.id, revision, sessions: [ref] })) return false;
    const current = this.projectOf(ref);
    return current?.id === project.id && !current.archived && current.name === project.name && current.instructions === project.instructions;
  }

  // MARK: - Macs and their chats

  /**
   * Names a Mac, for this account everywhere: the network's name for it is rarely what anyone
   * calls it. An empty name goes back to that. Says whether it was saved.
   */
  async renameHost(hostId: string, name: string): Promise<boolean> {
    const connection = this.connection;
    if (!connection?.active) {
      this.failure = "Not connected; try again in a moment.";
      this.changed();
      return false;
    }
    try {
      const label = await connection.renameHost(hostId, name);
      this.listedHosts = this.listedHosts.map(host => host.hostId === hostId ? { ...host, label } : host);
      this.rebuildHosts();
      this.changed();
      return true;
    } catch (error) {
      this.failure = `Could not rename the host: ${describe(error)}`;
      this.changed();
      return false;
    }
  }

  /** Lists the account's hosts again now: for a Mac paired a moment ago. */
  async refreshHosts(): Promise<void> {
    const connection = this.connection;
    if (!connection?.active) return;
    try {
      const listing = await connection.refresh();
      if (connection !== this.connection) return;
      this.applyListing(listing);
      this.changed();
    } catch {
      // The next refresh, or the socket's own updates, will do.
    }
  }

  private applyListing(listing: ClientHello, live = true): void {
    const previousStatuses = new Map<string, SessionStatus | null>();
    if (live) {
      for (const rows of this.sessions.values()) {
        for (const session of rows.values()) previousStatuses.set(session.sessionId, session.status);
      }
    }
    this.sessions = new Map();
    this.listHosts(listing.hosts, false);
    for (const session of listing.sessions) {
      this.storeSession(session);
      if (live) {
        const chat = this.chats.get(session.sessionId);
        if (chat?.transcript && !chat.cached) {
          this.reconcileTranscriptStatus(chat, previousStatuses.get(session.sessionId) ?? null, session.status);
        }
      }
    }
    this.pruneUnlistedSessions();
    this.rebuildHosts();
    this.hostsPhase = "loaded";
  }

  private listHosts(hosts: ClientHost[], notify = true): void {
    const durableChanged = hosts.length !== this.listedHosts.length || hosts.some((host, index) => {
      const prev = this.listedHosts[index];
      return !prev || prev.hostId !== host.hostId || prev.hostGeneration !== host.hostGeneration
        || prev.label !== host.label || prev.hostKind !== host.hostKind
        || prev.model?.identifier !== host.model?.identifier || prev.model?.name !== host.model?.name;
    });
    this.listedHosts = hosts;
    for (const hostId of this.sessions.keys()) if (!hosts.some(host => host.hostId === hostId)) this.sessions.delete(hostId);
    if (!notify) return;
    this.pruneUnlistedSessions();
    this.rebuildHosts();
    this.changed(durableChanged);
  }

  private updateSessions(hostId: string, sessions: ClientSession[]): void {
    let durableChanged = false;
    for (const session of sessions) {
      if (session.hostId !== hostId) continue;
      const previousStatus = this.sessions.get(hostId)?.get(session.sessionId)?.status ?? null;
      if (this.storeSession(session)) durableChanged = true;
      const chat = this.chats.get(session.sessionId);
      if ((session.status === "ready" || session.status === "unavailable") && this.questions(session.sessionId).length === 0
        && ![...this.answersInFlight.values()].some(answer => answer.sessionId === session.sessionId)) {
        this.protectedSessions.delete(session.sessionId);
      }
      if (chat?.transcript && !chat.cached && session.status) {
        this.reconcileTranscriptStatus(chat, previousStatus, session.status);
      }
      // A restart is over once the agent has gone down or started, and is ready again. A listing still
      // saying ready from before the restart does not end it.
      if (chat?.restarting && session.status && session.status !== "ready") chat.restartLeftReady = true;
      if (chat?.restarting && chat.restartLeftReady && session.status === "ready") this.endRestart(chat);
    }
    this.rebuildHosts();
    this.changed(durableChanged);
  }

  /**
   * Reconciles a live transcript's working flag against a host status update.
   * An explicit `working -> ready` transition or `unavailable` settles the turn, while a duplicate
   * `ready` echoed on head/metadata updates does not wipe live streaming or unsettled turn work.
   */
  private reconcileTranscriptStatus(chat: Chat, previousStatus: SessionStatus | null, status: SessionStatus | null): void {
    const transcript = chat.transcript;
    if (!transcript || !status) return;
    if (status === "working") {
      chat.inferredWorking = false;
      transcript.settle(true);
      return;
    }
    if (status === "unavailable") {
      chat.inferredWorking = false;
      transcript.settle(false);
      chat.stopping = false;
      return;
    }
    if (status === "ready") {
      if (previousStatus === "working" || !chat.inferredWorking) {
        chat.inferredWorking = false;
        transcript.settle(false);
        chat.stopping = false;
      }
      return;
    }
    if (status === "needsAttention" || status === "starting") {
      if (!chat.inferredWorking) {
        transcript.settle(false);
        chat.stopping = false;
      }
    }
  }

  /** Stores a session's metadata and returns whether any persisted (non-ephemeral) field changed. */
  private storeSession(session: ClientSession): boolean {
    const sessions = this.sessions.get(session.hostId) ?? new Map<string, Session>();
    const previous = sessions.get(session.sessionId);
    const next = sessionOf(session);
    sessions.set(session.sessionId, next);
    this.sessions.set(session.hostId, sessions);
    if (!previous) return true;
    const isSelected = this.selection?.kind === "chat" && this.selection.sessionId === next.sessionId;
    return previous.name !== next.name || previous.emoji !== next.emoji || previous.folderName !== next.folderName
      || previous.purpose !== next.purpose || previous.statusText !== next.statusText
      || previous.hasAgent !== next.hasAgent || previous.agent !== next.agent
      || previous.createdAt !== next.createdAt || (isSelected && previous.lastMessageAt !== next.lastMessageAt)
      || previous.statusChangedAt !== next.statusChangedAt
      || previous.archived !== next.archived
      || previous.pi?.model?.provider !== next.pi?.model?.provider
      || previous.pi?.model?.id !== next.pi?.model?.id
      || previous.pi?.model?.name !== next.pi?.model?.name
      || previous.pi?.thinkingLevel !== next.pi?.thinkingLevel
      || previous.pi?.actualModel?.provider !== next.pi?.actualModel?.provider
      || previous.pi?.actualModel?.accountId !== next.pi?.actualModel?.accountId
      || previous.pi?.actualModel?.accountLabel !== next.pi?.actualModel?.accountLabel
      || previous.pi?.actualModel?.id !== next.pi?.actualModel?.id
      || previous.pi?.actualModel?.thinking !== next.pi?.actualModel?.thinking;
  }

  private rebuildHosts(): void {
    this.hosts = this.listedHosts.map(host => ({
      hostId: host.hostId,
      hostGeneration: host.hostGeneration,
      label: host.label,
      hostKind: host.hostKind,
      ...(host.model ? { model: host.model } : {}),
      status: host.online ? "online" : "offline",
      lastSeenAt: host.lastSeenAt,
      sessions: [...(this.sessions.get(host.hostId)?.values() ?? [])].sort(bySessionOrder),
    }));
    this.refreshRecentChats();
    if (this.selection?.kind === "new" && this.selection.assistant) this.openHostId = this.assistantHost?.hostId ?? null;
    if (this.openHostId && !this.hosts.some(host => host.hostId === this.openHostId)) {
      this.openHostId = null;
      this.selection = null;
      this.closeOpened();
    }
    const selection = this.selection;
    if (selection?.kind === "chat" && this.openHost && !this.selectedSession && !this.chats.get(selection.sessionId)?.pending.length && !this.opened?.changingBranch) {
      // The chat on screen is gone from its Mac.
      const vanished: ProjectRef = { hostId: this.openHost.hostId, sessionId: selection.sessionId };
      if (this.opened?.hostId === vanished.hostId && this.opened.sessionId === vanished.sessionId) this.closeOpened();
      const target = this.hostsPhase === "loaded"
        ? projectArchiveFallback(
            this.projectForSession(vanished),
            this.recentChats,
            vanished,
            this.askingSessionIds(),
            new Set(this.workingSessionIds),
          )
        : null;
      if (target?.kind === "chat") {
        this.selectChat(target.hostId, target.sessionId);
      } else if (target?.kind === "new") {
        this.newChat(null, target.projectId);
      } else {
        this.selection = { kind: "new" };
      }
    }
  }

  /** Opens a Mac: new chats start on it. */
  openMac(hostId: string): void {
    if (hostId === this.openHostId) return;
    // Typing may start before the first host listing arrives. Adopt that unassigned draft,
    // but never replace a destination draft already saved for this host.
    const draft = this.selection;
    if (!this.openHostId && draft?.kind === "new" && !draft.assistant) {
      const source = this.draftKey(draft), target = this.draftKey(draft, hostId);
      if (this.hasDraft(source) && !this.hasDraft(target)) {
        this.writeDraft(target, this.drafts.get(source) ?? "");
        const skill = this.draftSkills.get(source), files = this.draftFiles.get(source);
        if (skill) this.draftSkills.set(target, skill);
        if (files) this.draftFiles.set(target, files);
        this.writeDraft(source, "");
        this.draftFiles.delete(source);
      }
    }
    this.openHostId = hostId;
    this.branchFocus = undefined;
    if (!this.newProjectId && !(this.selection?.kind === "new" && this.selection.assistant)) this.selection = { kind: "new" };
    this.closeOpened();
    this.failure = null;
    this.changed();
  }

  // MARK: - Records

  private receiveRecords(sessionId: string, epoch: number, records: TranscriptRecord[]): void {
    const chat = this.chats.get(sessionId);
    if (!chat?.transcript || this.opened?.sessionId !== sessionId || this.readOnly) return;
    if (chat.epoch !== null && chat.epoch !== epoch) return;
    chat.epoch = epoch;
    if (records[0] && records[0].cursor > chat.transcript.lastCursor + 1) {
      // A batch that does not follow what is held: open again from what is held.
      void this.openChat(sessionId);
      return;
    }
    this.changeChat(sessionId, transcript => transcript.append(records));
    const currentStatus = this.findSession(sessionId)?.status ?? null;
    if (currentStatus !== "unavailable") {
      if (chat.transcript.hasUnsettledTurn || chat.transcript.hasLiveProgress) {
        if (!chat.transcript.working) {
          chat.transcript.working = true;
          chat.inferredWorking = true;
        }
      } else if (chat.inferredWorking && currentStatus !== "working") {
        chat.inferredWorking = false;
        chat.transcript.working = false;
        chat.stopping = false;
      }
    }
    this.settleHistory(chat);
    this.changed();
  }

  private receiveProgress(sessionId: string, slot: string, snapshot: unknown): void {
    if (this.opened?.sessionId !== sessionId || this.readOnly) return;
    const chat = this.chats.get(sessionId);
    if (!chat?.transcript) return;
    const wasWorking = chat.transcript.working;
    const hadLive = chat.transcript.live.length > 0;
    const prevQuestion = chat.transcript.question;
    chat.transcript.progress(slot, snapshot);
    const currentStatus = this.findSession(sessionId)?.status ?? null;
    if (slot !== "question" && currentStatus !== "unavailable") {
      if (chat.transcript.hasLiveProgress) {
        if (!chat.transcript.working) {
          chat.transcript.working = true;
          chat.inferredWorking = true;
        }
      } else if (chat.inferredWorking && !chat.transcript.hasUnsettledTurn && currentStatus !== "working") {
        chat.inferredWorking = false;
        chat.transcript.working = false;
        chat.stopping = false;
      }
    }
    const hasLive = chat.transcript.live.length > 0;
    const nextQuestion = chat.transcript.question;
    const questionChanged = prevQuestion?.kind !== nextQuestion?.kind || prevQuestion?.title !== nextQuestion?.title;
    // Live text and partial tool output update the active FeedItem directly without forcing
    // ChatApp, the sidebar, or the surrounding Conversation shell to re-render on every chunk.
    if (wasWorking !== chat.transcript.working || hadLive !== hasLive || questionChanged) {
      this.changed(false);
    } else {
      this.keepFeed();
    }
  }

  private receiveReset(sessionId: string, epoch: number, keep: number): void {
    const chat = this.chats.get(sessionId);
    if (!chat?.transcript) return;
    if (this.opened?.sessionId !== sessionId) {
      // A warm background chat was cut back: drop its stale transcript instead of mutating it in memory.
      this.releaseChatData(sessionId, chat, false);
      return;
    }
    if (chat.epoch !== null && epoch <= chat.epoch) return;
    if (this.readOnly) {
      void this.openChat(sessionId, true);
      return;
    }
    chat.olderRequest = null;
    chat.epoch = epoch;
    const first = chat.transcript.firstCursor;
    chat.transcript.cut(keep);
    // A cut below everything held leaves the records before it to be read as older history.
    if (chat.transcript.firstCursor === null && first !== null) chat.older = keep > 0 ? keep + 1 : null;
    this.settleHistory(chat);
    this.changed();
  }

  private settleHistory(chat: Chat): void {
    if (chat.history.kind === "loaded") chat.history = { kind: "loaded", records: chat.transcript?.records.length ?? 0, hasOlder: chat.older !== null };
  }

  /**
   * Changes a chat, then retires the pending messages the log now holds: the ones whose receipt,
   * written by the Mac just before their user message, carries their commandId (RFD0024).
   */
  private changeChat(sessionId: string, change: (transcript: ChatTranscript) => void): void {
    const chat = this.chat(sessionId);
    chat.transcript ??= new ChatTranscript();
    change(chat.transcript);
    if (!chat.transcript.working) chat.stopping = false;
    const delivered = chat.transcript.delivered;
    if (!chat.pending.length) return;
    const landed = chat.pending.filter(prompt => delivered.has(prompt.id));
    if (!landed.length) return;
    for (const prompt of landed) this.cancelRetry(prompt.id);
    chat.pending = chat.pending.filter(prompt => !delivered.has(prompt.id));
  }

  // MARK: - History

  /** Jump means no presentation backlog, including records still being fetched from the socket. */
  async jumpToLatest(sessionId: string): Promise<void> {
    if (this.selection?.kind !== "chat" || this.selection.sessionId !== sessionId) return;
    this.chat(sessionId).feed.fastForward();
    this.changed(false);
    await this.openChat(sessionId);
  }

  /** Opens from the held cursor (or newest page); subsequent records follow on the socket. */
  async openChat(sessionId: string, fresh = false): Promise<void> {
    const session = this.openHost?.sessions.find(candidate => candidate.sessionId === sessionId);
    const hostId = session?.hostId ?? this.openHostId;
    const connection = this.connection;
    const chat = this.chat(sessionId);
    if (!hostId || !connection?.active) return;
    const request = {};
    chat.openRequest = request;
    chat.olderRequest = null;
    if (this.opened && this.opened.sessionId !== sessionId) {
      const previous = this.chats.get(this.opened.sessionId);
      if (previous) {
        previous.openRequest = null;
        previous.olderRequest = null;
      }
      connection.closeSession(this.opened.sessionId);
    }
    const opened: OpenChat = this.opened?.hostId === hostId && this.opened.sessionId === sessionId
      ? this.opened : { hostId, sessionId, queueRevision: 0 };
    this.opened = opened;
    this.chats.delete(sessionId);
    this.chats.set(sessionId, chat);
    const knownEpoch = session?.epoch ?? null;
    const knownHead = session?.head ?? 0;
    const cursor = chat.transcript?.lastCursor ?? 0;
    // Only resume incrementally when caught up or within one small window of the server head;
    // if a warm session fell far behind (or changed epoch), jump straight to the tail in one fetch
    // instead of pumping hundreds of intermediate records sequentially.
    const farBehind = knownEpoch !== null && (chat.epoch === null || knownEpoch > chat.epoch || (knownEpoch === chat.epoch && knownHead - cursor > initialPageSize));
    const held = !fresh && !session?.archived && !chat.cached && chat.transcript && chat.transcript.records.length > 0 && chat.epoch !== null && !farBehind ? { epoch: chat.epoch, cursor } : null;
    const epochBefore = chat.epoch;
    if (!held) chat.history = { kind: "loading" };
    this.changed(false);
    try {
      let result = await connection.open(held ? { hostId, sessionId, have: held } : { hostId, sessionId, window: { last: initialPageSize } });
      if (this.opened !== opened || this.chats.get(sessionId) !== chat || chat.openRequest !== request) return;
      // The account now watches this Session. Changes during the read trigger another snapshot.
      if (session?.archived) {
        // A native client can continue writing to an old session after the branch moved on.
        // Never display those new records as part of a frozen version.
        await this.refreshBranches(opened);
        if (this.opened !== opened || chat.openRequest !== request) return;
        if (connection.branches && !opened.branches) throw new Error("Could not verify the saved version.");
        const saved = opened.branches?.entries.find(entry => entry.sessionId === sessionId)?.saved;
        if (saved) {
          if (result.epoch === saved.epoch && (result.records[0]?.cursor ?? 0) > saved.cursor) {
            const page = await connection.older(sessionId, saved.cursor + 1, initialPageSize);
            if (this.opened !== opened || chat.openRequest !== request) return;
            result = { ...result, ...page };
          }
          const tip = result.records.find(record => record.cursor === saved.cursor);
          if (result.epoch !== saved.epoch || tip?.hash !== saved.hash) {
            throw new Error("The saved transcript has changed. This version can no longer be restored.");
          }
          result = { ...result, records: result.records.filter(record => record.cursor <= saved.cursor), progress: [] };
        }
      } else {
        void this.refreshQueue(opened);
        void this.refreshBranches(opened);
      }
      chat.openRequest = null;
      if (chat.epoch !== epochBefore && chat.epoch !== null && result.epoch !== null && result.epoch < chat.epoch) {
        void this.openChat(sessionId);
        return;
      }
      const keptAfterReset = Boolean(held && chat.epoch === result.epoch && chat.transcript !== null);
      const hasGap = keptAfterReset && result.records[0] !== undefined
        && result.records[0].cursor > chat.transcript!.lastCursor + 1;
      if (!held || !keptAfterReset || hasGap) {
        chat.transcript = null;
        chat.older = result.older ?? (result.records[0] && result.records[0].cursor > 1 ? result.records[0].cursor : null);
      }
      chat.epoch = result.epoch;
      chat.cached = false;
      // Re-read live session metadata after the await: status may have changed to working while open() was in flight.
      const liveSession = this.sessions.get(hostId)?.get(sessionId) ?? session;
      this.changeChat(sessionId, transcript => {
        transcript.append(result.records);
        for (const { slot, snapshot } of result.progress) transcript.progress(slot, snapshot);
        const status = liveSession?.status ?? null;
        if (status === "working") {
          chat.inferredWorking = false;
          transcript.settle(true);
        } else if (status === "unavailable") {
          chat.inferredWorking = false;
          transcript.settle(false);
        } else if (transcript.hasLiveProgress || (status === null && transcript.hasRunningTools)) {
          chat.inferredWorking = true;
          transcript.working = true;
        } else if (status) {
          chat.inferredWorking = false;
          transcript.settle(false);
        }
      });
      chat.feed.restoreHistory(chat.transcript, chat.feedPending);
      chat.history = { kind: "loaded", records: chat.transcript!.records.length, hasOlder: chat.older !== null };
      void this.readAnswers(opened);
      this.evictInactiveChats();
    } catch (error) {
      if (chat.openRequest !== request && chat.openRequest !== null) return;
      if (chat.openRequest === request) chat.openRequest = null;
      if (this.opened === opened) {
        if (session?.archived) chat.transcript = null;
        chat.history = { kind: "failed", message: describe(error) };
      }
    }
    this.changed();
  }

  /** Reads the page before the oldest one shown; nothing when this is the beginning. */
  async loadOlderHistory(sessionId: string): Promise<void> {
    const chat = this.chat(sessionId);
    const connection = this.connection;
    if (!connection?.active || chat.history.kind !== "loaded" || chat.older === null || this.opened?.sessionId !== sessionId) return;
    const request = {};
    const before = chat.older;
    const records = chat.history.records;
    chat.olderRequest = request;
    chat.history = { kind: "loadingOlder", records };
    this.changed();
    try {
      const page = await connection.older(sessionId, before, historyPageSize);
      if (this.opened?.sessionId !== sessionId || this.chats.get(sessionId) !== chat || chat.olderRequest !== request) return;
      chat.olderRequest = null;
      if (page.epoch === chat.epoch && chat.older === before) {
        chat.older = page.older;
        this.changeChat(sessionId, transcript => transcript.prepend(page.records));
        chat.feed.prependHistory(chat.transcript, chat.feedPending);
      }
      chat.history = { kind: "loaded", records: chat.transcript?.records.length ?? 0, hasOlder: chat.older !== null };
    } catch (error) {
      if (this.chats.get(sessionId) !== chat || chat.olderRequest !== request) return;
      chat.olderRequest = null;
      chat.history = { kind: "loaded", records: chat.transcript?.records.length ?? records, hasOlder: chat.older !== null };
      this.failure = describe(error);
    }
    this.changed();
  }

  private closeOpened(): void {
    if (this.opened) {
      const openedChat = this.chats.get(this.opened.sessionId);
      if (openedChat) {
        openedChat.openRequest = null;
        openedChat.olderRequest = null;
      }
      this.connection?.closeSession(this.opened.sessionId);
    }
    this.opened = null;
  }

  // MARK: - Selecting

  /** Shows a chat, on whichever Mac it is. */
  selectChat(hostId: string, sessionId: string, focus?: BranchFocus): void {
    this.navigationRevision += 1;
    if (hostId !== this.openHostId) this.openMac(hostId);
    this.branchFocus = focus;
    this.selection = { kind: "chat", sessionId };
    const chat = this.chat(sessionId);
    this.chats.delete(sessionId);
    this.chats.set(sessionId, chat);
    if (!chat.transcript) this.hydrateCachedPreview(hostId, sessionId, chat);
    this.failure = null;
    if (this.opened?.sessionId !== sessionId) void this.openChat(sessionId, focus?.cursor === "end");
    this.evictInactiveChats();
    this.changed();
  }

  /** A new chat on `hostId` (the open Mac when not given). */
  newChat(hostId: string | null = null, projectId: string | null = null, coordinator = false): void {
    if (!hostId && !projectId && this.isAssistant && this.hosts.some(host => host.hostId === this.assistantReturnHostId)) {
      hostId = this.assistantReturnHostId;
    }
    if (!hostId && this.openHost?.status !== "online") hostId = this.hosts.find(host => host.status === "online")?.hostId ?? null;
    this.branchFocus = undefined;
    this.navigationRevision += 1;
    const next: Selection = projectId ? { kind: "new", projectId, ...(coordinator && { coordinator }) } : { kind: "new" };
    // Returning from a member on another machine must recover the project draft on its original host.
    if (projectId && !hostId && !this.hasDraft(this.draftKey(next))) {
      hostId = this.hosts.find(host => this.hasDraft(this.draftKey(next, host.hostId)))?.hostId ?? null;
    }
    if (hostId && hostId !== this.openHostId) this.openMac(hostId);
    this.selection = next;
    this.closeOpened();
    this.evictInactiveChats();
    this.failure = null;
    this.changed();
  }

  /** A delayed New Project dialog may only select into the draft that opened it. */
  onDraftProjectCreated(): (projectId: string) => void {
    const draft = this.selection, revision = this.navigationRevision;
    return projectId => {
      if (this.selection === draft && this.navigationRevision === revision) this.chooseDraftProject(projectId);
    };
  }

  /** Change filing, not draft identity: scoped drafts, uploads and dictation stay intact. */
  chooseDraftProject(projectId: string | null): void {
    const draft = this.selection;
    if (this.isSending || draft?.kind !== "new" || draft.assistant || (draft.projectId ?? null) === projectId) return;
    if (projectId && !this.projectSnapshot?.projects.some(project => project.id === projectId && !project.archived)) return;
    const draftScope = draft.draftScope ?? this.draftKey(draft).slice(`${this.openHostId}/`.length);
    this.navigationRevision += 1;
    const ignoreProjectModel = draft.ignoreProjectModel || this.draftModelChoices.has(this.manualModelKey);
    this.selection = { kind: "new", draftScope, ...(projectId && { projectId }), ...(ignoreProjectModel && { ignoreProjectModel: true }) };
    this.failure = null;
    this.changed();
  }

  /** A new draft moves to the chosen host; an existing chat asks before forking. */
  chooseHost(hostId: string): void {
    if (this.isAssistant) return;
    const selection = this.selection;
    const target = this.hosts.find(host => host.hostId === hostId);
    if (this.isSending || !selection || !target || target.status !== "online" || hostId === this.openHostId || this.hostFork) return;
    if (selection.kind === "chat") {
      this.offerHostFork(selection, target);
      return;
    }
    this.navigationRevision += 1;
    const text = this.draft(selection);
    const files = this.attachments(selection);
    this.setDraft("", selection);
    this.setAttachments([], selection);
    this.openMac(hostId);
    this.selection = selection;
    if (text) this.setDraft(text);
    this.setAttachments(files);
    this.changed();
  }

  /** A trail follows its split in the destination, including a split before the first message. */
  branchFocus?: BranchFocus;
  onBranchReplaced?: (previous: string, next: string) => void;

  get branches(): BranchSnapshot | undefined {
    const opened = this.opened;
    if (this.selection?.kind === "chat" && opened?.sessionId === this.selection.sessionId
      && opened.hostId === this.openHostId) return opened.branches;
    return undefined;
  }

  get readOnly(): boolean {
    if (this.selection?.kind !== "chat" || !this.openHostId) return false;
    const session = this.sessions.get(this.openHostId)?.get(this.selection.sessionId);
    return !!session && (session.archived || Boolean(this.branches?.entries.some(entry =>
      entry.version && entry.hostId === session.hostId && entry.sessionId === session.sessionId)));
  }

  private async refreshBranches(opened: OpenChat): Promise<void> {
    const connection = this.connection;
    if (!connection?.active || !connection.branches) return;
    try {
      const { hostId, sessionId } = opened;
      const snapshot = await connection.branches({ op: "list", hostId, sessionId });
      if (this.opened !== opened || this.connection !== connection || (opened.branches && snapshot.revision <= opened.branches.revision)) return;
      opened.branches = snapshot;
      this.changed(false);
    } catch (error) {
      // Earlier clouds can still serve a normal chat. An archived route needs its return link.
      if (this.opened === opened && this.readOnly && !opened.branches) {
        this.failure = "Could not load version history. " + describe(error);
        this.changed(false);
      }
    }
  }

  /** Capture what the person saw when opening the editor or confirmation, not on submission. */
  get branchSource(): BranchSource | null {
    const history = this.forkHistory, branches = this.branches;
    return history && branches && this.openHostId
      ? { ...history, hostId: this.openHostId, revision: branches.revision } : null;
  }

  /** The server performs the cut, snapshot and resend as one operation. Never use the draft. */
  async changeBranch(request: BranchMutation): Promise<string | null> {
    const connection = this.connection, opened = this.opened;
    const source = this.branchSource;
    if (!connection?.active || !connection.branches || !opened) return "Reconnect to change this conversation.";
    if (opened.changingBranch) return "A branch change is already in progress.";
    if (!source || source.sessionId !== request.sessionId || source.hostId !== request.hostId
      || source.revision !== request.revision || source.epoch !== request.epoch
      || (request.op === "fork" ? source.head < request.head : source.head !== request.head)) {
      return "The conversation changed. Close this and choose the message again.";
    }
    const navigation = this.navigationRevision;
    const stillHere = () => this.opened === opened && this.connection === connection && this.navigationRevision === navigation;
    opened.changingBranch = true;
    try {
      const original = opened.branches?.entries.find(entry => entry.sessionId === opened.sessionId);
      const active = opened.branches?.entries.find(entry => !entry.version && entry.branchId === original?.branchId);
      const result = await connection.branches(request);
      if (connection !== this.connection) return null;
      const target = result.opened;
      const host = target && this.hosts.find(host => host.hostId === target.hostId);
      if (!target || !host) return result.warning ?? "Could not open the new session.";
      if (!opened.branches || result.revision >= opened.branches.revision) opened.branches = result;
      const entry = result.entries.find(item => item.sessionId === target.sessionId && item.hostId === target.hostId);
      if (request.op !== "fork") {
        const previous = active ?? opened;
        const records = this.sessions.get(previous.hostId);
        const session = records?.get(previous.sessionId);
        if (session) records!.set(session.sessionId, { ...session, archived: true, hasAgent: false });
        this.onBranchReplaced?.(previous.sessionId, target.sessionId);
        // Edits, backtracks and restores replace the active session. Its unsent draft follows it.
        const from = previous.hostId + "/chat/" + previous.sessionId;
        const to = target.hostId + "/chat/" + target.sessionId;
        for (const map of [this.drafts, this.draftSkills]) {
          const value = map.get(from);
          if (value && !map.has(to)) { map.set(to, value); map.delete(from); }
        }
        const files = this.draftFiles.get(from);
        if (files && !this.draftFiles.has(to)) { this.draftFiles.set(to, files); this.draftFiles.delete(from); }
      }
      this.addCreatedSession(host, { sessionId: target.sessionId, name: entry?.name, createdAt: entry?.createdAt },
        host.hostKind === "windows" ? "codex" : "pi");
      if (stillHere()) {
        const notice = request.op === "fork" || result.warning ? undefined
          : request.op === "restore" ? "Version restored" : "Previous version saved";
        this.selectChat(target.hostId, target.sessionId, { cursor: "end", notice });
      }
      if (result.warning && this.selectedSession?.sessionId === target.sessionId) this.failure = result.warning;
      this.changed(false);
      return null;
    } catch (error) {
      if (stillHere()) void this.refreshBranches(opened);
      return describe(error);
    } finally {
      opened.changingBranch = false;
    }
  }

  /** Only offer destinations once the selected chat has a live, forkable snapshot. */
  get forkHistory() {
    const selection = this.selection;
    if (selection?.kind !== "chat" || this.opened?.sessionId !== selection.sessionId || this.opened.hostId !== this.openHostId) return null;
    const chat = this.chats.get(selection.sessionId);
    if (!chat || chat.cached || chat.epoch === null || !chat.transcript || chat.openRequest
      || (chat.history.kind !== "loaded" && chat.history.kind !== "loadingOlder")) return null;
    return { sessionId: selection.sessionId, epoch: chat.epoch, head: chat.transcript.lastCursor };
  }

  private offerHostFork(selection: Extract<Selection, { kind: "chat" }>, target: Host): void {
    const source = this.openHost;
    if (!source || !this.ready()) return;
    if (target.status !== "online") { this.report(`${target.label} is offline.`); return; }
    const history = this.forkHistory;
    if (!history) {
      this.report("The live history is not ready to fork yet.");
      return;
    }
    const sourceRef = this.reference(source);
    const snapshot = { target: this.reference(target), sourceHostId: source.hostId, ...history };
    const previous = this.forkAttempts.get(forkKey(sourceRef, snapshot));
    if (previous?.sending) { this.report("The fork is still awaiting a reply from the destination."); return; }

    this.failure = null;
    const fork: HostFork = { destination: target.label, source: sourceRef, selection, snapshot,
      needsFolder: false, stage: { kind: "planning" } };
    if (previous) {
      this.setHostFork({ ...fork, stage: { kind: "uncertain", attempt: previous.attempt } });
    } else {
      void this.planHostFork(fork);
    }
  }

  private setHostFork(fork: HostFork | null): void {
    this.fork = fork;
    this.changed();
  }

  cancelHostFork(): void {
    if (!this.hostFork || this.hostFork.stage.kind === "sending") return;
    this.setHostFork(null);
  }

  retryHostForkPlan(): void {
    const fork = this.hostFork;
    if (fork?.stage.kind === "planFailed") void this.planHostFork(fork);
  }

  chooseHostForkAgent(agent: CodingAgent): void {
    const fork = this.hostFork;
    if (fork?.stage.kind !== "ready") return;
    const decision = fork.stage.plan.decision;
    if (decision.kind === "choose" && decision.agents.includes(agent)) {
      this.setHostFork({ ...fork, stage: { ...fork.stage, chosen: agent } });
    }
  }

  private hostForkRoute(fork: HostFork, snapshot = fork.snapshot): { error: string } | { target: Host; connection: AccountLink } {
    const target = this.hosts.find(host => host.hostId === snapshot.target.hostId);
    if (this.openHost?.hostGeneration !== fork.source.hostGeneration
      || (target && target.hostGeneration !== snapshot.target.hostGeneration)) {
      return { error: "A host has changed. Cancel and choose the destination again." };
    }
    if (!target || target.status !== "online") return { error: `${fork.destination} is offline.` };
    const connection = this.connection;
    if (!connection?.active || !this.canSendToSelection) {
      return { error: "Not connected to the source session. Try again when it is online." };
    }
    return { target, connection };
  }

  private forkSnapshotCurrent(fork: HostFork): boolean {
    return this.chats.get(fork.snapshot.sessionId)?.epoch === fork.snapshot.epoch;
  }

  private async planHostFork(fork: HostFork, notice?: string): Promise<void> {
    const fail = (error: string) => this.setHostFork({ ...fork, stage: { kind: "planFailed" }, error });
    const route = this.hostForkRoute(fork);
    if ("error" in route) { fail(route.error); return; }
    if (!this.forkSnapshotCurrent(fork)) { fail("The source history changed. Cancel and choose the destination again."); return; }

    const pending: HostFork = { ...fork, stage: { kind: "planning" }, error: notice };
    this.setHostFork(pending);
    try {
      const plan = await route.connection.command("axo.remote.session.fork.plan", fork.snapshot);
      if (this.hostFork !== pending) return;
      const current = this.hostForkRoute(fork);
      if ("error" in current) { fail(current.error); return; }
      if (current.connection !== route.connection || !this.forkSnapshotCurrent(fork)) {
        fail("The source connection or history changed. Check compatible agents again.");
        return;
      }
      this.setHostFork({ ...fork, stage: { kind: "ready", plan }, error: notice });
    } catch (error) {
      if (this.hostFork === pending) fail(`Could not check compatible agents: ${describe(error)}`);
    }
  }

  async confirmHostFork(folderInput: string): Promise<void> {
    const fork = this.hostFork;
    if (!fork) return;
    if (fork.stage.kind === "uncertain") {
      await this.sendHostFork(fork, fork.stage.attempt);
      return;
    }
    if (fork.stage.kind !== "ready") return;
    const { decision } = fork.stage.plan;
    const agent = decision.kind === "keep" ? decision.agent : fork.stage.chosen;
    if (decision.kind === "unavailable" || !agent) return;
    if (!this.forkSnapshotCurrent(fork)) {
      this.setHostFork({ ...fork, stage: { kind: "planFailed" }, error: "The source history changed. Cancel and choose the destination again." });
      return;
    }
    const folder = hostV1Methods["axo.remote.session.fork"].shape.folder.safeParse(fork.needsFolder ? folderInput : undefined);
    if (!folder.success) {
      this.setHostFork({ ...fork, error: "Enter an absolute path to a folder on the destination host." });
      return;
    }
    await this.sendHostFork(fork, { agent, params: { ...fork.snapshot, requestId: crypto.randomUUID(),
      ...(folder.data !== undefined ? { folder: folder.data } : {}), ...(decision.kind === "choose" ? { agent } : {}) } });
  }

  private async sendHostFork(fork: HostFork, attempt: ForkAttempt): Promise<void> {
    const route = this.hostForkRoute(fork, attempt.params);
    if ("error" in route) { this.setHostFork({ ...fork, error: route.error }); return; }
    const { params } = attempt;
    const key = forkKey(fork.source, params);
    const pending: HostFork = { ...fork, stage: { kind: "sending", attempt }, error: undefined };
    this.forkAttempts.set(key, { attempt, sending: true });
    this.setHostFork(pending);
    const snapshot = this.projectSnapshot;
    const project = this.projectOf({ hostId: fork.source.hostId, sessionId: params.sessionId });
    try {
      const { session } = await route.connection.command("axo.remote.session.fork", params);
      if (session.sessionId === params.sessionId) throw new Error("The destination did not return an independent session.");
      this.forkAttempts.delete(key);
      if (this.hostFork !== pending) return;
      const validDestination = () => this.hosts.some(host => host.hostId === route.target.hostId && host.hostGeneration === route.target.hostGeneration);
      if (!validDestination()) {
        this.setHostFork({ ...fork, stage: { kind: "planFailed" }, error: "The destination host changed before the fork was opened." });
        return;
      }
      this.addCreatedSession(route.target, session, attempt.agent);
      const destination = { hostId: route.target.hostId, sessionId: session.sessionId };
      const filed = !snapshot || !project || project.archived || await this.fileNewSession(destination, project, snapshot.revision);
      if (this.hostFork !== pending) return;
      this.fork = null;
      if (!validDestination()) {
        this.report("The destination host changed before the fork could be opened.");
        return;
      }
      this.selectChat(route.target.hostId, session.sessionId);
      if (!filed) this.report("Fork created. Check its project in the session menu.");
    } catch (error) {
      const message = describe(error);
      const rejected = forkHarnessRejected(error);
      const needsFolder = error instanceof AxoRpcError && error.code !== -32004 && message === chooseDestinationFolder;
      if (rejected || needsFolder) this.forkAttempts.delete(key);
      else this.forkAttempts.set(key, { attempt, sending: false });
      if (this.hostFork !== pending) return;
      if (rejected) {
        await this.planHostFork(fork, "The selected coding agent is no longer available. Review the new plan.");
      } else if (needsFolder && fork.stage.kind === "ready") {
        this.setHostFork({ ...fork, needsFolder: true, error: message });
      } else if (needsFolder) {
        await this.planHostFork({ ...fork, needsFolder: true }, message);
      } else {
        this.setHostFork({ ...fork, stage: { kind: "uncertain", attempt }, error: `Could not confirm the fork: ${message}` });
      }
    }
  }

  /** The coding agent the new chat starts with. */
  chooseAgent(agent: CodingAgent): void {
    if (this.isAssistant) return;
    if (this.isSending || this.projectModel || this.selection?.kind !== "new" || agent === this.newChatAgent || !CODING_AGENTS.some(choice => choice.agent === agent)
      || (this.availableCodingAgents !== null && !this.availableCodingAgents.includes(agent))) return;
    this.draftSkills.delete(this.draftKey(this.selection));
    this.preferredAgent = agent;
    this.changed();
  }

  dismissFailure(): void {
    this.failure = null;
    this.changed();
  }

  // MARK: - Drafts and sending

  private hasDraft(key: string): boolean {
    return this.drafts.has(key) || this.draftFiles.has(key) || this.draftSkills.has(key);
  }

  private draftKey(selection: Selection, hostId = this.openHostId): string {
    if (selection.kind === "chat") return `${hostId}/chat/${selection.sessionId}`;
    if (selection.assistant) return "assistant";
    if (selection.draftScope) return `${hostId}/${selection.draftScope}`;
    const scope = selection.coordinator ? "coordinator" : "new";
    return selection.projectId ? `${hostId}/${scope}/${selection.projectId}` : `${hostId}/new`;
  }

  get selectedDraftKey(): string | null {
    return this.selection ? this.draftKey(this.selection) : null;
  }

  /** A captured draft key still names its original Mac and chat after navigation. */
  appendToDraft(key: string, append: (draft: string) => string): string {
    const text = append(this.drafts.get(key) ?? "");
    this.writeDraft(key, text);
    return text;
  }

  draft(selection: Selection | null = this.selection): string {
    return selection ? this.drafts.get(this.draftKey(selection)) ?? "" : "";
  }

  setDraft(text: string, selection: Selection | null = this.selection): void {
    if (!selection) {
      if (!text || this.readOnly) return;
      // A removed destination must not turn the still-editable composer into a keystroke sink.
      this.selection = selection = { kind: "new" };
    }
    this.writeDraft(this.draftKey(selection), text);
  }

  /** New chats have no commands until first send. Only suggest skills from a recent Pi on this host. */
  get skillSourceId(): string | null {
    if (this.selection?.kind === "chat") {
      const session = this.selectedSession;
      return session && (!session.agent || session.agent === "pi") ? session.sessionId : null;
    }
    if (this.selection?.kind !== "new" || this.newChatAgent !== "pi") return null;
    return this.recentChats.find(({ host, session }) =>
      host.hostId === this.openHostId && host.hostGeneration === this.openHost?.hostGeneration
      && (session.agent === "pi" || (!session.agent && session.pi))
      && (session.status === "ready" || session.status === "working" || session.status === "needsAttention")
    )?.session.sessionId ?? null;
  }

  get draftSkill(): string | null {
    if (this.selection?.kind === "new" && this.newChatAgent !== "pi") return null;
    const key = this.selectedDraftKey;
    return key ? this.draftSkills.get(key) ?? null : null;
  }

  /** Pi takes one explicit skill. Typing, pasting or restoring ordinary dollar text cannot enable one. */
  chooseSkill(name: string | null): void {
    const key = this.selectedDraftKey;
    if (!key) return;
    if (name && mentionsSkill(this.draft(), name)) this.draftSkills.set(key, name);
    else this.draftSkills.delete(key);
    this.changed();
  }

  private writeDraft(key: string, text: string): void {
    const skill = this.draftSkills.get(key);
    if (skill && !mentionsSkill(text, skill)) this.draftSkills.delete(key);
    if (text) {
      this.drafts.delete(key);
      this.drafts.set(key, text);
    } else this.drafts.delete(key);
    this.changed();
  }

  /** The files in the message box. */
  attachments(selection: Selection | null = this.selection): readonly DraftAttachment[] {
    return selection ? this.draftFiles.get(this.draftKey(selection)) ?? [] : [];
  }

  /** True while any draft attachment is actively uploading to the account. */
  get hasUploadsInFlight(): boolean {
    for (const files of this.draftFiles.values()) {
      if (files.some(file => file.state === "uploading")) return true;
    }
    return false;
  }

  /** True when any composer draft has staged attachments (not persisted across page reload). */
  get hasDraftAttachments(): boolean {
    for (const files of this.draftFiles.values()) {
      if (files.length > 0) return true;
    }
    return false;
  }

  /** True while any message send or new-chat start is still awaiting server acknowledgement. */
  get hasSendsInFlight(): boolean {
    for (const prompts of this.draftPending.values()) {
      if (prompts.some(prompt => prompt.state === "sending" || prompt.state === "waking")) return true;
    }
    for (const chat of this.chats.values()) {
      if (chat.pending.some(prompt => prompt.state === "sending" || prompt.state === "waking")) return true;
    }
    return false;
  }

  private setAttachments(files: readonly DraftAttachment[], selection: Selection | null = this.selection): void {
    if (!selection) return;
    const key = this.draftKey(selection);
    if (files.length) this.draftFiles.set(key, [...files]);
    else this.draftFiles.delete(key);
    this.changed();
  }

  /** Adds files to the message box and uploads each to the account at once. */
  async attach(files: readonly { file: Blob; name: string }[]): Promise<void> {
    const selection = this.selection;
    if (!selection) return;
    const room = ASSET_LIMITS.attachmentsPerPrompt - this.attachments(selection).length;
    if (files.length > room) this.report(`A message can carry at most ${ASSET_LIMITS.attachmentsPerPrompt} files.`);
    const added = files.slice(0, Math.max(0, room)).map(({ file, name }): DraftAttachment => {
      const tooLarge = file.size > ASSET_LIMITS.assetBytes;
      return {
        id: this.newId(),
        file,
        name: safeFileName(name),
        mimeType: assetTypeOf(file.type),
        size: file.size,
        state: tooLarge ? "failed" : "uploading",
        uploaded: null,
        error: tooLarge ? assetSizeError : null,
        transfer: new AssetTransfer(),
        progress: "Preparing…",
      };
    });
    if (!added.length) return;
    this.setAttachments([...this.attachments(selection), ...added], selection);
    await Promise.all(added.filter(attachment => attachment.state === "uploading").map(attachment => this.upload(attachment)));
  }

  /** Upload first. If the user left, edited or removed the recording, keep it a draft. */
  async attachVoice(recording: Blob): Promise<boolean> {
    const selection = this.selection;
    const revision = this.navigationRevision;
    const draft = this.draft();
    const files = this.attachments();
    await this.attach([{ file: recording, name: "voice-message.wav" }]);
    const after = this.attachments();
    return this.selection === selection && this.navigationRevision === revision && this.draft() === draft
      && after.length === files.length + 1 && files.every((file, i) => after[i] === file)
      && after[files.length]?.file === recording && after[files.length].state === "ready";
  }

  private async upload(attachment: DraftAttachment): Promise<void> {
    try {
      attachment.uploaded = await this.uploadAsset(attachment.file, attachment.name, attachment.transfer, label => {
        attachment.progress = label;
        this.changed();
      });
      attachment.state = "ready";
    } catch (error) {
      attachment.state = "failed";
      attachment.error = describe(error);
    }
    this.changed();
  }

  retryAttachment(id: string): void {
    const file = this.attachments().find(file => file.id === id);
    if (!file || file.state !== "failed" || file.size > ASSET_LIMITS.assetBytes) return;
    file.state = "uploading";
    file.progress = "Resuming…";
    file.error = null;
    this.changed();
    void this.upload(file);
  }

  /** Takes a file out of the message box; an uploaded one stays in the account. */
  detach(id: string): void {
    this.attachments().find(file => file.id === id)?.transfer.cancel();
    this.setAttachments(this.attachments().filter(attachment => attachment.id !== id));
  }

  /** Whether what is in the box can go: words or files, and no file still on its way. */
  get canSendDraft(): boolean {
    if (this.selection?.kind === "new" && this.selection.assistant && !this.assistantReady) return false;
    if (this.selection?.kind === "new" && this.availableCodingAgents !== null && !this.availableCodingAgents.includes(this.newChatAgent)) return false;
    const files = this.attachments();
    if (files.some(file => file.state !== "ready")) return false;
    return this.draft().trim().length > 0 || files.length > 0;
  }

  /** Monotonically incremented whenever the user submits a message, so mounted views re-pin to bottom. */
  sendRevision = 0;
  /** Session ID of the most recent user submission, or null when creating a new session. */
  lastSentSessionId: string | null = null;

  private noteSent(sessionId: string | null): void {
    this.sendRevision += 1;
    this.lastSentSessionId = sessionId;
    if (sessionId) this.chats.get(sessionId)?.feed.flushReveal();
  }

  /**
   * Sends what is typed. On a new chat the first message brings the chat into being, in the
   * Mac's home folder.
   */
  async send(delivery: Delivery = this.defaultDelivery): Promise<SendOutcome> {
    const selection = this.selection;
    if (!this.canSubmit || this.readOnly || !selection || !this.canSendDraft || !this.ready()) return { kind: "failed" };
    const hostId = this.openHostId;
    const wasBusy = this.queueBusy;
    const skill = this.draftSkill;
    const submission: Submission = {
      key: this.draftKey(selection), selection, draft: this.draft(), files: [...this.attachments()],
      prompt: { id: this.newId(), text: this.draft().trim(), ...(skill ? { skill } : {}),
        attachments: this.attachments().flatMap(file => file.uploaded ? [file.uploaded] : []), delivery, state: "sending" },
    };
    if (selection.kind === "chat") this.chat(selection.sessionId).pending.push(submission.prompt);
    else this.draftPending.set(submission.key, [...(this.draftPending.get(submission.key) ?? []), submission.prompt]);
    this.submissions.add(submission);
    this.noteSent(selection.kind === "chat" ? selection.sessionId : null);
    // The live composer owns only the next message, before the first asynchronous boundary.
    this.setDraft("");
    this.setAttachments([]);
    const work = async (): Promise<SendOutcome> => {
      if (this.openHostId !== hostId || this.selection !== selection) return { kind: "failed" };
      if (selection.kind === "new") return this.startChat(selection, submission);
      if (!this.ready()) return { kind: "failed" };
      const answers = [...this.answersInFlight.values()].filter(answer => answer.hostId === hostId && answer.sessionId === selection.sessionId);
      const results = await Promise.all(answers.map(answer => answer.result));
      if (results.some(result => !result) || this.openHostId !== hostId
        || this.selection?.kind !== "chat" || this.selection.sessionId !== selection.sessionId) return { kind: "failed" };
      const chat = this.chat(selection.sessionId);
      // An unseen run should not be interrupted just because its history is still loading.
      const protectedTurn = chat.cached || chat.transcript === null || this.protectedSessions.has(selection.sessionId) || this.questions(selection.sessionId).length > 0;
      const effective = delivery === "interrupt" && protectedTurn ? "followUp" : delivery;
      // A stale ready status must never bypass Axo's queue. Older links can still protect
      // unseen turns using the host's default delivery when no queue API exists.
      const queue = effective === "followUp" && (!!this.connection?.queue || (delivery === "followUp" && wasBusy));
      return this.prompt(selection, submission, effective, queue);
    };
    // Serialize queue revisions and host RPCs, not keystrokes or submission capture.
    const result = this.sendTail.then(work).catch(error => this.report(`Not sent: ${describe(error)}`));
    this.sendTail = result;
    try {
      const outcome = await result;
      if (outcome.kind === "failed") this.restoreSubmission(submission);
      return outcome;
    } finally {
      this.submissions.delete(submission);
      this.changed();
    }
  }

  /**
   * Sends a user-confirmed programmatic message (for example from an MCP App `ui/message`) to the
   * currently open chat without touching or restoring the composer's live draft.
   */
  async sendText(text: string, delivery: Delivery = "followUp"): Promise<SendOutcome> {
    const trimmed = text.trim();
    const selection = this.selection;
    if (!trimmed || this.readOnly || selection?.kind !== "chat" || !this.ready()) {
      return { kind: "failed" };
    }
    const hostId = this.openHostId;
    const wasBusy = this.queueBusy;
    const submission: Submission = {
      key: this.draftKey(selection),
      selection,
      draft: trimmed,
      files: [],
      prompt: { id: this.newId(), text: trimmed, attachments: [], delivery, state: "sending" },
    };
    this.chat(selection.sessionId).pending.push(submission.prompt);
    this.submissions.add(submission);
    this.noteSent(selection.sessionId);
    this.changed();
    const work = async (): Promise<SendOutcome> => {
      if (this.openHostId !== hostId || this.selection?.kind !== "chat" || this.selection.sessionId !== selection.sessionId || !this.ready()) {
        return { kind: "failed" };
      }
      const chat = this.chat(selection.sessionId);
      const protectedTurn = chat.cached || chat.transcript === null || this.protectedSessions.has(selection.sessionId) || this.questions(selection.sessionId).length > 0;
      const effective = delivery === "interrupt" && protectedTurn ? "followUp" : delivery;
      const queue = effective === "followUp" && (!!this.connection?.queue || (delivery === "followUp" && wasBusy));
      return this.prompt(selection, submission, effective, queue);
    };
    const result = this.sendTail.then(work).catch(error => this.report(`Not sent: ${describe(error)}`));
    this.sendTail = result;
    try {
      return await result;
    } finally {
      this.submissions.delete(submission);
      this.changed();
    }
  }

  private async startChat(draft: Extract<Selection, { kind: "new" }>, submission: Submission): Promise<SendOutcome> {
    const host = this.openHost;
    if (!host || !this.ready()) return { kind: "failed" };
    if (draft.assistant && host.hostKind !== "cloud") return this.report("Ask Axo runs on Axo Cloud. Reopen your assistant and try again.");
    const target = this.reference(host);
    const revision = this.navigationRevision;
    const connection = this.connection!;
    const scope = this.draftCatalogScope;
    const choice = this.draftModelChoice;
    const agent = this.newChatAgent;
    const snapshot = this.projectSnapshot;
    const project = snapshot?.projects.find(p => p.id === draft.projectId);
    if (draft.coordinator && project?.coordinator) return this.report("This project already has a coordinator. Open it from Projects.");
    if (draft.projectId) {
      if (!project || project.archived) return this.report("This project is unavailable or archived. Your draft is saved.");
      if (this.projectPending) return this.report("Wait for the project change to finish, then send again.");
    }
    const current = () => this.navigationRevision === revision && this.selection === draft
      && this.connection === connection && this.draftCatalogScope === scope && this.ready();
    const create = async (): Promise<CreatedSession> => {
      const prepared = this.preparedChats.get(scope);
      if (prepared) return { sessionId: prepared };
      // Pi is left unsaid, so that a Mac older than the picker still takes the chat.
      const { session } = await connection.command("axo.remote.session.create",
        agent === "pi" ? { target } : { target, agent });
      this.preparedChats.set(scope, session.sessionId);
      return session;
    };
    let created: CreatedSession;
    if (draft.assistant) {
      if (!connection.assistant) return this.report("This server does not support Ask Axo.");
      this.creatingAssistant = true;
      this.assistantRead++;
      try {
        const { session, created: ours } = await prepareAssistant(
          request => connection.assistant!(request), this.newId(), async () => {
            if (!current()) throw new Error("The destination changed.");
            return { hostId: host.hostId, sessionId: (await create()).sessionId };
          });
        this.preparedChats.delete(scope);
        if (this.connection !== connection) return { kind: "failed" };
        this.assistantSession = session;
        this.refreshRecentChats();
        if (!ours) {
          if (!this.sessions.get(session.hostId)?.has(session.sessionId)) await this.refreshHosts();
          if (!current()) return { kind: "failed" };
          if (!this.showAssistant(session)) {
            this.assistantReady = false;
            return this.report("The assistant is still syncing. Your draft is saved.");
          }
          this.moveSubmission(submission, { kind: "chat", sessionId: session.sessionId }, session.hostId);
          return this.report("Another device started Axo. Review your draft and send it here.");
        }
        created = { sessionId: session.sessionId };
      } catch (error) {
        if (!current()) return { kind: "failed" };
        return this.report(this.providerMissing(host, error) ? cloudProviderMessage : assistantFailure(error));
      } finally {
        this.creatingAssistant = false;
        if (!this.assistantSession || !this.assistantReady ||
            (this.selection?.kind === "new" && this.selection.assistant && !current())) void this.refreshAssistant();
      }
    } else {
      try {
        created = await create();
      } catch (error) {
        return this.report(`Could not start the chat: ${describe(error)}`);
      }
    }
    if (!current()) return { kind: "failed" };
    if (project && snapshot) {
      const ref = { hostId: host.hostId, sessionId: created.sessionId };
      const owner = this.projectOf(ref);
      if (owner && owner.id !== project.id) {
        this.preparedChats.delete(scope);
        return this.report("The prepared session moved to another project. Send again to start a new one.");
      }
      const filed = draft.coordinator
        ? await this.updateProjects({ op: "coordinate", id: project.id, revision: snapshot.revision, sessions: [ref] })
        : await this.fileNewSession(ref, project, snapshot.revision);
      if (!current()) return { kind: "failed" };
      if (!filed) return this.report(this.projectError ?? "Project changed. Check the session’s project and try again.");
      const latest = this.projectOf(ref);
      if (!latest || latest.id !== project.id || latest.archived || latest.instructions !== project.instructions
        || latest.name !== project.name || (draft.coordinator && (latest.coordinator?.hostId !== ref.hostId
        || latest.coordinator.sessionId !== ref.sessionId))) {
        return this.report("The project changed. Review its settings before sending.");
      }
    }
    this.addCreatedSession(host, created, agent);
    // Move the NEXT draft with its new chat, independently of the captured first message.
    const chat: Selection = { kind: "chat", sessionId: created.sessionId };
    this.preparedChats.delete(scope);
    if (choice) this.initialModelChoices.set(`${this.agentHostKey}/${created.sessionId}`, choice);
    const selectedSkill = this.draftSkill;
    this.setDraft(this.draft(draft), chat);
    if (selectedSkill && agent === "pi") this.draftSkills.set(this.draftKey(chat), selectedSkill);
    this.setDraft("", draft);
    this.setAttachments(this.attachments(draft), chat);
    this.setAttachments([], draft);
    this.moveSubmission(submission, chat, host.hostId);
    this.selection = chat;
    void this.openChat(created.sessionId);
    return this.prompt(chat, submission);
  }

  private addCreatedSession(host: Host, created: CreatedSession, agent: CodingAgent): void {
    // Listed at once; don't overwrite a real listing that arrived during creation.
    if (!this.sessions.get(host.hostId)?.has(created.sessionId)) this.storeSession({
      hostId: host.hostId,
      sessionId: created.sessionId,
      epoch: null,
      head: 0,
      status: "starting",
      metadata: {
        name: created.name ?? null,
        emoji: created.emoji ?? null,
        folderName: created.folderName ?? null,
        hasAgent: true,
        agent,
        createdAt: created.createdAt ?? Math.floor(Date.now() / 1000),
        lastMessageAt: null,
        archived: false,
      },
    });
    this.rebuildHosts();
  }

  private moveSubmission(submission: Submission, selection: Selection & { kind: "chat" }, hostId: string): void {
    const prompts = this.draftPending.get(submission.key) ?? [];
    this.draftPending.delete(submission.key);
    submission.key = this.draftKey(selection, hostId);
    submission.selection = selection;
    this.chat(selection.sessionId).pending.push(...prompts);
  }

  private removeSubmission(submission: Submission): void {
    const { selection, key, prompt } = submission;
    if (selection.kind === "chat") {
      const chat = this.chat(selection.sessionId);
      chat.pending = chat.pending.filter(candidate => candidate.id !== prompt.id);
    } else {
      this.draftPending.set(key, (this.draftPending.get(key) ?? []).filter(candidate => candidate.id !== prompt.id));
    }
  }

  private restoreSubmission(submission: Submission): void {
    const { key, draft, files, prompt } = submission;
    // Restore all or nothing. A newer text, skill or attachment always belongs to the user.
    if (!(this.drafts.get(key) ?? "").trim() && !this.draftFiles.get(key)?.length && !this.draftSkills.has(key)) {
      this.writeDraft(key, draft);
      if (prompt.skill) this.draftSkills.set(key, prompt.skill);
      if (files.length) this.draftFiles.set(key, [...files]);
      this.removeSubmission(submission);
    } else {
      prompt.state = "failed";
    }
  }

  /** Live authenticated metadata authorizes a destination; a display-history fetch does not. */
  get canSendToSelection(): boolean {
    return !this.readOnly && this.link === "connected" && this.hostsPhase === "loaded" && this.connection?.active === true
      && this.openHost?.status === "online" && this.selection !== null
      && (this.selection.kind === "new" || Boolean(this.selectedSession && isChat(this.selectedSession)));
  }

  private ready(): boolean {
    if (!this.connection?.active || this.link !== "connected" || this.hostsPhase !== "loaded") {
      this.report("Not connected yet. Your message stays in its draft.");
      return false;
    }
    const host = this.openHost;
    if (!host) return false;
    if (host.status !== "online") {
      this.report(`${host.label} is offline.`);
      return false;
    }
    if (!this.canSendToSelection) {
      this.report("This chat is no longer available. Your message was not sent.");
      return false;
    }
    return true;
  }

  private report(message: string): SendOutcome {
    this.failure = message;
    this.changed();
    return { kind: "failed" };
  }

  /** A suggestion can be stale or project-specific. Ask the actual destination before dispatch. */
  private async confirmSkill(selection: Selection & { kind: "chat" }, host: Host, name: string): Promise<boolean> {
    const connection = this.connection!;
    const revision = this.navigationRevision;
    const current = () => this.navigationRevision === revision && this.connection === connection
      && this.selection === selection && this.openHostId === host.hostId && this.openHost?.hostGeneration === host.hostGeneration;
    try {
      // A newly created Pi can briefly return an empty catalog before its first pi.commands event.
      for (const delay of [0, 200, 500, 1000, 1500]) {
        if (delay) await new Promise(resolve => setTimeout(resolve, delay));
        if (!current()) return false;
        const { commands } = await connection.command("axo.remote.session.commands", {
          target: this.reference(host), sessionId: selection.sessionId,
        });
        if (!current()) return false;
        if (commands.length || this.selectedSession?.status !== "starting") {
          if (matchingSkills(commands, name).some(command => skillName(command) === name)) return true;
          break;
        }
      }
      this.report(`Pi doesn't list $${name} in this session. Pick another skill or remove it to send as text.`);
    } catch (error) {
      if (current()) this.report(`Could not verify $${name}. Your message was not sent. ${describe(error)}`);
    }
    return false;
  }

  /**
   * Sends a message to a chat, with its commandId. It shows as pending until its receipt arrives
   * in the log; one whose fate is unknown is sent again with the same id, which the Mac takes at
   * most once.
   */
  private async prompt(selection: Selection & { kind: "chat" }, submission: Submission, delivery: Delivery = submission.prompt.delivery, queue = false): Promise<SendOutcome> {
    if (submission.prompt.delivery !== delivery) {
      const previous = submission.prompt;
      submission.prompt = { ...previous, delivery };
      const chat = this.chat(selection.sessionId);
      chat.pending = chat.pending.map(prompt => prompt === previous ? submission.prompt : prompt);
    }
    const host = this.openHost;
    const { text, skill, attachments } = submission.prompt;
    if (!host || !this.ready()) return { kind: "failed" };
    const initialKey = `${this.agentHostKey}/${selection.sessionId}`;
    const choice = this.initialModelChoices.get(initialKey);
    if (choice) {
      const target = this.reference(host), connection = this.connection!, revision = this.navigationRevision;
      try {
        const { models } = await connection.command("axo.remote.session.models", { target, sessionId: selection.sessionId });
        const current = () => this.navigationRevision === revision && this.connection === connection
          && this.selection === selection && `${this.agentHostKey}/${selection.sessionId}` === initialKey;
        if (!current()) return { kind: "failed" };
        const model = models.find(model => model.provider === choice.model.provider && model.id === choice.model.id);
        if (!model || (choice.thinkingLevel && !model.thinkingLevels.includes(choice.thinkingLevel)))
          return this.report("The chosen model or thinking level is unavailable. Your message was not sent.");
        await connection.command("axo.remote.session.model.set", {
          target, sessionId: selection.sessionId, model: { provider: model.provider, id: model.id },
          ...(choice.thinkingLevel ? { thinkingLevel: choice.thinkingLevel } : {}),
        });
        if (!current()) return { kind: "failed" };
        this.initialModelChoices.delete(initialKey);
        return this.prompt(selection, submission, delivery, queue);
      } catch (error) {
        return this.report(this.providerMissing(host, error) ? cloudProviderMessage
          : `Could not confirm the starting model: ${describe(error)}. Your message was not sent.`);
      }
    }
    if (new TextEncoder().encode(skill ? skillPrompt(skill, text) : text).length > maxMessageBytes)
      return this.report("This message is too long. Shorten it and try again.");
    if (skill && (!await this.confirmSkill(selection, host, skill) || !this.ready())) return { kind: "failed" };
    if (queue) {
      const opened = this.opened;
      if (!opened || opened.hostId !== host.hostId || opened.sessionId !== selection.sessionId || !this.connection?.queue)
        return this.report("The message queue is unavailable. Your message stays in its draft.");
      if (!opened.queue || opened.queue.revision < opened.queueRevision) await this.refreshQueue(opened);
      if (opened !== this.opened) return { kind: "failed" };
      if (!opened.queue || opened.queue.revision < opened.queueRevision)
        return this.report("Could not confirm the latest queue. Your message stays in its draft.");
      const accepted = await this.updateQueue({
        hostId: opened.hostId, sessionId: opened.sessionId, revision: opened.queue.revision,
        op: "enqueue", id: submission.prompt.id, text, ...(skill ? { skill } : {}), attachments: [...attachments],
      });
      if (!accepted) return { kind: "failed" };
      this.removeSubmission(submission);
      return { kind: "sent" };
    }
    const pending = submission.prompt;
    const outcome = await this.deliver(host, selection.sessionId, pending);
    this.changed();
    return outcome;
  }

  /** The account watches a single open session. Never let a late reply replace a newer queue. */
  private receiveQueue(opened: OpenChat, snapshot: QueueSnapshot): void {
    if (this.opened !== opened || snapshot.revision < opened.queueRevision) return;
    const { hostId, sessionId } = opened;
    const { revision, items } = snapshot;
    opened.queueRevision = revision;
    opened.queue = { revision, items: items.map(item => ({ ...item, hostId, sessionId, revision })) };
    this.changed(false);
  }

  private async refreshQueue(opened: OpenChat): Promise<void> {
    const connection = this.connection;
    if (!connection?.queue || opened !== this.opened) return;
    const { hostId, sessionId } = opened;
    try {
      const snapshot = await connection.queue({ hostId, sessionId, op: "list" });
      if (connection === this.connection) this.receiveQueue(opened, snapshot);
    } catch (error) {
      if (opened !== this.opened || connection !== this.connection) return;
      // Older servers have no queue. Let regular conversations open without an error banner.
      if (error instanceof AxoRpcError && error.code === -32601) return;
      this.report(`Could not load the message queue. ${describe(error)}`);
    }
  }

  private async updateQueue(request: Exclude<QueueRequest, { op: "list" }>): Promise<boolean> {
    const connection = this.connection, opened = this.opened;
    if (!opened || opened.hostId !== request.hostId || opened.sessionId !== request.sessionId) return false;
    if (!connection?.active || !connection.queue) {
      this.report("The message queue is unavailable. Reconnect and try again.");
      return false;
    }
    try {
      const snapshot = await connection.queue(request);
      if (this.connection === connection) this.receiveQueue(opened, snapshot);
      return true;
    } catch (error) {
      if (this.opened !== opened || this.connection !== connection) return false;
      // Reconcile an uncertain outcome or stale revision without replaying the mutation.
      await this.refreshQueue(opened);
      if (request.op === "enqueue" && opened.queue?.items.some(item => item.id === request.id)) return true;
      if (this.opened !== opened || this.connection !== connection) return false;
      this.report(error instanceof AxoRpcError && error.code === QUEUE_CONFLICT
        ? "The queue changed. Review the latest messages and try again."
        : `Could not update the message queue. ${describe(error)}`);
      return false;
    }
  }

  get followUps(): readonly FollowUp[] {
    const opened = this.opened;
    if (!opened?.queue || opened.hostId !== this.openHostId || this.selection?.kind !== "chat"
      || opened.sessionId !== this.selection.sessionId) return [];
    return opened.queue.items;
  }

  private get queueBusy(): boolean {
    const session = this.selectedSession;
    if (!session) return false;
    const status = session.status;
    return status === "working" || status === "needsAttention" || status === "starting"
      || this.isSessionWorking(session.sessionId) || this.followUps.length > 0;
  }

  get queueWhenBusy() { return this.queuePreference.enabled; }
  get defaultDelivery(): Delivery {
    return this.queueWhenBusy && this.queueBusy ? "followUp" : "interrupt";
  }

  toggleQueuing(): void {
    this.queuePreference.toggle();
    this.changed(false);
  }

  /** Editing holds this place in line even if the agent finishes while the editor is open. */
  async changeFollowUp(item: FollowUp, action: "edit" | "save" | "delete" | "cancel" | "retry", text = item.text): Promise<void> {
    if (item.state === "sending") return;
    const { hostId, sessionId, revision, id } = item;
    if (action === "save") {
      const revised = revisedFollowUp(item, text);
      if (revised) await this.updateQueue({ hostId, sessionId, revision, id, op: "save", text: revised.text });
    } else {
      await this.updateQueue({ hostId, sessionId, revision, id, op: action });
    }
  }

  async moveFollowUp({ hostId, sessionId, revision, id }: FollowUp, beforeId: string | null): Promise<void> {
    if (beforeId !== id) await this.updateQueue({ hostId, sessionId, revision, id, op: "move", beforeId });
  }

  async retryFollowUp(item: FollowUp): Promise<void> {
    await this.changeFollowUp(item, "retry");
  }

  async steerFollowUp({ hostId, sessionId, revision, id }: FollowUp): Promise<void> {
    this.noteSent(sessionId);
    this.changed(false);
    await this.updateQueue({ hostId, sessionId, revision, id, op: "steer" });
  }

  /** One try at sending a pending message; an unknown outcome schedules the next. */
  private async deliver(host: Host, sessionId: string, pending: PendingPrompt, attempt = 0): Promise<SendOutcome> {
    let outcome: SendOutcome;
    try {
      const { text } = pending;
      const params = {
        target: this.reference(host), sessionId, commandId: pending.id,
        text: pending.skill ? skillPrompt(pending.skill, text) : text,
        ...(pending.attachments.length ? { attachments: [...pending.attachments] } : {}),
      };
      // A follow-up goes without a delivery, as Macs before RFD0033 take it.
      await this.connection!.command("axo.remote.session.prompt", {
        ...params, ...(pending.delivery === "followUp" ? {} : { delivery: pending.delivery }),
      }).catch(error => {
        // A Mac from before interrupts refuses one before it reaches Pi: it goes as a follow-up.
        if (pending.delivery !== "interrupt" || (error as { code?: unknown }).code !== -32602) throw error;
        return this.connection!.command("axo.remote.session.prompt", params);
      });
      this.failure = null;
      outcome = { kind: "sent" };
    } catch (error) {
      // A refusal after an unknown outcome proves nothing: the first try may still land.
      const waking = agentWaking(error);
      const unknown = waking || deliveryUncertain(error) || (attempt > 0 && hostOffline(error));
      outcome = unknown ? { kind: "uncertain" } : { kind: "failed" };
      this.failure = this.providerMissing(host, error) ? cloudProviderMessage : waking ? null : unknown
        ? `${host.label} has not said whether it got your message; trying again.`
        : `Not sent: ${describe(error)}`;
      if (waking) {
        const current = this.chats.get(sessionId)?.pending.find(candidate => candidate.id === pending.id);
        // A try that may have landed stays uncertain: only a first answer says nothing was kept.
        if (current && current.state !== "uncertain") {
          current.state = "waking";
          if (attempt < MAX_RETRIES) this.scheduleRetry(host, sessionId, current, attempt + 1);
          return { kind: "sent" };
        }
      }
    }
    const current = this.chats.get(sessionId)?.pending.find(candidate => candidate.id === pending.id);
    if (!current) return outcome;
    if (outcome.kind === "sent") {
      current.state = this.chats.get(sessionId)?.transcript?.working ? "queued" : "sent";
    }
    else if (outcome.kind === "uncertain") {
      current.state = "uncertain";
      if (attempt < MAX_RETRIES) this.scheduleRetry(host, sessionId, current, attempt + 1);
    }
    return outcome;
  }

  private scheduleRetry(host: Host, sessionId: string, pending: PendingPrompt, attempt: number): void {
    this.cancelRetry(pending.id);
    this.retries.set(pending.id, setTimeout(() => {
      this.retries.delete(pending.id);
      const still = this.chats.get(sessionId)?.pending.some(candidate => candidate.id === pending.id);
      if (!still) return;
      const liveHost = this.hosts.find(candidate => candidate.hostId === host.hostId);
      const connected = this.connection?.active === true && this.link === "connected" && this.hostsPhase === "loaded";
      if (!connected || liveHost?.status !== "online") return this.scheduleRetry(liveHost ?? host, sessionId, pending, attempt);
      void this.deliver(liveHost, sessionId, pending, attempt).then(() => this.changed());
    }, this.retryDelay));
  }

  private cancelRetry(pendingId: string): void {
    const timer = this.retries.get(pendingId);
    if (timer !== undefined) clearTimeout(timer);
    this.retries.delete(pendingId);
  }

  /** Takes a message marked uncertain off the screen, once the person has checked. */
  dismissPending(sessionId: string, pendingId: string): void {
    const chat = this.chats.get(sessionId);
    if (!chat) return;
    this.cancelRetry(pendingId);
    chat.pending = chat.pending.filter(prompt => prompt.id !== pendingId);
    this.changed();
  }

  /**
   * Stops the run the chat shows running, named by everything this tab saw of it: its newest user
   * message, the newest record held (there however long the run), and the messages sent from here,
   * which name a run before any of its records arrive. A run none of them belongs to, one that
   * started elsewhere since, carries on (RFD0024). A stop that stopped nothing ends at once, so the
   * next tap tries again with what has arrived by then.
   */
  async stop(sessionId: string): Promise<void> {
    const host = this.openHost;
    const chat = this.chat(sessionId);
    const transcript = chat.transcript;
    if (chat.cached || !host || !transcript?.working || chat.stopping || !this.ready()) return;
    const turnId = transcript.lastUserEntry ?? undefined;
    const seen = transcript.records.at(-1)?.id ?? undefined;
    const commandIds = chat.pending.map(prompt => prompt.id).slice(-32);
    if (!turnId && !seen && !commandIds.length) return;
    chat.stopping = true;
    this.changed();
    const target = this.reference(host);
    const ask = (params: { turnId?: string; seen?: string; commandIds?: string[] }) =>
      this.connection!.command("axo.remote.session.stop", { target, sessionId, ...params });
    try {
      const { stopped } = await ask({
        ...(turnId ? { turnId } : {}), ...(seen ? { seen } : {}), ...(commandIds.length ? { commandIds } : {}),
      }).catch(error => {
        // A Mac from before 0.28 knows only turnId.
        if ((error as { code?: unknown }).code === -32602 && turnId) return ask({ turnId });
        throw error;
      });
      // Nothing ran that this tab saw: Pi says it is idle, or a newer run goes on.
      if (!stopped) chat.stopping = false;
    } catch (error) {
      chat.stopping = false;
      this.failure = describe(error);
    }
    this.changed();
  }

  /** Recheck the clicked row, including its host generation, when a confirmation is accepted. */
  chatActionError(source: Host, sessionId: string): string | null {
    if (!this.connection?.active || this.link !== "connected" || this.hostsPhase !== "loaded") return "Waiting for a connection.";
    const host = this.hosts.find(candidate => candidate.hostId === source.hostId);
    if (!host || host.hostGeneration !== source.hostGeneration ||
      !host.sessions.some(session => session.sessionId === sessionId && isChat(session))) return "This chat is no longer available.";
    if (host.status !== "online") return `${host.label} is offline.`;
    if (this.chats.get(sessionId)?.restarting) return "This chat is restarting.";
    return null;
  }

  /** The host archives the session and stops its panes. Only remove the row after acknowledgement. */
  async archive({ host, session }: ChatMenuEntry): Promise<boolean> {
    const { sessionId } = session;
    const connection = this.connection;
    if (!connection || this.chatActionError(host, sessionId)) return false;
    const archivedRef: ProjectRef = { hostId: host.hostId, sessionId };
    const initialProject = this.projectForSession(archivedRef);
    const coordinator = (this.projectOf(archivedRef) ?? initialProject)?.coordinator;
    if (coordinator?.hostId === host.hostId && coordinator.sessionId === sessionId) {
      this.report("Make another session coordinator or remove this session from its project before archiving it.");
      return false;
    }
    try {
      const result = await connection.command("axo.remote.session.close", { target: this.reference(host), sessionId });
      if (!result.closed || result.sessionId !== sessionId) throw new Error("Unexpected close confirmation.");
    } catch (error) {
      this.report(`Could not archive the chat: ${describe(error)}`);
      return false;
    }
    if (!this.hosts.some(current => current.hostId === host.hostId && current.hostGeneration === host.hostGeneration)) return true;
    const wasSelected = this.openHostId === host.hostId && this.selection?.kind === "chat" && this.selection.sessionId === sessionId;
    const project = this.resolveArchiveProject(archivedRef, initialProject?.id);
    if (this.opened?.hostId === host.hostId && this.opened.sessionId === sessionId) this.closeOpened();
    if (wasSelected) this.selection = null;
    this.sessions.get(host.hostId)?.delete(sessionId);
    this.pruneUnlistedSessions();
    this.rebuildHosts();
    if (wasSelected) this.selectFallbackAfterArchive(project, archivedRef);
    else this.changed();
    return true;
  }

  /**
   * Restarts the chat's agent on the same conversation (RFD0033). A reply it is writing stops; the
   * messages waiting for it are in the log, so they survive. "Restarting…" shows until it is ready.
   */
  async restart(sessionId: string, host = this.openHost): Promise<boolean> {
    if (!host || this.chatActionError(host, sessionId)) return false;
    const chat = this.chat(sessionId);
    chat.restarting = true;
    chat.restartLeftReady = false;
    // A restart so quick no listing shows it leaving ready is over by then.
    this.restartTimers.set(sessionId, setTimeout(() => {
      if (chat.restarting) this.endRestart(chat);
      this.changed();
    }, RESTART_SETTLE_MS));
    chat.commands = null;
    chat.models = null;
    this.changed();
    try {
      await this.connection!.command("axo.remote.session.restart", { target: this.reference(host), sessionId });
    } catch (error) {
      this.endRestart(chat);
      this.report(`Could not restart the agent: ${describe(error)}`);
      return false;
    }
    this.changed();
    return true;
  }

  private endRestart(chat: Chat): void {
    chat.restarting = false;
    chat.restartLeftReady = false;
    for (const [sessionId, timer] of this.restartTimers) {
      if (this.chats.get(sessionId) !== chat) continue;
      clearTimeout(timer);
      this.restartTimers.delete(sessionId);
    }
  }

  /** Reads the slash commands the chat's Pi runs, each time the `/` list opens: they change as skills do. */
  async loadCommands(sessionId: string): Promise<void> {
    await this.load(sessionId, "commands", async (target) =>
      (await this.connection!.command("axo.remote.session.commands", { target, sessionId })).commands);
  }

  get draftCatalogScope(): string {
    // A change of project settings invalidates a prepared chat and any stale catalog.
    const settings = this.projectModel;
    const scope = `${this.agentHostKey}/${this.newChatAgent}` + (settings ? "/" + JSON.stringify(settings) : "");
    if (this.selection?.kind === "new" && this.selection.assistant) return `${scope}/assistant`;
    if (this.selection?.kind === "new" && this.selection.coordinator) return `${scope}/coordinator/${this.newProjectId}`;
    return this.newProjectId ? `${scope}/${this.newProjectId}` : scope;
  }

  private get manualModelKey(): string { return `${this.agentHostKey}/${this.selectedDraftKey}/${this.newChatAgent}`; }

  get draftModelChoice(): { model: PiModel; thinkingLevel?: ThinkingLevel } | undefined {
    const settings = this.projectModel;
    if (!settings) return this.draftModelChoices.get(this.manualModelKey);
    if (!settings.model) return;
    // The session's own catalog is authoritative before its first prompt.
    return { model: { ...settings.model, name: settings.model.id, thinkingLevels: [] }, thinkingLevel: settings.thinkingLevel };
  }

  get draftModels(): Loadable<PiModel> | null {
    return this.draftCatalog?.scope === this.draftCatalogScope ? this.draftCatalog.state : null;
  }

  async loadDraftModels(): Promise<void> {
    const host = this.openHost, connection = this.connection, scope = this.draftCatalogScope;
    if (this.selection?.kind !== "new" || !host || !connection?.active) return;
    const request = { scope, state: { kind: "loading" } as Loadable<PiModel> };
    this.draftCatalog = request;
    this.changed();
    request.state = await this.modelCatalog(host, this.newChatAgent);
    if (this.draftCatalog === request) {
      if (this.connection !== connection) this.draftCatalog = null;
      this.changed();
    }
  }

  async modelCatalog(host: Host, agent: CodingAgent): Promise<Loadable<PiModel>> {
    const offline = { kind: "failed", message: "Connect to this machine and try again." } as const;
    const connection = this.connection;
    if (!connection?.active || host.status !== "online") return offline;
    try {
      const { models } = await connection.command("axo.remote.agents.models", { target: this.reference(host), agent });
      if (this.connection !== connection) return offline;
      this.receiveCloudModels(host, models);
      return { kind: "loaded", items: models };
    } catch (error) {
      if (this.providerMissing(host, error)) return { kind: "loaded", items: [] };
      return { kind: "failed", message: (error as { code?: number }).code === -32601
        ? "Update Axo on this host to list models before starting a chat." : describe(error) };
    }
  }

  chooseDraftModel(scope: string, model?: PiModel, thinkingLevel?: ThinkingLevel): boolean {
    if (this.isSending || this.projectModel || this.selection?.kind !== "new" || scope !== this.draftCatalogScope) return false;
    if (model && this.newChatAgent === "claude-code") return false;
    const key = this.manualModelKey;
    if (!model) this.draftModelChoices.delete(key);
    else {
      const actual = this.draftModels?.kind === "loaded"
        ? this.draftModels.items.find(item => item.provider === model.provider && item.id === model.id) : undefined;
      if (!actual || (thinkingLevel && !actual.thinkingLevels.includes(thinkingLevel))) return false;
      this.draftModelChoices.set(key, { model: actual, thinkingLevel });
    }
    this.changed();
    return true;
  }

  /** Reads the models the chat's Pi can switch to, each time the model menu opens. */
  async loadModels(sessionId: string): Promise<void> {
    await this.load(sessionId, "models", async (target) =>
      (await this.connection!.command("axo.remote.session.models", { target, sessionId })).models);
  }

  private async load<K extends "commands" | "models">(sessionId: string, key: K, read: (target: HostRef) => Promise<(K extends "commands" ? PiCommand : PiModel)[]>): Promise<void> {
    const host = this.openHost;
    const chat = this.chat(sessionId);
    if (!host || host.status !== "online" || !this.connection?.active) {
      chat[key] = { kind: "failed", message: `${host?.label ?? "The host"} is offline.` };
      this.changed();
      return;
    }
    // What was read last stays on screen while it is read again.
    if (chat[key]?.kind !== "loaded") chat[key] = { kind: "loading" };
    this.changed();
    try {
      const items = await read(this.reference(host));
      if (key === "models") this.receiveCloudModels(host, items as PiModel[]);
      chat[key] = { kind: "loaded", items } as Chat[K];
    } catch (error) {
      chat[key] = key === "models" && this.providerMissing(host, error)
        ? { kind: "loaded", items: [] } : { kind: "failed", message: describe(error) };
    }
    this.changed();
  }

  /**
   * Switches the chat's Pi to another model or thinking level. What it runs then comes back with
   * the chat's listing, from Pi itself, so the box only ever names what Pi says it runs.
   */
  async setModel(sessionId: string, change: ModelChange): Promise<boolean> {
    const host = this.openHost;
    if (!host || !this.ready()) return false;
    try {
      await this.connection!.command("axo.remote.session.model.set", { target: this.reference(host), sessionId, ...change });
      if (change.model) {
        // An explicit replacement acknowledged by the agent supersedes failed initial intent.
        this.initialModelChoices.delete(`${host.hostId}/${host.hostGeneration}/${sessionId}`);
      }
      return true;
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      this.failure = this.providerMissing(host, error) ? cloudProviderMessage
        : code === -32007 ? "Pi is not signed in to that model's provider on your host."
        : code === -32602 ? "Pi does not have that model." : `Could not switch the model: ${describe(error)}`;
      this.changed();
      return false;
    }
  }

  /** Personal answers stay with the open session, outside the shared and cached transcript. */
  get answers(): ElicitationHistory | undefined {
    const opened = this.opened;
    if (this.selection?.kind === "chat" && opened?.sessionId === this.selection.sessionId
      && opened.hostId === this.openHostId) return opened.answers;
  }

  loadEarlierAnswers(): void {
    const opened = this.opened;
    if (opened && !opened.readingAnswers && opened.answers?.before) void this.readAnswers(opened, opened.answers.before);
  }

  private async readAnswers(opened: OpenChat, before?: number): Promise<void> {
    const connection = this.connection;
    if (!connection?.elicitationHistory || this.opened !== opened) return;
    const { hostId, sessionId } = opened;
    const read = opened.readingAnswers = {};
    try {
      const page = await connection.elicitationHistory({ hostId, sessionId, before });
      if (this.opened !== opened || opened.readingAnswers !== read || this.connection !== connection) return;
      const existing = opened.answers;
      if (!existing && !page.entries.length) return;
      const incoming = page.entries.filter(entry => entry.question.sessionId === sessionId);
      const ids = new Set(incoming.map(entry => entry.question.id));
      const retained = existing?.entries.filter(entry => !ids.has(entry.question.id)) ?? [];
      // A newer page replaces repeated answers (including late form content). Keep any
      // older pages the reader already requested when the two ranges overlap.
      const overlap = existing && retained.length < existing.entries.length;
      opened.answers = before ? { entries: [...incoming, ...retained], before: page.before }
        : overlap ? { entries: [...retained, ...incoming], before: existing.before }
        : { entries: incoming, before: page.before };
      this.changed(false);
    } catch (error) {
      if (this.opened !== opened || opened.readingAnswers !== read || this.connection !== connection) return;
      if (error instanceof AxoRpcError && error.code === -32601) return;
      this.report(`Could not load earlier answers. ${describe(error)}`);
    } finally {
      if (opened.readingAnswers === read) opened.readingAnswers = undefined;
    }
  }

  /** What the Macs ask now, oldest first; with `sessionId`, only what that chat's agent asks. */
  questions(sessionId?: string): AskedQuestion[] {
    const all = [...this.asked.values()];
    return sessionId === undefined ? all : all.filter(question => question.elicitation.sessionId === sessionId);
  }

  /**
   * Answers what a Mac asks. The card stays until the Mac says it is settled; an answer that came
   * too late (another device answered, or it expired) removes it.
   */
  async answerQuestion(
    elicitationId: string,
    action: ElicitationAnswer,
    values?: Record<string, string>,
    content?: ElicitationContent,
  ): Promise<void> {
    const question = this.asked.get(elicitationId);
    if (!question || question.answering || this.answersInFlight.has(elicitationId)) return;
    this.protectedSessions.add(question.elicitation.sessionId);
    const result = this.performAnswer(elicitationId, action, values, content).catch(error => {
      this.failure = describe(error); this.changed(); return false;
    });
    this.answersInFlight.set(elicitationId, { hostId: question.hostId, sessionId: question.elicitation.sessionId, result });
    try { await result; } finally { this.answersInFlight.delete(elicitationId); }
  }

  private async performAnswer(
    elicitationId: string,
    action: ElicitationAnswer,
    values?: Record<string, string>,
    content?: ElicitationContent,
  ): Promise<boolean> {
    const question = this.asked.get(elicitationId);
    if (!question || question.answering || !this.connection) return false;
    const input = question.elicitation.input;
    let sealed: Sealed | undefined;
    if (input && action === "accept") {
      // The authenticated account route supplies the host key (RFD0079).
      if (!values) return false;
      question.answering = action;
      this.changed();
      try {
        sealed = await sealInput(input.key, elicitationId, input.origin, values);
      } catch (error) {
        question.answering = null;
        this.failure = describe(error);
        this.changed();
        return false;
      }
    }
    question.answering = action;
    this.changed();
    try {
      await this.connection.resolveElicitation(question.hostId, elicitationId, action, undefined, sealed, content);
      this.failure = null;
      this.changed();
      return true;
    } catch (error) {
      question.answering = null;
      if ((error as { code?: number }).code === ELICITATION_ERRORS.notPending) {
        this.asked.delete(elicitationId);
        this.changed();
        return true;
      }
      this.failure = describe(error);
    }
    this.changed();
    return false;
  }

  /** Answers the agent's question: yes is Enter, no is Escape, words are sent as a prompt is. */
  async answer(sessionId: string, answer: Answer): Promise<void> {
    const host = this.openHost;
    if (!host || this.chats.get(sessionId)?.cached || !this.chats.get(sessionId)?.transcript?.question || !this.ready()) return;
    const target = this.reference(host);
    try {
      if (answer.kind === "text") await this.connection!.command("axo.remote.session.prompt", { target, sessionId, text: answer.text, commandId: this.newId() });
      else await this.connection!.command("axo.remote.session.key", { target, sessionId, key: answer.kind === "yes" ? "enter" : "escape" });
      this.failure = null;
    } catch (error) {
      this.failure = describe(error);
    }
    this.changed();
  }
}

/** Whether the person asked for less motion; never in a place with no window (the model's tests). */
function reducedMotion(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}
