import type { MessageOrigin, SessionMetadata } from "@axo/protocol";
import type { SupervisionEvent } from "./supervision-store";

export const SUPERVISION_NOTIFY_CLIENT_ID = "axo-supervision";

export type TerminalAssistantOutcome = {
  epoch: number;
  cursor: number;
  stopReason: string | null;
  errorMessage: string | null;
  snippet: string | null;
};

export type WorkerLifecycleSignal =
  | {
      kind: "completed";
      eventKey: string;
      snippet?: string | null;
    }
  | {
      kind: "blocked";
      eventKey: string;
      elicitationId?: string | null;
      elicitationKind?: "confirm" | "input" | "form" | "url";
      title?: string | null;
      message?: string | null;
    }
  | {
      kind: "failed";
      eventKey: string;
      detail: string;
      errorMessage?: string | null;
      snippet?: string | null;
    };

const MAX_SNIPPET_CHARS = 360;
const MAX_TITLE_CHARS = 120;
const MAX_DETAIL_CHARS = 360;

function collapseInline(text: string): string {
  return text.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
}

function truncateTail(text: string, maxChars: number): string {
  const cleaned = collapseInline(text);
  if (cleaned.length <= maxChars) return cleaned;
  const slice = cleaned.slice(-(maxChars - 2));
  const boundary = slice.indexOf(" ");
  const trimmed = boundary > 0 && boundary < 40 ? slice.slice(boundary + 1) : slice;
  return `… ${trimmed.trim()}`;
}

function truncateHead(text: string, maxChars: number): string {
  const cleaned = collapseInline(text);
  if (cleaned.length <= maxChars) return cleaned;
  const slice = cleaned.slice(0, maxChars - 1);
  const boundary = slice.lastIndexOf(" ");
  const trimmed = boundary > maxChars * 0.6 ? slice.slice(0, boundary) : slice;
  return `${trimmed.trim()}…`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Extracts a concise tail snippet from a committed Pi3 assistant message record. */
export function extractAssistantTextSnippet(
  message: Record<string, unknown>,
  maxChars = MAX_SNIPPET_CHARS,
): string | null {
  const parts: string[] = [];
  if (typeof message.content === "string") {
    if (message.content.trim()) parts.push(message.content);
  } else if (Array.isArray(message.content)) {
    for (const block of message.content) {
      if (!isPlainObject(block)) continue;
      if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
        parts.push(block.text);
      }
    }
  }
  const combined = collapseInline(parts.join(" "));
  if (!combined) return null;
  return truncateTail(combined, maxChars);
}

/** Best-effort extraction of title/message from an ephemeral `"question"` progress snapshot. */
export function extractQuestionProgressDetail(
  snapshot: unknown,
): { title: string | null; message: string | null } {
  if (!isPlainObject(snapshot)) return { title: null, message: null };
  const title = typeof snapshot.title === "string" && snapshot.title.trim() ? snapshot.title : null;
  const rawMessage =
    typeof snapshot.message === "string" ? snapshot.message
    : typeof snapshot.prompt === "string" ? snapshot.prompt
    : typeof snapshot.question === "string" ? snapshot.question
    : null;
  const message = rawMessage && rawMessage.trim() ? rawMessage : null;
  return { title, message };
}

export function formatWorkerLabel(metadata: SessionMetadata | null, sessionId: string): string {
  const name = metadata?.name ? collapseInline(metadata.name)
    : metadata?.folderName ? collapseInline(metadata.folderName)
    : sessionId.slice(0, 8);
  const emoji = metadata?.emoji ? collapseInline(metadata.emoji) : "";
  return emoji ? `${emoji} ${name}` : name;
}

function elicitationKindLabel(kind?: "confirm" | "input" | "form" | "url"): string {
  switch (kind) {
    case "confirm": return "confirmation";
    case "form": return "form input";
    case "input": return "input";
    case "url": return "URL action";
    default: return "input";
  }
}

