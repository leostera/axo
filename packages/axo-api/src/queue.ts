import { mentionsSkill, skillPrompt, validSkillName } from "./skill-mention.ts";
import { z } from "zod";
import { uuid } from "./identity.ts";
import { attachmentsSchema } from "./assets.ts";
import { messageOriginSchema } from "./message-origin.ts";
import { commandIdSchema, sessionIdSchema } from "./v1.ts";

/** An account client talks to Axo here. None of these operations go to the harness. */
export const QUEUE_METHOD = "axo.client.queue";
export const QUEUE_CHANGED = "axo.client.queue.changed";
export const QUEUE_CONFLICT = -32009;
export const QUEUE_MAX_TEXT = 16_000;
export const QUEUE_LIMIT = 100;

const target = { hostId: uuid, sessionId: sessionIdSchema };
const revision = z.number().int().nonnegative();
const change = { ...target, revision, id: commandIdSchema };
const prompt = {
  text: z.string().max(QUEUE_MAX_TEXT),
  skill: z.string().max(256).regex(validSkillName).optional(),
  attachments: attachmentsSchema,
  origin: messageOriginSchema.optional(),
};
export const queueRequestSchema = z.discriminatedUnion("op", [
  z.object({ ...target, op: z.literal("list") }).strict(),
  z.object({ ...change, op: z.literal("enqueue"), ...prompt }).strict(),
  z.object({ ...change, op: z.literal("save"), text: prompt.text }).strict(),
  z.object({ ...change, op: z.literal("move"), beforeId: commandIdSchema.nullable() }).strict(),
  z.object({ ...change, op: z.enum(["edit", "cancel", "delete", "steer", "retry"]) }).strict(),
]);
export const queueItemSchema = z.object({
  ...prompt, id: commandIdSchema, editing: z.boolean(),
  state: z.enum(["queued", "sending", "failed", "uncertain"]),
  delivery: z.enum(["steer", "followUp"]),
}).strict();
export const queueSnapshotSchema = z.object({ revision, items: z.array(queueItemSchema).max(QUEUE_LIMIT) }).strict();
export const queueChangedSchema = z.object({ ...target, revision }).strict();
export type QueueRequest = z.infer<typeof queueRequestSchema>;
export type QueueItem = z.infer<typeof queueItemSchema>;
export type QueueSnapshot = z.infer<typeof queueSnapshotSchema>;

export function queuePromptText(item: Pick<QueueItem, "text" | "skill">): string {
  return item.skill ? skillPrompt(item.skill, item.text) : item.text;
}

/** Only an original, deliberately picked skill may survive an edit. */
export function revisedQueueItem(item: QueueItem, input: string): QueueItem | null {
  const text = input.trim();
  if (!text && !item.attachments.length) return null;
  const skill = item.skill && mentionsSkill(text, item.skill) ? item.skill : undefined;
  const next = { ...item, text, skill, editing: false };
  if (new TextEncoder().encode(queuePromptText(next)).length > QUEUE_MAX_TEXT) return null;
  return next;
}

/** Apply one intent to the revision the person saw. A conflict always leaves the queue intact. */
export function changeQueue(current: QueueSnapshot, request: QueueRequest): QueueSnapshot | null {
  if (request.op === "list") return current;
  if (request.revision !== current.revision) return null;
  const items = current.items.slice();
  const index = items.findIndex(item => item.id === request.id);
  const item = items[index];
  const mutable = (row: QueueItem) => !row.editing && (row.state === "queued" || row.state === "failed");
  if (request.op === "enqueue") {
    if (item || items.length >= QUEUE_LIMIT) return null;
    const next = revisedQueueItem({
      id: request.id, text: request.text, skill: request.skill, attachments: request.attachments,
      ...(request.origin ? { origin: request.origin } : {}),
      state: "queued", editing: false, delivery: "followUp",
    }, request.text);
    if (!next || next.skill !== request.skill) return null;
    items.push(next);
  } else {
    if (!item || item.state === "sending") return null;
    switch (request.op) {
      case "delete":
        items.splice(index, 1);
        break;
      case "edit":
        if (!mutable(item)) return null;
        items[index] = { ...item, editing: true };
        break;
      case "cancel":
        if (!item.editing) return null;
        items[index] = { ...item, editing: false };
        break;
      case "save": {
        if (!item.editing) return null;
        const next = revisedQueueItem(item, request.text);
        if (!next) return null;
        items[index] = { ...next, state: "queued", delivery: "followUp" };
        break;
      }
      case "move": {
        const before = request.beforeId === null ? items.length : items.findIndex(r => r.id === request.beforeId);
        if (before < 0 || before === index) return null;
        const to = before > index ? before - 1 : before;
        if (!items.slice(Math.min(index, to), Math.max(index, to) + 1).every(mutable)) return null;
        items.splice(index, 1);
        items.splice(to, 0, item);
        break;
      }
      case "steer":
        if (!mutable(item) || items.some(r => r.state === "sending")) return null;
        items[index] = { ...item, state: "sending", delivery: "steer" };
        break;
      case "retry":
        if (item.editing || (item.state !== "failed" && item.state !== "uncertain")) return null;
        if (items.some(r => r.state === "sending")) return null;
        items[index] = { ...item, state: item.delivery === "steer" ? "sending" : "queued" };
        break;
    }
  }
  return { revision: current.revision + 1, items };
}
