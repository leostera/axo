import {
  branchRequestSchema, expandedSkill, hostV1Methods, hostV1Results,
  type BranchEntry, type BranchMutation, type BranchRequest, type BranchSnapshot, type ClientRecord, type ClientSession,
  type HostMethodParams, type SessionSnapshot,
} from "@axo/protocol";
import { sha256 } from "./auth/crypto";
import { activeBranch, sameSession, type BranchDirectory } from "./branch-store";
import type { HostCommandOutcome } from "./host-do";

const method = "axo.remote.session.branch";
export type BranchCall = HostMethodParams<typeof method>;
type Directory = BranchDirectory & {
  clientHosts(): Promise<Array<{ hostId: string; hostGeneration: string }>>;
};
export type BranchHost = {
  directory(): Directory;
  session(id: string): ClientSession | undefined;
  read(id: string, epoch: number, cursor: number): Promise<ClientRecord | undefined>;
  peerHash?(id: string, epoch: number, cursor: number, canonicalHash: string): Promise<string | undefined>;
  idle(id: string): boolean;
  copy(call: BranchCall): Promise<HostCommandOutcome>;
  changed(entries: BranchEntry[]): void;
  save(id: string, requestId: string, child: SessionSnapshot, edit?: { text: string; skill?: string }): boolean;
};
const refused = (message: string, code = -32009) => ({ error: { code, message } });
const stale = refused("The conversation changed. Refresh it and choose the message again.");
const busy = refused("Finish the active turn, answer requests and clear queued messages before changing history.");

function entry(source: ClientSession): BranchEntry {
  const { hostId, sessionId, metadata } = source;
  return { hostId, sessionId, branchId: sessionId, name: metadata.name ?? "Session", createdAt: metadata.createdAt ?? 0 };
}

function canSelect(record: ClientRecord, request: BranchMutation) {
  const { op } = request;
  if (op === "restore") return true;
  let raw;
  try { raw = JSON.parse(record.line); } catch { return false; }
  if (raw?.type !== "message") return false;
  const message = raw.message;
  if (op === "edit") {
    if (message?.role !== "user") return false;
    const content = message.content;
    const text = typeof content === "string" ? content
      : Array.isArray(content) && content.every(block => block?.type === "text" && typeof block.text === "string")
        ? content.map(block => block.text).join("\n") : null;
    if (text === null || /^\[Attached (file|image): .* axo-asset:sha256:[0-9a-f]{64}\]$/mu.test(text)) return false;
    return !request.skill || expandedSkill(text)?.name === request.skill;
  }
  return message?.role === "assistant" || message?.role === "user";
}

/** Reads one anchored record, never a rendered message index. The destination rechecks
 * against the authoritative native log before writing anything. */
export class SessionBranches {
  private readonly replacing = new Set<string>();
  private readonly saved = new Set<string>();
  private loaded = false;

  constructor(private readonly sql: SqlStorage, private readonly host: BranchHost) {}

  private ensureLoaded() {
    if (this.loaded) return;
    this.loaded = true;
    for (const row of this.sql.exec<{ session_id: string }>("SELECT session_id FROM branch_versions")) this.saved.add(row.session_id);
  }

  archived(id: string) {
    this.ensureLoaded();
    return this.saved.has(id);
  }
  blocked(id: string) { return this.archived(id) || this.replacing.has(id); }

  private remember(id: string) {
    this.ensureLoaded();
    if (this.saved.has(id)) return;
    this.sql.exec("INSERT OR IGNORE INTO branch_versions(session_id) VALUES (?)", id);
    this.saved.add(id);
  }

  private recover(snapshot: BranchSnapshot, hostId: string) {
    this.ensureLoaded();
    for (const row of snapshot.entries)
      if (row.hostId === hostId && row.version && !this.saved.has(row.sessionId)) this.remember(row.sessionId);
  }

