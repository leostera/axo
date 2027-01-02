import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { ChatImage, ToolActivity, ToolInput } from "./transcript.ts";
import type { ToolGroupPlace } from "./tool-groups.ts";
import { toolPreview } from "./tool-groups.ts";
import { toolLabel, toolSummary } from "./tool-labels.ts";
import { highlight } from "./highlight.ts";
import { Icon, toolIcon } from "./icons.tsx";
import { useReturnToComposer } from "./composer-focus.tsx";

/**
 * Tells the conversation a row is about to change its size because the reader opened or folded
 * it: the row stays where it is, and what is below it moves, rather than the end staying put and
 * the row moving up under the reader's finger.
 */
export const HoldRow = createContext<(row: Element) => void>(() => {});

/** How many lines of a running tool's input show before it is opened. */
const PREVIEW_LINES = 3;
/** About as many lines as the open card's output box shows; more and it offers to show it all. */
const FOLDED_OUTPUT_LINES = 20;

/**
 * A tool the agent used: a row saying what it is and what it works on, in a block with the tools
 * used just before and after it.
 *
 * While it runs, the row shows the start of what it was given and the newest line of what it
 * printed. Tapped (running or not), it opens to all of what it was given and all it printed so
 * far, still coming in; "See full output" shows that output on its own, as big as the window.
 * What came back starts folded once it is done.
 */
