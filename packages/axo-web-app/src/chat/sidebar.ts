/** Pins, seen marks and sidebar preferences stay local to this browser. */
import { chatKey, chatTitle, lastActivity, type ChatMenuEntry } from "./workbench.ts";

// MARK: - Pins

/**
 * Chats pinned to the top of the list, by Session id. A pin outlives its chat's absence, because
 * absence is often temporary (a Mac offline, a chat reopened); a pin whose chat is not listed does
 * nothing, and once there are `capacity` pins the oldest go, so dead ones cannot pile up.
 */
export class SessionPins {
  static readonly capacity = 256;
  /** Oldest pin first, without duplicates, at most `capacity`. */
  readonly ids: readonly string[];

  constructor(ids: readonly string[] = []) {
    const unique = [...new Set(ids)];
    this.ids = unique.slice(Math.max(0, unique.length - SessionPins.capacity));
  }

  /** Pins as stored; anything that is not a list of strings is no pins. */
  static parse(stored: unknown): SessionPins {
    return new SessionPins(Array.isArray(stored) ? stored.filter((id): id is string => typeof id === "string") : []);
  }

  has(sessionId: string): boolean {
    return this.ids.includes(sessionId);
  }

  /** Pins `sessionId`, or unpins it if it is pinned. */
  toggled(sessionId: string): SessionPins {
    return new SessionPins(this.has(sessionId) ? this.ids.filter(id => id !== sessionId) : [...this.ids, sessionId]);
  }
}

// MARK: - Seen

/**
 * When this browser last saw each chat, so the list can tell which have activity nobody looked at.
 * A chat never marked counts as seen at `baseline`, when this browser started keeping track: what
 * happened before is not news. At most `capacity` marks are kept, the oldest dropping back to the
 * baseline, so they read as seen.
 */
export class SessionSeen {
  static readonly capacity = 1024;

  /** Milliseconds since 1970, as are the marks. Moves on when every chat is marked seen at once. */
  readonly baseline: number;
  readonly seenAt: ReadonlyMap<string, number>;

  constructor(baseline: number, seenAt: ReadonlyMap<string, number> = new Map()) {
    this.baseline = baseline;
    this.seenAt = seenAt.size > SessionSeen.capacity
      ? new Map([...seenAt].sort((a, b) => b[1] - a[1]).slice(0, SessionSeen.capacity))
      : seenAt;
  }

  static parse(baseline: unknown, stored: unknown, now: number): SessionSeen {
    const start = typeof baseline === "number" && Number.isFinite(baseline) ? baseline : now;
    const marks = new Map<string, number>();
    if (stored && typeof stored === "object" && !Array.isArray(stored)) {
      for (const [id, at] of Object.entries(stored)) if (typeof at === "number" && Number.isFinite(at)) marks.set(id, at);
    }
    return new SessionSeen(start, marks);
  }

  get stored(): Record<string, number> {
    return Object.fromEntries(this.seenAt);
  }

  /** Whether the chat has had activity since it was last seen. */
  isUnseen(entry: ChatMenuEntry): boolean {
    return lastActivity(entry.session) > (this.seenAt.get(entry.session.sessionId) ?? this.baseline);
  }

  /**
   * Marks the chat seen at `now`, or at its last activity if that is later (a Mac's clock may run
   * ahead). The same marks when nothing changes, so callers can tell.
   */
  marked(entry: ChatMenuEntry, now: number): SessionSeen {
    const id = entry.session.sessionId;
    const mark = Math.max(now, lastActivity(entry.session));
    if (!this.isUnseen(entry) && this.seenAt.has(id)) return this;
    if ((this.seenAt.get(id) ?? -Infinity) >= mark) return this;
    return new SessionSeen(this.baseline, new Map(this.seenAt).set(id, mark));
  }

  /**
   * Every chat marked seen at `now` ("Mark all read"): the baseline moves to it, so chats on Macs
   * not listed now are seen too, and only marks after it are kept. One of `entries` active later
   * (a Mac's clock may run ahead) is marked at its last activity. The same marks when nothing
   * changes, so callers can tell.
   */
  allMarked(entries: readonly ChatMenuEntry[], now: number): SessionSeen {
    if (!entries.some(entry => this.isUnseen(entry)) && now <= this.baseline) return this;
    const baseline = Math.max(this.baseline, now);
    const marks = new Map([...this.seenAt].filter(([, at]) => at > baseline));
    for (const entry of entries) {
      const activity = lastActivity(entry.session);
      if (activity > (marks.get(entry.session.sessionId) ?? baseline)) marks.set(entry.session.sessionId, activity);
    }
    return new SessionSeen(baseline, marks);
  }
}

