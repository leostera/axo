import { z } from "zod";
import type { ClientSession, MessageOrigin } from "@axo/protocol";
import type { HostCommandOutcome } from "../host-do";
import type { SchemaStep } from "../schema";
import { parseAgentSortSeconds } from "./fleet-pagination";

// Cloud-owned fields never travel to axod, and never share its metadata version counter.
export const agentTextSchema = z.string().trim().min(1).max(200);
export const agentTextProperty = { type: "string", minLength: 1, maxLength: 200, pattern: "\\S" } as const;
export const agentTextUpdateProperty = { anyOf: [agentTextProperty, { type: "null" }] } as const;
const updateSchema = z.object({
  agentId: z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/),
  name: z.string().trim().min(1).max(80).optional(),
  emoji: z.string().min(1).max(16).refine(value => value.trim() === value && !/[\p{Cc}\p{White_Space}]/u.test(value)).optional(),
  purpose: agentTextSchema.nullable().optional(),
  statusText: agentTextSchema.nullable().optional(),
}).strict().refine(value => [value.name, value.emoji, value.purpose, value.statusText].some(field => field !== undefined),
  "Provide at least one of name, emoji, purpose, or statusText.");
const createTextSchema = z.object({ purpose: agentTextSchema.optional(), statusText: agentTextSchema.optional() });
type TextPatch = z.infer<typeof createTextSchema> | { purpose?: string | null; statusText?: string | null };
type MetadataRow = { session_id: string; purpose: string | null; status_text: string | null; updated_at: string | null; agent_json: string | null };
type McpInput = { accountId: string; clientId: string; frame: unknown; deadlineMs: number; access?: "all" | "owned"; origin?: MessageOrigin };

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function toolReply(frame: Record<string, unknown>, data: Record<string, unknown>, isError = false): HostCommandOutcome {
  return { result: { response: { jsonrpc: "2.0", id: frame.id ?? null, result: {
    ...(isError ? { isError: true } : {}), content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data,
  } } } };
}
function failure(frame: Record<string, unknown>, message: string, code = "unsupported"): HostCommandOutcome {
  return toolReply(frame, { error: { code, message, retry: "never" } }, true);
}
function payload(outcome: HostCommandOutcome): Record<string, unknown> | null {
  if (!("result" in outcome) || !record(outcome.result) || !record(outcome.result.response)) return null;
  const result = outcome.result.response.result;
  return record(result) && result.isError !== true && record(result.structuredContent) ? result.structuredContent : null;
}

export class ManagedAgentMetadata {
  static migrate: SchemaStep = sql => {
    sql.exec(`CREATE TABLE IF NOT EXISTS managed_agent_metadata (
      session_id TEXT PRIMARY KEY, purpose TEXT, status_text TEXT, updated_at TEXT, agent_json TEXT)`);
    // A successful daemon read is the authority for an owned principal's visibility. Never infer it
    // from a client-supplied ID or the account-wide session index when the daemon is offline.
    sql.exec(`CREATE TABLE IF NOT EXISTS managed_agent_visibility (
      client_id TEXT NOT NULL, session_id TEXT NOT NULL, PRIMARY KEY (client_id, session_id))`);
    sql.exec(`CREATE TABLE IF NOT EXISTS managed_agent_creations (
      client_id TEXT NOT NULL, idempotency_key TEXT NOT NULL, fingerprint TEXT NOT NULL, created_at INTEGER NOT NULL,
      applied INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (client_id, idempotency_key))`);
  };

  private readonly metadataCache = new Map<string, MetadataRow | null>();
  private allMetadataLoaded = false;
  private readonly visibilityCache = new Set<string>();

  constructor(private readonly sql: SqlStorage, private readonly sessions: () => ClientSession[],
    private readonly changed: (sessionId: string) => void) {}

  /** Bulk-loads all `managed_agent_metadata` rows once per DO lifetime to avoid N+1 per-session queries. */
  preloadAll(): void {
    if (this.allMetadataLoaded) return;
    this.allMetadataLoaded = true;
    for (const row of this.sql.exec<MetadataRow>("SELECT * FROM managed_agent_metadata")) {
      this.metadataCache.set(row.session_id, row);
    }
  }

