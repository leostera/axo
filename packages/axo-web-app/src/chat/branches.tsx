import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { hostV1Methods, type BranchEntry, type BranchMutation } from "@axo/protocol";
import { branchHistory, forkName, type BranchHistory, type Split } from "./branch-history.ts";
import { Icon } from "./icons.tsx";
import { useReturnToComposer } from "./composer-focus.tsx";
import { mentionsSkill, skillPrompt } from "./skills.ts";
import { followInApp, routePath } from "./route.ts";
import type { ChatMessage } from "./transcript.ts";
import { maxMessageBytes, type BranchSource, type ChatWorkbench } from "./workbench.ts";
import "./branches.css";

type Scope = { history: BranchHistory; workbench: ChatWorkbench; basePath: string; blocked?: string; readOnly: boolean };
export const BranchContext = createContext<Scope | null>(null);

export function useBranchScope(workbench: ChatWorkbench, basePath: string) {
  const snapshot = workbench.isAssistant ? undefined : workbench.branches, session = workbench.selectedSession;
  const readOnly = workbench.readOnly;
  const blocked = session?.agent && session.agent !== "pi" ? "Branching requires a Pi session." : undefined;
  return useMemo(() => session && snapshot
    ? { history: branchHistory(snapshot, session), workbench, basePath, blocked, readOnly } : null,
  [snapshot, session?.sessionId, session?.hostId, workbench, basePath, blocked, readOnly]);
}

type Position = { trigger: HTMLElement; x: number; y: number; right?: boolean };
function below(trigger: HTMLElement, right = false): Position {
  const box = trigger.getBoundingClientRect();
  return { trigger, x: right ? box.right : box.left, y: box.bottom + 4, right };
}

