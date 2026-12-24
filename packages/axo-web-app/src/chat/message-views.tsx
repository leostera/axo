import { createContext, Fragment, lazy, memo, Suspense, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { inlineSpans, parseMarkdown, type InlineSpan, type MarkdownBlock } from "./markdown.ts";
import { canAnswerQuestionHere, type ChatMessage, type ChatQuestion } from "./transcript.ts";
import { type AskedQuestion, type WaitingPrompt } from "./workbench.ts";
import { pendingLabel } from "./pi-controls.ts";
import { BranchMessage } from "./branches.tsx";
import { Icon } from "./icons.tsx";
import { highlight } from "./highlight.ts";
import { SystemEventPill } from "./system-event-pill.tsx";
import { parseSystemEventMessage } from "./system-events.ts";
import { ToolCard } from "./tool-views.tsx";
import { isVoiceMessage, VoiceMessage } from "./voice-playback.tsx";
import { WidgetFrame } from "./widget-frame.tsx";
import { webviewRoute } from "@axo/protocol";
import type { ToolGroupPlace } from "./tool-groups.ts";
import { noteRender } from "./render-count.ts";
import type { ElicitationContent, ElicitationHistoryEntry, InputFieldKind, McpFormProperty } from "@axo/protocol";
import "./elicitation-history.css";

// Most chats contain no equations. Load the typesetter and its local fonts on first use.
const Typeset = lazy(() => import("./typeset.tsx").catch(() => ({ default: ({ source }: { source: string }) => <>{source}</> })));

function Formula({ text, source, display = false }: { text: string; source: string; display?: boolean }) {
  const literal = <Redactable text={source} />;
  const body = text.length > 4096 || source.includes("[redacted:") ? literal :
    <Suspense fallback={literal}><Typeset text={text} source={source} display={display} /></Suspense>;
  return display
    ? <div className="md-equation" role="region" aria-label="Equation" tabIndex={0}>{body}</div>
    : <span className="md-inline-math">{body}</span>;
}

/** Inline formatting. Remote images are never fetched. */
function Inline({ text }: { text: string }) {
  return <Spans spans={inlineSpans(text)} />;
}

/** Whether words fade in as they arrive: only in a reply still being written. */
const FadeWords = createContext(false);

function Spans({ spans }: { spans: InlineSpan[] }) {
  const fade = useContext(FadeWords);
  return (
    <>
      {spans.map((span, index) => {
        switch (span.kind) {
          case "text": return <span key={index}>{fade ? <Words text={span.text} /> : <Redactable text={span.text} />}</span>;
          case "math": return <Formula key={index} text={span.text} source={span.source} />;
          case "code": return <code key={index}><Redactable text={span.text} /></code>;
          case "strong": return <strong key={index}><Spans spans={span.children} /></strong>;
          case "emphasis": return <em key={index}><Spans spans={span.children} /></em>;
          case "link": return <a key={index} href={span.href} target="_blank" rel="noreferrer noopener"><Spans spans={span.children} /></a>;
        }
      })}
    </>
  );
}

/** What `/axo-share` puts where it removed something: `[redacted:<kind>]` (packages/pi-axo/src/share.ts). */
const REDACTED = /\[redacted:([^\]\s]{1,64})\]/g;

/** In an as-is snapshot, a marker-shaped string is literal conversation text. */
export const ShowRedactionMarkers = createContext(true);

