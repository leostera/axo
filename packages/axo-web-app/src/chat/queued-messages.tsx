import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Attachment } from "@axo/protocol";
import { revisedFollowUp, type FollowUp } from "./follow-ups.ts";
import { Alert } from "./alert.tsx";
import { Icon } from "./icons.tsx";
import { pendingLabel } from "./pi-controls.ts";
import { parseSystemEventMessage, type SystemEvent } from "./system-events.ts";
import type { ChatWorkbench } from "./workbench.ts";

export type QueuePreference = { enabled: boolean; toggle: () => void };

function isCompactMetaTag(event: SystemEvent): boolean {
  const detail = event.detail;
  if (!detail || detail.length > 36) return false;
  return !/\s/.test(detail) || (event.category === "mail" && detail.includes("@") && !detail.includes(" · "));
}

function PlainMessageText({ text, files, preview }: { text: string; files: readonly string[]; preview?: Attachment }) {
  const [expanded, expand] = useState(false);
  const [missing, setMissing] = useState(false);
  const thumbnail = preview && !missing && preview.mimeType.startsWith("image/") && preview.size <= 4 * 1024 * 1024;
  const names = files.join(", ");
  return (
    <button type="button" className="queue-text" title={[names, text].filter(Boolean).join("\n")}
      aria-expanded={expanded} onClick={() => expand(!expanded)}>
      {files.length > 0 && (thumbnail
        ? <img alt={names} draggable={false} loading="lazy" onError={() => setMissing(true)}
            src={new URL("/api/v1/account/assets/" + preview.asset.slice(7), import.meta.env.VITE_AXO_API_BASE_URL || location.origin).href} />
        : <Icon name="paperclip" size={15} />)}
      <span>{text || names}{expanded && text && files.length ? <small>{names}</small> : null}</span>
    </button>
  );
}

function QueuedEventText({ event, files, preview }: { event: SystemEvent; files: readonly string[]; preview?: Attachment }) {
  const [expanded, expand] = useState(false);
  const [missing, setMissing] = useState(false);
  const thumbnail = preview && !missing && preview.mimeType.startsWith("image/") && preview.size <= 4 * 1024 * 1024;
  const names = files.join(", ");
  const summary = event.detail ? `${event.title} · ${event.detail}` : event.title;
  const detailIsTag = isCompactMetaTag(event);
  const expandedDetail = event.bodyText
    || event.metadata.map(item => `${item.label}: ${item.value}`).join(" · ")
    || null;
  return (
    <button
      type="button"
      className={`queue-event system-event-cat-${event.category} system-event-tone-${event.tone}`}
      data-testid="queue-event"
      data-event-kind={event.kind}
      data-event-category={event.category}
      data-event-tone={event.tone}
      title={[summary, names].filter(Boolean).join("\n")}
      aria-expanded={expanded}
      onClick={() => expand(!expanded)}
    >
      <span className="queue-event-header">
        {event.iconEmoji ? (
          <span
            className="queue-event-icon queue-event-icon-emoji"
            aria-hidden="true"
            data-testid="queue-event-emoji"
            data-icon-emoji={event.iconEmoji}
          >
            {event.iconEmoji}
          </span>
        ) : (
          <span className="queue-event-icon" aria-hidden="true">
            <Icon name={event.icon} size={12} />
          </span>
        )}
        <span className="queue-event-title" data-testid="queue-event-title">{event.title}</span>
        {event.detail ? (
          detailIsTag ? (
            <span className="queue-event-detail queue-event-detail-tag" data-testid="queue-event-detail">
              {event.detail}
            </span>
          ) : (
            <>
              <span className="queue-event-sep" aria-hidden="true">·</span>
              <span className="queue-event-detail" data-testid="queue-event-detail">{event.detail}</span>
            </>
          )
        ) : null}
        {files.length > 0 && (thumbnail
          ? <img className="queue-event-thumb" alt={names} draggable={false} loading="lazy" onError={() => setMissing(true)}
              src={new URL("/api/v1/account/assets/" + preview.asset.slice(7), import.meta.env.VITE_AXO_API_BASE_URL || location.origin).href} />
          : <span className="queue-event-file" aria-label={names}><Icon name="paperclip" size={13} /></span>)}
      </span>
      {expanded && (expandedDetail || names) ? (
        <span className="queue-event-expanded" data-testid="queue-event-expanded">
          {expandedDetail}
          {names ? <small>{names}</small> : null}
        </span>
      ) : null}
    </button>
  );
}

