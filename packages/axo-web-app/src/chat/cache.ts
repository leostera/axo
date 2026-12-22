import {
  clientHelloResultSchema, clientRecordSchema, projectSnapshotSchema, uuid,
  type ClientHello, type Project, type ProjectRef,
} from "@axo/protocol";
import type { TranscriptRecord } from "./transcript.ts";

/** Display-only snapshots, never command queues, approvals, credentials or resume cursors. */
export interface CachedChat {
  hostId: string;
  sessionId: string;
  records: TranscriptRecord[];
}
export interface ChatSnapshot {
  listing: ClientHello;
  /** Membership only. Never use cached data for instructions or project changes. */
  filed?: ReadonlySet<string>;
  /** Display only. The cache strips instructions, and never records a revision. */
  projects?: Project[];
  selected: { hostId: string; sessionId: string | null } | null;
  chats: CachedChat[];
  drafts: [string, string][];
}
type CacheStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
const MAX_READ_BYTES = 2 * 1024 * 1024;
// Keep persisted snapshots compact so Safari's SQLite WAL for localStorage stays small.
const MAX_WRITE_BYTES = 512 * 1024;
const MAX_CHAT_BYTES = 32 * 1024;
const MAX_CHAT_RECORDS = 24;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const recordSchema = clientRecordSchema.omit({ hash: true });
const bytes = (text: string) => new TextEncoder().encode(text).length;
function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

const projectDisplay = projectSnapshotSchema.shape.projects.element.omit({ instructions: true });
const memberKey = (ref: ProjectRef) => ref.hostId + "/" + ref.sessionId;

/** Only reference sessions in this exact sorted, bounded listing. */
function projectPreviews(projects: Project[], listing: ClientHello) {
  const offsets = new Map(listing.sessions.map((session, i) => [memberKey(session), i]));
  return projects.map(({ id, name, icon, symbol, pinned, archived, sessions, coordinator }) => ({
    id, name, icon, symbol, pinned, archived,
    sessions: sessions.flatMap(ref => offsets.get(memberKey(ref)) ?? []),
    coordinator: coordinator && offsets.get(memberKey(coordinator)),
  }));
}

/** Reject just the projection on corruption. A session must belong to at most one project. */
function readProjects(raw: unknown, listing: ClientHello): Project[] | undefined {
  if (!Array.isArray(raw) || raw.length > 512) return;
  const projects: Project[] = [];
  const ids = new Set<string>();
  const filed = new Set<string>();
  for (const value of raw) {
    const project = object(value);
    if (!project || !Array.isArray(project.sessions) || project.sessions.length > listing.sessions.length) return;
    const sessions: ProjectRef[] = [];
    let coordinator: ProjectRef | undefined;
    for (const offset of project.sessions) {
      const session = Number.isInteger(offset) && listing.sessions[offset];
      if (!session || filed.has(memberKey(session))) return;
      filed.add(memberKey(session));
      const ref = { hostId: session.hostId, sessionId: session.sessionId };
      sessions.push(ref);
      if (offset === project.coordinator) coordinator = ref;
    }
    if (project.coordinator !== undefined && !coordinator) return;
    const parsed = projectDisplay.safeParse({ ...project, sessions, ...(coordinator && { coordinator }) });
    if (!parsed.success || ids.has(parsed.data.id)) return;
    ids.add(parsed.data.id);
    projects.push({ ...parsed.data, instructions: "" });
  }
  return projects;
}

function draftKeys(listing: ClientHello) {
  const keys = new Set([
    ...listing.hosts.map(host => `${host.hostId}/new`),
    ...listing.sessions.map(session => `${session.hostId}/chat/${session.sessionId}`),
  ]);
  // Scoped drafts are inert until the URL selects that exact project and the account confirms it.
  return (key: string) => {
    if (key === "assistant" || keys.has(key)) return true;
    const split = key.lastIndexOf("/");
    const base = key.slice(0, split);
    const draft = base.replace(/\/coordinator$/, "/new");
    return draft.endsWith("/new") && keys.has(draft) && uuid.safeParse(key.slice(split + 1)).success;
  };
}

