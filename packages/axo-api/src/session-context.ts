import { z } from "zod";
import { uuid } from "./identity.ts";
import { commandIdSchema, sessionIdSchema } from "./v1.ts";
import rules from "./session-roles.json" with { type: "json" };

export const sessionRoles = rules;

// Clients can inspect an assignment. Only the account directory can derive one.
export const SESSION_CONTEXT_METHOD = "axo.client.session.context";
export const sessionContextRequestSchema = z.object({
  hostId: uuid, sessionId: sessionIdSchema, commandId: commandIdSchema.optional(),
}).strict();

const revision = z.number().int().nonnegative().safe();
export const sessionContextSchema = z.union([
  z.object({ role: z.enum(["none", "assistant"]), revision }).strict(),
  z.object({
    role: z.enum(["coordinator", "member"]), revision,
    projectId: uuid, projectName: z.string().min(1).max(80), instructions: z.string().max(32_768),
  }).strict(),
]);
export const sessionContextSnapshotSchema = z.object({
  current: sessionContextSchema, supplied: sessionContextSchema.nullable(),
}).strict();
export type SessionContextRequest = z.infer<typeof sessionContextRequestSchema>;
export type SessionContext = z.infer<typeof sessionContextSchema>;
export type SessionContextSnapshot = z.infer<typeof sessionContextSnapshotSchema>;
