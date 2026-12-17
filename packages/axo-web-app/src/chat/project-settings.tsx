import { useState } from "react";
import type { Project } from "@axo/protocol";
import { Icon } from "./icons.tsx";
import { ProjectIcon } from "./project-icons.tsx";
import { useProjectFields, useProjects } from "./projects.tsx";
import { ShowSidebar } from "./sidebar-toggle.tsx";
import "./project-settings.css";

export function ProjectSettings({ project, onClose }: { project: Project; onClose: () => void }) {
  return <>
    <header className="sessions-heading project-settings-heading">
      <ShowSidebar />
      <button className="project-settings-back" title={project.name} aria-label="Back to project" onClick={onClose}>
        <Icon name="chevronLeft" size={15} />
        <ProjectIcon project={project} />
        <span>{project.name}</span>
      </button>
      <h1>Project settings</h1>
    </header>
    <div className="sessions-scroll">
      <SettingsForm key={project.id} project={project} />
    </div>
  </>;
}

function SettingsForm({ project }: { project: Project }) {
  const { archive, loaded, pending, save, error } = useProjects();
  const { fields, details, valid, dirty, reset } = useProjectFields(project);
  const [saved, setSaved] = useState(false);
  const disabled = !loaded || pending;
  const canSave = !disabled && !project.archived && valid && dirty;

  async function submit() {
    if (!canSave) return;
    if (await save(project, details)) {
      reset();
      setSaved(true);
    }
  }

  return <div className="project-settings">
    <form aria-label="Project settings" onSubmit={event => { event.preventDefault(); void submit(); }}
      onChange={() => setSaved(false)}>
      <fieldset disabled={disabled || project.archived}>{fields}</fieldset>
      {error && <div role="alert">{error}</div>}
      {!project.archived && <footer>
        {saved && !dirty && <span role="status"><Icon name="check" size={14} />Saved</span>}
        {dirty && <button type="button" className="pill-button quiet" onClick={reset} disabled={pending}>Discard changes</button>}
        <button type="submit" className="pill-button primary" disabled={!canSave}>{pending && dirty ? "Saving…" : "Save changes"}</button>
      </footer>}
    </form>
    <div className="project-settings-archive">
      <p>{project.archived ? "This project is archived. Restore it to make changes or start new sessions."
        : "Archiving hides this project from the sidebar. Its sessions keep running."}</p>
      <button className="pill-button" disabled={disabled || (dirty && !project.archived)} onClick={() => archive(project)}>
        <Icon name={project.archived ? "history" : "archive"} size={15} />
        {project.archived ? "Restore project" : "Archive project"}
      </button>
    </div>
  </div>;
}
