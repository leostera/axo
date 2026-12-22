import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Project } from "@axo/protocol";
import { ChatActionsButton, SessionMarker, useChatListStore, useChatRowMenu, useClock } from "./chat-list.tsx";
import { Icon } from "./icons.tsx";
import { useComposerFocus } from "./composer-focus.tsx";
import { SessionDetails } from "./session-details.tsx";
import { SessionIcon } from "./session-icon.tsx";
import { projectSearch } from "./project-search.ts";
import { projectRef, useProjects } from "./projects.tsx";
import type { SessionsPageProps } from "./sessions-page.tsx";
import { compareChatTitles, sessionActivity, sessionStatusNames } from "./sidebar.ts";
import { agentLabel, chatKey, chatTitle, sessionDuration, workspaceGroupRank, type ChatMenuEntry } from "./workbench.ts";
import "./project-workspace.css";

export function ProjectCog({ project }: { project: Project }) {
  const projects = useProjects();
  return <button className="plain-icon-button" aria-label="Project settings" title="Project settings"
    onClick={() => projects.open(project.id, "settings")}><Icon name="gear" size={18} /></button>;
}

const WorkspaceContext = createContext<{ project: Project; show: () => void } | null>(null);

export function WorkspaceControls() {
  const workspace = useContext(WorkspaceContext);
  if (!workspace) return null;
  return <div className="workspace-compact">
    <button className="plain-icon-button right-panel-icon" aria-label="Open workspace" title="Open workspace"
      onClick={workspace.show}><Icon name="sidebar" size={18} /></button>
    <ProjectCog project={workspace.project} />
  </div>;
}

type WorkspaceProps = Pick<SessionsPageProps, "workbench" | "asking" | "working" | "onSelect" | "onAction">;
const defaultWidth = 43;

/** A project owns its workspace even when a member is opened from a normal session link. */
export function ProjectWorkspace({ project, children, ...props }: WorkspaceProps & { project?: Project; children: ReactNode }) {
  const projects = useProjects();
  const { selection, openHostId } = props.workbench;
  const owner = project ?? (selection?.kind === "chat" && openHostId
    ? projects.of({ hostId: openHostId, sessionId: selection.sessionId })
    : selection?.kind === "new" ? projects.projects.find(item => item.id === selection.projectId) : undefined);
  if (!owner || owner.archived) return children;
  return <SplitWorkspace key={owner.id} {...props} project={owner}>{children}</SplitWorkspace>;
}

