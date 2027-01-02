import type { CloudAssistantMessage, CloudCompletionInput, CloudContent, SSEEvent, Wire } from "./types";

export class ProviderStreamError extends Error {
  constructor(message: string, readonly statusCode?: number, readonly retryAfterMs?: number) { super(message); }
}
/** Parse only a bounded machine Retry-After value (delta seconds or HTTP date); never retain the raw header. */
export function parseRetryAfterMs(value: string | null, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith("-")) return undefined;
  const seconds = /^\d+(?:\.\d+)?$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(trimmed) - now;
  if (!Number.isFinite(ms)) return undefined;
  return Math.min(86_400_000, Math.max(0, Math.ceil(ms)));
}
/** Read numeric machine retry timing only; never retain upstream messages or bodies. */
export function providerRetryAfterMs(error: unknown): number | undefined {
  if (error === null || typeof error !== "object") return undefined;
  try {
    const value = (error as Record<string, unknown>).retryAfterMs;
    if (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 86_400_000) return Math.ceil(value);
  } catch { /* Opaque errors can have throwing accessors. */ }
  return undefined;
}
/** Read numeric machine status fields only; never retain upstream messages or bodies. */
export function providerErrorStatus(error: unknown): number | undefined {
  if (error === null || typeof error !== "object") return undefined;
  for (const key of ["statusCode", "status", "code"] as const) {
    try {
      const value = (error as Record<string, unknown>)[key];
      if (typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599) return value;
    } catch { /* Opaque SDK errors can have throwing accessors. */ }
  }
  return undefined;
}

export function object(value: unknown): Wire {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw new ProviderStreamError("Invalid provider event object");
  return value as Wire;
}
export function array(value: unknown): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new ProviderStreamError("Invalid provider event array");
  return value;
}
export function string(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw new ProviderStreamError("Invalid provider event string");
  return value;
}
export function number(value: unknown): number {
  if (value === undefined || value === null) return 0;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new ProviderStreamError("Invalid provider event number");
  return value;
}
export function eventJSON(event: SSEEvent): Wire {
  try { return object(JSON.parse(event.data)); }
  catch { throw new ProviderStreamError("Invalid provider event JSON"); }
}
export function argumentsObject(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new ProviderStreamError("Invalid tool call arguments");
  return value as Record<string, unknown>;
}
export function argumentsJSON(json: string): Record<string, unknown> {
  try { return argumentsObject(JSON.parse(json || "{}")); }
  catch { throw new ProviderStreamError("Invalid tool call arguments"); }
}
/** Partial arguments are only a UI preview; finish must parse the complete JSON strictly. */
export function previewArguments(json: string): Record<string, unknown> {
  try { return argumentsJSON(json); } catch { return {}; }
}
export function sameModel(input: CloudCompletionInput, message: CloudAssistantMessage) {
  return input.resolved.provider === message.provider && input.resolved.accountId === message.accountId && input.model === message.model;
}
export function appendText(message: CloudAssistantMessage, type: "text" | "thinking", delta: string) {
  const last = message.content.at(-1);
  if (type === "text") {
    if (last?.type === "text") last.text += delta;
    else message.content.push({ type, text: delta });
  } else {
    if (last?.type === "thinking") last.thinking += delta;
    else message.content.push({ type, thinking: delta });
  }
}
export function updateTotal(message: CloudAssistantMessage) {
  const u = message.usage;
  u.totalTokens = u.input + u.output + u.cacheRead + u.cacheWrite;
}
export function toolCalls(message: CloudAssistantMessage): Extract<CloudContent, { type: "toolCall" }>[] {
  return message.content.filter((part): part is Extract<CloudContent, { type: "toolCall" }> => part.type === "toolCall");
}

export async function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let abort!: () => void;
  const aborted = new Promise<never>((_, reject) => { abort = () => reject(signal.reason); signal.addEventListener("abort", abort, { once: true }); });
  try { return await Promise.race([promise, aborted]); }
  finally { signal.removeEventListener("abort", abort); }
}

/** SSE framing is independent of byte/chunk boundaries, including split CRLF and UTF-8. */
export async function readSSE(body: ReadableStream<Uint8Array>, signal: AbortSignal, consume: (event: SSEEvent) => Promise<boolean>) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "", data: string[] = [], event = "", size = 0;
  const dispatch = async () => {
    const current = { event, data: data.join("\n") };
    data = []; event = ""; size = 0;
    return current.data ? consume(current) : false;
  };
  const line = async (value: string) => {
    size += value.length;
    if (size > 4_194_304) throw new ProviderStreamError("Provider event exceeds size limit");
    if (value === "") return dispatch();
    if (value.startsWith(":")) return false;
    const colon = value.indexOf(":");
    const field = colon < 0 ? value : value.slice(0, colon);
    let valueText = colon < 0 ? "" : value.slice(colon + 1);
    if (valueText.startsWith(" ")) valueText = valueText.slice(1);
    if (field === "data") data.push(valueText);
    if (field === "event") event = valueText;
    return false;
  };
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for (;;) {
      const chunk = await abortable(reader.read(), signal);
      buffer += decoder.decode(chunk.value, { stream: !chunk.done });
      let end: number;
      while ((end = buffer.search(/[\r\n]/)) >= 0) {
        // A trailing CR may be the first half of CRLF in the next byte chunk.
        if (buffer[end] === "\r" && end === buffer.length - 1 && !chunk.done) break;
        const value = buffer.slice(0, end);
        const width = buffer[end] === "\r" && buffer[end + 1] === "\n" ? 2 : 1;
        buffer = buffer.slice(end + width);
        if (await line(value)) return;
      }
      if (buffer.length + size > 4_194_304) throw new ProviderStreamError("Provider event exceeds size limit");
      if (chunk.done) {
        if (buffer) await line(buffer);
        await dispatch();
        return;
      }
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    // Cancel on terminal events, parse errors, callback failures, and abort, not just EOF.
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
