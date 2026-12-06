import { memo, useEffect, useMemo, useState } from "react";
import { parseMarkdown, type MarkdownBlock } from "./markdown.ts";
import { Markdown, Redactable, ShowRedactionMarkers } from "./message-views.tsx";
import { sharedSnapshotSchema, type Attachment, type SharedSnapshot, type WebviewDetails } from "@axo/protocol";
import { WidgetFrame } from "./widget-frame.tsx";
import { Icon, toolIcon } from "./icons.tsx";
import type { ToolActivity } from "./transcript.ts";
import "./shared-session.css";

type SharedMessage = SharedSnapshot["messages"][number];

/** Both the inlined JSON and the anonymous API pass through the same schema as the publisher. */
export function parseSnapshot(value: unknown): SharedSnapshot | null {
  const parsed = sharedSnapshotSchema.safeParse(value);
  if (!parsed.success) return null;
  const { messages, emoji } = parsed.data;
  if (messages.some(m => (m.role === "tool" && !m.tool) || (m.timestamp !== null && !Number.isFinite(new Date(m.timestamp).getTime())))) return null;
  return { ...parsed.data, emoji: emoji ?? emojiFromTitleTool(messages) };
}

/** The title tool's own bookkeeping: drawn as the header, not as a step. */
const TITLE_TOOL = "axo_set_title";

/** Shares from before the emoji was published: the title tool said it ("Session named 🐫 …"). */
function emojiFromTitleTool(messages: readonly SharedMessage[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role !== "tool" || message.tool?.name !== TITLE_TOOL) continue;
    const emoji = /^Session (?:named|renamed to) (\S+) /u.exec(message.tool.output)?.[1];
    if (emoji && /\p{Extended_Pictographic}/u.test(emoji)) return emoji;
  }
  return undefined;
}

/** The snapshot the Worker inlined into the page (sites/axo.leostera.dev/src/share-page.ts). */
function inlinedSnapshot(shareId: string): SharedSnapshot | null {
  const element = typeof document === "undefined" ? null : document.getElementById("axo-share-snapshot");
  if (!element?.textContent) return null;
  try {
    const inlined = JSON.parse(element.textContent) as { shareId?: unknown; snapshot?: unknown };
    return inlined.shareId === shareId ? parseSnapshot(inlined.snapshot) : null;
  } catch {
    return null;
  }
}

// ---- the conversation, as turns ----

interface Picture {
  name: string;
  href: string;
}

interface Step {
  key: string;
  tool: ToolActivity;
  pictures: Picture[];
}

type Turn =
  | { kind: "widget"; key: string; page: WebviewDetails; pictures: Picture[] }
  | { kind: "user" | "assistant" | "thinking"; key: string; blocks: MarkdownBlock[]; timestamp: number | null; pictures: Picture[] }
  | { kind: "steps"; key: string; tools: Step[] };

/** Reassemble adjacent reasoning from one Pi entry before parsing Markdown. The public wire has
 *  a per-row limit, so a thinking-part-N continuation can start in the middle of a word or fence. */
