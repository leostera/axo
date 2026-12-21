#!/usr/bin/env -S node --import tsx
/**
 * In-memory reference/fake MCP server implementing `dev.leostera.mcp/managed-agents` (draft)
 * and `io.modelcontextprotocol/tasks`, over both stdio and Streamable HTTP.
 *
 * Deterministic turn directives recognized in prompt text (for conformance tests):
 * - `[hold]`        keep the turn running until `_test/completeTurn` (or cancel/interrupt/archive)
 * - `[ask]`         put the turn into `input_required` until `_test/answerPerson` (or cancel/archive)
 * - `[tool]`        emit a `tool_call` + `tool_result` pair before completing
 * - `[fail]`        end the turn in `failed`
 * - any other text  complete immediately with `echo: <text>`
 */
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import {
  buildJsonSchema,
  CORE_TOOL_NAMES,
  ERROR_RETRY_BY_CODE,
  EXTENSION_ID,
  LIMITS,
  SESSION_TOOL_NAMES,
  TOOLS,
  type Agent,
  type AgentsUpdateInputSchema,
  type AgentsSessionsInputSchema,
  type Delivery,
  type ErrorCode,
  type ExtensionSettings,
  type HistoryItem,
  type Submission,
  type SubmissionState,
  isTerminalSubmissionState,
} from "../schema/draft/schema.ts";
import type { z } from "zod";
import { TASKS_EXTENSION_ID } from "./client.ts";

export interface Principal {
  id: string;
  kind: "person" | "local" | "agent";
  workspace?: string;
  allowedHarnesses?: string[];
}

interface StoredAgent {
  agent: Agent;
  ownerPrincipal: string;
  history: HistoryItem[];
  queue: StoredSubmission[];
  running: StoredSubmission[];
  waitingPerson: boolean;
}

interface StoredSubmission {
  submission: Submission;
  fingerprint: string;
  text: string;
  waiters: Array<() => void>;
}

interface CreateRecord {
  agentId: string;
  fingerprint: string;
}

function stableHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function toolError(
  code: ErrorCode,
  message: string,
  extra?: { retryAfterMs?: number; data?: Record<string, unknown> },
) {
  const error = {
    code,
    message,
    retry: ERROR_RETRY_BY_CODE[code],
    ...(extra?.retryAfterMs !== undefined ? { retryAfterMs: extra.retryAfterMs } : {}),
    ...(extra?.data !== undefined ? { data: extra.data } : {}),
  };
  const structuredContent = { error };
  return {
    isError: true,
    structuredContent,
    content: [{ type: "text", text: JSON.stringify(structuredContent) }],
  };
}

function toolOk(structuredContent: Record<string, unknown>) {
  return {
    structuredContent,
    content: [{ type: "text", text: JSON.stringify(structuredContent) }],
  };
}

export class FakeManagedAgentsServer {
  private readonly settings: ExtensionSettings;
  private readonly agents = new Map<string, StoredAgent>();
  private readonly createLedger = new Map<string, CreateRecord>();
  private readonly erasedByPrincipal = new Set<string>();
  private readonly promptLedger = new Map<string, StoredSubmission>();
  private readonly submissionsById = new Map<string, StoredSubmission>();
  private readonly tasks = new Map<string, { submissionId: string; createdAt: string }>();
  private readonly jsonSchemaDefs: Record<string, Record<string, unknown>>;
  private seq = 1;
  private nowMs = Date.parse("2026-12-10T18:00:00.000Z");

  constructor(settings?: Partial<ExtensionSettings>) {
    this.settings = {
      harnesses: settings?.harnesses ?? [
        {
          id: "pi",
          deliveries: ["followUp", "steer", "turn", "interrupt"],
          models: ["anthropic/claude-sonnet-4-6"],
          instructions: true,
        },
        {
          id: "codex",
          deliveries: ["followUp", "interrupt"],
        },
      ],
      isolation: settings?.isolation ?? "workspace",
      workspaces: settings?.workspaces ?? "path",
      delete: settings?.delete ?? ["archive", "erase"],
      history: settings?.history ?? ["messages"],
      sessions: settings?.sessions ?? true,
    };
    const bundle = buildJsonSchema() as { $defs: Record<string, Record<string, unknown>> };
    this.jsonSchemaDefs = bundle.$defs;
  }

