import {
  compact,
  hashRecord,
  isObject,
  isoTime,
  isTreeRecord,
  jsonl,
  nativeOf,
  type AssistantBlock,
  type EntryRecord,
  type Hash,
  type J,
  type MessageBody,
  type ModelRef,
  type Replay,
  type StopReason,
  type ToolDefinition,
  type TranscriptHeader,
  type TranscriptStream,
  type Usage,
  type UserBlock,
  type UserContent,
} from "@leostera/atxf";
import { AGENT, FORMAT, pi } from "@leostera/atxf/pi";

/**
 * A Session's records in ATXF (RFD0035), translated from its Pi lines one at a time with ATXF's Pi
 * stream semantics. A stored record leaves out `native`, which is its Pi line; `withNative` puts
 * it back.
 */

/** The converter a Session's records were translated with; another may write different records (ATXF §17.4). */
export const ATXF_CONVERTER = "@leostera/atxf@0.2.0+7898efe pi.stream";

/** Reads a Session's lines, in order, into ATXF records. */
export class AtxfTranslator {
  private readonly stream: TranscriptStream = pi.stream!();

  /** Reads the transcript's header line, the Pi `session` entry. */
  start(headerLine: string): TranscriptHeader {
    const records = this.stream.push(headerLine);
    if (records.length !== 0 || this.stream.header === undefined) throw new RangeError("the header line is not a Pi session");
    return this.stream.header;
  }

  /** The record for the next line. Throws a `RangeError` for a line ATXF reads only as part of a whole file. */
  next(line: string): EntryRecord & { hash: string } {
    const [record, ...rest] = this.stream.push(line);
    if (record === undefined || rest.length !== 0 || record.hash === undefined) throw new RangeError("a Pi line did not become one record");
    return record as EntryRecord & { hash: string };
  }
}

/** The record as stored: everything but `native`, which is the line. */
export function storedForm(record: EntryRecord): string {
  const { native: _, ...rest } = record;
  return JSON.stringify(rest);
}

/** The record the stream returned for `line`, from its stored form. */
export function withNative(stored: string, line: string): EntryRecord {
  const { hash, ...rest } = JSON.parse(stored) as EntryRecord & { hash?: string };
  const native = nativeOf(jsonl.parse(`${line}\n`), AGENT, FORMAT);
  // The stream builds `{ ...record, native }`, then hashes it into `{ ...that, hash }`: the same key order.
  return (hash === undefined ? { ...rest, native } : { ...rest, native, hash }) as EntryRecord;
}

type StoredNode = { parentId: string | null; type: string; hash: Hash };

/**
 * Persistent O(1)-per-record Pi → ATXF translator backed by SessionDO's SQLite state tables
 * (`atxf_records`, `atxf_aliases`, `atxf_tool_calls`). Produces the exact same records and hashes
 * as `pi.stream()`, without replaying records `1..through` on Durable Object wake-up.
 */
export class SqliteAtxfTranslator {
  private readonly headerTime: string;
  private readonly transcriptHash: Hash;
  /** Per-batch caches avoid redundant SQLite lookups when translating consecutive records. */
  private readonly nodes = new Map<string, StoredNode | null>();
  private readonly aliases = new Map<string, string | null>();
  private readonly toolCalls = new Map<string, boolean>();
  firstContext: number | null;

  constructor(
    private readonly sql: SqlStorage,
    header: TranscriptHeader,
    firstContext: number | null,
  ) {
    if (typeof header.hash !== "string") throw new RangeError("the ATXF header is missing its integrity hash");
    this.headerTime = header.time;
    this.transcriptHash = header.hash as Hash;
    this.firstContext = firstContext;
  }

