import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { lookup, UUID, type Published } from "./share-publication.js";

export const SHARE_STATUS = "axo_share_status";
export interface Operation { operationId: string; redacted: boolean }
type Stage = "preparing" | "redacting" | "awaitingApproval" | "publishing" | "shared" | "failed" | "cancelled" | "uncertain";
type Update = { stage: Exclude<Stage, "shared" | "failed" | "cancelled" | "uncertain"> }
  | ({ stage: "shared" } & Published)
  | { stage: "failed" | "cancelled" | "uncertain"; error: string };
export type Report = (update: Update, localMessage?: string) => void;
const PROGRESS = {
  preparing: "Preparing the conversation…", redacting: "Redacting the conversation. Widgets will be omitted.",
  awaitingApproval: "Waiting for your approval in Axo…", publishing: "Publishing the approved snapshot…",
};

/** One durable update for remote readers; a local notification for the Pi terminal. Never model input. */
export function reporter(pi: ExtensionAPI, ctx: ExtensionContext, operation: Operation, signal: AbortSignal): Report {
  return (update, localMessage) => {
    signal.throwIfAborted(); // A replaced session must not receive an old operation's status.
    pi.appendEntry(SHARE_STATUS, { ...operation, ...update });
    if (ctx.hasUI) {
      const message = "url" in update ? `Published: ${update.url}` : "error" in update ? update.error : PROGRESS[update.stage];
      ctx.ui.notify(localMessage ?? message, update.stage === "failed" ? "error" : update.stage === "uncertain" ? "warning" : "info");
    }
  };
}

/** Once publication was attempted, recovery only looks up its receipt; it never publishes. */
export async function reconcile(socket: string, operation: Operation, signal: AbortSignal, report: Report, alreadyUncertain = false) {
  const found = await lookup(socket, operation.operationId, signal).catch(() => null);
  if (signal.aborted) return;
  if (found) report({ stage: "shared", ...found });
  else if (!alreadyUncertain) report({ stage: "uncertain", error: "Axo could not verify publication. Check your shared conversations before sharing again." });
}

export async function resumeShareStatus(pi: ExtensionAPI, ctx: ExtensionContext, socket: string, signal: AbortSignal) {
  const latest = new Map<string, Operation & { stage: string }>();
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type !== "custom" || entry.customType !== SHARE_STATUS) continue;
    const status = entry.data as Partial<Operation & { stage: string }> | null;
    if (typeof status?.operationId === "string" && UUID.test(status.operationId) && typeof status.redacted === "boolean" && typeof status.stage === "string") {
      latest.set(status.operationId, { operationId: status.operationId, redacted: status.redacted, stage: status.stage });
    }
  }
  for (const { stage, ...operation } of latest.values()) {
    if (signal.aborted) return;
    const report = reporter(pi, ctx, operation, signal);
    if (stage === "publishing" || stage === "uncertain") await reconcile(socket, operation, signal, report, stage === "uncertain");
    else if (["preparing", "redacting", "awaitingApproval"].includes(stage)) {
      report({ stage: "cancelled", error: "Sharing was interrupted before publication. Nothing was published." });
    }
  }
}