  private tick(): string {
    this.nowMs += 1000;
    return new Date(this.nowMs).toISOString();
  }

  private nextId(prefix: string): string {
    return `${prefix}_${this.seq++}`;
  }

  private canSee(principal: Principal, stored: StoredAgent): boolean {
    if (principal.kind === "person" || principal.kind === "local") return true;
    return stored.ownerPrincipal === principal.id;
  }

  private findVisible(principal: Principal, agentId: string): StoredAgent | null {
    const stored = this.agents.get(agentId);
    if (!stored || !this.canSee(principal, stored)) return null;
    return stored;
  }

  private appendHistory(stored: StoredAgent, item: Omit<HistoryItem, "id" | "at">): HistoryItem {
    const at = this.tick();
    const full: HistoryItem = {
      id: this.nextId("m"),
      at,
      ...item,
    };
    stored.history.push(full);
    stored.agent.lastActivityAt = at;
    stored.agent.updatedAt = at;
    return full;
  }

  private settleSubmission(
    entry: StoredSubmission,
    state: SubmissionState,
    extra?: { reply?: { text: string; truncated?: boolean }; error?: { code: string; message: string } },
  ): void {
    if (isTerminalSubmissionState(entry.submission.state)) return;
    entry.submission.state = state;
    entry.submission.updatedAt = this.tick();
    if (extra?.reply) entry.submission.reply = extra.reply;
    if (extra?.error) entry.submission.error = extra.error;
    const waiters = entry.waiters.splice(0, entry.waiters.length);
    for (const wake of waiters) wake();
  }

  private startSubmissionTurn(stored: StoredAgent, entry: StoredSubmission): void {
    this.appendHistory(stored, {
      kind: "user",
      submissionId: entry.submission.id,
      text: entry.text,
    });
    entry.submission.state = "running";
    entry.submission.updatedAt = this.tick();
    stored.running = [entry];
    stored.waitingPerson = false;
    stored.agent.status = "working";
    stored.agent.updatedAt = this.tick();

    if (entry.text.includes("[hold]")) {
      return;
    }
    if (entry.text.includes("[ask]")) {
      stored.waitingPerson = true;
      stored.agent.status = "input_required";
      stored.agent.updatedAt = this.tick();
      return;
    }
    this.finishRunningTurn(stored, entry.text.includes("[fail]") ? "failed" : "completed");
  }

  private finishRunningTurn(
    stored: StoredAgent,
    outcome: "completed" | "failed" | "cancelled",
  ): void {
    const active = stored.running.splice(0, stored.running.length);
    stored.waitingPerson = false;
    if (active.length === 0) return;

    if (outcome === "completed") {
      const combinedText = active.map((s) => s.text).join(" + ");
      if (active.some((s) => s.text.includes("[tool]"))) {
        const callId = this.nextId("c");
        this.appendHistory(stored, {
          kind: "tool_call",
          tool: { callId, name: "echo_tool", input: { text: combinedText } },
        });
        this.appendHistory(stored, {
          kind: "tool_result",
          tool: { callId, name: "echo_tool", output: `ok:${combinedText}`, isError: false },
        });
      }
      const replyText = `echo: ${combinedText}`;
      this.appendHistory(stored, { kind: "assistant", text: replyText });
      for (const s of active) {
        this.settleSubmission(s, "completed", { reply: { text: replyText } });
      }
    } else if (outcome === "failed") {
      this.appendHistory(stored, { kind: "notice", text: "turn failed" });
      for (const s of active) {
        this.settleSubmission(s, "failed", {
          error: { code: "turnFailed", message: "simulated turn failure" },
        });
      }
    } else {
      for (const s of active) {
        this.settleSubmission(s, "cancelled");
      }
    }

    if (stored.agent.status === "archived") return;

    const next = stored.queue.shift();
    if (next) {
      this.startSubmissionTurn(stored, next);
    } else {
      stored.agent.status = "idle";
      stored.agent.updatedAt = this.tick();
    }
  }

