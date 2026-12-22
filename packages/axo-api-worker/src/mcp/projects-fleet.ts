/**
 * Account-wide MCP server protocol implementation for `dev.leostera.mcp/projects` (7 tools).
 *
 * Served on `POST https://axo.leostera.dev/mcp` (and the focused `/mcp/projects` profile).
 * Backed directly by `AxoAccountManager.projectRequest` / `projectUsage` so every mutation
 * enforces live session verification, host session ownership (`HostDO.hasProjectSessions`),
 * optimistic revision concurrency, and live `axo.client.projects.changed` fan-out to Web & iOS.
 */
import {
  PROJECT_CONFLICT,
  PROJECT_SESSION_PENDING,
  PROJECT_USAGE_BATCH,
  projectRequestSchema,
  projectUsageRequestSchema,
  resolveProjectModel,
  sessionIdSchema,
  uuid,
  type Project,
  type ProjectRef,
  type ProjectRequest,
  type ProjectSnapshot,
  type ProjectUsageRow,
  type SessionUsage,
} from "@axo/protocol";
import type { AgentAccessLevel, AuthExports } from "../auth/account-access";
import type { SignIn } from "../auth/sign-in-lease";
import type { ProjectOutcome } from "../project-store";

export const PROJECTS_EXTENSION_ID = "dev.leostera.mcp/projects" as const;

export const PROJECT_ICONS = ["folder", "orbit", "bolt", "cube", "layers", "cloud"] as const;

export const FLEET_PROJECTS_CAPABILITIES = {
  version: "2026-12-17",
  icons: [...PROJECT_ICONS],
  maxNameLength: 80,
  maxInstructionsLength: 32_768,
  maxProjects: 512,
  maxSessionsPerMove: 4096,
  supportsCoordinator: true,
  supportsUsage: true,
  usageBatchSize: PROJECT_USAGE_BATCH,
} as const;

export const PROJECT_TOOL_NAMES = new Set([
  "projects_list",
  "projects_get",
  "projects_create",
  "projects_update",
  "projects_move",
  "projects_coordinate",
  "projects_usage",
]);

export type ProjectHost = {
  readonly hostId: string;
  readonly name: string;
};

export type FleetProjectsContext = {
  readonly accountId: string;
  readonly sessionDigest: string;
  readonly access: AgentAccessLevel;
  readonly hosts: ReadonlyArray<ProjectHost>;
  readonly exports: AuthExports;
  readonly findHostByRef: (ref: string) => ProjectHost | null;
  readonly encodeFleetId: (hostName: string, rawId: string) => string;
};

type ProjectErrorCode =
  | "invalid_argument"
  | "not_found"
  | "already_exists"
  | "conflict"
  | "archived"
  | "session_pending"
  | "session_in_other_project"
  | "not_a_member"
  | "quota_exceeded"
  | "unauthorized"
  | "forbidden"
  | "unavailable"
  | "internal";

type ProjectErrorRetry = "never" | "safe" | "unknown";

export type ProjectToolResult = {
  content: Array<{ type: "text"; text: string }>;
  structuredContent: Record<string, unknown>;
  isError?: true;
};

type WireSessionRef = {
  id: string;
  hostId: string;
  host?: string;
  sessionId: string;
};

type WireProject = {
  id: string;
  name: string;
  icon: string;
  instructions: string;
  pinned: boolean;
  archived: boolean;
  coordinator?: WireSessionRef;
  sessions: WireSessionRef[];
};

const MAX_AUTO_CONFLICT_RETRIES = 2;

const sessionSelectorJsonSchema = {
  oneOf: [
    {
      type: "string",
      minLength: 1,
      maxLength: 256,
      description: "Session/agent handle as '<host>:<sessionId>' or '<hostId>/<sessionId>'.",
    },
    {
      type: "object",
      properties: {
        hostId: { type: "string", minLength: 1, maxLength: 128 },
        sessionId: { type: "string", minLength: 1, maxLength: 128 },
      },
      required: ["hostId", "sessionId"],
      additionalProperties: false,
    },
  ],
};

