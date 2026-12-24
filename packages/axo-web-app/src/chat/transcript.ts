import { axoWidgetUri, messageOriginSchema, type MessageOrigin, type WebviewDetails } from "@axo/protocol";
import { expandedSkill } from "./skills.ts";
import { parseShareStatus, type ShareStatus } from "./share-status.ts";
import { parseMarkdown, type MarkdownBlock } from "./markdown.ts";
import { extractAssistantWidgets, extractToolUi, type McpAppWidget } from "./mcp-apps.ts";

export type { McpAppWidget };

/**
 * A conversation as the host's records tell it: a port of the phone's `ChatTranscript`. The
 * records are the lines of the agent's transcript (RFD0018), read by `entryOf`, the only part
 * that knows the format. Whole messages make the conversation; progress slots show the reply
 * being written, a running tool's output and a question, until a record says what came of them.
 * A tool's result is not a message of its own: it fills in the tool that asked.
 */
export type ToolKind = "shell" | "edit" | "file" | "search" | "generic";
export type ToolStatus = "running" | "completed" | "failed";

export interface ToolActivity {
  readonly callId: string | null;
  readonly name: string;
  readonly kind: ToolKind;
  /** The file or pattern the tool works on. */
  readonly subtitle: string | null;
  /** The shell command, for shell tools. */
  readonly command: string | null;
  readonly status: ToolStatus;
  readonly output: string;
  /** Cut short to cross the wire; the Mac has all of it. */
  readonly outputTruncated: boolean;
  /** What it was given, to show: none for a shared Session's tools, which do not carry it. */
  readonly input?: ToolInput | null;
  /**
   * The pictures it came back with: those in its result (a read of an image), and image assets its
   * output names (a computer tool's screenshot, which codemode prints as an attachment).
   */
  readonly images?: readonly ChatImage[];
  /** Non-image files saved as account assets by this tool (RFD0030). */
  readonly files?: readonly ChatFile[];
  /** An interactive page this tool stored. Rendered instead of the tool card. */
  readonly page?: WebviewDetails | null;
  /** An MCP App or `ui://axo/widget/<sha256>` UI resource produced by this tool. */
  readonly mcpApp?: McpAppWidget | null;
}

/**
 * What a tool was given, as it reads best: a shell command, a script (codemode), the change an
 * edit makes, the file a write writes, or else its arguments.
 */
export interface ToolInput {
  readonly kind: "command" | "code" | "diff" | "text" | "args";
  /** For a diff, one line per changed line, starting `-` or `+`. */
  readonly text: string;
}

export interface ChatImage {
  readonly src: string;
}

/** A file attached to a prompt (RFD0030), kept in the account's assets. */
export interface ChatFile {
  readonly name: string;
  readonly mimeType: string;
  readonly size: string;
  /** The asset's 64 hex digits: `/api/v1/account/assets/<hex>` downloads it. */
  readonly hex: string;
}

export type ChatRole = "user" | "assistant" | "thinking" | "tool" | "notice" | "warning" | "share";

export interface ChatMessage {
  /** Stable across reloads: the event that made it. */
  readonly id: string;
  /**
   * Stable from the first word of a reply to its record: what the screen keys it by, so a reply
   * written out live carries on as the same message once it is recorded. Pi stamps a reply when it
   * starts, and its progress and its record carry the same stamp.
   */
  readonly key: string;
  /** All pieces of a committed reply share its cloud record. No anchor on live or cached rows. */
  readonly at?: { cursor: number; hash: string };
  readonly role: ChatRole;
  readonly share?: ShareStatus;
  readonly skill?: { name: string; instructions: string };
  readonly commandId?: string;
  readonly text: string;
  readonly blocks: MarkdownBlock[];
  /** Milliseconds since 1970, as Pi recorded it. */
  readonly timestamp: number | null;
  readonly tool: ToolActivity | null;
  readonly images: ChatImage[];
  /** Files attached to a person's message that the model read as a path, not inline. */
  readonly files?: ChatFile[];
  /** Also true for a remote image omitted from the display payload. */
  readonly hasAttachments?: boolean;
  /** Optional structured origin recorded on machine-originated turns (e.g. mcpfs, supervision, timer). */
  readonly origin?: string;
  /** First-class structured origin persisted as `axoOrigin` on `pi/3` records (zero regex parsing). */
  readonly structuredOrigin?: MessageOrigin;
  /** Inline `ui://axo/widget/<sha256>` widgets referenced by an assistant message. */
  readonly widgets?: readonly McpAppWidget[];
}

export type QuestionKind = "confirm" | "input" | "select" | "editor" | "custom";
export interface ChatQuestion {
  readonly kind: QuestionKind;
  readonly title: string | null;
}

/** A terminal-only progress marker is not a remotely answerable question. */
export function canAnswerQuestionHere(question: ChatQuestion): question is ChatQuestion & { readonly kind: "confirm" | "input"; readonly title: string } {
  return (question.kind === "confirm" || question.kind === "input") && Boolean(question.title?.trim());
}

