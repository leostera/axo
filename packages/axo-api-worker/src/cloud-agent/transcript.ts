import {
  ASSET_LIMITS,
  MODEL_IMAGE_TYPES,
  assetRefSchema,
  messageOriginSchema,
  PI3_REF_FIELDS,
  pi3Entry,
  pi3HeaderHash,
  pi3RecordHash,
  type AppendParams,
  type Attachment,
  type ClientRecord,
} from "@axo/protocol";
import type { AccountAssets } from "../assets/store";
import type { ReadResult, SessionBinding, SessionHead } from "../cloud-contracts/session";
import { resolveCloudflareRoute } from "./providers/cloudflare";
import type { CloudAssistantMessage, CloudMessage, CloudUserPart } from "./providers";

/** Per-turn raw media byte budget (keeps base64 + JSON + fetch body safely inside the 128 MiB Worker isolate limit). */
export const CLOUD_MAX_TURN_MEDIA_BYTES = 8 * 1024 * 1024;
/** Total concurrent in-flight raw media byte budget shared across all active sessions in one Durable Object. */
export const CLOUD_MAX_RUNTIME_MEDIA_BYTES = 16 * 1024 * 1024;
/** Max size of a single PDF inlined as a document part at LLM-call time; larger PDFs are read in ranges via app_assets_read. */
export const CLOUD_MAX_INLINE_PDF_BYTES = ASSET_LIMITS.inlineImageBytes;
/** Anthropic enforces its 5 MiB image cap on base64 bytes (~3.75 MiB raw). */
export const ANTHROPIC_MAX_INLINE_IMAGE_RAW_BYTES = Math.floor(ASSET_LIMITS.inlineImageBytes / 4) * 3;

export function maxInlineImageBytesForProvider(provider?: string, model?: string): number {
  if (provider === "anthropic") return ANTHROPIC_MAX_INLINE_IMAGE_RAW_BYTES;
  if (provider === "cloudflare" && model && resolveCloudflareRoute(model).kind === "anthropic") {
    return ANTHROPIC_MAX_INLINE_IMAGE_RAW_BYTES;
  }
  return ASSET_LIMITS.inlineImageBytes;
}

export type CloudAssets = Pick<AccountAssets, "head" | "read">;

export type CloudTranscriptImageBlock = {
  type: "image";
  asset: string;
  mimeType: string;
  name: string;
  size: number;
};

export type CloudTranscriptUserContentBlock =
  | { type: "text"; text: string }
  | CloudTranscriptImageBlock;

export type CloudUserMediaRef =
  | { kind: "asset"; partType: "image" | "file"; asset: string; hex: string; mimeType: string; name: string; size?: number }
  | { kind: "recordInline"; partType: "image"; mimeType: string; cursor: number; partIndex: number; approxBytes: number };

export type CloudRawUserMessage = {
  role: "user";
  text: string;
  media: CloudUserMediaRef[];
};

export type CloudRawMessage =
  | CloudRawUserMessage
  | CloudAssistantMessage
  | { role: "toolResult"; toolCallId: string; toolName: string; content: string; isError?: boolean };

const ATTACHED_IMAGE_LINE = /^\[Attached image: (.+) at .+ axo-asset:(sha256:([0-9a-f]{64}))\]$/u;
const ATTACHED_FILE_LINE = /^\[Attached file: (.+) \(([^,()]+), ([^()]+)\) at .+ axo-asset:(sha256:([0-9a-f]{64}))\]$/u;

export function formatAttachmentSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function isInlineImageAttachment(attachment: Pick<Attachment, "mimeType" | "size">): boolean {
  return MODEL_IMAGE_TYPES.has(attachment.mimeType) && attachment.size <= ASSET_LIMITS.inlineImageBytes;
}

/**
 * Lightweight `pi/3` user message content (no inline base64 data): canonical attachment lines in
 * the text block plus lightweight `{ type: "image", asset, mimeType, name, size }` blocks for
 * inline-eligible images.
 */
