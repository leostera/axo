import { sessionIdSchema, type ClientRecord } from "@axo/protocol";
import { z } from "zod";

/** Structural dependency: CloudTranscripts implements this without a runtime/parent import. */
export type CloudHistoryTranscripts = {
  head(sessionId: string): Promise<{ epoch: number; count: number } | null>;
  page(sessionId: string, after: number, limit: number): Promise<ClientRecord[]>;
};
export type CloudHistoryItem = {
  id: string;
  at: string;
  kind: "user" | "assistant" | "tool_call" | "tool_result" | "notice";
  text?: string;
  submissionId?: string;
  tool?: { callId: string; name: string; input?: unknown; output?: string; isError?: boolean };
};
export type CloudHistory = { items: CloudHistoryItem[]; nextCursor?: string };

const position = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const index = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const cursorSchema = z.object({
  v: z.literal(1), session: sessionIdSchema, epoch: position,
  direction: z.enum(["start", "end"]), record: position, part: index,
}).strict();
type Cursor = z.infer<typeof cursorSchema>;
const historyArgs = z.object({
  from: z.enum(["start", "end"]).default("end"),
  cursor: z.string().min(1).max(1_024).optional(),
  limit: z.number().int().min(1).max(200).default(50),
  format: z.enum(["messages", "tools"]).default("messages"),
});
const managedId = /^[A-Za-z0-9_.:-]{1,128}$/;
const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const string = (value: unknown): string => typeof value === "string" ? value : "";

function decodeCursor(raw: string, sessionId: string): Cursor {
  try {
    if (!/^cloud-history:[A-Za-z0-9_-]+$/.test(raw)) throw new Error();
    const encoded = raw.slice("cloud-history:".length).replace(/-/g, "+").replace(/_/g, "/");
    const cursor = cursorSchema.parse(JSON.parse(atob(encoded)));
    if (cursor.session !== sessionId) throw new Error();
    return cursor;
  } catch { throw new Error("Invalid cloud history cursor for this session"); }
}
function encodeCursor(cursor: Cursor): string {
  return "cloud-history:" + btoa(JSON.stringify(cursor)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function timestamp(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value !== "number" && (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T/.test(value))) continue;
    const millis = typeof value === "number" ? value : Date.parse(value);
    if (!Number.isFinite(millis)) continue;
    const date = new Date(millis);
    if (Number.isFinite(date.getTime()) && date.getUTCFullYear() >= 0 && date.getUTCFullYear() <= 9999) return date.toISOString();
  }
  // Missing/broken source timestamps must be stable across pages, not the time of this read.
  return "1970-01-01T00:00:00.000Z";
}
function textContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map(object).filter(part => part.type === "text").map(part => string(part.text)).join("\n");
}
function outputText(value: unknown): string {
  return typeof value === "string" ? value : value === undefined ? "" : JSON.stringify(value);
}
function validId(value: unknown): string | undefined {
  return typeof value === "string" && managedId.test(value) ? value : undefined;
}

/** Every raw record has a stable position even if it contains only metadata or unknown blocks.
 * Tools are ordinary normalized messages in the native Pi reader, including form tool output;
 * no raw records, hidden reasoning, or sealed computer-input decoding is exposed here.
 */