interface ToolResult {
  status: ToolStatus;
  output: string;
  truncated: boolean;
  images: ChatImage[];
  files: ChatFile[];
  page?: WebviewDetails | null;
  mcpApp?: McpAppWidget | null;
}

export function toolKind(name: string): ToolKind {
  switch (name) {
    case "bash": return "shell";
    case "edit": case "write": return "edit";
    case "read": return "file";
    case "grep": case "find": case "ls": case "search": return "search";
    default: return "generic";
  }
}

const questionKinds = new Set<QuestionKind>(["confirm", "input", "select", "editor", "custom"]);

/** One durable record: its place in the Session and its raw line. */
export interface TranscriptRecord {
  readonly cursor: number;
  /** Cached previews omit hashes and cannot be used as branch points. */
  readonly hash?: string;
  readonly id: string | null;
  readonly format: string;
  readonly line: string;
}

/**
 * The custom entry the Session's Pi writes just before a client's prompt (RFD0024): its
 * `commandId`, which says which pending message the user message after it is.
 */
export const RECEIPT_ENTRY = "axo.command";

/**
 * The custom entry the Session's Pi writes when it accepts a client's prompt it cannot take at
 * once (RFD0033). Until its receipt follows, the prompt waits: after the reply, or as a steer.
 */
export const QUEUED_ENTRY = "axo.command.queued";

/** Pi removed a queued prompt without writing a user message. */
export const CANCELLED_ENTRY = "axo.command.cancelled";

/**
 * When a working agent takes a message: `interrupt` (Send's tap) stops the reply and answers this
 * now; `steer` joins the reply at its next step; `followUp` waits for it to finish.
 */
export type Delivery = "interrupt" | "followUp" | "steer";

/** A client's prompt the log holds, waiting for Pi. */
export interface QueuedPrompt {
  readonly commandId: string;
  readonly delivery: Delivery;
  readonly text: string;
  /** The names of the files that go with it. */
  readonly files: readonly string[];
  /** Optional first-class structured origin carried by `axo.command.queued`. */
  readonly origin?: MessageOrigin;
}

/** A record as the conversation sees it: a message, a client's receipt or queued prompt, or nothing to show. */
type Entry =
  | { kind: "message"; id: string; message: Record<string, unknown>; axoOrigin?: MessageOrigin }
  | { kind: "share"; status: ShareStatus }
  | { kind: "receipt"; commandId: string }
  | { kind: "cancelled"; commandId: string }
  | { kind: "queued"; prompt: QueuedPrompt }
  | { kind: "compaction"; id: string }
  | { kind: "other" };

/** The format adapter for `pi/3`: Pi's session file entries. */
export function entryOf(record: TranscriptRecord): Entry {
  if (record.format !== "pi/3") return { kind: "other" };
  let value: unknown;
  try {
    value = JSON.parse(record.line);
  } catch {
    return { kind: "other" };
  }
  const entry = asObject(value);
  if (entry?.type === "custom" && entry.customType === "axo_share_status") {
    const status = parseShareStatus(asObject(entry.data));
    return status ? { kind: "share", status } : { kind: "other" };
  }
  if (entry?.type === "compaction") return { kind: "compaction", id: typeof entry.id === "string" ? entry.id : `#${record.cursor}` };
  if (entry?.type === "custom" && (entry.customType === RECEIPT_ENTRY || entry.customType === CANCELLED_ENTRY)) {
    const commandId = asObject(entry.data)?.commandId;
    if (typeof commandId !== "string") return { kind: "other" };
    return { kind: entry.customType === RECEIPT_ENTRY ? "receipt" : "cancelled", commandId };
  }
  if (entry?.type === "custom" && entry.customType === QUEUED_ENTRY) {
    const data = asObject(entry.data);
    if (typeof data?.commandId !== "string") return { kind: "other" };
    const files = (Array.isArray(data.attachments) ? data.attachments : [])
      .map(raw => asObject(raw)?.name).filter((name): name is string => typeof name === "string");
    const rawOrigin = data.axoOrigin ?? data.origin;
    const parsedOrigin = rawOrigin !== undefined ? messageOriginSchema.safeParse(rawOrigin) : null;
    const origin = parsedOrigin?.success ? parsedOrigin.data : undefined;
    return {
      kind: "queued",
      prompt: {
        commandId: data.commandId,
        delivery: data.delivery === "steer" || data.delivery === "interrupt" ? data.delivery : "followUp",
        text: typeof data.text === "string" ? data.text : "",
        files,
        ...(origin ? { origin } : {}),
      },
    };
  }
  const message = asObject(entry?.message);
  if (entry?.type !== "message" || !message) return { kind: "other" };
  const rawOrigin = entry.axoOrigin ?? message.axoOrigin;
  const parsedOrigin = rawOrigin !== undefined ? messageOriginSchema.safeParse(rawOrigin) : null;
  const axoOrigin = parsedOrigin?.success ? parsedOrigin.data : undefined;
  return {
    kind: "message",
    id: typeof entry.id === "string" ? entry.id : `#${record.cursor}`,
    message,
    ...(axoOrigin ? { axoOrigin } : {}),
  };
}

