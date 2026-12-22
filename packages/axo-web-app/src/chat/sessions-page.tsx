import type { Project } from "@axo/protocol";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChatActionsButton, SessionMarker, useChatListStore, useChatRowMenu, useClock, type ChatRowAction } from "./chat-list.tsx";
import { BrandIcon } from "./brand-icon.tsx";
import { SessionIcon } from "./session-icon.tsx";
import { hostIcon } from "./host-model.ts";
import { Icon } from "./icons.tsx";
import { SessionDetails } from "./session-details.tsx";
import { projectSearch } from "./project-search.ts";
import { projectRef, useProjects } from "./projects.tsx";
import { followInApp, projectPath, routePath, sessionsPath } from "./route.ts";
import { ShowSidebar } from "./sidebar-toggle.tsx";
import { groupOf, groupTitles, ordered, rowOrderTitles, sessionActivity, sessionStatusNames, workingFirst } from "./sidebar.ts";
import { agentLabel, chatKey, chatTitle, CODING_AGENTS, sessionDuration, type ChatMenuEntry, type ChatWorkbench } from "./workbench.ts";

import "./sessions-page.css";

const pageSize = 50;
const groups = { all: "All", ...groupTitles, unread: "Unread" };

export interface SessionsPageProps {
  workbench: ChatWorkbench;
  basePath: string;
  asking: ReadonlySet<string>;
  working?: ReadonlySet<string>;
  wide: boolean;
  onSelect: (hostId: string, sessionId: string) => void;
  onAction: (action: ChatRowAction) => void;
  onClose: () => void;
  onShowChats: () => void;
}

/** The URL holds list state, so opening a session or project and going Back restores the results. */
export function useListQuery(path: string, loading: boolean, projectSessions = false) {
  const [params, setParams] = useState(() => new URLSearchParams(window.location.search));
  const scroller = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const restore = () => setParams(new URLSearchParams(window.location.search));
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, []);

  useLayoutEffect(() => {
    if (scroller.current && !loading) scroller.current.scrollTop = window.history.state?.sessionsScroll ?? 0;
  }, [loading, params]);

  function rememberScroll() {
    window.history.replaceState({ ...window.history.state, sessionsScroll: scroller.current?.scrollTop }, "");
  }

  function update(key?: string, value?: string) {
    const next = new URLSearchParams(key ? params : undefined);
    next.delete("page");
    if (key && value) next.set(key, value);
    else if (key) next.delete(key);
    if (projectSessions) next.set("view", "sessions");
    const search = next.toString();
    window.history.replaceState({ ...window.history.state, sessionsScroll: 0 }, "", path + (search ? "?" + search : ""));
    setParams(next);
  }

  function paginate<T>(matches: T[], filtered: boolean, noun: string) {
    const pages = Math.max(1, Math.ceil(matches.length / pageSize));
    const page = Math.max(1, Math.min(pages, Math.floor(Number(params.get("page"))) || 1));
    const start = (page - 1) * pageSize;
    const rows = matches.slice(start, start + pageSize);
    const pagination = (
      <footer className="sessions-pagination">
        <span role="status">{matches.length ? `${start + 1}–${start + rows.length} of ${matches.length}` : `0 ${noun}`}</span>
        {filtered ? <button className="link" onClick={() => update()}>Clear filters</button> : null}
        <span className="spacer" />
        <button className="plain-icon-button" aria-label="Previous page" disabled={page === 1}
          onClick={() => update("page", page === 2 ? "" : String(page - 1))}><Icon name="chevronLeft" size={16} /></button>
        <span>{page} / {pages}</span>
        <button className="plain-icon-button" aria-label="Next page" disabled={page === pages}
          onClick={() => update("page", String(page + 1))}><Icon name="chevronRight" size={16} /></button>
      </footer>
    );
    return { rows, pagination };
  }

  return { params, update, scroller, rememberScroll, paginate };
}