export function buildCloudUserMessageContent(
  text: string,
  attachments: readonly Attachment[],
): CloudTranscriptUserContentBlock[] {
  if (!attachments.length) return [{ type: "text", text }];
  const lines: string[] = [];
  const imageBlocks: CloudTranscriptImageBlock[] = [];
  for (const attachment of attachments) {
    const hex = attachment.asset.slice("sha256:".length);
    const uri = `axo://assets/${hex}`;
    if (isInlineImageAttachment(attachment)) {
      lines.push(`[Attached image: ${attachment.name} at ${uri} axo-asset:${attachment.asset}]`);
      imageBlocks.push({
        type: "image",
        asset: attachment.asset,
        mimeType: attachment.mimeType,
        name: attachment.name,
        size: attachment.size,
      });
    } else {
      lines.push(`[Attached file: ${attachment.name} (${attachment.mimeType}, ${formatAttachmentSize(attachment.size)}) at ${uri} axo-asset:${attachment.asset}]`);
    }
  }
  const body = [text, ...lines].filter(part => part.length > 0).join("\n\n");
  return [{ type: "text", text: body }, ...imageBlocks];
}

function parseFormattedSizeUpperBound(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const match = /^\s*(\d+)(?:\.(\d+))?\s*(B|KB|MB|GB)\s*$/i.exec(raw);
  if (!match) return undefined;
  const whole = match[1]!;
  const frac = match[2];
  const value = Number(frac ? `${whole}.${frac}` : whole);
  if (!Number.isFinite(value) || value < 0) return undefined;
  const unit = match[3]!.toUpperCase();
  if (unit === "B") return Math.ceil(value);
  // Add half an ULP so rounded display sizes (e.g. 200,000 B -> "195.3 KB") never under-reserve
  // compared to the real asset byte length; unused reservation is released immediately after hydration.
  const halfUlp = frac ? 0.5 * Math.pow(10, -frac.length) : 0.5;
  const upper = value + halfUlp;
  switch (unit) {
    case "KB": return Math.ceil(upper * 1024);
    case "MB": return Math.ceil(upper * 1024 * 1024);
    case "GB": return Math.ceil(upper * 1024 * 1024 * 1024);
    default: return undefined;
  }
}

export function rawUserMessageFromTranscriptContent(
  content: unknown,
  rawOrigin?: unknown,
  cursor?: number,
): CloudRawUserMessage {
  const text = formatCloudUserMessageForLlm(textContent(content), rawOrigin);
  const media: CloudUserMediaRef[] = [];
  const blockAssetHexes = new Set<string>();
  let hasInlineImageBlocks = false;
  if (Array.isArray(content)) {
    for (let partIndex = 0; partIndex < content.length; partIndex++) {
      const rawPart = content[partIndex];
      if (!rawPart || typeof rawPart !== "object") continue;
      const part = rawPart as Record<string, unknown>;
      if (part.type !== "image") continue;
      if (typeof part.asset === "string" && assetRefSchema.safeParse(part.asset).success) {
        const hex = part.asset.slice("sha256:".length);
        const mimeType = typeof part.mimeType === "string" ? part.mimeType : "image/png";
        const name = typeof part.name === "string" && part.name ? part.name : "image";
        const size = typeof part.size === "number" && Number.isInteger(part.size) && part.size >= 0 ? part.size : undefined;
        blockAssetHexes.add(hex);
        media.push({
          kind: "asset",
          partType: "image",
          asset: part.asset,
          hex,
          mimeType,
          name,
          ...(size !== undefined ? { size } : {}),
        });
      } else if (typeof part.data === "string" && part.data.length > 0 && cursor !== undefined) {
        // Retain only lightweight cursor/index coordinates so base64 payloads are never held
        // in memory across tool rounds or outside the runtime-wide media budget.
        hasInlineImageBlocks = true;
        const mimeType = typeof part.mimeType === "string" ? part.mimeType : "";
        const approxBytes = Math.floor((part.data.replace(/\s+/g, "").length * 3) / 4);
        media.push({ kind: "recordInline", partType: "image", mimeType, cursor, partIndex, approxBytes });
      }
    }
  }
  const seenLineHexes = new Set<string>(blockAssetHexes);
  for (const line of text.split("\n")) {
    const imageMatch = ATTACHED_IMAGE_LINE.exec(line);
    if (imageMatch) {
      // Forked Mac pi-axo messages already include inline `{ type: "image", data }` blocks for
      // `[Attached image: ...]` lines; do not synthesize duplicate asset refs alongside them.
      if (hasInlineImageBlocks) continue;
      const [, name, asset, hex] = imageMatch;
      if (hex && !seenLineHexes.has(hex)) {
        seenLineHexes.add(hex);
        media.push({ kind: "asset", partType: "image", asset: asset!, hex, mimeType: "image/png", name: name! });
      }
      continue;
    }
    const fileMatch = ATTACHED_FILE_LINE.exec(line);
    if (fileMatch) {
      const [, name, mimeType, sizeText, asset, hex] = fileMatch;
      if (mimeType === "application/pdf" && hex && !seenLineHexes.has(hex)) {
        seenLineHexes.add(hex);
        const parsedSize = parseFormattedSizeUpperBound(sizeText);
        media.push({
          kind: "asset",
          partType: "file",
          asset: asset!,
          hex,
          mimeType: "application/pdf",
          name: name!,
          ...(parsedSize !== undefined ? { size: parsedSize } : {}),
        });
      }
    }
  }
  return { role: "user", text, media };
}