function MessageText({ text, files, preview, systemEvent }: {
  text: string;
  files: readonly string[];
  preview?: Attachment;
  systemEvent?: SystemEvent | null;
}) {
  return systemEvent
    ? <QueuedEventText event={systemEvent} files={files} preview={preview} />
    : <PlainMessageText text={text} files={files} preview={preview} />;
}

function movable(row?: FollowUp): boolean {
  return !!row && !row.editing && (row.state === "queued" || row.state === "failed");
}

function useQueueDrag(rows: readonly FollowUp[], workbench: ChatWorkbench) {
  const source = useRef<FollowUp | null>(null);
  const [target, setTarget] = useState<{ id: string; edge: string }>();
  // Drop onto a row to take its position. An edit or an in-flight send keeps its place.
  const destination = (id?: string) => {
    const start = source.current;
    if (!start || !id) return;
    const from = rows.findIndex(row => row.hostId === start.hostId && row.sessionId === start.sessionId
      && row.id === start.id && row.revision === start.revision);
    const to = rows.findIndex(row => row.id === id);
    if (from < 0 || to < 0 || from === to) return;
    if (!rows.slice(Math.min(from, to), Math.max(from, to) + 1).every(movable)) return;
    return { item: rows[from], edge: from < to ? "bottom" : "top", beforeId: rows[from < to ? to + 1 : to]?.id ?? null };
  };
  const over = (id?: string) => {
    const move = destination(id);
    if (!id || !move) {
      setTarget(undefined);
      return false;
    }
    if (target?.id !== id || target.edge !== move.edge) setTarget({ id, edge: move.edge });
    return true;
  };
  const end = () => {
    source.current = null;
    setTarget(undefined);
  };
  const drop = (id?: string) => {
    const move = destination(id);
    end();
    if (move) void workbench.moveFollowUp(move.item, move.beforeId);
  };
  return { source, target, over, end, drop };
}

// Pointer capture keeps the drag on the handle. The row under the finger is the destination.
function touchTarget(event: React.PointerEvent<HTMLElement>) {
  const list = event.currentTarget.closest(".queue-list");
  if (!list) return;
  const bounds = list.getBoundingClientRect();
  if (event.clientX < bounds.left || event.clientX > bounds.right) return;
  if (event.type === "pointermove") {
    if (event.clientY < bounds.top + 20) list.scrollTop -= 12;
    if (event.clientY > bounds.bottom - 20) list.scrollTop += 12;
  }
  const row = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>("[data-queue-id]");
  return row && list.contains(row) ? row.dataset.queueId : undefined;
}