function normalize(record: ClientRecord, sessionId: string, epoch: number): CloudHistoryItem[] {
  let entry: Record<string, unknown>;
  try { entry = object(JSON.parse(record.line)); }
  catch { entry = { type: "invalid", text: "Unreadable transcript record" }; }
  const message = object(entry.message);
  const at = timestamp(entry.timestamp, message.timestamp);
  const submissionId = validId(message.submissionId) ?? validId(entry.submissionId);
  const items: CloudHistoryItem[] = [];
  const add = (item: Omit<CloudHistoryItem, "id" | "at">) => {
    items.push({ id: `h:${sessionId}:${epoch}:${record.cursor}:${items.length}`, at, ...(submissionId && { submissionId }), ...item });
  };
  const role = entry.type === "message" ? message.role : undefined;
  if (role === "user") {
    let text = textContent(message.content);
    if (!text && Array.isArray(message.content)) {
      const images = message.content.map(object).filter(part => part.type === "image");
      if (images.length) {
        text = images.map(part => {
          const name = string(part.name);
          const asset = string(part.asset);
          return name && asset ? `[Attached image: ${name} axo-asset:${asset}]`
            : name ? `[Attached image: ${name}]`
            : "[Image attachment]";
        }).join("\n");
      }
    }
    add({ kind: "user", text });
  }
  if (role === "assistant") {
    let text = textContent(message.content);
    const error = string(message.errorMessage);
    if (error && !text.includes(error)) text = [text, error].filter(Boolean).join("\n");
    if (!text && (message.stopReason === "error" || message.stopReason === "aborted"))
      text = message.stopReason === "error" ? "Assistant failed" : "Assistant stopped";
    if (text) add({ kind: "assistant", text });
    for (const block of Array.isArray(message.content) ? message.content.map(object) : []) {
      if (block.type !== "toolCall") continue;
      add({ kind: "tool_call", tool: {
        callId: validId(block.id) ?? `call:${record.cursor}:${items.length}`,
        name: string(block.name) || "tool",
        ...(block.arguments !== undefined && { input: block.arguments }),
      } });
    }
  }
  if (role === "toolResult") {
    const content = textContent(message.content);
    const output = content || outputText(message.output ?? (!Array.isArray(message.content) ? message.content : undefined)) || string(message.errorMessage);
    add({ kind: "tool_result", tool: {
      callId: validId(message.toolCallId) ?? `call:${record.cursor}:0`,
      name: string(message.toolName) || "tool", output,
      ...(typeof message.isError === "boolean" && { isError: message.isError }),
    } });
  }
  if (!items.length) {
    const data = object(entry.data);
    const command = validId(data.commandId);
    const receipt = entry.type === "custom" && command ? validId(`sub_${command}`) : undefined;
    const text = string(entry.text) || string(entry.message) ||
      (entry.type === "session_info" ? string(entry.name) : string(entry.customType)) ||
      (role === "assistant" ? "Assistant message" : string(entry.type)) || "Transcript record";
    add({ kind: "notice", text, ...(receipt && { submissionId: receipt }) });
  }
  return items;
}

type Located = { record: number; part: number; item: CloudHistoryItem };

/** Read at most limit raw records, never a full transcript. Cursor positions are exclusive
 * boundaries for older pages and inclusive next-item positions for forward pages. Both modes
 * return chronological items; a large assistant record may span any number of result pages.
 */
export async function readCloudHistory(
  transcripts: CloudHistoryTranscripts, sessionId: string, args: Record<string, unknown>,
): Promise<CloudHistory> {
  sessionIdSchema.parse(sessionId);
  const input = historyArgs.parse(args);
  const cursor = input.cursor ? decodeCursor(input.cursor, sessionId) : undefined;
  const head = await transcripts.head(sessionId);
  if (cursor && (!head || cursor.epoch !== head.epoch || cursor.record > head.count))
    throw new Error("Cloud history cursor is stale; restart pagination");
  if (!head?.count) return { items: [] };
  const direction = cursor?.direction ?? input.from;
  let boundaryRecord = cursor?.record ?? (direction === "start" ? 1 : head.count);
  let boundaryPart = cursor?.part;
  // A reverse boundary at part zero lies immediately before this entire record.
  if (direction === "end" && boundaryPart === 0) { boundaryRecord--; boundaryPart = undefined; }
  if (boundaryRecord === 0) return { items: [] };
  const after = direction === "start" ? boundaryRecord - 1 : Math.max(0, boundaryRecord - input.limit);
  const count = direction === "start" ? Math.min(input.limit, head.count - after) : boundaryRecord - after;
  const records = await transcripts.page(sessionId, after, count);
  // A reset, hole, duplicate, or reordered response cannot silently advance the cursor.
  if (records.length !== count || records.some((record, i) => record.cursor !== after + i + 1))
    throw new Error("Cloud history changed; restart pagination");
  const located: Located[] = [];
  for (const record of records) {
    const items = normalize(record, sessionId, head.epoch);
    if (record.cursor === boundaryRecord && boundaryPart !== undefined &&
      (boundaryPart > items.length || (direction === "start" && boundaryPart === items.length)))
      throw new Error("Invalid cloud history cursor part");
    items.forEach((item, part) => {
      if (record.cursor === boundaryRecord && boundaryPart !== undefined &&
        (direction === "start" ? part < boundaryPart : part >= boundaryPart)) return;
      located.push({ record: record.cursor, part, item });
    });
  }
  const page = direction === "start" ? located.slice(0, input.limit) : located.slice(-input.limit);
  if (!page.length) return { items: [] };
  let next: { record: number; part: number } | undefined;
  if (direction === "end") {
    const first = page[0]!;
    if (first.record > 1 || first.part > 0) next = { record: first.record, part: first.part };
  } else {
    const last = page.at(-1)!;
    const following = located[located.indexOf(last) + 1];
    if (following) next = { record: following.record, part: following.part };
    else if (last.record < head.count) next = { record: last.record + 1, part: 0 };
  }
  return {
    items: page.map(value => value.item),
    ...(next && { nextCursor: encodeCursor({ v: 1, session: sessionId, epoch: head.epoch, direction, ...next }) }),
  };
}