/** Storage is optional: private mode, corrupt data and quota exhaustion never break chats. */
export class ChatCache {
  private readonly key: string;
  private readonly storage: CacheStorage | null;
  /** Last persisted chats kept in memory so writeMerged/readChat avoid re-parsing localStorage. */
  private cachedChats: CachedChat[] | null = null;
  /** Canonical serialized payload (excluding savedAt) last written, to skip no-op setItem() calls. */
  private lastWrittenBody: string | null = null;
  readonly accountId: string;
  constructor(accountId: string, storage?: CacheStorage | null) {
    this.accountId = accountId;
    this.key = `axo.chats.v1.${accountId}`;
    try { this.storage = storage === undefined ? globalThis.localStorage ?? null : storage; }
    catch { this.storage = null; }
  }
  read(): ChatSnapshot | null {
    try {
      const text = this.storage?.getItem(this.key);
      if (!text || bytes(text) > MAX_READ_BYTES) return null;
      const value = object(JSON.parse(text));
      if (!value || value.version !== 1 || typeof value.savedAt !== "number"
        || value.savedAt > Date.now() + 60_000 || Date.now() - value.savedAt > MAX_AGE_MS) return null;
      const rawListing = object(value.listing);
      if (!rawListing || !Array.isArray(rawListing.hosts) || rawListing.hosts.length > 64
        || !Array.isArray(rawListing.sessions) || rawListing.sessions.length > 1000) return null;
      const listing = clientHelloResultSchema.parse(rawListing);
      const hosts = new Set(listing.hosts.map(host => host.hostId));
      if (listing.sessions.some(session => !hosts.has(session.hostId))) return null;
      const sessionByKey = new Map(listing.sessions.map(session => [`${session.hostId}/${session.sessionId}`, session]));
      const sessionOf = (hostId: unknown, sessionId: unknown) => typeof hostId === "string" && typeof sessionId === "string"
        ? sessionByKey.get(`${hostId}/${sessionId}`) : undefined;
      if (!Array.isArray(value.chats) || value.chats.length > 10 || !Array.isArray(value.drafts) || value.drafts.length > 32) return null;
      const chats: CachedChat[] = [];
      for (const raw of value.chats) {
        const chat = object(raw);
        if (!chat || !Array.isArray(chat.records) || chat.records.length > 128) return null;
        const session = sessionOf(chat.hostId, chat.sessionId);
        if (!session) return null;
        const records = chat.records.map(record => recordSchema.parse(record));
        if (records.some((record, index) => index > 0 && record.cursor <= records[index - 1]!.cursor)) return null;
        chats.push({ hostId: session.hostId, sessionId: session.sessionId, records });
      }
      let selected: ChatSnapshot["selected"] = null;
      if (value.selected !== null) {
        const selection = object(value.selected);
        if (!selection || typeof selection.hostId !== "string" || !hosts.has(selection.hostId)
          || (selection.sessionId !== null && !sessionOf(selection.hostId, selection.sessionId))) return null;
        const session = sessionOf(selection.hostId, selection.sessionId);
        selected = { hostId: selection.hostId, sessionId: session?.sessionId ?? null };
      }
      const acceptsDraft = draftKeys(listing);
      const drafts: [string, string][] = [];
      for (const pair of value.drafts) {
        if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || !acceptsDraft(pair[0])
          || typeof pair[1] !== "string" || bytes(pair[1]) > 16000) return null;
        drafts.push([pair[0], pair[1]]);
      }
      this.cachedChats = chats;
      // Cached presence/status must never imply a live or actionable Mac.
      const projects = readProjects(value.projects, listing);
      const filed = new Set(projects?.flatMap(project => project.sessions.map(memberKey)));
      if (!projects && Array.isArray(value.filed)) {
        for (const index of value.filed) {
          const session = Number.isInteger(index) && listing.sessions[index];
          if (session) filed.add(`${session.hostId}/${session.sessionId}`);
        }
      }
      return { filed, projects, listing: { hosts: listing.hosts.map(host => ({ ...host, online: false })), sessions: listing.sessions.map(session => ({ ...session, status: null })) }, selected, chats, drafts };
    } catch { return null; }
  }
  /** Reads one chat's cached preview records on demand without hydrating every cached chat into memory. */
  readChat(hostId: string, sessionId: string): TranscriptRecord[] | null {
    const inMemory = this.cachedChats?.find(chat => chat.hostId === hostId && chat.sessionId === sessionId);
    if (inMemory) return inMemory.records;
    const saved = this.read();
    return saved?.chats.find(chat => chat.hostId === hostId && chat.sessionId === sessionId)?.records ?? null;
  }

  /**
   * Stashes an evicted chat's bounded preview in memory until the next throttled or pagehide flush
   * so LRU eviction never triggers synchronous localStorage writes.
   */
  rememberChat(hostId: string, sessionId: string, records: readonly TranscriptRecord[]): void {
    const trimmed = this.trimChat(hostId, sessionId, records);
    const base = this.cachedChats ?? this.read()?.chats ?? [];
    const key = `${hostId}/${sessionId}`;
    this.cachedChats = [...base.filter(chat => `${chat.hostId}/${chat.sessionId}` !== key), trimmed].slice(-10);
  }

  /**
   * Persists the snapshot while retaining previously cached previews for recently viewed sessions
   * that were evicted from JS memory (still bounded to 10 chats and pruned to the live listing).
   */
  writeMerged(snapshot: ChatSnapshot): void {
    if (!this.storage) return;
    const updatedKeys = new Set(snapshot.chats.map(chat => `${chat.hostId}/${chat.sessionId}`));
    const previous = this.cachedChats ?? this.read()?.chats ?? [];
    const retained = previous.filter(chat => !updatedKeys.has(`${chat.hostId}/${chat.sessionId}`));
    this.write({ ...snapshot, chats: [...retained, ...snapshot.chats] });
  }

  private trimChat(hostId: string, sessionId: string, source: readonly TranscriptRecord[]): CachedChat {
    const records: TranscriptRecord[] = [];
    let size = 0;
    for (const record of source.slice(-MAX_CHAT_RECORDS).reverse()) {
      const kept = { cursor: record.cursor, id: record.id, format: record.format, line: record.line };
      const length = bytes(JSON.stringify(kept));
      if (size + length > MAX_CHAT_BYTES) break;
      size += length;
      records.unshift(kept);
    }
    return { hostId, sessionId, records };
  }

  write(snapshot: ChatSnapshot): void {
    if (!this.storage) return;
    try {
      const selectedId = snapshot.selected?.sessionId;
      const listing = {
        hosts: [...snapshot.listing.hosts]
          .sort((a, b) => Number(b.hostId === snapshot.selected?.hostId) - Number(a.hostId === snapshot.selected?.hostId))
          .slice(0, 64)
          .map(host => ({ ...host, online: false })),
        sessions: [...snapshot.listing.sessions].sort((a, b) => {
          const selected = Number(b.sessionId === selectedId) - Number(a.sessionId === selectedId);
          return selected || (b.metadata.lastMessageAt ?? b.metadata.createdAt ?? 0) - (a.metadata.lastMessageAt ?? a.metadata.createdAt ?? 0);
        }).slice(0, 1000).map(session => {
          // Strip volatile git workspaceState from the display cache: it bloats 1,000 sessions by ~500 KiB
          // and changes every few seconds without affecting offline sidebar rendering.
          const { workspaceState: _ws, ...metadata } = session.metadata;
          return { hostId: session.hostId, sessionId: session.sessionId, status: null, ...(session.statusChangedAt ? { statusChangedAt: session.statusChangedAt } : {}), epoch: null, head: 0, metadata };
        }),
      };
      const hosts = new Set(listing.hosts.map(host => host.hostId));
      listing.sessions = listing.sessions.filter(session => hosts.has(session.hostId));
      const ownedSessions = new Set(listing.sessions.map(session => `${session.hostId}/${session.sessionId}`));
      const owns = (hostId: string, sessionId: string) => ownedSessions.has(`${hostId}/${sessionId}`);
      const chats = snapshot.chats.filter(chat => owns(chat.hostId, chat.sessionId)).slice(-10)
        .map(chat => this.trimChat(chat.hostId, chat.sessionId, chat.records));
      const selected = snapshot.selected && hosts.has(snapshot.selected.hostId)
        && (snapshot.selected.sessionId === null || owns(snapshot.selected.hostId, snapshot.selected.sessionId)) ? snapshot.selected : null;
      const acceptsDraft = draftKeys(listing);
      const drafts = snapshot.drafts.filter(([key, text]) => acceptsDraft(key) && text.length > 0 && bytes(text) <= 16000).slice(-32);
      // Store offsets into this exact listing, after sorting and pruning it.
      const projects = snapshot.projects && projectPreviews(snapshot.projects, listing);
      const filed = projects ? undefined : listing.sessions.flatMap((s, i) => snapshot.filed?.has(memberKey(s)) ? [i] : []);
      while (true) {
        const body = JSON.stringify({ listing, selected, chats, drafts, filed, projects });
        if (body === this.lastWrittenBody) {
          this.cachedChats = chats;
          return;
        }
        const text = `{"version":1,"savedAt":${Date.now()},${body.slice(1)}`;
        if (bytes(text) <= MAX_WRITE_BYTES) {
          try {
            this.storage.setItem(this.key, text);
            this.lastWrittenBody = body;
            this.cachedChats = chats;
            return;
          }
          catch { /* Evict older conversations before giving up on limited storage. */ }
        }
        if (!chats.length) return;
        chats.shift();
      }
    } catch { /* A display cache is never required to use the app. */ }
  }
  watchClear(onClear: () => void): () => void {
    if (typeof window === "undefined") return () => {};
    const changed = (event: StorageEvent) => {
      if (event.storageArea === this.storage && (event.key === this.key || event.key === null) && event.newValue === null) onClear();
    };
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }
  clear(): void {
    this.cachedChats = null;
    this.lastWrittenBody = null;
    try { this.storage?.removeItem(this.key); } catch { /* unavailable storage */ }
  }
}