  async handleRequest(
    principal: Principal,
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<unknown> {
    if (method === "server/discover" || method === "initialize") {
      const isNew = method === "server/discover";
      const extensions = {
        [EXTENSION_ID]: this.settings,
        [TASKS_EXTENSION_ID]: {},
      };
      return {
        protocolVersion: isNew ? "2026-07-28" : "2025-06-18",
        serverInfo: { name: "fake-managed-agents", version: "0.1.0" },
        capabilities: {
          tools: {},
          ...(isNew ? { extensions } : { experimental: extensions }),
        },
      };
    }

    if (method === "notifications/initialized") {
      return {};
    }

    if (method === "tools/list") {
      return {
        tools: [...CORE_TOOL_NAMES, ...(this.settings.sessions === true ? SESSION_TOOL_NAMES : [])].map((name) => ({
          name,
          description: `Managed agents tool: ${name}`,
          inputSchema: this.jsonSchemaDefs[`${name}.input`],
          outputSchema: this.jsonSchemaDefs[`${name}.output`],
        })),
      };
    }

    if (method === "tasks/get") {
      const taskId = String(params.taskId ?? "");
      const task = this.tasks.get(taskId);
      if (!task) {
        throw Object.assign(new Error("unknown task"), { code: -32602 });
      }
      const entry = this.submissionsById.get(task.submissionId);
      if (!entry) {
        throw Object.assign(new Error("unknown submission"), { code: -32602 });
      }
      if (isTerminalSubmissionState(entry.submission.state)) {
        return {
          resultType: "complete",
          taskId,
          status: "completed",
          result: toolOk({ submission: { ...entry.submission } }),
        };
      }
      return {
        resultType: "task",
        taskId,
        status: "working",
        createdAt: task.createdAt,
        lastUpdatedAt: entry.submission.updatedAt,
      };
    }

    if (method === "tasks/cancel") {
      const taskId = String(params.taskId ?? "");
      const task = this.tasks.get(taskId);
      if (!task) {
        throw Object.assign(new Error("unknown task"), { code: -32602 });
      }
      const entry = this.submissionsById.get(task.submissionId);
      if (entry) {
        await this.callCancel(principal, {
          agentId: entry.submission.agentId,
          submissionId: entry.submission.id,
        });
      }
      return this.handleRequest(principal, "tasks/get", { taskId });
    }

    // Test-only control methods for deterministic conformance runs (never exposed in tools/list).
    if (method === "_test/completeTurn") {
      const stored = this.agents.get(String(params.agentId ?? ""));
      if (!stored) return { ok: false };
      if (stored.waitingPerson) return { ok: false, reason: "waiting_person" };
      this.finishRunningTurn(stored, "completed");
      return { ok: true };
    }

    if (method === "_test/answerPerson") {
      const stored = this.agents.get(String(params.agentId ?? ""));
      if (!stored || !stored.waitingPerson) return { ok: false };
      if (principal.kind !== "person") {
        return { ok: false, reason: "forbidden" };
      }
      stored.waitingPerson = false;
      stored.agent.status = "working";
      stored.agent.updatedAt = this.tick();
      if (params.complete !== false) {
        this.finishRunningTurn(stored, "completed");
      }
      return { ok: true };
    }

    if (method === "tools/call") {
      const name = String(params.name ?? "");
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      const wantTask = Boolean(params.task);
      return await this.callTool(principal, name, args, wantTask);
    }

    throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
  }

  private async callTool(
    principal: Principal,
    name: string,
    args: Record<string, unknown>,
    wantTask: boolean,
  ): Promise<unknown> {
    if (!(name in TOOLS)) {
      throw Object.assign(new Error(`Unknown tool: ${name}`), { code: -32602 });
    }
    if (name === "agents_sessions" && this.settings.sessions !== true) {
      return toolError("unsupported", "Agent sessions are not supported");
    }
    const parsed = TOOLS[name as keyof typeof TOOLS].input.safeParse(args);
    if (!parsed.success) {
      throw Object.assign(new Error(`Invalid params: ${parsed.error.message}`), { code: -32602 });
    }

    switch (name) {
      case "agents_list":
        return this.callList(principal, parsed.data as Parameters<typeof this.callList>[1]);
      case "agents_get":
        return this.callGet(principal, parsed.data as { agentId: string });
      case "agents_sessions":
        return this.callSessions(principal, parsed.data as z.infer<typeof AgentsSessionsInputSchema>);
      case "agents_create":
        return this.callCreate(principal, parsed.data as Parameters<typeof this.callCreate>[1]);
      case "agents_update":
        return this.callUpdate(principal, parsed.data as z.infer<typeof AgentsUpdateInputSchema>);
      case "agents_prompt":
        return this.callPrompt(
          principal,
          parsed.data as Parameters<typeof this.callPrompt>[1],
          wantTask,
        );
      case "agents_submission":
        return await this.callSubmission(
          principal,
          parsed.data as { agentId: string; submissionId: string; waitMs?: number },
        );
      case "agents_history":
        return this.callHistory(principal, parsed.data as Parameters<typeof this.callHistory>[1]);
      case "agents_cancel":
        return this.callCancel(
          principal,
          parsed.data as { agentId: string; submissionId?: string },
        );
      case "agents_delete":
        return this.callDelete(
          principal,
          parsed.data as { agentId: string; mode: "archive" | "erase" },
        );
      default:
        throw Object.assign(new Error(`Unknown tool: ${name}`), { code: -32602 });
    }
  }

  private callList(
    principal: Principal,
    input: { status?: Agent["status"][]; limit?: number; cursor?: string },
  ) {
    const allowedStatuses = input.status
      ? new Set(input.status)
      : new Set(["starting", "idle", "working", "input_required", "unavailable"]);
    const limit = input.limit ?? LIMITS.listLimitDefault;
    const all = [...this.agents.values()]
      .filter((s) => this.canSee(principal, s) && allowedStatuses.has(s.agent.status))
      .sort((a, b) => {
        const aTime = a.agent.lastActivityAt ?? a.agent.updatedAt;
        const bTime = b.agent.lastActivityAt ?? b.agent.updatedAt;
        return bTime.localeCompare(aTime) || b.agent.id.localeCompare(a.agent.id);
      });
    const offset = input.cursor ? Number.parseInt(input.cursor, 10) : 0;
    const slice = all.slice(offset, offset + limit);
    const nextCursor = offset + limit < all.length ? String(offset + limit) : undefined;
    return toolOk({
      agents: slice.map((s) => ({ ...s.agent })),
      ...(nextCursor ? { nextCursor } : {}),
    });
  }

  private callGet(principal: Principal, input: { agentId: string }) {
    const stored = this.findVisible(principal, input.agentId);
    if (!stored) return toolError("unknownAgent", "No such agent.");
    return toolOk({ agent: { ...stored.agent } });
  }

  private callSessions(principal: Principal, input: z.infer<typeof AgentsSessionsInputSchema>) {
    const stored = this.findVisible(principal, input.agentId);
    if (!stored) return toolError("unknownAgent", "No such agent.");
    // This fake owns one transcript per agent; attachment and branching are not implemented.
    if (input.cursor !== undefined) {
      throw Object.assign(new Error("Invalid sessions cursor"), { code: -32602 });
    }
    const { agent } = stored;
    return toolOk({
      agentId: agent.id,
      currentSessionId: agent.sessionId,
      sessions: [{ id: agent.sessionId!, role: "current", createdAt: agent.createdAt, updatedAt: stored.history.at(-1)?.at ?? agent.createdAt }],
    });
  }

  private callUpdate(principal: Principal, input: z.infer<typeof AgentsUpdateInputSchema>) {
    const stored = this.findVisible(principal, input.agentId);
    if (!stored) return toolError("unknownAgent", "No such agent.");

    if (input.name !== undefined) stored.agent.name = input.name;
    for (const field of ["purpose", "statusText"] as const) {
      if (input[field] === null) delete stored.agent[field];
      else if (input[field] !== undefined) stored.agent[field] = input[field];
    }
    stored.agent.updatedAt = this.tick();
    return toolOk({ agent: { ...stored.agent } });
  }

  private callCreate(
    principal: Principal,
    input: {
      idempotencyKey: string;
      harness: string;
      sessionId?: string;
      name?: string;
      purpose?: string;
      statusText?: string;
      model?: string;
      instructions?: string;
      workspace?: string;
    },
  ) {
    if (input.sessionId !== undefined) {
      return toolError("unsupported", "Attaching an existing session is not supported");
    }
    const harness = this.settings.harnesses.find((h) => h.id === input.harness);
    if (!harness) {
      return toolError("unsupported", `Unsupported harness: ${input.harness}`);
    }
    if (input.model !== undefined && harness.models && !harness.models.includes(input.model)) {
      return toolError("unsupported", `Unsupported model: ${input.model}`);
    }
    if (input.instructions !== undefined && !harness.instructions) {
      return toolError("unsupported", `Harness ${input.harness} does not support instructions`);
    }
    if (input.workspace !== undefined && (this.settings.workspaces ?? "none") === "none") {
      return toolError("unsupported", "Workspaces are not supported");
    }

    // §10.2: Attenuation for agent principals.
    if (principal.kind === "agent") {
      if (principal.allowedHarnesses && !principal.allowedHarnesses.includes(input.harness)) {
        return toolError("forbidden", "Child agent cannot use a harness its creator lacks");
      }
      if (principal.workspace && input.workspace) {
        const parentPrefix = principal.workspace.endsWith("/")
          ? principal.workspace
          : `${principal.workspace}/`;
        if (input.workspace !== principal.workspace && !input.workspace.startsWith(parentPrefix)) {
          return toolError("forbidden", "Child agent workspace must stay inside creator workspace");
        }
      }
    }

    const ledgerKey = `${principal.id}:${input.idempotencyKey}`;
    const fingerprint = stableHash({
      harness: input.harness,
      name: input.name ?? null,
      purpose: input.purpose ?? null,
      statusText: input.statusText ?? null,
      model: input.model ?? null,
      instructions: input.instructions ?? null,
      workspace: input.workspace ?? null,
    });
    const existing = this.createLedger.get(ledgerKey);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        return toolError("idempotencyConflict", "idempotencyKey used with different parameters");
      }
      const existingAgent = this.agents.get(existing.agentId);
      if (existingAgent) {
        return toolOk({ agent: { ...existingAgent.agent }, created: false });
      }
      return toolError("unknownAgent", "Agent was erased");
    }

