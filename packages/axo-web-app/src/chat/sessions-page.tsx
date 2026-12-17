import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChatRowMenu, useChatListStore, useClock, type ChatRowAction } from "./chat-list.tsx";
import { hostIcon } from "./host-model.ts";
import { Icon } from "./icons.tsx";
import { followInApp, routePath, sessionsPath } from "./route.ts";
import { groupOf, groupTitles, ordered, rowOrderTitles } from "./sidebar.ts";
import { chatKey, chatTitle, CODING_AGENTS, lastActivity, shortAge, type ChatMenuEntry, type ChatWorkbench } from "./workbench.ts";

import "./sessions-page.css";

const pageSize = 50;
const groups = { all: "All", ...groupTitles, unread: "Unread" };
const statuses = {
  working: "Working", needsAttention: "Needs you", ready: "Ready", starting: "Starting",
  unavailable: "Unavailable", offline: "Offline", unknown: "Unknown",
};
const agents = new Map(CODING_AGENTS.map(({ agent, label }) => [agent, label]));

function sessionStatus({ host, session }: ChatMenuEntry, asking: Set<string>) {
  if (asking.has(session.sessionId)) return "needsAttention";
  if (host.status === "offline") return "offline";
  return session.status ?? "unknown";
}

function agentName({ session }: ChatMenuEntry) {
  return session.agent ? agents.get(session.agent) ?? session.agent : "Unknown";
}