// MARK: - Settings

export type RowOrder = "pinned" | "name" | "created" | "activity";
export type UnseenMarker = "dotAndBold" | "dot" | "bold" | "none";

export const rowOrderTitles: Record<RowOrder, string> = {
  pinned: "Order pinned", name: "Name (A to Z)", created: "Newest first", activity: "Latest activity",
};
export const unseenMarkerTitles: Record<UnseenMarker, string> = {
  dotAndBold: "Dot and bold name", dot: "Dot", bold: "Bold name", none: "Nothing",
};
export const pinnedOrders: readonly RowOrder[] = ["pinned", "name", "activity"];
export const groupOrders: readonly RowOrder[] = ["name", "created", "activity"];
export const maxSidebarSessions = 50;
export const sessionLimitChoices = [5, 10, 20, maxSidebarSessions] as const;

/** How the list groups chats, from Settings › Chats, saved in this browser. */
export interface GroupingSettings {
  /** Only the full sessions directory uses the Active and Earlier filters. */
  readonly activeWindowMinutes: number;
  readonly regroupIntervalSeconds: number;
  readonly unseenMarker: UnseenMarker;
  readonly pinnedOrder: RowOrder;
  readonly sessionsOrder: RowOrder;
  readonly showsGroupTitles: boolean;
  readonly sessionsCollapsed: boolean;
  readonly sessionsLimit: number;
}

export const defaultGrouping: GroupingSettings = {
  activeWindowMinutes: 3,
  regroupIntervalSeconds: 30,
  unseenMarker: "dotAndBold",
  pinnedOrder: "pinned",
  sessionsOrder: "activity",
  showsGroupTitles: true,
  sessionsCollapsed: false,
  sessionsLimit: maxSidebarSessions,
};

/** Settings as stored: anything missing, unknown or out of range takes its default, so a newer or older Axo's settings always load. */
export function parseGrouping(stored: unknown): GroupingSettings {
  const saved = stored && typeof stored === "object" ? stored as Record<string, unknown> : {};
  // Carry over the history sort and cap. Folding old history should never hide recent work.
  const value: Record<string, unknown> = { sessionsOrder: saved.earlierOrder, sessionsLimit: saved.earlierLimit, ...saved };
  const number = (key: keyof GroupingSettings, min: number, max: number) => {
    const raw = value[key];
    return typeof raw === "number" && Number.isFinite(raw) ? Math.min(Math.max(Math.round(raw), min), max) : defaultGrouping[key] as number;
  };
  const flag = (key: keyof GroupingSettings) => typeof value[key] === "boolean" ? value[key] as boolean : defaultGrouping[key] as boolean;
  const pick = <T extends string>(key: keyof GroupingSettings, choices: readonly T[]) =>
    choices.includes(value[key] as T) ? value[key] as T : defaultGrouping[key] as T;
  const limit = value.sessionsLimit;
  return {
    activeWindowMinutes: number("activeWindowMinutes", 1, 24 * 60),
    regroupIntervalSeconds: number("regroupIntervalSeconds", 5, 3_600),
    unseenMarker: pick("unseenMarker", Object.keys(unseenMarkerTitles) as UnseenMarker[]),
    pinnedOrder: pick("pinnedOrder", pinnedOrders),
    sessionsOrder: pick("sessionsOrder", groupOrders),
    showsGroupTitles: flag("showsGroupTitles"),
    sessionsCollapsed: flag("sessionsCollapsed"),
    sessionsLimit: typeof limit === "number" && Number.isInteger(limit) && limit > 0 ? Math.min(limit, maxSidebarSessions) : maxSidebarSessions,
  };
}

// MARK: - Grouping

export type ChatGroup = "pinned" | "active" | "earlier";
export const groupTitles: Record<ChatGroup, string> = { pinned: "Pinned", active: "Active", earlier: "Earlier" };

export const sidebarTitles = { pinned: "Pinned", sessions: "Sessions" };

export interface ChatSection {
  readonly group: keyof typeof sidebarTitles;
  readonly entries: readonly ChatMenuEntry[];
}