/** Text with each redaction drawn as a short marker; its kind is in the tooltip. */
export function Redactable({ text }: { text: string }) {
  const showMarkers = useContext(ShowRedactionMarkers);
  if (!showMarkers || !text.includes("[redacted:")) return <>{text}</>;
  const parts: ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(REDACTED)) {
    if (match.index > last) parts.push(text.slice(last, match.index));
    const kind = match[1]!.replace(/-/g, " ");
    parts.push(<span key={match.index} className="redacted" title={`Redacted before sharing: ${kind}`}>redacted</span>);
    last = match.index + match[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return <>{parts}</>;
}

/**
 * Text as words that each fade in once. Words keep their place as more arrive after them, so only
 * the new ones are mounted, and only they fade.
 */
function Words({ text }: { text: string }) {
  return <>{text.split(/(\s+)/).map((word, index) => word.trim() ? <span key={index} className="word-in">{word}</span> : word)}</>;
}

/**
 * A reply or its thinking as far as its words are out (the feed lets them out, RFD0040), its new
 * words fading in.
 */
function RevealedMarkdown({ text, thinking = false, fade }: { text: string; thinking?: boolean; fade: boolean }) {
  const blocks = useMemo(() => parseMarkdown(text), [text]);
  return <FadeWords.Provider value={fade}><Markdown blocks={blocks} thinking={thinking} /></FadeWords.Provider>;
}

/** A reply, drawn where its look changes: prose, headings, lists, quotes, tables, rules and code. */
export const Markdown = memo(function Markdown({ blocks, thinking = false }: { blocks: MarkdownBlock[]; thinking?: boolean }) {
  noteRender("Markdown");
  return (
    <div className={thinking ? "markdown thinking" : "markdown"}>
      {blocks.map((block, index) => {
        switch (block.kind) {
          case "paragraph": return <p key={index}><Inline text={block.text} /></p>;
          case "heading": {
            const Heading = `h${block.level + 1}` as "h2" | "h3" | "h4";
            return <Heading key={index}><Inline text={block.text} /></Heading>;
          }
          case "listItem":
            return (
              <div key={index} className="md-list-item" style={{ paddingLeft: `${block.depth * 1.2}em` }}>
                <span className="md-marker">{block.marker.kind === "bullet" ? (block.depth === 0 ? "•" : "◦") : `${block.marker.value}.`}</span>
                <span><Inline text={block.text} /></span>
              </div>
            );
          case "quote": return <blockquote key={index}><Inline text={block.text} /></blockquote>;
          case "rule": return <hr key={index} />;
          case "math": return <Formula key={index} text={block.text} source={block.source} display />;
          case "code": return <CodeBlock key={index} language={block.language} text={block.text} />;
          case "table":
            return (
              <div key={index} className="md-table" tabIndex={0} role="region" aria-label="Table">
                <table>
                  <thead><tr>{block.header.map((cell, at) => <th key={at}><Inline text={cell} /></th>)}</tr></thead>
                  <tbody>{block.rows.map((row, at) => <tr key={at}>{row.map((cell, column) => <td key={column}><Inline text={cell} /></td>)}</tr>)}</tbody>
                </table>
              </div>
            );
        }
      })}
    </div>
  );
});

/** A fenced block: coloured by its language, with its own copy button. */
const CodeBlock = memo(function CodeBlock({ language, text }: { language: string | null; text: string }) {
  const tokens = useMemo(() => highlight(text, language), [text, language]);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <div className="md-code">
      <div className="md-code-header">
        <span className="md-code-language">{language ?? ""}</span>
        <button className="md-code-copy" onClick={() => void navigator.clipboard?.writeText(text).then(() => setCopied(true), () => {})}
          aria-label={copied ? "Copied code" : "Copy code"}>
          <Icon name={copied ? "check" : "copy"} size={14} /><span>{copied ? "Copied" : "Copy"}</span>
        </button>
      </div>
      <pre><code>{tokens.map((token, at) => token.kind === "plain" ? token.text : <span key={at} className={`tok-${token.kind}`}>{token.text}</span>)}</code></pre>
    </div>
  );
});

const relative = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });

/** "3 days ago", "just now": how long since `milliseconds`. */
export function relativeTime(milliseconds: number, now = Date.now()): string {
  const seconds = Math.round((milliseconds - now) / 1000);
  const steps: Array<[Intl.RelativeTimeFormatUnit, number]> = [["year", 31_536_000], ["month", 2_592_000], ["week", 604_800], ["day", 86_400], ["hour", 3_600], ["minute", 60]];
  for (const [unit, size] of steps) if (Math.abs(seconds) >= size) return relative.format(Math.round(seconds / size), unit);
  return "just now";
}

function Timestamp({ milliseconds }: { milliseconds: number }) {
  const date = new Date(milliseconds);
  return <time className="message-time" dateTime={date.toISOString()} title={date.toLocaleString()}>{relativeTime(milliseconds)}</time>;
}

