import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  DEFAULT_PROJECT_DEFAULTS,
  PROJECT_DEFAULTS_MAX_INSTRUCTIONS,
  type ProjectDefaults,
  type ProjectDefaultsPatch,
  type ProjectModel,
} from "@axo/protocol";
import { Icon } from "./icons.tsx";
import { ModelPicker } from "./model-picker.tsx";
import { ProjectDefaultsClient, projectDefaultsError } from "./project-defaults-model.ts";
import { CODING_AGENTS, type ChatWorkbench, type Host } from "./workbench.ts";
import "./project-defaults-settings.css";

type SaveStatus = "idle" | "saving" | "saved";

function reconcileInstructions(patchInstructions: string | undefined, savedInstructions: string) {
  return (current: string) => (current === patchInstructions ? savedInstructions : current);
}

export function ProjectDefaultsSettings({ workbench, url }: {
  workbench: ChatWorkbench;
  url?: string;
}) {
  const client = useMemo(() => (url ? new ProjectDefaultsClient(url) : null), [url]);
  const [defaults, setDefaults] = useState<ProjectDefaults>(() => workbench.projectDefaults ?? DEFAULT_PROJECT_DEFAULTS);
  const [instructions, setInstructions] = useState<string>(() => workbench.projectDefaults?.instructions ?? "");
  const [loading, setLoading] = useState<boolean>(!workbench.projectDefaults);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>("idle");
  const [reloadTick, setReloadTick] = useState(0);
  const [sourceHostId, setSourceHostId] = useState<string>();

  // Track whether the user has unpersisted edits in the instructions textarea so background reloads don't clobber typing.
  const instructionsDirty = instructions !== defaults.instructions;
  const dirtyRef = useRef(instructionsDirty);
  dirtyRef.current = instructionsDirty;

  // Serialize writes so rapid toggles / picker updates always settle in order without racing.
  const queueRef = useRef<Promise<void>>(Promise.resolve());
  const inFlightRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  // Load authoritative defaults from REST (or RPC fallback) on mount / retry.
  useEffect(() => {
    const controller = new AbortController();
    setLoadError(null);
    const load = async () => {
      try {
        const next = client
          ? await client.get(controller.signal)
          : await workbench.refreshProjectDefaults();
        if (controller.signal.aborted || !next) return;
        workbench.setProjectDefaults(next);
        setDefaults(next);
        if (!dirtyRef.current) setInstructions(next.instructions);
      } catch (error) {
        if (!controller.signal.aborted) setLoadError(projectDefaultsError(error));
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    };
    void load();
    return () => controller.abort();
  }, [client, workbench, reloadTick]);

  // Keep in sync when another tab updates project defaults via socket notice.
  useEffect(() => {
    const external = workbench.projectDefaults;
    if (!external) return;
    setDefaults(external);
    if (!dirtyRef.current) setInstructions(external.instructions);
  }, [workbench.projectDefaults]);

  const persist = useCallback((patch: ProjectDefaultsPatch) => {
    setSaveError(null);
    setSaveStatus("saving");
    inFlightRef.current += 1;

    // Optimistic update for instant toggle / picker responsiveness.
    setDefaults(prev => ({
      maximizeParallelism: patch.maximizeParallelism ?? prev.maximizeParallelism,
      instructions: patch.instructions ?? prev.instructions,
      coordinatorModel: patch.coordinatorModel === undefined ? prev.coordinatorModel : patch.coordinatorModel,
      sessionModel: patch.sessionModel === undefined ? prev.sessionModel : patch.sessionModel,
    }));

    const task = queueRef.current.then(async () => {
      const saved = client
        ? await client.update(patch)
        : await workbench.updateProjectDefaults(patch);
      workbench.setProjectDefaults(saved);
      if (!mountedRef.current) return;
      setDefaults(saved);
      if (patch.instructions !== undefined) {
        setInstructions(reconcileInstructions(patch.instructions, saved.instructions));
      }
    });

    queueRef.current = task.catch(() => undefined);

    void task.then(
      () => {
        if (!mountedRef.current) return;
        inFlightRef.current = Math.max(0, inFlightRef.current - 1);
        if (inFlightRef.current === 0) setSaveStatus("saved");
      },
      (error: unknown) => {
        if (!mountedRef.current) return;
        inFlightRef.current = Math.max(0, inFlightRef.current - 1);
        setSaveError(projectDefaultsError(error));
        setSaveStatus("idle");
        // Reconcile local state with last confirmed server state.
        if (workbench.projectDefaults) setDefaults(workbench.projectDefaults);
      },
    );
  }, [client, workbench]);

  const onlineHosts = workbench.hosts.filter(host => host.status === "online");
  const catalogHost = onlineHosts.find(host => host.hostId === (sourceHostId ?? workbench.openHostId)) ?? onlineHosts[0];
  const disabled = loading && !workbench.projectDefaults;

  return (
    <div className="project-defaults-settings">
      <div className="project-defaults-header">
        <h3>Projects</h3>
        {saveStatus === "saving" ? (
          <span className="project-defaults-status" role="status">Saving…</span>
        ) : saveStatus === "saved" && !instructionsDirty ? (
          <span className="project-defaults-status saved" role="status"><Icon name="check" size={14} />Saved</span>
        ) : null}
      </div>
      <p className="sheet-note project-defaults-lead">
        Global defaults applied across all projects. Individual projects can override these settings.
      </p>

      {loadError ? (
        <p className="panel-warning" role="alert">
          {loadError}{" "}
          <button type="button" className="link" onClick={() => setReloadTick(value => value + 1)}>Try again</button>
        </p>
      ) : null}
      {saveError ? <p className="panel-warning" role="alert">{saveError}</p> : null}

      <h4>Coordination</h4>
      <div className="grouped">
        <label className="grouped-row project-defaults-toggle">
          <span className="project-defaults-toggle-copy">
            <strong>Maximize parallelism with subagents</strong>
            <small>Project coordinators default to delegating disjoint work to parallel OTP-supervised subagents.</small>
          </span>
          <input
            type="checkbox"
            role="switch"
            aria-label="Maximize parallelism with subagents"
            checked={defaults.maximizeParallelism}
            disabled={disabled}
            onChange={event => persist({ maximizeParallelism: event.target.checked })}
          />
        </label>
      </div>

      <h4>Global project instructions</h4>
      <form
        className="project-defaults-instructions-form"
        aria-label="Global project instructions"
        onSubmit={event => {
          event.preventDefault();
          if (!disabled && instructionsDirty) persist({ instructions });
        }}
      >
        <textarea
          aria-label="Global project instructions"
          value={instructions}
          maxLength={PROJECT_DEFAULTS_MAX_INSTRUCTIONS}
          disabled={disabled}
          placeholder="Shared conventions, safety rules, or workflows prepended to every project session…"
          onChange={event => {
            setInstructions(event.target.value);
            if (saveStatus === "saved") setSaveStatus("idle");
          }}
        />
        <div className="project-defaults-instructions-footer">
          <p className="sheet-note">
            Prepended to per-project instructions for every project coordinator and member session.
          </p>
          <div className="project-defaults-instructions-actions">
            {instructionsDirty ? (
              <button
                type="button"
                className="pill-button quiet"
                disabled={saveStatus === "saving"}
                onClick={() => {
                  setInstructions(defaults.instructions);
                  setSaveError(null);
                }}
              >
                Discard
              </button>
            ) : null}
            <button
              type="submit"
              className="pill-button primary"
              disabled={disabled || !instructionsDirty || saveStatus === "saving"}
            >
              {saveStatus === "saving" && instructionsDirty ? "Saving…" : "Save instructions"}
            </button>
          </div>
        </div>
      </form>

      <section className="project-defaults-models" aria-label="Default models">
        <div className="project-defaults-models-heading">
          <h4>Default models</h4>
          {catalogHost ? (
            <label>
              Models from
              <select
                aria-label="Model catalog machine"
                value={catalogHost.hostId}
                onChange={event => setSourceHostId(event.target.value)}
              >
                {onlineHosts.map(item => (
                  <option key={item.hostId} value={item.hostId}>{item.label}</option>
                ))}
              </select>
            </label>
          ) : null}
        </div>
        <p className="sheet-note">
          Used when a project leaves its coordinator or session model on Inherit. Existing sessions keep their settings.
        </p>
        {!catalogHost ? <p className="sheet-note">Connect a machine to browse its models.</p> : null}

        <GlobalRoleModel
          title="Default coordinator model"
          workbench={workbench}
          host={catalogHost}
          value={defaults.coordinatorModel ?? undefined}
          disabled={disabled}
          onChange={next => persist({ coordinatorModel: next ?? null })}
        />
        <GlobalRoleModel
          title="Default session model"
          workbench={workbench}
          host={catalogHost}
          value={defaults.sessionModel ?? undefined}
          disabled={disabled}
          onChange={next => persist({ sessionModel: next ?? null })}
        />
      </section>
    </div>
  );
}

function GlobalRoleModel({ title, workbench, host, value, disabled, onChange }: {
  title: string;
  workbench: ChatWorkbench;
  host?: Host;
  value?: ProjectModel;
  disabled: boolean;
  onChange: (value?: ProjectModel) => void;
}) {
  return (
    <div className="global-role-model" role="group" aria-label={title}>
      <span className="global-role-model-title">{title}</span>
      <div className="global-role-model-controls">
        <select
          value={value?.agent ?? ""}
          aria-label={`${title} harness`}
          disabled={disabled}
          onChange={event => {
            const agent = CODING_AGENTS.find(item => item.agent === event.target.value)?.agent;
            onChange(agent ? { agent } : undefined);
          }}
        >
          <option value="">System default</option>
          {CODING_AGENTS.map(({ agent, label }) => (
            <option key={agent} value={agent}>{label}</option>
          ))}
        </select>
        {value && value.agent !== "claude-code" && host ? (
          <ModelPicker
            key={[host.hostId, host.hostGeneration, value.agent].join("/")}
            workbench={workbench}
            session={null}
            disabled={disabled}
            project={{ host, value, onChange }}
          />
        ) : (
          <span className="project-model-summary">
            {value?.model
              ? [value.model.provider + "/" + value.model.id, value.thinkingLevel].filter(Boolean).join(" · ")
              : value ? "Host default" : "Use machine default"}
          </span>
        )}
      </div>
    </div>
  );
}
