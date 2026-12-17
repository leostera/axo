import { createContext, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Project, ProjectRef, ProjectRequest, ProjectSnapshot } from "@axo/protocol";
import { Icon } from "./icons.tsx";
import { projectSearch } from "./project-search.ts";
import { followInApp, projectPath, type ProjectView } from "./route.ts";
import { chatKey, chatTitle, type ChatMenuEntry, type ChatWorkbench } from "./workbench.ts";
import "./projects.css";

type Mutation = Exclude<ProjectRequest, { op: "list" }>;
type ProjectDetails = Pick<Project, "name" | "icon" | "instructions" | "pinned">;
type FormState =
  | { kind: "create"; sessions: ProjectRef[] }
  | { kind: "add"; project: Project };

type Dialog = FormState
  | { kind: "archive"; project: Project }
  | { kind: "promote"; project: Project; session: ProjectRef }
  | { kind: "move"; sessions: ProjectRef[] };

interface Projects {
  projects: Project[];
  loaded: boolean;
  filed?: ReadonlySet<string>;
  error: string | null;
  pending: boolean;
  activeId: string | null;
  href(id?: string | null): string;
  of(ref: ProjectRef): Project | undefined;
  open(id: string | null, view?: ProjectView): void;
  start(project: Project): void;
  refresh(): void;
  create(): void;
  save(project: Project, details: ProjectDetails): Promise<boolean>;
  add(project: Project): void;
  move(sessions: ProjectRef[]): void;
  pin(project: Project): void;
  promote(project: Project, session: ProjectRef): void;
  archive(project: Project): void;
}

const ProjectsContext = createContext<Projects | null>(null);
export function useProjects() {
  const context = useContext(ProjectsContext);
  if (!context) throw new Error("Project controls need an account");
  return context;
}

export function projectRef({ host, session }: ChatMenuEntry): ProjectRef {
  return { hostId: host.hostId, sessionId: session.sessionId };
}

const key = (ref: ProjectRef) => ref.hostId + "/" + ref.sessionId;
const icons = ["folder", "orbit", "bolt", "cube", "layers", "cloud"] as const;
export function ProjectIcon({ icon, size = 16 }: { icon: Project["icon"]; size?: number }) {
  return <span className={"project-symbol symbol-" + icon}><Icon name={icon} size={size} /></span>;
}

export function ProjectLink({ project, children, className }: { project: Project; children?: ReactNode; className?: string }) {
  const { open, activeId, href } = useProjects();
  return <a className={className} href={href(project.id)} title={project.name}
    aria-current={activeId === project.id ? "page" : undefined} onClick={event => {
      if (!followInApp(event.nativeEvent)) return;
      event.preventDefault();
      open(project.id);
    }}>
    <ProjectIcon icon={project.icon} /><span className="project-link-name">{project.name}</span>{children}
  </a>;
}

export function ProjectsProvider({ workbench, basePath, activeId, open, start, children }: {
  workbench: ChatWorkbench; basePath: string; activeId: string | null; children: ReactNode;
  open: Projects["open"]; start: Projects["start"];
}) {
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [mutationError, setMutationError] = useState(false);
  const { projectSnapshot: snapshot, projectPending: pending, projectError: error } = workbench;
  useEffect(() => {
    const clear = () => setDialog(null);
    window.addEventListener("popstate", clear);
    return () => window.removeEventListener("popstate", clear);
  }, []);
  // A session id alone is ambiguous across hosts. Build this once per account revision.
  const items = snapshot?.projects ?? workbench.cachedProjects;
  const of = useMemo(() => {
    const index = new Map<string, Project>();
    for (const project of items) {
      for (const session of project.sessions) index.set(key(session), project);
    }
    return (ref: ProjectRef) => index.get(key(ref));
  }, [items]);

  const value = useMemo<Projects>(() => ({
    projects: items, loaded: !!snapshot, filed: workbench.filedSessions, error, pending, activeId, of,
    href: id => projectPath(basePath, id), open, start,
    refresh: () => void workbench.refreshProjects(),
    create: () => setDialog({ kind: "create", sessions: [] }),
    save: async (project, details) => {
      if (!snapshot || pending) return false;
      return workbench.updateProjects({ op: "update", id: project.id, revision: snapshot.revision, ...details });
    },
    add: project => setDialog({ kind: "add", project }),
    move: sessions => setDialog({ kind: "move", sessions }),
    archive: project => setDialog({ kind: "archive", project }),
    promote: (project, session) => setDialog({ kind: "promote", project, session }),
    pin: async project => {
      if (!snapshot || pending) return;
      const ok = await workbench.updateProjects({ op: "update", id: project.id, pinned: !project.pinned, revision: snapshot.revision });
      setMutationError(!ok);
    },
  }), [workbench, basePath, snapshot, items, pending, error, activeId, of, open, start]);

  return <ProjectsContext.Provider value={value}>
    {children}
    {dialog && <ProjectDialog key={dialog.kind} state={dialog} workbench={workbench}
      close={() => setDialog(null)} create={sessions => setDialog({ kind: "create", sessions })} />}
    {mutationError && error && <div className="project-warning" role="alert">{error}
      <button aria-label="Dismiss" className="plain-icon-button" onClick={() => setMutationError(false)}><Icon name="close" /></button>
    </div>}
  </ProjectsContext.Provider>;
}

