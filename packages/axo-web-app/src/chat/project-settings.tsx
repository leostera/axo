import { useState } from "react";
import type { Project, ProjectModel } from "@axo/protocol";
import { ModelPicker } from "./model-picker.tsx";
import { formatInheritedModelHint } from "./project-defaults-model.ts";
import { CODING_AGENTS, type Host } from "./workbench.ts";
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
  const { fields, details, change, valid, dirty, reset } = useProjectFields(project);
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
      <fieldset disabled={disabled || project.archived}>
        {fields}
        <ModelDefaults coordinator={details.coordinatorModel} session={details.sessionModel}
          onCoordinator={coordinatorModel => change({ coordinatorModel })}
          onSession={sessionModel => change({ sessionModel })} />
      </fieldset>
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

function ModelDefaults({ coordinator, session, onCoordinator, onSession }: {
  coordinator?: ProjectModel; session?: ProjectModel;
  onCoordinator: (value?: ProjectModel) => void; onSession: (value?: ProjectModel) => void;
}) {
  const { workbench } = useProjects();
  const [source, setSource] = useState<string>();
  const online = workbench.hosts.filter(host => host.status === "online");
  const host = online.find(host => host.hostId === (source ?? workbench.openHostId)) ?? online[0];
  const globalDefaults = workbench.projectDefaults;
  return <section className="project-defaults" aria-label="Model defaults">
    <div className="project-defaults-heading">
      <h2>Model defaults</h2>
      {host && <label>Models from
        <select aria-label="Model catalog machine" value={host.hostId} onChange={event => setSource(event.target.value)}>
          {online.map(item => <option key={item.hostId} value={item.hostId}>{item.label}</option>)}
        </select>
      </label>}
    </div>
    <p>Applies when starting a new session. Leave on Inherit to use Global Project Defaults. Existing sessions keep their settings.</p>
    {!host && <p>Connect a machine to browse its models.</p>}
    <RoleModel title="Coordinator" host={host} value={coordinator} globalDefault={globalDefaults?.coordinatorModel} onChange={onCoordinator} />
    <RoleModel title="Project sessions" host={host} value={session} globalDefault={globalDefaults?.sessionModel} onChange={onSession} />
  </section>;
}

function RoleModel({ title, value, globalDefault, onChange, host }: {
  title: string; value?: ProjectModel; globalDefault?: ProjectModel | null; onChange: (value?: ProjectModel) => void; host?: Host;
}) {
  const { workbench } = useProjects();
  return <div className="project-model" role="group" aria-label={title}>
    <span>{title}</span>
    <select value={value?.agent ?? ""} aria-label={title + " harness"} onChange={event => {
      const agent = CODING_AGENTS.find(item => item.agent === event.target.value)?.agent;
      onChange(agent ? { agent } : undefined);
    }}>
      <option value="">Inherit</option>
      {CODING_AGENTS.map(({ agent, label }) => <option key={agent} value={agent}>{label}</option>)}
    </select>
    {value && value.agent !== "claude-code" && host
      ? <ModelPicker key={[host.hostId, host.hostGeneration, value.agent].join("/")}
          workbench={workbench} session={null} disabled={false} project={{ host, value, onChange }} />
      : <span className="project-model-summary">{value?.model
          ? [value.model.provider + "/" + value.model.id, value.thinkingLevel].filter(Boolean).join(" · ")
          : value ? "Host default" : formatInheritedModelHint(globalDefault)}</span>}
  </div>;
}
