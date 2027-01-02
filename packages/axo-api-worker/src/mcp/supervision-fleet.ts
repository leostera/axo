/**
 * Fleet-wide MCP handlers for Erlang/OTP-style agent supervision in
 * `dev.leostera.mcp/managed-agents`:
 * - `agents_supervise` (`erlang:monitor/2`)
 * - `agents_unsupervise` (`erlang:demonitor/1`)
 * - `agents_supervisions`
 * - `agents_create({ supervisor, superviseOn?, superviseDelivery?, superviseOnce? })` (`spawn_monitor`)
 *
 * Pure agent-to-agent primitive: zero knowledge of projects or higher-level groupings.
 */
import { sessionIdSchema } from "@axo/protocol/v1";
import type { AgentAccessLevel, AuthExports } from "../auth/account-access";
import { hostDOName } from "../host-do-name";
import {
  CANONICAL_SUPERVISION_EVENTS,
  type AgentRef,
  type StoredSupervision,
  type SupervisionDelivery,
  type SupervisionEvent,
  type SupervisionListFilter,
  type SupervisionRemoveInput,
  type SupervisionRemoveOutcome,
} from "../supervision-store";

export const SUPERVISION_TOOL_NAMES = new Set([
  "agents_supervise",
  "agents_unsupervise",
  "agents_supervisions",
]);

export type SupervisionHost = {
  readonly hostId: string;
  readonly name: string;
};

export type FleetSupervisionContext = {
  readonly accountId: string;
  readonly access: AgentAccessLevel;
  readonly hosts: ReadonlyArray<SupervisionHost>;
  readonly exports: AuthExports;
  readonly ctx: ExecutionContext;
  readonly findHostByRef: (ref: string) => SupervisionHost | null;
  readonly encodeFleetId: (hostName: string, rawId: string) => string;
  readonly decodeFleetId: (fleetId: string) => { hostName: string; rawId: string } | null;
  /** Caller's own agent identity when known by the transport (e.g. an Axo Cloud session). */
  readonly callerAgent?: AgentRef;
  /** Resolves a bare session UUID to its host-qualified agent ref, when supported. */
  readonly resolveSession?: (sessionId: string) => Promise<AgentRef | null>;
};

export type WireSupervision = {
  id: string;
  /** Alias of `id` so callers can pass it straight to agents_unsupervise. */
  supervisionId: string;
  supervisor: string;
  worker: string;
  on: SupervisionEvent[];
  delivery: SupervisionDelivery;
  once: boolean;
  createdAt: string;
  updatedAt: string;
};

export type SupervisionToolResult = {
  content: Array<{ type: "text"; text: string }>;
  structuredContent: Record<string, unknown>;
  isError?: true;
};

type SupervisionErrorCode =
  | "unknownAgent"
  | "unsupported"
  | "archived"
  | "limitExceeded"
  | "forbidden"
  | "internal";

type SupervisionErrorRetry = "never" | "safe" | "unknown";

type HostAgentCheckStub = {
  supervisionAgentState(sessionId: string): Promise<"active" | "archived" | "unknown">;
};

const VALID_EVENTS = new Set<string>(CANONICAL_SUPERVISION_EVENTS);
const VALID_DELIVERIES = new Set<string>(["followUp", "steer"]);

const SUPERVISION_TOOL_ALLOWED_KEYS: Readonly<Record<string, ReadonlySet<string>>> = {
  agents_supervise: new Set(["supervisor", "worker", "on", "delivery", "once", "sessionId"]),
  agents_unsupervise: new Set(["supervisionId", "supervisor", "worker", "mine", "role", "sessionId"]),
  agents_supervisions: new Set(["supervisor", "worker", "mine", "role", "sessionId", "limit", "cursor"]),
};

const SUPERVISION_ROLES = new Set(["supervisor", "worker", "both"]);
const SUPERVISION_LIST_LIMIT_DEFAULT = 100;
const SUPERVISION_LIST_LIMIT_MAX = 200;