function* joinReasoning(messages: readonly SharedMessage[]): Generator<SharedMessage> {
  for (let i = 0; i < messages.length;) {
    const start = i;
    const first = messages[i++]!;
    if (first.role === "thinking") {
      const entry = first.id.replace(/#\d+$/, "");
      while (i < messages.length) {
        const next = messages[i]!;
        if (next.role !== "thinking" || next.timestamp !== first.timestamp) break;
        if (!/^thinking-part-\d+$/.test(next.id) && next.id.replace(/#\d+$/, "") !== entry) break;
        i++;
      }
    }
    if (i === start + 1) yield first;
    else {
      const parts = messages.slice(start, i);
      yield { ...first, text: parts.map(p => p.text).join(""), images: parts.flatMap(p => p.images) };
    }
  }
}

function turnsOf(messages: readonly SharedMessage[], shareId: string): Turn[] {
  const turns: Turn[] = [];
  for (const { id: key, role, text, timestamp, tool, images } of joinReasoning(messages)) {
    // Only an asset reference from the schema contributes to the path. Never load a URL from a transcript.
    const pictures = images.map(({ asset, name }: Attachment) => ({ name, href: `/api/public-sessions/${shareId}/images/${asset.slice(7)}` }));
    if (role === "tool") {
      if (!tool || (tool.name === TITLE_TOOL && !pictures.length)) continue;
      if (tool.page && tool.status === "completed") {
        turns.push({ kind: "widget", key, page: tool.page, pictures });
        continue;
      }
      const last = turns[turns.length - 1];
      const step = { key, tool, pictures };
      if (last?.kind === "steps") last.tools.push(step);
      else turns.push({ kind: "steps", key, tools: [step] });
    } else {
      turns.push({ kind: role, key, blocks: parseMarkdown(text), timestamp, pictures });
    }
  }
  return turns;
}

/** HEIC support depends on the browser. Keep the original available if decoding fails. */
function SharedPicture({ picture }: { picture: Picture }) {
  const [failed, setFailed] = useState(false);
  return failed
    ? <a className="share-picture-download" download={picture.name} href={picture.href}>Download {picture.name}</a>
    : <a className="share-picture" href={picture.href} target="_blank" rel="noopener noreferrer">
        <img src={picture.href} alt={picture.name} loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setFailed(true)} />
      </a>;
}

function SharedPictures({ pictures }: { pictures: Picture[] }) {
  return pictures.length ? <div className="share-pictures">
    {pictures.map((picture, i) => <SharedPicture key={`${picture.href}:${i}`} picture={picture} />)}
  </div> : null;
}

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
const timeFormat = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });
const fullFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "full", timeStyle: "short" });

function duration(milliseconds: number): string | null {
  const minutes = Math.round(milliseconds / 60_000);
  if (minutes < 1) return null;
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
}

const plural = (count: number, one: string, many = `${one}s`) => `${count.toLocaleString()} ${count === 1 ? one : many}`;

function Time({ at }: { at: number | null }) {
  if (at === null) return null;
  const date = new Date(at);
  return <time dateTime={date.toISOString()} title={fullFormat.format(date)}>{timeFormat.format(date)}</time>;
}

// ---- tool calls ----

/** Output lines shown before "Show all": enough to judge it, short enough to scroll past. */
const OUTPUT_PREVIEW_LINES = 20;

const lines = (text: string) => text ? text.replace(/\n$/, "").split("\n").length : 0;

/** What a call did, in one line: the command, or what it was pointed at. */
function toolSummary(tool: ToolActivity): string {
  const input = tool.command ?? tool.subtitle ?? "";
  return input.split("\n").find(line => line.trim())?.trim() ?? "";
}

const ToolStep = memo(function ToolStep({ tool, pictures }: Omit<Step, "key">) {
  const [full, setFull] = useState(false);
  const outputLines = lines(tool.output);
  const shown = full || outputLines <= OUTPUT_PREVIEW_LINES + 4
    ? tool.output
    : tool.output.split("\n").slice(0, OUTPUT_PREVIEW_LINES).join("\n");
  const summary = toolSummary(tool);
  const input = tool.command ?? tool.subtitle;
  return (
    <><details className={`share-tool share-tool-${tool.status} share-tool-kind-${tool.kind}`}>
      <summary>
        <Icon name="chevronRight" size={14} />
        <span className="share-tool-icon"><Icon name={toolIcon(tool)} size={15} /></span>
        <span className="share-tool-name">{tool.name}</span>
        <span className="share-tool-summary">{summary ? <Redactable text={tool.kind === "shell" ? `$ ${summary}` : summary} /> : null}</span>
        <span className="share-tool-meta">
          {tool.status === "failed" ? <span className="share-tool-failed">Failed</span>
            : tool.status === "running" ? <span>Running</span>
              : pictures.length ? plural(pictures.length, "image") : outputLines ? plural(outputLines, "line") : "No output"}
        </span>
      </summary>
      <div className="share-tool-body">
        {input ? (
          <section>
            <h4>Input</h4>
            <pre className="share-pre"><Redactable text={tool.kind === "shell" ? `$ ${input}` : input} /></pre>
          </section>
        ) : null}
        <section>
          <h4>Output</h4>
          {tool.output ? <pre className="share-pre share-output"><Redactable text={shown} /></pre> : !pictures.length && <p className="share-tool-empty">No output.</p>}
          {shown !== tool.output ? (
            <button className="share-show-more" onClick={() => setFull(true)}>Show all {plural(outputLines, "line")}</button>
          ) : null}
          {tool.outputTruncated ? <p className="share-tool-empty">The output was cut short when it was shared.</p> : null}
        </section>
      </div>
    </details><SharedPictures pictures={pictures} /></>
  );
});