function SplitWorkspace({ project, children, workbench, asking, working, onSelect, onAction }: WorkspaceProps & {
  project: Project; children: ReactNode;
}) {
  const projects = useProjects();
  const { selection, openHostId, recentChats } = workbench;
  const members = useMemo(() => recentChats.filter(entry => projects.of(projectRef(entry))?.id === project.id),
    [recentChats, projects.of, project.id]);
  const { request: focusComposer } = useComposerFocus();
  const [width, setWidth] = useState(defaultWidth);
  const [compact, setCompact] = useState(false);
  const [mode, setMode] = useState<"auto" | "closed" | "full">("auto");
  const container = useRef<HTMLDivElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const split = !compact && mode === "auto";
  const shown = split || mode === "full";
  const active = selection?.kind === "chat" ? openHostId + "/" + selection.sessionId : null;
  const resize = (percent: number) => setWidth(Math.max(32, Math.min(60, Math.round(percent))));

  useLayoutEffect(() => {
    const element = container.current!;
    const measure = () => {
      const narrow = element.clientWidth < 766;
      setCompact(narrow);
      if (!narrow) setMode(current => current === "full" ? "auto" : current);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    setMode(current => current === "full" ? "auto" : current);
  }, [active, openHostId]);
  useLayoutEffect(() => {
    if (mode === "full") close.current?.focus({ preventScroll: true });
  }, [mode]);
  const dismiss = () => {
    setMode(compact ? "auto" : "closed");
    focusComposer();
  };
  return <WorkspaceContext.Provider value={shown ? null : { project, show: () => {
    setMode(compact ? "full" : "auto");
  } }}>
    <div className="project-workspace" ref={container}>
      <div className="workspace-chat" inert={shown && !split}>{children}</div>
      {split && <div className="workspace-resize" tabIndex={0} role="separator" aria-orientation="vertical"
        aria-label="Resize workspace" aria-valuenow={width} aria-valuemin={32} aria-valuemax={60}
        onDoubleClick={() => resize(defaultWidth)}
        onKeyDown={event => {
          if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
          event.preventDefault();
          resize(width + (event.key === "ArrowLeft" ? 2 : -2));
        }}
        onPointerDown={event => event.currentTarget.setPointerCapture(event.pointerId)}
        onPointerMove={event => {
          if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
          const rect = container.current!.getBoundingClientRect();
          resize((rect.right - event.clientX) * 100 / rect.width);
        }} />}
      {shown && <aside className="project-rail" aria-label="Workspace" style={{ width: split ? width + "%" : "100%" }}
        onKeyDown={event => {
          if (event.key !== "Escape" || event.defaultPrevented || (event.target as Element).closest('[role="menu"]')) return;
          if (!split) dismiss();
        }}>
        <header className="layer-bar top">
          <button className="workspace-title" onClick={() => projects.open(project.id, "sessions")} title="View all sessions">
            <Icon name="sessions" size={17} />Sessions <span>{project.sessions.length}</span><Icon name="chevronRight" size={13} />
          </button>
          <span className="spacer" />
          <button className="plain-icon-button" title="Add sessions" aria-label="Add sessions"
            disabled={!projects.loaded || projects.pending} onClick={() => projects.add(project)}><Icon name="plus" size={17} /></button>
          <button className="plain-icon-button" title="New session" aria-label="New session"
            disabled={!projects.loaded || projects.pending} onClick={() => { setMode("auto"); projects.start(project); }}><Icon name="compose" size={16} /></button>
          <button className="plain-icon-button" title="Usage" aria-label="Usage"
            onClick={() => projects.open(project.id, "usage")}><Icon name="chart" size={17} /></button>
          <button className="plain-icon-button right-panel-icon" ref={close} onClick={dismiss}
            title="Close workspace" aria-label="Close workspace"><Icon name={compact ? "close" : "sidebar"} size={17} /></button>
          <ProjectCog project={project} />
        </header>
        <WorkspaceSessions {...{ project, members, workbench, asking, working, onAction, active, onSelect }}
          onClose={() => setMode("auto")} />
      </aside>}
    </div>
  </WorkspaceContext.Provider>;
}

const groups = ["Needs you", "Working", "Idle"] as const;
type Group = typeof groups[number];
function groupFor(status: keyof typeof sessionStatusNames): Group {
  return groups[workspaceGroupRank(status)];
}

function WorkspaceSessions({ project, members, workbench, asking, working, onSelect, onAction, active, onClose }:
  WorkspaceProps & { project: Project; members: ChatMenuEntry[]; active: string | null; onClose: () => void }) {
  const projects = useProjects();
  const { seen } = useChatListStore();
  const { menu, showMenu } = useChatRowMenu(onAction);
  const now = useClock(30_000);
  const [query, setQuery] = useState("");
  const { coordinator } = project;
  const lead = coordinator && members.find(({ host, session }) =>
    host.hostId === coordinator.hostId && session.sessionId === coordinator.sessionId);
  const grouped = useMemo(() => {
    const search = projectSearch(query);
    const result = new Map<Group, ChatMenuEntry[]>(groups.map(group => [group, []]));
    if (!search.matches(project)) return result;
    for (const entry of members) {
      const group = groupFor(sessionActivity(entry, asking, working).status);
      if (search.terms.length) {
        const { host, session } = entry;
        const text = [chatTitle(session), session.folderName, host.label, session.agent, group, entry === lead ? "coordinator" : ""].join(" ").toLowerCase();
        if (!search.terms.every(term => text.includes(term))) continue;
      }
      result.get(group)!.push(entry);
    }
    result.get("Working")!.sort(compareChatTitles);
    return result;
  }, [members, lead, project, asking, working, query]);
  const matchCount = [...grouped.values()].reduce((count, rows) => count + rows.length, 0);
  const openList = () => projects.open(project.id, "sessions");
  const open = (entry: ChatMenuEntry) => {
    onClose();
    if (entry === lead) projects.open(project.id);
    else if (chatKey(entry) !== active) onSelect(entry.host.hostId, entry.session.sessionId);
  };
  return <>
    <div className="workspace-tools">
      <label className="workspace-search">
        <Icon name="search" size={15} />
        <input value={query} type="search" placeholder="Search sessions" aria-label="Search workspace sessions"
          onChange={event => setQuery(event.target.value)}
          onKeyDown={event => {
            if (event.key === "Escape" && query) { event.stopPropagation(); setQuery(""); }
            if (event.key === "Enter") {
              const first = [...grouped.values()].find(rows => rows.length)?.[0];
              if (first) open(first);
            }
          }} />
      </label>
    </div>
    <div className="workspace-sessions">
      {!coordinator && !query && <button className="workspace-lead" aria-current={workbench.selection?.kind === "new" && workbench.selection.coordinator || undefined}
        onClick={() => { onClose(); projects.open(project.id); }}>
        <Icon name="orbit" size={16} />Coordinator
      </button>}
      {groups.map(group => {
        const all = grouped.get(group)!;
        if (!all.length) return null;
        const rows = all.slice(0, 50);
        const current = all.find(entry => chatKey(entry) === active);
        if (current && !rows.includes(current)) {
          rows.pop();
          rows.unshift(current);
          if (group === "Working") rows.sort(compareChatTitles);
        }
        return <details open key={group + (query ? "-matched" : "")}>
          <summary>{group} · {all.length} <Icon name="chevronDown" size={13} /></summary>
          {rows.map(entry => {
            const { session, host } = entry;
            const title = chatTitle(session);
            const selected = chatKey(entry) === active;
            const activity = sessionActivity(entry, asking, working);
            const status = activity.status;
            const duration = sessionDuration(session, activity, now);
            const subtitle = [entry === lead && "Coordinator", session.agent && agentLabel(session.agent),
              host.label, (status === "offline" || status === "unavailable") && sessionStatusNames[status], session.folderName].filter(Boolean).join(" · ");
            return <div className="project-member-row" key={chatKey(entry)}
              onContextMenu={event => { event.preventDefault(); showMenu(entry, event.clientX, event.clientY); }}>
              <button className="project-member" title={title} aria-current={selected || undefined}
                onClick={() => open(entry)}>
                <SessionIcon session={session} />
                <span className="project-member-copy">{title}<SessionDetails session={session} wrap /><small title={subtitle}>{subtitle}</small></span>
                <span className="project-member-meta">
                  {duration.label ? (
                    <time dateTime={new Date(duration.since).toISOString()} title={duration.title}>{duration.label}</time>
                  ) : null}
                  <span className="project-member-marker">
                    <SessionMarker activity={activity} unread={seen.isUnseen(entry)} durationTitle={duration.title}
                      fallback={<span className="workspace-idle" />} />
                  </span>
                </span>
              </button>
              <ChatActionsButton entry={entry} showMenu={showMenu} />
            </div>;
          })}
        </details>;
      })}
      {matchCount === 0 && projects.loaded && workbench.hostsPhase === "loaded" && <p>{query
        ? "No matching sessions" : "Start a session or add one to this project."}</p>}
      {[...grouped.values()].some(rows => rows.length > 50) && <button className="link" onClick={openList}>Show all {project.sessions.length} sessions <Icon name="chevronRight" size={13} /></button>}
    </div>
    {menu}
  </>;
}