function FollowUpRow({ rows, index, drag, workbench, preference }: {
  rows: readonly FollowUp[];
  index: number;
  drag: ReturnType<typeof useQueueDrag>;
  workbench: ChatWorkbench;
  preference: QueuePreference;
}) {
  const item = rows[index];
  const draggable = movable(item) && (movable(rows[index - 1]) || movable(rows[index + 1]));
  const [dismissing, setDismissing] = useState(false);
  const [value, setValue] = useState(item.text);
  const editor = useRef<HTMLTextAreaElement>(null);
  const requestedEdit = useRef(false);
  const menu = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const editing = item.editing;
  const files = item.attachments.map(f => f.name);
  const systemEvent = useMemo(
    () => (item.skill ? null : parseSystemEventMessage(item.text, { structuredOrigin: item.origin })),
    [item.skill, item.text, item.origin],
  );
  const save = () => void workbench.changeFollowUp(item, "save", value);
  const cancel = () => void workbench.changeFollowUp(item, "cancel");
  useLayoutEffect(() => {
    setValue(item.text);
    // An edit started on another device must not steal the focus from this draft.
    if (editing && requestedEdit.current) editor.current?.focus();
    requestedEdit.current = false;
  }, [item.text, editing]);

  const positionMenu = () => {
    const anchor = trigger.current!.getBoundingClientRect();
    const box = menu.current!;
    box.style.left = Math.max(8, anchor.right - box.offsetWidth) + "px";
    box.style.top = Math.max(8, anchor.top - box.offsetHeight - 4) + "px";
    box.querySelector("button")?.focus({ preventScroll: true });
  };
  return (
    <li className={systemEvent && !editing ? "queue-row queue-row-event" : "queue-row"} data-testid="pending-prompt" draggable={draggable} data-queue-id={item.id}
      data-drop={drag.target?.id === item.id ? drag.target.edge : undefined}
      onDragStart={event => {
        if (!draggable) return;
        drag.source.current = item;
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("application/x-axo-queue", item.id);
      }}
      onDragOver={event => {
        if (!drag.over(item.id)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
      }}
      onDragLeave={event => {
        if (drag.target?.id === item.id && !event.currentTarget.contains(event.relatedTarget as Node | null)) drag.over();
      }}
      onDragEnd={drag.end}
      onDrop={event => {
        if (event.dataTransfer.getData("application/x-axo-queue") !== drag.source.current?.id) return;
        event.preventDefault();
        drag.drop(item.id);
      }}>
      {item.state === "sending" ? (
        <>
          <MessageText text={item.text} files={files} preview={item.attachments[0]} systemEvent={systemEvent} />
          <span className="queue-status" role="status">Sending…</span>
        </>
      ) : item.state === "uncertain" ? (
        <>
          <MessageText text={item.text} files={files} preview={item.attachments[0]} systemEvent={systemEvent} />
          <span className="queue-status" role="status">Unconfirmed</span>
          <button type="button" className="queue-action" title="Retry with the same message ID"
            onClick={() => void workbench.retryFollowUp(item)}>Retry</button>
          <button type="button" className="queue-action" onClick={() => setDismissing(true)}>Dismiss</button>
          {dismissing && createPortal(
            <Alert title="Dismiss this message?" confirm="Dismiss" cancel="Cancel"
              message="Check the session first. The agent may have already received this message. Dismissing only removes it from the queue."
              onCancel={() => setDismissing(false)} onConfirm={() => {
                setDismissing(false);
                void workbench.changeFollowUp(item, "delete");
              }} />,
            document.body,
          )}
        </>
      ) : editing ? (
        <div className="queue-edit">
          <textarea ref={editor} aria-label="Edit queued message" rows={Math.min(5, Math.max(2, value.split("\n").length))}
            value={value} onChange={e => setValue(e.target.value)} onKeyDown={e => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Escape") { e.preventDefault(); cancel(); }
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); save(); }
            }} />
          <div>
            <span>{files.join(", ") || (value.trim() && !revisedFollowUp(item, value) ? "Message too long" : "")}</span>
            <button type="button" onClick={cancel}>Cancel</button>
            <button type="button" className="queue-save" disabled={!revisedFollowUp(item, value)} onClick={save}>Save</button>
          </div>
        </div>
      ) : (
        <>
          {draggable || !systemEvent ? (
            <span className="queue-symbol" title={draggable ? "Drag to reorder" : "Queued for the next reply"}
              onPointerDown={event => {
                if (!draggable || !event.isPrimary || event.pointerType === "mouse") return;
                event.preventDefault();
                event.currentTarget.setPointerCapture(event.pointerId);
                drag.source.current = item;
              }}
              onPointerMove={event => {
                if (drag.source.current?.id === item.id && event.currentTarget.hasPointerCapture(event.pointerId)) drag.over(touchTarget(event));
              }}
              onPointerUp={event => {
                if (drag.source.current?.id === item.id && event.currentTarget.hasPointerCapture(event.pointerId)) drag.drop(touchTarget(event));
              }}
              onLostPointerCapture={drag.end}>
              <Icon name={draggable ? "grip" : "queued"} size={16} />
            </span>
          ) : null}
          <MessageText text={item.text} files={files} preview={item.attachments[0]} systemEvent={systemEvent} />
          {item.state === "failed" ? (
            <button type="button" className="queue-action" onClick={() => void workbench.changeFollowUp(item, "retry")}>
              <Icon name="warning" size={15} />Retry
            </button>
          ) : null}
          <button type="button" className="queue-action" title="Send at the agent’s next step" onClick={() => void workbench.steerFollowUp(item)}>
            <Icon name="steer" size={16} />Steer
          </button>
          <button type="button" className="queue-action queue-delete" aria-label="Delete" title="Delete queued message"
            onClick={() => void workbench.changeFollowUp(item, "delete")}><Icon name="trash" size={16} /></button>
          <button type="button" ref={trigger} className="queue-action" aria-label="More actions" aria-haspopup="menu"
            popoverTarget={menuId}><Icon name="more" size={19} /></button>
          <div id={menuId} ref={menu} popover="auto" role="menu" aria-label="Queued message actions" className="context-menu"
            onToggle={e => { if (e.newState === "open") positionMenu(); }}
            onKeyDown={e => {
              if (e.key === "Tab") { menu.current?.hidePopover(); return; }
              if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
              e.preventDefault();
              const options = Array.from(e.currentTarget.querySelectorAll("button"));
              const i = options.findIndex(el => el === document.activeElement);
              options[(i + (e.key === "ArrowDown" ? 1 : -1) + options.length) % options.length].focus();
            }}>
            <button type="button" role="menuitem" onClick={() => {
              menu.current?.hidePopover();
              requestedEdit.current = true;
              void workbench.changeFollowUp(item, "edit");
            }}><Icon name="pencil" size={16} />Edit message</button>
            <button type="button" role="menuitem" onClick={() => {
              menu.current?.hidePopover();
              preference.toggle();
            }}><Icon name="queued" size={16} />Turn {preference.enabled ? "off" : "on"} queuing</button>
          </div>
        </>
      )}
    </li>
  );
}