  authorizeCreation(clientId: string, sessionId: string): void {
    const key = `${clientId}\0${sessionId}`;
    if (this.visibilityCache.has(key)) return;
    this.sql.exec("INSERT OR IGNORE INTO managed_agent_visibility (client_id, session_id) VALUES (?, ?)", clientId, sessionId);
    this.visibilityCache.add(key);
  }

  visible(clientId: string, sessionId: string): boolean {
    const key = `${clientId}\0${sessionId}`;
    if (this.visibilityCache.has(key)) return true;
    const found = this.sql.exec("SELECT 1 FROM managed_agent_visibility WHERE client_id = ? AND session_id = ?", clientId, sessionId).toArray().length > 0;
    if (found) this.visibilityCache.add(key);
    return found;
  }

  fields(sessionId: string): { purpose?: string; statusText?: string } {
    const row = this.row(sessionId);
    return { ...(row?.purpose ? { purpose: row.purpose } : {}), ...(row?.status_text ? { statusText: row.status_text } : {}) };
  }

  private row(sessionId: string): MetadataRow | undefined {
    const cached = this.metadataCache.get(sessionId);
    if (cached !== undefined) return cached ?? undefined;
    if (this.allMetadataLoaded) return undefined;
    const found = this.sql.exec<MetadataRow>("SELECT * FROM managed_agent_metadata WHERE session_id = ?", sessionId).toArray()[0];
    this.metadataCache.set(sessionId, found ?? null);
    return found;
  }

  private patch(sessionId: string, patch: TextPatch): void {
    const previous = this.row(sessionId);
    const purpose = patch.purpose === undefined ? previous?.purpose ?? null : patch.purpose;
    const statusText = patch.statusText === undefined ? previous?.status_text ?? null : patch.statusText;
    if (purpose === (previous?.purpose ?? null) && statusText === (previous?.status_text ?? null)) return;
    const updatedAt = new Date().toISOString();
    this.sql.exec(`INSERT INTO managed_agent_metadata (session_id, purpose, status_text, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET purpose = excluded.purpose, status_text = excluded.status_text, updated_at = excluded.updated_at`,
      sessionId, purpose, statusText, updatedAt);
    this.metadataCache.set(sessionId, {
      session_id: sessionId,
      purpose,
      status_text: statusText,
      updated_at: updatedAt,
      agent_json: previous?.agent_json ?? null,
    });
    this.changed(sessionId);
  }

  private enrich(agent: Record<string, unknown>): Record<string, unknown> {
    const id = typeof agent.id === "string" ? agent.id : "";
    const row = this.row(id);
    const { purpose: _purpose, statusText: _status, ...rest } = agent;
    return {
      ...rest,
      sessionId: typeof agent.sessionId === "string" ? agent.sessionId : id,
      ...(row?.purpose ? { purpose: row.purpose } : {}),
      ...(row?.status_text ? { statusText: row.status_text } : {}),
      ...(row?.updated_at && (!agent.updatedAt || Date.parse(row.updated_at) > Date.parse(String(agent.updatedAt)))
        ? { updatedAt: row.updated_at } : {}),
    };
  }

  private remember(agent: Record<string, unknown>, clientId: string): void {
    if (typeof agent.id !== "string") return;
    const json = JSON.stringify(agent);
    const previous = this.row(agent.id);
    if (previous?.agent_json !== json) {
      this.sql.exec(`INSERT INTO managed_agent_metadata (session_id, agent_json) VALUES (?, ?)
        ON CONFLICT(session_id) DO UPDATE SET agent_json = excluded.agent_json`, agent.id, json);
      this.metadataCache.set(agent.id, {
        session_id: agent.id,
        purpose: previous?.purpose ?? null,
        status_text: previous?.status_text ?? null,
        updated_at: previous?.updated_at ?? null,
        agent_json: json,
      });
    }
    this.authorizeCreation(clientId, agent.id);
  }