export type HydrateCloudMessagesOptions = {
  maxTurnMediaBytes?: number;
  maxInlineImageBytes?: number;
  textOnlyFallbackReason?: string;
  budgetOmissionReason?: string;
  readInlineImage?: (cursor: number, partIndex: number) => Promise<string | null>;
};

export type HydratedCloudMessages = {
  messages: CloudMessage[];
  hydratedBytes: number;
  hasMedia: boolean;
};

/**
 * Hydrates multimodal user parts from account assets at LLM-call time with a strict per-turn raw
 * byte budget, prioritizing newest messages first and degrading gracefully to text markers when
 * an asset was deleted, temporarily unreadable, or exceeds the provider/turn budget.
 */
export async function hydrateCloudMessagesWithStats(
  rawMessages: readonly CloudRawMessage[],
  assets?: CloudAssets,
  options?: HydrateCloudMessagesOptions,
): Promise<HydratedCloudMessages> {
  const maxTurnMediaBytes = Math.max(0, options?.maxTurnMediaBytes ?? CLOUD_MAX_TURN_MEDIA_BYTES);
  const maxInlineImageBytes = Math.max(0, options?.maxInlineImageBytes ?? ASSET_LIMITS.inlineImageBytes);
  const fallbackReason = options?.textOnlyFallbackReason;
  const budgetOmissionReason = options?.budgetOmissionReason ?? "turn media size limit";
  const readInlineImage = options?.readInlineImage;
  let remainingBytes = maxTurnMediaBytes;
  let hydratedBytes = 0;
  let hasMedia = false;
  const hydratedUsers = new Map<number, CloudMessage>();
  const encodedCache = new Map<string, { rawBytes: number; data: string }>();

  for (let i = rawMessages.length - 1; i >= 0; i--) {
    const message = rawMessages[i]!;
    if (message.role !== "user") continue;
    if (!message.media.length) {
      hydratedUsers.set(i, { role: "user", content: message.text });
      continue;
    }
    const parts: CloudUserPart[] = [];
    const notes: string[] = [];
    for (const ref of message.media) {
      if (fallbackReason) {
        notes.push(
          ref.kind === "asset"
            ? `[Attachment omitted from inline provider payload (${fallbackReason}): ${ref.name} (axo-asset:${ref.asset}); inspect via app_assets_read if needed]`
            : `[Attachment omitted from inline provider payload (${fallbackReason})]`,
        );
        continue;
      }
      if (ref.kind === "recordInline") {
        if (!MODEL_IMAGE_TYPES.has(ref.mimeType)) {
          notes.push("[Attachment omitted from model context: unsupported inline image type]");
          continue;
        }
        if (ref.approxBytes <= 0 || ref.approxBytes > maxInlineImageBytes || ref.approxBytes > remainingBytes) {
          notes.push(`[Attachment omitted from model context due to ${budgetOmissionReason}]`);
          continue;
        }
        if (!readInlineImage) {
          notes.push("[Attachment unavailable: inline image could not be loaded]");
          continue;
        }
        let rawData: string | null;
        try {
          rawData = await readInlineImage(ref.cursor, ref.partIndex);
        } catch {
          notes.push("[Attachment temporarily unavailable: inline image could not be loaded]");
          continue;
        }
        if (!rawData) {
          notes.push("[Attachment unavailable: inline image could not be loaded]");
          continue;
        }
        const cleaned = rawData.replace(/\s+/g, "");
        const rawBytes = Math.floor((cleaned.length * 3) / 4);
        if (rawBytes <= 0 || rawBytes > maxInlineImageBytes || rawBytes > remainingBytes) {
          notes.push(`[Attachment omitted from model context due to ${budgetOmissionReason}]`);
          continue;
        }
        remainingBytes -= rawBytes;
        hydratedBytes += rawBytes;
        hasMedia = true;
        parts.push({ type: "image", mimeType: ref.mimeType, data: cleaned });
        continue;
      }
      if (!assets) {
        notes.push(`[Attachment unavailable: ${ref.name} (axo-asset:${ref.asset}) could not be loaded]`);
        continue;
      }
      let stored;
      try {
        stored = await assets.head(ref.hex);
      } catch {
        notes.push(`[Attachment temporarily unavailable: ${ref.name} (axo-asset:${ref.asset}) could not be loaded; inspect via app_assets_read if needed]`);
        continue;
      }
      if (!stored) {
        notes.push(`[Attachment unavailable: ${ref.name} (axo-asset:${ref.asset}) is no longer in the account]`);
        continue;
      }
      const isImage = MODEL_IMAGE_TYPES.has(stored.mimeType);
      const isPdf = stored.mimeType === "application/pdf";
      if (!isImage && !isPdf) continue;
      const maxForFile = isImage ? maxInlineImageBytes : CLOUD_MAX_INLINE_PDF_BYTES;
      if (stored.size <= 0) {
        notes.push(`[Attachment unavailable: ${ref.name} (axo-asset:${ref.asset}) is empty]`);
        continue;
      }
      if (stored.size > maxForFile) {
        if (isImage) {
          notes.push(`[Attachment omitted from model context due to provider inline image limit: ${ref.name} (axo-asset:${ref.asset}); inspect via app_assets_read if needed]`);
        }
        continue;
      }
      if (stored.size > remainingBytes) {
        notes.push(`[Attachment omitted from model context due to ${budgetOmissionReason}: ${ref.name} (axo-asset:${ref.asset}); use app_assets_read if needed]`);
        continue;
      }
      let encoded = encodedCache.get(ref.hex);
      if (!encoded) {
        let read;
        try {
          read = await assets.read(ref.hex, 0, stored.size);
        } catch {
          notes.push(`[Attachment temporarily unavailable: ${ref.name} (axo-asset:${ref.asset}) could not be loaded; inspect via app_assets_read if needed]`);
          continue;
        }
        if (!read || read.bytes.byteLength === 0) {
          notes.push(`[Attachment unavailable: ${ref.name} (axo-asset:${ref.asset}) is no longer in the account]`);
          continue;
        }
        if (read.bytes.byteLength > remainingBytes) {
          notes.push(`[Attachment omitted from model context due to ${budgetOmissionReason}: ${ref.name} (axo-asset:${ref.asset}); use app_assets_read if needed]`);
          continue;
        }
        encoded = { rawBytes: read.bytes.byteLength, data: bytesToBase64(read.bytes) };
        encodedCache.set(ref.hex, encoded);
      } else if (encoded.rawBytes > remainingBytes) {
        notes.push(`[Attachment omitted from model context due to ${budgetOmissionReason}: ${ref.name} (axo-asset:${ref.asset}); use app_assets_read if needed]`);
        continue;
      }
      remainingBytes -= encoded.rawBytes;
      hydratedBytes += encoded.rawBytes;
      hasMedia = true;
      if (isImage) {
        parts.push({ type: "image", mimeType: stored.mimeType, data: encoded.data });
      } else {
        parts.push({ type: "file", mimeType: stored.mimeType, data: encoded.data, name: ref.name });
      }
    }
    const combinedText = [message.text, ...notes].filter(Boolean).join("\n\n");
    if (!parts.length) {
      hydratedUsers.set(i, { role: "user", content: combinedText });
    } else {
      hydratedUsers.set(i, {
        role: "user",
        content: [...(combinedText ? [{ type: "text" as const, text: combinedText }] : []), ...parts],
      });
    }
  }

  return {
    messages: rawMessages.map((message, i) => hydratedUsers.get(i) ?? (message as CloudMessage)),
    hydratedBytes,
    hasMedia,
  };
}

