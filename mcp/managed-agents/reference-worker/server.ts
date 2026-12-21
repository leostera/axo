/**
 * Independent Cloudflare Worker / Web-Standards Streamable HTTP reference implementation of
 * `dev.leostera.mcp/managed-agents` + `io.modelcontextprotocol/tasks` (RFD0101 Phase 6).
 *
 * Completely independent of `axod` and `conformance/fake-server.ts`: uses only standard Web
 * APIs (`Request`, `Response`, `crypto.subtle`, `crypto.randomUUID`) so it deploys directly
 * to Cloudflare Workers (`export default createWorkerServer()`) or any Node/Bun HTTP server.
 */

const EXTENSION_ID = "dev.leostera.mcp/managed-agents";
const TASKS_EXTENSION_ID = "io.modelcontextprotocol/tasks";
const PROTOCOL_2025 = "2025-06-18";
const PROTOCOL_2026 = "2026-07-28";
const MAX_WAIT_MS = 30_000;
const MAX_QUEUE_CAPACITY = 16;
const MAX_TEXT_LEN = 100_000;
const MAX_METADATA_LEN = 200;
const ID_SCHEMA = { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9_.:-]+$" };
const METADATA_TEXT_SCHEMA = { type: "string", minLength: 1, maxLength: MAX_METADATA_LEN, pattern: "\\S" };

export type AgentStatus =
  | "starting"
  | "idle"
  | "working"
  | "input_required"
  | "unavailable"
  | "archived";

export type Delivery = "followUp" | "steer" | "turn" | "interrupt";

export type SubmissionState =
  | "queued"
  | "running"
  | "completed"
  | "cancelled"
  | "failed"
  | "dropped";

export interface CallerIdentity {
  principal: string;
  /** Optional creator workspace boundary for §10.2 child-agent attenuation. */
  workspaceRoot?: string;
  /** Optional allowed harness list for §10.2 child-agent attenuation. */
  allowedHarnesses?: string[];
}

