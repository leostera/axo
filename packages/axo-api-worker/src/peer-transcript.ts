import {
  pi3Entry,
  pi3HeaderHash,
  pi3RecordHash,
  type ClientRecord,
} from "@axo/protocol";
import type { ReadResult } from "./cloud-contracts/session";

const OMITTED_IMAGE_PLACEHOLDER = "[Attached image omitted on fork]";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isDatalessImageBlock(block: unknown): boolean {
  if (!isPlainObject(block) || block.type !== "image") return false;
  return !(typeof block.data === "string" && block.data.length > 0);
}

/**
 * Strips data-less `{ type: "image", ... }` content blocks from a serialized `pi/3` record line
 * before serving it to a peer daemon (`person: false`). Mirrors `strip_dataless_image_blocks` in
 * `crates/axo-agent/src/fork_history.rs` so daemons prior to axod 144 never write data-less image
 * blocks into a forked native Pi transcript.
 *
 * Preserves inline base64 `{ type: "image", data: "...", ... }` blocks, canonical
 * `[Attached image: ...]` text lines, and all non-message entries verbatim.
 */
export function stripDatalessImageBlocksFromLine(line: string): string {
  // Fast path: skip JSON.parse for records that cannot contain an image block.
  if (!line.includes("image") && !line.includes("\\u")) return line;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return line;
  }
  if (!isPlainObject(parsed) || parsed.type !== "message") return line;
  const message = parsed.message;
  if (!isPlainObject(message) || !Array.isArray(message.content)) return line;
  if (!message.content.some(isDatalessImageBlock)) return line;
  const filtered = message.content.filter((block) => !isDatalessImageBlock(block));
  if (filtered.length === 0) {
    filtered.push({ type: "text", text: OMITTED_IMAGE_PLACEHOLDER });
  }
  return JSON.stringify({ ...parsed, message: { ...message, content: filtered } });
}

export function hasDatalessImageBlock(line: string): boolean {
  return stripDatalessImageBlocksFromLine(line) !== line;
}

export function stripDatalessImageBlocksFromRecord(record: ClientRecord): ClientRecord {
  const line = stripDatalessImageBlocksFromLine(record.line);
  return line === record.line ? record : { ...record, line };
}

export function stripDatalessImageBlocksFromRecords(records: readonly ClientRecord[]): ClientRecord[] {
  return records.map(stripDatalessImageBlocksFromRecord);
}

/**
 * Computes the `pi/3` record hash at `targetCursor` that a peer daemon computes over its
 * sanitized mirror (where data-less image blocks have been stripped).
 *
 * Streams pages in order and reuses stored `record.hash` with zero JSON parsing or SHA-256
 * hashing until the first stripped record is encountered. Returns `undefined` if the epoch
 * changed or records are incomplete.
 */
export async function computePeerBranchHash(
  readPage: (after: number, limit: number) => Promise<ReadResult>,
  epoch: number,
  targetCursor: number,
): Promise<string | undefined> {
  if (!Number.isInteger(targetCursor) || targetCursor < 1) return undefined;
  const hashes = new Map<string, string>();
  let headerHash: string | null = null;
  let changed = false;
  let after = 0;
  while (after < targetCursor) {
    const page = await readPage(after, Math.min(64, targetCursor - after));
    if (page.kind !== "records" || page.epoch !== epoch || page.header === null || page.records.length === 0) {
      return undefined;
    }
    for (const record of page.records) {
      if (record.cursor !== after + 1) return undefined;
      const stripped = stripDatalessImageBlocksFromLine(record.line);
      let hash: string;
      if (!changed && stripped === record.line) {
        hash = record.hash;
        if (record.id !== null) hashes.set(record.id, hash);
      } else {
        if (!changed) {
          changed = true;
          headerHash = await pi3HeaderHash(page.header);
        }
        const entry = pi3Entry(stripped);
        if (!entry) return undefined;
        hash = await pi3RecordHash(headerHash!, stripped, entry, (id) => hashes.get(id));
        if (entry.id !== null) hashes.set(entry.id, hash);
      }
      after = record.cursor;
      if (after === targetCursor) return hash;
    }
  }
  return undefined;
}