export async function hydrateCloudMessages(
  rawMessages: readonly CloudRawMessage[],
  assets?: CloudAssets,
  options?: HydrateCloudMessagesOptions,
): Promise<CloudMessage[]> {
  return (await hydrateCloudMessagesWithStats(rawMessages, assets, options)).messages;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function recordTextSize(line: string, entry: unknown): number {
  const raw = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : null;
  const message = raw?.type === "message" && raw.message && typeof raw.message === "object"
    ? (raw.message as Record<string, unknown>)
    : null;
  if (message?.role === "toolResult" && message.details !== undefined) {
    // `toolResult.details` (e.g. WebviewDetails / McpAppUpstreamDetails) is UI metadata never sent to LLM providers.
    const detailsChars = JSON.stringify(message.details)?.length ?? 0;
    return Math.max(0, line.length - detailsChars);
  }
  if (message?.role !== "user" || !Array.isArray(message.content)) return line.length;
  let inlineDataChars = 0;
  for (const part of message.content) {
    if (part && typeof part === "object" && (part as Record<string, unknown>).type === "image") {
      const data = (part as Record<string, unknown>).data;
      if (typeof data === "string") inlineDataChars += data.length;
    }
  }
  return Math.max(0, line.length - inlineDataChars);
}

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

  async rawMessages(sessionId: string): Promise<CloudRawMessage[]> {
    const records = await this.records(sessionId);
    const messages: CloudRawMessage[] = [];
    let size = 0;
    let compactionSummary: string | null = null;
    // Keep a bounded suffix (or stop at the newest compaction summary); start at a user boundary so no orphaned function responses are sent.
    for (const record of [...records].reverse()) {
      const entry = JSON.parse(record.line);
      size += recordTextSize(record.line, entry);
      if (size > 400_000 && messages.length) break;
      if (entry.type === "compaction" && typeof entry.summary === "string" && entry.summary.trim()) {
        compactionSummary = entry.summary.trim();
        break;
      }
      if (entry.type !== "message") continue;
      const message = entry.message;
      if (message?.role === "user") messages.unshift(rawUserMessageFromTranscriptContent(message.content, entry.axoOrigin, record.cursor));
      else if (message?.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted") messages.unshift(message);
      else if (message?.role === "toolResult") {
        messages.unshift({
          role: "toolResult",
          toolCallId: message.toolCallId,
          toolName: message.toolName,
          content: textContent(message.content),
          ...(message.isError ? { isError: true } : {}),
        });
      }
    }
    while (messages.length && messages[0]?.role !== "user") messages.shift();
    if (compactionSummary) {
      messages.unshift({
        role: "user",
        text: `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${compactionSummary}\n</summary>`,
        media: [],
      });
    }
    return messages;
  }

  async readInlineImage(sessionId: string, cursor: number, partIndex: number): Promise<string | null> {
    if (!Number.isSafeInteger(cursor) || cursor < 1 || !Number.isSafeInteger(partIndex) || partIndex < 0) return null;
    const records = await this.page(sessionId, cursor - 1, 1);
    const record = records[0];
    if (!record || record.cursor !== cursor) return null;
    const entry = JSON.parse(record.line);
    const content = entry?.type === "message" ? entry.message?.content : undefined;
    if (!Array.isArray(content)) return null;
    const part = content[partIndex];
    return part && typeof part === "object" && part.type === "image" && typeof part.data === "string" ? part.data : null;
  }

  async messages(
    sessionId: string,
    options?: { assets?: CloudAssets; maxTurnMediaBytes?: number },
  ): Promise<CloudMessage[]> {
    const raw = await this.rawMessages(sessionId);
    return hydrateCloudMessages(raw, options?.assets, {
      maxTurnMediaBytes: options?.maxTurnMediaBytes,
      readInlineImage: (cursor, partIndex) => this.readInlineImage(sessionId, cursor, partIndex),
    });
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