export interface AgentWire {
  id: string;
  sessionId?: string;
  name: string;
  purpose?: string;
  statusText?: string;
  harness: string;
  status: AgentStatus;
  workspace?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SubmissionWire {
  id: string;
  agentId: string;
  requestId: string;
  delivery: Delivery;
  state: SubmissionState;
  createdAt: string;
  updatedAt: string;
  reply?: { text: string };
  error?: { code: string; message: string; retry: "safe" | "unknown" | "never" };
}

export interface HistoryItemWire {
  id: string;
  at: string;
  kind: "user" | "assistant" | "tool_call" | "tool_result" | "notice";
  submissionId?: string;
  text?: string;
  tool?: {
    callId: string;
    name: string;
    input?: unknown;
    output?: string;
    isError?: boolean;
  };
}

interface InternalAgent {
  id: string;
  sessionId: string;
  owner: string;
  name: string;
  purpose?: string;
  statusText?: string;
  harness: string;
  status: AgentStatus;
  workspace?: string;
  createdAt: string;
  updatedAt: string;
  /** Submissions currently participating in the active turn (running + joined steers). */
  activeTurn: InternalSubmission[];
  /** Queued followUp submissions waiting behind the active turn. */
  queue: InternalSubmission[];
  /** Release handle when the active turn is paused on a `[hold]` prompt. */
  releaseHold?: () => void;
  /** Abort flag for the active turn. */
  turnCancelled: boolean;
  /** Transcript items in chronological order. */
  history: HistoryItemWire[];
}

interface InternalSubmission {
  id: string;
  agentId: string;
  principal: string;
  requestId: string;
  fingerprint: string;
  delivery: Delivery;
  text: string;
  state: SubmissionState;
  createdAt: string;
  updatedAt: string;
  reply?: { text: string };
  error?: { code: string; message: string; retry: "safe" | "unknown" | "never" };
  waiters: Set<() => void>;
}

interface ManagedError {
  code: string;
  message: string;
  retry: "safe" | "unknown" | "never";
  limit?: string;
}

export interface WorkerServerOptions {
  /** Resolves the authenticated caller from an incoming HTTP request. */
  authenticate?: (request: Request) => CallerIdentity | null;
}

const DEFAULT_HARNESSES = [
  { id: "pi", deliveries: ["followUp", "steer", "turn", "interrupt"] },
  { id: "claude-code", deliveries: ["followUp", "turn"] },
];

const SUPPORTED_HARNESS_MAP = new Map<string, Set<Delivery>>(
  DEFAULT_HARNESSES.map((h) => [h.id, new Set(h.deliveries as Delivery[])]),
);

const TOOL_DEFINITIONS = [
  {
    name: "agents_list",
    description: "List managed agents visible to the caller.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "array", items: { type: "string" } },
        harness: { type: "string" },
        includeArchived: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
        cursor: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "agents_get",
    description: "Get one managed agent by ID.",
    inputSchema: {
      type: "object",
      required: ["agentId"],
      properties: { agentId: { type: "string", minLength: 1 } },
      additionalProperties: false,
    },
  },
  {
    name: "agents_sessions",
    description: "List the current and related conversation sessions for an agent.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      required: ["agentId"],
      properties: {
        agentId: ID_SCHEMA,
        limit: { type: "integer", minimum: 1, maximum: 100 },
        cursor: { type: "string", minLength: 1 },
      },
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      required: ["agentId", "sessions"],
      properties: {
        agentId: ID_SCHEMA,
        currentSessionId: ID_SCHEMA,
        sessions: {
          type: "array",
          items: {
            type: "object",
            required: ["id", "role"],
            properties: {
              id: ID_SCHEMA,
              role: { type: "string", enum: ["current", "branch", "previous", "archived"] },
              parentSessionId: ID_SCHEMA,
              createdAt: { type: "string", format: "date-time" },
              updatedAt: { type: "string", format: "date-time" },
            },
          },
        },
        nextCursor: { type: "string", minLength: 1 },
      },
    },
  },
  {
    name: "agents_create",
    description: "Create a durable managed agent with at-most-once idempotencyKey.",
    inputSchema: {
      type: "object",
      required: ["idempotencyKey", "harness"],
      properties: {
        idempotencyKey: { type: "string", minLength: 1 },
        harness: { type: "string", minLength: 1 },
        sessionId: ID_SCHEMA,
        name: { type: "string" },
        purpose: METADATA_TEXT_SCHEMA,
        statusText: METADATA_TEXT_SCHEMA,
        model: { type: "string" },
        instructions: { type: "string" },
        workspace: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "agents_update",
    description: "Update a managed agent's descriptive metadata without changing its lifecycle.",
    inputSchema: {
      type: "object",
      required: ["agentId"],
      properties: {
        agentId: { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9_.:-]+$" },
        name: { type: "string", minLength: 1, maxLength: 80 },
        purpose: { anyOf: [METADATA_TEXT_SCHEMA, { type: "null" }] },
        statusText: { anyOf: [METADATA_TEXT_SCHEMA, { type: "null" }] },
      },
      anyOf: [{ required: ["name"] }, { required: ["purpose"] }, { required: ["statusText"] }],
      additionalProperties: false,
    },
  },
  {
    name: "agents_prompt",
    description: "Submit a prompt to a managed agent asynchronously.",
    inputSchema: {
      type: "object",
      required: ["agentId", "requestId", "text"],
      properties: {
        agentId: { type: "string", minLength: 1 },
        requestId: { type: "string", minLength: 1 },
        text: { type: "string", minLength: 1 },
        delivery: { type: "string", enum: ["followUp", "steer", "turn", "interrupt"] },
      },
      additionalProperties: false,
    },
  },
  {
    name: "agents_submission",
    description: "Read or long-poll a submission until it settles.",
    inputSchema: {
      type: "object",
      required: ["agentId", "submissionId"],
      properties: {
        agentId: { type: "string", minLength: 1 },
        submissionId: { type: "string", minLength: 1 },
        waitMs: { type: "integer", minimum: 0, maximum: MAX_WAIT_MS },
      },
      additionalProperties: false,
    },
  },
  {
    name: "agents_history",
    description: "Read a paginated conversation history slice.",
    inputSchema: {
      type: "object",
      required: ["agentId"],
      properties: {
        agentId: { type: "string", minLength: 1 },
        from: { type: "string", enum: ["start", "end"] },
        cursor: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
        include: { type: "array", items: { type: "string" } },
      },
      additionalProperties: false,
    },
  },
  {
    name: "agents_cancel",
    description: "Cancel a specific submission or the agent's current running turn.",
    inputSchema: {
      type: "object",
      required: ["agentId"],
      properties: {
        agentId: { type: "string", minLength: 1 },
        submissionId: { type: "string", minLength: 1 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "agents_delete",
    description: "Archive a managed agent while keeping its history readable.",
    inputSchema: {
      type: "object",
      required: ["agentId", "mode"],
      properties: {
        agentId: { type: "string", minLength: 1 },
        mode: { type: "string", enum: ["archive", "destroy"] },
      },
      additionalProperties: false,
    },
  },
];

export class WorkerManagedAgentsServer {
  private readonly agents = new Map<string, InternalAgent>();
  private readonly createLedger = new Map<string, { agentId: string; fingerprint: string }>();
  private readonly submissionByKey = new Map<string, InternalSubmission>();
  private readonly submissionById = new Map<string, InternalSubmission>();
  private readonly authenticate: (request: Request) => CallerIdentity | null;
  private itemSeq = 0;

  constructor(options: WorkerServerOptions = {}) {
    this.authenticate =
      options.authenticate ??
      ((request) => {
        const auth = request.headers.get("authorization") ?? "";
        const token = /^Bearer\s+(\S+)$/i.exec(auth)?.[1];
        if (!token) return null;
        const workspaceRoot = request.headers.get("x-principal-workspace") ?? undefined;
        const harnessesHeader = request.headers.get("x-principal-harnesses");
        const allowedHarnesses = harnessesHeader
          ? harnessesHeader
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;
        return { principal: token, workspaceRoot, allowedHarnesses };
      });
  }

  /** Releases a `[hold]` turn running on `agentId`, for deterministic testing. */
  releaseTurn(agentId: string): void {
    const agent = this.agents.get(agentId);
    agent?.releaseHold?.();
  }

  /** Standard Cloudflare Worker / Fetch API entry point. */
  async fetch(request: Request): Promise<Response> {
    if (request.method !== "POST") {
      return new Response(JSON.stringify({ error: "Method Not Allowed" }), {
        status: 405,
        headers: { Allow: "POST", "Content-Type": "application/json" },
      });
    }
    const caller = this.authenticate(request);
    if (!caller) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { "WWW-Authenticate": "Bearer", "Content-Type": "application/json" },
      });
    }

    let frame: { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };
    try {
      const parsed: unknown = await request.json();
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return jsonRpcError(null, -32600, "Invalid Request");
      }
      frame = parsed as typeof frame;
    } catch {
      return jsonRpcError(null, -32700, "Parse error");
    }

    if (typeof frame.method !== "string" || frame.method.length === 0) {
      return jsonRpcError(frame.id ?? null, -32600, "Invalid Request");
    }
    if (frame.id === undefined) {
      return new Response(null, { status: 202 });
    }

    const id = frame.id;
    const params = isRecord(frame.params) ? frame.params : {};
    switch (frame.method) {
      case "initialize":
        return jsonRpcOk(id, {
          protocolVersion: PROTOCOL_2025,
          capabilities: {
            tools: { listChanged: false },
            experimental: this.extensionsBlock(),
          },
          serverInfo: { name: "worker-pi-reference", version: "0.1.0" },
        });
      case "server/discover":
        return jsonRpcOk(id, {
          protocolVersion: PROTOCOL_2026,
          capabilities: {
            tools: { listChanged: false },
            extensions: this.extensionsBlock(),
          },
          serverInfo: { name: "worker-pi-reference", version: "0.1.0" },
        });
      case "ping":
        return jsonRpcOk(id, {});
      case "tools/list":
        return jsonRpcOk(id, { tools: TOOL_DEFINITIONS });
      case "tools/call":
        return jsonRpcOk(id, await this.handleToolCall(caller, params));
      case "tasks/get":
        return this.handleTaskGet(caller, id, params);
      case "tasks/cancel":
        return this.handleTaskCancel(caller, id, params);
      case "tasks/list":
        return this.handleTaskList(caller, id, params);
      default:
        return jsonRpcError(id, -32601, `Method not found: ${frame.method}`);
    }
  }

  private extensionsBlock() {
    return {
      [EXTENSION_ID]: {
        harnesses: DEFAULT_HARNESSES,
        isolation: "none",
        workspaces: "path",
        delete: ["archive"],
        history: ["messages", "tools"],
        sessions: true,
      },
      [TASKS_EXTENSION_ID]: {},
    };
  }

  private async handleToolCall(
    caller: CallerIdentity,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const name = typeof params.name === "string" ? params.name : "";
    const args = isRecord(params.arguments) ? params.arguments : {};
    const taskMode = isRecord(params.task);

    try {
      let result: unknown;
      switch (name) {
        case "agents_list":
          result = this.opList(caller, args);
          break;
        case "agents_get":
          result = this.opGet(caller, args);
          break;
        case "agents_sessions":
          result = this.opSessions(caller, args);
          break;
        case "agents_create":
          result = await this.opCreate(caller, args);
          break;
        case "agents_update":
          result = this.opUpdate(caller, args);
          break;
        case "agents_prompt":
          result = await this.opPrompt(caller, args);
          break;
        case "agents_submission":
          result = await this.opSubmission(caller, args);
          break;
        case "agents_history":
          result = this.opHistory(caller, args);
          break;
        case "agents_cancel":
          result = this.opCancel(caller, args);
          break;
        case "agents_delete":
          result = this.opDelete(caller, args);
          break;
        default:
          return toolError({
            code: "unsupported",
            message: `Unknown tool: ${name}`,
            retry: "never",
          });
      }

      if (name === "agents_prompt" && taskMode) {
        const sub = (result as { submission: SubmissionWire }).submission;
        return toCreateTaskResult(sub);
      }
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        structuredContent: result,
      };
    } catch (err) {
      if (err instanceof ManagedOpError) {
        return toolError(err.err);
      }
      return toolError({
        code: "internal",
        message: err instanceof Error ? err.message : "Internal error",
        retry: "unknown",
      });
    }
  }