export function fleetSupervisionToolDefinitions(): Array<Record<string, unknown>> {
  const idSchema = { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9_.:-]+$" };
  const eventSchema = { type: "string", enum: ["completed", "blocked", "failed"] };
  const deliverySchema = { type: "string", enum: ["followUp", "steer"] };
  const roleSchema = { type: "string", enum: ["supervisor", "worker", "both"] };
  return [
    {
      name: "agents_supervise",
      description:
        "Register or update a durable Erlang/OTP-style supervision link so a supervisor agent (<host>:<sessionId>) automatically receives lifecycle signals when a worker agent completes, gets blocked waiting for input, or fails. Omit supervisor (or pass \"self\") to supervise as the calling agent when its identity is known (Cloud session or sessionId).",
      inputSchema: {
        type: "object",
        properties: {
          supervisor: { ...idSchema, description: 'Supervisor agent ID (<host>:<sessionId>), or "self"/omitted for the calling agent.' },
          worker: { ...idSchema, description: "Worker agent ID (<host>:<sessionId>) to monitor." },
          sessionId: { ...idSchema, description: "Calling agent's own session ID (<host>:<sessionId> or bare UUID), used to resolve \"self\"." },
          on: {
            type: "array",
            minItems: 1,
            items: eventSchema,
            description: 'Lifecycle events to deliver (default: ["completed", "blocked", "failed"]).',
          },
          delivery: {
            ...deliverySchema,
            description: 'Delivery mode for signals sent to supervisor (default: "followUp").',
          },
          once: {
            type: "boolean",
            description: "When true, automatically remove this supervision after the first delivered signal (default: false).",
          },
        },
        required: ["worker"],
        additionalProperties: false,
      },
    },
    {
      name: "agents_unsupervise",
      description:
        "Remove supervision links by supervisionId, by worker alone, by supervisor alone, by (supervisor, worker) pair, or with mine: true for the calling agent's own links (default role: worker).",
      inputSchema: {
        type: "object",
        properties: {
          supervisionId: { ...idSchema, description: "Supervision ID returned by agents_supervise or agents_create." },
          supervisor: { ...idSchema, description: 'Supervisor agent ID (<host>:<sessionId>), or "self".' },
          worker: { ...idSchema, description: 'Worker agent ID (<host>:<sessionId>), or "self".' },
          mine: { type: "boolean", description: 'Remove links involving the calling agent (requires a known caller identity or sessionId).' },
          role: { ...roleSchema, description: 'With mine: which side of the link to remove (default: "worker").' },
          sessionId: { ...idSchema, description: "Calling agent's own session ID (<host>:<sessionId> or bare UUID)." },
        },
        additionalProperties: false,
      },
    },
    {
      name: "agents_supervisions",
      description:
        'Inspect active supervision links, optionally filtered server-side by supervisor, worker, or mine: true for the calling agent\'s own links. Supports limit/cursor pagination.',
      inputSchema: {
        type: "object",
        properties: {
          supervisor: { ...idSchema, description: 'Filter by supervisor agent ID (<host>:<sessionId>), or "self".' },
          worker: { ...idSchema, description: 'Filter by worker agent ID (<host>:<sessionId>), or "self".' },
          mine: { type: "boolean", description: 'Only links involving the calling agent (requires a known caller identity or sessionId).' },
          role: { ...roleSchema, description: 'With mine: "supervisor", "worker", or "both" (default: "both").' },
          sessionId: { ...idSchema, description: "Calling agent's own session ID (<host>:<sessionId> or bare UUID)." },
          limit: { type: "integer", minimum: 1, maximum: SUPERVISION_LIST_LIMIT_MAX },
          cursor: { type: "string", minLength: 1, maxLength: 512 },
        },
        additionalProperties: false,
      },
    },
  ];
}

function okResult(data: Record<string, unknown>): SupervisionToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data) }],
    structuredContent: data,
  };
}

function errResult(
  code: SupervisionErrorCode,
  message: string,
  retry: SupervisionErrorRetry = "never",
): SupervisionToolResult {
  const envelope = { error: { code, message, retry } };
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(envelope) }],
    structuredContent: envelope,
  };
}