function CopyButton({ text, subject = "message" }: { text: string; subject?: string }) {
  const [copied, setCopied] = useState(false);
  const [copyError, showCopyError] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      showCopyError(false);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
      showCopyError(true);
    }
  };
  const label = `Copy ${subject}`;
  return <>
    <button type="button" className="plain-icon-button" disabled={!text} onClick={() => void copy()}
      aria-label={label} title={copied ? `Copied ${subject}` : label}>
      <Icon name={copied ? "check" : "copy"} size={15} />
    </button>
    {copyError && <small className="branch-error" role="alert">Copy unavailable</small>}
  </>;
}

/** How a message written while the chat is on screen is let out (see `RevealMarkdown`). */
/**
 * One message. `live` is the reply still being written; `enter` is a message that arrived while the
 * chat was on screen, which comes in with a short rise; `reveal` lets a reply's words out evenly.
 */
export const MessageView = memo(function MessageView({ message, working, live = false, enter = false, revealed = null, fade = true, group = null }: {
  message: ChatMessage; working: boolean; live?: boolean; enter?: boolean; fade?: boolean;
  /** A tool's place among the tools used one after another. */
  group?: ToolGroupPlace | null;
  /** How many characters of its words are out, while they are let out; null when it shows whole. */
  revealed?: number | null;
}) {
  // The one growing (being written, or its words let out) apart from the rest, which should not
  // render at all as it grows.
  noteRender(live || revealed !== null ? "Growing" : "Message");
  const entering = enter ? " message-enter" : "";
  const systemEvent = useMemo(
    () => (message.role === "user" && !message.skill
      ? parseSystemEventMessage(message.text, { origin: message.origin, structuredOrigin: message.structuredOrigin })
      : null),
    [message.role, message.skill, message.text, message.origin, message.structuredOrigin],
  );
  const text = (thinking: boolean) => revealed !== null
    ? <RevealedMarkdown text={message.text.slice(0, revealed)} thinking={thinking} fade={fade} />
    : <Markdown blocks={message.blocks} thinking={thinking} />;
  switch (message.role) {
    case "user":
      if (systemEvent) {
        return (
          <SystemEventPill
            event={systemEvent}
            message={message}
            enter={enter}
            renderMarkdown={body => <Markdown blocks={parseMarkdown(body)} />}
          />
        );
      }
      return (
        <BranchMessage message={message} className={`message user-message${entering}`}
          controls={<CopyButton text={message.text} />}
          time={message.timestamp ? <Timestamp milliseconds={message.timestamp} /> : null}>
          {message.images.length ? <div className="message-images">{message.images.map((image, index) => <img key={index} src={image.src} alt="" />)}</div> : null}
          {message.files?.length ? (
            <div className="pending-files">
              {message.files.map((file, index) => isVoiceMessage(file) ?
                <VoiceMessage key={file.hex + index} hex={file.hex} size={file.size} /> : (
                <a key={file.hex + index} className="pending-file" href={`/api/v1/account/assets/${file.hex}`} download={file.name} title={`${file.mimeType} · ${file.size}`}>
                  <Icon name="paperclip" size={13} />{file.name}
                </a>
              ))}
            </div>
          ) : null}
          {message.text ? <div className="user-bubble"><Markdown blocks={message.blocks} /></div> : null}
          {message.skill ? (
            <details className="user-skill">
              <summary>${message.skill.name}</summary>
              <pre><Redactable text={message.skill.instructions} /></pre>
            </details>
          ) : null}
        </BranchMessage>
      );
    case "assistant":
      return (
        <BranchMessage message={message} className={`message assistant-message${entering}`}
          controls={live ? null : <CopyButton text={message.text} />}
          time={!live && message.timestamp ? <Timestamp milliseconds={message.timestamp} /> : null}>
          {message.images.length ? <div className="message-images">{message.images.map((image, index) => <img key={index} src={image.src} alt="" />)}</div> : null}
          {text(false)}
          {message.widgets?.length ? (
            <div className="assistant-widgets">
              {message.widgets.map((widget, index) => (
                <WidgetFrame
                  key={`${widget.uri}:${index}`}
                  app={widget}
                  openHref={widget.asset ? webviewRoute(widget.asset) ?? undefined : undefined}
                />
              ))}
            </div>
          ) : null}
        </BranchMessage>
      );
    case "thinking":
      return (
        <div className={`message thinking-message${entering}`} data-row-id={message.key}>
          {text(true)}
        </div>
      );
    case "share": {
      const share = message.share;
      if (!share) return null;
      return <section className="share-status" aria-label="Session share" aria-live="polite" data-row-id={message.key}>
        <strong>{share.label}</strong>
        <span>{share.redacted ? "With redaction" : "Without redaction"}</span>
        {share.error && <p>{share.error}</p>}
        {share.url && <div><a href={share.url} target="_blank" rel="noopener noreferrer">Open</a> <CopyButton text={share.url} subject="link" /></div>}
      </section>;
    }
    case "notice":
    case "warning":
      return <div className={`message transcript-notice${message.role === "warning" ? " transcript-warning" : ""}${entering}`} data-row-id={message.key}>{message.text}</div>;
    case "tool":
      if (message.tool?.page && message.tool.status === "completed") {
        return <WidgetFrame page={message.tool.page} openHref={webviewRoute(message.tool.page.asset) ?? undefined} rowId={message.key} />;
      }
      if (message.tool?.mcpApp && message.tool.status === "completed") {
        const openHref = message.tool.mcpApp.asset ? webviewRoute(message.tool.mcpApp.asset) ?? undefined : undefined;
        return <WidgetFrame app={message.tool.mcpApp} openHref={openHref} rowId={message.key} />;
      }
      return message.tool ? <ToolCard tool={message.tool} working={working} enter={enter} group={group} rowId={message.key} /> : null;
  }
});