  private handleTaskGet(caller: CallerIdentity, id: string | number | null, params: Record<string, unknown>) {
    const taskId = typeof params.taskId === "string" ? params.taskId : "";
    const sub = this.submissionById.get(taskId);
    if (!sub || sub.principal !== caller.principal) {
      return jsonRpcError(id, -32602, "Unknown task");
    }
    return jsonRpcOk(id, toTaskGetResult(submissionToWire(sub)));
  }

  private handleTaskCancel(caller: CallerIdentity, id: string | number | null, params: Record<string, unknown>) {
    const taskId = typeof params.taskId === "string" ? params.taskId : "";
    const sub = this.submissionById.get(taskId);
    if (!sub || sub.principal !== caller.principal) {
      return jsonRpcError(id, -32602, "Unknown task");
    }
    this.opCancel(caller, { agentId: sub.agentId, submissionId: sub.id });
    return jsonRpcOk(id, toTaskGetResult(submissionToWire(sub)));
  }

  private handleTaskList(caller: CallerIdentity, id: string | number | null, params: Record<string, unknown>) {
    const limit = Math.min(Math.max(Number(params.limit ?? 25), 1), 100);
    const tasks = [...this.submissionById.values()]
      .filter((sub) => sub.principal === caller.principal)
      .reverse()
      .slice(0, limit)
      .map((sub) => toTaskSummary(submissionToWire(sub)));
    return jsonRpcOk(id, { tasks });
  }

