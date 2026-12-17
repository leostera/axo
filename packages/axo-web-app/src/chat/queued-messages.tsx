import { useId, useLayoutEffect, useRef, useState } from "react";
import type { Attachment } from "@axo/protocol";
import { revisedFollowUp, type FollowUp } from "./follow-ups.ts";
import { Icon } from "./icons.tsx";
import { pendingLabel } from "./pi-controls.ts";
import type { ChatWorkbench } from "./workbench.ts";

export type QueuePreference = { enabled: boolean; toggle: () => void };

function MessageText({ text, files, preview }: { text: string; files: readonly string[]; preview?: Attachment }) {
  const [expanded, expand] = useState(false);
  const [missing, setMissing] = useState(false);
  const thumbnail = preview && !missing && preview.mimeType.startsWith("image/") && preview.size <= 4 * 1024 * 1024;
  const names = files.join(", ");
  return (
    <button type="button" className="queue-text" title={[names, text].filter(Boolean).join("\n")}
      aria-expanded={expanded} onClick={() => expand(!expanded)}>
      {files.length > 0 && (thumbnail
        ? <img alt={names} loading="lazy" onError={() => setMissing(true)}
            src={new URL("/api/v1/account/assets/" + preview.asset.slice(7), import.meta.env.VITE_AXO_API_BASE_URL || location.origin).href} />
        : <Icon name="paperclip" size={15} />)}
      <span>{text || names}{expanded && text && files.length ? <small>{names}</small> : null}</span>
    </button>
  );
}

function FollowUpRow({ item, workbench, preference }: { item: FollowUp; workbench: ChatWorkbench; preference: QueuePreference }) {
  const [value, setValue] = useState(item.text);
  const menu = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const editing = item.editing;
  const files = item.attachments.map(f => f.name);
  const save = () => void workbench.changeFollowUp(item, "save", value);
  const cancel = () => void workbench.changeFollowUp(item, "cancel");
  useLayoutEffect(() => { setValue(item.text); }, [item.text, editing]);

  const positionMenu = () => {
    const anchor = trigger.current!.getBoundingClientRect();
    const box = menu.current!;
    box.style.left = Math.max(8, anchor.right - box.offsetWidth) + "px";
    box.style.top = Math.max(8, anchor.top - box.offsetHeight - 4) + "px";
    box.querySelector("button")?.focus({ preventScroll: true });
  };
  return (
    <li className="queue-row" data-testid="pending-prompt">
      {item.state === "sending" ? (
        <>
          <MessageText text={item.text} files={files} preview={item.attachments[0]} />
          <span className="queue-status">Unconfirmed</span>
          <button type="button" className="queue-action" title="Retry with the same message ID"
            onClick={() => void workbench.retryFollowUp(item)}>Retry</button>
        </>
      ) : editing ? (
        <div className="queue-edit">
          <textarea autoFocus aria-label="Edit queued message" rows={Math.min(5, Math.max(2, value.split("\n").length))}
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
          <span className="queue-symbol" title={workbench.persistentQueue
            ? "Queued in this browser. Keep Axo open to send after the reply."
            : "Queued in memory. Keep this tab open to send after the reply."}>
            <Icon name="queued" size={16} />
          </span>
          <MessageText text={item.text} files={files} preview={item.attachments[0]} />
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
  const session = workbench.selectedSession;
  if (!session) return null;
  const waiting = workbench.peekChat(session.sessionId)?.waiting ?? [];
  const accepted = waiting.filter(p => p.state === "queued");
  const held = workbench.followUps.filter(item => !waiting.some(p => p.id === item.id));
  if (!accepted.length && !held.length) return null;
  return (
    <div className="queue-shelf">
      <ol className="queue-list" aria-label="Queued messages">
        {accepted.map(prompt => (
          <li className="queue-row" key={prompt.id} data-testid="pending-prompt">
            <span className="queue-symbol"><Icon name={prompt.delivery === "steer" ? "steer" : "queued"} size={16} /></span>
            <MessageText text={prompt.text} files={prompt.files} />
            <span className="queue-status" title={pendingLabel(prompt)}>
              <span className="visually-hidden">{pendingLabel(prompt)}</span>
              {prompt.delivery === "steer" ? "Steering" : prompt.delivery === "interrupt" ? "Interrupting" : "On host"}
            </span>
          </li>
        ))}
        {held.map(item => <FollowUpRow key={item.id} item={item} workbench={workbench} preference={preference} />)}
      </ol>
    </div>
  );
}