/** Runs of this many steps or more start folded into one line, so the replies stay close together. */
const FOLD_STEPS_FROM = 4;

function Steps({ tools }: { tools: Step[] }) {
  const rows = <div className="share-steps-list">{tools.map(({ key, ...step }) => <ToolStep key={key} {...step} />)}</div>;
  if (tools.length < FOLD_STEPS_FROM || tools.some(step => step.pictures.length)) return rows;
  const counts = new Map<string, number>();
  for (const { tool } of tools) counts.set(tool.name, (counts.get(tool.name) ?? 0) + 1);
  const failed = tools.filter(({ tool }) => tool.status === "failed").length;
  return (
    <details className="share-steps">
      <summary>
        <Icon name="chevronRight" size={14} />
        <span className="share-steps-title">{plural(tools.length, "tool call")}</span>
        <span className="share-steps-breakdown">
          {[...counts].sort((a, b) => b[1] - a[1]).map(([name, count]) => count > 1 ? `${name} ×${count}` : name).join(" · ")}
        </span>
        {failed ? <span className="share-tool-failed">{failed} failed</span> : null}
      </summary>
      {rows}
    </details>
  );
}

// ---- the page ----

function Header({ snapshot, turns }: { snapshot: SharedSnapshot; turns: Turn[] }) {
  const times = snapshot.messages.map(message => message.timestamp).filter((at): at is number => at !== null);
  const took = times.length > 1 ? duration(Math.max(...times) - Math.min(...times)) : null;
  const toolCalls = turns.reduce((count, turn) => count + (turn.kind === "steps" ? turn.tools.length : turn.kind === "widget" ? 1 : 0), 0);
  const published = new Date(snapshot.publishedAt);
  const facts = [
    <time key="date" dateTime={published.toISOString()} title={fullFormat.format(published)}>{dateFormat.format(published)}</time>,
    snapshot.model ? <span key="model" title={`${snapshot.model.provider}/${snapshot.model.id}`}>{snapshot.model.name}</span> : null,
    toolCalls ? <span key="tools">{plural(toolCalls, "tool call")}</span> : null,
    took ? <span key="took">{took}</span> : null,
  ].filter(Boolean);
  return (
    <header className="share-header">
      <h1>
        {snapshot.emoji ? <span className="share-emoji" aria-hidden="true">{snapshot.emoji}</span> : null}
        <span>{snapshot.title}</span>
      </h1>
      <p className="share-facts">{facts.flatMap((fact, at) => at ? [<span key={`dot${at}`} aria-hidden="true"> · </span>, fact] : [fact])}</p>
      <p className="share-note">
        <Icon name="info" size={14} />
        <span>A Pi session from Axo. {snapshot.redaction === "none" ? "Published without redaction." : "Text and any recorded reasoning were redacted before publication."}
          {snapshot.messages.some(message => message.images.length > 0) && " Image pixels are unchanged."}</span>
      </p>
    </header>
  );
}

function TurnView({ turn, assistantName, shareId }: { turn: Turn; assistantName: string; shareId: string }) {
  switch (turn.kind) {
    case "user":
      return (
        <article className="share-turn share-user">
          <div className="share-role"><span className="share-role-dot" />User <Time at={turn.timestamp} /></div>
          <SharedPictures pictures={turn.pictures} />
          {turn.blocks.length > 0 && <div className="share-user-text"><Markdown blocks={turn.blocks} /></div>}
        </article>
      );
    case "assistant":
      return (
        <article className="share-turn share-assistant">
          <div className="share-role"><span className="share-role-dot" />{assistantName} <Time at={turn.timestamp} /></div>
          <Markdown blocks={turn.blocks} />
          <SharedPictures pictures={turn.pictures} />
        </article>
      );
    case "thinking":
      return <details className="share-turn share-reasoning">
        <summary>Recorded reasoning <Time at={turn.timestamp} /></summary>
        <Markdown blocks={turn.blocks} thinking />
        <SharedPictures pictures={turn.pictures} />
      </details>;
    case "widget": return <div><WidgetFrame page={turn.page} shareId={shareId} /><SharedPictures pictures={turn.pictures} /></div>;
    case "steps":
      return <div className="share-turn share-steps-turn"><Steps tools={turn.tools} /></div>;
  }
}

