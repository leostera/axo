import { z } from "zod";
import { uuid, thinkingLevelSchema, type MessageOrigin } from "@axo/protocol";
import { CloudAgentError, type CloudAgentRuntime } from "./runtime";
import { textContent } from "./transcript";
import { readCloudHistory } from "./history";
import type { HostCommandOutcome } from "../cloud-contracts/session";
import {
  CLOUD_TIMER_CAPABILITIES,
  CloudTimerError,
  callCloudTimerTool,
  cloudTimerOwner,
  isCloudTimerToolName,
} from "./timers";

export type CloudCaller = {
  hostId?: string;
  sessionId?: string;
  ownerKey?: string;
  ownerSeesAll?: boolean;
};

const object = z.record(z.string(), z.unknown());
const idArgs = z.object({ agentId: uuid });
const sessionArgs = z.object({ sessionId: uuid });
const pageArgs = z.object({ limit: z.number().int().min(1).max(200).default(50), cursor: z.string().regex(/^cloud:\d+$/).optional() });
const errorResult = (error: unknown) => {
  if (error instanceof CloudTimerError) {
    const payload = { error: { code: error.code, message: error.message, retry: error.retry } };
    return { isError: true, content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload };
  }
  return { isError: true,
    content: [{ type: "text", text: error instanceof CloudAgentError ? error.message : "Invalid cloud tool arguments" }],
    structuredContent: { error: { code: "invalidArguments", message: error instanceof CloudAgentError ? error.message : "Invalid cloud tool arguments", retry: "never" } } };
};
const success = (value: Record<string, unknown>) => ({ content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value });

/** The virtual daemon side of the existing fleet MCP bridge; account-wide routing stays shared. */
export async function cloudMcpCall(runtime: CloudAgentRuntime, frame: unknown,
  elicit?: (args: Record<string, unknown>) => Promise<Record<string, unknown>>,
  visible: (sessionId: string) => boolean = () => true,
  origin?: MessageOrigin,
  caller?: CloudCaller): Promise<HostCommandOutcome> {
  const parsed = z.object({ jsonrpc: z.literal("2.0"), id: z.union([z.string(), z.number(), z.null()]).optional(), method: z.string(), params: object.optional() }).safeParse(frame);
  if (!parsed.success) return { error: { code: -32602, message: "Invalid MCP frame" } };
  const call = parsed.data;
  const reply = (result: unknown): HostCommandOutcome => ({ result: { response: { jsonrpc: "2.0", id: call.id ?? null, result } } });
  if (call.method === "server/discover" || call.method === "initialize") {
    const capabilities = { extensions: {
      "dev.leostera.mcp/managed-agents": { version: "2026-12-10", harnesses: [{ id: "pi", deliveries: ["turn", "steer", "followUp", "interrupt"], instructions: true }] },
      "dev.leostera.mcp/timers": CLOUD_TIMER_CAPABILITIES,
    } };
    return reply({ protocolVersion: "2025-06-18", serverInfo: { name: "axo-cloud", version: "1" }, capabilities });
  }
  if (call.method === "tasks/list") return reply({ tasks: [] });
  if (call.method !== "tools/call") return { error: { code: -32601, message: "Cloud MCP method not found" } };
  try {
    const { name, arguments: args } = z.object({ name: z.string(), arguments: object.default({}) }).parse(call.params);
    for (const key of ["agentId", "sessionId", "sourceSessionId"]) {
      if (typeof args[key] === "string" && !visible(args[key])) {
        const data = { error: { code: key === "agentId" ? "unknownAgent" : "unknownSession", message: "No such session.", retry: "never" } };
        return reply({ isError: true, structuredContent: data, content: [{ type: "text", text: JSON.stringify(data) }] });
      }
    }
    if (name === "elicitation_create" && elicit) return reply(success(await elicit(args)));
    return reply(success(await tool(runtime, name, args, visible, origin, caller)));
  } catch (error) { return reply(errorResult(error)); }
}

