import { mentionsSkill, skillPrompt, validSkillName } from "./skill-mention.ts";
import { z } from "zod";
import { uuid } from "./identity.ts";
import { hashSchema } from "./session-sync.ts";
import { hostV1Methods, creationNameSchema, sessionIdSchema } from "./v1.ts";
import { QUEUE_MAX_TEXT } from "./queue.ts";

export const BRANCH_METHOD = "axo.client.branches";
export const BRANCH_CHANGED = "axo.client.branches.changed";
const target = { hostId: uuid, sessionId: sessionIdSchema };
const count = z.number().int().nonnegative();
const cursor = z.number().int().positive();
const at = z.object({ cursor, hash: hashSchema }).strict();
const mutation = { ...target, revision: count, requestId: z.uuid(), epoch: cursor, head: cursor };
const text = z.string().trim().min(1).max(QUEUE_MAX_TEXT)
  .refine(value => new TextEncoder().encode(value).byteLength <= QUEUE_MAX_TEXT);

export const branchChangedSchema = z.object(target).strict();
export const branchRequestSchema = z.discriminatedUnion("op", [
  z.object({ ...target, op: z.literal("list") }).strict(),
  z.object({ ...mutation, op: z.literal("fork"), at, name: creationNameSchema.optional(),
    folder: hostV1Methods["axo.remote.session.branch"].shape.folder, destinationHostId: uuid.optional(), agent: z.enum(["pi", "codex"]).optional() }).strict(),
  z.object({ ...mutation, op: z.literal("backtrack"), at }).strict(),
  z.object({ ...mutation, op: z.literal("edit"), at, text, skill: z.string().max(256).regex(validSkillName).optional() }).strict(),
  z.object({ ...mutation, op: z.literal("restore") }).strict(),
]).refine(request => !("at" in request) || request.at.cursor <= request.head)
  .refine(request => request.op !== "edit" || !request.skill || (mentionsSkill(request.text, request.skill)
    && new TextEncoder().encode(skillPrompt(request.skill, request.text)).length <= QUEUE_MAX_TEXT));
export const branchEntrySchema = z.object({
  ...target, branchId: sessionIdSchema, name: z.string(), createdAt: count,
  parent: z.object({ ...target, cursor: count }).strict().optional(),
  version: z.enum(["edit", "backtrack", "restore"]).optional(),
  keep: count.optional(),
  saved: at.extend({ epoch: cursor }).optional(),
}).strict();
export const branchSnapshotSchema = z.object({
  revision: count, entries: z.array(branchEntrySchema),
  opened: branchChangedSchema.optional(), warning: z.string().optional(),
}).strict();
export type BranchRequest = z.infer<typeof branchRequestSchema>;
export type BranchMutation = Exclude<BranchRequest, { op: "list" }>;
export type BranchEntry = z.infer<typeof branchEntrySchema>;
export type BranchSnapshot = z.infer<typeof branchSnapshotSchema>;