/** Opens every tool call and recorded reasoning fold, or closes them all: the button, and `e` on the keyboard. */
function toggleAllFolds(): boolean {
  const all = [...document.querySelectorAll<HTMLDetailsElement>(".share-transcript details")];
  const open = all.some(details => !details.open);
  for (const details of all) details.open = open;
  return open;
}

function TopBar({ transcriptHref }: { transcriptHref: string }) {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "e" || event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.target instanceof HTMLElement && event.target.closest("input, textarea, [contenteditable]")) return;
      setExpanded(toggleAllFolds());
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <nav className="share-bar" aria-label="Shared session">
      <a className="share-brand" href="/">axo</a>
      <span className="share-bar-label">Shared session</span>
      <span className="spacer" />
      <button className="share-bar-button share-bar-wide" onClick={() => setExpanded(toggleAllFolds())} title="Expand or collapse all tool calls and recorded reasoning (E)">
        {expanded ? "Collapse all" : "Expand all"}
      </button>
      <button className="share-bar-button" onClick={() => void navigator.clipboard?.writeText(location.href).then(() => setCopied(true), () => {})}>
        <Icon name={copied ? "check" : "copy"} size={15} /><span className="share-bar-wide">{copied ? "Copied" : "Copy link"}</span>
      </button>
      <a className="share-bar-button" href={transcriptHref} download title="Download as an ATXF transcript (JSON Lines)">
        <Icon name="arrowDown" size={15} /><span>.jsonl</span>
      </a>
    </nav>
  );
}

/** Read-only renderer for a published snapshot. It never connects to the account or host APIs. */
export function SharedSession({ shareId }: { shareId: string }) {
  const [snapshot, setSnapshot] = useState<SharedSnapshot | null>(() => inlinedSnapshot(shareId));
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (snapshot) return;
    let active = true;
    void fetch(`/api/public-sessions/${encodeURIComponent(shareId)}`, { credentials: "omit", headers: { Accept: "application/json" } })
      .then(async response => {
        if (!response.ok) throw new Error("Shared session not found");
        const parsed = parseSnapshot(await response.json());
        if (!parsed) throw new Error("Invalid shared session snapshot");
        if (active) setSnapshot(parsed);
      })
      .catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [shareId]);

  useEffect(() => {
    if (snapshot) document.title = `${snapshot.emoji ? `${snapshot.emoji} ` : ""}${snapshot.title} · Axo`;
  }, [snapshot]);

  const turns = useMemo(() => snapshot ? turnsOf(snapshot.messages, shareId) : [], [snapshot, shareId]);
  const transcriptHref = `${location.pathname.replace(/\/$/, "")}.jsonl`;

  if (failed) return <main className="share-state"><h1>This shared session isn’t available</h1><p>It may have been removed, or the link may be incorrect.</p></main>;
  if (!snapshot) return <main className="share-state" aria-live="polite">Loading shared session…</main>;

  const assistantName = snapshot.model?.name ?? "Assistant";
  return (
    <div className="share-page">
      <TopBar transcriptHref={transcriptHref} />
      <main className="share-column">
        <Header snapshot={snapshot} turns={turns} />
        <section className="share-transcript" aria-label="Conversation">
          <ShowRedactionMarkers.Provider value={snapshot.redaction !== "none"}>
            {turns.map(turn => <TurnView key={turn.key} turn={turn} shareId={shareId} assistantName={assistantName} />)}
          </ShowRedactionMarkers.Provider>
        </section>
        <footer className="share-footer">
          <span>Shared from <a href="/">Axo</a>, your agents on your Macs, from anywhere.</span>
          <a href={transcriptHref} download>Download the transcript (ATXF)</a>
        </footer>
      </main>
    </div>
  );
}
