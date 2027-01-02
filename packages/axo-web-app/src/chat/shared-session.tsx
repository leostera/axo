import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { parseMarkdown, type MarkdownBlock } from "./markdown.ts";
import { Markdown, Redactable, ShowRedactionMarkers } from "./message-views.tsx";
import { sharedSnapshotSchema, type Attachment, type SharedSnapshot, type WebviewDetails } from "@axo/protocol";
import { WidgetFrame } from "./widget-frame.tsx";
import { Icon, toolIcon } from "./icons.tsx";
import { parseSystemEventMessage, type SystemEvent } from "./system-events.ts";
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

interface SharedFile {
  name: string;
  href: string;
}

type MediaItem = { kind: "image"; file: SharedFile } | { kind: "video"; file: SharedFile };

function mediaOf({ images, videos }: SharedMessage, shareId: string): MediaItem[] {
  // Only schema-checked attachment hashes and the share ID from the route contribute to these URLs.
  const medium = (kind: MediaItem["kind"], { name, asset }: Pick<Attachment, "asset" | "name">): MediaItem => ({
    kind, file: { name, href: `/api/public-sessions/${shareId}/${kind}s/${asset.slice(7)}` },
  });
  return [...images.map(image => medium("image", image)), ...(videos ?? []).map(video => medium("video", video))];
}

interface Step {
  key: string;
  tool: ToolActivity;
  media: MediaItem[];
}

type Turn =
  | { kind: "widget"; key: string; page: WebviewDetails; media: MediaItem[] }
  | { kind: "systemEvent"; key: string; event: SystemEvent; blocks: MarkdownBlock[]; timestamp: number | null; media: MediaItem[] }
  | { kind: "user" | "assistant" | "thinking"; key: string; blocks: MarkdownBlock[]; timestamp: number | null; media: MediaItem[] }
  | { kind: "steps"; key: string; tools: Step[] };

/** Reassemble the wire pieces of one original reasoning block before parsing Markdown. The wire has
 *  a per-row limit, so a thinking-part-N continuation can start in the middle of a word or fence. */
function* joinReasoning(messages: readonly SharedMessage[]): Generator<SharedMessage> {
  for (let i = 0; i < messages.length;) {
    const start = i;
    const first = messages[i++]!;
    if (first.role === "thinking") {
      while (i < messages.length) {
        const next = messages[i]!;
        if (next.role !== "thinking" || next.timestamp !== first.timestamp) break;
        if (!/^thinking-part-\d+$/.test(next.id)) break;
        i++;
      }
    }
    if (i === start + 1) yield first;
    else {
      const parts = messages.slice(start, i);
      yield {
        ...first, text: parts.map(p => p.text).join(""),
        images: parts.flatMap(p => p.images), videos: parts.flatMap(p => p.videos ?? []),
      };
    }
  }
}

function turnsOf(messages: readonly SharedMessage[], shareId: string): Turn[] {
  const turns: Turn[] = [];
  for (const message of joinReasoning(messages)) {
    const { id: key, role, text, timestamp, tool } = message;
    const media = mediaOf(message, shareId);
    if (role === "tool") {
      if (!tool || (tool.name === TITLE_TOOL && !media.length)) continue;
      if (tool.page && tool.status === "completed") {
        turns.push({ kind: "widget", key, page: tool.page, media });
        continue;
      }
      const last = turns[turns.length - 1];
      const step = { key, tool, media };
      if (last?.kind === "steps") last.tools.push(step);
      else turns.push({ kind: "steps", key, tools: [step] });
    } else if (role === "user") {
      const event = parseSystemEventMessage(text, { structuredOrigin: message.origin });
      if (event) {
        turns.push({ kind: "systemEvent", key, event, blocks: event.bodyText ? parseMarkdown(event.bodyText) : [], timestamp, media });
      } else {
        turns.push({ kind: role, key, blocks: parseMarkdown(text), timestamp, media });
      }
    } else {
      turns.push({ kind: role, key, blocks: parseMarkdown(text), timestamp, media });
    }
  }
  return turns;
}

/** HEIC support depends on the browser. Keep the original available if decoding fails. */
function SharedPicture({ picture }: { picture: SharedFile }) {
  const [failed, setFailed] = useState(false);
  return failed
    ? <a className="share-picture-download" download={picture.name} href={picture.href}>Download {picture.name}</a>
    : <a className="share-picture" href={picture.href} target="_blank" rel="noopener noreferrer">
        <img src={picture.href} alt={picture.name} loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setFailed(true)} />
      </a>;
}

// One observer per document, not one decoder or observer per occurrence in a long transcript.
const pendingVideos = new WeakMap<Element, () => void>();
let videoVisibility: IntersectionObserver | undefined;
function watchVideo(button: HTMLButtonElement, activate: () => void) {
  if (typeof IntersectionObserver === "undefined") return; // The button still works.
  videoVisibility ??= new IntersectionObserver(entries => {
    for (const entry of entries) if (entry.isIntersecting) pendingVideos.get(entry.target)?.();
  });
  pendingVideos.set(button, activate);
  videoVisibility.observe(button);
  return () => { videoVisibility?.unobserve(button); pendingVideos.delete(button); };
}