  private visibleAgent(caller: CallerIdentity, agentId: string): InternalAgent {
    const agent = this.agents.get(agentId);
    if (!agent || agent.owner !== caller.principal) {
      throw new ManagedOpError({ code: "unknownAgent", message: "No such agent.", retry: "never" });
    }
    return agent;
  }

  private opList(caller: CallerIdentity, args: Record<string, unknown>) {
    const includeArchived = args.includeArchived === true;
    const statusFilter = Array.isArray(args.status)
      ? new Set(args.status.filter((s): s is string => typeof s === "string"))
      : null;
    const harnessFilter = typeof args.harness === "string" ? args.harness : null;
    const limit = Math.min(Math.max(Number(args.limit ?? 50), 1), 100);
    const offset = decodeOffsetCursor(args.cursor);

    const all = [...this.agents.values()]
      .filter((a) => a.owner === caller.principal)
      .filter((a) => includeArchived || Boolean(statusFilter?.has("archived")) || a.status !== "archived")
      .filter((a) => !statusFilter || statusFilter.has(a.status))
      .filter((a) => !harnessFilter || a.harness === harnessFilter)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));

    const page = all.slice(offset, offset + limit).map(agentToWire);
    const nextCursor = offset + limit < all.length ? encodeOffsetCursor(offset + limit) : undefined;
    return { agents: page, ...(nextCursor ? { nextCursor } : {}) };
  }

  private opGet(caller: CallerIdentity, args: Record<string, unknown>) {
    const agentId = requireNonEmptyString(args.agentId, "unknownAgent", "No such agent.");
    return { agent: agentToWire(this.visibleAgent(caller, agentId)) };
  }

  private opSessions(caller: CallerIdentity, args: Record<string, unknown>) {
    const allowed = new Set(["agentId", "limit", "cursor"]);
    if (Object.keys(args).some((key) => !allowed.has(key)) ||
        typeof args.agentId !== "string" || args.agentId.length > 128 || !/^[A-Za-z0-9_.:-]+$/.test(args.agentId) ||
        (args.limit !== undefined && (typeof args.limit !== "number" || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > 100)) ||
        (args.cursor !== undefined && (typeof args.cursor !== "string" || args.cursor.length === 0))) {
      throw new ManagedOpError({ code: "unsupported", message: "Invalid sessions input.", retry: "never" });
    }
    const agent = this.visibleAgent(caller, args.agentId);
    // A reference agent owns one transcript. No continuation cursor is issued.
    if (args.cursor !== undefined) {
      throw new ManagedOpError({ code: "unsupported", message: "Invalid sessions cursor.", retry: "never" });
    }
    return {
      agentId: agent.id,
      currentSessionId: agent.sessionId,
      sessions: [{ id: agent.sessionId, role: "current", createdAt: agent.createdAt, updatedAt: agent.history.at(-1)?.at ?? agent.createdAt }],
    };
  }

  private opUpdate(caller: CallerIdentity, args: Record<string, unknown>) {
    const allowed = new Set(["agentId", "name", "purpose", "statusText"]);
    if (Object.keys(args).some((key) => !allowed.has(key))) {
      throw new ManagedOpError({ code: "unsupported", message: "Unknown update field.", retry: "never" });
    }
    if (args.name === undefined && args.purpose === undefined && args.statusText === undefined) {
      throw new ManagedOpError({ code: "unsupported", message: "At least one metadata field is required.", retry: "never" });
    }
    const agentId = requireNonEmptyString(args.agentId, "unsupported", "agentId required");
    if (agentId.length > 128 || !/^[A-Za-z0-9_.:-]+$/.test(agentId)) {
      throw new ManagedOpError({ code: "unsupported", message: "Invalid agentId.", retry: "never" });
    }
    const name = args.name === undefined ? undefined : parseAgentName(args.name);
    const purpose = args.purpose === null ? null : parseMetadataText(args.purpose);
    const statusText = args.statusText === null ? null : parseMetadataText(args.statusText);
    const agent = this.visibleAgent(caller, agentId);

    if (name !== undefined) agent.name = name;
    if (purpose === null) delete agent.purpose;
    else if (purpose !== undefined) agent.purpose = purpose;
    if (statusText === null) delete agent.statusText;
    else if (statusText !== undefined) agent.statusText = statusText;
    agent.updatedAt = new Date(Math.max(Date.now(), Date.parse(agent.updatedAt) + 1)).toISOString();
    return { agent: agentToWire(agent) };
  }

  private async opCreate(caller: CallerIdentity, args: Record<string, unknown>) {
    if (args.sessionId !== undefined) {
      throw new ManagedOpError({ code: "unsupported", message: "Attaching an existing session is not supported.", retry: "never" });
    }
    const purpose = parseMetadataText(args.purpose);
    const statusText = parseMetadataText(args.statusText);
    const idempotencyKey = requireNonEmptyString(args.idempotencyKey, "unsupported", "idempotencyKey required");
    const harness = requireNonEmptyString(args.harness, "unsupported", "harness required");
    if (args.model !== undefined) {
      throw new ManagedOpError({
        code: "unsupported",
        message: "Selecting a model at creation is not supported by this server.",
        retry: "never",
      });
    }
    if (args.instructions !== undefined) {
      throw new ManagedOpError({
        code: "unsupported",
        message: "Custom instructions are not supported by this server.",
        retry: "never",
      });
    }
    const name = typeof args.name === "string" && args.name.length > 0 ? args.name : undefined;
    const workspace = typeof args.workspace === "string" ? args.workspace : undefined;

    // §10.2 child-agent attenuation checks.
    if (caller.allowedHarnesses && !caller.allowedHarnesses.includes(harness)) {
      throw new ManagedOpError({
        code: "forbidden",
        message: `Harness '${harness}' exceeds caller authority.`,
        retry: "never",
      });
    }
    if (!SUPPORTED_HARNESS_MAP.has(harness)) {
      throw new ManagedOpError({
        code: "unsupported",
        message: `Unsupported harness: ${harness}`,
        retry: "never",
      });
    }
    if (workspace && caller.workspaceRoot && !isPathWithin(workspace, caller.workspaceRoot)) {
      throw new ManagedOpError({
        code: "forbidden",
        message: "Workspace exceeds caller authority.",
        retry: "never",
      });
    }

    const fingerprint = await sha256Hex(
      JSON.stringify({ harness, name: name ?? null, purpose: purpose ?? null, statusText: statusText ?? null, workspace: workspace ?? null }),
    );
    const ledgerKey = `${caller.principal}\0${idempotencyKey}`;
    const existing = this.createLedger.get(ledgerKey);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        throw new ManagedOpError({
          code: "idempotencyConflict",
          message: "idempotencyKey was already used with different parameters.",
          retry: "never",
        });
      }
      const agent = this.agents.get(existing.agentId)!;
      return { agent: agentToWire(agent), created: false };
    }

    const now = new Date().toISOString();
    const id = `agt_${crypto.randomUUID()}`;
    const agent: InternalAgent = {
      id,
      sessionId: `ses_${crypto.randomUUID()}`,
      owner: caller.principal,
      name: name ?? id,
      purpose,
      statusText,
      harness,
      status: "idle",
      workspace: workspace ?? caller.workspaceRoot,
      createdAt: now,
      updatedAt: now,
      activeTurn: [],
      queue: [],
      turnCancelled: false,
      history: [],
    };
    this.agents.set(agent.id, agent);
    this.createLedger.set(ledgerKey, { agentId: agent.id, fingerprint });
    return { agent: agentToWire(agent), created: true };
  }

  private async opPrompt(caller: CallerIdentity, args: Record<string, unknown>) {
    const agentId = requireNonEmptyString(args.agentId, "unknownAgent", "No such agent.");
    const requestId = requireNonEmptyString(args.requestId, "unsupported", "requestId required");
    const text = typeof args.text === "string" ? args.text : "";
    if (text.length === 0 || text.length > MAX_TEXT_LEN) {
      throw new ManagedOpError({
        code: "limitExceeded",
        message: "text must be 1 to 100,000 characters.",
        retry: "never",
        limit: "promptText",
      });
    }
    const delivery = (typeof args.delivery === "string" ? args.delivery : "followUp") as Delivery;
    if (!["followUp", "steer", "turn", "interrupt"].includes(delivery)) {
      throw new ManagedOpError({ code: "unsupported", message: `Unsupported delivery: ${delivery}`, retry: "never" });
    }

    const agent = this.visibleAgent(caller, agentId);
    const fingerprint = await sha256Hex(JSON.stringify({ text, delivery }));
    const key = `${caller.principal}\0${agent.id}\0${requestId}`;
    const existing = this.submissionByKey.get(key);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        throw new ManagedOpError({
          code: "idempotencyConflict",
          message: "requestId was already used with different text or delivery.",
          retry: "never",
        });
      }
      return { submission: submissionToWire(existing), duplicate: true };
    }

    // Refuse BEFORE recording (§5.4).
    const supportedDeliveries = SUPPORTED_HARNESS_MAP.get(agent.harness);
    if (!supportedDeliveries?.has(delivery)) {
      throw new ManagedOpError({
        code: "unsupported",
        message: `Harness '${agent.harness}' does not support delivery '${delivery}'.`,
        retry: "never",
      });
    }
    if (agent.status === "archived") {
      throw new ManagedOpError({ code: "archived", message: "Agent is archived.", retry: "never" });
    }
    if (agent.status === "unavailable") {
      throw new ManagedOpError({ code: "agentUnavailable", message: "Agent is unavailable.", retry: "safe" });
    }
    if (delivery === "turn" && agent.status === "working") {
      throw new ManagedOpError({ code: "busy", message: "Agent is already running a turn.", retry: "safe" });
    }
    if (delivery === "followUp" && agent.queue.length >= MAX_QUEUE_CAPACITY) {
      throw new ManagedOpError({ code: "busy", message: "Agent queue is full.", retry: "safe" });
    }

    const now = new Date().toISOString();
    const sub: InternalSubmission = {
      id: `sub_${crypto.randomUUID()}`,
      agentId: agent.id,
      principal: caller.principal,
      requestId,
      fingerprint,
      delivery,
      text,
      state: delivery === "turn" ? "running" : "queued",
      createdAt: now,
      updatedAt: now,
      waiters: new Set(),
    };
    this.submissionByKey.set(key, sub);
    this.submissionById.set(sub.id, sub);

    if (delivery === "interrupt" && agent.status === "working") {
      // Preempt the active turn WITHOUT draining queued followUps yet: the interrupt runs next.
      this.cancelActiveTurn(agent, "cancelled", false);
      this.startTurn(agent, sub);
    } else if (agent.status === "working") {
      if (delivery === "steer") {
        sub.state = "running";
        sub.updatedAt = new Date().toISOString();
        agent.activeTurn.push(sub);
        this.appendHistory(agent, {
          kind: "user",
          submissionId: sub.id,
          text: sub.text,
        });
      } else {
        agent.queue.push(sub);
      }
    } else {
      this.startTurn(agent, sub);
    }

    return { submission: submissionToWire(sub) };
  }

  private async opSubmission(caller: CallerIdentity, args: Record<string, unknown>) {
    const agentId = requireNonEmptyString(args.agentId, "unknownAgent", "No such agent.");
    const submissionId = requireNonEmptyString(args.submissionId, "unknownSubmission", "No such submission.");
    const agent = this.visibleAgent(caller, agentId);
    const sub = this.submissionById.get(submissionId);
    if (!sub || sub.agentId !== agent.id || sub.principal !== caller.principal) {
      throw new ManagedOpError({ code: "unknownSubmission", message: "No such submission.", retry: "never" });
    }
    const waitMs = Math.min(Math.max(Number(args.waitMs ?? 0), 0), MAX_WAIT_MS);
    if (waitMs > 0 && !isTerminal(sub.state)) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          sub.waiters.delete(done);
          resolve();
        };
        const timer = setTimeout(done, waitMs);
        sub.waiters.add(done);
      });
    }
    return { submission: submissionToWire(sub) };
  }

  private opHistory(caller: CallerIdentity, args: Record<string, unknown>) {
    const agentId = requireNonEmptyString(args.agentId, "unknownAgent", "No such agent.");
    const agent = this.visibleAgent(caller, agentId);
    const format = typeof args.format === "string" ? args.format : "messages";
    if (format !== "messages" && format !== "tools") {
      throw new ManagedOpError({
        code: "unsupported",
        message: `Unsupported history format: ${format}`,
        retry: "never",
      });
    }
    const includeTools = format === "tools";
    const items = agent.history.filter(
      (item) => includeTools || (item.kind !== "tool_call" && item.kind !== "tool_result"),
    );
    const limit = Math.min(Math.max(Number(args.limit ?? 50), 1), 100);
    const total = items.length;

    let start: number;
    let end: number;
    let nextCursor: string | undefined;
    const cursor = typeof args.cursor === "string" ? decodeHistoryCursor(args.cursor) : null;
    if (cursor) {
      if (cursor.dir === "after") {
        start = Math.min(cursor.index, total);
        end = Math.min(start + limit, total);
        if (end < total) nextCursor = encodeHistoryCursor("after", end);
      } else {
        end = Math.min(cursor.index, total);
        start = Math.max(0, end - limit);
        if (start > 0) nextCursor = encodeHistoryCursor("before", start);
      }
    } else if (args.from === "start") {
      start = 0;
      end = Math.min(limit, total);
      if (end < total) nextCursor = encodeHistoryCursor("after", end);
    } else {
      end = total;
      start = Math.max(0, end - limit);
      if (start > 0) nextCursor = encodeHistoryCursor("before", start);
    }

    const slice = items.slice(start, end);
    return {
      items: slice,
      ...(nextCursor ? { nextCursor } : {}),
    };
  }

  private opCancel(caller: CallerIdentity, args: Record<string, unknown>) {
    const agentId = requireNonEmptyString(args.agentId, "unknownAgent", "No such agent.");
    const agent = this.visibleAgent(caller, agentId);

    if (typeof args.submissionId === "string" && args.submissionId.length > 0) {
      const sub = this.submissionById.get(args.submissionId);
      if (!sub || sub.agentId !== agent.id || sub.principal !== caller.principal) {
        throw new ManagedOpError({ code: "unknownSubmission", message: "No such submission.", retry: "never" });
      }
      if (sub.state === "queued") {
        const idx = agent.queue.indexOf(sub);
        if (idx >= 0) agent.queue.splice(idx, 1);
        this.settleSubmission(sub, "cancelled");
        return { stopped: true, submission: submissionToWire(sub) };
      }
      if (sub.state === "running") {
        this.cancelActiveTurn(agent);
        return { stopped: true, submission: submissionToWire(sub) };
      }
      return { stopped: false, submission: submissionToWire(sub) };
    }

    // Untargeted cancel: stops ONLY the currently running turn, never queued items behind it.
    if (agent.status === "working" && agent.activeTurn.length > 0) {
      this.cancelActiveTurn(agent);
      return { stopped: true };
    }
    return { stopped: false };
  }

  private opDelete(caller: CallerIdentity, args: Record<string, unknown>) {
    const agentId = requireNonEmptyString(args.agentId, "unknownAgent", "No such agent.");
    const mode = typeof args.mode === "string" ? args.mode : "";
    if (mode !== "archive") {
      throw new ManagedOpError({
        code: "unsupported",
        message: "Only mode 'archive' is supported.",
        retry: "never",
      });
    }
    const agent = this.visibleAgent(caller, agentId);
    if (agent.status === "archived") {
      return { agent: agentToWire(agent) };
    }
    if (agent.activeTurn.length > 0) {
      this.cancelActiveTurn(agent, "dropped");
    }
    for (const queued of agent.queue.splice(0)) {
      this.settleSubmission(queued, "dropped");
    }
    agent.status = "archived";
    agent.updatedAt = new Date().toISOString();
    return { agent: agentToWire(agent) };
  }

  private startTurn(agent: InternalAgent, first: InternalSubmission): void {
    agent.status = "working";
    agent.updatedAt = new Date().toISOString();
    agent.turnCancelled = false;
    first.state = "running";
    first.updatedAt = agent.updatedAt;
    agent.activeTurn = [first];
    this.appendHistory(agent, {
      kind: "user",
      submissionId: first.id,
      text: first.text,
    });

    const isHold = first.text.includes("[hold]");
    const finish = () => {
      if (agent.turnCancelled) return;
      const participants = [...agent.activeTurn];
      agent.activeTurn = [];
      agent.releaseHold = undefined;

      if (first.text.includes("[tool]")) {
        const callId = `call_${++this.itemSeq}`;
        this.appendHistory(agent, {
          kind: "tool_call",
          submissionId: first.id,
          tool: {
            callId,
            name: "inspect",
            input: { query: first.text },
          },
        });
        this.appendHistory(agent, {
          kind: "tool_result",
          submissionId: first.id,
          tool: {
            callId,
            name: "inspect",
            output: "ok",
            isError: false,
          },
        });
      }

      const replyText = `Done: ${participants.map((p) => p.text).join(" + ")}`;
      this.appendHistory(agent, {
        kind: "assistant",
        submissionId: first.id,
        text: replyText,
      });

      for (const p of participants) {
        if (!isTerminal(p.state)) {
          p.reply = { text: replyText };
          this.settleSubmission(p, "completed");
        }
      }
      this.advanceQueue(agent);
    };

    if (isHold) {
      agent.releaseHold = () => {
        agent.releaseHold = undefined;
        setTimeout(finish, 5);
      };
    } else {
      setTimeout(finish, 10);
    }
  }

  private cancelActiveTurn(
    agent: InternalAgent,
    finalState: "cancelled" | "dropped" = "cancelled",
    advance = true,
  ): void {
    agent.turnCancelled = true;
    agent.releaseHold = undefined;
    const participants = agent.activeTurn.splice(0);
    for (const p of participants) {
      if (!isTerminal(p.state)) {
        this.settleSubmission(p, finalState);
      }
    }
    if (finalState === "cancelled" && advance) {
      this.advanceQueue(agent);
    }
  }

  private advanceQueue(agent: InternalAgent): void {
    if (agent.status === "archived") return;
    const next = agent.queue.shift();
    if (next) {
      this.startTurn(agent, next);
    } else {
      agent.status = "idle";
      agent.updatedAt = new Date().toISOString();
    }
  }

  private settleSubmission(sub: InternalSubmission, state: SubmissionState): void {
    if (isTerminal(sub.state)) return;
    sub.state = state;
    sub.updatedAt = new Date().toISOString();
    for (const wake of [...sub.waiters]) wake();
  }

  private appendHistory(
    agent: InternalAgent,
    entry: Omit<HistoryItemWire, "id" | "at">,
  ): void {
    agent.history.push({
      id: `item_${++this.itemSeq}`,
      at: new Date().toISOString(),
      ...entry,
    });
  }
}

