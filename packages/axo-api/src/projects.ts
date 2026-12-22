import { z } from "zod";
import { uuid } from "./identity.ts";
import { piModelRefSchema, thinkingLevelSchema } from "./pi.ts";
import { agentKindSchema, sessionIdSchema } from "./v1.ts";

/** Account-level routing. A project may contain sessions from several computers. */
export const PROJECTS_METHOD = "axo.client.projects.v4";
export const PROJECTS_V3_METHOD = "axo.client.projects.v3";
export const PROJECTS_V2_METHOD = "axo.client.projects.v2";
export const LEGACY_PROJECTS_METHOD = "axo.client.projects";
export const PROJECTS_CHANGED = "axo.client.projects.changed";
export const PROJECT_DEFAULTS_METHOD = "axo.client.projects.defaults";
export const PROJECT_DEFAULTS_CHANGED = "axo.client.projects.defaults.changed";
export const PROJECT_CONFLICT = -32009;
export const PROJECT_SESSION_PENDING = -32010;
export const PROJECT_DEFAULTS_MAX_INSTRUCTIONS = 16_384;
export const MAX_COMPOSED_PROJECT_INSTRUCTIONS = 32_768;
export const MAXIMIZE_PARALLELISM_DIRECTIVE =
  "Maximize parallelism: decompose work into disjoint subtasks with clear file/module ownership and delegate them concurrently to parallel OTP-supervised subagents (using agents_create with projectId, workspace, and supervisor set to your own host-qualified ID) instead of running independent tracks serially.";

const revision = z.number().int().nonnegative();
const name = z.string().trim().min(1).max(80).regex(/^[^\u0000-\u001f\u007f]+$/);
// Older clients require a known icon and strictly decode every project in the directory.
export const projectIcons = ["folder", "orbit", "bolt", "cube", "layers", "cloud"] as const;
export const projectSymbols = [
  "terminal", "code", "branch", "database", "cpu", "network", "globe", "plug",
  "wrench", "flask", "shield", "chart", "checklist", "book", "mail", "chat",
  "waveform", "camera", "video", "pencil", "rocket", "star", "moon", "sparkles",
] as const;
const icon = z.enum(projectIcons);
// RGI covers multi-codepoint emoji, including flags, skin tones and joined sequences.
const emoji = new RegExp("^\\p{RGI_Emoji}$", "v");
export function isProjectEmoji(value: string) {
  return value.length <= 64 && (emoji.test(value) || emoji.test(value + "\uFE0F"));
}
const symbol = z.union([z.enum(projectSymbols), z.string().refine(isProjectEmoji)]);
const instructions = z.string().max(32_768);
const projectRefSchema = z.object({ hostId: uuid, sessionId: sessionIdSchema }).strict();
// A bulk request, including maximum-length instructions, still fits the client frame budget.
const selection = z.array(projectRefSchema).max(4096).refine(refs =>
  new Set(refs.map(ref => ref.hostId + "/" + ref.sessionId)).size === refs.length);
// Store identities only. Each machine advertises its own model names and supported levels.
export const projectModelSchema = z.object({
  agent: agentKindSchema,
  model: piModelRefSchema.pick({ provider: true, id: true }).optional(),
  thinkingLevel: thinkingLevelSchema.optional(),
}).strict().refine(choice => choice.model ? choice.agent !== "claude-code" : !choice.thinkingLevel);
export type ProjectModel = z.infer<typeof projectModelSchema>;

export const projectDefaultsSchema = z.object({
  maximizeParallelism: z.boolean(),
  instructions: z.string().max(PROJECT_DEFAULTS_MAX_INSTRUCTIONS),
  coordinatorModel: projectModelSchema.nullable(),
  sessionModel: projectModelSchema.nullable(),
}).strict();
export type ProjectDefaults = z.infer<typeof projectDefaultsSchema>;

export const DEFAULT_PROJECT_DEFAULTS: ProjectDefaults = {
  maximizeParallelism: false,
  instructions: "",
  coordinatorModel: null,
  sessionModel: null,
};

export const projectDefaultsPatchSchema = z.object({
  maximizeParallelism: z.boolean().optional(),
  instructions: z.string().max(PROJECT_DEFAULTS_MAX_INSTRUCTIONS).optional(),
  coordinatorModel: projectModelSchema.nullable().optional(),
  sessionModel: projectModelSchema.nullable().optional(),
}).strict();
export type ProjectDefaultsPatch = z.infer<typeof projectDefaultsPatchSchema>;

export const projectDefaultsRequestSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("get") }).strict(),
  z.object({
    op: z.literal("update"),
    maximizeParallelism: z.boolean().optional(),
    instructions: z.string().max(PROJECT_DEFAULTS_MAX_INSTRUCTIONS).optional(),
    coordinatorModel: projectModelSchema.nullable().optional(),
    sessionModel: projectModelSchema.nullable().optional(),
  }).strict(),
]);
export type ProjectDefaultsRequest = z.infer<typeof projectDefaultsRequestSchema>;