function resolveAgentRef(
  ctx: FleetSupervisionContext,
  raw: unknown,
  field: string,
): { ok: true; ref: AgentRef; host: SupervisionHost } | { ok: false; code: SupervisionErrorCode; message: string } {
  if (typeof raw !== "string" || !raw.trim()) {
    return { ok: false, code: "unsupported", message: `${field} must be a non-empty <host>:<sessionId> agent ID.` };
  }
  const decoded = ctx.decodeFleetId(raw.trim());
  if (!decoded) {
    return { ok: false, code: "unknownAgent", message: `Unknown ${field} "${raw}". Expected <host>:<sessionId>.` };
  }
  const host = ctx.findHostByRef(decoded.hostName);
  if (!host) {
    return { ok: false, code: "unknownAgent", message: `Unknown host in ${field} "${raw}".` };
  }
  const sid = sessionIdSchema.safeParse(decoded.rawId);
  if (!sid.success) {
    return { ok: false, code: "unknownAgent", message: `Unknown ${field} "${raw}".` };
  }
  return { ok: true, ref: { hostId: host.hostId, sessionId: sid.data }, host };
}

function parseSupervisionEvents(
  raw: unknown,
  field: string,
): { ok: true; events: SupervisionEvent[] } | { ok: false; message: string } {
  if (raw === undefined) return { ok: true, events: [...CANONICAL_SUPERVISION_EVENTS] };
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, message: `${field} must be a non-empty array of "completed", "blocked", or "failed".` };
  }
  const events: SupervisionEvent[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !VALID_EVENTS.has(item)) {
      return { ok: false, message: `Invalid event "${String(item)}" in ${field}.` };
    }
    events.push(item as SupervisionEvent);
  }
  return { ok: true, events };
}

function parseSupervisionDelivery(
  raw: unknown,
  field: string,
): { ok: true; delivery: SupervisionDelivery } | { ok: false; message: string } {
  if (raw === undefined) return { ok: true, delivery: "followUp" };
  if (typeof raw !== "string" || !VALID_DELIVERIES.has(raw)) {
    return { ok: false, message: `${field} must be "followUp" or "steer".` };
  }
  return { ok: true, delivery: raw as SupervisionDelivery };
}

function parseOnce(raw: unknown, field: string): { ok: true; once: boolean } | { ok: false; message: string } {
  if (raw === undefined) return { ok: true, once: false };
  if (typeof raw !== "boolean") return { ok: false, message: `${field} must be a boolean.` };
  return { ok: true, once: raw };
}

function parseRole(raw: unknown): { ok: true; role: "supervisor" | "worker" | "both" } | { ok: false; message: string } {
  if (raw === undefined) return { ok: true, role: "both" };
  if (typeof raw !== "string" || !SUPERVISION_ROLES.has(raw)) {
    return { ok: false, message: 'role must be "supervisor", "worker", or "both".' };
  }
  return { ok: true, role: raw as "supervisor" | "worker" | "both" };
}

async function resolveSelfRef(
  ctx: FleetSupervisionContext,
  args: Record<string, unknown>,
): Promise<{ ok: true; ref: AgentRef } | { ok: false; code: SupervisionErrorCode; message: string }> {
  if (args.sessionId !== undefined && (typeof args.sessionId !== "string" || !args.sessionId.trim())) {
    return { ok: false, code: "unsupported", message: "sessionId must be a non-empty string." };
  }
  const rawSession = typeof args.sessionId === "string" && args.sessionId.trim() ? args.sessionId.trim() : undefined;
  if (rawSession) {
    if (ctx.decodeFleetId(rawSession)) return resolveAgentRef(ctx, rawSession, "sessionId");
    const sid = sessionIdSchema.safeParse(rawSession);
    if (!sid.success) return { ok: false, code: "unknownAgent", message: `Unknown sessionId "${rawSession}".` };
    if (!ctx.resolveSession) {
      return { ok: false, code: "unsupported", message: "Caller session lookup is unavailable." };
    }
    const ref = await ctx.resolveSession(sid.data);
    if (!ref) return { ok: false, code: "unknownAgent", message: `Unknown sessionId "${rawSession}".` };
    return { ok: true, ref };
  }
  if (ctx.callerAgent) return { ok: true, ref: ctx.callerAgent };
  return {
    ok: false,
    code: "unsupported",
    message: "Provide sessionId (your own <host>:<sessionId> or bare session UUID) or an explicit agentId.",
  };
}

