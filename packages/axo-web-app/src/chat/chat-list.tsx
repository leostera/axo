import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { useProjects, ProjectLink, projectRef } from "./projects.tsx";
import { Icon } from "./icons.tsx";
import { followInApp } from "./route.ts";
import {
  activeWindowChoices, adjacentChat, chatSections, groupOf, updateActivityFocus, shownChatSections, earlierLimitChoices, groupOrders, groupTitles, holdingSections, pinnedOrders,
  regroupIntervalChoices, rowOrderTitles, sessionActivity, saveGrouping, savePins, saveSeen, storedGrouping, storedPins, storedSeen, unseenMarkerTitles,
  type ChatSection, type ChatActivityFocus, type SessionActivity, type GroupingSettings, type RowOrder, SessionPins, type SessionSeen,
} from "./sidebar.ts";
import { chatKey, chatTitle, lastActivity, shortAge, type ChatMenuEntry } from "./workbench.ts";

// MARK: - Store

/**
 * This browser's pins, seen marks and grouping settings, shared by the chat list and Settings, and
 * saved as they change. Read once, when first used, so a page without the list never touches storage.
 */
class ChatListStore {
  private state: { pins: SessionPins; seen: SessionSeen; settings: GroupingSettings } | null = null;
  private readonly listeners = new Set<() => void>();
  private version = 0;

  private get current() {
    return this.state ??= { pins: storedPins(), seen: storedSeen(Date.now()), settings: storedGrouping() };
  }
  get pins(): SessionPins { return this.current.pins; }
  get seen(): SessionSeen { return this.current.seen; }
  get settings(): GroupingSettings { return this.current.settings; }

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  readonly getVersion = () => this.version;

  togglePin(sessionId: string): void {
    this.current.pins = this.pins.toggled(sessionId);
    savePins(this.pins);
    this.changed();
  }

  replacePin(previous: string, next: string): void {
    if (!this.pins.has(previous)) return;
    this.current.pins = new SessionPins(this.pins.ids.map(id => id === previous ? next : id));
    savePins(this.pins);
    this.changed();
  }

  markSeen(entry: ChatMenuEntry, now: number): void {
    const seen = this.seen.marked(entry, now);
    if (seen === this.seen) return;
    this.current.seen = seen;
    saveSeen(seen);
    this.changed();
  }

  /** "Mark all read": every chat seen, those listed and those on Macs not listed now. */
  markAllSeen(entries: readonly ChatMenuEntry[], now: number): void {
    const seen = this.seen.allMarked(entries, now);
    if (seen === this.seen) return;
    this.current.seen = seen;
    saveSeen(seen);
    this.changed();
  }

  setSettings(settings: GroupingSettings): void {
    this.current.settings = settings;
    saveGrouping(settings);
    this.changed();
  }

  private changed(): void {
    this.version += 1;
    for (const listener of this.listeners) listener();
  }
}

export const chatList = new ChatListStore();

export function useChatListStore(): ChatListStore {
  useSyncExternalStore(chatList.subscribe, chatList.getVersion);
  return chatList;
}

export type ChatRowAction = { kind: "fork" | "restart" | "archive"; entry: ChatMenuEntry };

// MARK: - The list

/**
 * Every chat in its group, as the Mac's sidebar lists them: Pinned, then Active (working, asking,
 * or recently active), then Earlier. Groups are worked out on a slow tick, so chats leave
 * Active a few at a time rather than one by one; rows hold still while the pointer is over the list.
 */
