import type { QueueItem } from "@axo/protocol";
export { QUEUE_MAX_TEXT as maxMessageBytes, revisedQueueItem as revisedFollowUp } from "@axo/protocol";

/** Every action names both the session and the revision displayed to the person. */
export type FollowUp = QueueItem & { hostId: string; sessionId: string; revision: number };

/** Only the default Send behavior is a browser preference. Axo owns all queue contents. */
export class QueuePreference {
  private readonly key: string;
  private storage: Storage | null = null;
  enabled = false;

  constructor(accountId?: string) {
    this.key = "axo.queueWhenBusy." + accountId;
    try {
      if (accountId) this.storage = globalThis.localStorage ?? null;
      this.enabled = this.storage?.getItem(this.key) === "yes";
    } catch { /* Storage unavailable. Use a tab-local preference. */ }
  }

  toggle(): void {
    this.enabled = !this.enabled;
    try { this.storage?.setItem(this.key, this.enabled ? "yes" : "no"); } catch { /* Tab only. */ }
  }

  watch(refresh: () => void): () => void {
    if (!this.storage) return () => {};
    const changed = (event: StorageEvent) => {
      if (event.key !== this.key && event.key !== null) return;
      this.enabled = event.newValue === "yes";
      refresh();
    };
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }
}
