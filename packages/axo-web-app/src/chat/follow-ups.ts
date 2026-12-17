import { hostV1Methods, type Attachment } from "@axo/protocol";
import { mentionsSkill, skillPrompt } from "./skills.ts";

/** Only browser-held follow-ups are mutable. A host command is never cancelled to simulate an edit. */
export interface FollowUp {
  readonly hostId: string;
  readonly hostGeneration: string;
  readonly sessionId: string;
  readonly id: string;
  readonly text: string;
  readonly skill?: string;
  readonly attachments: readonly Attachment[];
  readonly state: "queued" | "failed" | "sending";
  readonly editing?: boolean;
  readonly delivery?: "steer" | "followUp";
}

export const maxMessageBytes = 16_000;

export function revisedFollowUp(item: FollowUp, input: string): FollowUp | null {
  const text = input.trim();
  if (!text && !item.attachments.length) return null;
  const skill = item.skill && mentionsSkill(text, item.skill) ? item.skill : undefined;
  if (new TextEncoder().encode(skill ? skillPrompt(skill, text) : text).length > maxMessageBytes) return null;
  return { ...item, text, skill, state: "queued", editing: false };
}

function valid(item: FollowUp): boolean {
  return !!item && typeof item.id === "string" && typeof item.text === "string"
    && (item.skill === undefined || typeof item.skill === "string")
    && ["queued", "failed", "sending"].includes(item.state)
    && (item.state !== "sending" || item.delivery === "steer" || item.delivery === "followUp") && Array.isArray(item.attachments)
    && hostV1Methods["axo.remote.session.prompt"].safeParse({
      target: { hostId: item.hostId, hostGeneration: item.hostGeneration },
      sessionId: item.sessionId, text: item.text, commandId: item.id,
      ...(item.attachments.length ? { attachments: item.attachments } : {}),
    }).success && !!revisedFollowUp(item, item.text);
}

/**
 * Account-scoped outbox, separate from the discardable transcript cache. Tabs re-read under a
 * Web Lock before each mutation. Keep the command ID until the host acknowledges delivery.
 */
export class FollowUpQueue {
  private readonly key: string;
  private storage: Storage | null = null;
  private active = false;
  private readonly preferenceKey: string;
  queueWhenBusy = false;
  rows: readonly FollowUp[] = [];
  get persistent() { return !!this.storage; }

  constructor(accountId?: string) {
    this.key = "axo.follow-ups.v1." + accountId;
    this.preferenceKey = "axo.queueWhenBusy." + accountId;
    try {
      if (accountId && globalThis.navigator?.locks) this.storage = globalThis.localStorage ?? null;
      this.queueWhenBusy = this.storage?.getItem(this.preferenceKey) === "yes";
    } catch { /* Restricted browser, hold in memory. */ }
  }

  toggleQueuing(): void {
    this.queueWhenBusy = !this.queueWhenBusy;
    try { this.storage?.setItem(this.preferenceKey, this.queueWhenBusy ? "yes" : "no"); } catch { /* Tab only. */ }
  }

  private read(): readonly FollowUp[] {
    if (!this.storage) return this.rows;
    const rows: FollowUp[] = JSON.parse(this.storage.getItem(this.key) ?? "[]");
    if (!Array.isArray(rows) || !rows.every(valid)) throw new Error("Invalid follow-ups");
    return rows;
  }

  watch(refresh: () => void, report: () => void): () => void {
    this.active = true;
    const load = () => {
      try { this.rows = this.read(); } catch { report(); return; }
      refresh();
    };
    const changed = (event: StorageEvent) => {
      if (event.key === this.preferenceKey) {
        this.queueWhenBusy = event.newValue === "yes";
        refresh();
      }
      if (event.key === this.key || event.key === null) load();
    };
    if (this.storage) {
      load();
      window.addEventListener("storage", changed);
    }
    return () => {
      this.active = false;
      if (this.storage) window.removeEventListener("storage", changed);
    };
  }

  clear(): void {
    this.active = false;
    this.rows = [];
    try { this.storage?.removeItem(this.key); } catch { /* Storage unavailable. */ }
  }

  /** Returning null declines a stale action (for example, another tab already sent it). */
  async update(change: (rows: readonly FollowUp[]) => FollowUp[] | null): Promise<boolean> {
    const apply = () => {
      if (!this.active) return false;
      const current = this.read();
      const next = change(current);
      if (next && this.storage) {
        if (next.length) this.storage.setItem(this.key, JSON.stringify(next));
        else this.storage.removeItem(this.key);
      }
      this.rows = next ?? current;
      return !!next;
    };
    return this.storage ? navigator.locks.request(this.key, apply) : apply();
  }

  /** Avoid two tabs draining different rows of the same chat in parallel. */
  async drain(sessionId: string, send: () => Promise<void>): Promise<void> {
    if (!this.storage) return send();
    await navigator.locks.request(this.key + "/" + sessionId, send);
  }
}