/** Inheritance order: Project explicit default -> Global Project Default -> System default (undefined). */
export function resolveProjectModel(
  projectModel: ProjectModel | null | undefined,
  globalDefault: ProjectModel | null | undefined,
): ProjectModel | undefined {
  return projectModel ?? globalDefault ?? undefined;
}

function truncateUtf16(value: string, maxUnits: number): string {
  if (value.length <= maxUnits) return value;
  const end = maxUnits > 0 && value.charCodeAt(maxUnits - 1) >= 0xd800 && value.charCodeAt(maxUnits - 1) <= 0xdbff
    ? maxUnits - 1
    : maxUnits;
  return value.slice(0, end);
}

/** Compose effective user-provided project instructions from global defaults + per-project instructions. */
export function composeProjectInstructions(input: {
  role: "coordinator" | "member";
  projectInstructions: string;
  defaults: Pick<ProjectDefaults, "maximizeParallelism" | "instructions">;
}): string {
  const parts: string[] = [];
  if (input.role === "coordinator" && input.defaults.maximizeParallelism) {
    parts.push(MAXIMIZE_PARALLELISM_DIRECTIVE);
  }
  const globalInstructions = input.defaults.instructions.trim();
  if (globalInstructions) {
    parts.push(globalInstructions);
  }
  if (input.projectInstructions) {
    parts.push(input.projectInstructions);
  }
  if (parts.length === 0) return "";
  if (parts.length === 1) return truncateUtf16(parts[0]!, MAX_COMPOSED_PROJECT_INSTRUCTIONS);
  return truncateUtf16(parts.join("\n\n"), MAX_COMPOSED_PROJECT_INSTRUCTIONS);
}

const metadata = {
  id: uuid, name, icon, symbol: symbol.optional(), instructions, pinned: z.boolean(),
  coordinatorModel: projectModelSchema.optional(), sessionModel: projectModelSchema.optional(),
};
const projectSchema = z.object({ ...metadata, archived: z.boolean(), coordinator: projectRefSchema.optional(), sessions: z.array(projectRefSchema) }).strict();

export const projectChangedSchema = z.object({ revision }).strict();
export const projectSnapshotSchema = z.object({ revision, projects: z.array(projectSchema) }).strict();
export const projectRequestSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("list") }).strict(),
  z.object({ op: z.literal("create"), revision, ...metadata, sessions: selection }).strict(),
  z.object({
    op: z.literal("update"), revision, id: uuid, name: name.optional(), icon: icon.optional(),
    coordinatorModel: projectModelSchema.nullish(), sessionModel: projectModelSchema.nullish(),
    symbol: symbol.nullish(), instructions: instructions.optional(), pinned: z.boolean().optional(), archived: z.boolean().optional(),
  }).strict(),
  z.object({ op: z.literal("coordinate"), revision, id: uuid, sessions: z.tuple([projectRefSchema]) }).strict(),
  z.object({ op: z.literal("promote"), revision, id: uuid, sessions: z.tuple([projectRefSchema]) }).strict(),
  z.object({ op: z.literal("move"), revision, id: uuid.nullable(), sessions: selection.nonempty() }).strict(),
]).refine(request => request.op !== "update" || Object.keys(request).length > 3);

export type ProjectRef = z.infer<typeof projectRefSchema>;
export type Project = z.infer<typeof projectSchema>;
export type ProjectRequest = z.infer<typeof projectRequestSchema>;
export type ProjectSnapshot = z.infer<typeof projectSnapshotSchema>;

/** A usage read never returns the conversation or changes the open session. */
export const PROJECT_USAGE_METHOD = "axo.client.projects.usage";
export const PROJECT_USAGE_BATCH = 8;
const count = z.number().int().nonnegative();
export const projectUsageRequestSchema = z.object({
  id: uuid, revision,
  sessions: z.array(projectRefSchema).min(1).max(PROJECT_USAGE_BATCH).refine(refs =>
    new Set(refs.map(ref => ref.hostId + "/" + ref.sessionId)).size === refs.length),
}).strict();

const sessionUsageSchema = z.object({
  head: count, through: count, messages: count, toolCalls: count, assistantMessages: count,
  meteredMessages: count, pricedMessages: count, input: count, output: count, cacheRead: count,
  cacheWrite: count, totalTokens: count, costUSD: z.number().finite().nonnegative(),
}).strict();
const projectUsageRowSchema = projectRefSchema.extend({ inherited: count, usage: sessionUsageSchema.nullable() });
export const projectUsageResultSchema = z.object({
  revision, rows: z.array(projectUsageRowSchema).max(PROJECT_USAGE_BATCH),
}).strict();

export type SessionUsage = z.infer<typeof sessionUsageSchema>;
export type ProjectUsageRequest = z.infer<typeof projectUsageRequestSchema>;
export type ProjectUsageResult = z.infer<typeof projectUsageResultSchema>;
export type ProjectUsageRow = z.infer<typeof projectUsageRowSchema>;