  /** Translates one Pi line at `cursor` (1-based) and persists its incremental lookup state. */
  next(cursor: number, line: string): EntryRecord & { hash: Hash } {
    if (line.trim() === "" || line.includes("\n")) {
      throw new RangeError("a stream reads one record per line; blank lines belong to a file");
    }
    const unit = jsonl.parse(`${line}\n`)[0]!;
    if (isObject(unit.value) && isObject(unit.value.atxf) && isObject(unit.value.atxf.transcript)) {
      throw new RangeError("a line carrying a transcript is read with toAtxf, with the rest of its file");
    }

    const e: J = isObject(unit.value) ? unit.value : {};
    const id = this.takeId(typeof e.id === "string" && e.id !== "" ? e.id : `pi-line-${cursor + 1}`);
    const parentId = this.resolveAlias(e.parentId);
    const time = isoTime(e.timestamp, this.headerTime);
    const node = { id, parentId, time };

    let aliasTarget: string | null = id;
    let record: EntryRecord;

    const custom = (): EntryRecord => {
      aliasTarget = id;
      return { type: "custom", ...node, namespace: AGENT, name: typeof e.type === "string" ? e.type : "unparsed" };
    };
    const annotation = <R extends EntryRecord>(value: R): R => {
      aliasTarget = parentId;
      return value;
    };
    const treeRecord = <R extends EntryRecord>(value: R): R => {
      aliasTarget = id;
      return value;
    };

    switch (e.type) {
      case "message": {
        const body = messageBody(e.message, (toolCallId) => this.hasToolCall(toolCallId));
        if (body === "context") record = treeRecord(contextRecord(node, e.message, this.firstContext !== null));
        else if (body === undefined) record = custom();
        else record = treeRecord({ type: "message", ...node, ...body } as EntryRecord);
        break;
      }
      case "model_change":
        if (typeof e.provider !== "string" || typeof e.modelId !== "string") record = custom();
        else record = treeRecord({ type: "settings", ...node, model: { provider: e.provider, id: e.modelId } });
        break;
      case "thinking_level_change":
        if (typeof e.thinkingLevel !== "string") record = custom();
        else record = treeRecord({ type: "settings", ...node, reasoningEffort: e.thinkingLevel });
        break;
      case "usage": {
        const usage = usageOf(e.usage);
        if (!usage) record = custom();
        else {
          record = treeRecord(
            compact({
              type: "usage" as const,
              ...node,
              kind: typeof e.kind === "string" ? e.kind : "unknown",
              model: typeof e.provider === "string" && typeof e.model === "string" ? { provider: e.provider, id: e.model } : undefined,
              usage,
            }),
          );
        }
        break;
      }
      case "compaction": {
        if (typeof e.summary !== "string") {
          record = custom();
        } else {
          let firstKeptId = this.resolveAlias(e.firstKeptEntryId);
          if (firstKeptId !== null && !this.isAncestor(firstKeptId, parentId)) firstKeptId = null;
          const snapshot = isObject(e.systemMessage) ? promptOf(e.systemMessage) : undefined;
          record = treeRecord(
            compact({
              type: "compaction" as const,
              ...node,
              strategy: "summary" as const,
              summary: e.summary,
              firstKeptId,
              snapshot: snapshot ? compact({ instructions: snapshot.instructions, tools: snapshot.tools }) : undefined,
              tokensBefore: Number.isInteger(e.tokensBefore) && e.tokensBefore >= 0 ? e.tokensBefore : undefined,
              usage: usageOf(e.usage),
            }),
          );
        }
        break;
      }
      case "context_edit": {
        const targetId = this.resolveAlias(e.targetId);
        const replacement = e.replacement === null ? null : replacementOf(e.replacement);
        if (targetId === null || this.typeOf(targetId) !== "message" || replacement === undefined) record = custom();
        else record = treeRecord({ type: "context_edit", ...node, targetId, replacement });
        break;
      }
      case "branch_summary": {
        const fromId = this.resolveAlias(e.fromId);
        if (fromId === null || typeof e.summary !== "string") record = custom();
        else record = treeRecord(compact({ type: "branch_summary" as const, ...node, fromId, summary: e.summary, usage: usageOf(e.usage) }));
        break;
      }
      case "custom":
        aliasTarget = id;
        record = compact({
          type: "custom" as const,
          ...node,
          namespace: AGENT,
          name: typeof e.customType === "string" && e.customType !== "" ? e.customType : "custom",
          data: e.data,
        });
        break;
      case "custom_message": {
        const content = userContent(e.content);
        if (content === undefined) record = custom();
        else {
          record = treeRecord(
            compact({
              type: "message" as const,
              ...node,
              role: "user" as const,
              content,
              origin: compact({ kind: "extension" as const, name: typeof e.customType === "string" && e.customType !== "" ? e.customType : undefined }),
              display: typeof e.display === "boolean" ? e.display : undefined,
            }),
          );
        }
        break;
      }
      case "label": {
        const targetId = this.resolveAlias(e.targetId);
        if (targetId === null) record = custom();
        else record = annotation({ type: "label", id, time, targetId, label: typeof e.label === "string" ? e.label : null });
        break;
      }
      case "session_info":
        if (typeof e.name !== "string") record = custom();
        else record = annotation({ type: "metadata", id, time, title: e.name });
        break;
      default:
        record = custom();
        break;
    }

    const full = { ...record, native: nativeOf([unit], AGENT, FORMAT) } as EntryRecord;
    const hash = hashRecord(full, this.transcriptHash, (refId) => this.hashOf(refId));
    const hashed = { ...full, hash } as EntryRecord & { hash: Hash };

    // Persist incremental state after hashing succeeds, matching TreeBuilder.push() + observe() order.
    this.recordState(cursor, typeof e.id === "string" ? e.id : null, aliasTarget, record, hash);
    return hashed;
  }

