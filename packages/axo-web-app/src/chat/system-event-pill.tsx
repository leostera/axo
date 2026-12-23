import { useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { highlight } from "./highlight.ts";
import { Icon } from "./icons.tsx";
import type { SystemEvent } from "./system-events.ts";
import { HoldRow } from "./tool-views.tsx";
import type { ChatMessage } from "./transcript.ts";
import { isVoiceMessage, VoiceMessage } from "./voice-playback.tsx";

function isCompactMetaTag(event: SystemEvent): boolean {
  const detail = event.detail;
  if (!detail || detail.length > 36) return false;
  // Short addresses (leo@clank.im), server names (Linear), or URIs without sentence spaces render as a subtle meta chip.
  return !/\s/.test(detail) || (event.category === "mail" && detail.includes("@") && !detail.includes(" · "));
}

/**
 * Expressive, collapsible event badge for machine-originated user turns
 * (`[mcpfs event: ...]`, `[Supervision: ...]`, `[Timer: ...]`, `[From a local program]`,
 * `[From Axo Session ...]`, `[From agent: ...]`).
 *
 * Renders as a compact, category-tinted pill when collapsed and expands into a crisp rounded
 * inspection card on click, keeping the complete structured prompt untouched for the LLM.
 */
export function SystemEventPill({ event, message, enter = false, renderMarkdown }: {
  event: SystemEvent;
  message: ChatMessage;
  enter?: boolean;
  renderMarkdown: (text: string) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const holdRow = useContext(HoldRow);
  const card = useRef<HTMLDivElement>(null);

  const toggle = () => {
    if (card.current) holdRow(card.current);
    setOpen(prev => !prev);
  };

  const fullSummary = event.detail ? `${event.title} — ${event.detail}` : event.title;
  const hasDetail = Boolean(event.detail);
  const detailIsTag = isCompactMetaTag(event);

  return (
    <div
      ref={card}
      className={`system-event-pill system-event-${event.kind} system-event-cat-${event.category} system-event-tone-${event.tone}${open ? " system-event-open" : ""}${enter ? " message-enter" : ""}`}
      data-testid="system-event-pill"
      data-event-kind={event.kind}
      data-event-category={event.category}
      data-event-tone={event.tone}
      data-record={message.at?.cursor}
      data-row-id={message.key}
    >
      <button
        type="button"
        className="system-event-toggle"
        aria-expanded={open}
        aria-label={fullSummary}
        onClick={toggle}
        data-testid="system-event-toggle"
      >
        {event.iconEmoji ? (
          <span
            className="system-event-icon system-event-icon-emoji"
            aria-hidden="true"
            data-testid="system-event-emoji"
            data-icon-emoji={event.iconEmoji}
          >
            {event.iconEmoji}
          </span>
        ) : (
          <span className="system-event-icon" aria-hidden="true">
            <Icon name={event.icon} size={13} />
          </span>
        )}
        <span
          className={hasDetail ? "system-event-title" : "system-event-title system-event-title-solo"}
          data-testid="system-event-title"
          title={event.title}
        >
          {event.title}
        </span>
        {event.detail ? (
          detailIsTag ? (
            <span
              className="system-event-detail system-event-detail-tag"
              data-testid="system-event-detail"
              title={event.detail}
            >
              {event.detail}
            </span>
          ) : (
            <>
              <span className="system-event-sep" aria-hidden="true">·</span>
              <span
                className="system-event-detail"
                data-testid="system-event-detail"
                title={event.detail}
              >
                {event.detail}
              </span>
            </>
          )
        ) : null}
        <span className="system-event-chevron" aria-hidden="true">
          <Icon name={open ? "chevronDown" : "chevronRight"} size={12} />
        </span>
      </button>
      {open ? (
        <SystemEventBody event={event} message={message} renderMarkdown={renderMarkdown} />
      ) : null}
    </div>
  );
}

function SystemEventBody({ event, message, renderMarkdown }: {
  event: SystemEvent;
  message: ChatMessage;
  renderMarkdown: (text: string) => ReactNode;
}) {
  const [copied, setCopied] = useState(false);
  const jsonTokens = useMemo(
    () => (event.jsonText ? highlight(event.jsonText, "json") : null),
    [event.jsonText],
  );
  const renderedBody = useMemo(
    () => (event.bodyText ? renderMarkdown(event.bodyText) : null),
    [event.bodyText, renderMarkdown],
  );

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  const copyRaw = () => {
    void navigator.clipboard?.writeText(event.rawText).then(() => setCopied(true), () => {});
  };

  const hasTimestampMeta = event.metadata.some(item => item.label === "Timestamp");
  const recordedTime = !hasTimestampMeta && message.timestamp
    ? new Date(message.timestamp).toLocaleString()
    : null;

  return (
    <div className="system-event-body" data-testid="system-event-body">
      {(event.metadata.length > 0 || recordedTime) ? (
        <dl className="system-event-meta">
          {event.metadata.map((item, index) => (
            <div key={`${item.label}:${index}`} className="system-event-meta-item">
              <dt>{item.label}</dt>
              <dd className={item.mono ? "mono" : undefined}>{item.value}</dd>
            </div>
          ))}
          {recordedTime ? (
            <div className="system-event-meta-item">
              <dt>Time</dt>
              <dd>{recordedTime}</dd>
            </div>
          ) : null}
        </dl>
      ) : null}

      {renderedBody ? (
        <div className="system-event-prose">{renderedBody}</div>
      ) : null}

      {jsonTokens ? (
        <pre className="system-event-json" aria-label="Event payload" data-testid="system-event-json">
          <code>
            {jsonTokens.map((token, at) => (
              token.kind === "plain"
                ? token.text
                : <span key={at} className={`tok-${token.kind}`}>{token.text}</span>
            ))}
          </code>
        </pre>
      ) : null}

      {message.images.length ? (
        <div className="message-images">
          {message.images.map((image, index) => <img key={index} src={image.src} alt="" />)}
        </div>
      ) : null}

      {message.files?.length ? (
        <div className="pending-files">
          {message.files.map((file, index) => isVoiceMessage(file) ? (
            <VoiceMessage key={file.hex + index} hex={file.hex} size={file.size} />
          ) : (
            <a key={file.hex + index} className="pending-file" href={`/api/v1/account/assets/${file.hex}`} download={file.name} title={`${file.mimeType} · ${file.size}`}>
              <Icon name="paperclip" size={13} />{file.name}
            </a>
          ))}
        </div>
      ) : null}

      <div className="system-event-footer">
        {event.wrappedByLocalProgram ? (
          <span className="system-event-note">Delivered via local program</span>
        ) : null}
        <div className="system-event-actions">
          {event.url ? (
            <a
              className="system-event-link"
              href={event.url}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="system-event-link"
            >
              <span>Open</span>
              <Icon name="northEast" size={12} />
            </a>
          ) : null}
          <button
            type="button"
            className="system-event-copy"
            onClick={copyRaw}
            aria-label={copied ? "Copied raw event" : "Copy raw event"}
          >
            <Icon name={copied ? "check" : "copy"} size={13} />
            <span>{copied ? "Copied" : "Copy raw"}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
