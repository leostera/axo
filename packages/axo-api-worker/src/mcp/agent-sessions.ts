import type { BranchSnapshot } from "@axo/protocol";
import { z } from "zod";
import {
  AgentsSessionsInputSchema, type AgentSessionLink,
} from "../../../../mcp/managed-agents/schema/draft/schema";
import type { HostCommandOutcome } from "../cloud-contracts/session";

type Host = { hostId: string; name: string; online: boolean };
type RecordValue = Record<string, unknown>;
export type AgentSessionsBridge = {
  host: Host;
  hosts: readonly Host[];
  access: "all" | "owned";
  branchList: (ref: { hostId: string; sessionId: string }) => Promise<BranchSnapshot>;
  callHost: (hostId: string, name: string, args: RecordValue) => Promise<HostCommandOutcome>;
};
const record = (value: unknown): value is RecordValue => value !== null && typeof value === "object" && !Array.isArray(value);
const cursorSchema = z.strictObject({ v: z.literal(1), agentId: z.string(), currentSessionId: z.string(), after: z.string() });
const timestamp = (value: unknown): string | undefined =>
  typeof value === "string" && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : undefined;
function payload(outcome: HostCommandOutcome): RecordValue | undefined {
  if (!("result" in outcome) || !record(outcome.result) || !record(outcome.result.response)) return;
  const result = outcome.result.response.result;
  if (record(result) && result.isError !== true && record(result.structuredContent)) return result.structuredContent;
}
function error(code: string, message: string, retry = "never") {
  const data = { error: { code, message, retry } };
  return { isError: true, structuredContent: data, content: [{ type: "text", text: JSON.stringify(data) }] };
}

/** Topology comes from the account index; visibility always comes from the same principal as agents_get. */
export async function agentSessions(bridge: AgentSessionsBridge, args: RecordValue) {
  const parsed = AgentsSessionsInputSchema.safeParse(args);
  if (!parsed.success) return error("unsupported", parsed.error.message);
  const { agentId, limit = 50, cursor } = parsed.data;
  const { host, hosts } = bridge;
  const qualify = (host: Host, id: string) => `${host.name}:${id}`;
  const read = async (target: Host, id: string): Promise<RecordValue | undefined> => {
    const data = payload(await bridge.callHost(target.hostId, "agents_get", { agentId: id }));
    return data && record(data.agent) ? data.agent : undefined;
  };
  const source = await bridge.callHost(host.hostId, "agents_get", { agentId });
  const data = payload(source);
  if (!data || !record(data.agent)) {
    // Preserve host auth/ownership errors instead of turning inaccessible agents into empty families.
    if ("result" in source && record(source.result) && record(source.result.response) && record(source.result.response.result))
      return source.result.response.result;
    return error("agentUnavailable", "Could not read the agent.", "safe");
  }
  const agent = data.agent;
  const currentId = typeof agent.sessionId === "string" ? agent.sessionId : agentId;
  const currentSessionId = qualify(host, currentId);
  let after: string | undefined;
  if (cursor !== undefined) {
    try {
      const page = cursorSchema.parse(JSON.parse(atob(cursor)));
      if (page.agentId !== qualify(host, agentId) || page.currentSessionId !== currentSessionId) throw new Error("Cursor scope changed");
      after = page.after;
    } catch { return error("unsupported", "Invalid agents_sessions cursor for this agent."); }
  }
  const snapshot = await bridge.branchList({ hostId: host.hostId, sessionId: currentId }).catch(() => null);
  if (!snapshot) return error("internal", "Session directory unavailable.", "safe");
  const candidates = await Promise.all(snapshot.entries.map(async entry => {
    const target = hosts.find(row => row.hostId === entry.hostId);
    if (!target) return; // Revoked hosts never escape the account directory.
    const id = qualify(target, entry.sessionId);
    const details = id === currentSessionId ? agent : await read(target, entry.sessionId);
    if (!details && bridge.access !== "all") return;
    const parentHost = entry.parent && hosts.find(row => row.hostId === entry.parent!.hostId);
    const link: AgentSessionLink = {
      id,
      role: id === currentSessionId ? "current" : entry.version ? "previous" : details?.status === "archived" ? "archived" : "branch",
      ...(parentHost && entry.parent ? { parentSessionId: qualify(parentHost, entry.parent.sessionId) } : {}),
      ...(timestamp(details?.createdAt) ? { createdAt: timestamp(details?.createdAt) }
        : entry.createdAt > 0 ? { createdAt: new Date(entry.createdAt * 1000).toISOString() } : {}),
      ...(timestamp(details?.updatedAt) ? { updatedAt: timestamp(details?.updatedAt) } : {}),
    };
    return link;
  }));
  const links = new Map<string, AgentSessionLink>();
  links.set(currentSessionId, { id: currentSessionId, role: "current",
    ...(timestamp(agent.createdAt) ? { createdAt: timestamp(agent.createdAt) } : {}),
    ...(timestamp(agent.updatedAt) ? { updatedAt: timestamp(agent.updatedAt) } : {}) });
  for (const link of candidates) if (link) links.set(link.id, link);
  // An authorized child is not evidence that its parent is visible to an owned-only client.
  for (const link of links.values()) if (link.parentSessionId && !links.has(link.parentSessionId)) delete link.parentSessionId;
  const key = (link: AgentSessionLink) => `${link.role === "current" ? "0" : "1"}:${link.id}`;
  const sorted = [...links.values()].sort((a, b) => key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0)
    .filter(link => after === undefined || key(link) > after);
  const sessions = sorted.slice(0, limit);
  const last = sessions.at(-1);
  const result = { agentId, currentSessionId, sessions,
    ...(last && sorted.length > limit ? { nextCursor: btoa(JSON.stringify({ v: 1, agentId: qualify(host, agentId), currentSessionId, after: key(last) })) } : {}) };
  return { structuredContent: result, content: [{ type: "text", text: JSON.stringify(result) }] };
}

export const agentSessionsTool = {
  name: "agents_sessions",
  description: "Discover the current and all known branch, previous, and archived sessions linked to an agent. Session IDs can be passed directly to sessions_* tools.",
  inputSchema: {
    type: "object", additionalProperties: false, required: ["agentId"], properties: {
      agentId: { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9_.:-]+$" },
      limit: { type: "integer", minimum: 1, maximum: 100, default: 50 }, cursor: { type: "string", minLength: 1 },
    },
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
};