  /**
   * One-time metadata backfill for a record already translated before persistent state tables
   * existed: populates lookup tables directly from the stored ATXF record with zero rehashing.
   */
  backfill(cursor: number, nativeId: string | null, atxfHash: string | null, storedAtxf: string, readLine: () => string): void {
    const parsed = JSON.parse(storedAtxf) as EntryRecord & { hash?: string };
    const hash = (atxfHash ?? parsed.hash) as Hash | undefined;
    if (!hash) throw new Error(`record ${cursor} is missing its stored ATXF hash`);
    let aliasTarget: string | null = parsed.id;
    if (nativeId !== null && (parsed.type === "label" || parsed.type === "metadata")) {
      const entry = JSON.parse(readLine()) as { parentId?: unknown };
      aliasTarget = this.resolveAlias(entry.parentId);
    }
    this.recordState(cursor, nativeId, aliasTarget, parsed, hash);
  }

  private recordState(cursor: number, nativeId: string | null, aliasTarget: string | null, record: EntryRecord, hash: Hash): void {
    const recordParent = isTreeRecord(record) ? record.parentId : null;
    this.sql.exec(
      "INSERT OR REPLACE INTO atxf_records (atxf_id, cursor, parent_id, type, hash) VALUES (?, ?, ?, ?, ?)",
      record.id, cursor, recordParent, record.type, hash,
    );
    this.nodes.set(record.id, { parentId: recordParent, type: record.type, hash });

    if (nativeId !== null) {
      this.sql.exec(
        "INSERT OR REPLACE INTO atxf_aliases (native_id, cursor, atxf_id) VALUES (?, ?, ?)",
        nativeId, cursor, aliasTarget,
      );
      this.aliases.set(nativeId, aliasTarget);
    }

    if (record.type === "context" && this.firstContext === null) {
      this.firstContext = cursor;
    }

    if (record.type === "message" && record.role === "assistant") {
      for (const block of record.content) {
        if (block.type === "tool_call") {
          this.sql.exec("INSERT OR IGNORE INTO atxf_tool_calls (tool_call_id, cursor) VALUES (?, ?)", block.id, cursor);
          this.toolCalls.set(block.id, true);
        }
      }
    }
  }

  private nodeOf(atxfId: string): StoredNode | null {
    const cached = this.nodes.get(atxfId);
    if (cached !== undefined) return cached;
    const row = this.sql.exec<{ parent_id: string | null; type: string; hash: string }>(
      "SELECT parent_id, type, hash FROM atxf_records WHERE atxf_id = ?",
      atxfId,
    ).toArray()[0];
    const node = row ? { parentId: row.parent_id, type: row.type, hash: row.hash as Hash } : null;
    this.nodes.set(atxfId, node);
    return node;
  }

  private takeId(preferred: string): string {
    let id = preferred;
    for (let n = 2; this.nodeOf(id) !== null; n++) id = `${preferred}-${n}`;
    return id;
  }

  private resolveAlias(nativeId: unknown): string | null {
    if (typeof nativeId !== "string") return null;
    const cached = this.aliases.get(nativeId);
    if (cached !== undefined) return cached;
    const row = this.sql.exec<{ atxf_id: string | null }>(
      "SELECT atxf_id FROM atxf_aliases WHERE native_id = ? ORDER BY cursor DESC LIMIT 1",
      nativeId,
    ).toArray()[0];
    const resolved = row?.atxf_id ?? null;
    this.aliases.set(nativeId, resolved);
    return resolved;
  }