  async request(value: BranchRequest): Promise<HostCommandOutcome> {
    const parsed = branchRequestSchema.safeParse(value);
    if (!parsed.success) return refused("Invalid branch request", -32602);
    const request = parsed.data;
    const source = this.host.session(request.sessionId);
    if (!source || !sameSession(source, request)) return refused("Unknown session", -32602);
    const directory = this.host.directory();
    if (request.op === "list") {
      const snapshot = await directory.branchList({ hostId: source.hostId, sessionId: source.sessionId });
      this.recover(snapshot, source.hostId);
      return { result: snapshot };
    }
    const intent = {
      source: entry(source), revision: request.revision, op: request.op, requestId: request.requestId,
      digest: await sha256(JSON.stringify(request)),
    };
    const claim = await directory.branchClaim(intent);
    if (claim.kind === "busy") return refused("Another branch change is in progress.");
    if (claim.kind === "conflict") return stale;
    this.recover(claim.snapshot, source.hostId);
    if (claim.kind === "replay") return { result: claim.snapshot };
    const { entries } = claim.snapshot;
    const selected = entries.find(item => sameSession(item, source));
    const current = activeBranch(entries, source);
    let locked: string | undefined;
    let committed = false;
    try {
      if (!selected || !current || (request.op !== "fork" && Boolean(selected.version) !== (request.op === "restore"))) return stale;
      const active = this.host.session(current.sessionId);
      if (!active || active.hostId !== source.hostId || !active.epoch || !active.head) return stale;
      const replacing = request.op !== "fork";
      if (replacing) {
        if (this.blocked(active.sessionId) || !this.host.idle(active.sessionId)) return busy;
        locked = active.sessionId;
        this.replacing.add(locked);
      }
      const tip = selected.saved;
      const head = tip?.cursor ?? request.head;
      if (source.epoch !== request.epoch || (tip && tip.epoch !== source.epoch) || head > source.head
        || (replacing && !tip && request.head !== source.head)) return stale;
      const at = request.op === "restore" ? tip : request.at;
      if (!at || at.cursor > head) return stale;
      const anchor = await this.host.read(source.sessionId, request.epoch, at.cursor);
      if (!anchor || anchor.hash !== at.hash || !canSelect(anchor, request)) return stale;
      const saved = replacing ? await this.host.read(active.sessionId, active.epoch, active.head) : undefined;
      if (replacing && !saved) return stale;

      const destination = (request.op === "fork" && request.destinationHostId) || source.hostId;
      const hosts = await directory.clientHosts();
      const target = hosts.find(row => row.hostId === destination);
      if (!target || !hosts.some(row => row.hostId === source.hostId)) return refused("Computer is no longer paired", -32602);
      const unchanged = () => {
        const live = this.host.session(active.sessionId);
        return live && live.epoch === active.epoch && live.head === active.head && this.host.idle(active.sessionId);
      };
      if (replacing && !unchanged()) return stale;
      const name = request.op === "fork" ? request.name : active.metadata.name?.trim() || undefined;
      const copyHash = destination !== source.hostId && this.host.peerHash
        ? await this.host.peerHash(source.sessionId, request.epoch, at.cursor, at.hash)
        : at.hash;
      if (!copyHash) return stale;
      const params = hostV1Methods[method].parse({
        target: { hostId: destination, hostGeneration: target.hostGeneration },
        sourceHostId: source.hostId, sessionId: source.sessionId, epoch: request.epoch, head,
        requestId: request.requestId, cursor: at.cursor, hash: copyHash, before: request.op === "edit",
        ...(request.op === "restore" ? { whole: true } : replacing ? { expectedHead: head } : {}),
        ...(request.op === "fork" && request.folder ? { folder: request.folder } : {}),
        ...(request.op === "fork" && request.agent ? { agent: request.agent } : {}), ...(name ? { name } : {}),
      });
      const outcome = await this.host.copy(params);
      if ("error" in outcome) return outcome.error.code === -32601
        ? refused("Update Axo on the destination computer to branch at a message.", -32601) : outcome;
      const reply = hostV1Results[method].safeParse(outcome.result);
      if (!reply.success || reply.data.session.hostId !== destination || sameSession(source, reply.data.session)
        || reply.data.keep > head || (request.op === "edit" ? reply.data.keep >= at.cursor : reply.data.keep !== at.cursor))
        return refused("The computer did not confirm the selected checkpoint.", -32004);
      const { session, keep } = reply.data;
      if (replacing && !unchanged()) return refused("The original changed. The copy remains separate and no edit was sent.");
      const snapshot = await directory.branchCommit({
        ...intent, keep, child: { hostId: destination, sessionId: session.sessionId, branchId: session.sessionId,
          name: session.name ?? name ?? "Fork", createdAt: session.createdAt ?? Math.floor(Date.now() / 1000) },
        ...(saved ? { saved: { epoch: active.epoch, cursor: saved.cursor, hash: saved.hash } } : {}),
      });
      committed = true;
      if (replacing) {
        this.remember(active.sessionId);
        const queued = this.host.save(active.sessionId, request.requestId, session, request.op === "edit" ? { text: request.text, skill: request.skill } : undefined);
        if (request.op === "edit") {
          if (queued) await directory.branchDelivered(request.requestId).catch(() => {});
          else snapshot.warning = "The edit could not be queued. Check the new session before sending again.";
        }
      }
      this.host.changed(snapshot.entries);
      return { result: snapshot };
    } finally {
      if (locked) this.replacing.delete(locked);
      if (!committed) await directory.branchRelease(intent.requestId, intent.digest).catch(() => {});
    }
  }
}