function Menu({ position, label, close, children }: {
  position: Position; label: string; close: () => void; children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const options = '[role="menuitem"]:not(:disabled)';
  useLayoutEffect(() => {
    const box = ref.current!;
    const { trigger, x, y, right } = position;
    box.style.left = Math.max(8, Math.min(innerWidth - box.offsetWidth - 8, x - (right ? box.offsetWidth : 0))) + "px";
    box.style.top = Math.max(8, Math.min(innerHeight - box.offsetHeight - 8, y)) + "px";
    box.querySelector<HTMLElement>(options)?.focus({ preventScroll: true });
    const outside = (event: Event) => {
      const target = event.target as Node;
      if (!box.contains(target) && (event.type === "scroll" || !trigger.contains(target))) close();
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("scroll", outside, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("scroll", outside, true);
      window.removeEventListener("resize", close);
    };
  }, [position]);
  function keys(event: KeyboardEvent) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
      position.trigger.focus({ preventScroll: true });
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const items = [...ref.current!.querySelectorAll<HTMLElement>(options)];
    const index = items.indexOf(document.activeElement as HTMLElement);
    items[(index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
  }
  return createPortal(<div ref={ref} className="branch-menu" role="menu" aria-label={label} onKeyDown={keys}
    onBlur={e => { if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget) && e.relatedTarget !== position.trigger) close(); }}>
    {children}
  </div>, document.body);
}

function BranchLink({ scope, entry, cursor, close, children }: {
  scope: Scope; entry: BranchEntry; cursor?: number; close?: () => void; children: ReactNode;
}) {
  const { workbench, basePath, history } = scope;
  const href = routePath(basePath, entry.hostId, { kind: "chat", sessionId: entry.sessionId });
  return <a href={href + (cursor === undefined ? "" : "#at-" + cursor)} role={close ? "menuitem" : undefined}
    aria-current={history.current === entry ? "page" : undefined}
    onClick={event => {
      if (!followInApp(event.nativeEvent)) return;
      event.preventDefault();
      const offset = event.currentTarget.closest(".branch-trails")?.getBoundingClientRect().top;
      close?.();
      workbench.selectChat(entry.hostId, entry.sessionId, cursor === undefined ? undefined : { cursor, offset });
    }}>{children}</a>;
}

function BranchList({ scope, split, entries, label, children }: {
  scope: Scope; split?: number; entries: BranchEntry[]; label?: string; children: ReactNode;
}) {
  const [position, open] = useState<Position | null>(null);
  const { history, workbench } = scope;
  const close = () => open(null);
  const row = (entry: BranchEntry) => {
    const parent = history.parent(entry);
    const host = workbench.hosts.find(h => h.hostId === entry.hostId);
    const subtitle = entry.version ? entry.name : parent ? "From " + parent.name : "Original";
    const cursor = split ?? (entry.version ? entry.keep : entry.parent?.cursor);
    return <BranchLink key={entry.sessionId} scope={scope} entry={entry} cursor={cursor} close={close}>
      <Icon name={entry.version ? "history" : parent ? "steer" : "chat"} size={15} />
      <div><strong>{history.title(entry)}</strong><small>{subtitle}{host && " · " + host.label}</small></div>
      {entry === history.current && <Icon name="check" size={15} />}
    </BranchLink>;
  };
  return <>
    <button type="button" className={label ? "circle-button" : undefined} title={label} aria-label={label} aria-haspopup="menu" aria-expanded={!!position}
      onClick={e => open(position ? null : below(e.currentTarget, true))}>{children}</button>
    {position && <Menu label={label ?? "At this message"} position={position} close={close}>
      <h3>{label ?? "At this message"}</h3>
      {entries.map(row)}
    </Menu>}
  </>;
}

export function BranchPicker() {
  const scope = useContext(BranchContext);
  if (!scope) return null;
  const { branches, versions } = scope.history;
  return <>
    {branches.length > 1 && <BranchList scope={scope} entries={branches} label="Branches">
      <Icon name="branch" />
    </BranchList>}
    {versions.length > 0 && <BranchList scope={scope} entries={versions} label="Versions">
      <Icon name="history" />
    </BranchList>}
  </>;
}

export function BranchTrails({ split }: { split: Split }) {
  const scope = useContext(BranchContext)!;
  const { origin, forks, history, cursor } = split;
  return <div className="branch-trails" data-split={cursor}>
    {origin && <BranchLink scope={scope} entry={origin} cursor={cursor}>
      <Icon name="origin" size={14} /><span>Forked from</span><strong>{origin.name}</strong><Icon name="northEast" size={13} />
    </BranchLink>}
    {forks.length === 1 && <BranchLink scope={scope} entry={forks[0]} cursor={cursor}>
      <Icon name="branch" size={14} /><span>Forked to</span><strong>{forks[0].name}</strong><Icon name="northEast" size={13} />
    </BranchLink>}
    {forks.length > 1 && <BranchList scope={scope} entries={forks} split={cursor}>
      <Icon name="branch" size={14} />{forks.length} forks<Icon name="chevronDown" size={13} />
    </BranchList>}
    {history.length === 1 && <BranchLink scope={scope} entry={history[0]} cursor={cursor}>
      <Icon name="history" size={14} />Previous version<Icon name="chevronRight" size={13} />
    </BranchLink>}
    {history.length > 1 && <BranchList scope={scope} entries={history} split={cursor}>
      <Icon name="history" size={14} />{history.length} previous versions<Icon name="chevronDown" size={13} />
    </BranchList>}
  </div>;
}

type BranchIntent<T = BranchMutation> = T extends BranchMutation ? Omit<T, "requestId"> : never;

function useMutation(workbench: ChatWorkbench, close?: () => void) {
  // A lost acknowledgement must not produce two sessions when the person retries.
  const last = useRef<{ intent: string; id: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function run(request: BranchIntent) {
    if (busy) return;
    setBusy(true);
    setError(null);
    const intent = JSON.stringify(request);
    if (last.current?.intent !== intent) last.current = { intent, id: crypto.randomUUID() };
    const failure = await workbench.changeBranch({ ...request, requestId: last.current.id });
    setBusy(false);
    if (failure) setError(failure);
    else close?.();
  }
  return { run, busy, error: error && <div role="alert" className="branch-error">{error}</div> };
}

export function BranchNotice({ notice }: { notice: string }) {
  const [visible, show] = useState(true);
  useEffect(() => {
    const timer = setTimeout(() => show(false), 2600);
    return () => clearTimeout(timer);
  }, []);
  return visible ? <div className="branch-notice" role="status">{notice}</div> : null;
}

export function SavedVersion({ workbench }: { workbench: ChatWorkbench }) {
  const scope = useContext(BranchContext);
  const { busy, error, run } = useMutation(workbench);
  const entry = scope?.history.current;
  if (!scope || !entry?.version) return <div className="branch-past">Read-only conversation</div>;
  const source = workbench.branchSource;
  return <div className="branch-past">
    {scope.history.active && <BranchLink scope={scope} entry={scope.history.active} cursor={entry.keep}>
      <Icon name="chevronLeft" size={14} />Current
    </BranchLink>}
    <span>{scope.history.title(entry)}</span>
    <button type="button" disabled={!!scope.blocked || !source || busy} title={scope.blocked} onClick={() => source && void run({
      ...source, op: "restore",
    })}>{busy ? "Restoring…" : "Restore version"}</button>
    {scope.blocked && <span>{scope.blocked}</span>}
    {error}
  </div>;
}

type Recorded = ChatMessage & { at: NonNullable<ChatMessage["at"]> };
type Action = { kind: "fork" | "backtrack" | "edit"; message: Recorded; source: BranchSource };
type ActionProps = { action: Action; scope: Scope; close: () => void };

function EditMessage({ action, scope, close }: ActionProps) {
  useReturnToComposer();
  const { busy, error, run } = useMutation(scope.workbench, close);
  const [value, update] = useState(action.message.text);
  const editor = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => { editor.current?.setSelectionRange(value.length, value.length); }, []);
  const text = value.trim();
  const original = action.message.skill;
  const skill = original && mentionsSkill(text, original.name) ? original.name : undefined;
  const tooLong = new TextEncoder().encode(skill ? skillPrompt(skill, text) : text).byteLength > maxMessageBytes;
  const send = () => {
    if (!busy && text && !tooLong) void run({ ...action.source, op: "edit", at: action.message.at, text, ...(skill ? { skill } : {}) });
  };
  return <div className="branch-edit">
    <textarea aria-label="Edit message" ref={editor} autoFocus rows={Math.min(7, 2 + Math.floor(value.length / 65))} value={value}
      onChange={e => update(e.target.value)}
      onKeyDown={e => {
        if (e.key === "Escape") { e.stopPropagation(); close(); }
        if (e.key === "Enter" && !e.nativeEvent.isComposing && (e.ctrlKey || e.metaKey)) { e.preventDefault(); send(); }
      }} />
    {error}
    <div className="branch-buttons">
      <small>{tooLong ? "Message is too long." : skill ? "Run $" + skill + " again"
        : original ? "Send as plain text" : "Later replies stay in version history."}</small>
      <button type="button" disabled={busy} onClick={close}>Cancel</button>
      <button type="button" disabled={busy || !text || tooLong} onClick={send}>Send edit</button>
    </div>
  </div>;
}

function BranchDialog({ action, scope, close }: ActionProps) {
  useReturnToComposer();
  const dialog = useRef<HTMLDialogElement>(null);
  const { workbench, history } = scope;
  const { source, message } = action;
  const { busy, error, run } = useMutation(workbench, close);
  const fork = action.kind === "fork";
  const [name, rename] = useState(() => forkName(workbench.selectedSession?.name || "Session", history.branches));
  const [destination, target] = useState(source.hostId);
  const [folder, setFolder] = useState("");
  const destinationFolder = destination === source.hostId ? undefined : folder.trim() || undefined;
  const validFolder = hostV1Methods["axo.remote.session.branch"].shape.folder.safeParse(destinationFolder).success;
  const machine = workbench.hosts.find(h => h.hostId === destination);
  const windows = machine?.hostKind === "windows";
  const title = fork ? "Fork from here" : "Backtrack to this message?";
  useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    const input = node.querySelector("input");
    if (input) { input.focus(); input.select(); }
    else node.querySelector<HTMLButtonElement>(".branch-buttons button")?.focus();
    return () => node.close();
  }, []);
  const later = new Set(scope.workbench.peekChat(source.sessionId)?.transcript?.messages
    .filter(row => row.at && row.at.cursor > message.at.cursor && (row.role === "user" || row.role === "assistant"))
    .map(row => row.at!.cursor)).size;
  const allowed = !busy && (!fork || (name.trim() && validFolder && machine?.status === "online"));
  return createPortal(<dialog className="branch-dialog" aria-label={title} ref={dialog}
    onCancel={e => { e.preventDefault(); if (!busy) close(); }} onClick={e => { if (!busy && e.target === e.currentTarget) close(); }}>
    <form onSubmit={e => {
      e.preventDefault();
      if (!allowed) return;
      const point = { ...source, at: message.at };
      void run(fork ? { ...point, op: "fork", name: name.trim(),
        ...(destination !== source.hostId ? { destinationHostId: destination } : {}),
        ...(destinationFolder ? { folder: destinationFolder } : {}), ...(windows ? { agent: "codex" } : {}) }
        : { ...point, op: "backtrack" });
    }}>
      <h2>{title}<button type="button" aria-label="Close" disabled={busy} onClick={close}><Icon name="close" size={16} /></button></h2>
      {fork && <p>Copy the conversation through this message into a new session. Keep the original intact.</p>}
      <blockquote>{message.text || "Attachment"}</blockquote>
      {fork ? <>
        <label>Session name<input value={name} onChange={e => rename(e.target.value)} maxLength={80} /></label>
        {workbench.hosts.length > 1 && <label>Machine<select value={destination} disabled={busy} onChange={e => { target(e.target.value); setFolder(""); }}>
          {workbench.hosts.map(h => <option key={h.hostId} value={h.hostId} disabled={h.status !== "online"}>
            {h.label}{h.status !== "online" ? " (offline)" : ""}
          </option>)}
        </select></label>}
        {destination !== source.hostId && <label>Destination folder on {machine?.label}
          <input placeholder="Use the original folder path" spellCheck={false} value={folder} onChange={e => setFolder(e.target.value)} />
          {!validFolder && <span className="branch-error">Enter an absolute path to a folder on the destination host.</span>}
        </label>}
        <p>The fork opens in {windows ? "Codex" : "Pi"}. Project files stay on the original machine.</p>
      </> : <>
        <p>Keep everything through this message. Save {later ? `the next ${later} message${later === 1 ? "" : "s"}` : "later activity"} as a previous version.</p>
        <p>Files and running commands stay as they are.</p>
      </>}
      {error}
      <div className="branch-buttons">
        <button type="button" disabled={busy} onClick={close}>Cancel</button>
        <button disabled={!allowed}>{fork ? "Create fork" : "Backtrack"}</button>
      </div>
    </form>
  </dialog>, document.body);
}