export function createWorkerServer(options?: WorkerServerOptions) {
  const server = new WorkerManagedAgentsServer(options);
  return {
    server,
    fetch: (request: Request) => server.fetch(request),
  };
}

class ManagedOpError extends Error {
  readonly err: ManagedError;
  constructor(err: ManagedError) {
    super(err.message);
    this.err = err;
  }
}

function isTerminal(state: SubmissionState): boolean {
  return state === "completed" || state === "cancelled" || state === "failed" || state === "dropped";
}

function agentToWire(a: InternalAgent): AgentWire {
  return {
    id: a.id,
    sessionId: a.sessionId,
    name: a.name,
    ...(a.purpose !== undefined ? { purpose: a.purpose } : {}),
    ...(a.statusText !== undefined ? { statusText: a.statusText } : {}),
    harness: a.harness,
    status: a.status,
    ...(a.workspace !== undefined ? { workspace: a.workspace } : {}),
    createdAt: a.createdAt,
    updatedAt: a.updatedAt,
  };
}

function submissionToWire(s: InternalSubmission): SubmissionWire {
  return {
    id: s.id,
    agentId: s.agentId,
    requestId: s.requestId,
    delivery: s.delivery,
    state: s.state,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    ...(s.reply ? { reply: s.reply } : {}),
    ...(s.error ? { error: s.error } : {}),
  };
}