export function fleetProjectToolDefinitions(): Array<Record<string, unknown>> {
  const projectIdProp = {
    type: "string",
    format: "uuid",
    description: "Project UUID (from projects_list or projects_get).",
  };
  const revisionProp = {
    type: "integer",
    minimum: 0,
    description:
      "Optional directory revision for strict optimistic concurrency. When omitted, the latest revision is read automatically.",
  };
  const iconProp = {
    type: "string",
    enum: [...PROJECT_ICONS],
    description: "Project icon identifier.",
  };

  return [
    {
      name: "projects_list",
      description:
        "List all projects on this Axo account with their instructions, coordinator, member sessions (<host>:<sessionId>), and directory revision.",
      inputSchema: {
        type: "object",
        properties: {
          includeArchived: {
            type: "boolean",
            description: "Include archived projects (default: true).",
          },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    {
      name: "projects_get",
      description:
        "Fetch one project by projectId (UUID) or case-insensitive name, including its current member sessions and coordinator.",
      inputSchema: {
        type: "object",
        properties: {
          projectId: projectIdProp,
          name: {
            type: "string",
            minLength: 1,
            maxLength: 80,
            description: "Case-insensitive project name.",
          },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    {
      name: "projects_create",
      description:
        "Create a new project on this Axo account with optional instructions, icon, pin state, and initial member sessions.",
      inputSchema: {
        type: "object",
        required: ["name"],
        properties: {
          name: { type: "string", minLength: 1, maxLength: 80 },
          icon: iconProp,
          instructions: { type: "string", maxLength: 32_768 },
          pinned: { type: "boolean" },
          sessions: {
            type: "array",
            maxItems: 4096,
            items: sessionSelectorJsonSchema,
            description: "Optional initial sessions to file into the new project.",
          },
          revision: revisionProp,
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    {
      name: "projects_update",
      description:
        "Update a project's name, icon, instructions, pinned state, or archived state.",
      inputSchema: {
        type: "object",
        required: ["projectId"],
        properties: {
          projectId: projectIdProp,
          name: { type: "string", minLength: 1, maxLength: 80 },
          icon: iconProp,
          instructions: { type: "string", maxLength: 32_768 },
          pinned: { type: "boolean" },
          archived: { type: "boolean" },
          revision: revisionProp,
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    {
      name: "projects_move",
      description:
        "Add or move one or more sessions (<host>:<sessionId> or <hostId>/<sessionId>) into a project, or pass projectId: null to remove them from any project.",
      inputSchema: {
        type: "object",
        required: ["projectId", "sessions"],
        properties: {
          projectId: {
            oneOf: [projectIdProp, { type: "null" }],
            description: "Destination project UUID, or null to unfile sessions back to standalone.",
          },
          sessions: {
            type: "array",
            minItems: 1,
            maxItems: 4096,
            items: sessionSelectorJsonSchema,
          },
          revision: revisionProp,
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    {
      name: "projects_coordinate",
      description:
        "Assign a project's initial coordinator (mode='coordinate') or hand off coordination to an existing member session without moving either session (mode='promote'). When mode is omitted, assigns if empty or promotes if a coordinator already exists.",
      inputSchema: {
        type: "object",
        required: ["projectId", "session"],
        properties: {
          projectId: projectIdProp,
          session: sessionSelectorJsonSchema,
          mode: {
            type: "string",
            enum: ["coordinate", "promote"],
            description: "Optional explicit operation mode.",
          },
          revision: revisionProp,
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    {
      name: "projects_usage",
      description:
        "Read deduplicated token, message, tool-call, and cost usage for a project's member sessions without mutating any session.",
      inputSchema: {
        type: "object",
        required: ["projectId"],
        properties: {
          projectId: projectIdProp,
          sessions: {
            type: "array",
            minItems: 1,
            maxItems: PROJECT_USAGE_BATCH,
            items: sessionSelectorJsonSchema,
            description:
              "Optional subset of up to 8 member sessions to meter. Omit to meter all members of the project.",
          },
        },
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
  ];
}

// ─── Formatting & parsing helpers ───────────────────────────────────────────

function okResult(structuredContent: Record<string, unknown>): ProjectToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(structuredContent) }],
    structuredContent,
  };
}

function errResult(
  code: ProjectErrorCode,
  message: string,
  retry: ProjectErrorRetry,
  details?: Record<string, unknown>,
): ProjectToolResult {
  const envelope = {
    error: details === undefined ? { code, message, retry } : { code, message, retry, details },
  };
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(envelope) }],
    structuredContent: envelope,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatRef(ctx: FleetProjectsContext, ref: ProjectRef): WireSessionRef {
  const host = ctx.hosts.find((h) => h.hostId === ref.hostId);
  if (host) {
    return {
      id: ctx.encodeFleetId(host.name, ref.sessionId),
      host: host.name,
      hostId: ref.hostId,
      sessionId: ref.sessionId,
    };
  }
  return {
    id: `${ref.hostId}:${ref.sessionId}`,
    hostId: ref.hostId,
    sessionId: ref.sessionId,
  };
}

function formatProject(ctx: FleetProjectsContext, project: Project): WireProject {
  return {
    id: project.id,
    name: project.name,
    icon: project.icon,
    instructions: project.instructions,
    pinned: project.pinned,
    archived: project.archived,
    ...(project.coordinator ? { coordinator: formatRef(ctx, project.coordinator) } : {}),
    sessions: project.sessions.map((ref) => formatRef(ctx, ref)),
  };
}

function resolveSessionSelector(
  ctx: FleetProjectsContext,
  raw: unknown,
): { ok: true; ref: ProjectRef } | { ok: false; message: string } {
  let rawHost: string | undefined;
  let rawSession: string | undefined;

  if (typeof raw === "string") {
    const trimmed = raw.trim();
    const colon = trimmed.indexOf(":");
    const slash = trimmed.indexOf("/");
    if (colon > 0 && colon < trimmed.length - 1 && (slash < 0 || colon < slash)) {
      rawHost = trimmed.slice(0, colon);
      rawSession = trimmed.slice(colon + 1);
    } else if (slash > 0 && slash < trimmed.length - 1) {
      rawHost = trimmed.slice(0, slash);
      rawSession = trimmed.slice(slash + 1);
    } else {
      return {
        ok: false,
        message: `Session selector "${trimmed}" must be "<host>:<sessionId>" or "<hostId>/<sessionId>".`,
      };
    }
  } else if (isRecord(raw) && typeof raw.hostId === "string" && typeof raw.sessionId === "string") {
    rawHost = raw.hostId.trim();
    rawSession = raw.sessionId.trim();
  } else {
    return {
      ok: false,
      message: "Each session selector must be a '<host>:<sessionId>' string or { hostId, sessionId } object.",
    };
  }

  const host = ctx.findHostByRef(rawHost);
  const hostIdParsed = host ? { success: true as const, data: host.hostId } : uuid.safeParse(rawHost);
  if (!hostIdParsed.success) {
    return { ok: false, message: `Unknown machine "${rawHost}". Call hosts_list to see valid machines.` };
  }
  const sidParsed = sessionIdSchema.safeParse(rawSession);
  if (!sidParsed.success) {
    return { ok: false, message: `Invalid sessionId "${rawSession}".` };
  }
  return { ok: true, ref: { hostId: hostIdParsed.data, sessionId: sidParsed.data } };
}

function resolveSessionList(
  ctx: FleetProjectsContext,
  raw: unknown,
  requireNonEmpty: boolean,
): { ok: true; refs: ProjectRef[] } | { ok: false; message: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, message: "sessions must be an array of session selectors." };
  }
  if (requireNonEmpty && raw.length === 0) {
    return { ok: false, message: "sessions must contain at least one session." };
  }
  if (raw.length > 4096) {
    return { ok: false, message: "sessions exceeds the maximum batch size of 4096." };
  }
  const refs: ProjectRef[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const resolved = resolveSessionSelector(ctx, item);
    if (!resolved.ok) return resolved;
    const key = `${resolved.ref.hostId}/${resolved.ref.sessionId}`;
    if (seen.has(key)) {
      return { ok: false, message: `Duplicate session selector "${key}".` };
    }
    seen.add(key);
    refs.push(resolved.ref);
  }
  return { ok: true, refs };
}

function parseOptionalRevision(raw: unknown): { ok: true; revision?: number } | { ok: false; message: string } {
  if (raw === undefined) return { ok: true };
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) {
    return { ok: false, message: "revision must be a non-negative integer." };
  }
  return { ok: true, revision: raw };
}

function mapStoreError(error: { code: number; message: string }): ProjectToolResult {
  const { code, message } = error;
  if (code === PROJECT_CONFLICT) return errResult("conflict", message, "safe");
  if (code === PROJECT_SESSION_PENDING) return errResult("session_pending", message, "safe");
  if (code === -32004 || code === -32005) return errResult("unavailable", message, "safe");

  const lower = message.toLowerCase();
  if (lower.includes("not found")) return errResult("not_found", message, "never");
  if (lower.includes("already exists")) return errResult("already_exists", message, "never");
  if (lower.includes("restore this project") || lower.includes("project unavailable")) {
    return errResult("archived", message, "never");
  }
  if (lower.includes("belongs to another project")) {
    return errResult("session_in_other_project", message, "never");
  }
  if (lower.includes("only a member of this project")) {
    return errResult("not_a_member", message, "never");
  }
  if (lower.includes("limit") || lower.includes("storage is full")) {
    return errResult("quota_exceeded", message, "never");
  }
  return errResult("invalid_argument", message, "never");
}

function getAccountManager(ctx: FleetProjectsContext) {
  const manager = ctx.exports.AxoAccountManager?.getByName(ctx.accountId);
  if (!manager || typeof manager.projectRequest !== "function") return null;
  return manager;
}

function signInOf(ctx: FleetProjectsContext): SignIn {
  return { kind: "session", digest: ctx.sessionDigest };
}

async function listSnapshot(
  ctx: FleetProjectsContext,
): Promise<{ ok: true; snapshot: ProjectSnapshot } | { ok: false; error: ProjectToolResult }> {
  const manager = getAccountManager(ctx);
  if (!manager || !manager.projectRequest) {
    return { ok: false, error: errResult("unavailable", "Account project directory is unavailable.", "safe") };
  }
  try {
    const outcome = await manager.projectRequest({ op: "list" }, signInOf(ctx));
    if ("error" in outcome) return { ok: false, error: mapStoreError(outcome.error) };
    return { ok: true, snapshot: outcome.result };
  } catch {
    return { ok: false, error: errResult("unavailable", "Could not read project directory.", "safe") };
  }
}

async function mutateProjects(
  ctx: FleetProjectsContext,
  explicitRevision: number | undefined,
  buildRequest: (snapshot: ProjectSnapshot | null, revision: number) =>
    | { ok: true; request: Exclude<ProjectRequest, { op: "list" }> }
    | { ok: false; error: ProjectToolResult },
): Promise<{ ok: true; snapshot: ProjectSnapshot } | { ok: false; error: ProjectToolResult }> {
  const manager = getAccountManager(ctx);
  if (!manager || !manager.projectRequest) {
    return { ok: false, error: errResult("unavailable", "Account project directory is unavailable.", "safe") };
  }
  const signIn = signInOf(ctx);
  const attempts = explicitRevision !== undefined ? 1 : MAX_AUTO_CONFLICT_RETRIES + 1;

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    let snapshot: ProjectSnapshot | null = null;
    let revision: number;
    if (explicitRevision !== undefined) {
      revision = explicitRevision;
    } else {
      const listed = await listSnapshot(ctx);
      if (!listed.ok) return listed;
      snapshot = listed.snapshot;
      revision = snapshot.revision;
    }

    const built = buildRequest(snapshot, revision);
    if (!built.ok) return built;

    const validated = projectRequestSchema.safeParse(built.request);
    if (!validated.success) {
      return {
        ok: false,
        error: errResult(
          "invalid_argument",
          validated.error.issues[0]?.message ?? "Invalid project request.",
          "never",
        ),
      };
    }

    let outcome: ProjectOutcome;
    try {
      outcome = await manager.projectRequest(validated.data, signIn);
    } catch {
      return {
        ok: false,
        error: errResult("unavailable", "Could not confirm project state. Refresh projects and retry.", "unknown"),
      };
    }
    if ("result" in outcome) {
      return { ok: true, snapshot: outcome.result };
    }
    if (outcome.error.code === PROJECT_CONFLICT && explicitRevision === undefined && attempt < attempts - 1) {
      continue;
    }
    return { ok: false, error: mapStoreError(outcome.error) };
  }

  return { ok: false, error: errResult("conflict", "Projects changed. Refresh and try again.", "safe") };
}

function summarizeUsage(rows: ReadonlyArray<{ usage: SessionUsage | null }>) {
  const totals = {
    sessions: rows.length,
    meteredSessions: 0,
    messages: 0,
    toolCalls: 0,
    assistantMessages: 0,
    meteredMessages: 0,
    pricedMessages: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    costUSD: 0,
  };
  for (const row of rows) {
    if (!row.usage) continue;
    totals.meteredSessions += 1;
    totals.messages += row.usage.messages;
    totals.toolCalls += row.usage.toolCalls;
    totals.assistantMessages += row.usage.assistantMessages;
    totals.meteredMessages += row.usage.meteredMessages;
    totals.pricedMessages += row.usage.pricedMessages;
    totals.input += row.usage.input;
    totals.output += row.usage.output;
    totals.cacheRead += row.usage.cacheRead;
    totals.cacheWrite += row.usage.cacheWrite;
    totals.totalTokens += row.usage.totalTokens;
    totals.costUSD += row.usage.costUSD;
  }
  return totals;
}

// ─── Helpers for `agents_create({ projectId })` ─────────────────────────────

export async function validateProjectForCreate(
  ctx: FleetProjectsContext,
  rawProjectId: unknown,
): Promise<{ ok: true; projectId: string; sessionModel?: Project["sessionModel"] } | { ok: false; code: string; message: string; retry: "never" | "safe" }> {
  if (ctx.access !== "all") {
    return {
      ok: false,
      code: "forbidden",
      message: "Filing agents into projects requires account-owner access (agents:manage).",
      retry: "never",
    };
  }
  const parsed = uuid.safeParse(rawProjectId);
  if (!parsed.success) {
    return { ok: false, code: "invalidArgument", message: "projectId must be a valid project UUID.", retry: "never" };
  }
  const listed = await listSnapshot(ctx);
  if (!listed.ok) {
    return { ok: false, code: "agentUnavailable", message: "Could not read project directory.", retry: "safe" };
  }
  const project = listed.snapshot.projects.find((p) => p.id === parsed.data);
  if (!project) {
    return { ok: false, code: "invalidArgument", message: `Project "${parsed.data}" not found.`, retry: "never" };
  }
  if (project.archived) {
    return {
      ok: false,
      code: "invalidArgument",
      message: `Project "${project.name}" is archived. Restore it before creating sessions in it.`,
      retry: "never",
    };
  }
  let globalSessionModel: Project["sessionModel"] | null | undefined;
  if (!project.sessionModel) {
    const account = ctx.exports.AxoAccountManager?.getByName(ctx.accountId);
    const defaults = await account?.projectDefaultsGet?.().catch(() => null);
    globalSessionModel = defaults?.sessionModel;
  }
  return {
    ok: true,
    projectId: parsed.data,
    sessionModel: resolveProjectModel(project.sessionModel, globalSessionModel),
  };
}

export async function fileCreatedSessionInProject(
  ctx: FleetProjectsContext,
  projectId: string,
  ref: ProjectRef,
): Promise<{ filed: true; revision: number } | { filed: false; error: string }> {
  const outcome = await mutateProjects(ctx, undefined, (_snapshot, revision) => ({
    ok: true,
    request: {
      op: "move",
      revision,
      id: projectId,
      sessions: [ref],
    },
  }));
  if (!outcome.ok) {
    const errObj = outcome.error.structuredContent.error;
    const message = isRecord(errObj) && typeof errObj.message === "string"
      ? errObj.message
      : "Failed to file session into project.";
    return { filed: false, error: message };
  }
  return { filed: true, revision: outcome.snapshot.revision };
}

const PROJECT_TOOL_ALLOWED_KEYS: Readonly<Record<string, ReadonlySet<string>>> = {
  projects_list: new Set(["includeArchived"]),
  projects_get: new Set(["projectId", "name"]),
  projects_create: new Set(["name", "icon", "instructions", "pinned", "sessions", "revision"]),
  projects_update: new Set(["projectId", "name", "icon", "instructions", "pinned", "archived", "revision"]),
  projects_move: new Set(["projectId", "sessions", "revision"]),
  projects_coordinate: new Set(["projectId", "session", "mode", "revision"]),
  projects_usage: new Set(["projectId", "sessions"]),
};

export async function resolveProjectMembersForList(
  ctx: FleetProjectsContext,
  rawProjectId: unknown,
): Promise<
  | { ok: true; projectId: string; projectName: string; membersByHost: Map<string, Set<string>> }
  | { ok: false; code: "forbidden" | "unsupported" | "agentUnavailable"; message: string; retry: "never" | "safe" }
> {
  if (ctx.access !== "all") {
    return {
      ok: false,
      code: "forbidden",
      message: "Filtering agents by project requires account-owner access (agents:manage).",
      retry: "never",
    };
  }
  const parsed = uuid.safeParse(rawProjectId);
  if (!parsed.success) {
    return {
      ok: false,
      code: "unsupported",
      message: "projectId must be a valid project UUID.",
      retry: "never",
    };
  }
  const listed = await listSnapshot(ctx);
  if (!listed.ok) {
    return {
      ok: false,
      code: "agentUnavailable",
      message: "Could not read project directory.",
      retry: "safe",
    };
  }
  const project = listed.snapshot.projects.find((p) => p.id === parsed.data);
  if (!project) {
    return {
      ok: false,
      code: "unsupported",
      message: `Project "${parsed.data}" not found.`,
      retry: "never",
    };
  }
  const membersByHost = new Map<string, Set<string>>();
  for (const ref of project.sessions) {
    let set = membersByHost.get(ref.hostId);
    if (!set) {
      set = new Set<string>();
      membersByHost.set(ref.hostId, set);
    }
    set.add(ref.sessionId);
  }
  return {
    ok: true,
    projectId: project.id,
    projectName: project.name,
    membersByHost,
  };
}

export async function verifyAgentDeleteProjectPrecondition(
  ctx: FleetProjectsContext,
  rawProjectId: unknown,
  ref: ProjectRef,
): Promise<
  | { ok: true }
  | { ok: false; code: "forbidden" | "unsupported" | "agentUnavailable"; message: string; retry: "never" | "safe" }
> {
  const resolved = await resolveProjectMembersForList(ctx, rawProjectId);
  if (!resolved.ok) return resolved;
  const hostMembers = resolved.membersByHost.get(ref.hostId);
  if (!hostMembers || !hostMembers.has(ref.sessionId)) {
    return {
      ok: false,
      code: "forbidden",
      message: `Agent is not a member of project "${resolved.projectName}". Refusing cross-project delete.`,
      retry: "never",
    };
  }
  return { ok: true };
}

export async function checkCoordinatorDeleteGuard(
  exports: AuthExports,
  accountId: string,
  ref: ProjectRef,
  mode: unknown,
): Promise<
  | { ok: true }
  | { ok: false; code: "forbidden" | "agentUnavailable"; message: string; retry: "never" | "safe" }
> {
  const manager = exports.AxoAccountManager?.getByName(accountId);
  if (!manager || typeof manager.coordinatorProject !== "function") {
    return {
      ok: false,
      code: "agentUnavailable",
      message: "Could not verify coordinator status. Nothing deleted.",
      retry: "safe",
    };
  }
  let coordinator: { projectId: string; projectName: string } | null;
  try {
    coordinator = await manager.coordinatorProject(ref);
  } catch {
    return {
      ok: false,
      code: "agentUnavailable",
      message: "Could not verify coordinator status. Nothing deleted.",
      retry: "safe",
    };
  }
  if (coordinator) {
    const verb = mode === "erase" ? "deleting" : "archiving";
    return {
      ok: false,
      code: "forbidden",
      message: `Choose another coordinator in Projects before ${verb} this session.`,
      retry: "never",
    };
  }
  return { ok: true };
}

// ─── Main tool call dispatcher ──────────────────────────────────────────────

export async function handleFleetProjectToolCall(
  ctx: FleetProjectsContext,
  toolName: string,
  rawArgs: Record<string, unknown>,
): Promise<ProjectToolResult> {
  if (ctx.access !== "all") {
    return errResult(
      "forbidden",
      "Projects require account-owner access (agents:manage).",
      "never",
    );
  }

  const allowedKeys = PROJECT_TOOL_ALLOWED_KEYS[toolName];
  if (allowedKeys) {
    const unknownKeys = Object.keys(rawArgs).filter((key) => !allowedKeys.has(key));
    if (unknownKeys.length > 0) {
      const allowedList = [...allowedKeys].join(", ") || "none";
      return errResult(
        "invalid_argument",
        `Unknown argument(s) for ${toolName}: ${unknownKeys.join(", ")}. Allowed arguments: ${allowedList}.`,
        "never",
      );
    }
  }

  switch (toolName) {
    case "projects_list": {
      if (rawArgs.includeArchived !== undefined && typeof rawArgs.includeArchived !== "boolean") {
        return errResult("invalid_argument", "includeArchived must be a boolean.", "never");
      }
      const includeArchived = rawArgs.includeArchived !== false;
      const listed = await listSnapshot(ctx);
      if (!listed.ok) return listed.error;
      const projects = listed.snapshot.projects
        .filter((p) => includeArchived || !p.archived)
        .map((p) => formatProject(ctx, p));
      return okResult({ revision: listed.snapshot.revision, projects });
    }

    case "projects_get": {
      const hasId = rawArgs.projectId !== undefined;
      const hasName = rawArgs.name !== undefined;
      if (!hasId && !hasName) {
        return errResult("invalid_argument", "projects_get requires either projectId or name.", "never");
      }
      let projectId: string | undefined;
      if (hasId) {
        const parsed = uuid.safeParse(rawArgs.projectId);
        if (!parsed.success) return errResult("invalid_argument", "projectId must be a valid UUID.", "never");
        projectId = parsed.data;
      }
      let nameKey: string | undefined;
      if (hasName) {
        if (typeof rawArgs.name !== "string" || !rawArgs.name.trim()) {
          return errResult("invalid_argument", "name must be a non-empty string.", "never");
        }
        nameKey = rawArgs.name.trim().normalize("NFC").toLowerCase();
      }
      const listed = await listSnapshot(ctx);
      if (!listed.ok) return listed.error;
      const project = listed.snapshot.projects.find((p) => {
        if (projectId !== undefined && p.id !== projectId) return false;
        if (nameKey !== undefined && p.name.normalize("NFC").toLowerCase() !== nameKey) return false;
        return true;
      });
      if (!project) {
        return errResult("not_found", "Project not found.", "never");
      }
      return okResult({ revision: listed.snapshot.revision, project: formatProject(ctx, project) });
    }

    case "projects_create": {
      const revParsed = parseOptionalRevision(rawArgs.revision);
      if (!revParsed.ok) return errResult("invalid_argument", revParsed.message, "never");
      if (typeof rawArgs.name !== "string") {
        return errResult("invalid_argument", "projects_create requires a project name.", "never");
      }
      const icon = rawArgs.icon === undefined ? "folder" : rawArgs.icon;
      const instructions = rawArgs.instructions === undefined ? "" : rawArgs.instructions;
      const pinned = rawArgs.pinned === undefined ? false : rawArgs.pinned;
      let sessions: ProjectRef[] = [];
      if (rawArgs.sessions !== undefined) {
        const resolved = resolveSessionList(ctx, rawArgs.sessions, false);
        if (!resolved.ok) return errResult("invalid_argument", resolved.message, "never");
        sessions = resolved.refs;
      }
      const id = crypto.randomUUID();
      const outcome = await mutateProjects(ctx, revParsed.revision, (_snapshot, revision) => ({
        ok: true,
        request: {
          op: "create",
          revision,
          id,
          name: rawArgs.name as string,
          icon: icon as Project["icon"],
          instructions: instructions as string,
          pinned: pinned as boolean,
          sessions,
        },
      }));
      if (!outcome.ok) return outcome.error;
      const created = outcome.snapshot.projects.find((p) => p.id === id);
      if (!created) return errResult("internal", "Project creation could not be confirmed.", "unknown");
      return okResult({ revision: outcome.snapshot.revision, project: formatProject(ctx, created) });
    }

    case "projects_update": {
      const idParsed = uuid.safeParse(rawArgs.projectId);
      if (!idParsed.success) return errResult("invalid_argument", "projectId must be a valid UUID.", "never");
      const revParsed = parseOptionalRevision(rawArgs.revision);
      if (!revParsed.ok) return errResult("invalid_argument", revParsed.message, "never");

      const patch: Record<string, unknown> = {};
      if (rawArgs.name !== undefined) patch.name = rawArgs.name;
      if (rawArgs.icon !== undefined) patch.icon = rawArgs.icon;
      if (rawArgs.instructions !== undefined) patch.instructions = rawArgs.instructions;
      if (rawArgs.pinned !== undefined) patch.pinned = rawArgs.pinned;
      if (rawArgs.archived !== undefined) patch.archived = rawArgs.archived;
      if (Object.keys(patch).length === 0) {
        return errResult("invalid_argument", "projects_update requires at least one field to update.", "never");
      }

      const outcome = await mutateProjects(ctx, revParsed.revision, (_snapshot, revision) => ({
        ok: true,
        request: {
          op: "update",
          revision,
          id: idParsed.data,
          ...patch,
        } as Exclude<ProjectRequest, { op: "list" }>,
      }));
      if (!outcome.ok) return outcome.error;
      const updated = outcome.snapshot.projects.find((p) => p.id === idParsed.data);
      if (!updated) return errResult("not_found", "Project not found.", "never");
      return okResult({ revision: outcome.snapshot.revision, project: formatProject(ctx, updated) });
    }

    case "projects_move": {
      let projectId: string | null;
      if (rawArgs.projectId === null) {
        projectId = null;
      } else {
        const idParsed = uuid.safeParse(rawArgs.projectId);
        if (!idParsed.success) {
          return errResult("invalid_argument", "projectId must be a valid UUID or null.", "never");
        }
        projectId = idParsed.data;
      }
      const revParsed = parseOptionalRevision(rawArgs.revision);
      if (!revParsed.ok) return errResult("invalid_argument", revParsed.message, "never");
      const resolved = resolveSessionList(ctx, rawArgs.sessions, true);
      if (!resolved.ok) return errResult("invalid_argument", resolved.message, "never");

      const outcome = await mutateProjects(ctx, revParsed.revision, (_snapshot, revision) => ({
        ok: true,
        request: {
          op: "move",
          revision,
          id: projectId,
          sessions: resolved.refs,
        },
      }));
      if (!outcome.ok) return outcome.error;
      const project = projectId ? outcome.snapshot.projects.find((p) => p.id === projectId) ?? null : null;
      return okResult({
        revision: outcome.snapshot.revision,
        project: project ? formatProject(ctx, project) : null,
        moved: resolved.refs.map((ref) => formatRef(ctx, ref)),
      });
    }

    case "projects_coordinate": {
      const idParsed = uuid.safeParse(rawArgs.projectId);
      if (!idParsed.success) return errResult("invalid_argument", "projectId must be a valid UUID.", "never");
      const revParsed = parseOptionalRevision(rawArgs.revision);
      if (!revParsed.ok) return errResult("invalid_argument", revParsed.message, "never");
      const resolved = resolveSessionSelector(ctx, rawArgs.session);
      if (!resolved.ok) return errResult("invalid_argument", resolved.message, "never");
      const explicitMode = rawArgs.mode;
      if (explicitMode !== undefined && explicitMode !== "coordinate" && explicitMode !== "promote") {
        return errResult("invalid_argument", "mode must be 'coordinate' or 'promote'.", "never");
      }

      // If explicit revision is given without explicit mode, read current state to pick mode.
      let fallbackMode: "coordinate" | "promote" | undefined = explicitMode;
      if (fallbackMode === undefined && revParsed.revision !== undefined) {
        const listed = await listSnapshot(ctx);
        if (!listed.ok) return listed.error;
        const target = listed.snapshot.projects.find((p) => p.id === idParsed.data);
        if (!target) return errResult("not_found", "Project not found.", "never");
        fallbackMode = target.coordinator ? "promote" : "coordinate";
      }

      const outcome = await mutateProjects(ctx, revParsed.revision, (snapshot, revision) => {
        let op: "coordinate" | "promote";
        if (explicitMode) {
          op = explicitMode;
        } else if (snapshot) {
          const target = snapshot.projects.find((p) => p.id === idParsed.data);
          if (!target) return { ok: false, error: errResult("not_found", "Project not found.", "never") };
          op = target.coordinator ? "promote" : "coordinate";
        } else {
          op = fallbackMode!;
        }
        return {
          ok: true,
          request: {
            op,
            revision,
            id: idParsed.data,
            sessions: [resolved.ref],
          },
        };
      });
      if (!outcome.ok) return outcome.error;
      const updated = outcome.snapshot.projects.find((p) => p.id === idParsed.data);
      if (!updated) return errResult("not_found", "Project not found.", "never");
      return okResult({ revision: outcome.snapshot.revision, project: formatProject(ctx, updated) });
    }

    case "projects_usage": {
      const idParsed = uuid.safeParse(rawArgs.projectId);
      if (!idParsed.success) return errResult("invalid_argument", "projectId must be a valid UUID.", "never");
      const manager = getAccountManager(ctx);
      if (!manager || typeof manager.projectUsage !== "function") {
        return errResult("unavailable", "Project usage is unavailable.", "safe");
      }

      const listed = await listSnapshot(ctx);
      if (!listed.ok) return listed.error;
      const project = listed.snapshot.projects.find((p) => p.id === idParsed.data);
      if (!project) return errResult("not_found", "Project not found.", "never");

      let requestedRefs: ProjectRef[];
      if (rawArgs.sessions !== undefined) {
        const resolved = resolveSessionList(ctx, rawArgs.sessions, true);
        if (!resolved.ok) return errResult("invalid_argument", resolved.message, "never");
        if (resolved.refs.length > PROJECT_USAGE_BATCH) {
          return errResult(
            "invalid_argument",
            `projects_usage accepts at most ${PROJECT_USAGE_BATCH} sessions per explicit batch.`,
            "never",
          );
        }
        requestedRefs = resolved.refs;
      } else {
        requestedRefs = project.sessions;
      }

      const allRows: ProjectUsageRow[] = [];
      const signIn = signInOf(ctx);
      for (let start = 0; start < requestedRefs.length; start += PROJECT_USAGE_BATCH) {
        const batch = requestedRefs.slice(start, start + PROJECT_USAGE_BATCH);
        const validated = projectUsageRequestSchema.safeParse({
          id: project.id,
          revision: listed.snapshot.revision,
          sessions: batch,
        });
        if (!validated.success) {
          return errResult("invalid_argument", "Invalid project usage request.", "never");
        }
        let outcome;
        try {
          outcome = await manager.projectUsage(validated.data, signIn);
        } catch {
          return errResult("unavailable", "Could not read project usage.", "safe");
        }
        if ("error" in outcome) {
          return mapStoreError(outcome.error);
        }
        allRows.push(...outcome.result.rows);
      }

      const wireRows = allRows.map((row) => ({
        ...formatRef(ctx, row),
        inherited: row.inherited,
        usage: row.usage,
      }));
      return okResult({
        revision: listed.snapshot.revision,
        projectId: project.id,
        rows: wireRows,
        totals: summarizeUsage(allRows),
      });
    }

    default:
      return errResult("invalid_argument", `Unknown project tool: ${toolName}`, "never");
  }
}