export interface GroupingState {
  readonly pins: SessionPins;
  readonly seen: SessionSeen;
  /** Directory filter clock, in milliseconds. */
  readonly now: number;
  readonly settings: GroupingSettings;
  /** Chats whose agent waits for the person's answer (RFD0029), which need them like `needsAttention`. */
  readonly asking?: ReadonlySet<string>;
  /** Chats locally known to have live work in flight (streaming, running tools, or pending prompts). */
  readonly working?: ReadonlySet<string>;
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

/**
 * The group a chat belongs in: Pinned if pinned; Active while its agent works or waits for the
 * person or for a while after its last activity; otherwise Earlier. Unread markers do not
 * change a chat's group.
 */
export function groupOf(entry: ChatMenuEntry, state: GroupingState): ChatGroup {
  const { session } = entry;
  if (state.pins.has(session.sessionId)) return "pinned";
  const { status, working } = sessionActivity(entry, state.asking, state.working);
  if (working || status === "working" || status === "needsAttention") return "active";
  if (state.now - lastActivity(session) < state.settings.activeWindowMinutes * 60_000) return "active";
  return "earlier";
}

/** Working rows lead alphabetically; the remaining history keeps the workbench's recent-first order. */
export function workingFirst(
  entries: readonly ChatMenuEntry[],
  asking?: ReadonlySet<string>,
  working?: ReadonlySet<string>,
): ChatMenuEntry[] {
  const running: ChatMenuEntry[] = [];
  const history: ChatMenuEntry[] = [];
  for (const entry of entries) {
    (sessionActivity(entry, asking, working).working ? running : history).push(entry);
  }
  return [...running.sort(compareChatTitles), ...history];
}

/** Display-title order must not depend on live activity timestamps, even when titles compare equal. */
export function compareChatTitles(a: ChatMenuEntry, b: ChatMenuEntry): number {
  return chatTitle(a.session).trimStart().localeCompare(chatTitle(b.session).trimStart(), undefined, { sensitivity: "base", numeric: true })
    || a.host.hostId.localeCompare(b.host.hostId)
    || a.session.sessionId.localeCompare(b.session.sessionId);
}

/** Status stays a marker, not a separate sidebar group. Pins retain their chosen order. */
export function chatSections(entries: readonly ChatMenuEntry[], { pins, settings, asking, working }: Pick<GroupingState, "pins" | "settings" | "asking" | "working">): ChatSection[] {
  const pinned: ChatMenuEntry[] = [];
  const sessions: ChatMenuEntry[] = [];
  for (const entry of entries) {
    if (pins.has(entry.session.sessionId)) pinned.push(entry);
    else sessions.push(entry);
  }
  const sections: ChatSection[] = [];
  if (pinned.length) sections.push({ group: "pinned", entries: ordered(pinned, settings.pinnedOrder, pins) });
  if (sessions.length) sections.push({
    group: "sessions",
    entries: settings.sessionsOrder === "activity" ? workingFirst(sessions, asking, working) : ordered(sessions, settings.sessionsOrder, pins),
  });
  return sections;
}

export function ordered(entries: readonly ChatMenuEntry[], order: RowOrder, pins: SessionPins): ChatMenuEntry[] {
  const byId = (a: ChatMenuEntry, b: ChatMenuEntry) => a.session.sessionId.localeCompare(b.session.sessionId);
  switch (order) {
    case "pinned": {
      const rank = new Map(pins.ids.map((id, index) => [id, index]));
      return [...entries].sort((a, b) => (rank.get(a.session.sessionId) ?? Infinity) - (rank.get(b.session.sessionId) ?? Infinity));
    }
    case "name":
      return [...entries].sort(compareChatTitles);
    case "created":
      return [...entries].sort((a, b) => (b.session.createdAt ?? 0) - (a.session.createdAt ?? 0) || byId(b, a));
    case "activity":
      return [...entries].sort((a, b) => lastActivity(b.session) - lastActivity(a.session) || (b.session.createdAt ?? 0) - (a.session.createdAt ?? 0) || byId(b, a));
  }
}

/** Keep rows in place while pointing or navigating. Pins, additions and removals apply immediately. */
export function holdingSections(held: readonly ChatSection[] | null, live: readonly ChatSection[]): ChatSection[] {
  const previous = held?.find(section => section.group === "sessions");
  if (!previous) return [...live];
  return live.map(section => {
    if (section.group === "pinned") return section;
    const fresh = new Map(section.entries.map(entry => [chatKey(entry), entry]));
    const kept: ChatMenuEntry[] = [];
    for (const entry of previous.entries) {
      const key = chatKey(entry);
      const current = fresh.get(key);
      if (current) {
        kept.push(current);
        fresh.delete(key);
      }
    }
    return { ...section, entries: [...fresh.values(), ...kept] };
  });
}

/** Rendering and keyboard navigation share the same visible slice. */
export function shownChatSections(sections: readonly ChatSection[], sessionsFolded: boolean, sessionsLimit: number) {
  return sections.map(section => {
    const sessions = section.group === "sessions";
    const folded = sessions && sessionsFolded;
    const shown = folded ? [] : sessions ? section.entries.slice(0, Math.min(sessionsLimit, maxSidebarSessions)) : section.entries;
    return { ...section, folded, shown };
  });
}

/** Unified sidebar keyboard target in rendered top-to-bottom order. */
export type SidebarNavTarget =
  | { readonly kind: "project"; readonly id: string }
  | { readonly kind: "chat"; readonly entry: ChatMenuEntry };

export function sidebarNavKey(target: SidebarNavTarget): string {
  return target.kind === "project" ? `project:${target.id}` : `chat:${chatKey(target.entry)}`;
}

/** Builds the unified sidebar target list in visual order: pinned projects inside the pinned section, then shown chats. */
export function sidebarNavTargets(
  sections: readonly { readonly group: keyof typeof sidebarTitles; readonly shown: readonly ChatMenuEntry[] }[],
  pinnedProjects: readonly { readonly id: string }[],
): SidebarNavTarget[] {
  const targets: SidebarNavTarget[] = [];
  let addedProjects = false;
  for (const section of sections) {
    if (section.group === "pinned") {
      addedProjects = true;
      for (const project of pinnedProjects) targets.push({ kind: "project", id: project.id });
    }
    for (const entry of section.shown) targets.push({ kind: "chat", entry });
  }
  if (!addedProjects && pinnedProjects.length) {
    targets.unshift(...pinnedProjects.map(project => ({ kind: "project" as const, id: project.id })));
  }
  return targets;
}

/** Neighbor in the actual displayed order. Boundaries do not wrap into another part of the list. */
export function adjacentItem<T>(
  items: readonly T[],
  selectedKey: string | null,
  keyOf: (item: T) => string,
  direction: "previous" | "next",
): T | null {
  if (!items.length) return null;
  const index = selectedKey !== null ? items.findIndex(item => keyOf(item) === selectedKey) : -1;
  if (index < 0) return (direction === "next" ? items[0] : items.at(-1)) ?? null;
  return items[Math.max(0, Math.min(items.length - 1, index + (direction === "next" ? 1 : -1)))] ?? null;
}

/** Neighbor in the actual displayed order. Boundaries do not wrap into another part of the list. */
export function adjacentChat(rows: readonly ChatMenuEntry[], selected: ChatMenuEntry | null, direction: "previous" | "next"): ChatMenuEntry | null {
  return adjacentItem(rows, selected ? chatKey(selected) : null, chatKey, direction);
}

// MARK: - Storage

export const storageKeys = {
  pins: "sidebar.pinnedSessions.v1",
  seen: "sidebar.seenSessions.v1",
  seenBaseline: "sidebar.seenSessionsBaseline.v1",
  grouping: "sidebar.grouping.v1",
} as const;

function read(key: string): unknown {
  try {
    const raw = window.localStorage.getItem(key);
    return raw === null ? undefined : JSON.parse(raw);
  } catch {
    return undefined;
  }
}

const lastWritten = new Map<string, string>();

function write(key: string, value: unknown): void {
  try {
    const serialized = JSON.stringify(value);
    if (lastWritten.get(key) === serialized) return;
    window.localStorage.setItem(key, serialized);
    lastWritten.set(key, serialized);
  } catch {
    // Storage full or refused (a private window): the list still works for this visit.
  }
}

export const storedPins = () => SessionPins.parse(read(storageKeys.pins));
export const savePins = (pins: SessionPins) => write(storageKeys.pins, pins.ids);

export function storedSeen(now: number): SessionSeen {
  const baseline = read(storageKeys.seenBaseline);
  const seen = SessionSeen.parse(baseline, read(storageKeys.seen), now);
  if (typeof baseline !== "number") write(storageKeys.seenBaseline, seen.baseline);
  return seen;
}
export const saveSeen = (seen: SessionSeen) => {
  write(storageKeys.seenBaseline, seen.baseline);
  write(storageKeys.seen, seen.stored);
};

export const storedGrouping = () => parseGrouping(read(storageKeys.grouping));
export const saveGrouping = (settings: GroupingSettings) => write(storageKeys.grouping, settings);
