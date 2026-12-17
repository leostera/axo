import { useMemo } from "react";
import type { Project } from "@axo/protocol";
import { useClock } from "./chat-list.tsx";
import { Icon } from "./icons.tsx";
import { projectSearch } from "./project-search.ts";
import { ProjectIcon, projectRef, useProjects } from "./projects.tsx";
import { followInApp, projectPath } from "./route.ts";
import { SessionsPage, useListQuery, type SessionsPageProps } from "./sessions-page.tsx";
import { rowOrderTitles, sessionActivity } from "./sidebar.ts";
import { chatTitle, lastActivity, shortAge } from "./workbench.ts";

import "./projects-page.css";

export function ProjectsPage({ projectId, ...props }: SessionsPageProps & { projectId: string | null }) {
  const projects = useProjects();
  const project = projects.projects.find(item => item.id === projectId);
  const header = (
    <header className="sessions-heading projects-heading">
      {!props.wide && (
        <button className="plain-icon-button" aria-label="Chats menu" onClick={props.onShowChats}><Icon name="menu" /></button>
      )}
      {project ? <ProjectTitle basePath={props.basePath} project={project} /> : <h1>Projects</h1>}
      <span className="spacer" />
      {props.workbench.hostsPhase === "cached" && <span role="status">Showing saved sessions</span>}
      {!projectId && projects.loaded && (
        <button className="pill-button primary" onClick={() => projects.create()} disabled={projects.pending}>
          <Icon name="plus" size={15} />New project
        </button>
      )}
      <button className="plain-icon-button" aria-label="Close projects" title="Close projects" onClick={props.onClose}>
        <Icon name="close" size={18} />
      </button>
    </header>
  );
  const failure = projects.error && (
    <div className="projects-failure" role="alert">
      {projects.error} <button className="link" onClick={projects.refresh}>Try again</button>
    </div>
  );
  if (project) {
    return <SessionsPage {...props} key={project.id} project={project}
      header={<>{header}{failure}<ProjectActions project={project} /></>} />;
  }
  return (
    <section className="sessions-page" aria-label="Projects">
      {header}
      {failure}
      {!projects.loaded ? !failure && <div className="sessions-empty" role="status">Loading projects…</div>
        : projectId ? <div className="sessions-empty">Project unavailable. <button className="link" onClick={() => projects.open(null)}>View all projects</button></div>
        : <ProjectList {...props} />}
    </section>
  );
}

function ProjectTitle({ project, basePath }: { project: Project; basePath: string }) {
  const projects = useProjects();
  const pin = project.pinned ? "Unpin project" : "Pin project";
  return (
    <>
      <a href={projectPath(basePath)} className="projects-back" aria-label="All projects" onClick={event => {
        if (!followInApp(event.nativeEvent)) return;
        event.preventDefault();
        projects.open(null);
      }}>
        <Icon name="chevronLeft" size={15} /><span>Projects</span>
      </a>
      <h1 title={project.name}><ProjectIcon icon={project.icon} size={17} /><span>{project.name}</span></h1>
      {!project.archived && (
        <button className="plain-icon-button" title={pin} aria-label={pin} disabled={projects.pending} onClick={() => projects.pin(project)}>
          <Icon name={project.pinned ? "pinFill" : "pin"} size={16} />
        </button>
      )}
    </>
  );
}

function ProjectActions({ project }: { project: Project }) {
  const projects = useProjects();
  return (
    <div className="project-actions">
      <div>
        {project.archived ? <>
          <span>Archived</span>
          <span className="spacer" />
          <button className="pill-button" onClick={() => projects.archive(project)} disabled={projects.pending}>
            <Icon name="history" size={15} />Restore project
          </button>
        </> : <>
          <button className="pill-button primary" onClick={() => projects.start(project)} disabled={projects.pending}>
            <Icon name="compose" size={15} />New session
          </button>
          <button className="pill-button" onClick={() => projects.add(project)} disabled={projects.pending}>
            <Icon name="plus" size={15} />Add sessions
          </button>
          <span className="spacer" />
          <button className="plain-icon-button" title="Edit project" aria-label="Edit project" disabled={projects.pending}
            onClick={() => projects.edit(project)}><Icon name="pencil" size={16} /></button>
          <button className="plain-icon-button" title="Archive project" aria-label="Archive project" disabled={projects.pending}
            onClick={() => projects.archive(project)}><Icon name="archive" size={16} /></button>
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

function ProjectList({ workbench, asking, basePath }: SessionsPageProps) {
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
      const activity = sessionActivity(entry, asking);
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
  }, [projects.projects, projects.of, entries, asking, query, group, sort]);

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
                <span className="projects-name"><ProjectIcon icon={project.icon} size={17} /><span title={project.name}>{project.name}</span></span>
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
              {!project.archived && <button className="plain-icon-button" aria-label={pin} title={pin} disabled={projects.pending}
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