    const now = this.tick();
    const id = this.nextId("agt");
    const agent: Agent = {
      id,
      ...(this.settings.sessions === true ? { sessionId: this.nextId("ses") } : {}),
      name: input.name ?? id,
      ...(input.purpose !== undefined ? { purpose: input.purpose } : {}),
      ...(input.statusText !== undefined ? { statusText: input.statusText } : {}),
      harness: input.harness,
      ...(input.model !== undefined ? { model: input.model } : {}),
      status: "idle",
      ...(input.workspace !== undefined ? { workspace: input.workspace } : {}),
      createdAt: now,
      updatedAt: now,
    };
    this.agents.set(id, {
      agent,
      ownerPrincipal: principal.id,
      history: [],
      queue: [],
      running: [],
      waitingPerson: false,
    });
    this.createLedger.set(ledgerKey, { agentId: id, fingerprint });
    return toolOk({ agent: { ...agent }, created: true });
  }

  private callPrompt(
    principal: Principal,
    input: { agentId: string; requestId: string; text: string; delivery?: Delivery },
    wantTask: boolean,
  ) {
    const stored = this.findVisible(principal, input.agentId);
    if (!stored) return toolError("unknownAgent", "No such agent.");

    const delivery: Delivery = input.delivery ?? "followUp";
    const harness = this.settings.harnesses.find((h) => h.id === stored.agent.harness)!;
    if (!harness.deliveries.includes(delivery)) {
      return toolError("unsupported", `Delivery ${delivery} is not supported for ${harness.id}`);
    }

    const ledgerKey = `${principal.id}:${input.agentId}:${input.requestId}`;
    const fingerprint = stableHash({ text: input.text, delivery });
    const existing = this.promptLedger.get(ledgerKey);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        return toolError("idempotencyConflict", "requestId used with different text or delivery");
      }
      return toolOk({ submission: { ...existing.submission }, duplicate: true });
    }

    if (stored.agent.status === "archived") {
      return toolError("archived", "Agent is archived.");
    }
    if (stored.agent.status === "starting" || stored.agent.status === "unavailable") {
      return toolError("agentUnavailable", "Agent is not available right now.");
    }

    const isBusy = stored.running.length > 0;
    // §5.4: refused submissions are NEVER recorded.
    if (isBusy && delivery === "turn") {
      return toolError("busy", "Agent is already running a turn.");
    }
    if (isBusy && delivery === "followUp" && stored.queue.length >= LIMITS.maxQueueCapacity) {
      return toolError("busy", "Agent queue is full.");
    }

    const now = this.tick();
    const submission: Submission = {
      id: this.nextId("sub"),
      agentId: input.agentId,
      requestId: input.requestId,
      delivery,
      state: "queued",
      createdAt: now,
      updatedAt: now,
    };
    const entry: StoredSubmission = {
      submission,
      fingerprint,
      text: input.text,
      waiters: [],
    };
    // §7.2: record durably before delivering to the agent.
    this.promptLedger.set(ledgerKey, entry);
    this.submissionsById.set(submission.id, entry);

    if (!isBusy) {
      this.startSubmissionTurn(stored, entry);
    } else if (delivery === "followUp") {
      stored.queue.push(entry);
    } else if (delivery === "steer") {
      // §10.4: steering while waiting_person MUST NOT answer the person's question.
      this.appendHistory(stored, {
        kind: "user",
        submissionId: entry.submission.id,
        text: entry.text,
      });
      entry.submission.state = "running";
      entry.submission.updatedAt = this.tick();
      stored.running.push(entry);
    } else if (delivery === "interrupt") {
      const prev = stored.running.splice(0, stored.running.length);
      stored.waitingPerson = false;
      for (const s of prev) {
        this.settleSubmission(s, "cancelled");
      }
      // Runs immediately, ahead of queued followUps.
      this.startSubmissionTurn(stored, entry);
    }

    if (wantTask) {
      const taskId = submission.id;
      const createdAt = submission.createdAt;
      this.tasks.set(taskId, { submissionId: submission.id, createdAt });
      return {
        resultType: "task",
        taskId,
        status: isTerminalSubmissionState(entry.submission.state) ? "completed" : "working",
        createdAt,
        lastUpdatedAt: entry.submission.updatedAt,
        ttlMs: LIMITS.idempotencyRetentionMs,
        pollIntervalMs: 50,
      };
    }

    return toolOk({ submission: { ...entry.submission } });
  }

  private async callSubmission(
    principal: Principal,
    input: { agentId: string; submissionId: string; waitMs?: number },
  ) {
    const stored = this.findVisible(principal, input.agentId);
    if (!stored) return toolError("unknownAgent", "No such agent.");
    const entry = this.submissionsById.get(input.submissionId);
    if (!entry || entry.submission.agentId !== input.agentId) {
      return toolError("unknownSubmission", "No such submission.");
    }
    const waitMs = input.waitMs ?? 0;
    if (waitMs > 0 && !isTerminalSubmissionState(entry.submission.state)) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          const idx = entry.waiters.indexOf(onWake);
          if (idx >= 0) entry.waiters.splice(idx, 1);
          resolve();
        }, waitMs);
        const onWake = () => {
          clearTimeout(timer);
          resolve();
        };
        entry.waiters.push(onWake);
      });
    }
    return toolOk({ submission: { ...entry.submission } });
  }

  private callHistory(
    principal: Principal,
    input: {
      agentId: string;
      from?: "start" | "end";
      cursor?: string;
      limit?: number;
      format?: string;
    },
  ) {
    const stored = this.findVisible(principal, input.agentId);
    if (!stored) return toolError("unknownAgent", "No such agent.");
    const format = input.format ?? "messages";
    if (!this.settings.history.includes(format)) {
      return toolError("unsupported", `Unsupported history format: ${format}`);
    }
    const limit = input.limit ?? LIMITS.historyLimitDefault;
    const total = stored.history.length;

    let direction: "start" | "end" = input.from ?? "end";
    let anchor: number;
    if (input.cursor) {
      const [dir, rawIndex] = input.cursor.split(":");
      if ((dir !== "start" && dir !== "end") || !/^\d+$/.test(rawIndex ?? "")) {
        throw Object.assign(new Error("Invalid cursor"), { code: -32602 });
      }
      direction = dir;
      anchor = Number.parseInt(rawIndex, 10);
    } else {
      anchor = direction === "start" ? 0 : total;
    }

    if (direction === "start") {
      const start = Math.min(anchor, total);
      const end = Math.min(start + limit, total);
      const items = stored.history.slice(start, end);
      const nextCursor = end < total ? `start:${end}` : undefined;
      return toolOk({ items, ...(nextCursor ? { nextCursor } : {}) });
    } else {
      const end = Math.min(anchor, total);
      const start = Math.max(0, end - limit);
      const items = stored.history.slice(start, end);
      const nextCursor = start > 0 ? `end:${start}` : undefined;
      return toolOk({ items, ...(nextCursor ? { nextCursor } : {}) });
    }
  }

  private callCancel(principal: Principal, input: { agentId: string; submissionId?: string }) {
    const stored = this.findVisible(principal, input.agentId);
    if (!stored) return toolError("unknownAgent", "No such agent.");

    if (input.submissionId === undefined) {
      if (stored.running.length === 0) {
        return toolOk({ stopped: false });
      }
      this.finishRunningTurn(stored, "cancelled");
      return toolOk({ stopped: true });
    }

    const entry = this.submissionsById.get(input.submissionId);
    if (!entry || entry.submission.agentId !== input.agentId) {
      return toolError("unknownSubmission", "No such submission.");
    }

    if (isTerminalSubmissionState(entry.submission.state)) {
      // §5.7: NEVER stop another turn when naming a finished submission.
      return toolOk({ stopped: false, submission: { ...entry.submission } });
    }

    const qIdx = stored.queue.indexOf(entry);
    if (qIdx >= 0) {
      stored.queue.splice(qIdx, 1);
      this.settleSubmission(entry, "cancelled");
      return toolOk({ stopped: true, submission: { ...entry.submission } });
    }

    if (stored.running.includes(entry)) {
      this.finishRunningTurn(stored, "cancelled");
      return toolOk({ stopped: true, submission: { ...entry.submission } });
    }

    return toolOk({ stopped: false, submission: { ...entry.submission } });
  }

  private callDelete(
    principal: Principal,
    input: { agentId: string; mode: "archive" | "erase" },
  ) {
    if (!this.settings.delete.includes(input.mode)) {
      return toolError("unsupported", `Delete mode ${input.mode} is not supported`);
    }
    const stored = this.findVisible(principal, input.agentId);
    if (!stored) {
      if (
        input.mode === "erase" &&
        this.erasedByPrincipal.has(`${principal.id}:${input.agentId}`)
      ) {
        return toolOk({});
      }
      return toolError("unknownAgent", "No such agent.");
    }

    if (stored.agent.status !== "archived") {
      stored.agent.status = "archived";
      stored.agent.updatedAt = this.tick();
      const queued = stored.queue.splice(0, stored.queue.length);
      for (const s of queued) {
        this.settleSubmission(s, "dropped");
      }
      if (stored.running.length > 0) {
        this.finishRunningTurn(stored, "cancelled");
      }
    }

    if (input.mode === "erase") {
      this.agents.delete(input.agentId);
      this.erasedByPrincipal.add(`${principal.id}:${input.agentId}`);
      return toolOk({});
    }

    return toolOk({ agent: { ...stored.agent } });
  }
}