export class ChatTranscript {
  messages: ChatMessage[] = [];
  /** Pi is working on a reply, as the host last said. */
  working = false;
  /** The reply Pi is writing, as far as it has got; gone once it is whole. */
  live: ChatMessage[] = [];
  question: ChatQuestion | null = null;
  /** The records held, oldest first, without gaps. */
  records: TranscriptRecord[] = [];
  /** Retired commandId → user entry id, or null for cancellations and commands with no user message. */
  delivered = new Map<string, string | null>();
  /** The clients' prompts the log holds that Pi has not taken yet, oldest first (RFD0033). */
  queued: QueuedPrompt[] = [];
  /** The entry id of the newest user message: the turn a stop names while Pi works. */
  lastUserEntry: string | null = null;
  /** A receipt whose user message has not been read yet. */
  private receipt: string | null = null;
  private results = new Map<string, ToolResult>();
  /** Raw arguments of in-flight tool calls, retained only until matched so MCP Apps receive `tool-input`. */
  private pendingToolArgs = new Map<string, Record<string, unknown>>();
  /**
   * When each recorded reply was started, as Pi stamps it. A reply's progress carries the same
   * stamp, so a snapshot that arrives after its record (or is replayed on reopening) is known.
   */
  private recordedReplies = new Set<number>();
  /** Running tools' output so far, by call id. */
  private toolOutput = new Map<string, string>();
  /** Tool calls from the current turn whose results have not arrived yet. */
  private activeTurnTools = new Set<string>();
  /** Current turn has a tool call without a callId, awaiting a terminal assistant reply. */
  private unidentifiedOpenTool = false;
  /** Settlement state of the latest turn in the durable transcript. */
  private turnPhase: "settled" | "awaitingAssistant" | "runningTools" | "awaitingAfterTools" = "settled";

  /** Whether any tool call in the current turn has no recorded result yet. */
  get hasRunningTools(): boolean {
    return this.activeTurnTools.size > 0 || this.unidentifiedOpenTool;
  }

  /** Whether live streaming message or tool output progress is active. */
  get hasLiveProgress(): boolean {
    return this.live.length > 0 || this.toolOutput.size > 0;
  }

  /** Whether the latest turn in the durable transcript has not reached a terminal assistant reply. */
  get hasUnsettledTurn(): boolean {
    return this.turnPhase !== "settled";
  }

  /** The first cursor held, or null when none is. */
  get firstCursor(): number | null {
    return this.records[0]?.cursor ?? null;
  }

  /** The last cursor held: what the next record follows. */
  get lastCursor(): number {
    return this.records.at(-1)?.cursor ?? 0;
  }

  /** Records after the last held; any already held are skipped. */
  append(records: readonly TranscriptRecord[]): void {
    for (const record of records) {
      if (record.cursor <= this.lastCursor) continue;
      this.records.push(record);
      this.applyRecord(record);
    }
  }

  /** Records before the first held, oldest first. */
  prepend(records: readonly TranscriptRecord[]): void {
    const first = this.firstCursor ?? Number.MAX_SAFE_INTEGER;
    const older = records.filter(record => record.cursor < first);
    if (!older.length) return;
    this.records = [...older, ...this.records];
    this.rebuild();
  }

  /** The host's copy was cut back: everything after `keep` goes. */
  cut(keep: number): void {
    if (this.lastCursor <= keep) return;
    this.records = this.records.filter(record => record.cursor <= keep);
    this.rebuild();
  }

  /**
   * A progress slot's newest snapshot, or null to clear it: `"message"` is the reply being
   * written, `"question"` what Pi asks, any other slot a running tool's call id.
   */
  progress(slot: string, snapshot: unknown): void {
    const data = asObject(snapshot);
    if (slot === "message") {
      const message = asObject(data?.message);
      const recorded = typeof message?.timestamp === "number" && this.recordedReplies.has(message.timestamp);
      this.live = message?.role === "assistant" && !recorded
        ? pieces(message, "assistant").map((piece, index) => makeMessage({
          id: `live#${index}`, key: replyKey(message.timestamp, index) ?? `live#${index}`,
          role: piece.role, text: piece.text,
          timestamp: null, tool: piece.tool, images: piece.images,
        }))
        : [];
      return;
    }
    if (slot === "question") {
      if (!data) {
        this.question = null;
        return;
      }
      const kind = typeof data.kind === "string" && questionKinds.has(data.kind as QuestionKind) ? data.kind as QuestionKind : "custom";
      this.question = { kind, title: typeof data.title === "string" ? data.title : null };
      return;
    }
    if (!data) {
      this.toolOutput.delete(slot);
      return;
    }
    const output = visibleText(asObject(data.partialResult)?.content);
    this.toolOutput.set(slot, output);
    const index = this.messages.findIndex(message => message.tool?.callId === slot);
    if (index >= 0 && this.messages[index]!.tool?.status === "running") this.changeTool(index, tool => ({ ...tool, output }));
  }

  /** Whether Pi is working, as the host says; a settled Session has no reply or question showing. */
  settle(working: boolean): void {
    this.working = working;
    if (!working) {
      this.live = [];
      this.question = null;
      this.toolOutput.clear();
    }
  }