export function SessionsPage({ workbench, basePath, asking, working, wide, onSelect, onAction, onClose, onShowChats, project, header }:
  SessionsPageProps & { project?: Project; header?: ReactNode }) {
  const store = useChatListStore();
  const { pins, settings, seen } = store;
  const now = useClock(Math.min(settings.regroupIntervalSeconds, 30) * 1000);
  const projects = useProjects();
  const loading = workbench.hostsPhase === "loading";
  const path = project ? projectPath(basePath, project.id) : sessionsPath(basePath);
  const { params, update, scroller, rememberScroll, paginate } = useListQuery(path, loading, !!project);
  const [selection, setSelection] = useState<Set<string> | null>(null);
  const { menu, showMenu } = useChatRowMenu(onAction);
  const query = params.get("q") ?? "";
  const search = useMemo(() => projectSearch(query), [query]);
  const projectId = project?.id || params.get("project") || (search.scoped ? "all" : "none");
  const waitingForProjects = !projects.loaded && (search.scoped || (projectId !== "all" && (projectId !== "none" || !projects.filed)));
  const projectOptions = useMemo(() => [...projects.projects].sort((a, b) => a.name.localeCompare(b.name)), [projects.projects]);
  const hostId = params.get("host") ?? "";
  const agentParam = params.get("agent") ?? "";
  const agent = agentParam === "unknown" || CODING_AGENTS.some(item => item.agent === agentParam) ? agentParam : "";
  const statusParam = params.get("status") ?? "";
  const status = Object.hasOwn(sessionStatusNames, statusParam) ? statusParam : "";
  const groupParam = params.get("group") ?? "";
  const group = Object.hasOwn(groups, groupParam) ? groupParam : "all";
  const sortParam = params.get("sort");
  const sort = sortParam === "name" || sortParam === "created" || sortParam === "activity" ? sortParam : "default";
  const sortTitle = sort === "default" ? "Working A–Z, then latest" : rowOrderTitles[sort];
  const entries = workbench.recentChats;

  const { matches, counts } = useMemo(() => {
    const state = { pins, settings, seen, now, asking, working };
    const counts = { all: 0, pinned: 0, active: 0, earlier: 0, unread: 0 };
    // An unknown membership doesn't mean the session has no project.
    if (waitingForProjects) return { matches: [], counts };
    const filtered = entries.filter(entry => {
      const { session, host } = entry;
      const assigned = projects.of(projectRef(entry));
      if (projectId === "none" ? projects.filed?.has(chatKey(entry)) : projectId !== "all" && assigned?.id !== projectId) return false;
      if (!search.matches(assigned)) return false;
      if (hostId && host.hostId !== hostId) return false;
      if (agent && (session.agent ?? "unknown") !== agent) return false;
      if (status) {
        const activity = sessionActivity(entry, asking, working);
        if (status === "working" ? !activity.working : activity.status !== status) return false;
      }
      if (search.terms.length) {
        const text = [chatTitle(session), assigned?.name, session.folderName, host.label, agentLabel(session.agent), session.sessionId].join(" ").toLocaleLowerCase();
        if (!search.terms.every(term => text.includes(term))) return false;
      }
      const section = groupOf(entry, state);
      const unread = seen.isUnseen(entry);
      counts.all++;
      counts[section]++;
      if (unread) counts.unread++;
      return group === "all" || section === group || (group === "unread" && unread);
    });
    // An explicit dropdown choice wins over the stable working-first default.
    return { matches: sort === "default" ? workingFirst(filtered, asking, working) : ordered(filtered, sort, pins), counts };
  }, [entries, search, projects.of, projects.filed, projectId, waitingForProjects, hostId, agent, status, group, sort, pins, settings, seen, now, asking, working]);

  const filtered = Boolean(query || (!project && projectId !== "none") || hostId || agent || status || group !== "all");
  const { rows, pagination } = paginate(matches, filtered, "sessions");
  // Only real, still-listed sessions can move. Selection follows their identities across pages and live reordering.
  const selected = selection ? matches.filter(entry => selection.has(chatKey(entry))) : [];
  const selectedHere = rows.filter(entry => selection?.has(chatKey(entry))).length;
  function select(items: ChatMenuEntry[], checked: boolean) {
    const next = new Set(selection);
    for (const item of items) {
      if (checked) next.add(chatKey(item));
      else next.delete(chatKey(item));
    }
    setSelection(next);
  }

  return (
    <section className="sessions-page" aria-label={project ? "Project sessions" : "All sessions"}>
      {header ?? <header className="sessions-heading">
        <ShowSidebar />
        {!wide ? (
          <button className="plain-icon-button" aria-label="Chats menu" onClick={onShowChats}><Icon name="menu" size={20} /></button>
        ) : null}
        <h1>Sessions</h1>
        <span className="spacer" />
        {workbench.hostsPhase === "cached" ? <span role="status">Showing saved sessions</span> : null}
        <button className="plain-icon-button" aria-label="Close sessions" title="Back to chat" onClick={onClose}><Icon name="close" size={18} /></button>
      </header>}
      <div className="sessions-controls">
        <div className="sessions-search-tools">
          <label className="sessions-search">
            <Icon name="search" size={16} />
            <input type="search" aria-label="Search sessions" placeholder="Search sessions" value={query}
              autoCapitalize="off" spellCheck={false} onChange={event => update("q", event.target.value)} />
          </label>
          {projects.loaded && (
            <button className="plain-icon-button" title="Select sessions" aria-label="Select sessions"
              aria-pressed={!!selection} onClick={() => setSelection(selection ? null : new Set())}>
              <Icon name="checklist" size={17} />
            </button>
          )}
        </div>
        {!project && (
          <select className="sessions-project-filter" aria-label="Project" value={projectId} onChange={event =>
            update("project", event.target.value === "none" && !search.scoped ? "" : event.target.value)}>
            <option value="none">No project</option>
            <option value="all">All sessions</option>
            {projectOptions.map(item => <option key={item.id} value={item.id}>{item.name}{item.archived ? " (archived)" : ""}</option>)}
            {projectId !== "all" && projectId !== "none" && !projectOptions.some(item => item.id === projectId)
              ? <option value={projectId}>Unavailable project</option> : null}
          </select>
        )}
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
          {Object.entries(sessionStatusNames).map(([id, title]) => <option key={id} value={id}>{title}</option>)}
        </select>
      </div>
      {selection ? (
        <div className="sessions-selection">
          <input type="checkbox" aria-label="Select page" title="Select page" disabled={!rows.length}
            checked={rows.length > 0 && selectedHere === rows.length}
            ref={box => { if (box) box.indeterminate = selectedHere > 0 && selectedHere < rows.length; }}
            onChange={event => select(rows, event.target.checked)} />
          <span role="status">{selected.length} selected</span>
          <span className="spacer" />
          <button className="link" disabled={!selected.length || projects.pending} onClick={() => {
            projects.move(selected.map(projectRef));
            setSelection(null);
          }}>Move to project</button>
          <button className="plain-icon-button" aria-label="Cancel selection" onClick={() => setSelection(null)}><Icon name="close" size={16} /></button>
        </div>
      ) : <div className="sessions-options">
        <div className="sessions-groups" role="group" aria-label="Session group">
          {Object.entries(groups).map(([id, title]) => (
            <button key={id} aria-pressed={id === group} onClick={() => update("group", id === "all" ? "" : id)}>
              {title} <span>{counts[id as keyof typeof counts]}</span>
            </button>
          ))}
        </div>
        <label className="sessions-sort" title={sortTitle}>
          <Icon name="arrowDown" size={16} />
          <select aria-label="Sort sessions" value={sort} onChange={event => update("sort", event.target.value === "default" ? "" : event.target.value)}>
            <option value="default">Working A–Z, then latest</option>
            {(["activity", "created", "name"] as const).map(order => <option key={order} value={order}>{rowOrderTitles[order]}</option>)}
          </select>
        </label>
      </div>}
      <div className="sessions-scroll" ref={scroller}>
        <div className={selection ? "sessions-head sessions-columns selecting" : "sessions-head sessions-columns"} aria-hidden="true">
          <span>Session</span><span>Computer</span><span className="sessions-agent">Agent</span><span>Status</span><span>Updated</span>
        </div>
        {rows.map(entry => {
          const { host, session } = entry;
          const title = chatTitle(session);
          const pinned = pins.has(session.sessionId);
          const unread = seen.isUnseen(entry);
          const activity = sessionActivity(entry, asking, working);
          const duration = sessionDuration(session, activity, now);
          const assigned = project ? undefined : projects.of(projectRef(entry));
          const lead = (project ?? assigned)?.coordinator;
          const coordinator = lead?.hostId === host.hostId && lead.sessionId === session.sessionId;
          const subtitle = [coordinator && "Coordinator", assigned?.name, session.folderName].filter(Boolean).join(" · ");
          const checked = selection?.has(chatKey(entry));
          return (
            <div className="sessions-row" key={chatKey(entry)} data-selected={checked}
              onContextMenu={event => { event.preventDefault(); showMenu(entry, event.clientX, event.clientY); }}>
              {selection && <input type="checkbox" aria-label={`Select ${title}`} checked={checked}
                onChange={event => select([entry], event.target.checked)} />}
              <a className="sessions-columns" href={routePath(basePath, host.hostId, { kind: "chat", sessionId: session.sessionId })}
                onClick={event => {
                  if (!followInApp(event.nativeEvent)) return;
                  event.preventDefault();
                  if (selection) return select([entry], !checked);
                  rememberScroll();
                  onSelect(host.hostId, session.sessionId);
                }}>
                <span className="sessions-name">
                  <SessionIcon session={session} />
                  <span className="sessions-name-copy">
                    <span className={unread ? "unseen" : ""} title={title}>{title}</span>
                    <SessionDetails session={session} wrap />
                    {subtitle && <small title={subtitle} className={assigned || coordinator ? "sessions-project" : undefined}>{subtitle}</small>}
                  </span>
                </span>
                <span className="sessions-host" title={host.label}>
                  <Icon name={hostIcon(host)} size={14} /><span>{host.label}</span>
                </span>
                <span className="sessions-agent" title={agentLabel(session.agent)}>
                  {session.agent ? <BrandIcon name={session.agent} size={15} /> : null}
                  <span>{agentLabel(session.agent)}</span>
                </span>
                <span className="sessions-state">{sessionStatusNames[activity.status]}</span>
                <span className="sessions-time" title={duration.title || undefined}>
                  <span>{duration.label || "—"}</span>
                  <span className="sessions-marker">
                    <SessionMarker activity={activity} unread={unread} durationTitle={duration.title}
                      fallback={pinned ? <span role="img" aria-label="Pinned"><Icon name="pinFill" size={13} /></span> : null} />
                  </span>
                </span>
              </a>
              <ChatActionsButton entry={entry} showMenu={showMenu} />
            </div>
          );
        })}
        {!rows.length ? (
          <div className="sessions-empty">
            {loading ? "Loading sessions…" : workbench.hostsPhase === "failed" ? workbench.failure
              : waitingForProjects ? projects.error ?? "Loading projects…" : filtered ? "No matching sessions" : "No sessions yet"}
            {waitingForProjects && projects.error && <> <button className="link" onClick={projects.refresh}>Try again</button></>}
          </div>
        ) : null}
      </div>
      {pagination}
      {menu}
    </section>
  );
}
