import { messageOriginSchema, PI3_REF_FIELDS, pi3Entry, pi3HeaderHash, pi3RecordHash, type AppendParams, type ClientRecord } from "@axo/protocol";
import type { ReadResult, SessionBinding, SessionHead } from "../cloud-contracts/session";
import type { CloudMessage } from "./providers";

export type CloudSessionStore = {
  head(binding: SessionBinding): Promise<SessionHead | null>;
  read(binding: SessionBinding, request: { epoch: number | null; after?: number; before?: number; last?: number; limit: number }): Promise<ReadResult>;
};
export type CloudTranscriptDeps = {
  binding(sessionId: string): SessionBinding;
  store(sessionId: string): CloudSessionStore;
  header(sessionId: string): string;
  commit(params: AppendParams): Promise<void>;
};

/** Serializes native writes, including queued prompts arriving during a streaming tool turn. */
export class CloudTranscripts {
  private readonly writing = new Map<string, Promise<unknown>>();
  constructor(private readonly deps: CloudTranscriptDeps) {}

  append(sessionId: string, entries: Array<Record<string, unknown>>): Promise<{ from: number; to: number } | null> {
    if (!entries.length) return this.writing.get(sessionId)?.then(() => null, () => null) ?? Promise.resolve(null);
    const previous = this.writing.get(sessionId) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(async () => {
      const state: { hashes: Map<string, string>; hydrated: boolean; parentId: string | null; knownCount: number } = {
        hashes: new Map(),
        hydrated: false,
        parentId: null,
        knownCount: -1,
      };
      let from: number | null = null;
      let to: number | null = null;
      for (let start = 0; start < entries.length; start += 64) {
        const range = await this.write(sessionId, entries.slice(start, start + 64), state);
        if (from === null) from = range.from;
        to = range.to;
      }
      return from !== null && to !== null ? { from, to } : null;
    });
    this.writing.set(sessionId, next);
    void next.finally(() => { if (this.writing.get(sessionId) === next) this.writing.delete(sessionId); }).catch(() => {});
    return next;
  }

  private async write(
    sessionId: string,
    entries: Array<Record<string, unknown>>,
    state: { hashes: Map<string, string>; hydrated: boolean; parentId: string | null; knownCount: number },
  ): Promise<{ from: number; to: number }> {
    const binding = this.deps.binding(sessionId);
    const store = this.deps.store(sessionId);
    const head = await store.head(binding);
    const header = this.deps.header(sessionId);
    const headerHash = await pi3HeaderHash(header);
    const count = head?.count ?? 0;
    if (state.knownCount !== count) {
      const tail = count ? await store.read(binding, { epoch: head!.epoch, last: 1, limit: 1 }) : null;
      if (tail && tail.kind !== "records") throw new Error("Cloud transcript epoch changed");
      state.parentId = tail?.records.at(-1)?.id ?? null;
      for (const record of tail?.records ?? []) if (record.id) state.hashes.set(record.id, record.hash);
      state.knownCount = count;
    }
    // If any entry references a pi/3 ID (parentId, firstKeptEntryId, fromId, targetId) not yet in
    // state.hashes, hydrate existing record hashes so pi3RecordHash matches AxoSessionDO.append.
    if (count > 1 && !state.hydrated && this.needsHistoryHashes(entries, state.hashes)) {
      let after = 0;
      while (after < count) {
        const page = await store.read(binding, { epoch: head!.epoch, after, limit: Math.min(64, count - after) });
        if (page.kind !== "records" || page.epoch !== head!.epoch || !page.records.length) throw new Error("Cloud transcript epoch changed");
        for (const record of page.records) if (record.id) state.hashes.set(record.id, record.hash);
        after = page.records.at(-1)!.cursor;
      }
      state.hydrated = true;
    }
    let parentId = state.parentId;
    const records = [];
    for (const entry of entries) {
      const line = JSON.stringify({ id: crypto.randomUUID(), parentId, timestamp: new Date().toISOString(), ...entry });
      const parsed = pi3Entry(line)!;
      const hash = await pi3RecordHash(headerHash, line, parsed, id => state.hashes.get(id));
      records.push({ id: parsed.id, hash, line });
      parentId = parsed.id;
      if (parsed.id) state.hashes.set(parsed.id, hash);
    }
    const from = count + 1;
    await this.deps.commit({ sessionId, epoch: head?.epoch ?? 1, from, header, records });
    state.parentId = parentId;
    state.knownCount = count + records.length;
    return { from, to: state.knownCount };
  }