export function ChatList({ entries, asking, openChat, pageVisible, navigationEnabled, isSelected, onSelect, onAction, sessionsHref, onShowAll }: {
  entries: readonly ChatMenuEntry[];
  onAction: (action: ChatRowAction) => void;
  /** The chats whose agent waits for the person's answer (RFD0029). */
  asking: ReadonlySet<string>;
  /** The chat on screen, marked seen while the page shows it. */
  openChat: ChatMenuEntry | null;
  pageVisible: boolean;
  navigationEnabled: boolean;
  sessionsHref: string;
  onShowAll: () => void;
  isSelected: (hostId: string, sessionId: string) => boolean;
  onSelect: (hostId: string, sessionId: string) => void;
}) {
  const store = useChatListStore();
  const { pins, seen, settings } = store;
  const projects = useProjects();
  const pinned = useMemo(() => projects.projects.filter(p => p.pinned && !p.archived)
    .sort((a, b) => a.name.localeCompare(b.name)), [projects.projects]);
  const activity = useMemo(() => {
    const counts = new Map<string, { total: number; working: number; requests: number; unread: boolean }>();
    if (!pinned.length) return counts;
    for (const entry of entries) {
      const project = projects.of(projectRef(entry));
      if (!project?.pinned || project.archived) continue;
      const count = counts.get(project.id) ?? { total: 0, working: 0, requests: 0, unread: false };
      const status = sessionActivity(entry, asking);
      count.total++;
      if (status.working) count.working++;
      if (status.status === "needsAttention") count.requests++;
      if (seen.isUnseen(entry)) count.unread = true;
      counts.set(project.id, count);
    }
    return counts;
  }, [entries, projects.of, asking, seen, pinned]);
  const clock = useClock(settings.regroupIntervalSeconds * 1000);
  // Share one minute ticker across all sidebar rows instead of mounting one setInterval per row.
  const now = useMinute();
  const { menu, showMenu } = useChatRowMenu(onAction);
  const handleTogglePin = useCallback((sessionId: string) => store.togglePin(sessionId), [store]);
  const [foldedByUser, setEarlierFolded] = useState(settings.earlierCollapsed);
  const earlierFolded = settings.showsGroupTitles && foldedByUser;
  useEffect(() => setEarlierFolded(settings.earlierCollapsed), [settings.earlierCollapsed]);

  // The chat on screen is seen, and so is what lands in it while it shows.
  const openActivity = openChat ? lastActivity(openChat.session) : 0;
  useEffect(() => {
    if (openChat && pageVisible) store.markSeen(openChat, Date.now());
  }, [openChat?.session.sessionId, openActivity, pageVisible]);

  const [activityFocus, setActivityFocus] = useState<ChatActivityFocus>({ viewed: null, keepingActive: null });
  const viewed = openChat && pageVisible && navigationEnabled ? chatKey(openChat) : null;
  const baseGroup = openChat ? groupOf(openChat, { pins, seen, now: Date.now(), settings, asking }) : null;
  useLayoutEffect(() => {
    setActivityFocus(previous => updateActivityFocus(previous, viewed, baseGroup === "active"));
  }, [viewed, baseGroup]);
  const keepingActive = activityFocus.viewed === viewed ? activityFocus.keepingActive : null;
  // Project totals use all entries. Only deliberate shortcuts also belong in this list.
  const visible = useMemo(() => entries.filter(entry => pins.has(entry.session.sessionId)
    || (projects.filed ? !projects.filed.has(chatKey(entry)) : !!projects.error)), [entries, pins, projects.filed, projects.error]);
  const live = useMemo(() => chatSections(visible, { pins, seen, now: clock, settings, asking, keepingActive }),
    [visible, pins, seen, clock, settings, asking, keepingActive]);
  const [held, setHeld] = useState<ChatSection[] | null>(null);
  // Activity and focus can change groups. Keep the *displayed* order fixed while navigating,
  // not just a private keyboard cursor, until another user action ends keyboard navigation.
  const [keyboardHeld, setKeyboardHeld] = useState<ChatSection[] | null>(null);
  const ordered = holdingSections(keyboardHeld ?? held, live);
  const area = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const earlierStart = useRef<HTMLDivElement>(null);
  const [slots, setSlots] = useState(settings.earlierLimit);
  const earlierCount = ordered.find(section => section.group === "earlier")?.entries.length ?? 0;
  // Measure the space after the other groups, independent of how many Earlier rows we render.
  // One slot belongs to Show all when the rest of the list won't fit.
  const layout = ordered.map(section => section.group + section.entries.length).join("/");
  useLayoutEffect(() => {
    const container = area.current;
    const start = earlierStart.current;
    if (!container || !start) return;
    const measure = () => {
      const row = parseFloat(getComputedStyle(container).getPropertyValue("--chat-row-height"));
      if (container.clientHeight && row > 0) setSlots(Math.max(0, Math.floor((container.clientHeight - start.offsetTop) / row)));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    return () => observer.disconnect();
  }, [layout, settings.showsGroupTitles, earlierFolded, pinned.length]);
  const overflow = earlierCount > Math.min(settings.earlierLimit, slots);
  const limit = Math.min(settings.earlierLimit, Math.max(0, slots - (overflow ? 1 : 0)));
  const sections = shownChatSections(ordered, earlierFolded, limit);
  if (pinned.length && !sections.some(section => section.group === "pinned")) {
    sections.unshift({ group: "pinned", entries: [], shown: [], folded: false });
  }
  const rows = sections.flatMap(section => section.shown);
  useEffect(() => {
    const release = () => setKeyboardHeld(null);
    const pointerMoved = (event: PointerEvent) => {
      if (event.movementX || event.movementY) release();
    };
    const move = (event: KeyboardEvent) => {
      const bracket = event.code === "BracketLeft" || event.code === "BracketRight" || event.key === "[" || event.key === "]";
      if (!bracket && !["Meta", "Control", "Alt", "Shift"].includes(event.key)) release();
      if (!pageVisible || event.defaultPrevented || event.isComposing
        || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      const direction = event.code === "BracketLeft" || event.key === "[" ? "previous"
        : event.code === "BracketRight" || event.key === "]" ? "next" : null;
      if (!direction) return;
      const modal = document.querySelector('[role="dialog"], [role="alertdialog"]');
      if (!navigationEnabled && !modal) return;
      event.preventDefault(); // Never let session navigation become browser Back/Forward.
      if (!navigationEnabled || modal) return;
      setKeyboardHeld(ordered);
      const next = adjacentChat(rows, openChat, direction);
      if (next && (!openChat || chatKey(next) !== chatKey(openChat))) onSelect(next.host.hostId, next.session.sessionId);
    };
    window.addEventListener("keydown", move);
    window.addEventListener("pointerdown", release);
    window.addEventListener("pointermove", pointerMoved);
    window.addEventListener("blur", release);
    return () => {
      window.removeEventListener("keydown", move);
      window.removeEventListener("pointerdown", release);
      window.removeEventListener("pointermove", pointerMoved);
      window.removeEventListener("blur", release);
    };
  }, [rows, ordered, openChat, navigationEnabled, pageVisible, onSelect]);
  useEffect(() => {
    list.current?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: "nearest" });
  }, [openChat?.host.hostId, openChat?.session.sessionId]);

  return (
    <div className="chat-list-area" ref={area}>
      <div className="chat-list" ref={list} onPointerEnter={event => { if (event.pointerType === "mouse") setHeld(ordered); }} onPointerLeave={() => setHeld(null)}>
        {sections.map((section, index) => {
          const earlier = section.group === "earlier";
          const { folded, shown } = section;
          return (
            <section key={section.group} className={index === 0 ? "chat-section first" : "chat-section"} aria-label={groupTitles[section.group]}>
              {settings.showsGroupTitles ? (
                earlier ? (
                  <button className="chat-group-title foldable" aria-expanded={!folded} onClick={() => setEarlierFolded(!folded)}>
                    {groupTitles.earlier}
                    <span className={folded ? "chat-group-chevron folded" : "chat-group-chevron"}><Icon name="chevronDown" size={11} /></span>
                    {folded ? <span className="chat-group-count">{section.entries.length}</span> : null}
                  </button>
                ) : <h2 className="chat-group-title">{groupTitles[section.group]}</h2>
              ) : index > 0 ? <hr className="chat-group-rule" /> : null}
              {section.group === "pinned" && pinned.map(project => {
                const counts = activity.get(project.id);
                const requests = counts?.requests ?? 0;
                const working = counts?.working ?? 0;
                return <div className="pinned-project" key={project.id}>
                  <ProjectLink className="pinned-project-link" project={project}>
                    <SessionMarker activity={{ working: working > 0, status: requests ? "needsAttention" : "ready" }}
                      unread={!!counts?.unread && (settings.unseenMarker === "dot" || settings.unseenMarker === "dotAndBold")} />
                    <small title={requests ? "Waiting for your answer" : working ? "Working" : "Sessions"}>
                      {requests || working || counts?.total || 0}
                    </small>
                  </ProjectLink>
                  <button className="plain-icon-button" disabled={projects.pending} aria-label={"Unpin project " + project.name}
                    title="Unpin project" onClick={() => projects.pin(project)}><Icon name="pinFill" size={15} /></button>
                </div>;
              })}
              {earlier ? <div ref={earlierStart} /> : null}
              {shown.map(entry => (
                <ChatRow key={chatKey(entry)} entry={entry} now={now}
                  pinned={pins.has(entry.session.sessionId)}
                  unseen={seen.isUnseen(entry) ? settings.unseenMarker : null}
                  asking={asking}
                  selected={isSelected(entry.host.hostId, entry.session.sessionId)}
                  onSelect={onSelect}
                  onTogglePin={handleTogglePin}
                  onAction={onAction}
                  onMenu={showMenu} />
              ))}
            </section>
          );
        })}
      </div>
      {overflow && !earlierFolded ? (
        <a className="chat-show-more" href={sessionsHref} onClick={event => {
          if (!followInApp(event.nativeEvent)) return;
          event.preventDefault();
          onShowAll();
        }}>
          Show all <Icon name="chevronRight" size={12} />
        </a>
      ) : null}
      {menu}
    </div>
  );
}