export function serveStdio(server: FakeManagedAgentsServer, principal: Principal): void {
  const rl = createInterface({ input: process.stdin });
  rl.on("line", async (line) => {
    if (!line.trim()) return;
    let req: { id?: unknown; method: string; params?: Record<string, unknown> };
    try {
      req = JSON.parse(line);
    } catch {
      return;
    }
    if (req.id === undefined) {
      await server.handleRequest(principal, req.method, req.params ?? {}).catch(() => {});
      return;
    }
    try {
      const result = await server.handleRequest(principal, req.method, req.params ?? {});
      process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result })}\n`);
    } catch (err) {
      const e = err as Error & { code?: number };
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: req.id,
          error: { code: e.code ?? -32603, message: e.message },
        })}\n`,
      );
    }
  });
}

function principalFromHeaders(headers: IncomingMessage["headers"]): Principal {
  const id = String(headers["x-principal-id"] ?? "local-user");
  const rawKind = String(headers["x-principal-kind"] ?? "local");
  const kind: Principal["kind"] =
    rawKind === "person" || rawKind === "agent" ? rawKind : "local";
  const workspace =
    typeof headers["x-principal-workspace"] === "string"
      ? headers["x-principal-workspace"]
      : undefined;
  const allowedHarnesses =
    typeof headers["x-principal-harnesses"] === "string"
      ? headers["x-principal-harnesses"].split(",").filter(Boolean)
      : undefined;
  return { id, kind, workspace, allowedHarnesses };
}

