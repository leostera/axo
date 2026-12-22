import { useLayoutEffect, useState } from "react";
import { composeProjectInstructions, DEFAULT_PROJECT_DEFAULTS, sessionRoles, type SessionContext, type SessionContextSnapshot } from "@axo/protocol";
import type { ChatWorkbench } from "./workbench.ts";

const roles = {
  assistant: "Account assistant",
  coordinator: "Project coordinator",
  member: "Project member",
  none: "No assigned role",
};

function ContextDetails({ context, preview }: { context: SessionContext; preview?: boolean }) {
  const { role } = context;
  if (role === "none") return <p>{roles.none}</p>;
  return <>
    <p><strong>{roles[role]}</strong>{!preview && <span className="instruction-revision">Revision {context.revision}</span>}</p>
    <details>
      <summary>Axo role <span>System</span></summary>
      <p>{sessionRoles.neutral}</p>
      <p>{sessionRoles[role]}</p>
      {"projectId" in context && <p className="instruction-source">Assigned project ID<br /><code>{context.projectId}</code></p>}
    </details>
    {"projectId" in context && <details>
      <summary>Project instructions <span>User context</span></summary>
      <p className="instruction-source">{context.projectName} · Project settings</p>
      <p>{context.instructions || "No project instructions."}</p>
    </details>}
  </>;
}

type View = "next" | "last";

export function SessionInstructions({ workbench }: { workbench: ChatWorkbench }) {
  const [view, setView] = useState<View>("next");
  const [result, setResult] = useState<SessionContextSnapshot | "loading" | "failed">("loading");
  const [retry, refresh] = useState(0);
  const selection = workbench.selection;
  const hostId = workbench.openHostId;
  const sessionId = selection?.kind === "chat" ? selection.sessionId : null;
  const latest = sessionId && workbench.peekChat(sessionId)?.transcript?.lastUserEntry;
  const projects = workbench.projectSnapshot;

  // Only fetch when info is open. A new project revision or user turn invalidates the preview.
  useLayoutEffect(() => {
    if (!hostId || !sessionId) return;
    let cancelled = false;
    setResult("loading");
    workbench.sessionContext({ hostId, sessionId }).then(
      snapshot => { if (!cancelled) setResult(snapshot); },
      () => { if (!cancelled) setResult("failed"); },
    );
    return () => { cancelled = true; };
  }, [workbench, workbench.link, hostId, sessionId, latest, projects?.revision, retry]);

  if (selection?.kind === "new") {
    const project = projects?.projects.find(item => item.id === selection.projectId);
    const preview: SessionContext | null = selection.assistant ? { role: "assistant", revision: 0 }
      : projects && project && !project.archived ? {
        role: selection.coordinator ? "coordinator" : "member", revision: projects.revision,
        projectId: project.id, projectName: project.name,
        instructions: composeProjectInstructions({
          role: selection.coordinator ? "coordinator" : "member",
          projectInstructions: project.instructions,
          defaults: workbench.projectDefaults ?? DEFAULT_PROJECT_DEFAULTS,
        }),
      } : null;
    return preview && <section aria-label="Instructions" className="session-instructions">
      <header><h3>Instructions</h3><span>Next turn</span></header>
      <ContextDetails context={preview} preview />
    </section>;
  }
  if (!sessionId || !hostId) return null;
  const snapshot = typeof result === "object" ? result : null;
  if (snapshot?.current.role === "none" && (!snapshot.supplied || snapshot.supplied.role === "none")) return null;
  const context = view === "next" ? snapshot?.current : snapshot?.supplied;
  return <section aria-label="Instructions" className="session-instructions">
    <header>
      <h3>Instructions</h3>
      <select aria-label="Inspect instructions" value={view} onChange={event => setView(event.target.value as View)}>
        <option value="next">Next turn</option>
        <option value="last">Last supplied</option>
      </select>
    </header>
    {result === "loading" ? <p role="status">Checking instructions…</p>
      : result === "failed" ? <p role="alert">Couldn’t load instructions. <button className="link" onClick={() => refresh(retry + 1)}>Retry</button></p>
      : context ? <ContextDetails context={context} />
      : <p>No confirmed delivery yet.</p>}
  </section>;
}