/**
 * "Mark all read": every chat seen, on this browser, at once. Shown only while one has activity
 * nobody here looked at.
 */
export function MarkAllRead({ entries }: { entries: readonly ChatMenuEntry[] }) {
  const store = useChatListStore();
  const unseen = entries.filter(entry => store.seen.isUnseen(entry)).length;
  if (unseen === 0) return null;
  const label = `Mark all read (${unseen} ${unseen === 1 ? "chat" : "chats"})`;
  return (
    <button className="circle-button" onClick={() => store.markAllSeen(entries, Date.now())} aria-label="Mark all read" title={label}>
      <Icon name="check" />
    </button>
  );
}

/** The time groups are worked out at, moved every `interval` milliseconds. */
export function useClock(interval: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), interval);
    return () => clearInterval(timer);
  }, [interval]);
  return now;
}

/** Color conveys attention or unread state. Motion conveys work, including work during a request. */
export function SessionMarker({ activity, unread = false, fallback }: {
  activity: SessionActivity;
  unread?: boolean;
  fallback?: ReactNode;
}) {
  const { status, working } = activity;
  const attention = status === "needsAttention";
  const tone = attention ? "attention" : unread ? "unread" : "seen";
  const label = attention ? "Needs your attention" : unread ? "New activity" : "";
  if (working) {
    const description = label ? `Working · ${label}` : "Working";
    return <span className="spinner session-spinner" data-tone={tone} role="img" aria-label={description} title={description} />;
  }
  if (status === "unavailable") return <span className="status-unavailable" role="img" aria-label="Stopped" title="Stopped"><Icon name="warning" size={13} /></span>;
  if (label) return <span className="status-dot" data-tone={tone} role="img" aria-label={label} title={label} />;
  return fallback ?? null;
}