  private hashOf(atxfId: string): Hash | undefined {
    return this.nodeOf(atxfId)?.hash;
  }

  private typeOf(atxfId: string): string | undefined {
    const node = this.nodeOf(atxfId);
    if (!node || node.type === "label" || node.type === "metadata" || node.type === "seal") return undefined;
    return node.type;
  }

  private isAncestor(ancestor: string, of: string | null): boolean {
    const seen = new Set<string>();
    for (let cursor = of; cursor !== null && cursor !== undefined && !seen.has(cursor); cursor = this.nodeOf(cursor)?.parentId ?? null) {
      if (cursor === ancestor) return true;
      seen.add(cursor);
    }
    return false;
  }

  private hasToolCall(id: string): boolean {
    const cached = this.toolCalls.get(id);
    if (cached !== undefined) return cached;
    const exists = this.sql.exec("SELECT 1 FROM atxf_tool_calls WHERE tool_call_id = ?", id).toArray().length > 0;
    this.toolCalls.set(id, exists);
    return exists;
  }
}

/** A Pi message as an ATXF message body; "context" for a system message; undefined when it has no portable form. */
function messageBody(message: unknown, hasToolCall: (id: string) => boolean): MessageBody | "context" | undefined {
  if (!isObject(message)) return undefined;
  switch (message.role) {
    case "system":
      return "context";
    case "user": {
      const content = userContent(message.content);
      return content === undefined ? undefined : { role: "user", content };
    }
    case "assistant": {
      if (!Array.isArray(message.content)) return undefined;
      const model: ModelRef | undefined =
        typeof message.provider === "string" && typeof message.model === "string"
          ? compact({ provider: message.provider, id: message.model, api: typeof message.api === "string" ? message.api : undefined })
          : undefined;
      const replayBase = { provider: model?.provider ?? "unknown", api: model?.api, model: model?.id };
      const content: AssistantBlock[] = [];
      for (const block of message.content) {
        if (!isObject(block)) continue;
        if (block.type === "text" && typeof block.text === "string") {
          content.push(compact({ type: "text" as const, text: block.text, replay: replay(replayBase, "text_signature", block.textSignature) }));
        } else if (block.type === "thinking" && typeof block.thinking === "string") {
          content.push(
            compact({
              type: "reasoning" as const,
              text: block.thinking,
              redacted: block.redacted === true ? true : undefined,
              replay: replay(replayBase, "signature", block.thinkingSignature),
            }),
          );
        } else if (block.type === "toolCall" && typeof block.id === "string" && typeof block.name === "string") {
          if (hasToolCall(block.id)) continue;
          content.push(
            compact({
              type: "tool_call" as const,
              id: block.id,
              name: block.name,
              namespace: typeof block.namespace === "string" ? block.namespace : undefined,
              arguments: isObject(block.arguments) ? block.arguments : {},
              replay: replay(replayBase, "thought_signature", block.thoughtSignature),
            }),
          );
        } else if (block.type === "image" && typeof block.mimeType === "string") {
          content.push(compact({ type: "image" as const, mediaType: block.mimeType, data: typeof block.data === "string" ? block.data : undefined }));
        }
      }
      return compact({
        role: "assistant" as const,
        content,
        model,
        usage: usageOf(message.usage),
        stop: stopOf(message.stopReason),
        rawStop:
          typeof message.rawStopReason === "string"
            ? message.rawStopReason
            : typeof message.stopReason === "string" && stopOf(message.stopReason) === "other"
              ? message.stopReason
              : undefined,
        responseId: typeof message.responseId === "string" ? message.responseId : undefined,
        error: typeof message.errorMessage === "string" ? { message: message.errorMessage } : undefined,
      });
    }
    case "toolResult": {
      if (typeof message.toolCallId !== "string") return undefined;
      const content = userContent(message.content);
      if (content === undefined) return undefined;
      return compact({
        role: "tool" as const,
        toolCallId: message.toolCallId,
        toolName: typeof message.toolName === "string" ? message.toolName : undefined,
        content,
        isError: typeof message.isError === "boolean" ? message.isError : undefined,
        details: isObject(message.details) ? message.details : undefined,
      });
    }
    case "custom": {
      const content = userContent(message.content);
      if (content === undefined) return undefined;
      return compact({
        role: "user" as const,
        content,
        origin: compact({ kind: "extension" as const, name: typeof message.customType === "string" && message.customType !== "" ? message.customType : undefined }),
        display: typeof message.display === "boolean" ? message.display : undefined,
      });
    }
    case "bashExecution": {
      if (message.excludeFromContext === true || typeof message.command !== "string") return undefined;
      const output = typeof message.output === "string" ? message.output : "";
      return { role: "user", content: `$ ${message.command}\n${output}`, origin: { kind: "command", name: "bash" } };
    }
    default:
      return undefined;
  }
}