/** Native context menus still work on selected text, links and Shift-right-click. */
export function BranchMessage({ message, className, children, controls, time }: {
  message: ChatMessage; className: string; children: ReactNode; controls: ReactNode; time: ReactNode;
}) {
  const scope = useContext(BranchContext);
  const [menu, open] = useState<Position | null>(null);
  const [action, set] = useState<Action | null>(null);
  const [copyError, showCopyError] = useState(false);
  const selected = useRef(false);
  const available = scope && message.at;
  const own = message.role === "user";
  const editable = own && available && !scope.readOnly;
  const attached = message.images.length || message.files?.length || message.hasAttachments;
  const reason = scope?.blocked ?? (attached ? "Messages with attachments can’t be edited yet." : undefined);
  const close = () => set(null);
  const choose = (kind: Action["kind"]) => {
    const source = scope?.workbench.branchSource;
    if (!source || !message.at) return;
    open(null);
    set({ kind, source, message: { ...message, at: message.at } });
  };
  function context(event: MouseEvent<HTMLDivElement>) {
    if (!available || event.shiftKey || selected.current || (event.target as Element).closest("a,button,input,textarea")) return;
    event.preventDefault();
    open(event.clientX || event.clientY
      ? { trigger: event.currentTarget, x: event.clientX, y: event.clientY }
      : below(event.currentTarget));
  }
  const active = scope && action && action.source.sessionId === scope.workbench.selectedSession?.sessionId;
  if (active && action.kind === "edit") return <EditMessage action={action} scope={scope} close={close} />;
  return <div className={className} data-record={message.at?.cursor} data-menu={!!menu || undefined}
    tabIndex={available ? 0 : undefined} onContextMenu={context}
    onPointerDown={e => {
      const selection = window.getSelection();
      selected.current = !!selection?.toString() && selection.containsNode(e.currentTarget, true);
    }}
    onKeyDown={e => {
      if (available && (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey))) {
        e.preventDefault();
        open(below(e.currentTarget));
      }
    }}>
    {children}
    {(controls || available || time) && <div className="message-actions">
      {controls}
      {editable && <button type="button" className="plain-icon-button" disabled={!!reason} aria-label="Edit" title={reason ?? "Edit"}
        onClick={() => choose("edit")}><Icon name="pencil" size={15} /></button>}
      {available && <button type="button" className="plain-icon-button" aria-haspopup="menu" aria-expanded={!!menu}
        title="More actions" aria-label="More actions" onClick={e => open(menu ? null : below(e.currentTarget))}><Icon name="more" size={16} /></button>}
      {time}
    </div>}
    {available && menu && <Menu position={menu} close={() => open(null)} label="Message actions">
      <button role="menuitem" disabled={!!scope.blocked} onClick={() => choose("fork")}><Icon name="branch" size={15} />Fork from here</button>
      {!scope.readOnly && <button role="menuitem" disabled={!!scope.blocked || scope.workbench.branchSource?.head === message.at!.cursor}
        onClick={() => choose("backtrack")}><Icon name="backtrack" size={15} />Backtrack to here</button>}
      {editable && <button role="menuitem" disabled={!!reason} title={reason} onClick={() => choose("edit")}>
        <Icon name="pencil" size={15} />Edit &amp; resend
      </button>}
      {(editable || scope.blocked) && reason && <small>{reason}</small>}
      <hr />
      <button role="menuitem" disabled={!message.text} onClick={async () => {
        open(null);
        try { await navigator.clipboard.writeText(message.text); showCopyError(false); }
        catch { showCopyError(true); }
      }}><Icon name="copy" size={15} />Copy message</button>
    </Menu>}
    {copyError && <small className="branch-error" role="alert">Copy unavailable</small>}
    {active && <BranchDialog action={action} scope={scope} close={close} />}
  </div>;
}