/** Accepted commands are status rows only. The host may already be using their contents. */
export function QueuedMessages({ workbench, preference }: { workbench: ChatWorkbench; preference: QueuePreference }) {
  const held = workbench.followUps;
  const drag = useQueueDrag(held, workbench);
  const session = workbench.selectedSession;
  if (!session) return null;
  const waiting = workbench.peekChat(session.sessionId)?.waiting ?? [];
  const accepted = waiting.filter(p => p.state === "queued");
  const waitingIds = new Set(waiting.map(p => p.id));
  if (!accepted.length && held.every(item => waitingIds.has(item.id))) return null;
  return (
    <div className="queue-shelf">
      <ol className="queue-list" aria-label="Queued messages">
        {accepted.map(prompt => {
          const systemEvent = parseSystemEventMessage(prompt.text, { structuredOrigin: prompt.origin });
          return (
            <li className={systemEvent ? "queue-row queue-row-event" : "queue-row"} key={prompt.id} data-testid="pending-prompt">
              {systemEvent ? null : (
                <span className="queue-symbol"><Icon name={prompt.delivery === "steer" ? "steer" : "queued"} size={16} /></span>
              )}
              <MessageText text={prompt.text} files={prompt.files} systemEvent={systemEvent} />
              <span className="queue-status" title={pendingLabel(prompt)}>
                <span className="visually-hidden">{pendingLabel(prompt)}</span>
                {prompt.delivery === "steer" ? "Steering" : prompt.delivery === "interrupt" ? "Interrupting" : "On host"}
              </span>
            </li>
          );
        })}
        {held.map((item, index) => waitingIds.has(item.id) ? null : (
          <FollowUpRow key={item.id} rows={held} index={index} drag={drag} workbench={workbench} preference={preference} />
        ))}
      </ol>
    </div>
  );
}
