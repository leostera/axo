import { useEffect, useLayoutEffect, useId, useMemo, useRef, useState } from "react";
import type { PiModel, ProjectModel, ThinkingLevel } from "@axo/protocol";
import { Icon } from "./icons.tsx";
import { ModelSearchList, type ModelSearchOption } from "./model-search.tsx";
import { levelName, levelsOf, modelSearchText } from "./pi-controls.ts";
import { cloudProviderName, hasConnectedCloudModels, isAutoModel, orderedCloudModels } from "./providers.ts";
import type { ChatWorkbench, Host, Loadable, Session } from "./workbench.ts";

type Choice = { kind: "model"; model: PiModel } | { kind: "thinking"; level: ThinkingLevel };

type ProjectPicker = {
  host: Host;
  value: ProjectModel;
  onChange: (value: ProjectModel) => void;
};

/** Two independent selections. The catalog is a searchable drill-down, never above Thinking. */
export function ModelPicker({ workbench, session, disabled, project }: {
  workbench: ChatWorkbench; session: Session | null; disabled: boolean; project?: ProjectPicker;
}) {
  const [catalog, setCatalog] = useState<Loadable<PiModel> | null>(null);
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState<"settings" | "models">("settings");
  const [pending, setPending] = useState<Choice | null>(null);
  const [error, setError] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const scope = project ? project.host.hostId + "/" + project.value.agent : session?.sessionId ?? workbench.draftCatalogScope;
  const activeScope = useRef(scope);
  activeScope.current = scope;
  const listId = useId();
  const state = project ? catalog : session ? workbench.peekChat(session.sessionId)?.models ?? null : workbench.draftModels;
  const loadModels = async () => {
    if (!project) return session ? workbench.loadModels(session.sessionId) : workbench.loadDraftModels();
    setCatalog({ kind: "loading" });
    setCatalog(await workbench.modelCatalog(project.host, project.value.agent));
  };
  const models = state?.kind === "loaded" ? state.items : [];
  const draft = session || project ? undefined : workbench.draftModelChoice;
  const catalogOnly = !session && !project && workbench.newChatAgent === "claude-code";
  const current = session?.pi?.model ?? draft?.model ?? project?.value.model;
  const cloud = (project?.host ?? workbench.openHost)?.hostKind === "cloud";
  const actual = session?.pi?.actualModel;
  const autoLabel = actual ? `Auto · ${cloudProviderName(actual.provider)} · ${actual.accountLabel ?? actual.accountId} · ${actual.id}` : "Auto";
  const projectLabel = current ? cloud ? models.find(model => model.provider === current.provider && model.id === current.id)?.name ?? `${cloudProviderName(current.provider)} · ${current.id}` : current.provider + "/" + current.id : "";
  const label = current && isAutoModel(current) ? autoLabel : project && current ? projectLabel : draft?.model.name ?? session?.pi?.model?.name ?? (cloud ? "Cloud default" : session ? "Model" : "Host default");
  const orderedModels = useMemo(() => (cloud ? orderedCloudModels(models) : models), [models, cloud]);
  const modelLookup = useMemo(() => new Map(orderedModels.map(model => [`${model.provider}\0${model.id}`, model])), [orderedModels]);
  const searchOptions = useMemo<ModelSearchOption[]>(() => orderedModels.map(model => {
    const key = `${model.provider}\0${model.id}`;
    const selected = current?.provider === model.provider && current.id === model.id;
    return {
      key,
      id: model.id,
      label: isAutoModel(model) ? "Auto" : model.name,
      detail: isAutoModel(model) ? "Primary, then your fallback order" : model.id,
      searchText: modelSearchText(model),
      groupKey: model.provider,
      groupLabel: cloud ? model.providerLabel ?? cloudProviderName(model.provider) : model.provider,
      selected,
      disabled: Boolean(pending) || catalogOnly,
    };
  }), [orderedModels, current?.provider, current?.id, cloud, pending, catalogOnly]);
  const levels = project ? models.find(m => m.provider === current?.provider && m.id === current.id)?.thinkingLevels ?? []
    : session ? levelsOf(models, session.pi) : draft?.model.thinkingLevels ?? [];
  const thinking = pending?.kind === "thinking" ? pending.level : session?.pi?.thinkingLevel ?? draft?.thinkingLevel ?? project?.value.thinkingLevel;

  useLayoutEffect(() => {
    setOpen(false);
    setPending(null);
    setError(null);
  }, [scope]);
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const menu = panel.current;
      const anchor = trigger.current;
      if (!menu || !anchor) return;
      const viewport = window.visualViewport;
      const left = viewport?.offsetLeft ?? 0;
      const top = viewport?.offsetTop ?? 0;
      const width = viewport?.width ?? window.innerWidth;
      menu.style.maxWidth = `${width - 16}px`;
      menu.style.maxHeight = `${Math.max(100, Math.min(480, anchor.getBoundingClientRect().top - top - 12))}px`;
      menu.style.transform = "none";
      const rect = menu.getBoundingClientRect();
      const clamped = Math.max(left + 8, Math.min(rect.left, left + width - rect.width - 8));
      menu.style.transform = `translateX(${clamped - rect.left}px)`;
    };
    place();
    window.addEventListener("resize", place);
    window.visualViewport?.addEventListener("resize", place);
    window.visualViewport?.addEventListener("scroll", place);
    return () => {
      window.removeEventListener("resize", place);
      window.visualViewport?.removeEventListener("resize", place);
      window.visualViewport?.removeEventListener("scroll", place);
    };
  }, [open, page]);
  useEffect(() => {
    if (!open || page !== "settings") return;
    panel.current?.focus({ preventScroll: true });
  }, [open, page]);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      setOpen(false); trigger.current?.focus({ preventScroll: true });
    };
    window.addEventListener("pointerdown", outside);
    window.addEventListener("keydown", escape);
    return () => { window.removeEventListener("pointerdown", outside); window.removeEventListener("keydown", escape); };
  }, [open, page]);

  const choose = async (choice: Choice) => {
    if (disabled || pending || catalogOnly) return;
    if (project) {
      const { agent, model, thinkingLevel } = project.value;
      if (choice.kind === "thinking") project.onChange({ agent, model, thinkingLevel: choice.level });
      else project.onChange({ agent, model: { provider: choice.model.provider, id: choice.model.id },
        thinkingLevel: thinkingLevel && choice.model.thinkingLevels.includes(thinkingLevel) ? thinkingLevel : undefined });
      setOpen(false);
      return;
    }
    if (!session) {
      const model = choice.kind === "model" ? choice.model : draft?.model;
      const level = choice.kind === "thinking" ? choice.level
        : draft?.thinkingLevel && model?.thinkingLevels.includes(draft.thinkingLevel) ? draft.thinkingLevel : undefined;
      if (workbench.chooseDraftModel(scope, model, level)) setOpen(false);
      return;
    }
    setPending(choice);
    setError(null);
    try {
      const applied = await workbench.setModel(session.sessionId, choice.kind === "model"
        ? { model: { provider: choice.model.provider, id: choice.model.id } }
        : { thinkingLevel: choice.level });
      if (activeScope.current !== scope) return;
      if (applied) setOpen(false);
      else setError(workbench.failure ?? "Could not update this agent. Try again.");
    } finally {
      if (activeScope.current === scope) setPending(null);
    }
  };
  const chooseModel = (model: PiModel) => {
    if (current?.provider === model.provider && current.id === model.id) setOpen(false);
    else void choose({ kind: "model", model });
  };
  if (session && !session.pi?.model && !session.agent) return null;

  return (
    <div className="model-picker" ref={root}>
      <button type="button" className="model-picker-button" disabled={disabled}
        aria-haspopup="dialog" aria-expanded={open && page === "models"} aria-label={`Model: ${label}`} title={current && isAutoModel(current) && actual ? `${cloudProviderName(actual.provider)} · ${actual.accountLabel ?? actual.accountId} · ${actual.id}${actual.thinking ? ` · ${levelName(actual.thinking)}` : ""}` : project ? label : "Choose model"}
        onClick={event => {
          trigger.current = event.currentTarget;
          setPage("models"); setError(null); void loadModels();
          setOpen(!open || page !== "models");
        }}>
        <span className="model-picker-label">{label}</span><Icon name="chevronDown" size={11} />
      </button>
      <button type="button" className="model-picker-button thinking-picker-button" disabled={disabled || (!!project && !current)}
        aria-haspopup="dialog" aria-expanded={open && page === "settings"}
        aria-label={`Thinking: ${thinking ? levelName(thinking) : "Default"}`} title="Choose thinking level"
        onClick={event => {
          trigger.current = event.currentTarget;
          setPage("settings"); setError(null);
          void loadModels();
          setOpen(!open || page !== "settings");
        }}>
        <span className="model-picker-label"><span className="thinking-full">{thinking ? levelName(thinking) : "Thinking"}</span><span className="thinking-short">{thinking === "medium" ? "Med" : thinking === "minimal" ? "Min" : thinking === "xhigh" ? "XHigh" : thinking ? levelName(thinking) : "Think"}</span></span><Icon name="chevronDown" size={11} />
      </button>
      {open ? (
        <div ref={panel} className="host-menu model-menu" role="dialog" tabIndex={-1} aria-label={page === "models" ? "Choose model" : "Thinking level"} aria-busy={Boolean(pending)}>
          {page === "settings" ? (
            <>
              <div className="thinking-setting">
                <p className="model-setting-heading">Thinking</p>
                {state?.kind === "loaded" ? levels.length > (project ? 0 : 1) ? (
                  <div className="thinking-options" role="radiogroup" aria-label="Thinking level" aria-busy={Boolean(pending)}>
                    {levels.map(level => (
                      <label key={level} className="thinking-option" title={levelName(level)}>
                        <input type="radio" name={`${listId}-thinking`} value={level} checked={thinking === level} disabled={disabled}
                          onKeyDown={event => { if (event.key === "Enter") event.preventDefault(); }}
                          onChange={() => { if (level !== thinking) void choose({ kind: "thinking", level }); }} />
                        <span>{levelName(level)}</span>
                      </label>
                    ))}
                  </div>
                ) : <p className="menu-note">{levels[0] ? levelName(levels[0]) : "Not available for this model"}</p>
                  : <CatalogStatus state={state} retry={() => void loadModels()} />}
                {project && thinking && <button type="button" className="model-setting-row" onClick={() => {
                  project.onChange({ agent: project.value.agent, model: project.value.model });
                  setOpen(false);
                }}>Use default thinking</button>}
              </div>
            </>
          ) : (
            state?.kind === "loaded" ? (
              <ModelSearchList
                options={searchOptions}
                emptyMessage={cloud ? "Connect a provider in Settings → Providers to see its models." : undefined}
                headerSlot={
                  <>
                    {catalogOnly ? <p className="menu-note">Claude Code’s advertised models. Choose the model in Claude Code.</p> : null}
                    {!session && !catalogOnly ? <button type="button" className="model-setting-row" onClick={() => {
                      if (project) project.onChange({ agent: project.value.agent });
                      if (project || workbench.chooseDraftModel(scope)) setOpen(false);
                    }}>{cloud ? "Use cloud default" : "Use host default"}</button> : null}
                  </>
                }
                leadingNotice={cloud && !hasConnectedCloudModels(models) ? <p className="menu-note">Connect a provider in Settings → Providers to use Auto.</p> : null}
                trailingSlot={project && thinking ? <button type="button" className="model-setting-row" onClick={() => {
                  project.onChange({ agent: project.value.agent, model: project.value.model });
                  setOpen(false);
                }}>Use default thinking</button> : null}
                onSelect={option => {
                  const chosen = modelLookup.get(option.key);
                  if (chosen) chooseModel(chosen);
                }}
                onEscape={() => {
                  setOpen(false);
                  trigger.current?.focus({ preventScroll: true });
                }}
              />
            ) : (
              <>
                <div className="model-results" role="listbox" aria-label="Models" id={listId}>
                  <CatalogStatus state={state} retry={() => void loadModels()} />
                </div>
              </>
            )
          )}
          {pending ? <p className="menu-note" role="status"><span className="spinner" />{pending.kind === "model" ? "Changing model…" : "Changing thinking level…"}</p> : null}
          {error ? <p className="menu-note warning" role="alert">{error}</p> : null}
        </div>
      ) : null}
    </div>
  );
}

function CatalogStatus({ state, retry }: { state: ReturnType<ChatWorkbench["chat"]>["models"]; retry: () => void }) {
  return state?.kind === "failed"
    ? <p className="menu-note warning"><span>Could not read models: {state.message}</span> <button type="button" className="link" onClick={retry}>Try again</button></p>
    : <p className="menu-note"><span className="spinner" />Reading models…</p>;
}