function toCreateTaskResult(sub: SubmissionWire) {
  return {
    resultType: "task",
    taskId: sub.id,
    status: isTerminal(sub.state) ? "completed" : "working",
    createdAt: sub.createdAt,
    lastUpdatedAt: sub.updatedAt,
    ttlMs: 86_400_000,
    pollIntervalMs: 50,
  };
}

function toTaskGetResult(sub: SubmissionWire) {
  if (isTerminal(sub.state)) {
    const structured = { submission: sub };
    return {
      resultType: "complete",
      taskId: sub.id,
      status: "completed",
      result: {
        structuredContent: structured,
        content: [{ type: "text", text: JSON.stringify(structured) }],
      },
    };
  }
  return toCreateTaskResult(sub);
}

function toTaskSummary(sub: SubmissionWire) {
  return {
    taskId: sub.id,
    status: isTerminal(sub.state) ? "completed" : "working",
    createdAt: sub.createdAt,
    lastUpdatedAt: sub.updatedAt,
    ttlMs: 86_400_000,
    pollIntervalMs: 50,
  };
}

function toolError(error: ManagedError) {
  const envelope = { error };
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(envelope) }],
    structuredContent: envelope,
  };
}

function jsonRpcOk(id: string | number | null, result: unknown): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function jsonRpcError(id: string | number | null, code: number, message: string): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseAgentName(value: unknown): string {
  if (typeof value !== "string" || value.length < 1 || value.length > 80) {
    throw new ManagedOpError({ code: "unsupported", message: "name must be 1–80 characters.", retry: "never" });
  }
  return value;
}