  private needsHistoryHashes(entries: Array<Record<string, unknown>>, hashes: Map<string, string>): boolean {
    const batchIds = new Set<string>();
    for (const entry of entries) {
      for (const field of PI3_REF_FIELDS) {
        const ref = entry[field];
        if (typeof ref === "string" && !hashes.has(ref) && !batchIds.has(ref)) return true;
      }
      if (typeof entry.id === "string") batchIds.add(entry.id);
    }
    return false;
  }

  async head(sessionId: string): Promise<SessionHead | null> {
    await this.writing.get(sessionId);
    return this.deps.store(sessionId).head(this.deps.binding(sessionId));
  }

  async page(sessionId: string, after: number, limit: number): Promise<ClientRecord[]> {
    await this.writing.get(sessionId);
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200)
      throw new Error("Invalid cloud transcript page");
    const binding = this.deps.binding(sessionId), store = this.deps.store(sessionId);
    const head = await store.head(binding);
    if (!head) return [];
    const records: ClientRecord[] = [];
    const through = Math.min(head.count, after + limit);
    while (after < through) {
      const page = await store.read(binding, { epoch: head.epoch, after, limit: Math.min(64, through - after) });
      if (page.kind !== "records" || page.epoch !== head.epoch || !page.records.length) throw new Error("Cloud transcript changed; retry the read");
      records.push(...page.records);
      after = page.records.at(-1)!.cursor;
    }
    return records;
  }

  async records(sessionId: string, last = 512): Promise<ClientRecord[]> {
    await this.writing.get(sessionId);
    const binding = this.deps.binding(sessionId);
    const store = this.deps.store(sessionId);
    const head = await store.head(binding);
    if (!head) return [];
    const records: ClientRecord[] = [];
    let after = Math.max(0, head.count - last);
    while (after < head.count) {
      const page = await store.read(binding, { epoch: head.epoch, after, limit: Math.min(64, head.count - after) });
      if (page.kind !== "records" || page.epoch !== head.epoch || !page.records.length) throw new Error("Cloud transcript changed; retry the turn");
      records.push(...page.records);
      after = page.records.at(-1)!.cursor;
    }
    return records;
  }

  async messages(sessionId: string): Promise<CloudMessage[]> {
    const records = await this.records(sessionId);
    const messages: CloudMessage[] = [];
    let size = 0;
    let compactionSummary: string | null = null;
    // Keep a bounded suffix (or stop at the newest compaction summary); start at a user boundary so no orphaned function responses are sent.
    for (const record of [...records].reverse()) {
      size += record.line.length;
      if (size > 400_000 && messages.length) break;
      const entry = JSON.parse(record.line);
      if (entry.type === "compaction" && typeof entry.summary === "string" && entry.summary.trim()) {
        compactionSummary = entry.summary.trim();
        break;
      }
      if (entry.type !== "message") continue;
      const message = entry.message;
      if (message?.role === "user") messages.unshift({ role: "user", content: formatCloudUserMessageForLlm(textContent(message.content), entry.axoOrigin) });
      else if (message?.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted") messages.unshift(message);
      else if (message?.role === "toolResult") messages.unshift({ ...message, content: textContent(message.content) });
    }
    while (messages.length && messages[0]?.role !== "user") messages.shift();
    if (compactionSummary) {
      messages.unshift({ role: "user", content: `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${compactionSummary}\n</summary>` });
    }
    return messages;
  }
}

/**
 * Enriches an ephemeral LLM user message with concise sender attribution when the durable
 * transcript carries structured `axoOrigin` (without polluting stored `pi/3` message text).
 */
function formatCloudUserMessageForLlm(text: string, rawOrigin: unknown): string {
  if (rawOrigin === undefined || /^\s*\[From\b/i.test(text)) return text;
  const parsed = messageOriginSchema.safeParse(rawOrigin);
  if (!parsed.success || parsed.data.kind !== "agent") return text;
  const sender = parsed.data.sender;
  if (!sender) return text;
  const name = sender.name?.trim();
  const emoji = sender.emoji?.trim();
  const id = sender.id?.trim();
  if (name) {
    const label = emoji ? `${emoji} ${name}` : name;
    const header = id ? `[From agent: ${label} (${id})]` : `[From agent: ${label}]`;
    return `${header}\n\n${text}`;
  }
  if (id) {
    const label = emoji ? `${emoji} ${id}` : id;
    return `[From agent: ${label}]\n\n${text}`;
  }
  return text;
}

export function textContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap(part => part?.type === "text" && typeof part.text === "string" ? [part.text] : []).join("\n");
}
