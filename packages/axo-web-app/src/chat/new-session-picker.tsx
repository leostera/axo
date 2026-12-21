import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { Icon } from "./icons.tsx";
import { hostIcon } from "./host-model.ts";
import { ProjectIcon } from "./project-icons.tsx";
import { useProjects } from "./projects.tsx";
import type { ChatWorkbench } from "./workbench.ts";
import "./new-session-picker.css";

/** Filing is chosen before creation; changing it never navigates away from the draft. */
export function NewSessionPicker({ workbench }: { workbench: ChatWorkbench }) {
  const projects = useProjects();
  const [open, setOpen] = useState<"host" | "project" | null>(null);
  const [query, setQuery] = useState("");
  const [position, setPosition] = useState<CSSProperties>({});
  const shelf = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const hostButton = useRef<HTMLButtonElement>(null);
  const projectButton = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const id = useId();
  const host = workbench.openHost;
  const selected = projects.projects.find(project => project.id === workbench.newProjectId);
  const choices = projects.projects.filter(project => !project.archived && project.name.toLocaleLowerCase().includes(query.toLocaleLowerCase()))
    .sort((a, b) => Number(b.pinned || b.id === projects.activeId) - Number(a.pinned || a.id === projects.activeId) || a.name.localeCompare(b.name));
  const disabled = workbench.isSending;
  const trigger = () => open === "host" ? hostButton.current : projectButton.current;
  const close = () => { trigger()?.focus({ preventScroll: true }); setOpen(null); };
  const toggle = (kind: "host" | "project") => {
    setQuery("");
    setOpen(current => current === kind ? null : kind);
  };

  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const anchor = trigger()?.getBoundingClientRect();
      if (!anchor) return;
      const viewport = window.visualViewport;
      const left = viewport?.offsetLeft ?? 0, top = viewport?.offsetTop ?? 0;
      const width = Math.min(320, (viewport?.width ?? window.innerWidth) - 16);
      setPosition({
        left: Math.max(left + 8, Math.min(anchor.left, left + (viewport?.width ?? window.innerWidth) - width - 8)),
        bottom: window.innerHeight - anchor.top + 8, width,
        maxHeight: Math.max(80, Math.min(420, anchor.top - top - 16)),
      });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    window.visualViewport?.addEventListener("resize", place);
    window.visualViewport?.addEventListener("scroll", place);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
      window.visualViewport?.removeEventListener("resize", place);
      window.visualViewport?.removeEventListener("scroll", place);
    };
  }, [open]);
  useEffect(() => {
    if (!open) return;
    if (open === "project" && !window.matchMedia("(pointer: coarse)").matches) search.current?.focus({ preventScroll: true });
    else panel.current?.focus({ preventScroll: true });
    const outside = (event: PointerEvent) => {
      if (!shelf.current?.contains(event.target as Node) && !panel.current?.contains(event.target as Node)) setOpen(null);
    };
    window.addEventListener("pointerdown", outside);
    return () => window.removeEventListener("pointerdown", outside);
  }, [open]);

  const navigate = (event: KeyboardEvent) => {
    event.stopPropagation();
    if (event.key === "Escape") { event.preventDefault(); close(); return; }
    if (event.key === "Tab") { setOpen(null); return; }
    const items = [...panel.current!.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next = current < 0 ? (event.key === "ArrowDown" ? 0 : items.length - 1)
        : (current + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
      items[next]?.focus({ preventScroll: true });
      items[next]?.scrollIntoView({ block: "nearest" });
    } else if (event.key === "Enter" && (event.target === search.current || event.target === panel.current)) {
      event.preventDefault();
      items[0]?.click();
    }
  };

  return <div className="new-session-shelf" ref={shelf} aria-label="New session destination">
    <button type="button" ref={hostButton} className="destination-host" disabled={disabled}
      aria-label={`Host: ${host?.label ?? "Choose computer"}`} aria-haspopup="menu" aria-expanded={open === "host"}
      aria-controls={open === "host" ? id : undefined} onClick={() => toggle("host")}>
      <Icon name={host ? hostIcon(host) : "desktop"} size={16} /><span>{host?.label ?? "Choose computer"}</span><Icon name="chevronDown" size={12} />
    </button>
    <button type="button" ref={projectButton} className={`destination-project${selected ? " selected" : ""}`} disabled={disabled}
      aria-label={`Project: ${selected?.name ?? "Choose project"}`} aria-haspopup="dialog" aria-expanded={open === "project"}
      aria-controls={open === "project" ? id : undefined} onClick={() => toggle("project")}>
      {selected ? <ProjectIcon project={selected} /> : <Icon name="folder" size={16} />}<span>{selected?.name ?? "Choose project"}</span><Icon name="chevronDown" size={12} />
    </button>
    {open && createPortal(<div ref={panel} id={id} className="destination-popover" style={position} tabIndex={-1}
      role={open === "project" ? "dialog" : "menu"} aria-label={open === "project" ? "Choose project" : "Start on"} onKeyDown={navigate}>
      {open === "host" ? <div className="destination-list">
        {workbench.hosts.map(candidate => <button type="button" role="menuitemradio" key={candidate.hostId}
          aria-checked={candidate.hostId === host?.hostId} disabled={candidate.status !== "online" || disabled}
          onClick={() => { close(); workbench.chooseHost(candidate.hostId); }}>
          <Icon name={hostIcon(candidate)} size={17} /><span>{candidate.label}</span>
          {candidate.status !== "online" ? <small>Offline</small> : candidate.hostId === host?.hostId ? <Icon name="check" size={15} /> : null}
        </button>)}
      </div> : <>
        <label className="destination-search"><Icon name="search" size={16} />
          <input ref={search} aria-label="Search projects" placeholder="Search projects" value={query} autoComplete="off"
            onChange={event => setQuery(event.target.value)} />
        </label>
        <div className="destination-list" role="menu" aria-label="Projects">
          {choices.map(project => <button type="button" role="menuitemradio" key={project.id} aria-checked={project.id === selected?.id}
            disabled={disabled} onClick={() => { close(); workbench.chooseDraftProject(project.id); }}>
            <ProjectIcon project={project} /><span>{project.name}</span>{project.id === selected?.id && <Icon name="check" size={15} />}
          </button>)}
          {!choices.length && <p role="status">{projects.loaded ? "No projects found" : "Loading projects…"}</p>}
        </div>
        {projects.error && <p role="alert">{projects.error} <button type="button" onClick={projects.refresh}>Retry</button></p>}
        <div className="destination-actions">
          <button type="button" disabled={!projects.loaded || projects.pending || disabled} onClick={() => {
            close();
            projects.create(workbench.onDraftProjectCreated());
          }}><Icon name="plus" size={16} /><span>New project</span></button>
          <button type="button" disabled={disabled} aria-pressed={!selected} onClick={() => { close(); workbench.chooseDraftProject(null); }}>
            <Icon name="close" size={16} /><span>Don't work in a project</span>{!selected && <Icon name="check" size={15} />}
          </button>
        </div>
      </>}
    </div>, document.body)}
  </div>;
}