/**
 * Hover or focus to pin, unpin or archive. Right-click or long press for the full menu.
 */
const ChatRow = memo(function ChatRow({ entry, now, pinned, unseen, asking, selected, onSelect, onTogglePin, onAction, onMenu }: {
  entry: ChatMenuEntry;
  now: number;
  pinned: boolean;
  unseen: GroupingSettings["unseenMarker"] | null;
  asking: ReadonlySet<string>;
  selected: boolean;
  onSelect: (hostId: string, sessionId: string) => void;
  onTogglePin: (sessionId: string) => void;
  onAction: (action: ChatRowAction) => void;
  onMenu: (entry: ChatMenuEntry, x: number, y: number) => void;
}) {
  const { host, session } = entry;
  // A long press opens the menu on a touch screen, where there is no right-click; the tap that
  // ends it does not also open the chat.
  const press = useRef<{ timer: ReturnType<typeof setTimeout>; fired: boolean } | null>(null);
  const endPress = () => { if (press.current) clearTimeout(press.current.timer); };
  const onPointerDown = (event: ReactPointerEvent) => {
    if (event.pointerType !== "touch") { press.current = null; return; }
    const { clientX, clientY } = event;
    const current = { fired: false, timer: setTimeout(() => { current.fired = true; onMenu(entry, clientX, clientY); }, 500) };
    press.current = current;
  };
  const active = lastActivity(session);
  const age = active > 0 ? shortAge(active, now) : "";
  const lastActivityLabel = age ? ` · Last activity ${age === "now" ? age : age + " ago"}` : "";
  const bold = unseen === "dotAndBold" || unseen === "bold";
  const dot = unseen === "dotAndBold" || unseen === "dot";
  return (
    <div className={selected ? "chat-row-wrap selected" : "chat-row-wrap"}
      onContextMenu={event => {
        event.preventDefault();
        endPress();
        if (press.current?.fired) return;
        if (press.current) press.current.fired = true;
        onMenu(entry, event.clientX, event.clientY);
      }}
      onPointerDown={onPointerDown} onPointerUp={endPress} onPointerCancel={endPress} onPointerMove={event => { if (event.pointerType === "touch" && (Math.abs(event.movementX) > 4 || Math.abs(event.movementY) > 4)) endPress(); }}>
      <button className={selected ? "chat-row selected" : "chat-row"} aria-current={selected ? "page" : undefined}
        onClick={() => { if (press.current?.fired) { press.current = null; return; } onSelect(host.hostId, session.sessionId); }}>
        <span className={bold ? "chat-row-name unseen" : "chat-row-name"} title={chatTitle(session)}>{chatTitle(session)}</span>
        <span className="chat-row-marker">
          <SessionMarker activity={sessionActivity(entry, asking)} unread={dot}
            fallback={<span className="chat-row-age">{age}</span>} />
        </span>
      </button>
      <button className="chat-row-pin plain-icon-button" onClick={() => onTogglePin(session.sessionId)}
        aria-label={pinned ? `Unpin ${chatTitle(session)}` : `Pin ${chatTitle(session)}`} aria-pressed={pinned}
        title={pinned ? "Unpin" : "Pin to the top"}>
        <Icon name={pinned ? "pinFill" : "pin"} size={16} />
      </button>
      <button className="chat-row-archive plain-icon-button" onClick={() => onAction({ kind: "archive", entry })}
        aria-label={`Archive ${chatTitle(session)}`} aria-haspopup="dialog" title={`Archive…${lastActivityLabel}`}>
        <Icon name="archive" size={15} />
      </button>
    </div>
  );
});