/** A message the agent has not recorded yet: sent from here, or queued in the log. */
export function PendingView({ prompt, onDismiss }: { prompt: WaitingPrompt; onDismiss: () => void }) {
  const blocks = useMemo(() => parseMarkdown(prompt.text), [prompt.text]);
  const optimistic = prompt.state === "sending" || prompt.state === "sent";
  return (
    <div className={optimistic ? "message user-message" : `message user-message pending pending-${prompt.state}`} data-testid="pending-prompt" data-row-id={`pending:${prompt.id}`}>
      {prompt.files.length ? (
        <div className="pending-files">
          {prompt.files.map((name, index) => <span key={`${index}:${name}`} className="pending-file"><Icon name="paperclip" size={13} />{name}</span>)}
        </div>
      ) : null}
      {prompt.text ? <div className="user-bubble"><Markdown blocks={blocks} /></div> : null}
      {!optimistic && <div className="pending-label">
        {prompt.state === "uncertain" || prompt.state === "failed" ? <Icon name="warning" size={14} /> : null}
        {pendingLabel(prompt)}
      </div>}
      {(prompt.state === "uncertain" || prompt.state === "failed") && prompt.mine ? (
        <div className="pending-actions">
          <button onClick={onDismiss}>Remove</button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * What a Mac's agent asks the person (RFD0029). Only the person can answer: the agent waits for
 * Yes or No, and an answer from any of their devices settles it everywhere.
 */
export function ElicitationCard({ question, canAnswer, onAnswer, inline = false }: {
  inline?: boolean;
  question: AskedQuestion;
  canAnswer: boolean;
  onAnswer: (action: "accept" | "decline", values?: Record<string, string>, content?: ElicitationContent) => void;
}) {
  const { elicitation, answering } = question;
  if (elicitation.kind === "input" && elicitation.input) return <InputCard question={question} canAnswer={canAnswer} onAnswer={onAnswer} />;
  if (elicitation.kind === "form" && elicitation.form) return <FormCard question={question} canAnswer={canAnswer} onAnswer={onAnswer} />;
  if (elicitation.kind === "url" && elicitation.url) return <UrlCard question={question} canAnswer={canAnswer} onAnswer={onAnswer} />;
  const disabled = !canAnswer || answering !== null;
  // Axo's computer-use gate asks before an action it stopped; only axod's own tools can say so.
  const title = elicitation.askedBy === "computerUse" ? "Axo asks before acting on your Mac" : "The agent asks you";
  const split = elicitation.message.search(/[?\n]/) + 1;
  const headline = elicitation.title || (split ? elicitation.message.slice(0, split).trim() : elicitation.message);
  const detail = elicitation.title ? elicitation.message : split ? elicitation.message.slice(split).trim() : "";
  return (
    <div className={inline ? "inline-approval" : "tool-card elicitation-card"} role="group" aria-label={title}>
      <div className="tool-heading">
        {!inline && <Icon name={elicitation.askedBy === "computerUse" ? "laptop" : "question"} size={18} />}
        <span>{inline ? (elicitation.askedBy === "computerUse" ? "Mac action · approval required" : "Approval required") : title}</span>
        {answering ? <span className="spinner" aria-hidden="true" /> : null}
      </div>
      {inline ? <><strong>{headline}</strong>{detail && <p>{detail}</p>}</> : <p className="elicitation-message">{elicitation.message}</p>}
      <div className="elicitation-actions">
        <button className="elicitation-button primary" disabled={disabled} onClick={() => onAnswer("accept")}>Yes</button>
        <button className="elicitation-button" disabled={disabled} onClick={() => onAnswer("decline")}>No</button>
      </div>
    </div>
  );
}

const AUTOCOMPLETE: Record<InputFieldKind, { type: string; autoComplete: string; inputMode?: "numeric" }> = {
  username: { type: "text", autoComplete: "username" },
  email: { type: "email", autoComplete: "username" },
  password: { type: "password", autoComplete: "current-password" },
  code: { type: "text", autoComplete: "one-time-code", inputMode: "numeric" },
  text: { type: "text", autoComplete: "off" },
};

/**
 * Values the agent must not see, for a form on the person's Mac (RFD0029). What it shows is the
 * Mac's own reading of the window; what the person types is sealed to that Mac before it leaves
 * this tab, and the agent only learns that the fields were filled.
 */
function InputCard({ question, canAnswer, onAnswer }: {
  question: AskedQuestion;
  canAnswer: boolean;
  onAnswer: (action: "accept" | "decline", values?: Record<string, string>) => void;
}) {
  const { elicitation, answering } = question;
  const input = elicitation.input!;
  const [values, setValues] = useState<Record<string, string>>({});
  const disabled = !canAnswer || answering !== null;
  const complete = input.fields.every(field => (values[field.id] ?? "") !== "");
  const title = "Axo asks you to sign in on your Mac";
  return (
    <form
      className="tool-card elicitation-card"
      aria-label={title}
      autoComplete="on"
      onSubmit={event => {
        event.preventDefault();
        if (disabled || !complete) return;
        onAnswer("accept", values);
        setValues({});
      }}
    >
      <div className="tool-heading">
        <Icon name="laptop" size={18} />
        <span className="tool-name">{title}</span>
        {answering ? <span className="spinner" aria-hidden="true" /> : null}
      </div>
      <p className="elicitation-place">
        <strong>{input.origin ?? input.window}</strong>
        <span>in {input.app}{input.submit ? `, then “${input.submit}”` : ""}</span>
      </p>
      {input.fields.map(field => {
        const hint = AUTOCOMPLETE[field.kind];
        return (
          <label key={field.id} className="elicitation-field">
            <span>{field.label || field.kind}</span>
            <input
              name={field.id}
              type={hint.type}
              autoComplete={hint.autoComplete}
              inputMode={hint.inputMode}
              maxLength={1000}
              disabled={disabled}
              value={values[field.id] ?? ""}
              onChange={event => setValues(current => ({ ...current, [field.id]: event.target.value }))}
            />
          </label>
        );
      })}
      <div className="elicitation-actions">
        <button type="submit" className="elicitation-button primary" disabled={disabled || !complete}>Fill in</button>
        <button type="button" className="elicitation-button" disabled={disabled} onClick={() => onAnswer("decline")}>Cancel</button>
      </div>
    </form>
  );
}

function enumOptionsOf(prop: McpFormProperty): Array<{ value: string; label: string }> | null {
  if (prop.type === "string") {
    if (prop.oneOf) return prop.oneOf.map(o => ({ value: o.const, label: o.title ?? o.const }));
    if (prop.enum) return prop.enum.map((v, i) => ({ value: v, label: prop.enumNames?.[i] ?? v }));
    return null;
  }
  if (prop.type === "array") {
    if ("anyOf" in prop.items && Array.isArray(prop.items.anyOf)) {
      return (prop.items.anyOf as Array<{ const: string; title?: string }>).map(o => ({ value: o.const, label: o.title ?? o.const }));
    }
    if ("enum" in prop.items && Array.isArray(prop.items.enum)) {
      return (prop.items.enum as string[]).map(v => ({ value: v, label: v }));
    }
  }
  return null;
}

function answerSummary({ question, action }: ElicitationHistoryEntry): string {
  if (action === "cancel") return "Cancelled";
  if (question.kind === "confirm") return action === "accept" ? "Yes" : "No";
  if (action === "decline") return "Declined";
  if (question.kind === "input") return "Sent privately";
  if (question.kind === "url") return "Done";
  return "Submitted";
}

function FormAnswer({ property, value }: { property: McpFormProperty; value: ElicitationContent[string] }) {
  if (typeof value === "boolean") return <>{value ? "Yes" : "No"}</>;
  const options = enumOptionsOf(property) ?? [];
  const selected = Array.isArray(value) ? value : [String(value)];
  const others = options.filter(option => !selected.includes(option.value));
  return <>
    <span>{selected.length === 0 ? "None" : selected.map((item, index) => (
      <Fragment key={item}>{index > 0 && ", "}<bdi>{options.find(option => option.value === item)?.label || item}</bdi></Fragment>
    ))}</span>
    {others.length > 0 && <details aria-label={property.title}>
      <summary>Other choices</summary>
      <ul>{others.map(option => <li key={option.value}>{option.label || option.value}</li>)}</ul>
    </details>}
  </>;
}

/** Completed requests are plain transcript text. Only accepted form fields can carry answers. */
export function ElicitationHistoryRow({ entry }: { entry: ElicitationHistoryEntry }) {
  const { question, action, content } = entry;
  const fields = question.kind === "form" && question.form && action === "accept" && content
    ? Object.entries(question.form.requestedSchema.properties).filter(([key]) => Object.hasOwn(content, key))
    : [];
  return (
    <div className="elicitation-history" role="group" aria-label={action === "cancel" ? "Cancelled question" : "Answered question"}>
      {question.askedBy === "computerUse" && <small>Mac action</small>}
      {question.title && question.title !== question.message && <strong>{question.title}</strong>}
      <p>{question.message}</p>
      <dl aria-label={fields.length > 0 ? "Your answer" : undefined}>
        {fields.length > 0 && content ? fields.map(([key, property]) => (
          <Fragment key={key}>
            <dt>{property.title || key}</dt>
            <dd><FormAnswer property={property} value={content[key]} /></dd>
          </Fragment>
        )) : <>
          <dt>{action === "cancel" ? "Status" : "Your answer"}</dt>
          <dd>{answerSummary(entry)}</dd>
        </>}
      </dl>
    </div>
  );
}

/** Standard MCP form-mode elicitation card (`requestedSchema` flat primitive fields). */
function FormCard({ question, canAnswer, onAnswer }: {
  question: AskedQuestion;
  canAnswer: boolean;
  onAnswer: (action: "accept" | "decline", values?: Record<string, string>, content?: ElicitationContent) => void;
}) {
  const { elicitation, answering } = question;
  const schema = elicitation.form!.requestedSchema;
  const entries = Object.entries(schema.properties);
  const required = new Set(schema.required ?? []);
  const [draft, setDraft] = useState<Record<string, unknown>>(() => {
    const initial: Record<string, unknown> = {};
    for (const [key, prop] of entries) {
      if (prop.default !== undefined) initial[key] = prop.default;
      else if (prop.type === "boolean") initial[key] = false;
      else if (prop.type === "array") initial[key] = [];
      else initial[key] = "";
    }
    return initial;
  });
  const disabled = !canAnswer || answering !== null;
  const title = elicitation.title || "The agent requests details";

  const buildContent = (): ElicitationContent | null => {
    const content: ElicitationContent = {};
    for (const [key, prop] of entries) {
      const raw = draft[key];
      const isRequired = required.has(key);
      if (prop.type === "boolean") {
        content[key] = Boolean(raw);
      } else if (prop.type === "array") {
        const arr = Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : [];
        if (isRequired && arr.length === 0) return null;
        if (prop.minItems !== undefined && arr.length < prop.minItems) return null;
        if (prop.maxItems !== undefined && arr.length > prop.maxItems) return null;
        if (arr.length > 0 || isRequired) content[key] = arr;
      } else if (prop.type === "number" || prop.type === "integer") {
        const str = String(raw ?? "").trim();
        if (!str) {
          if (isRequired) return null;
          continue;
        }
        const n = Number(str);
        if (!Number.isFinite(n)) return null;
        if (prop.type === "integer" && !Number.isInteger(n)) return null;
        if (prop.minimum !== undefined && n < prop.minimum) return null;
        if (prop.maximum !== undefined && n > prop.maximum) return null;
        content[key] = n;
      } else {
        const str = String(raw ?? "");
        if (!str) {
          if (isRequired) return null;
          continue;
        }
        if (prop.minLength !== undefined && str.length < prop.minLength) return null;
        if (prop.maxLength !== undefined && str.length > prop.maxLength) return null;
        content[key] = str;
      }
    }
    return content;
  };

  const validContent = buildContent();

  return (
    <form
      className="tool-card elicitation-card elicitation-form-card"
      aria-label={title}
      onSubmit={event => {
        event.preventDefault();
        if (disabled || !validContent) return;
        onAnswer("accept", undefined, validContent);
      }}
    >
      <div className="tool-heading">
        <Icon name="question" size={18} />
        <span className="tool-name">{title}</span>
        {answering ? <span className="spinner" aria-hidden="true" /> : null}
      </div>
      <p className="elicitation-message">{elicitation.message}</p>
      <div className="elicitation-fields">
        {entries.map(([key, prop]) => {
          const label = prop.title || key;
          const isReq = required.has(key);
          const options = enumOptionsOf(prop);
          if (prop.type === "boolean") {
            return (
              <label key={key} className="elicitation-checkbox">
                <input
                  type="checkbox"
                  name={key}
                  disabled={disabled}
                  checked={Boolean(draft[key])}
                  onChange={event => setDraft(cur => ({ ...cur, [key]: event.target.checked }))}
                />
                <span className="elicitation-checkbox-text">
                  <strong>{label}</strong>
                  {prop.description ? <small>{prop.description}</small> : null}
                </span>
              </label>
            );
          }
          if (prop.type === "array" && options) {
            const selected = Array.isArray(draft[key]) ? (draft[key] as string[]) : [];
            return (
              <fieldset key={key} className="elicitation-fieldset">
                <legend className="elicitation-label">{label}{isReq ? <span className="elicitation-required"> *</span> : null}</legend>
                <div className="elicitation-choices">
                  {options.map(opt => (
                    <label key={opt.value} className="elicitation-checkbox compact">
                      <input
                        type="checkbox"
                        disabled={disabled}
                        checked={selected.includes(opt.value)}
                        onChange={event => {
                          const next = event.target.checked
                            ? [...selected, opt.value]
                            : selected.filter(v => v !== opt.value);
                          setDraft(cur => ({ ...cur, [key]: next }));
                        }}
                      />
                      <span>{opt.label}</span>
                    </label>
                  ))}
                </div>
              </fieldset>
            );
          }
          if (prop.type === "string" && options) {
            return (
              <label key={key} className="elicitation-field">
                <span className="elicitation-label">{label}{isReq ? <span className="elicitation-required"> *</span> : null}</span>
                <select
                  name={key}
                  disabled={disabled}
                  required={isReq}
                  value={String(draft[key] ?? "")}
                  onChange={event => setDraft(cur => ({ ...cur, [key]: event.target.value }))}
                >
                  <option value="">Select…</option>
                  {options.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
                </select>
                {prop.description ? <span className="elicitation-note">{prop.description}</span> : null}
              </label>
            );
          }
          const inputType = prop.type === "number" || prop.type === "integer"
            ? "number"
            : prop.type === "string" && prop.format === "email"
              ? "email"
              : prop.type === "string" && prop.format === "uri"
                ? "url"
                : prop.type === "string" && prop.format === "date"
                  ? "date"
                  : prop.type === "string" && prop.format === "date-time"
                    ? "datetime-local"
                    : "text";
          return (
            <label key={key} className="elicitation-field">
              <span className="elicitation-label">{label}{isReq ? <span className="elicitation-required"> *</span> : null}</span>
              <input
                name={key}
                type={inputType}
                step={prop.type === "integer" ? "1" : prop.type === "number" ? "any" : undefined}
                min={prop.type === "number" || prop.type === "integer" ? prop.minimum : undefined}
                max={prop.type === "number" || prop.type === "integer" ? prop.maximum : undefined}
                minLength={prop.type === "string" ? prop.minLength : undefined}
                maxLength={prop.type === "string" ? (prop.maxLength ?? 2000) : undefined}
                placeholder={prop.description}
                required={isReq}
                disabled={disabled}
                value={String(draft[key] ?? "")}
                onChange={event => setDraft(cur => ({ ...cur, [key]: event.target.value }))}
              />
            </label>
          );
        })}
      </div>
      <div className="elicitation-actions">
        <button type="button" className="elicitation-button" disabled={disabled} onClick={() => onAnswer("decline")}>Decline</button>
        <button type="submit" className="elicitation-button primary" disabled={disabled || !validContent}>{answering === "accept" ? "Submitting…" : "Submit"}</button>
      </div>
    </form>
  );
}

/** Standard MCP URL-mode elicitation card: shows verified origin and opens out-of-band link. */
function UrlCard({ question, canAnswer, onAnswer }: {
  question: AskedQuestion;
  canAnswer: boolean;
  onAnswer: (action: "accept" | "decline", values?: Record<string, string>, content?: ElicitationContent) => void;
}) {
  const { elicitation, answering } = question;
  const targetUrl = elicitation.url!.url;
  const origin = (() => { try { return new URL(targetUrl).origin; } catch { return targetUrl; } })();
  const disabled = !canAnswer || answering !== null;
  const title = elicitation.title || "External action required";
  return (
    <div className="tool-card elicitation-card elicitation-form-card" role="group" aria-label={title}>
      <div className="tool-heading">
        <Icon name="question" size={18} />
        <span className="tool-name">{title}</span>
        {answering ? <span className="spinner" aria-hidden="true" /> : null}
      </div>
      <p className="elicitation-message">{elicitation.message}</p>
      <a className="elicitation-url-row" href={targetUrl} target="_blank" rel="noopener noreferrer">
        <span className="elicitation-url-origin">{origin}</span>
        <span className="elicitation-url-cta">Open ↗</span>
      </a>
      <div className="elicitation-actions">
        <button type="button" className="elicitation-button" disabled={disabled} onClick={() => onAnswer("decline")}>Decline</button>
        <button type="button" className="elicitation-button primary" disabled={disabled} onClick={() => onAnswer("accept")}>{answering === "accept" ? "Confirming…" : "Done"}</button>
      </div>
    </div>
  );
}

/** What the agent is asking, with a way to answer it from here when that can be done. */
export function QuestionCard({ question, canAnswer, onAnswer }: {
  question: ChatQuestion;
  canAnswer: boolean;
  onAnswer: (answer: { kind: "yes" } | { kind: "no" } | { kind: "text"; text: string }) => void;
}) {
  const [text, setText] = useState("");
  if (!canAnswerQuestionHere(question)) return null;
  const title = question.title;
  const skip = <button className="question-skip" disabled={!canAnswer} onClick={() => onAnswer({ kind: "no" })}>Skip</button>;
  return (
    <div className="question-card" role="group" aria-label={title}>
      <p className="question-title"><Icon name="question" size={20} /><span>{title}</span></p>
      {question.kind === "confirm" ? (
        <div className="question-buttons">
          <button className="pill-button primary" disabled={!canAnswer} onClick={() => onAnswer({ kind: "yes" })}>Yes</button>
          <button className="pill-button" disabled={!canAnswer} onClick={() => onAnswer({ kind: "no" })}>No</button>
        </div>
      ) : question.kind === "input" ? (
        <>
          <form className="question-input" onSubmit={event => {
            event.preventDefault();
            if (canAnswer && text.trim()) {
              onAnswer({ kind: "text", text: text.trim() });
              setText("");
            }
          }}>
            <input value={text} onChange={event => setText(event.target.value)} placeholder="Your answer" aria-label="Your answer" />
            <button className="pill-button primary" disabled={!canAnswer || !text.trim()}>Send</button>
          </form>
          {skip}
        </>
      ) : null}
    </div>
  );
}