  private rebuild(): void {
    this.messages = [];
    this.results = new Map();
    this.pendingToolArgs = new Map();
    this.recordedReplies = new Set();
    this.delivered = new Map();
    this.queued = [];
    this.lastUserEntry = null;
    this.receipt = null;
    this.activeTurnTools = new Set();
    this.unidentifiedOpenTool = false;
    this.turnPhase = "settled";
    for (const record of this.records) this.applyRecord(record);
  }

  private applyRecord(record: TranscriptRecord): void {
    const entry = entryOf(record);
    if (entry.kind === "cancelled") {
      this.queued = this.queued.filter(prompt => prompt.commandId !== entry.commandId);
      // A steer can be cancelled between its receipt and Pi writing the user message.
      if (this.receipt === entry.commandId) this.receipt = null;
      this.delivered.set(entry.commandId, null);
      return;
    }
    // A receipt followed by anything but its user message ran as a command (`/axo-share`):
    // nothing more of it will come.
    if (this.receipt !== null && !isUserOrSystem(entry)) {
      this.delivered.set(this.receipt, null);
      this.receipt = null;
    }
    if (entry.kind === "receipt") {
      this.receipt = entry.commandId;
      if (this.queued.some(prompt => prompt.commandId === entry.commandId)) {
        this.queued = this.queued.filter(prompt => prompt.commandId !== entry.commandId);
      }
      return;
    }
    if (entry.kind === "queued") {
      if (!this.delivered.has(entry.prompt.commandId) && !this.queued.some(prompt => prompt.commandId === entry.prompt.commandId)) {
        this.queued = [...this.queued, entry.prompt];
      }
      return;
    }
    if (entry.kind === "share") {
      const id = `share:${entry.status.operationId}`;
      const message: ChatMessage = { id, key: id, role: "share", text: entry.status.label, share: entry.status, blocks: [], timestamp: null, tool: null, images: [] };
      const index = this.messages.findIndex(candidate => candidate.id === id);
      if (index < 0) this.messages.push(message); else this.messages[index] = message;
      return;
    }
    if (entry.kind === "compaction") {
      this.messages.push({ id: entry.id, key: entry.id, role: "notice", text: "Context compacted.", blocks: [], timestamp: null, tool: null, images: [] });
      return;
    }
    if (entry.kind !== "message") return;
    const { id, message } = entry;
    const role = message.role;
    if (typeof role !== "string") return;
    const commandId = role === "user" ? this.receipt : null;
    if (role === "user") {
      this.lastUserEntry = id;
      if (this.receipt !== null) this.delivered.set(this.receipt, id);
      this.receipt = null;
      this.activeTurnTools.clear();
      this.unidentifiedOpenTool = false;
      this.turnPhase = "awaitingAssistant";
    }
    if (role === "toolResult") {
      this.recordResult(message);
      return;
    }
    const timestamp = typeof message.timestamp === "number" ? message.timestamp : null;
    if (role === "assistant") {
      this.live = [];
      if (timestamp !== null) this.recordedReplies.add(timestamp);
    }
    const recorded = pieces(message, role);
    const warning = role === "assistant" ? limitWarning(message) : null;
    if (warning) recorded.push({ role: "warning", text: warning, tool: null, images: [] });
    let startedTools = false;
    recorded.forEach((piece, index) => {
      const callId = piece.tool?.callId;
      const result = callId ? this.results.get(callId) : undefined;
      if (callId && result) this.results.delete(callId);
      const output = callId ? this.toolOutput.get(callId) : undefined;
      let matchedResult = result;
      if (matchedResult?.mcpApp && piece.tool) {
        const needsInput = Boolean(piece.rawArgs && !matchedResult.mcpApp.toolInput);
        const needsName = Boolean(!matchedResult.mcpApp.toolName && piece.tool.name);
        if (needsInput || needsName) {
          matchedResult = {
            ...matchedResult,
            mcpApp: {
              ...matchedResult.mcpApp,
              ...(needsInput ? { toolInput: piece.rawArgs } : {}),
              ...(needsName ? { toolName: piece.tool.name } : {}),
            },
          };
        }
      }
      const tool = piece.tool && matchedResult ? filled(piece.tool, matchedResult) : piece.tool && output ? { ...piece.tool, output } : piece.tool;
      if (role === "assistant" && piece.tool) {
        startedTools = true;
        if (!matchedResult) {
          if (callId) {
            this.activeTurnTools.add(callId);
            if (piece.rawArgs) this.pendingToolArgs.set(callId, piece.rawArgs);
          } else {
            this.unidentifiedOpenTool = true;
          }
        }
      }
      let widgets: McpAppWidget[] | undefined;
      if (piece.role === "assistant" && piece.text) {
        const extracted = extractAssistantWidgets(piece.text);
        if (extracted.length) {
          const priorUris = recentTurnWidgetUris(this.messages);
          const fresh = extracted.filter(widget => !priorUris.has(widget.uri));
          if (fresh.length) widgets = fresh;
        }
      }
      const pieceId = index === 0 ? id : `${id}#${index}`;
      this.messages.push(makeMessage({
        id: pieceId, key: (role === "assistant" ? replyKey(timestamp, index) : null) ?? pieceId,
        ...(record.hash ? { at: { cursor: record.cursor, hash: record.hash } } : {}),
        role: piece.role, text: piece.text, ...(piece.skill ? { skill: piece.skill } : {}),
        ...(commandId ? { commandId } : {}),
        timestamp, tool, images: piece.images,
        ...(piece.files?.length ? { files: piece.files } : {}),
        ...(piece.hasAttachments ? { hasAttachments: true } : {}),
        ...(piece.origin ? { origin: piece.origin } : {}),
        ...(role === "user" && entry.axoOrigin ? { structuredOrigin: entry.axoOrigin } : {}),
        ...(widgets ? { widgets } : {}),
      }));
    });
    if (role === "assistant") {
      const stopReason = typeof message.stopReason === "string" ? message.stopReason : null;
      if (stopReason === "aborted" || stopReason === "error") {
        this.activeTurnTools.clear();
        this.unidentifiedOpenTool = false;
        this.turnPhase = "settled";
      } else if (startedTools || stopReason === "toolUse") {
        this.turnPhase = this.hasRunningTools ? "runningTools" : "awaitingAfterTools";
      } else {
        this.activeTurnTools.clear();
        this.unidentifiedOpenTool = false;
        this.turnPhase = "settled";
      }
    }
  }