  private cachedAgents(input: McpInput): Record<string, unknown>[] {
    this.preloadAll();
    const agents = new Map<string, Record<string, unknown>>();
    for (const row of this.metadataCache.values()) {
      if (row?.agent_json) agents.set(row.session_id, JSON.parse(row.agent_json));
    }
    for (const session of this.sessions()) {
      const metadata = session.metadata;
      const cached = agents.get(session.sessionId);
      agents.set(session.sessionId, {
        ...cached, id: session.sessionId, sessionId: session.sessionId,
        name: metadata.name ?? cached?.name ?? "Untitled agent", harness: metadata.agent ?? cached?.harness ?? "pi",
        createdAt: new Date((metadata.createdAt ?? 0) * 1000).toISOString(),
        updatedAt: cached?.updatedAt ?? new Date((metadata.lastMessageAt ?? metadata.createdAt ?? 0) * 1000).toISOString(),
        ...(metadata.lastMessageAt != null ? { lastActivityAt: new Date(metadata.lastMessageAt * 1000).toISOString() } : {}),
        ...(metadata.emoji ? { emoji: metadata.emoji } : {}),
        ...(metadata.workspaceState?.path ? { workspace: metadata.workspaceState.path } : {}),
        status: metadata.archived ? "archived" : "unavailable",
      });
    }
    const visible = input.access === "all" ? null : new Set(this.sql.exec<{ session_id: string }>(
      "SELECT session_id FROM managed_agent_visibility WHERE client_id = ?", input.clientId).toArray().map(row => row.session_id));
    return [...agents.values()].filter(agent => !visible || visible.has(String(agent.id)))
      .map(agent => this.enrich({ ...agent, status: agent.status === "archived" ? "archived" : "unavailable" }));
  }

  private offline(input: McpInput, frame: Record<string, unknown>, name: string, args: Record<string, unknown>): HostCommandOutcome | null {
    if (name !== "agents_get" && name !== "agents_list" && name !== "agents_update") return null;
    const agents = this.cachedAgents(input);
    if (name !== "agents_list") {
      const agent = agents.find(agent => agent.id === args.agentId);
      if (!agent) return failure(frame, "No such agent.", "unknownAgent");
      if (name === "agents_update") {
        if (args.name !== undefined || args.emoji !== undefined) return failure(frame, "Name and emoji require an online host.", "agentUnavailable");
        this.patch(String(agent.id), args as TextPatch);
      }
      return toolReply(frame, { agent: this.enrich(agent) });
    }
    const parsed = z.object({
      status: z.array(z.enum(["starting", "idle", "working", "input_required", "unavailable", "archived"])).min(1).optional(),
      limit: z.number().int().min(1).max(100).optional(), cursor: z.string().regex(/^l1:-?\d+:[A-Za-z0-9_.:-]+$/).optional(),
    }).strict().safeParse(args);
    if (!parsed.success) return failure(frame, parsed.error.message);
    const { status, cursor, limit = 50 } = parsed.data;
    const match = cursor ? /^l1:(-?\d+):(.+)$/.exec(cursor)! : null;
    const sorted = agents.filter(agent => (!status || status.includes(agent.status as typeof status[number])) && (!match
      || parseAgentSortSeconds(agent) < Number(match[1]) || (parseAgentSortSeconds(agent) === Number(match[1]) && String(agent.id) < match[2]!)))
      .sort((a, b) => parseAgentSortSeconds(b) - parseAgentSortSeconds(a) || (String(b.id) > String(a.id) ? 1 : -1));
    const page = sorted.slice(0, limit);
    const last = page.at(-1);
    return toolReply(frame, { agents: page, ...(last && sorted.length > limit ? { nextCursor: `l1:${parseAgentSortSeconds(last)}:${last.id}` } : {}) });
  }