async function tool(runtime: CloudAgentRuntime, name: string, args: Record<string, unknown>, visible: (sessionId: string) => boolean, origin?: MessageOrigin, caller?: CloudCaller): Promise<Record<string, unknown>> {
  if (isCloudTimerToolName(name)) {
    return callCloudTimerTool(runtime.timers, name, args, cloudTimerOwner(caller));
  }
  switch (name) {
    case "agents_list":
    case "sessions_list": {
      const { limit, cursor } = pageArgs.parse(args);
      const statuses = args.status === undefined ? undefined : z.array(z.string()).min(1).parse(args.status);
      const all = runtime.list().filter(row => visible(String(row.id)) && (!statuses || statuses.includes(String(row.status))));
      const offset = cursor ? Number(cursor.replace(/^cloud:/, "")) : 0;
      if (!Number.isSafeInteger(offset) || offset < 0) throw new CloudAgentError("Invalid cloud cursor");
      const rows = all.slice(offset, offset + limit);
      return { [name === "agents_list" ? "agents" : "sessions"]: rows, ...(offset + limit < all.length ? { nextCursor: `cloud:${offset + limit}` } : {}) };
    }
    case "agents_get": {
      const { agentId } = idArgs.parse(args);
      return { agent: runtime.agent(agentId) };
    }
    case "sessions_get": {
      const { sessionId } = sessionArgs.parse(args);
      return { session: runtime.agent(sessionId) };
    }
    case "agents_create":
    case "sessions_create": {
      const input = z.object({ idempotencyKey: z.string().min(1).max(128), harness: z.string().optional(),
        name: z.string().min(1).max(80).optional(), instructions: z.string().max(128_000).optional(),
        sessionId: uuid.optional(), model: z.string().optional(), emoji: z.string().max(16).optional() }).parse(args);
      if (input.harness && input.harness !== "pi") throw new CloudAgentError("Axo Cloud supports the built-in Pi-compatible harness only");
      if (input.sessionId) return { agent: runtime.agent(input.sessionId), created: false };
      const selected = input.model ? (await runtime.models()).find(model => `${model.provider}/${model.id}` === input.model || model.id === input.model) : undefined;
      if (input.model && !selected) throw new CloudAgentError("Unknown connected cloud model");
      const prior = runtime.creation(input.idempotencyKey);
      if (prior && !visible(prior)) throw new CloudAgentError("This creation key belongs to another principal");
      const session = await runtime.create(input.name, input.instructions, input.idempotencyKey,
        JSON.stringify({ model: input.model, emoji: input.emoji, harness: input.harness ?? "pi" }));
      if (!prior) {
        if (selected) await runtime.setModel(session.sessionId, selected);
        if (input.emoji) await runtime.rename(session.sessionId, session.name ?? "Cloud session", input.emoji);
      }
      return { [name === "agents_create" ? "agent" : "session"]: runtime.agent(session.sessionId), created: !prior };
    }
    case "agents_prompt": {
      const input = idArgs.extend({ requestId: z.string().regex(/^[A-Za-z0-9_.:-]{8,128}$/), text: z.string().min(1).max(16_000),
        delivery: z.enum(["turn", "steer", "followUp", "interrupt"]).default("followUp") }).parse(args);
      await runtime.prompt(input.agentId, input.text, input.requestId, input.delivery, origin ?? { kind: "agent" });
      return { submission: runtime.submission(input.agentId, input.requestId) };
    }
    case "agents_submission": {
      const input = idArgs.extend({ submissionId: z.string() }).parse(args);
      return { submission: runtime.submission(input.agentId, input.submissionId.replace(/^sub_/, "")) };
    }
    case "agents_stop": {
      const { agentId } = idArgs.parse(args);
      return { stopped: await runtime.stop(agentId, {}, true) };
    }
    case "agents_cancel": {
      const { agentId, submissionId } = idArgs.extend({ submissionId: z.string().min(1).optional() }).parse(args);
      runtime.agent(agentId);
      if (!submissionId) return { stopped: await runtime.stop(agentId, {}, true) };
      const requestId = submissionId.replace(/^sub_/, "");
      const stopped = await runtime.stop(agentId, { commandIds: [requestId] });
      return { stopped: stopped || runtime.submission(agentId, requestId).state === "cancelled" };
    }
    case "agents_delete":
    case "sessions_delete": {
      const id = name === "agents_delete" ? idArgs.parse(args).agentId : sessionArgs.parse(args).sessionId;
      if (args.mode === "erase") throw new CloudAgentError("Cloud transcripts are immutable. Archive the session to preserve its history.");
      await runtime.close(id);
      return { deleted: true, archived: true };
    }
    case "agents_update": {
      const input = idArgs.extend({ name: z.string().min(1).max(80).optional(), emoji: z.string().min(1).max(16).optional() }).parse(args);
      await runtime.rename(input.agentId, input.name ?? String(runtime.agent(input.agentId).name), input.emoji);
      return { agent: runtime.agent(input.agentId) };
    }
    case "agents_wake": {
      const { agentId } = idArgs.parse(args);
      const agent = runtime.agent(agentId);
      if (agent.status === "archived") throw new CloudAgentError("This cloud session is archived; create a new session instead");
      return { agent, awake: true };
    }
    case "agents_models": return { models: await runtime.models() };
    case "agents_configure": {
      const input = idArgs.extend({ provider: z.string().optional(), modelId: z.string().optional(), thinkingLevel: thinkingLevelSchema.optional() }).parse(args);
      if (input.provider && !input.modelId) throw new CloudAgentError("Choose modelId when changing the provider");
      const selected = input.modelId ? (await runtime.models()).find(m => m.id === input.modelId && (!input.provider || m.provider === input.provider)) : undefined;
      if (input.modelId && !selected) throw new CloudAgentError("Unknown connected cloud model");
      await runtime.setModel(input.agentId, selected, input.thinkingLevel);
      return { agent: runtime.agent(input.agentId) };
    }
    case "agents_history": {
      const { agentId } = idArgs.parse(args);
      runtime.agent(agentId);
      return readCloudHistory(runtime.transcripts, agentId, args);
    }
    case "sessions_read": {
      const id = sessionArgs.parse(args).sessionId;
      runtime.agent(id);
      const records = await runtime.transcripts.records(id, 512);
      const from = typeof args.from === "number" ? args.from : 0;
      const limit = typeof args.limit === "number" ? Math.min(Math.max(args.limit, 1), 100) : 50;
      const selected = records.filter(record => record.cursor > from).slice(0, limit);
      if (args.format === "pi-jsonl") return { format: "pi-jsonl", text: selected.map(record => record.line).join("\n") + "\n" };
      const entries = selected.map(record => ({ ...JSON.parse(record.line), cursor: record.cursor }));
      return { entries, records: entries, cursor: selected.at(-1)?.cursor ?? from };
    }
    case "sessions_search": {
      const { query } = z.object({ query: z.string().min(1).max(1024) }).parse(args);
      const matches = [];
      for (const agent of runtime.list().filter(row => visible(String(row.id)))) {
        const records = await runtime.transcripts.records(String(agent.id), 512);
        for (const record of records) {
          const entry = JSON.parse(record.line);
          const text = textContent(entry.message?.content);
          if (text.toLowerCase().includes(query.toLowerCase())) matches.push({ sessionId: agent.id, cursor: record.cursor, text: text.slice(0, 1000) });
          if (matches.length >= 100) return { matches, truncated: true };
        }
      }
      return { matches };
    }
    default: throw new CloudAgentError(`Tool ${name} is not available on Axo Cloud. Use an online physical host for machine-local tools.`);
  }
}