export function formatSupervisionSignal(input: {
  supervisionId: string;
  event: WorkerLifecycleSignal;
  workerCompositeId: string;
  workerLabel: string;
}): string {
  const { supervisionId, event, workerCompositeId, workerLabel } = input;
  const safeLabel = collapseInline(workerLabel) || workerCompositeId;
  const lines: string[] = [
    `[Supervision: ${event.kind}] ${safeLabel} (${workerCompositeId}) — supervision ${supervisionId}`,
  ];

  switch (event.kind) {
    case "completed": {
      if (event.snippet) {
        lines.push(`Final message: ${truncateTail(event.snippet, MAX_SNIPPET_CHARS)}`);
      }
      lines.push(`Use agents_history(agentId: "${workerCompositeId}") if you need full output.`);
      break;
    }
    case "blocked": {
      const kindLabel = elicitationKindLabel(event.elicitationKind);
      const title = event.title ? truncateHead(event.title, MAX_TITLE_CHARS) : null;
      const message = event.message ? truncateHead(event.message, MAX_DETAIL_CHARS) : null;
      const elicSuffix = event.elicitationId ? ` [elicitation ${event.elicitationId}]` : "";
      if (title && message) {
        lines.push(`Waiting on ${kindLabel} (${title}): ${message}${elicSuffix}`);
      } else if (message) {
        lines.push(`Waiting on ${kindLabel}: ${message}${elicSuffix}`);
      } else if (title) {
        lines.push(`Waiting on ${kindLabel}: ${title}${elicSuffix}`);
      } else {
        lines.push(`Waiting on ${kindLabel}.${elicSuffix}`);
      }
      lines.push(`Use agents_get(agentId: "${workerCompositeId}") or agents_history(agentId: "${workerCompositeId}") to inspect.`);
      break;
    }
    case "failed": {
      const reason = event.errorMessage
        ? truncateHead(event.errorMessage, MAX_DETAIL_CHARS)
        : truncateHead(event.detail, MAX_DETAIL_CHARS);
      lines.push(`Reason: ${reason}`);
      if (event.snippet && collapseInline(event.snippet) !== collapseInline(reason)) {
        lines.push(`Last output: ${truncateTail(event.snippet, MAX_SNIPPET_CHARS)}`);
      }
      lines.push(`Use agents_get(agentId: "${workerCompositeId}") or agents_history(agentId: "${workerCompositeId}") to inspect.`);
      break;
    }
  }

  return lines.join("\n");
}

/** Builds the first-class structured `MessageOrigin` for an OTP supervision wakeup. */
export function buildSupervisionOrigin(input: {
  supervisionId: string;
  event: WorkerLifecycleSignal;
  workerCompositeId: string;
  metadata: SessionMetadata | null;
  sessionId: string;
}): Extract<MessageOrigin, { kind: "supervision" }> {
  const workerName = (
    input.metadata?.name ? collapseInline(input.metadata.name)
    : input.metadata?.folderName ? collapseInline(input.metadata.folderName)
    : input.sessionId.slice(0, 8)
  ).slice(0, 120);
  const workerEmoji = input.metadata?.emoji ? collapseInline(input.metadata.emoji).slice(0, 16) : undefined;
  let reason: string | undefined;
  switch (input.event.kind) {
    case "completed":
      reason = input.event.snippet ? truncateTail(input.event.snippet, 256) : undefined;
      break;
    case "blocked": {
      const kindLabel = elicitationKindLabel(input.event.elicitationKind);
      const title = input.event.title ? truncateHead(input.event.title, MAX_TITLE_CHARS) : null;
      const message = input.event.message ? truncateHead(input.event.message, 200) : null;
      const raw = title && message
        ? `Waiting on ${kindLabel} (${title}): ${message}`
        : message
          ? `Waiting on ${kindLabel}: ${message}`
          : title
            ? `Waiting on ${kindLabel}: ${title}`
            : `Waiting on ${kindLabel}.`;
      reason = truncateHead(raw, 256);
      break;
    }
    case "failed": {
      const raw = input.event.errorMessage ?? input.event.detail;
      reason = raw ? truncateHead(raw, 256) : undefined;
      break;
    }
  }
  return {
    kind: "supervision",
    event: input.event.kind,
    workerId: input.workerCompositeId.slice(0, 256),
    ...(workerName ? { workerName } : {}),
    ...(workerEmoji ? { workerEmoji } : {}),
    supervisionId: input.supervisionId.slice(0, 128),
    ...(reason ? { reason } : {}),
  };
}

/** Deterministic 36-char idempotency key accepted by both `axod` and KeystoneDB (`^[A-Za-z0-9_.:-]{8,128}$`). */
export async function supervisionRequestId(dedupKey: string): Promise<string> {
  const bytes = new TextEncoder().encode(`supervision-signal\0${dedupKey}`);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  let hex = "";
  for (let i = 0; i < 16; i++) hex += digest[i]!.toString(16).padStart(2, "0");
  return `sup_${hex}`;
}

export type { SupervisionEvent };
