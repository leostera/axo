import { useLayoutEffect, useRef, useState } from "react";
import { sessionRoles, type SessionContext, type SessionContextSnapshot } from "@axo/protocol";
import type { ChatWorkbench } from "./workbench.ts";

export type InstructionTarget = {
  hostId: string;
  sessionId: string;
  commandId: string;
  text: string;
};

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

type View = "next" | "last" | "message";

export function SessionInstructions({ workbench, inspected }: {
  workbench: ChatWorkbench;
  inspected: InstructionTarget | null;
}) {
  const [view, setView] = useState<View>(inspected ? "message" : "next");
  const [result, setResult] = useState<SessionContextSnapshot | "loading" | "failed">("loading");
  const [retry, refresh] = useState(0);
  const panel = useRef<HTMLElement>(null);
  const selection = workbench.selection;
  const hostId = workbench.openHostId;
  const sessionId = selection?.kind === "chat" ? selection.sessionId : null;
  const latest = sessionId && workbench.peekChat(sessionId)?.transcript?.lastUserEntry;
  const commandId = view === "message" ? inspected?.commandId : undefined;
  const projects = workbench.projectSnapshot;

  useLayoutEffect(() => {
    if (!inspected) return;
    setView("message");
    panel.current?.scrollIntoView({ block: "nearest" });
  }, [inspected]);

  // Only fetch when info is open. A new project revision or user turn invalidates the preview.
  useLayoutEffect(() => {
    if (!hostId || !sessionId) return;
    let cancelled = false;
    setResult("loading");
    workbench.sessionContext({ hostId, sessionId, commandId }).then(
      snapshot => { if (!cancelled) setResult(snapshot); },
      () => { if (!cancelled) setResult("failed"); },
    );
    return () => { cancelled = true; };
  }, [workbench, workbench.link, hostId, sessionId, commandId, latest, projects?.revision, retry]);

  if (selection?.kind === "new") {
    const project = projects?.projects.find(item => item.id === selection.projectId);
    const preview: SessionContext | null = selection.assistant ? { role: "assistant", revision: 0 }
      : projects && project && !project.archived ? {
        role: selection.coordinator ? "coordinator" : "member", revision: projects.revision,
        projectId: project.id, projectName: project.name, instructions: project.instructions,
      } : null;
    return preview && <section aria-label="Instructions" className="session-instructions">
      <header><h3>Instructions</h3><span>Next turn</span></header>
      <ContextDetails context={preview} preview />
    </section>;
  }
  if (!sessionId || !hostId) return null;
  const snapshot = typeof result === "object" ? result : null;
  if (!inspected && snapshot?.current.role === "none" && (!snapshot.supplied || snapshot.supplied.role === "none")) return null;
  const context = view === "next" ? snapshot?.current : snapshot?.supplied;
  return <section aria-label="Instructions" className="session-instructions" ref={panel}>
    <header>
      <h3>Instructions</h3>
      <select aria-label="Inspect instructions" value={view} onChange={event => setView(event.target.value as View)}>
        <option value="next">Next turn</option>
        <option value="last">Last supplied</option>
        {inspected && <option value="message">This message</option>}
      </select>
    </header>
    {view === "message" && inspected && <blockquote>{inspected.text || "Attachment"}</blockquote>}
    {result === "loading" ? <p role="status">Checking instructions…</p>
      : result === "failed" ? <p role="alert">Couldn’t load instructions. <button className="link" onClick={() => refresh(retry + 1)}>Retry</button></p>
      : context ? <ContextDetails context={context} />
      : <p>{view === "message" ? "No delivery record is available for this message." : "No confirmed delivery yet."}</p>}
  </section>;
}
