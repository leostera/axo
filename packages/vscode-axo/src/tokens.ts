import type { ChatMessageLike } from "./messages.ts";

const IMAGE_TOKEN_ESTIMATE = 85;
const MESSAGE_OVERHEAD = 4;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Cheap, deterministic token estimate (~4 characters per token). */
export function estimateTextTokens(text: string): number {
  if (text.length === 0) return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}

function countPartTokens(part: unknown): number {
  if (typeof part === "string") return estimateTextTokens(part);
  if (!isRecord(part)) return 0;
  if (typeof part.callId === "string" && typeof part.name === "string" && "input" in part) {
    return estimateTextTokens(part.name) + estimateTextTokens(safeStringify(part.input)) + 4;
  }
  if (typeof part.callId === "string" && Array.isArray(part.content)) {
    let total = 4;
    for (const item of part.content) total += countPartTokens(item);
    return total;
  }
  if (typeof part.mimeType === "string" && part.data instanceof Uint8Array) {
    if (part.mimeType.toLowerCase().startsWith("image/")) return IMAGE_TOKEN_ESTIMATE;
    if (part.mimeType.startsWith("text/")) {
      try {
        return estimateTextTokens(new TextDecoder().decode(part.data));
      } catch {
        return 0;
      }
    }
    return 16;
  }
  if (typeof part.value === "string") return estimateTextTokens(part.value);
  if (part.value !== undefined) return estimateTextTokens(safeStringify(part.value));
  return 0;
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

/** Approximate token count for a single VS Code chat request message. */
export function countMessageTokens(message: ChatMessageLike): number {
  if (typeof message.content === "string") {
    return MESSAGE_OVERHEAD + estimateTextTokens(message.content);
  }
  let total = MESSAGE_OVERHEAD;
  for (const part of message.content) total += countPartTokens(part);
  return Math.max(1, total);
}