export function ToolCard({ tool, working, enter, group, rowId }: {
  tool: ToolActivity; working: boolean; enter: boolean; group: ToolGroupPlace | null; rowId?: string;
}) {
  const [open, setOpen] = useState(false);
  const [viewing, setViewing] = useState(false);
  const holdRow = useContext(HoldRow);
  const card = useRef<HTMLDivElement>(null);
  const isMultiGroup = Boolean(group && group.count > 1);
  const groupExpanded = !isMultiGroup || Boolean(group?.expanded);
  const toggleGroup = () => {
    if (card.current) holdRow(card.current);
    group?.toggle?.();
  };
  const toggle = () => {
    if (card.current) holdRow(card.current);
    const next = !open;
    if (next && isMultiGroup) group?.pinOpen?.();
    setOpen(next);
  };

  if (isMultiGroup && !groupExpanded && !group?.first) return null;

  const running = tool.status === "running" && working;
  const label = !isMultiGroup
    ? toolSummary(tool.name, tool.status) : toolLabel(tool.name);
  const preview = toolPreview(tool);
  const input = tool.input ?? null;
  const place = !isMultiGroup
    ? " tool-alone"
    : !groupExpanded
      ? " tool-first tool-last tool-group-collapsed"
      : `${group?.first ? " tool-first" : ""}${group?.last ? " tool-last" : ""} tool-group-expanded`;
  const lastLine = running ? lastNonEmptyLine(tool.output) : "";
  // The start of what it was given, unless the row's line says all of it already.
  const glance = input && input.kind !== "args" && input.text.trim() !== preview ? firstLines(input.text, PREVIEW_LINES) : null;
  const lines = open && tool.output ? countLines(tool.output) : 0;
  const groupHeader = isMultiGroup && group?.first && group.title ? (
    <button
      type="button"
      className="tool-group-toggle"
      aria-expanded={groupExpanded}
      onClick={toggleGroup}
      data-testid="tool-group-toggle"
    >
      <Icon name="layers" size={14} />
      <span className="tool-group-title" data-testid="tool-group-title" title={group.title}>{group.title}</span>
      <span className="tool-status">
        {group.status === "completed" ? <span className="tool-badge done" aria-label="Completed"><Icon name="check" size={14} /></span>
          : group.status === "failed" ? <span className="tool-badge failed" aria-label="Failed"><Icon name="close" size={10} /></span>
            : <span className="spinner" aria-label="Running" />}
      </span>
      <Icon name={groupExpanded ? "chevronDown" : "chevronRight"} size={12} />
    </button>
  ) : null;

  if (isMultiGroup && !groupExpanded && group) {
    return (
      <div ref={card} className={`tool-card tool-${group.status}${place}${enter ? " message-enter" : ""}`}
        data-testid="tool-card" data-row-id={rowId}>
        {groupHeader}
        {group.images?.length ? (
          <div className="tool-group-images">
            {group.images.map((item, index) => <ToolImages key={item.callId ?? index} tool={item} />)}
          </div>
        ) : null}
        {group.files?.length ? (
          <div className="tool-group-files">
            {group.files.map((item, index) => <ToolFiles key={item.callId ?? index} tool={item} />)}
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div ref={card} className={`tool-card tool-${tool.status} tool-kind-${tool.kind}${place}${open ? " tool-open" : ""}${enter ? " message-enter" : ""}`}
      data-testid="tool-card" data-row-id={rowId}>
      {groupHeader}
      <button type="button" className="tool-row" aria-expanded={open} onClick={toggle} title={tool.name}
        aria-label={`${label}${preview ? ` ${preview}` : ""}${running ? ", running" : ""}`}>
        <Icon name={toolIcon(tool)} size={15} />
        <span className="tool-name" title={tool.name}>{label}</span>
        <span className="tool-preview">{preview}</span>
        <span className="tool-status">
          {tool.status === "completed" ? <span className="tool-badge done" aria-label="Completed"><Icon name="check" size={14} /></span>
            : tool.status === "failed" ? <span className="tool-badge failed" aria-label="Failed"><Icon name="close" size={10} /></span>
              : running ? <span className="spinner" aria-label="Running" /> : null}
        </span>
        <Icon name={open ? "chevronDown" : "chevronRight"} size={12} />
      </button>
      {tool.images?.length ? <ToolImages tool={tool} /> : null}
      {tool.files?.length ? <ToolFiles tool={tool} /> : null}
      {open ? (
        <div className="tool-body">
          <code className="tool-identifier" aria-label="Tool identifier">{tool.name}</code>
          {input ? <ToolInputView input={input} subtitle={tool.subtitle} /> : null}
          {tool.output ? <ToolOutput tool={tool} running={running} /> : running ? <p className="tool-note">Nothing printed yet.</p> : null}
          <div className="tool-actions">
            {running || lines > FOLDED_OUTPUT_LINES
              ? <button className="tool-action" onClick={() => setViewing(true)}>See full output ({lines} {lines === 1 ? "line" : "lines"})</button> : null}
            {tool.outputTruncated ? <span className="tool-note">Cut short here; the rest is on your host.</span> : null}
          </div>
        </div>
      ) : running && (glance || lastLine) ? (
        <div className="tool-glance">
          {glance ? <pre className="tool-input-preview">{glance}</pre> : null}
          {lastLine ? <div className="tool-last-line" data-testid="tool-last-line">{lastLine}</div> : null}
        </div>
      ) : null}
      {viewing ? <OutputViewer tool={tool} running={running} onClose={() => setViewing(false)} /> : null}
    </div>
  );
}

/**
 * The pictures a tool came back with, shown whether or not its row is open: for a screenshot or a
 * read image, the picture is what it came back with. Each opens as big as the window.
 */
function ToolImages({ tool }: { tool: ToolActivity }) {
  const [viewing, setViewing] = useState<ChatImage | null>(null);
  return (
    <div className="tool-images">
      {tool.images!.map((image, index) => (
        <button key={image.src.length > 200 ? index : image.src} className="tool-image" onClick={() => setViewing(image)}
          aria-label={`Open picture ${index + 1} from ${tool.name}`}>
          <img src={image.src} alt="" loading="lazy" />
        </button>
      ))}
      {viewing ? <ImageViewer image={viewing} title={`Picture from ${tool.name}`} onClose={() => setViewing(null)} /> : null}
    </div>
  );
}

/**
 * Non-image files a tool stored as account assets, shown whether or not its row is open so
 * saved files can be downloaded directly from the transcript.
 */
function ToolFiles({ tool }: { tool: ToolActivity }) {
  return (
    <div className="tool-files" data-testid="tool-files">
      {(tool.files ?? []).map((file, index) => (
        <a
          key={`${file.hex}-${index}`}
          className="tool-file"
          href={`/api/v1/account/assets/${file.hex}`}
          download={file.name}
          title={`${file.mimeType} · ${file.size}`}
        >
          <Icon name="paperclip" size={13} />
          <bdi className="tool-file-name">{file.name}</bdi>
          {file.size ? <span className="tool-file-size">{file.size}</span> : null}
        </a>
      ))}
    </div>
  );
}

function ImageViewer({ image, title, onClose }: { image: ChatImage; title: string; onClose: () => void }) {
  useReturnToComposer();
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);
  return createPortal(
    <div className="sheet-backdrop image-viewer" onClick={onClose} role="dialog" aria-modal="true" aria-label={title}>
      <img src={image.src} alt="" onClick={event => event.stopPropagation()} />
      <button className="circle-button image-viewer-close" onClick={onClose} aria-label={`Close ${title}`}><Icon name="close" size={16} /></button>
    </div>,
    document.body,
  );
}

/** What the tool was given, coloured as what it is: a command, a script, a diff, a file, arguments. */
function ToolInputView({ input, subtitle }: { input: ToolInput; subtitle: string | null }) {
  const language = input.kind === "command" ? "sh" : input.kind === "code" ? "js" : input.kind === "diff" ? "diff"
    : input.kind === "args" ? "json" : extension(subtitle);
  const text = input.kind === "command" ? `$ ${input.text}` : input.text;
  return <Highlighted className="tool-input" text={text} language={language} label="Input" />;
}

/** What it printed so far: the end of it stays in view while it runs. */
function ToolOutput({ tool, running }: { tool: ToolActivity; running: boolean }) {
  const box = useRef<HTMLPreElement>(null);
  useFollowEnd(box, tool.output, running);
  return (
    <pre ref={box} className="tool-output" aria-label="Output">
      <OutputText tool={tool} />
    </pre>
  );
}

function OutputText({ tool }: { tool: ToolActivity }) {
  if (tool.kind !== "edit" || tool.status === "failed") return <>{tool.output}</>;
  return <>{tool.output.split("\n").map((line, index) =>
    <span key={index} className={line.startsWith("+") ? "diff-add" : line.startsWith("-") ? "diff-remove" : undefined}>{line}{"\n"}</span>)}</>;
}

/** All of the output, as big as the window, still coming in while the tool runs. */
function OutputViewer({ tool, running, onClose }: { tool: ToolActivity; running: boolean; onClose: () => void }) {
  useReturnToComposer();
  const box = useRef<HTMLPreElement>(null);
  useFollowEnd(box, tool.output, running);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);
  const title = `${tool.name} output`;
  const lines = tool.output ? countLines(tool.output) : 0;
  return createPortal(
    <div className="sheet-backdrop" onClick={onClose}>
      <section className="sheet output-sheet" role="dialog" aria-modal="true" aria-label={title} onClick={event => event.stopPropagation()}>
        <header className="sheet-header">
          <span className="circle-placeholder" />
          <h2>{title}</h2>
          <button className="circle-button" onClick={onClose} aria-label={`Close ${title}`}><Icon name="close" size={16} /></button>
        </header>
        <p className="output-sheet-note">
          {toolPreview(tool) ? <span className="output-sheet-what">{toolPreview(tool)}</span> : null}
          <span>{lines} {lines === 1 ? "line" : "lines"}{running ? ", still running" : ""}</span>
        </p>
        <pre ref={box} className="tool-output output-sheet-text"><OutputText tool={tool} /></pre>
        {tool.outputTruncated ? <p className="tool-note">Cut short here; the rest is on your host.</p> : null}
      </section>
    </div>,
    document.body,
  );
}

function Highlighted({ className, text, language, label }: { className: string; text: string; language: string | null; label: string }) {
  const tokens = useMemo(() => highlight(text, language), [text, language]);
  return (
    <pre className={className} aria-label={label}>
      <code>{tokens.map((token, at) => token.kind === "plain" ? token.text : <span key={at} className={`tok-${token.kind}`}>{token.text}</span>)}</code>
    </pre>
  );
}

/**
 * Keeps the end of a box in view as text comes in while `running`, unless the reader scrolled up
 * in it to read.
 */
function useFollowEnd(box: RefObject<HTMLElement | null>, text: string, running: boolean): void {
  const following = useRef(true);
  useEffect(() => {
    const element = box.current;
    if (!element) return;
    const onScroll = () => { following.current = element.scrollHeight - element.scrollTop - element.clientHeight < 8; };
    element.addEventListener("scroll", onScroll, { passive: true });
    return () => element.removeEventListener("scroll", onScroll);
  }, [box]);
  useLayoutEffect(() => {
    const element = box.current;
    if (element && running && following.current) element.scrollTop = element.scrollHeight;
  }, [box, text, running]);
}

function firstLines(text: string, count: number): string {
  const lines = text.split("\n");
  return lines.length > count ? `${lines.slice(0, count).join("\n")}\n…` : text;
}

function countLines(text: string): number {
  let count = 1;
  for (let index = 0; index < text.length; index++) if (text.charCodeAt(index) === 10) count += 1;
  return count;
}

function lastNonEmptyLine(text: string): string {
  let end = text.length;
  while (end > 0) {
    const nl = text.lastIndexOf("\n", end - 1);
    const line = text.slice(nl + 1, end);
    if (line.trim()) return line;
    end = nl;
  }
  return "";
}

/** A file's language, by its extension: the subtitle is its path, maybe with a range after it. */
function extension(subtitle: string | null): string | null {
  const path = subtitle?.split(" · ")[0] ?? "";
  const dot = path.lastIndexOf(".");
  return dot > 0 ? path.slice(dot + 1) : null;
}