function SharedVideo({ video }: { video: SharedFile }) {
  const [state, setState] = useState<"deferred" | "active" | "failed">("deferred");
  const observe = useCallback((button: HTMLButtonElement | null) => {
    if (button) return watchVideo(button, () => setState("active"));
  }, []);
  return <figure className="share-video">
    {state === "deferred" && <button ref={observe} className="share-video-load" onClick={() => setState("active")}>Load video</button>}
    {state === "active" && <video src={video.href} controls playsInline preload="metadata" aria-label={video.name} onError={() => setState("failed")} />}
    {state === "failed" && <p role="status">Can’t play this video here. Its format may be unsupported, or the shared file may be unavailable.</p>}
    <figcaption>
      <span>{video.name}</span>
      <a href={video.href} download={video.name} aria-label={`Download ${video.name}`}>Download</a>
    </figcaption>
  </figure>;
}

function SharedMedia({ media }: { media: MediaItem[] }) {
  return media.length ? <div className="share-media">
    {media.map(({ kind, file }, i) => kind === "image"
      ? <SharedPicture key={`${file.href}:${i}`} picture={file} />
      : <SharedVideo key={`${file.href}:${i}`} video={file} />)}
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

function mediaSummary(media: MediaItem[]): string {
  const videos = media.filter(item => item.kind === "video").length;
  const images = media.length - videos;
  return [images && plural(images, "image"), videos && plural(videos, "video")].filter(Boolean).join(" · ");
}

const ToolStep = memo(function ToolStep({ tool, media }: Omit<Step, "key">) {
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
              : media.length ? mediaSummary(media) : outputLines ? plural(outputLines, "line") : "No output"}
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
          {tool.output ? <pre className="share-pre share-output"><Redactable text={shown} /></pre> : !media.length && <p className="share-tool-empty">No output.</p>}
          {shown !== tool.output ? (
            <button className="share-show-more" onClick={() => setFull(true)}>Show all {plural(outputLines, "line")}</button>
          ) : null}
          {tool.outputTruncated ? <p className="share-tool-empty">The output was cut short when it was shared.</p> : null}
        </section>
      </div>
    </details><SharedMedia media={media} /></>
  );
});

/** Runs of this many steps or more start folded into one line, so the replies stay close together. */
const FOLD_STEPS_FROM = 4;

function Steps({ tools }: { tools: Step[] }) {
  const rows = <div className="share-steps-list">{tools.map(({ key, ...step }) => <ToolStep key={key} {...step} />)}</div>;
  if (tools.length < FOLD_STEPS_FROM || tools.some(step => step.media.length)) return rows;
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
          {snapshot.messages.some(message => message.images.length > 0) && " Image pixels are unchanged."}
          {snapshot.messages.some(message => message.videos?.length) && " Video frames, audio, and metadata are unchanged."}</span>
      </p>
    </header>
  );
}

function TurnView({ turn, assistantName, shareId }: { turn: Turn; assistantName: string; shareId: string }) {
  switch (turn.kind) {
    case "systemEvent":
      return (
        <div className="share-turn share-event-turn">
          <details
            className={`share-system-event system-event-cat-${turn.event.category} system-event-tone-${turn.event.tone}`}
            data-event-category={turn.event.category}
            data-event-tone={turn.event.tone}
          >
            <summary>
              <span className="system-event-icon" aria-hidden="true"><Icon name={turn.event.icon} size={13} /></span>
              <span className="share-event-title">{turn.event.title}</span>
              {turn.event.detail ? (
                <span className="share-event-detail">{turn.event.detail}</span>
              ) : null}
              <span className="share-event-meta"><Time at={turn.timestamp} /></span>
              <Icon name="chevronRight" size={12} />
            </summary>
            <div className="share-tool-body share-event-body">
              {turn.event.metadata.length ? (
                <dl className="system-event-meta">
                  {turn.event.metadata.map((item, index) => (
                    <div key={`${item.label}:${index}`} className="system-event-meta-item">
                      <dt>{item.label}</dt>
                      <dd className={item.mono ? "mono" : undefined}><Redactable text={item.value} /></dd>
                    </div>
                  ))}
                </dl>
              ) : null}
              {turn.blocks.length ? <Markdown blocks={turn.blocks} /> : null}
              {turn.event.jsonText ? <pre className="share-pre"><Redactable text={turn.event.jsonText} /></pre> : null}
              <SharedMedia media={turn.media} />
            </div>
          </details>
        </div>
      );
    case "user":
      return (
        <article className="share-turn share-user">
          <div className="share-role"><span className="share-role-dot" />User <Time at={turn.timestamp} /></div>
          <SharedMedia media={turn.media} />
          {turn.blocks.length > 0 && <div className="share-user-text"><Markdown blocks={turn.blocks} /></div>}
        </article>
      );
    case "assistant":
      return (
        <article className="share-turn share-assistant">
          <div className="share-role"><span className="share-role-dot" />{assistantName} <Time at={turn.timestamp} /></div>
          <Markdown blocks={turn.blocks} />
          <SharedMedia media={turn.media} />
        </article>
      );
    case "thinking":
      return <details className="share-turn share-reasoning">
        <summary>Recorded reasoning <Time at={turn.timestamp} /></summary>
        <Markdown blocks={turn.blocks} thinking />
        <SharedMedia media={turn.media} />
      </details>;
    case "widget": return <div><WidgetFrame page={turn.page} shareId={shareId} /><SharedMedia media={turn.media} /></div>;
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
          <span>Shared from <a href="/">Axo</a>, your agents on your hosts, from anywhere.</span>
          <a href={transcriptHref} download>Download the transcript (ATXF)</a>
        </footer>
      </main>
    </div>
  );
}
