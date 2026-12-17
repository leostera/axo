import { z } from "zod";
import { uuid } from "./identity.ts";
import { sessionIdSchema } from "./v1.ts";

/** One ordinary session, outside all projects, opened from any client of this account. */
export const ASSISTANT_METHOD = "axo.client.assistant";
export const ASSISTANT_CHANGED = "axo.client.assistant.changed";
export const ASSISTANT_CONFLICT = -32017;
export const ASSISTANT_SESSION_PENDING = -32018;

const session = z.object({ hostId: uuid, sessionId: sessionIdSchema }).strict();
export const assistantRequestSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("get") }).strict(),
  z.object({ op: z.literal("claim"), token: uuid }).strict(),
  session.extend({ op: z.literal("bind"), token: uuid }).strict(),
  z.object({ op: z.literal("release"), token: uuid }).strict(),
]);

/** Only the winning claim grants permission to create a session. Never return a lease token. */
export const assistantSnapshotSchema = z.object({
  session: session.nullable(), claimed: z.boolean(),
}).strict().refine(snapshot => !snapshot.claimed || snapshot.session === null);

export type AssistantRequest = z.infer<typeof assistantRequestSchema>;
export type AssistantSnapshot = z.infer<typeof assistantSnapshotSchema>;