  private recordResult(message: Record<string, unknown>): void {
    const callId = message.toolCallId;
    if (typeof callId !== "string") return;
    const output = visibleText(message.content);
    const seenAssetImages = new Set<string>();
    const images: ChatImage[] = [];
    for (const image of [...imagesIn(message.content), ...assetImagesIn(output)]) {
      if (image.src.startsWith("/api/v1/account/assets/")) {
        if (seenAssetImages.has(image.src)) continue;
        seenAssetImages.add(image.src);
      }
      images.push(image);
    }
    const index = this.messages.findIndex(candidate => candidate.tool?.callId === callId);
    const matchedToolName = index >= 0 ? this.messages[index]!.tool?.name ?? null : null;
    const toolName = matchedToolName ?? (typeof message.toolName === "string" ? message.toolName : null);
    const rawArgs = this.pendingToolArgs.get(callId);
    this.pendingToolArgs.delete(callId);
    const { page, mcpApp } = extractToolUi(message, toolName, callId, rawArgs);
    const result: ToolResult = {
      status: message.isError === true ? "failed" : "completed",
      output,
      truncated: message.truncated === true,
      images,
      files: assetFilesIn(output),
      page,
      mcpApp,
    };
    this.toolOutput.delete(callId);
    this.activeTurnTools.delete(callId);
    if (this.turnPhase !== "settled") {
      this.turnPhase = this.hasRunningTools ? "runningTools" : "awaitingAfterTools";
    }
    if (index >= 0) {
      this.results.delete(callId);
      this.changeTool(index, tool => filled(tool, result));
    } else {
      // Unmatched result that arrived before its toolCall; consumed once the call arrives.
      this.results.set(callId, result);
    }
  }

  /** Messages are replaced, never changed in place, so a view can tell which ones changed. */
  private changeTool(index: number, change: (tool: ToolActivity) => ToolActivity): void {
    const message = this.messages[index]!;
    if (!message.tool) return;
    this.messages[index] = { ...message, tool: change(message.tool) };
  }
}

function isUserOrSystem(entry: Entry): boolean {
  if (entry.kind === "other" || entry.kind === "compaction") return true;
  return entry.kind === "message" && (entry.message.role === "user" || entry.message.role === "system");
}

function filled(tool: ToolActivity, result: ToolResult): ToolActivity {
  return {
    ...tool,
    status: result.status,
    output: result.output,
    outputTruncated: result.truncated,
    images: result.images,
    ...(result.files.length ? { files: result.files } : {}),
    page: result.page,
    ...(result.mcpApp ? { mcpApp: result.mcpApp } : {}),
  };
}

/** Collects widget URIs already rendered by tools in the current assistant turn (since last user message). */
function recentTurnWidgetUris(messages: readonly ChatMessage[]): Set<string> {
  const uris = new Set<string>();
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    if (msg.role === "user") break;
    if (msg.tool?.status === "completed") {
      if (msg.tool.mcpApp?.uri) uris.add(msg.tool.mcpApp.uri);
      if (msg.tool.page?.asset) {
        const uri = axoWidgetUri(msg.tool.page.asset);
        if (uri) uris.add(uri);
      }
    }
    if (msg.widgets) {
      for (const w of msg.widgets) uris.add(w.uri);
    }
  }
  return uris;
}

/** An image asset, named as an attachment is: `{"asset":"sha256:<hex>","mimeType":"image/…"}`. */
const ASSET_OBJECT = /\{[^{}]*"asset"\s*:\s*"sha256:([0-9a-f]{64})"[^{}]*\}/g;

