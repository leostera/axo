import { z } from "zod";
import { uuid } from "./identity.ts";
import { sessionIdSchema } from "./v1.ts";

/** Account-level routing. A project may contain sessions from several computers. */
export const PROJECTS_METHOD = "axo.client.projects.v2";
export const LEGACY_PROJECTS_METHOD = "axo.client.projects";
export const PROJECTS_CHANGED = "axo.client.projects.changed";
export const PROJECT_CONFLICT = -32009;
export const PROJECT_SESSION_PENDING = -32010;

const revision = z.number().int().nonnegative();
const name = z.string().trim().min(1).max(80).regex(/^[^\u0000-\u001f\u007f]+$/);
const icon = z.enum(["folder", "orbit", "bolt", "cube", "layers", "cloud"]);
const instructions = z.string().max(32_768);
const projectRefSchema = z.object({ hostId: uuid, sessionId: sessionIdSchema }).strict();
// A bulk request, including maximum-length instructions, still fits the client frame budget.
const selection = z.array(projectRefSchema).max(4096).refine(refs =>
  new Set(refs.map(ref => ref.hostId + "/" + ref.sessionId)).size === refs.length);
const metadata = { id: uuid, name, icon, instructions, pinned: z.boolean() };
const projectSchema = z.object({ ...metadata, archived: z.boolean(), coordinator: projectRefSchema.optional(), sessions: z.array(projectRefSchema) }).strict();

export const projectChangedSchema = z.object({ revision }).strict();
export const projectSnapshotSchema = z.object({ revision, projects: z.array(projectSchema) }).strict();
export const projectRequestSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("list") }).strict(),
  z.object({ op: z.literal("create"), revision, ...metadata, sessions: selection }).strict(),
  z.object({
    op: z.literal("update"), revision, id: uuid, name: name.optional(), icon: icon.optional(),
    instructions: instructions.optional(), pinned: z.boolean().optional(), archived: z.boolean().optional(),
  }).strict(),
  z.object({ op: z.literal("coordinate"), revision, id: uuid, sessions: z.tuple([projectRefSchema]) }).strict(),
  z.object({ op: z.literal("move"), revision, id: uuid.nullable(), sessions: selection.nonempty() }).strict(),
]).refine(request => request.op !== "update" || Object.keys(request).length > 3);

export type ProjectRef = z.infer<typeof projectRefSchema>;
export type Project = z.infer<typeof projectSchema>;
export type ProjectRequest = z.infer<typeof projectRequestSchema>;
export type ProjectSnapshot = z.infer<typeof projectSnapshotSchema>;