async function resolveRefOrSelf(
  ctx: FleetSupervisionContext,
  args: Record<string, unknown>,
  raw: unknown,
  field: string,
): Promise<{ ok: true; ref: AgentRef; host: SupervisionHost } | { ok: false; code: SupervisionErrorCode; message: string }> {
  if (typeof raw === "string" && raw.trim() === "self") {
    const self = await resolveSelfRef(ctx, args);
    if (!self.ok) return self;
    const host = ctx.hosts.find((h) => h.hostId === self.ref.hostId) ?? null;
    if (!host) return { ok: false, code: "unknownAgent", message: `Unknown host for ${field} "self".` };
    return { ok: true, ref: self.ref, host };
  }
  if (typeof raw === "string" && raw.trim() && !raw.includes(":")) {
    const sid = sessionIdSchema.safeParse(raw.trim());
    if (sid.success && ctx.resolveSession) {
      const ref = await ctx.resolveSession(sid.data);
      if (ref) {
        const host = ctx.hosts.find((h) => h.hostId === ref.hostId) ?? null;
        if (host) return { ok: true, ref, host };
      }
    }
  }
  return resolveAgentRef(ctx, raw, field);
}

function encodeSupervisionCursor(sup: StoredSupervision): string {
  const raw = JSON.stringify({ v: 1, createdAt: sup.createdAt, id: sup.id });
  return `supc:${btoa(raw).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")}`;
}

function decodeSupervisionCursor(raw: unknown): { createdAt: string; id: string } | null {
  if (typeof raw !== "string" || !raw.startsWith("supc:") || raw.length > 512) return null;
  const body = raw.slice(5);
  if (!body) return null;
  try {
    const padded = body.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (body.length % 4)) % 4);
    const parsed = JSON.parse(atob(padded)) as { v?: unknown; createdAt?: unknown; id?: unknown };
    if (parsed.v !== 1 || typeof parsed.createdAt !== "string" || typeof parsed.id !== "string") return null;
    return { createdAt: parsed.createdAt, id: parsed.id };
  } catch {
    return null;
  }
}

function afterSupervisionCursor(sup: StoredSupervision, cursor: { createdAt: string; id: string }): boolean {
  return sup.createdAt > cursor.createdAt || (sup.createdAt === cursor.createdAt && sup.id > cursor.id);
}

type SupervisionDirectory = {
  supervisionsList(filter?: SupervisionListFilter): Promise<StoredSupervision[]>;
  supervisionsRemove(input: SupervisionRemoveInput): Promise<{
    removed: boolean;
    supervisionId?: string;
    supervisionIds?: string[];
    removedCount?: number;
  }>;
};