/**
 * The image assets a tool's output names: a computer tool's screenshot comes back as an
 * attachment kept in the account's assets (RFD0030), which codemode prints as JSON. Each once,
 * in the order named.
 */
export function assetImagesIn(output: string): ChatImage[] {
  const seen = new Set<string>();
  const images: ChatImage[] = [];
  for (const match of output.matchAll(ASSET_OBJECT)) {
    const hex = match[1]!;
    const type = /"mimeType"\s*:\s*"([^"]+)"/.exec(match[0])?.[1];
    if (!type || !imageTypes.has(type) || seen.has(hex)) continue;
    seen.add(hex);
    images.push({ src: `/api/v1/account/assets/${hex}` });
  }
  return images;
}

const ASSET_REF = /^sha256:([0-9a-f]{64})$/;
const ASSET_REF_IN_TEXT = /sha256:([0-9a-f]{64})/g;
const MAX_SAVED_FILE_JSON = 8192;
const MAX_ASSET_SCAN_MATCHES = 32;

function formatAssetSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

function savedFileFrom(value: unknown): ChatFile | null {
  const object = asObject(value);
  if (object?.type !== "file") return null;
  const attachment = asObject(object.attachment);
  if (!attachment) return null;
  const hex = typeof attachment.asset === "string" ? ASSET_REF.exec(attachment.asset)?.[1] : undefined;
  const name = typeof attachment.name === "string" ? attachment.name.trim() : "";
  const mimeType = typeof attachment.mimeType === "string" ? attachment.mimeType.trim() : "";
  const size = attachment.size;
  if (!hex || !name || !mimeType || imageTypes.has(mimeType)) return null;
  if (typeof size !== "number" || !Number.isFinite(size) || size < 0) return null;
  return { name, mimeType, size: formatAssetSize(size), hex };
}

function collectSavedFiles(value: unknown, seen: Set<string>, files: ChatFile[], depth = 0): void {
  if (depth > 16 || value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) collectSavedFiles(item, seen, files, depth + 1);
    return;
  }
  const object = asObject(value);
  if (!object) return;
  const file = savedFileFrom(object);
  if (file) {
    if (!seen.has(file.hex)) {
      seen.add(file.hex);
      files.push(file);
    }
    return;
  }
  for (const child of Object.values(object)) {
    collectSavedFiles(child, seen, files, depth + 1);
  }
}