/** Ages only need to move once a minute. */
function useMinute(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

export function useChatRowMenu(onAction: (action: ChatRowAction) => void) {
  const [target, setTarget] = useState<{ entry: ChatMenuEntry; x: number; y: number } | null>(null);
  const showMenu = useCallback((entry: ChatMenuEntry, x: number, y: number) => setTarget({ entry, x, y }), []);
  const close = useCallback(() => setTarget(null), []);
  const menu = target && <ChatRowMenu {...target} onClose={close}
    onAction={kind => { close(); onAction({ kind, entry: target.entry }); }} />;
  return { menu, showMenu };
}

export function ChatActionsButton({ entry, showMenu }: {
  entry: ChatMenuEntry; showMenu: (entry: ChatMenuEntry, x: number, y: number) => void;
}) {
  return <button className="plain-icon-button" aria-label={`Actions for ${chatTitle(entry.session)}`} aria-haspopup="menu" onClick={event => {
    const box = event.currentTarget.getBoundingClientRect();
    showMenu(entry, box.left, box.bottom);
  }}><Icon name="more" size={16} /></button>;
}

/** A chat's menu, where the pointer was; Escape or a click elsewhere closes it. */
function ChatRowMenu({ entry, x, y, onAction, onClose }: {
  entry: ChatMenuEntry;
  x: number;
  y: number;
  onAction: (kind: ChatRowAction["kind"]) => void;
  onClose: () => void;
}) {
  const store = useChatListStore();
  const pinned = store.pins.has(entry.session.sessionId);
  const projects = useProjects();
  const project = projects.of(projectRef(entry));
  const coordinator = project?.coordinator;
  const isCoordinator = coordinator?.hostId === entry.host.hostId && coordinator.sessionId === entry.session.sessionId;
  const menu = useRef<HTMLDivElement>(null);
  const pressedInMenu = useRef(false);
  useLayoutEffect(() => {
    const element = menu.current!;
    pressedInMenu.current = false;
    // The mobile sidebar slides under the conversation. Keep the whole menu above both layers.
    element.showPopover();
    const place = () => {
      element.style.left = `${Math.max(8, Math.min(x, window.innerWidth - element.offsetWidth - 8))}px`;
      const top = y + element.offsetHeight + 12 <= window.innerHeight ? y + 4 : y - element.offsetHeight - 4;
      element.style.top = `${Math.max(8, top)}px`;
    };
    place();
    element.querySelector("button")?.focus({ preventScroll: true });
    const onDown = (event: PointerEvent) => { if (!element.contains(event.target as Node)) onClose(); };
    window.addEventListener("resize", place);
    window.addEventListener("pointerdown", onDown);
    return () => {
      element.hidePopover();
      window.removeEventListener("resize", place);
      window.removeEventListener("pointerdown", onDown);
    };
  }, [x, y, onClose]);
  return (
    <div ref={menu} popover="manual" className="context-menu" role="menu" aria-label="Chat actions"
      onPointerDown={() => { pressedInMenu.current = true; }}
      onClickCapture={event => {
        // A long press can synthesize a click on the item that just appeared under the finger.
        if (event.detail > 0 && !pressedInMenu.current) event.stopPropagation();
      }}
      onKeyDown={event => {
        if (event.key === "Escape" || event.key === "Tab") { onClose(); return; }
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
        event.preventDefault();
        const items = Array.from(event.currentTarget.querySelectorAll("button"));
        const index = items.findIndex(item => item === document.activeElement);
        items[(index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
      }}>
      <button role="menuitem" onClick={() => { store.togglePin(entry.session.sessionId); onClose(); }}><Icon name={pinned ? "pinFill" : "pin"} size={15} />{pinned ? "Unpin" : "Pin to the top"}</button>
      <button role="menuitem" disabled={!projects.loaded || projects.pending} onClick={() => { onClose(); projects.move([projectRef(entry)]); }}><Icon name="folder" size={15} />Move to project…</button>
      {projects.loaded && project && !project.archived && !isCoordinator &&
        <button role="menuitem" disabled={projects.pending} onClick={() => { onClose(); projects.promote(project, projectRef(entry)); }}>
          <Icon name="orbit" size={15} />Make coordinator
        </button>}
      <button role="menuitem" onClick={() => onAction("fork")}><Icon name="fork" size={15} />Fork…</button>
      <button role="menuitem" onClick={() => onAction("restart")}><Icon name="restart" size={15} />Restart…</button>
      <hr />
      <button role="menuitem" onClick={() => onAction("archive")}><Icon name="archive" size={15} />Archive…</button>
    </div>
  );
}

// MARK: - Settings

/**
 * Settings › Chats: how the list groups chats, as the Mac's Settings › Sessions has it, saved in
 * this browser.
 */
export function ChatListSettings() {
  const store = useChatListStore();
  const settings = store.settings;
  const set = <K extends keyof GroupingSettings>(key: K, value: GroupingSettings[K]) => store.setSettings({ ...settings, [key]: value });
  const minutes = (value: number) => value < 60 ? `${value} ${value === 1 ? "minute" : "minutes"}` : "1 hour";
  const seconds = (value: number) => value < 60 ? `${value} seconds` : value === 60 ? "1 minute" : `${value / 60} minutes`;
  return (
    <>
      <h3>Chats</h3>
      <div className="grouped">
        <label className="grouped-row">
          <span className="grouped-label">Active for</span>
          <select aria-label="Active for" value={settings.activeWindowMinutes} onChange={event => set("activeWindowMinutes", Number(event.target.value))}>
            {activeWindowChoices.map(value => <option key={value} value={value}>{minutes(value)}</option>)}
          </select>
        </label>
        <label className="grouped-row">
          <span className="grouped-label">Move chats between groups every</span>
          <select aria-label="Move chats between groups every" value={settings.regroupIntervalSeconds} onChange={event => set("regroupIntervalSeconds", Number(event.target.value))}>
            {regroupIntervalChoices.map(value => <option key={value} value={value}>{seconds(value)}</option>)}
          </select>
        </label>
      </div>
      <p className="sheet-note">A chat is Active while it's working or asking you, or for a while after its last activity. Unread chats can remain in Earlier.</p>
      <h4>Order and visibility</h4>
      <div className="grouped">
        <OrderRow label="Pinned" value={settings.pinnedOrder} choices={pinnedOrders} onChange={value => set("pinnedOrder", value)} />
        <OrderRow label="Active" value={settings.activeOrder} choices={groupOrders} onChange={value => set("activeOrder", value)} />
        <OrderRow label="Earlier" value={settings.earlierOrder} choices={groupOrders} onChange={value => set("earlierOrder", value)} />
        <label className="grouped-row">
          <span className="grouped-label">Earlier shows</span>
          <select aria-label="Earlier shows" value={settings.earlierLimit} onChange={event => set("earlierLimit", Number(event.target.value))}>
            {earlierLimitChoices.map(value => <option key={value} value={value}>Up to {value} chats</option>)}
          </select>
        </label>
        <label className="grouped-row">
          <span className="grouped-label">Fold Earlier away</span>
          <input type="checkbox" checked={settings.earlierCollapsed} onChange={event => set("earlierCollapsed", event.target.checked)} />
        </label>
      </div>
      <h4>Display</h4>
      <div className="grouped">
        <label className="grouped-row">
          <span className="grouped-label">New activity shows as</span>
          <select aria-label="New activity shows as" value={settings.unseenMarker} onChange={event => set("unseenMarker", event.target.value as GroupingSettings["unseenMarker"])}>
            {(Object.keys(unseenMarkerTitles) as GroupingSettings["unseenMarker"][]).map(value => <option key={value} value={value}>{unseenMarkerTitles[value]}</option>)}
          </select>
        </label>
        <label className="grouped-row">
          <span className="grouped-label">Group titles</span>
          <input type="checkbox" checked={settings.showsGroupTitles} onChange={event => set("showsGroupTitles", event.target.checked)} />
        </label>
      </div>
      <p className="sheet-note">Pins and these settings stay in this browser.</p>
    </>
  );
}

function OrderRow({ label, value, choices, onChange }: { label: string; value: RowOrder; choices: readonly RowOrder[]; onChange: (value: RowOrder) => void }) {
  return (
    <label className="grouped-row">
      <span className="grouped-label">{label} in order of</span>
      <select aria-label={`${label} in order of`} value={value} onChange={event => onChange(event.target.value as RowOrder)}>
        {choices.map(choice => <option key={choice} value={choice}>{rowOrderTitles[choice]}</option>)}
      </select>
    </label>
  );
}