/** The URL holds list state, so opening a session and going Back restores the same results. */
export function SessionsPage({ workbench, basePath, askingKey, wide, onSelect, onAction, onClose, onShowChats }: {
  workbench: ChatWorkbench;
  basePath: string;
  askingKey: string;
  wide: boolean;
  onSelect: (hostId: string, sessionId: string) => void;
  onAction: (action: ChatRowAction) => void;
  onClose: () => void;
  onShowChats: () => void;
}) {
  const store = useChatListStore();
  const { pins, settings, seen } = store;
  const now = useClock(settings.regroupIntervalSeconds * 1000);
  const [params, setParams] = useState(() => new URLSearchParams(window.location.search));
  const [menu, setMenu] = useState<{ entry: ChatMenuEntry; x: number; y: number } | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  const scroller = useRef<HTMLDivElement>(null);
  const query = params.get("q") ?? "";
  const hostId = params.get("host") ?? "";
  const agentParam = params.get("agent") ?? "";
  const agent = agentParam === "unknown" || CODING_AGENTS.some(item => item.agent === agentParam) ? agentParam : "";
  const statusParam = params.get("status") ?? "";
  const status = Object.hasOwn(statuses, statusParam) ? statusParam : "";
  const groupParam = params.get("group") ?? "";
  const group = Object.hasOwn(groups, groupParam) ? groupParam : "all";
  const sortParam = params.get("sort");
  const sort = sortParam === "name" || sortParam === "created" ? sortParam : "activity";
  const asking = useMemo(() => new Set(askingKey ? askingKey.split(",") : []), [askingKey]);
  const entries = workbench.recentChats;

  const { matches, counts } = useMemo(() => {
    const state = { pins, settings, seen, now, asking };
    const terms = query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
    const counts = { all: 0, pinned: 0, active: 0, earlier: 0, unread: 0 };
    const filtered = entries.filter(entry => {
      const { session, host } = entry;
      if (hostId && host.hostId !== hostId) return false;
      if (agent && (session.agent ?? "unknown") !== agent) return false;
      if (status && sessionStatus(entry, asking) !== status) return false;
      if (terms.length) {
        const text = [chatTitle(session), session.folderName, host.label, agentName(entry), session.sessionId].join(" ").toLocaleLowerCase();
        if (!terms.every(term => text.includes(term))) return false;
      }
      const section = groupOf(entry, state);
      const unread = seen.isUnseen(entry);
      counts.all++;
      counts[section]++;
      if (unread) counts.unread++;
      return group === "all" || section === group || (group === "unread" && unread);
    });
    // The workbench already orders the live list by latest activity.
    return { matches: sort === "activity" ? filtered : ordered(filtered, sort, pins), counts };
  }, [entries, query, hostId, agent, status, group, sort, pins, settings, seen, now, asking]);

  const pages = Math.max(1, Math.ceil(matches.length / pageSize));
  const page = Math.max(1, Math.min(pages, Math.floor(Number(params.get("page"))) || 1));
  const start = (page - 1) * pageSize;
  const rows = matches.slice(start, start + pageSize);
  const loading = workbench.hostsPhase === "loading";
  const filtered = Boolean(query || hostId || agent || status || group !== "all");

  useEffect(() => {
    const restore = () => setParams(new URLSearchParams(window.location.search));
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, []);

  useLayoutEffect(() => {
    if (scroller.current && !loading) scroller.current.scrollTop = window.history.state?.sessionsScroll ?? 0;
  }, [workbench.hostsPhase, params]);

  function update(key?: string, value?: string) {
    const next = new URLSearchParams(key ? params : undefined);
    next.delete("page");
    if (key && value) next.set(key, value);
    else if (key) next.delete(key);
    const search = next.toString();
    window.history.replaceState({ ...window.history.state, sessionsScroll: 0 }, "", sessionsPath(basePath) + (search ? "?" + search : ""));
    setParams(next);
  }

  return (
    <section className="sessions-page" aria-label="All sessions">
      <header className="sessions-heading">
        {!wide ? (
          <button className="plain-icon-button" aria-label="Chats menu" onClick={onShowChats}><Icon name="menu" size={20} /></button>
        ) : null}
        <h1>Sessions</h1>
        <span className="spacer" />
        {workbench.hostsPhase === "cached" ? <span role="status">Showing saved sessions</span> : null}
        <button className="plain-icon-button" aria-label="Close sessions" title="Back to chat" onClick={onClose}><Icon name="close" size={18} /></button>
      </header>
      <div className="sessions-controls">
        <label className="sessions-search">
          <Icon name="search" size={16} />
          <input type="search" aria-label="Search sessions" placeholder="Search sessions" value={query}
            autoCapitalize="off" spellCheck={false} onChange={event => update("q", event.target.value)} />
        </label>
        <select aria-label="Computer" value={hostId} onChange={event => update("host", event.target.value)}>
          <option value="">All computers</option>
          {workbench.hosts.map(host => <option key={host.hostId} value={host.hostId}>{host.label}</option>)}
          {hostId && !workbench.hosts.some(host => host.hostId === hostId) ? <option value={hostId}>Unavailable computer</option> : null}
        </select>
        <select aria-label="Agent" value={agent} onChange={event => update("agent", event.target.value)}>
          <option value="">All agents</option>
          {CODING_AGENTS.map(item => <option key={item.agent} value={item.agent}>{item.label}</option>)}
          <option value="unknown">Unknown</option>
        </select>
        <select aria-label="Status" value={status} onChange={event => update("status", event.target.value)}>
          <option value="">All statuses</option>
          {Object.entries(statuses).map(([id, title]) => <option key={id} value={id}>{title}</option>)}
        </select>
      </div>
      <div className="sessions-options">
        <div className="sessions-groups" role="group" aria-label="Session group">
          {Object.entries(groups).map(([id, title]) => (
            <button key={id} aria-pressed={id === group} onClick={() => update("group", id === "all" ? "" : id)}>
              {title} <span>{counts[id as keyof typeof counts]}</span>
            </button>
          ))}
        </div>
        <select aria-label="Sort sessions" value={sort} onChange={event => update("sort", event.target.value)}>
          {(["activity", "created", "name"] as const).map(order => <option key={order} value={order}>{rowOrderTitles[order]}</option>)}
        </select>
      </div>
      <div className="sessions-scroll" ref={scroller}>
        <div className="sessions-head sessions-columns" aria-hidden="true">
          <span>Session</span><span>Computer</span><span className="sessions-agent">Agent</span><span>Status</span><span>Updated</span>
        </div>
        {rows.map(entry => {
          const { host, session } = entry;
          const title = chatTitle(session);
          const pinned = pins.has(session.sessionId);
          const unread = seen.isUnseen(entry);
          const updated = lastActivity(session);
          const state = sessionStatus(entry, asking);
          return (
            <div className="sessions-row" key={chatKey(entry)}
              onContextMenu={event => { event.preventDefault(); setMenu({ entry, x: event.clientX, y: event.clientY }); }}>
              <a className="sessions-columns" href={routePath(basePath, host.hostId, { kind: "chat", sessionId: session.sessionId })}
                onClick={event => {
                  if (!followInApp(event.nativeEvent)) return;
                  event.preventDefault();
                  window.history.replaceState({ ...window.history.state, sessionsScroll: scroller.current?.scrollTop }, "");
                  onSelect(host.hostId, session.sessionId);
                }}>
                <span className="sessions-name">
                  {unread ? <i aria-label="Unread" /> : null}
                  <span className={unread ? "unseen" : ""} title={title}>
                    {pinned ? <Icon name="pinFill" size={13} /> : null}{title}
                  </span>
                  {session.folderName ? <small title={session.folderName}>{session.folderName}</small> : null}
                </span>
                <span className="sessions-host" title={host.label}>
                  <Icon name={hostIcon(host)} size={14} /><span>{host.label}</span>
                </span>
                <span className="sessions-agent">{agentName(entry)}</span>
                <span className="sessions-state" data-state={state}>{statuses[state]}</span>
                <span className="sessions-time" title={updated ? new Date(updated).toLocaleString() : undefined}>
                  {updated ? shortAge(updated, now) : "—"}
                </span>
              </a>
              <button className="plain-icon-button" aria-label={`Actions for ${title}`} aria-haspopup="menu" onClick={event => {
                const box = event.currentTarget.getBoundingClientRect();
                setMenu({ entry, x: box.left, y: box.bottom });
              }}><Icon name="more" size={16} /></button>
            </div>
          );
        })}
        {!rows.length ? (
          <div className="sessions-empty">
            {loading ? "Loading sessions…" : workbench.hostsPhase === "failed" ? workbench.failure : filtered ? "No matching sessions" : "No sessions yet"}
          </div>
        ) : null}
      </div>
      <footer className="sessions-pagination">
        <span role="status">{matches.length ? `${start + 1}–${start + rows.length} of ${matches.length}` : "0 sessions"}</span>
        {filtered ? <button className="link" onClick={() => update()}>Clear filters</button> : null}
        <span className="spacer" />
        <button className="plain-icon-button" aria-label="Previous page" disabled={page === 1}
          onClick={() => update("page", page === 2 ? "" : String(page - 1))}><Icon name="chevronLeft" size={16} /></button>
        <span>{page} / {pages}</span>
        <button className="plain-icon-button" aria-label="Next page" disabled={page === pages}
          onClick={() => update("page", String(page + 1))}><Icon name="chevronRight" size={16} /></button>
      </footer>
      {menu ? (
        <ChatRowMenu x={menu.x} y={menu.y} pinned={pins.has(menu.entry.session.sessionId)}
          onTogglePin={() => { store.togglePin(menu.entry.session.sessionId); closeMenu(); }}
          onAction={kind => { closeMenu(); onAction({ kind, entry: menu.entry }); }} onClose={closeMenu} />
      ) : null}
    </section>
  );
}