function sortSupervisions(list: StoredSupervision[]): StoredSupervision[] {
  return list.slice().sort((a, b) => {
    if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

/**
 * Works with older AccountManager DO code that predates the `involving` filter by
 * querying the two indexed sides separately and deduplicating.
 */
async function listSupervisions(
  directory: SupervisionDirectory,
  filter: SupervisionListFilter,
): Promise<StoredSupervision[]> {
  if (!filter.involving) return directory.supervisionsList(filter);
  const [asSupervisor, asWorker] = await Promise.all([
    directory.supervisionsList({ supervisor: filter.involving }),
    directory.supervisionsList({ worker: filter.involving }),
  ]);
  const byId = new Map<string, StoredSupervision>();
  for (const sup of [...asSupervisor, ...asWorker]) byId.set(sup.id, sup);
  return sortSupervisions([...byId.values()]);
}

function normalizeRemove(res: {
  removed: boolean;
  supervisionId?: string;
  supervisionIds?: string[];
  removedCount?: number;
}): SupervisionRemoveOutcome {
  const supervisionIds = res.supervisionIds ?? (res.supervisionId ? [res.supervisionId] : []);
  return {
    removed: res.removed,
    ...(res.supervisionId ? { supervisionId: res.supervisionId } : {}),
    supervisionIds,
    removedCount: res.removedCount ?? (res.removed ? supervisionIds.length : 0),
  };
}

/**
 * Uses indexed lookups and single-id deletes for one-sided/involving removals so it
 * works even while an older AccountManager DO instance is still live during rollout.
 */
async function removeSupervisions(
  directory: SupervisionDirectory,
  input: SupervisionRemoveInput,
): Promise<SupervisionRemoveOutcome> {
  if (input.supervisionId) {
    if (input.involving) {
      const matches = await listSupervisions(directory, { involving: input.involving });
      if (!matches.some((sup) => sup.id === input.supervisionId)) {
        return { removed: false, supervisionIds: [], removedCount: 0 };
      }
    }
    return normalizeRemove(await directory.supervisionsRemove({
      supervisionId: input.supervisionId,
      ...(input.supervisor ? { supervisor: input.supervisor } : {}),
      ...(input.worker ? { worker: input.worker } : {}),
    }));
  }
  if (input.supervisor && input.worker) {
    return normalizeRemove(await directory.supervisionsRemove({
      supervisor: input.supervisor,
      worker: input.worker,
    }));
  }
  const targets = await listSupervisions(directory, input);
  const supervisionIds: string[] = [];
  for (const sup of targets) {
    const res = await directory.supervisionsRemove({ supervisionId: sup.id });
    if (res.removed) supervisionIds.push(res.supervisionId ?? sup.id);
  }
  return {
    removed: supervisionIds.length > 0,
    ...(supervisionIds.length === 1 ? { supervisionId: supervisionIds[0] } : {}),
    supervisionIds,
    removedCount: supervisionIds.length,
  };
}

async function verifyAgentExists(
  ctx: FleetSupervisionContext,
  ref: AgentRef,
  field: string,
): Promise<{ ok: true } | { ok: false; code: "unknownAgent" | "archived"; message: string }> {
  const stub = ctx.ctx.exports.AxoHostDO.getByName(
    hostDOName(ctx.accountId, ref.hostId),
  ) as unknown as HostAgentCheckStub;
  const state = await stub.supervisionAgentState(ref.sessionId).catch(() => "unknown" as const);
  if (state === "archived") {
    return { ok: false, code: "archived", message: `The ${field} agent is archived.` };
  }
  if (state !== "active") {
    return { ok: false, code: "unknownAgent", message: `Unknown ${field} agent.` };
  }
  return { ok: true };
}

export function formatWireSupervision(
  ctx: FleetSupervisionContext,
  sup: StoredSupervision,
): WireSupervision {
  const supHost = ctx.hosts.find((h) => h.hostId === sup.supervisor.hostId)?.name ?? sup.supervisor.hostId;
  const workerHost = ctx.hosts.find((h) => h.hostId === sup.worker.hostId)?.name ?? sup.worker.hostId;
  return {
    id: sup.id,
    supervisionId: sup.id,
    supervisor: ctx.encodeFleetId(supHost, sup.supervisor.sessionId),
    worker: ctx.encodeFleetId(workerHost, sup.worker.sessionId),
    on: sup.on,
    delivery: sup.delivery,
    once: sup.once,
    createdAt: sup.createdAt,
    updatedAt: sup.updatedAt,
  };
}

export async function handleFleetSupervisionToolCall(
  ctx: FleetSupervisionContext,
  toolName: string,
  args: Record<string, unknown>,
): Promise<SupervisionToolResult> {
  if (ctx.access !== "all") {
    return errResult(
      "forbidden",
      "Supervision tools require full account access (agents:manage scope).",
      "never",
    );
  }
  const manager = ctx.exports.AxoAccountManager?.getByName(ctx.accountId);
  if (
    !manager?.supervisionsUpsert ||
    !manager?.supervisionsRemove ||
    !manager?.supervisionsList
  ) {
    return errResult("internal", "Account directory does not support supervision.", "unknown");
  }

  const allowedKeys = SUPERVISION_TOOL_ALLOWED_KEYS[toolName];
  if (allowedKeys) {
    const unknownKeys = Object.keys(args).filter((key) => !allowedKeys.has(key));
    if (unknownKeys.length > 0) {
      return errResult(
        "unsupported",
        `Unknown argument(s) for ${toolName}: ${unknownKeys.join(", ")}. Allowed arguments: ${[...allowedKeys].join(", ")}.`,
      );
    }
  }

  switch (toolName) {
    case "agents_supervise": {
      const supervisor =
        args.supervisor === undefined || (typeof args.supervisor === "string" && args.supervisor.trim() === "self")
          ? await resolveSelfRef(ctx, args).then((self) => {
              if (!self.ok) return self;
              const host = ctx.hosts.find((h) => h.hostId === self.ref.hostId) ?? null;
              if (!host) return { ok: false as const, code: "unknownAgent" as const, message: 'Unknown host for supervisor "self".' };
              return { ok: true as const, ref: self.ref, host };
            })
          : await resolveRefOrSelf(ctx, args, args.supervisor, "supervisor");
      if (!supervisor.ok) return errResult(supervisor.code, supervisor.message);
      const worker = await resolveRefOrSelf(ctx, args, args.worker, "worker");
      if (!worker.ok) return errResult(worker.code, worker.message);
      if (
        supervisor.ref.hostId === worker.ref.hostId &&
        supervisor.ref.sessionId === worker.ref.sessionId
      ) {
        return errResult("unsupported", "supervisor and worker must be distinct agents.");
      }

      const events = parseSupervisionEvents(args.on, "on");
      if (!events.ok) return errResult("unsupported", events.message);
      const delivery = parseSupervisionDelivery(args.delivery, "delivery");
      if (!delivery.ok) return errResult("unsupported", delivery.message);
      const once = parseOnce(args.once, "once");
      if (!once.ok) return errResult("unsupported", once.message);

      const [supCheck, workerCheck] = await Promise.all([
        verifyAgentExists(ctx, supervisor.ref, "supervisor"),
        verifyAgentExists(ctx, worker.ref, "worker"),
      ]);
      if (!supCheck.ok) return errResult(supCheck.code, supCheck.message);
      if (!workerCheck.ok) return errResult(workerCheck.code, workerCheck.message);

      const outcome = await manager.supervisionsUpsert({
        supervisor: supervisor.ref,
        worker: worker.ref,
        on: events.events,
        delivery: delivery.delivery,
        once: once.once,
      });
      if (!outcome.ok) return errResult(outcome.code, outcome.message);
      return okResult({
        supervision: formatWireSupervision(ctx, outcome.supervision),
        created: outcome.created,
      });
    }

    case "agents_unsupervise": {
      const supervisionId =
        typeof args.supervisionId === "string" && args.supervisionId.trim()
          ? args.supervisionId.trim()
          : undefined;
      if (args.mine !== undefined && typeof args.mine !== "boolean") {
        return errResult("unsupported", "mine must be a boolean.");
      }
      const mine = args.mine === true;
      const role = parseRole(args.role);
      if (!role.ok) return errResult("unsupported", role.message);
      if (args.role !== undefined && !mine) {
        return errResult("unsupported", "role requires mine: true.");
      }
      const hasSup = args.supervisor !== undefined;
      const hasWorker = args.worker !== undefined;
      if (!supervisionId && !mine && !hasSup && !hasWorker) {
        return errResult(
          "unsupported",
          "Provide supervisionId, worker, supervisor, or mine: true.",
        );
      }
      if (mine && hasSup && hasWorker) {
        return errResult("unsupported", "mine cannot be combined with both supervisor and worker.");
      }
      if (mine && (hasSup || hasWorker) && args.role !== undefined) {
        return errResult("unsupported", "role cannot be combined with supervisor/worker; omit role when naming the pair.");
      }

      let supervisor: AgentRef | undefined;
      let worker: AgentRef | undefined;
      let involving: AgentRef | undefined;
      if (mine) {
        const self = await resolveSelfRef(ctx, args);
        if (!self.ok) return errResult(self.code, self.message);
        const effectiveRole = args.role === undefined ? "worker" : role.role;
        if (hasSup) {
          const parsed = await resolveRefOrSelf(ctx, args, args.supervisor, "supervisor");
          if (!parsed.ok) return parsed.code === "unsupported" ? errResult(parsed.code, parsed.message) : okResult({ removed: false, removedCount: 0, supervisionIds: [] });
          supervisor = parsed.ref;
          worker = self.ref;
        } else if (hasWorker) {
          const parsed = await resolveRefOrSelf(ctx, args, args.worker, "worker");
          if (!parsed.ok) return parsed.code === "unsupported" ? errResult(parsed.code, parsed.message) : okResult({ removed: false, removedCount: 0, supervisionIds: [] });
          supervisor = self.ref;
          worker = parsed.ref;
        } else if (effectiveRole === "supervisor") {
          supervisor = self.ref;
        } else if (effectiveRole === "worker") {
          worker = self.ref;
        } else {
          involving = self.ref;
        }
      } else {
        if (hasSup) {
          const parsed = await resolveRefOrSelf(ctx, args, args.supervisor, "supervisor");
          if (!parsed.ok) return parsed.code === "unsupported" ? errResult(parsed.code, parsed.message) : okResult({ removed: false, removedCount: 0, supervisionIds: [] });
          supervisor = parsed.ref;
        }
        if (hasWorker) {
          const parsed = await resolveRefOrSelf(ctx, args, args.worker, "worker");
          if (!parsed.ok) return parsed.code === "unsupported" ? errResult(parsed.code, parsed.message) : okResult({ removed: false, removedCount: 0, supervisionIds: [] });
          worker = parsed.ref;
        }
      }

      const res = await removeSupervisions(manager as SupervisionDirectory, {
        ...(supervisionId ? { supervisionId } : {}),
        ...(supervisor ? { supervisor } : {}),
        ...(worker ? { worker } : {}),
        ...(involving ? { involving } : {}),
      });
      return okResult({
        removed: res.removed,
        removedCount: res.removedCount,
        supervisionIds: res.supervisionIds,
        ...(res.supervisionId ? { supervisionId: res.supervisionId } : {}),
      });
    }

    case "agents_supervisions": {
      if (args.mine !== undefined && typeof args.mine !== "boolean") {
        return errResult("unsupported", "mine must be a boolean.");
      }
      const mine = args.mine === true;
      const role = parseRole(args.role);
      if (!role.ok) return errResult("unsupported", role.message);
      if (args.role !== undefined && !mine) {
        return errResult("unsupported", "role requires mine: true.");
      }
      const hasSup = args.supervisor !== undefined;
      const hasWorker = args.worker !== undefined;
      if (mine && (hasSup || hasWorker)) {
        return errResult("unsupported", "mine cannot be combined with supervisor or worker; use one or the other.");
      }
      let limit = SUPERVISION_LIST_LIMIT_DEFAULT;
      if (args.limit !== undefined) {
        if (typeof args.limit !== "number" || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > SUPERVISION_LIST_LIMIT_MAX) {
          return errResult("unsupported", `limit must be between 1 and ${SUPERVISION_LIST_LIMIT_MAX}.`);
        }
        limit = args.limit;
      }
      let cursor: { createdAt: string; id: string } | null = null;
      if (args.cursor !== undefined) {
        cursor = decodeSupervisionCursor(args.cursor);
        if (!cursor) return errResult("unsupported", "Invalid supervision pagination cursor.");
      }

      let supervisor: AgentRef | undefined;
      let worker: AgentRef | undefined;
      let involving: AgentRef | undefined;
      if (mine) {
        const self = await resolveSelfRef(ctx, args);
        if (!self.ok) return errResult(self.code, self.message);
        if (role.role === "supervisor") supervisor = self.ref;
        else if (role.role === "worker") worker = self.ref;
        else involving = self.ref;
      } else {
        if (hasSup) {
          const parsed = await resolveRefOrSelf(ctx, args, args.supervisor, "supervisor");
          if (!parsed.ok) return parsed.code === "unsupported" ? errResult(parsed.code, parsed.message) : okResult({ supervisions: [] });
          supervisor = parsed.ref;
        }
        if (hasWorker) {
          const parsed = await resolveRefOrSelf(ctx, args, args.worker, "worker");
          if (!parsed.ok) return parsed.code === "unsupported" ? errResult(parsed.code, parsed.message) : okResult({ supervisions: [] });
          worker = parsed.ref;
        }
      }
      const list = await listSupervisions(manager as SupervisionDirectory, {
        ...(supervisor ? { supervisor } : {}),
        ...(worker ? { worker } : {}),
        ...(involving ? { involving } : {}),
      });
      const filtered = cursor ? list.filter((sup) => afterSupervisionCursor(sup, cursor!)) : list;
      const page = filtered.slice(0, limit);
      const nextCursor = filtered.length > limit ? encodeSupervisionCursor(page[page.length - 1]!) : undefined;
      return okResult({
        supervisions: page.map((sup) => formatWireSupervision(ctx, sup)),
        ...(nextCursor ? { nextCursor } : {}),
      });
    }

    default:
      return errResult("unsupported", `Unknown supervision tool: ${toolName}`);
  }
}

export type ValidatedCreateSupervisor = {
  readonly supervisor: AgentRef;
  readonly on: SupervisionEvent[];
  readonly delivery: SupervisionDelivery;
  readonly once: boolean;
};

/** Validates `agents_create({ supervisor, superviseOn?, superviseDelivery?, superviseOnce? })` pre-creation. */
export async function validateSupervisorForCreate(
  ctx: FleetSupervisionContext,
  args: Record<string, unknown>,
): Promise<
  | { ok: true; config: ValidatedCreateSupervisor }
  | { ok: false; code: SupervisionErrorCode; message: string; retry: SupervisionErrorRetry }
> {
  if (ctx.access !== "all") {
    return {
      ok: false,
      code: "forbidden",
      message: "Supervision requires full account access (agents:manage scope).",
      retry: "never",
    };
  }
  const supervisor =
    typeof args.supervisor === "string" && args.supervisor.trim() === "self"
      ? await (async () => {
          if (!ctx.callerAgent) {
            return { ok: false as const, code: "unsupported" as const, message: 'supervisor "self" requires a known caller identity.', retry: "never" as const };
          }
          const host = ctx.hosts.find((h) => h.hostId === ctx.callerAgent!.hostId);
          if (!host) return { ok: false as const, code: "unknownAgent" as const, message: 'Unknown host for supervisor "self".', retry: "never" as const };
          return { ok: true as const, ref: ctx.callerAgent, host };
        })()
      : resolveAgentRef(ctx, args.supervisor, "supervisor");
  if (!supervisor.ok) {
    return {
      ok: false,
      code: supervisor.code,
      message: supervisor.message,
      retry: "never",
    };
  }

  const events = parseSupervisionEvents(args.superviseOn, "superviseOn");
  if (!events.ok) return { ok: false, code: "unsupported", message: events.message, retry: "never" };
  const delivery = parseSupervisionDelivery(args.superviseDelivery, "superviseDelivery");
  if (!delivery.ok) return { ok: false, code: "unsupported", message: delivery.message, retry: "never" };
  const once = parseOnce(args.superviseOnce, "superviseOnce");
  if (!once.ok) return { ok: false, code: "unsupported", message: once.message, retry: "never" };

  const supCheck = await verifyAgentExists(ctx, supervisor.ref, "supervisor");
  if (!supCheck.ok) return { ok: false, code: supCheck.code, message: supCheck.message, retry: "never" };

  return {
    ok: true,
    config: {
      supervisor: supervisor.ref,
      on: events.events,
      delivery: delivery.delivery,
      once: once.once,
    },
  };
}

/** Atomically registers supervision right after `agents_create` succeeds (`spawn_monitor`). */
export async function attachSupervisorAfterCreate(
  ctx: FleetSupervisionContext,
  config: ValidatedCreateSupervisor,
  worker: AgentRef,
): Promise<{ attached: true; supervision: WireSupervision } | { attached: false; error: string }> {
  const manager = ctx.exports.AxoAccountManager?.getByName(ctx.accountId);
  if (!manager?.supervisionsUpsert) {
    return { attached: false, error: "Account directory does not support supervision." };
  }
  const outcome = await manager.supervisionsUpsert({
    supervisor: config.supervisor,
    worker,
    on: config.on,
    delivery: config.delivery,
    once: config.once,
  });
  if (!outcome.ok) {
    return { attached: false, error: outcome.message };
  }
  return { attached: true, supervision: formatWireSupervision(ctx, outcome.supervision) };
}
