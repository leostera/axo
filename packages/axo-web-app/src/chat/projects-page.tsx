import { useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import type { Project } from "@axo/protocol";
import { useClock } from "./chat-list.tsx";
import { Icon } from "./icons.tsx";
import { ProjectSettings } from "./project-settings.tsx";
import { ProjectCog, ProjectWorkspace, WorkspaceControls } from "./project-workspace.tsx";
import { ShowSidebar } from "./sidebar-toggle.tsx";
import { ProjectUsagePage } from "./project-usage.tsx";
import { projectSearch } from "./project-search.ts";
import { ProjectIcon } from "./project-icons.tsx";
import { ProjectLink, projectRef, useProjects } from "./projects.tsx";
import { followInApp, projectPath, type Directory } from "./route.ts";
import { SessionsPage, useListQuery, type SessionsPageProps } from "./sessions-page.tsx";
import { rowOrderTitles, sessionActivity } from "./sidebar.ts";
import { chatTitle, lastActivity, shortAge } from "./workbench.ts";

import "./projects-page.css";

function currentProjectView() {
  const params = new URLSearchParams(window.location.search);
  // Older session list links only contain a filter query.
  if (params.get("view") === "settings") return "settings";
  if (params.get("view") === "usage") return "usage";
  return window.location.search ? "sessions" : "coordinator";
}

export function ProjectsPage({ route, conversation, onLeaveCoordinator, ...props }: SessionsPageProps & {
  route: Extract<Directory, { kind: "projects" }>;
  conversation: ReactNode;
  onLeaveCoordinator: () => void;
}) {
  const projectId = route.id;
  const projects = useProjects();
  const project = projects.projects.find(item => item.id === projectId);
  const requested = currentProjectView();
  const view = project?.archived && requested === "coordinator" ? "sessions" : requested;
  const back = () => {
    if (window.history.state?.projectView) window.history.back();
    else projects.open(projectId);
  };
  const header = (
    <header className="sessions-heading projects-heading">
      <ShowSidebar />
      {!props.wide && (
        <button className="plain-icon-button" aria-label="Chats menu" onClick={props.onShowChats}><Icon name="menu" /></button>
      )}
      {project ? <>
        {project.archived ? <a href={projectPath(props.basePath)} className="projects-back" aria-label="All projects" onClick={event => {
          if (!followInApp(event.nativeEvent)) return;
          event.preventDefault();
          projects.open(null);
        }}><Icon name="chevronLeft" size={15} /><span>Projects</span></a>
          : <button className="plain-icon-button" aria-label="Back to project" onClick={back}><Icon name="chevronLeft" size={17} /></button>}
        <h1 title={project.name}><ProjectIcon project={project} size={17} /><span>{project.name}</span></h1>
        <span className="project-subpage">{view === "usage" ? "Usage" : "Sessions"}</span>
        <span className="spacer" />
        {view === "sessions" && <button className="plain-icon-button" title="Usage" aria-label="Usage"
          onClick={() => projects.open(project.id, "usage")}><Icon name="chart" size={17} /></button>}
        <ProjectCog project={project} />
      </> : <>
        <h1>Projects</h1>
        <span className="spacer" />
        {!projects.loaded && projects.projects.length > 0 && <span role="status">Showing saved projects</span>}
        {!projectId && projects.loaded && (
          <button className="pill-button primary" onClick={() => projects.create()} disabled={projects.pending}>
            <Icon name="plus" size={15} />New project
          </button>
        )}
        <button className="plain-icon-button" aria-label="Close projects" title="Close projects" onClick={props.onClose}>
          <Icon name="close" size={18} />
        </button>
      </>}
    </header>
  );
  const failure = projects.error && (
    <div className="projects-failure" role="alert">
      {projects.error} <button className="link" onClick={projects.refresh}>Try again</button>
    </div>
  );
  if (project && projects.loaded && view === "settings") {
    return <section className="sessions-page" aria-label="Project settings">
      <ProjectSettings project={project} onClose={back} />
    </section>;
  }
  if (project && projects.loaded && view === "usage") {
    return <section className="sessions-page" aria-label="Project usage">
      {header}
      {failure}
      <ProjectUsagePage {...props} project={project} />
    </section>;
  }
  if (project && projects.loaded && view === "sessions") {
    return <SessionsPage {...props} key={project.id} project={project}
      header={<>{header}{failure}<ProjectActions project={project} /></>} />;
  }
  if (project && view === "coordinator") {
    return <section className="project-home" aria-label="Project coordinator">
      {failure}
      <CoordinatorHome {...props} project={project} onLeave={onLeaveCoordinator}>
        {conversation}
      </CoordinatorHome>
    </section>;
  }
  return (
    <section className="sessions-page" aria-label="Projects">
      {header}
      {failure}
      {!projects.loaded && (!projects.projects.length || projectId) ? !failure && <div className="sessions-empty" role="status">Loading projects…</div>
        : projectId ? <div className="sessions-empty">Project unavailable. <button className="link" onClick={() => projects.open(null)}>View all projects</button></div>
        : <ProjectList {...props} />}
    </section>
  );
}

function CoordinatorHome({ project, children, onLeave, ...props }: SessionsPageProps & {
  project: Project; children: ReactNode; onLeave: () => void;
}) {
  const projects = useProjects();
  const { workbench } = props;
  const lead = project.coordinator;
  const { selection, openHostId, hostsPhase, isSending } = workbench;
  const coordinator = lead && workbench.recentChats.find(({ host, session }) =>
    host.hostId === lead.hostId && session.sessionId === lead.sessionId);
  const ready = projects.loaded && hostsPhase === "loaded";
  const selected = lead
    ? openHostId === lead.hostId && selection?.kind === "chat" && selection.sessionId === lead.sessionId
    : selection?.kind === "new" && selection.coordinator && selection.projectId === project.id;
  const destination = lead ? lead.hostId + "/" + lead.sessionId : project.id;
  const opened = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!ready || isSending || selection !== workbench.selection || (lead && !coordinator)) return;
    // An explicit fork follows its own chat. A new project revision can instead
    // transfer ownership to a replacement session after an edit or backtrack.
    if (!selected && opened.current === destination && selection?.kind === "chat") {
      onLeave();
      return;
    }
    if (selected) { opened.current = destination; return; }
    if (lead) workbench.selectChat(lead.hostId, lead.sessionId);
    else workbench.newChat(null, project.id, true);
  }, [ready, isSending, lead, coordinator, selected, destination, project.id, workbench, onLeave, selection]);

  return <ProjectWorkspace {...props} project={project}>
    {selected && projects.loaded ? children : <>
      <header className="layer-bar top">
        <ShowSidebar />
        {!props.wide && <button className="plain-icon-button" aria-label="Chats menu" onClick={props.onShowChats}><Icon name="menu" /></button>}
        <ProjectLink className="conversation-project" project={project} />
        <h1 className="conversation-title">Coordinator</h1>
        <WorkspaceControls />
      </header>
      <div className="sessions-empty" role="status">
        {hostsPhase === "failed" ? workbench.failure : ready && lead && !coordinator && !isSending
          ? "The coordinator isn’t in this machine’s session list. Check its connection in Settings."
          : "Opening coordinator…"}
      </div>
    </>}
  </ProjectWorkspace>;
}