function contextRecord(node: { id: string; parentId: string | null; time: string }, message: J, hasContext: boolean): EntryRecord {
  const { instructions, tools, removed } = promptOf(message);
  return compact({
    type: "context" as const,
    ...node,
    mode: hasContext ? ("patch" as const) : ("replace" as const),
    instructions: instructions.length > 0 ? instructions : undefined,
    toolsAdded: tools.length > 0 ? tools : undefined,
    toolsRemoved: hasContext && removed.length > 0 ? removed : undefined,
  });
}

function promptOf(message: J) {
  const instructions: { name: string; text: string | null }[] = [];
  if (isObject(message.sections)) {
    for (const [name, text] of Object.entries(message.sections)) {
      if (typeof text === "string" || text === null) instructions.push({ name, text });
    }
  }
  const text = textOf(message.content);
  if (text) instructions.push({ name: "system", text });
  const tools: ToolDefinition[] = [];
  for (const tool of Array.isArray(message.toolsAdded) ? message.toolsAdded : []) {
    if (!isObject(tool) || typeof tool.name !== "string") continue;
    tools.push(
      compact({
        name: tool.name,
        description: typeof tool.description === "string" ? tool.description : undefined,
        parameters: isObject(tool.parameters) ? tool.parameters : undefined,
      }),
    );
  }
  const removed: string[] = [];
  for (const tool of Array.isArray(message.toolsRemoved) ? message.toolsRemoved : []) {
    if (isObject(tool) && typeof tool.name === "string") removed.push(tool.name);
  }
  return { instructions, tools, removed };
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((block) => (isObject(block) && block.type === "text" && typeof block.text === "string" ? [block.text] : [])).join("\n");
}

function userContent(content: unknown): UserContent | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const blocks: UserBlock[] = [];
  for (const block of content) {
    if (!isObject(block)) continue;
    if (block.type === "text" && typeof block.text === "string") blocks.push({ type: "text", text: block.text });
    else if (block.type === "image" && typeof block.mimeType === "string") {
      blocks.push(compact({ type: "image" as const, mediaType: block.mimeType, data: typeof block.data === "string" ? block.data : undefined }));
    }
  }
  return blocks;
}

function replacementOf(value: unknown): UserContent | AssistantBlock[] | undefined {
  return userContent(value);
}

function replay(base: { provider: string; api?: string; model?: string }, kind: string, data: unknown): Replay[] | undefined {
  return typeof data === "string" && data !== "" ? [compact({ ...base, kind, data })] : undefined;
}

const STOPS: Record<string, StopReason> = { stop: "end", toolUse: "tool_use", length: "max_tokens", error: "error", aborted: "aborted" };

function stopOf(value: unknown): StopReason | undefined {
  if (typeof value !== "string") return undefined;
  return STOPS[value] ?? "other";
}

const count = (value: unknown) => (typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined);
const amount = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);

function usageOf(value: unknown): Usage | undefined {
  if (!isObject(value)) return undefined;
  const input = count(value.input);
  const output = count(value.output);
  if (input === undefined || output === undefined) return undefined;
  const cost = isObject(value.cost) && amount(value.cost.total) !== undefined ? value.cost : undefined;
  return compact({
    input,
    output,
    cacheRead: count(value.cacheRead),
    cacheWrite: count(value.cacheWrite),
    reasoning: count(value.reasoning),
    total: count(value.totalTokens),
    cost: cost
      ? compact({
          input: amount(cost.input),
          output: amount(cost.output),
          cacheRead: amount(cost.cacheRead),
          cacheWrite: amount(cost.cacheWrite),
          total: amount(cost.total)!,
        })
      : undefined,
  });
}
