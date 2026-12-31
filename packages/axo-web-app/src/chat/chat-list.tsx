import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { useProjects, ProjectLink, projectRef } from "./projects.tsx";
import { Icon } from "./icons.tsx";
import { SessionIcon } from "./session-icon.tsx";
import { followInApp } from "./route.ts";
import {
  adjacentItem, chatSections, shownChatSections, sidebarNavKey, sidebarNavTargets, sessionLimitChoices, groupOrders, sidebarTitles, holdingSections, pinnedOrders,
  rowOrderTitles, sessionActivity, saveGrouping, savePins, saveSeen, storedGrouping, storedPins, storedSeen, unseenMarkerTitles,
  type ChatSection, type SessionActivity, type GroupingSettings, type RowOrder, SessionPins, type SessionSeen,
} from "./sidebar.ts";
import { chatKey, chatTitle, lastActivity, sessionDuration, shortAge, type ChatMenuEntry } from "./workbench.ts";

// MARK: - Store

/**
 * This browser's pins, seen marks and grouping settings, shared by the chat list and Settings, and
 * saved as they change. Read once, when first used, so a page without the list never touches storage.
 */
class ChatListStore {
  private state: { pins: SessionPins; seen: SessionSeen; settings: GroupingSettings } | null = null;
  private readonly listeners = new Set<() => void>();
  private version = 0;
  /** Keeps focus out of the composer during consecutive bare `[`/`]` sidebar steps. */
  suppressComposerFocus = false;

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

function isEditableTarget(target: EventTarget | null): boolean {
  const element = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  if (!element) return false;
  if (element.closest("input, textarea, select")) return true;
  if (element instanceof HTMLElement && element.isContentEditable) return true;
  const editable = element.closest("[contenteditable]");
  return Boolean(editable && editable.getAttribute("contenteditable")?.toLowerCase() !== "false");
}

// MARK: - The list

/** Pinned shortcuts above a single list of recent sessions. */
export function ChatList({ entries, asking, working, openChat, pageVisible, navigationEnabled, assistantOpen, isSelected, onSelect, onAssistant, onAction, sessionsHref, onShowAll }: {
  entries: readonly ChatMenuEntry[];
  onAction: (action: ChatRowAction) => void;
  /** The chats whose agent waits for the person's answer (RFD0029). */
  asking: ReadonlySet<string>;
  /** Chats locally known to have live work in flight. */
  working?: ReadonlySet<string>;
  /** The chat on screen, marked seen while the page shows it. */
  openChat: ChatMenuEntry | null;
  pageVisible: boolean;
  navigationEnabled: boolean;
  /** Whether the Ask Axo assistant is the conversation on screen. */
  assistantOpen: boolean;
  sessionsHref: string;
  onShowAll: () => void;
  isSelected: (hostId: string, sessionId: string) => boolean;
  onSelect: (hostId: string, sessionId: string) => void;
  onAssistant: () => void;
}) {
  const store = useChatListStore();
  const { pins, seen, settings } = store;
  const projects = useProjects();
  const pinned = useMemo(() => projects.projects.filter(p => p.pinned && !p.archived)
    .sort((a, b) => a.name.localeCompare(b.name)), [projects.projects]);
  const activity = useMemo(() => {
    const markers = new Map<string, { working: boolean; attention: boolean; unread: boolean }>();
    if (!pinned.length) return markers;
    for (const entry of entries) {
      const project = projects.of(projectRef(entry));
      if (!project?.pinned || project.archived) continue;
      const marker = markers.get(project.id) ?? { working: false, attention: false, unread: false };
      const status = sessionActivity(entry, asking, working);
      marker.working ||= status.working;
      marker.attention ||= status.status === "needsAttention";
      marker.unread ||= seen.isUnseen(entry);
      markers.set(project.id, marker);
    }
    return markers;
  }, [entries, projects.of, asking, working, seen, pinned]);
  // Share one periodic clock ticker across all sidebar rows instead of mounting one setInterval per row.
  const now = useClock(30_000);
  const { menu, showMenu } = useChatRowMenu(onAction);
  const handleTogglePin = useCallback((sessionId: string) => store.togglePin(sessionId), [store]);
  const [foldedByUser, setSessionsFolded] = useState(settings.sessionsCollapsed);
  const sessionsFolded = settings.showsGroupTitles && foldedByUser;
  useEffect(() => setSessionsFolded(settings.sessionsCollapsed), [settings.sessionsCollapsed]);

  // The chat on screen is seen, and so is what lands in it while it shows.
  const openActivity = openChat ? lastActivity(openChat.session) : 0;
  useEffect(() => {
    if (openChat && pageVisible) store.markSeen(openChat, Date.now());
  }, [openChat?.session.sessionId, openActivity, pageVisible]);

  // Project sessions contribute to the marker above. Only explicit pins also get their own row.
  const visible = useMemo(() => entries.filter(entry => pins.has(entry.session.sessionId)
    || (projects.filed ? !projects.filed.has(chatKey(entry)) : !!projects.error)), [entries, pins, projects.filed, projects.error]);
  const live = useMemo(() => chatSections(visible, { pins, settings, asking, working }), [visible, pins, settings, asking, working]);
  const [held, setHeld] = useState<ChatSection[] | null>(null);
  // Keep the displayed order fixed during keyboard navigation even as new activity arrives.
  const [keyboardHeld, setKeyboardHeld] = useState<ChatSection[] | null>(null);
  const ordered = holdingSections(keyboardHeld ?? held, live);
  const area = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const sessionsStart = useRef<HTMLDivElement>(null);
  const [slots, setSlots] = useState(settings.sessionsLimit);
  const sessionsCount = ordered.find(section => section.group === "sessions")?.entries.length ?? 0;
  // Measure from the first session after any pinned shortcuts and section headings.
  // One slot belongs to Show all when the rest of the list won't fit.
  const layout = ordered.map(section => section.group + section.entries.length).join("/");
  useLayoutEffect(() => {
    const container = area.current;
    const start = sessionsStart.current;
    if (!container || !start) return;
    const measure = () => {
      const row = parseFloat(getComputedStyle(container).getPropertyValue("--chat-row-height"));
      if (container.clientHeight && row > 0) setSlots(Math.max(0, Math.floor((container.clientHeight - start.offsetTop) / row)));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    return () => observer.disconnect();
  }, [layout, settings.showsGroupTitles, sessionsFolded, pinned.length]);
  const overflow = sessionsCount > Math.min(settings.sessionsLimit, slots);
  const limit = Math.min(settings.sessionsLimit, Math.max(0, slots - (overflow ? 1 : 0)));
  const sections = shownChatSections(ordered, sessionsFolded, limit);
  if (pinned.length && !sections.some(section => section.group === "pinned")) {
    sections.unshift({ group: "pinned", entries: [], shown: [], folded: false });
  }
  const targets = sidebarNavTargets(sections, pinned, true);
  const currentKey = projects.activeId
    ? `project:${projects.activeId}`
    : assistantOpen ? "assistant" : openChat ? `chat:${chatKey(openChat)}` : null;
  useEffect(() => () => { store.suppressComposerFocus = false; }, [store]);
  useEffect(() => {
    const release = () => {
      setKeyboardHeld(null);
      store.suppressComposerFocus = false;
    };
    const pointerMoved = (event: PointerEvent) => {
      if (event.movementX || event.movementY) setKeyboardHeld(null);
    };
    const move = (event: KeyboardEvent) => {
      const bracket = event.code === "BracketLeft" || event.code === "BracketRight" || event.key === "[" || event.key === "]";
      if (!bracket && !["Meta", "Control", "Alt", "Shift"].includes(event.key)) release();
      if (!pageVisible || event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey) return;
      const modified = event.metaKey || event.ctrlKey;
      const direction = modified
        ? (event.code === "BracketLeft" || event.key === "[" ? "previous"
          : event.code === "BracketRight" || event.key === "]" ? "next" : null)
        : (event.key === "[" ? "previous" : event.key === "]" ? "next" : null);
      if (!direction) return;
      const modal = document.querySelector('dialog[open], [role="dialog"], [role="alertdialog"]');
      if (modified) {
        if (!navigationEnabled && !modal) return;
        event.preventDefault(); // Never let session navigation become browser Back/Forward.
        if (!navigationEnabled || modal) return;
        store.suppressComposerFocus = false;
      } else {
        if (!navigationEnabled || modal || isEditableTarget(event.target) || isEditableTarget(document.activeElement)) return;
        event.preventDefault();
        store.suppressComposerFocus = true;
      }
      setKeyboardHeld(ordered);
      const next = adjacentItem(targets, currentKey, sidebarNavKey, direction);
      if (next && sidebarNavKey(next) !== currentKey) {
        if (next.kind === "assistant") onAssistant();
        else if (next.kind === "project") projects.open(next.id);
        else onSelect(next.entry.host.hostId, next.entry.session.sessionId);
      }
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
  }, [targets, ordered, currentKey, navigationEnabled, pageVisible, projects.open, onSelect, onAssistant, store]);
  useEffect(() => {
    list.current?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: "nearest" });
  }, [projects.activeId, openChat?.host.hostId, openChat?.session.sessionId]);

  return (
    <div className="chat-list-area" ref={area}>
      <div className="chat-list" ref={list} onPointerEnter={event => { if (event.pointerType === "mouse") setHeld(ordered); }} onPointerLeave={() => setHeld(null)}>
        {sections.map((section, index) => {
          const sessions = section.group === "sessions";
          const { folded, shown } = section;
          return (
            <section key={section.group} className={index === 0 ? "chat-section first" : "chat-section"} aria-label={sidebarTitles[section.group]}>
              {settings.showsGroupTitles ? (
                sessions ? (
                  <button className="chat-group-title foldable" aria-expanded={!folded} onClick={() => setSessionsFolded(!folded)}>
                    {sidebarTitles.sessions}
                    <span className={folded ? "chat-group-chevron folded" : "chat-group-chevron"}><Icon name="chevronDown" size={11} /></span>
                    {folded ? <span className="chat-group-count">{section.entries.length}</span> : null}
                  </button>
                ) : <h2 className="chat-group-title">{sidebarTitles[section.group]}</h2>
              ) : index > 0 ? <hr className="chat-group-rule" /> : null}
              {section.group === "pinned" && pinned.map(project => {
                const marker = activity.get(project.id);
                return <div className="pinned-project" key={project.id}>
                  <ProjectLink className="pinned-project-link" project={project}>
                    <span className="pinned-project-marker">
                      <SessionMarker activity={{ working: !!marker?.working, status: marker?.attention ? "needsAttention" : "ready" }}
                        unread={!!marker?.unread && (settings.unseenMarker === "dot" || settings.unseenMarker === "dotAndBold")} />
                    </span>
                  </ProjectLink>
                  <button className="plain-icon-button" disabled={projects.pending} aria-label={"Unpin project " + project.name}
                    title="Unpin project" onClick={() => projects.pin(project)}><Icon name="pinFill" size={15} /></button>
                </div>;
              })}
              {sessions ? <div ref={sessionsStart} /> : null}
              {shown.map(entry => (
                <ChatRow key={chatKey(entry)} entry={entry} now={now}
                  pinned={pins.has(entry.session.sessionId)}
                  unseen={seen.isUnseen(entry) ? settings.unseenMarker : null}
                  asking={asking}
                  working={working}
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
      {overflow && !sessionsFolded ? (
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

/** Refresh time-sensitive directory filters and timestamps. */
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
export function SessionMarker({ activity, unread = false, durationTitle, fallback }: {
  activity: SessionActivity;
  unread?: boolean;
  durationTitle?: string;
  fallback?: ReactNode;
}) {
  const { status, working } = activity;
  const attention = status === "needsAttention";
  const tone = attention ? "attention" : unread ? "unread" : "seen";
  const label = attention ? "Needs your attention" : unread ? "New activity" : "";
  if (working) {
    const description = label ? `Working · ${label}` : "Working";
    const tooltip = durationTitle ? (label ? `${durationTitle} · ${label}` : durationTitle) : description;
    return <span className="spinner session-spinner" data-tone={tone} role="img" aria-label={description} title={tooltip} />;
  }
  if (status === "unavailable") return <span className="status-unavailable" role="img" aria-label="Stopped" title="Stopped"><Icon name="warning" size={13} /></span>;
  if (label) return <span className="status-dot" data-tone={tone} role="img" aria-label={label} title={label} />;
  return fallback ?? null;
}

/**
 * Hover or focus to pin, unpin or archive. Right-click or long press for the full menu.
 */
const ChatRow = memo(function ChatRow({ entry, now, pinned, unseen, asking, working, selected, onSelect, onTogglePin, onAction, onMenu }: {
  entry: ChatMenuEntry;
  now: number;
  pinned: boolean;
  unseen: GroupingSettings["unseenMarker"] | null;
  asking: ReadonlySet<string>;
  working?: ReadonlySet<string>;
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
  const lastActivityAge = active > 0 ? shortAge(active, now) : "";
  const lastActivityLabel = lastActivityAge ? ` · Last activity ${lastActivityAge === "now" ? lastActivityAge : lastActivityAge + " ago"}` : "";
  const activity = sessionActivity(entry, asking, working);
  const duration = sessionDuration(session, activity, now);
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
        <SessionIcon session={session} />
        <span className={bold ? "chat-row-name unseen" : "chat-row-name"} title={chatTitle(session)}>{chatTitle(session)}</span>
        <span className="chat-row-marker">
          <SessionMarker activity={activity} unread={dot} durationTitle={duration.title}
            fallback={<span className="chat-row-age" title={duration.title || undefined}>{duration.label}</span>} />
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
      <button role="menuitem" onClick={() => onAction("fork")}><Icon name="branch" size={15} />Fork…</button>
      <button role="menuitem" onClick={() => onAction("restart")}><Icon name="restart" size={15} />Restart…</button>
      <hr />
      <button role="menuitem" onClick={() => onAction("archive")}><Icon name="archive" size={15} />Archive…</button>
    </div>
  );
}

// MARK: - Settings

export function ChatListSettings() {
  const store = useChatListStore();
  const settings = store.settings;
  const set = <K extends keyof GroupingSettings>(key: K, value: GroupingSettings[K]) => store.setSettings({ ...settings, [key]: value });
  return (
    <>
      <h3>Chats</h3>
      <h4>Order and visibility</h4>
      <div className="grouped">
        <OrderRow label="Pinned" value={settings.pinnedOrder} choices={pinnedOrders} onChange={value => set("pinnedOrder", value)} />
        <OrderRow label="Sessions" value={settings.sessionsOrder} choices={groupOrders} onChange={value => set("sessionsOrder", value)} />
        <label className="grouped-row">
          <span className="grouped-label">Session limit</span>
          <select aria-label="Session limit" value={settings.sessionsLimit} onChange={event => set("sessionsLimit", Number(event.target.value))}>
            {sessionLimitChoices.map(value => <option key={value} value={value}>Up to {value} sessions</option>)}
          </select>
        </label>
        <label className="grouped-row">
          <span className="grouped-label">Collapse Sessions by default</span>
          <input type="checkbox" checked={settings.sessionsCollapsed} onChange={event => set("sessionsCollapsed", event.target.checked)} />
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