function parseMetadataText(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim().length < 1 || value.trim().length > MAX_METADATA_LEN) {
    throw new ManagedOpError({ code: "unsupported", message: "Metadata must be trimmed, nonempty text of at most 200 characters.", retry: "never" });
  }
  return value.trim();
}

function requireNonEmptyString(value: unknown, code: string, message: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new ManagedOpError({ code, message, retry: "never" });
  }
  return value;
}

function isPathWithin(candidate: string, root: string): boolean {
  const norm = (p: string) => p.replace(/\/+$/, "");
  const c = norm(candidate);
  const r = norm(root);
  return c === r || c.startsWith(`${r}/`);
}

function encodeOffsetCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ o: offset }), "utf8").toString("base64url");
}

function decodeOffsetCursor(raw: unknown): number {
  if (raw === undefined || raw === null) return 0;
  if (typeof raw !== "string") {
    throw new ManagedOpError({ code: "invalidCursor", message: "Cursor must be a string.", retry: "never" });
  }
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as { o?: unknown };
    if (typeof parsed.o !== "number" || !Number.isInteger(parsed.o) || parsed.o < 0) {
      throw new Error("bad");
    }
    return parsed.o;
  } catch {
    throw new ManagedOpError({ code: "invalidCursor", message: "Invalid cursor.", retry: "never" });
  }
}

function encodeHistoryCursor(dir: "before" | "after", index: number): string {
  return Buffer.from(JSON.stringify({ d: dir, i: index }), "utf8").toString("base64url");
}

function decodeHistoryCursor(raw: string): { dir: "before" | "after"; index: number } {
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as {
      d?: unknown;
      i?: unknown;
    };
    if (
      (parsed.d !== "before" && parsed.d !== "after") ||
      typeof parsed.i !== "number" ||
      !Number.isInteger(parsed.i) ||
      parsed.i < 0
    ) {
      throw new Error("bad");
    }
    return { dir: parsed.d, index: parsed.i };
  } catch {
    throw new ManagedOpError({ code: "invalidCursor", message: "Invalid history cursor.", retry: "never" });
  }
}

async function sha256Hex(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
