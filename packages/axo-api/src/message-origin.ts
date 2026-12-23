import { z } from "zod";

/**
 * First-class structured origin metadata attached to machine-originated user turns
 * (`axoOrigin` on `pi/3` transcript records and `origin` on shared snapshot messages).
 *
 * Keeps human-readable message prose clean for the LLM while giving UI clients typed
 * structured data to render rich event/agent/supervision/timer badges without regex parsing.
 */
export const messageOriginDisplaySchema = z.object({
  title: z.string().min(1).max(120),
  detail: z.string().max(80).optional(),
  tone: z.enum(["neutral", "info", "success", "warning", "danger"]).optional(),
  icon: z.string().max(32).optional(),
  url: z.string().max(512).optional(),
});
export type MessageOriginDisplay = z.infer<typeof messageOriginDisplaySchema>;

export const messageOriginSenderSchema = z.object({
  id: z.string().max(128).optional(),
  name: z.string().max(120).optional(),
  emoji: z.string().max(16).optional(),
});
export type MessageOriginSender = z.infer<typeof messageOriginSenderSchema>;

export const messageOriginSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("mcpfs_event"),
    server: z.string().max(120).optional(),
    eventName: z.string().min(1).max(160),
    eventType: z.string().max(160).optional(),
    eventId: z.string().max(256).optional(),
    cursor: z.string().max(256).optional(),
    label: z.string().max(160).optional(),
    resourceUri: z.string().max(512).optional(),
    subscriptionId: z.string().max(128).optional(),
    timestamp: z.string().max(64).optional(),
    display: messageOriginDisplaySchema.optional(),
    payload: z.unknown().optional(),
  }),
  z.object({
    kind: z.literal("agent"),
    sender: messageOriginSenderSchema.optional(),
  }),
  z.object({
    kind: z.literal("supervision"),
    event: z.enum(["completed", "blocked", "failed"]),
    workerId: z.string().max(256).optional(),
    workerName: z.string().max(120).optional(),
    workerEmoji: z.string().max(16).optional(),
    supervisionId: z.string().max(128).optional(),
    reason: z.string().max(256).optional(),
  }),
  z.object({
    kind: z.literal("timer"),
    timerId: z.string().max(128).optional(),
    label: z.string().max(160).optional(),
  }),
]);
export type MessageOrigin = z.infer<typeof messageOriginSchema>;