function ProjectDialog({ state, workbench, close, create }: {
  state: Dialog; workbench: ChatWorkbench; close(): void; create(sessions: ProjectRef[]): void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const { loaded, refresh, error, pending, open } = useProjects();
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const project = "project" in state ? state.project : null;
  const archive = project?.archived ? "Restore project" : "Archive project";
  const promote = project?.coordinator ? "Change coordinator" : "Make coordinator";
  const title = { create: "New project", move: "Move to project", add: "Add sessions", archive, promote }[state.kind];
  useLayoutEffect(() => {
    const element = ref.current!;
    element.showModal();
    element.querySelector("input")?.focus();
    return () => element.close();
  }, []);

  async function submit(change: Mutation, draftBrief = false) {
    if (pending || saving) return;
    setSaving(true);
    const saved = await workbench.updateProjects(change);
    setSaving(false);
    if (!ref.current?.open) return;
    if (!saved) return setFailed(true);
    close();
    if (change.op === "create") open(change.id);
    if (change.op === "promote" && draftBrief) {
      workbench.draftCoordinatorBrief(change.id, change.sessions[0]);
      open(change.id);
    }
  }

  const snapshot = workbench.projectSnapshot;
  return <dialog className="project-dialog" ref={ref} aria-label={title}
    onKeyDown={event => event.stopPropagation()}
    onCancel={event => saving ? event.preventDefault() : close()}
    onClick={event => { if (!saving && event.target === event.currentTarget) close(); }}>
    <div className="project-dialog-body">
      <header><h2>{title}</h2><button className="plain-icon-button" aria-label="Close" disabled={saving} onClick={close}><Icon name="close" size={18} /></button></header>
      {(!loaded || failed) && error && <div role="alert">{error} <button onClick={refresh} disabled={pending}>Refresh</button></div>}
      {!snapshot ? (!error && <p role="status">Loading projects…</p>)
        : state.kind === "move" ? <MovePicker sessions={state.sessions} create={create} snapshot={snapshot} submit={submit} />
        : state.kind === "promote" ? <ChangeCoordinator project={state.project} session={state.session}
          workbench={workbench} revision={snapshot.revision} close={close} submit={submit} />
        : state.kind === "archive" ? <>
          <p>{state.project.archived ? "Restore " : "Archive "}<strong>{state.project.name}</strong>? {state.project.archived
            ? "You can start sessions in this project again." : "Its sessions will keep running. You can find them in this project under Archived."}</p>
          <Footer close={close} label={archive} action={() => submit({ op: "update", revision: snapshot.revision,
            id: state.project.id, archived: !state.project.archived })} />
        </> : <ProjectForm state={state} entries={workbench.recentChats} snapshot={snapshot} close={close} submit={submit} />}
    </div>
  </dialog>;
}

type Submit = (change: Mutation) => Promise<void>;

function Footer({ label, close, disabled, action, children }: {
  label: string; close(): void; disabled?: boolean; action?: () => void; children?: ReactNode;
}) {
  const { pending } = useProjects();
  return <footer>
    <button type="button" disabled={pending} onClick={close}>Cancel</button>
    {children}
    <button type={action ? "button" : "submit"} disabled={disabled || pending} onClick={action}>{pending ? "Saving…" : label}</button>
  </footer>;
}

function ChangeCoordinator({ project, session, workbench, revision, close, submit }: {
  project: Project; session: ProjectRef; workbench: ChatWorkbench; revision: number; close(): void;
  submit(change: Mutation, draftBrief: boolean): Promise<void>;
}) {
  const { of, pending } = useProjects();
  const current = of(session);
  const entries = workbench.recentChats;
  const next = entries.find(entry => chatKey(entry) === key(session));
  const prior = project.coordinator;
  const previous = prior && entries.find(entry => chatKey(entry) === key(prior));
  // A live directory update can arrive while this dialog is open. Only replace the coordinator the person saw.
  const stale = !next || current?.id !== project.id || current.archived
    || current.coordinator?.hostId !== prior?.hostId || current.coordinator?.sessionId !== prior?.sessionId;
  const brief = workbench.coordinatorBrief(current ?? project, session);
  const promote = (draft: boolean) => submit({ op: "promote", revision, id: project.id, sessions: [session] }, draft);
  return <>
    {stale ? <div role="alert">This project changed. Close this dialog and review its sessions.</div> : <>
      <p>Make <strong>{chatTitle(next.session)}</strong> on {next.host.label} the coordinator for <strong>{current.name}</strong>?</p>
      {prior && <p>{previous ? <strong>{chatTitle(previous.session)}</strong> : "The current coordinator"} stays in the project as a regular session.
        Each session keeps its own history and machine.</p>}
      <p>{"error" in brief ? brief.error : "The optional brief includes the role, project instructions and other sessions. You can edit it before sending."}</p>
    </>}
    <Footer label="Make coordinator" close={close} disabled={stale} action={() => promote(false)}>
      <button type="button" disabled={pending || stale || "error" in brief} onClick={() => promote(true)}>Promote and draft brief</button>
    </Footer>
  </>;
}

function MovePicker({ sessions, create, submit, snapshot }: {
  sessions: ProjectRef[]; create(sessions: ProjectRef[]): void; submit: Submit; snapshot: ProjectSnapshot;
}) {
  const [query, setQuery] = useState("");
  const { of, pending } = useProjects();
  const assigned = sessions.map(session => of(session)?.id);
  const matches = snapshot.projects.filter(project => !project.archived && project.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const move = (id: string | null) => submit({ op: "move", id, sessions, revision: snapshot.revision });
  return <div className="project-move">
    {sessions.length > 1 && <p>{sessions.length} sessions selected</p>}
    <input type="search" placeholder="Find a project" aria-label="Find a project" value={query} onChange={event => setQuery(event.target.value)} />
    <div className="project-options">
      {matches.map(project => {
        const current = assigned.every(id => id === project.id);
        return <button key={project.id} disabled={pending || current} onClick={() => move(project.id)}>
          <ProjectIcon icon={project.icon} /><span>{project.name}</span>{current && <Icon name="check" size={15} />}
        </button>;
      })}
      {!matches.length && <p>{query.trim() ? "No matching projects" : "No active projects yet"}</p>}
    </div>
    <div className="project-options">
      <button disabled={pending} onClick={() => create(sessions)}><Icon name="plus" size={16} />New project</button>
      {assigned.some(Boolean) && <button disabled={pending} onClick={() => move(null)}><Icon name="close" size={16} />Remove from project</button>}
    </div>
  </div>;
}

function sameDetails(a: ProjectDetails, b: ProjectDetails) {
  return a.name === b.name && a.icon === b.icon && a.instructions === b.instructions && a.pinned === b.pinned;
}

// Keep following account updates until editing begins. A remote rename must never
// overwrite an unsaved draft, and adding a session should not invalidate it.
export function useProjectFields(project?: Project, onNameChange?: () => void) {
  const { projects } = useProjects();
  const guidance = useId();
  const [draft, setDraft] = useState<{ original?: Project; value: ProjectDetails } | null>(null);
  const { name, icon, instructions, pinned }: ProjectDetails = draft?.value ?? project
    ?? { name: "", icon: "folder", instructions: "", pinned: true };
  const details = { name: name.trim(), icon, instructions: instructions.trim(), pinned };
  const duplicate = projects.some(item => item.id !== project?.id && item.name.toLocaleLowerCase() === details.name.toLocaleLowerCase());
  const bytes = new TextEncoder().encode(details.instructions).length;
  const dirty = !!project && !!draft && !sameDetails(project, details);
  const conflict = dirty && !!draft?.original && !sameDetails(project, draft.original);
  const valid = !!details.name && !duplicate && !conflict && bytes <= 15000;

  function change(patch: Partial<ProjectDetails>) {
    const value = { name, icon, instructions, pinned, ...patch };
    setDraft(project && sameDetails(project, value) ? null : { original: draft?.original ?? project, value });
  }

  const fields = <>
    <label>Project name
      <input placeholder="e.g. Spock" value={name} required maxLength={80}
        onChange={event => { change({ name: event.target.value }); onNameChange?.(); }} />
    </label>
    {duplicate && <div role="alert">A project already has this name.</div>}
    <div className="project-icons" role="group" aria-label="Project icon">
      {icons.map(item => <button key={item} type="button" aria-label={item} title={item} aria-pressed={icon === item} onClick={() => change({ icon: item })}>
        <ProjectIcon icon={item} size={18} />
      </button>)}
      <label><input type="checkbox" checked={pinned} onChange={event => change({ pinned: event.target.checked })} />Pin to sidebar</label>
    </div>
    <label>Project instructions
      <textarea rows={3} value={instructions} aria-describedby={guidance} maxLength={32768}
        placeholder="How should agents work on this project?" onChange={event => change({ instructions: event.target.value })} />
    </label>
    <p id={guidance} className="project-guidance">Included in the first message of new sessions started here. Existing chats stay unchanged.</p>
    {bytes > 12000 && <div role={bytes > 15000 ? "alert" : "status"}>{bytes.toLocaleString()} of 15,000 bytes. Instructions and your first message share a 16,000 byte limit.</div>}
    {conflict && <div role="alert">Project settings changed elsewhere. Discard your changes to review the latest settings.</div>}
  </>;
  return { fields, details, dirty, valid, reset: () => setDraft(null) };
}

function ProjectForm({ state, entries, snapshot, submit, close }: {
  state: FormState;
  entries: readonly ChatMenuEntry[]; snapshot: ProjectSnapshot; submit: Submit; close(): void;
}) {
  const { of, pending } = useProjects();
  const project = state.kind === "create" ? null : state.project;
  const [selected, setSelected] = useState(() => new Map(
    state.kind === "create" ? state.sessions.map(ref => [key(ref), ref]) : []));
  const [query, setQuery] = useState<string | null>(state.kind === "add" ? "" : null);
  const [limit, setLimit] = useState(50);
  const [review, setReview] = useState(state.kind === "create" && state.sessions.length > 0);
  const { fields, details, valid } = useProjectFields(undefined, () => setLimit(50));
  const search = query ?? details.name;
  const matches = useMemo(() => {
    if (review) return entries.filter(entry => selected.has(chatKey(entry)));
    if (query === null && !search) return [];
    const filter = projectSearch(search);
    return entries.filter(entry => {
      const owner = of(projectRef(entry));
      if ((owner && owner.id === project?.id) || !filter.matches(owner)) return false;
      const text = [chatTitle(entry.session), entry.session.folderName, entry.host.label, owner?.name].join(" ").toLocaleLowerCase();
      return filter.terms.every(term => text.includes(term));
    });
  }, [entries, project, query, search, of, review, selected]);

  const disabled = pending || (state.kind === "add" ? !selected.size : !valid);
  const sessions = [...selected.values()];
  const moving = sessions.filter(ref => of(ref)).length;
  function save() {
    if (disabled) return;
    const revision = snapshot.revision;
    if (state.kind === "add") return submit({ op: "move", revision, id: state.project.id, sessions });
    return submit({ op: "create", id: crypto.randomUUID(), revision, ...details, sessions });
  }
  const label = state.kind === "create" ? "Create project" : "Add sessions";
  return <form onSubmit={event => { event.preventDefault(); void save(); }}>
    {state.kind === "create" && fields}
    <div className="project-pick-heading">
      <strong>{project ? project.name : "Existing sessions"}</strong>
      <button type="button" disabled={!selected.size && !review} aria-pressed={review} onClick={() => { setReview(!review); setLimit(50); }}>
        {review ? "Back to matches" : selected.size + " selected"}
      </button>
      {state.kind === "create" && !review && <button type="button" onClick={() => { setQuery(query === null ? "" : null); setLimit(50); }}>
        {query === null ? "Browse all" : "Show suggestions"}</button>}
    </div>
    {!review && query !== null && <input type="search" placeholder="Search sessions" aria-label="Search sessions" value={query}
      onChange={event => { setQuery(event.target.value); setLimit(50); }} />}
    {!review && !search && query === null ? <p>Enter a name to find related sessions.</p> :
      <div className="project-options" key={search}>
        {matches.slice(0, limit).map(entry => {
          const id = chatKey(entry);
          const ref = projectRef(entry);
          const checked = selected.has(id);
          const owner = of(ref);
          return <button key={id} type="button" aria-pressed={checked} onClick={() => {
            const next = new Map(selected);
            if (checked) next.delete(id);
            else next.set(id, ref);
            setSelected(next);
          }}>
            <Icon name={checked ? "check" : "plus"} size={15} />
            <span>{chatTitle(entry.session)}<small>{[owner?.name, entry.session.folderName, entry.host.label].filter(Boolean).join(" · ")}</small></span>
          </button>;
        })}
        {matches.length > limit && <button type="button" onClick={() => setLimit(limit + 50)}>Show more</button>}
        {!matches.length && <p>{review ? "No sessions selected." : "No matching sessions."}</p>}
      </div>}
    {!!moving && <p>{moving === 1 ? "One session will move from its current project." : moving + " sessions will move from their current projects."}</p>}
    <Footer label={label} disabled={disabled} close={close} />
  </form>;
}