  async call(input: McpInput, online: boolean, forward: (input: McpInput) => Promise<HostCommandOutcome>): Promise<HostCommandOutcome> {
    const frame = input.frame;
    if (!record(frame) || frame.method !== "tools/call" || !record(frame.params)) return forward(input);
    const name = frame.params.name;
    if (typeof name !== "string" || !["agents_create", "agents_update", "agents_get", "agents_list"].includes(name)) return forward(input);
    const args = frame.params.arguments ?? {};
    if (!record(args)) return failure(frame, "Tool arguments must be an object.");
    let patch: TextPatch = {};
    let creationKey: string | undefined;
    let creationWasReserved = false;
    let forwardedArgs = args;
    let forwardedName = name;
    if (name === "agents_update") {
      const parsed = updateSchema.safeParse(args);
      if (!parsed.success) return failure(frame, parsed.error.message);
      patch = parsed.data;
      const { purpose: _purpose, statusText: _status, ...legacy } = parsed.data;
      forwardedArgs = legacy;
      if (legacy.name === undefined && legacy.emoji === undefined) {
        forwardedName = "agents_get";
        forwardedArgs = { agentId: legacy.agentId };
      }
    } else if (name === "agents_create") {
      const parsed = createTextSchema.safeParse(args);
      if (!parsed.success) return failure(frame, parsed.error.message);
      patch = parsed.data;
      const { purpose: _purpose, statusText: _status, ...legacy } = args;
      forwardedArgs = legacy;
      const key = z.string().min(8).max(128).regex(/^[A-Za-z0-9_.:-]+$/).safeParse(args.idempotencyKey);
      if (!key.success) return failure(frame, key.error.message);
      creationKey = key.data;
      const fingerprint = JSON.stringify(patch);
      this.sql.exec("DELETE FROM managed_agent_creations WHERE created_at <= ?", Date.now() - 24 * 60 * 60_000);
      const prior = this.sql.exec<{ fingerprint: string }>(
        "SELECT fingerprint FROM managed_agent_creations WHERE client_id = ? AND idempotency_key = ?", input.clientId, creationKey).toArray()[0];
      if (prior && prior.fingerprint !== fingerprint) return failure(frame, "Create metadata differs for this idempotencyKey.", "idempotencyConflict");
      creationWasReserved = prior !== undefined;
      // Reserve before awaiting the daemon, including ambiguous failures, just like its create key.
      this.sql.exec("INSERT OR IGNORE INTO managed_agent_creations (client_id, idempotency_key, fingerprint, created_at) VALUES (?, ?, ?, ?)",
        input.clientId, creationKey, fingerprint, Date.now());
    }
    if (!online) {
      const local = this.offline(input, frame, name, name === "agents_update" ? { ...args, ...patch } : args);
      if (local) return local;
    }
    const outcome = await forward({ ...input, frame: { ...frame, params: { ...frame.params, name: forwardedName, arguments: forwardedArgs } } });
    const data = payload(outcome);
    if (!data) return outcome;
    if (record(data.agent)) {
      const agent = data.agent;
      this.remember(agent, input.clientId);
      if (typeof agent.id === "string" && name === "agents_update") this.patch(agent.id, patch);
      if (typeof agent.id === "string" && creationKey) {
        const ledger = this.sql.exec<{ applied: number }>(
          "SELECT applied FROM managed_agent_creations WHERE client_id = ? AND idempotency_key = ?", input.clientId, creationKey).toArray()[0];
        // Recover an ambiguous daemon create on replay, but never reset later edits or clears.
        if (ledger?.applied === 0) {
          if (data.created === true || creationWasReserved) this.patch(agent.id, patch);
          this.sql.exec("UPDATE managed_agent_creations SET applied = 1 WHERE client_id = ? AND idempotency_key = ?", input.clientId, creationKey);
        }
      }
      data.agent = this.enrich(agent);
    }
    if (Array.isArray(data.agents)) data.agents = data.agents.map(agent => {
      if (!record(agent)) return agent;
      this.remember(agent, input.clientId);
      return this.enrich(agent);
    });
    return toolReply(frame, data);
  }
}
