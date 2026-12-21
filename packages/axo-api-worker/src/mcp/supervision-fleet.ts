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
};

export type WireSupervision = {
  id: string;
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
  agents_supervise: new Set(["supervisor", "worker", "on", "delivery", "once"]),
  agents_unsupervise: new Set(["supervisionId", "supervisor", "worker"]),
  agents_supervisions: new Set(["supervisor", "worker"]),
};

export function fleetSupervisionToolDefinitions(): Array<Record<string, unknown>> {
  const idSchema = { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9_.:-]+$" };
  const eventSchema = { type: "string", enum: ["completed", "blocked", "failed"] };
  const deliverySchema = { type: "string", enum: ["followUp", "steer"] };
  return [
    {
      name: "agents_supervise",
      description:
        "Register or update a durable Erlang/OTP-style supervision link so a supervisor agent (<host>:<sessionId>) automatically receives lifecycle signals when a worker agent completes, gets blocked waiting for input, or fails.",
      inputSchema: {
        type: "object",
        properties: {
          supervisor: { ...idSchema, description: "Supervisor agent ID (<host>:<sessionId>)." },
          worker: { ...idSchema, description: "Worker agent ID (<host>:<sessionId>) to monitor." },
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
        required: ["supervisor", "worker"],
        additionalProperties: false,
      },
    },
    {
      name: "agents_unsupervise",
      description:
        "Remove a supervision link by supervisionId or by (supervisor, worker) agent ID pair.",
      inputSchema: {
        type: "object",
        properties: {
          supervisionId: { ...idSchema, description: "Supervision ID returned by agents_supervise or agents_create." },
          supervisor: { ...idSchema, description: "Supervisor agent ID (<host>:<sessionId>)." },
          worker: { ...idSchema, description: "Worker agent ID (<host>:<sessionId>)." },
        },
        additionalProperties: false,
      },
    },
    {
      name: "agents_supervisions",
      description:
        "Inspect active supervision links across the account, optionally filtered by supervisor and/or worker.",
      inputSchema: {
        type: "object",
        properties: {
          supervisor: { ...idSchema, description: "Filter by supervisor agent ID (<host>:<sessionId>)." },
          worker: { ...idSchema, description: "Filter by worker agent ID (<host>:<sessionId>)." },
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
      const supervisor = resolveAgentRef(ctx, args.supervisor, "supervisor");
      if (!supervisor.ok) return errResult(supervisor.code, supervisor.message);
      const worker = resolveAgentRef(ctx, args.worker, "worker");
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
      const hasSup = args.supervisor !== undefined;
      const hasWorker = args.worker !== undefined;
      if (!supervisionId && !(hasSup && hasWorker)) {
        return errResult(
          "unsupported",
          "Provide supervisionId, or both supervisor and worker.",
        );
      }
      let supervisor: AgentRef | undefined;
      let worker: AgentRef | undefined;
      if (hasSup) {
        const parsed = resolveAgentRef(ctx, args.supervisor, "supervisor");
        if (!parsed.ok) return okResult({ removed: false });
        supervisor = parsed.ref;
      }
      if (hasWorker) {
        const parsed = resolveAgentRef(ctx, args.worker, "worker");
        if (!parsed.ok) return okResult({ removed: false });
        worker = parsed.ref;
      }
      const res = await manager.supervisionsRemove({
        ...(supervisionId ? { supervisionId } : {}),
        ...(supervisor ? { supervisor } : {}),
        ...(worker ? { worker } : {}),
      });
      return okResult({
        removed: res.removed,
        ...(res.supervisionId ? { supervisionId: res.supervisionId } : {}),
      });
    }

    case "agents_supervisions": {
      let supervisor: AgentRef | undefined;
      let worker: AgentRef | undefined;
      if (args.supervisor !== undefined) {
        const parsed = resolveAgentRef(ctx, args.supervisor, "supervisor");
        if (!parsed.ok) return okResult({ supervisions: [] });
        supervisor = parsed.ref;
      }
      if (args.worker !== undefined) {
        const parsed = resolveAgentRef(ctx, args.worker, "worker");
        if (!parsed.ok) return okResult({ supervisions: [] });
        worker = parsed.ref;
      }
      const list = await manager.supervisionsList({
        ...(supervisor ? { supervisor } : {}),
        ...(worker ? { worker } : {}),
      });
      return okResult({
        supervisions: list.map((sup) => formatWireSupervision(ctx, sup)),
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
  const supervisor = resolveAgentRef(ctx, args.supervisor, "supervisor");
  if (!supervisor.ok) return { ok: false, code: supervisor.code, message: supervisor.message, retry: "never" };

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