export async function startHttpServer(
  server: FakeManagedAgentsServer,
  port = 0,
): Promise<{ httpServer: Server; url: string; close: () => Promise<void> }> {
  const httpServer = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", async () => {
      const principal = principalFromHeaders(req.headers);
      let body: { id?: unknown; method: string; params?: Record<string, unknown> };
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }));
        return;
      }
      try {
        const result = await server.handleRequest(principal, body.method, body.params ?? {});
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? null, result }));
      } catch (err) {
        const e = err as Error & { code?: number };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id ?? null,
            error: { code: e.code ?? -32603, message: e.message },
          }),
        );
      }
    });
  });

  await new Promise<void>((resolve) => httpServer.listen(port, "127.0.0.1", () => resolve()));
  const address = httpServer.address();
  if (!address || typeof address === "string") {
    throw new Error("failed to bind HTTP server");
  }
  const url = `http://127.0.0.1:${address.port}/mcp`;
  return {
    httpServer,
    url,
    close: () =>
      new Promise<void>((resolve, reject) =>
        httpServer.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const server = new FakeManagedAgentsServer();
  if (args.includes("--http")) {
    const idx = args.indexOf("--http");
    const port = Number.parseInt(args[idx + 1] ?? "0", 10);
    const { url } = await startHttpServer(server, port);
    console.error(`fake-managed-agents listening on ${url}`);
  } else {
    const principal: Principal = {
      id: process.env.PRINCIPAL_ID ?? "local-user",
      kind: (process.env.PRINCIPAL_KIND as Principal["kind"]) ?? "local",
      workspace: process.env.PRINCIPAL_WORKSPACE,
      allowedHarnesses: process.env.PRINCIPAL_HARNESSES?.split(",").filter(Boolean),
    };
    serveStdio(server, principal);
  }
}

if (isMain) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