function ProjectActions({ project }: { project: Project }) {
  const projects = useProjects();
  return (
    <div className="project-actions">
      <div>
        {project.archived ? <span>Archived</span> : <>
          <button className="pill-button primary" onClick={() => projects.start(project)} disabled={!projects.loaded || projects.pending}>
            <Icon name="compose" size={15} />New session
          </button>
          <button className="pill-button" onClick={() => projects.add(project)} disabled={!projects.loaded || projects.pending}>
            <Icon name="plus" size={15} />Add sessions
          </button>
        </>}
      </div>
      {project.instructions && (
        <details>
          <summary>Project instructions</summary>
          <p>{project.instructions}</p>
        </details>
      )}
    </div>
  );
}

const groups = { active: "Active", pinned: "Pinned", archived: "Archived" };

function ProjectList({ workbench, asking, working, basePath }: SessionsPageProps) {
  const projects = useProjects();
  const entries = workbench.recentChats;
  const now = useClock(30_000);
  const { params, update, scroller, rememberScroll, paginate } = useListQuery(projectPath(basePath), workbench.hostsPhase === "loading");
  const query = params.get("q") ?? "";
  const group = params.get("group") === "archived" ? "archived" : params.get("group") === "pinned" ? "pinned" : "active";
  const sort = params.get("sort") === "name" ? "name" : "activity";

  const { counts, matches } = useMemo(() => {
    // Count only sessions reachable in the project view. A host may be offline, or a session archived.
    const stats = new Map<string, { sessions: number; working: number; needsYou: number; latest: string; updated: number }>();
    for (const entry of entries) {
      const project = projects.of(projectRef(entry));
      if (!project) continue;
      let totals = stats.get(project.id);
      if (!totals) {
        totals = { sessions: 0, working: 0, needsYou: 0, latest: chatTitle(entry.session), updated: lastActivity(entry.session) };
        stats.set(project.id, totals);
      }
      const activity = sessionActivity(entry, asking, working);
      totals.sessions++;
      if (activity.working) totals.working++;
      if (activity.status === "needsAttention") totals.needsYou++;
    }
    const counts = { active: 0, pinned: 0, archived: 0 };
    const search = projectSearch(query);
    const matches = projects.projects.filter(project => {
      if (!search.matches(project) || !search.terms.every(term => project.name.toLocaleLowerCase().includes(term))) return false;
      if (project.archived) counts.archived++;
      else {
        counts.active++;
        if (project.pinned) counts.pinned++;
      }
      return group === "archived" ? project.archived : !project.archived && (group === "active" || project.pinned);
    }).map(project => ({ project, totals: stats.get(project.id) }));
    matches.sort((a, b) => {
      const age = (b.totals?.updated ?? 0) - (a.totals?.updated ?? 0);
      return sort === "activity" && age ? age : a.project.name.localeCompare(b.project.name);
    });
    return { counts, matches };
  }, [projects.projects, projects.of, entries, asking, working, query, group, sort]);

  const { rows, pagination } = paginate(matches, !!query || group !== "active", "projects");
  return (
    <>
      <div className="sessions-controls projects-controls">
        <label className="sessions-search">
          <Icon name="search" size={16} />
          <input type="search" aria-label="Search projects" placeholder="Search projects" autoCapitalize="off" spellCheck={false}
            value={query} onChange={event => update("q", event.target.value)} />
        </label>
        <select aria-label="Sort projects" value={sort} onChange={event => update("sort", event.target.value)}>
          <option value="activity">{rowOrderTitles.activity}</option>
          <option value="name">{rowOrderTitles.name}</option>
        </select>
      </div>
      <div className="sessions-options">
        <div className="sessions-groups" role="group" aria-label="Project group">
          {Object.entries(groups).map(([id, name]) => (
            <button key={id} aria-pressed={group === id} onClick={() => update("group", id === "active" ? "" : id)}>
              {name} <span>{counts[id as keyof typeof counts]}</span>
            </button>
          ))}
        </div>
      </div>
      <div className="sessions-scroll" ref={scroller}>
        <div className="sessions-head projects-columns" aria-hidden="true">
          <span>Project</span><span>Latest session</span><span>Sessions</span><span>Working</span><span>Needs you</span><span>Updated</span>
        </div>
        {rows.map(({ project, totals }) => {
          const pin = (project.pinned ? "Unpin " : "Pin ") + project.name;
          const updated = totals?.updated;
          const count = totals?.sessions ?? 0;
          return (
            <div className="sessions-row projects-row" key={project.id}>
              <a className="projects-columns" href={projectPath(basePath, project.id)} aria-label={project.name}
                aria-description={`${count} sessions, ${totals?.working ?? 0} working, ${totals?.needsYou ?? 0} awaiting input`} onClick={event => {
                if (!followInApp(event.nativeEvent)) return;
                event.preventDefault();
                rememberScroll();
                projects.open(project.id);
              }}>
                <span className="projects-name"><ProjectIcon project={project} size={17} /><span title={project.name}>{project.name}</span></span>
                <span className="projects-latest" title={totals?.latest}>{totals?.latest || "—"}</span>
                <span className="projects-stats">
                  <span className="projects-count">{count}<span> {count === 1 ? "session" : "sessions"}</span></span>
                  <span className="projects-working" data-active={!!totals?.working}>{totals?.working || "—"}<span> working</span></span>
                  <span className="projects-needs" data-active={!!totals?.needsYou}>{totals?.needsYou || "—"}<span> {totals?.needsYou === 1 ? "needs" : "need"} you</span></span>
                </span>
                <span className="sessions-time" title={updated ? new Date(updated).toLocaleString() : undefined}>
                  {updated ? shortAge(updated, now) : "—"}
                </span>
              </a>
              {!project.archived && <button className="plain-icon-button" aria-label={pin} title={pin} disabled={!projects.loaded || projects.pending}
                onClick={() => projects.pin(project)}><Icon name={project.pinned ? "pinFill" : "pin"} size={15} /></button>}
            </div>
          );
        })}
        {!rows.length && (
          <div className="sessions-empty">
            {query ? "No matching projects" : group === "archived" ? "No archived projects" : group === "pinned" ? "No pinned projects"
              : "Create a project to group sessions across computers."}
          </div>
        )}
      </div>
      {pagination}
    </>
  );
}