function parseJsonObjectAt(text: string, start: number): { value: unknown; end: number } | null {
  const limit = Math.min(text.length, start + MAX_SAVED_FILE_JSON);
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < limit; index++) {
    const ch = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        try {
          return { value: JSON.parse(text.slice(start, index + 1)), end: index + 1 };
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/**
 * Non-image SavedFile results (`{ type: "file", attachment: { asset, name, mimeType, size }, url }`)
 * named in a tool's output (such as `app_assets_save` or `app_assets_get`). Inline image assets
 * belong in `assetImagesIn`, not here. Each asset once, in order.
 */
export function assetFilesIn(output: string): ChatFile[] {
  if (!output.includes("sha256:") || !output.includes('"file"')) return [];
  const seen = new Set<string>();
  const files: ChatFile[] = [];
  try {
    collectSavedFiles(JSON.parse(output), seen, files);
    return files;
  } catch {
    // Output may contain logs or a prefix around embedded SavedFile JSON.
  }
  let scanned = 0;
  for (const match of output.matchAll(ASSET_REF_IN_TEXT)) {
    if (scanned >= MAX_ASSET_SCAN_MATCHES) break;
    scanned += 1;
    const hex = match[1];
    if (!hex || seen.has(hex)) continue;
    const minStart = Math.max(0, match.index - MAX_SAVED_FILE_JSON);
    const window = output.slice(minStart, match.index);
    let cursor = window.length;
    let attempts = 0;
    while (cursor > 0 && attempts < 16) {
      const localOpen = window.lastIndexOf("{", cursor - 1);
      if (localOpen < 0) break;
      cursor = localOpen;
      attempts += 1;
      const parsed = parseJsonObjectAt(output, minStart + localOpen);
      if (!parsed || parsed.end <= match.index) continue;
      const file = savedFileFrom(parsed.value);
      if (file && file.hex === hex) {
        seen.add(file.hex);
        files.push(file);
        break;
      }
    }
  }
  return files;
}

interface Piece {
  role: ChatRole;
  skill?: ChatMessage["skill"];
  text: string;
  tool: ToolActivity | null;
  rawArgs?: Record<string, unknown>;
  images: ChatImage[];
  files?: ChatFile[];
  hasAttachments?: boolean;
  origin?: string;
}

/** A reply's piece, by the stamp Pi gave the reply and the piece's place in it. */
function replyKey(timestamp: unknown, index: number): string | null {
  return typeof timestamp === "number" ? `reply:${timestamp}#${index}` : null;
}

const EMPTY_BLOCKS: MarkdownBlock[] = [];

/**
 * Builds a ChatMessage whose Markdown blocks are parsed lazily on first read and memoized.
 * Live streaming messages rendered via RevealedMarkdown and unrendered history rows never pay
 * for unused parseMarkdown passes or retain redundant block trees.
 */
function makeMessage(fields: Omit<ChatMessage, "blocks">): ChatMessage {
  const needsMarkdown = fields.role === "assistant" || fields.role === "thinking" || fields.role === "user";
  if (!needsMarkdown || !fields.text) return { ...fields, blocks: EMPTY_BLOCKS };
  const message = {
    ...fields,
    get blocks(): MarkdownBlock[] {
      const parsed = parseMarkdown(fields.text);
      Object.defineProperty(this, "blocks", { value: parsed, enumerable: true, configurable: true });
      return parsed;
    },
  };
  return message;
}

function pieces(message: Record<string, unknown>, role: string): Piece[] {
  const content = message.content;
  if (role === "user") {
    const source = visibleText(content);
    const { text, files } = attachmentsIn(source);
    const images = imagesIn(content);
    const skill = expandedSkill(text);
    const prompt = skill?.prompt ?? text;
    if (!text && !images.length && !files.length) return [];
    // Includes attachment markers stripped from the visible text and image data omitted in transit.
    const hasAttachments = source !== text || (Array.isArray(content) && content.some(block => asObject(block)?.type === "image"));
    const origin = typeof message.origin === "string" && message.origin.trim() ? message.origin.trim() : undefined;
    return [{
      role: "user", text: prompt, tool: null, images,
      ...(skill ? { skill: { name: skill.name, instructions: skill.instructions } } : {}),
      ...(files.length ? { files } : {}), ...(hasAttachments ? { hasAttachments } : {}),
      ...(origin ? { origin } : {}),
    }];
  }
  if (role !== "assistant") return [];
  const found = assistantBlocks(content);
  // Some events list the calls apart from the content.
  for (const call of Array.isArray(message.toolCalls) ? message.toolCalls : []) {
    const tool = toolActivity(call);
    const rawArgs = asObject(asObject(call)?.arguments) ?? undefined;
    if (tool) found.push({ role: "tool", text: "", tool, rawArgs, images: [] });
  }
  return found;
}

/** Only recognized provider failures (and Axo Cloud's own redacted terminal errors) get rendered. Never render raw upstream errors. */
function limitWarning(message: Record<string, unknown>): string | null {
  if (message.stopReason !== "error" || typeof message.errorMessage !== "string") return null;
  const raw = message.errorMessage.slice(0, 4096).trim();
  const error = raw.toLowerCase();
  if (/context_length_exceeded|context_window_exceeded|(?:prompt|input) is too long|maximum context length|context window (?:is full|exceeded)|exceeds (?:the )?context window/.test(error)) {
    return "Context limit reached. Compact the conversation or start a new session.";
  }
  if (/insufficient_quota|usage_limit_reached|credit balance is too low|insufficient credits|out of credits|exceeded your current quota|spending limit reached|provider http 402/.test(error)) {
    return "Provider quota exhausted. Switch models or check your provider account.";
  }
  if (message.api === "axo-cloud") {
    if (/provider http (?:401|403)/.test(error)) {
      return "Provider authentication or permission failed (HTTP 401/403). Check your credentials, BYOK keys, or billing in Settings → Providers.";
    }
    if (/provider http (?:404|410)|model unavailable/.test(error)) {
      return "This model is unavailable or deprecated on the selected provider. Choose another model.";
    }
    if (/provider http 429|cooldown active/.test(error)) {
      return "Provider rate limit or cooldown active. Try another model or clear cooldowns in Settings → Providers.";
    }
    return raw ? raw.slice(0, 320) : "The cloud turn failed. Check Settings → Providers and try again.";
  }
  return null;
}

/** The reply in the order Pi wrote it: reasoning, words, then the tools it reached for. */
function assistantBlocks(content: unknown): Piece[] {
  if (typeof content === "string") {
    const text = content.trim();
    return text ? [{ role: "assistant", text, tool: null, images: [] }] : [];
  }
  const found: Piece[] = [];
  let words: string[] = [];
  let images: ChatImage[] = [];
  const flushWords = () => {
    const text = words.join("\n").trim();
    if (text || images.length) found.push({ role: "assistant", text, tool: null, images });
    words = [];
    images = [];
  };
  for (const raw of Array.isArray(content) ? content : []) {
    const block = asObject(raw);
    switch (block?.type) {
      case "text":
        if (typeof block.text === "string") words.push(block.text);
        break;
      case "image": {
        const image = imageFrom(block);
        if (image) images.push(image);
        else words.push("[Image attachment]");
        break;
      }
      case "thinking": {
        flushWords();
        const text = typeof block.thinking === "string" ? block.thinking.trim() : "";
        if (text) found.push({ role: "thinking", text, tool: null, images: [] });
        break;
      }
      case "toolCall": {
        flushWords();
        const tool = toolActivity(block);
        const rawArgs = asObject(block.arguments) ?? undefined;
        if (tool) found.push({ role: "tool", text: "", tool, rawArgs, images: [] });
        break;
      }
    }
  }
  flushWords();
  return found;
}

function toolActivity(raw: unknown): ToolActivity | null {
  const call = asObject(raw);
  if (typeof call?.name !== "string") return null;
  const args = asObject(call.arguments);
  const kind = toolKind(call.name);
  const subtitle = ["path", "file_path", "pattern", "query"]
    .map(key => args?.[key]).find((value): value is string => typeof value === "string") ?? null;
  const command = typeof args?.command === "string" ? args.command : null;
  const range = call.name === "read" ? lineRange(args) : null;
  return {
    callId: typeof call.id === "string" ? call.id : null,
    name: call.name,
    kind,
    subtitle: kind === "shell" ? null : subtitle && range ? `${subtitle} · ${range}` : subtitle,
    command: kind === "shell" ? command : null,
    status: "running",
    output: "",
    outputTruncated: false,
    input: toolInput(call.name, kind, args),
  };
}

/** What a tool was given, to show; null when there is nothing beyond its subtitle. */
export function toolInput(name: string, kind: ToolKind, args: Record<string, unknown> | null): ToolInput | null {
  if (!args) return null;
  if (kind === "shell") return typeof args.command === "string" && args.command ? { kind: "command", text: args.command } : null;
  if (typeof args.code === "string" && args.code) return { kind: "code", text: args.code };
  if (name === "edit") {
    const edits = Array.isArray(args.edits) ? args.edits.map(asObject) : [args];
    const lines = edits.flatMap(edit => {
      const before = edit?.oldText ?? edit?.old_string, after = edit?.newText ?? edit?.new_string;
      if (typeof before !== "string" || typeof after !== "string") return [];
      return [...before.split("\n").map(line => `-${line}`), ...after.split("\n").map(line => `+${line}`)];
    });
    return lines.length ? { kind: "diff", text: lines.join("\n") } : null;
  }
  if (name === "write") return typeof args.content === "string" ? { kind: "text", text: args.content } : null;
  // Read, search and the like say all they were given in their subtitle.
  if (kind === "file" || kind === "search") return null;
  const shown = Object.fromEntries(Object.entries(args).filter(([, value]) => value !== undefined && value !== null && value !== ""));
  return Object.keys(shown).length ? { kind: "args", text: JSON.stringify(shown, null, 2) } : null;
}

/** The lines a read asked for, as "lines 10–59"; null for the whole file. */
function lineRange(args: Record<string, unknown> | null): string | null {
  const offset = typeof args?.offset === "number" ? args.offset : null;
  const limit = typeof args?.limit === "number" ? args.limit : null;
  if (offset === null && limit === null) return null;
  const first = offset ?? 1;
  return limit === null ? `from line ${first}` : `lines ${first}–${first + limit - 1}`;
}

/** The words of a message; a picture without its data (cut to cross the wire) is named. */
function visibleText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  return (Array.isArray(content) ? content : []).flatMap(raw => {
    const block = asObject(raw);
    if (block?.type === "text" && typeof block.text === "string") return [block.text];
    if (block?.type === "image" && !imageFrom(block)) return ["[Image attachment]"];
    return [];
  }).join("\n").trim();
}

const ATTACHED_IMAGE = /^\[Attached image: .+ at .+ axo-asset:sha256:[0-9a-f]{64}\]$/u;
const ATTACHED_FILE = /^\[Attached file: (.+) \(([^,()]+), ([^()]+)\) at .+ axo-asset:sha256:([0-9a-f]{64})\]$/u;

/**
 * The lines pi-axo adds for a prompt's attachments, taken out of what the person said: an image's
 * line goes (the image shows itself), a file's becomes a download.
 */
export function attachmentsIn(text: string): { text: string; files: ChatFile[] } {
  const files: ChatFile[] = [];
  const kept = text.split("\n").filter(line => {
    if (ATTACHED_IMAGE.test(line)) return false;
    const file = ATTACHED_FILE.exec(line);
    if (!file) return true;
    files.push({ name: file[1]!, mimeType: file[2]!, size: file[3]!, hex: file[4]! });
    return false;
  });
  return { text: kept.join("\n").trim(), files };
}

function imagesIn(content: unknown): ChatImage[] {
  return (Array.isArray(content) ? content : []).flatMap(raw => {
    const block = asObject(raw);
    const image = block?.type === "image" ? imageFrom(block) : null;
    return image ? [image] : [];
  });
}

const imageTypes = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

function imageFrom(block: Record<string, unknown>): ChatImage | null {
  const data = block.data;
  if (typeof data === "string" && data && /^[A-Za-z0-9+/=\s]+$/.test(data)) {
    const mimeType = typeof block.mimeType === "string" && imageTypes.has(block.mimeType) ? block.mimeType : "image/png";
    return { src: `data:${mimeType};base64,${data.replace(/\s/g, "")}` };
  }
  const asset = block.asset;
  const hex = typeof asset === "string" ? ASSET_REF.exec(asset)?.[1] : undefined;
  if (hex && typeof block.mimeType === "string" && imageTypes.has(block.mimeType)) {
    return { src: `/api/v1/account/assets/${hex}` };
  }
  return null;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
