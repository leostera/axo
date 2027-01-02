import { MAX_ERROR_RESPONSE_BYTES } from "./constants.ts";
import { redactToken } from "./config.ts";
import { AxoCloudError, AxoCloudHttpError, parseAxoCloudErrorBody, parseRetryAfter } from "./errors.ts";
import { readBoundedText } from "./http.ts";
import { convertToolChoice, type OpenAiMessage, type OpenAiToolDefinition } from "./messages.ts";
import { parseSseStream } from "./sse.ts";
import type { ChatUsage } from "./status.ts";
import { parseAxoCloudBaseUrl } from "./url.ts";

export interface BuildChatRequestOptions {
  model: string;
  messages: readonly OpenAiMessage[];
  tools?: readonly OpenAiToolDefinition[];
  toolMode?: number;
  maxTokens?: number;
}

export function buildChatRequestBody(options: BuildChatRequestOptions): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: options.model,
    messages: options.messages,
    stream: true,
    stream_options: { include_usage: true },
  };
  if (options.tools && options.tools.length > 0) {
    body.tools = options.tools;
    const toolChoice = convertToolChoice(options.toolMode, true);
    if (toolChoice) body.tool_choice = toolChoice;
  }
  if (typeof options.maxTokens === "number" && Number.isFinite(options.maxTokens) && options.maxTokens >= 1) {
    body.max_tokens = Math.min(262_144, Math.floor(options.maxTokens));
  }
  return body;
}

export interface StreamedToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface StreamChatOptions {
  baseUrl: string;
  token: string;
  body: Record<string, unknown>;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  headersTimeoutMs?: number;
  idleTimeoutMs?: number;
  onText: (text: string) => void;
  onThinking?: (text: string) => void;
  onToolCall: (call: StreamedToolCall) => void;
  onUsage?: (usage: ChatUsage) => void;
  logger?: (message: string) => void;
}

const DEFAULT_HEADERS_TIMEOUT_MS = 120_000;
const DEFAULT_IDLE_TIMEOUT_MS = 120_000;

export interface StreamResult {
  finishReason: string | null;
  usage?: ChatUsage;
  responseModel?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function extractText(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  let text = "";
  for (const part of value) {
    if (isRecord(part) && part.type === "text" && typeof part.text === "string") text += part.text;
  }
  return text;
}

function parseUsage(value: unknown): ChatUsage | undefined {
  if (!isRecord(value)) return undefined;
  const num = (v: unknown): number | undefined =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
  const promptTokens = num(value.prompt_tokens) ?? num(value.input_tokens) ?? 0;
  const completionTokens = num(value.completion_tokens) ?? num(value.output_tokens) ?? 0;
  const totalTokens = num(value.total_tokens) ?? promptTokens + completionTokens;
  if (num(value.prompt_tokens) === undefined && num(value.completion_tokens) === undefined &&
      num(value.input_tokens) === undefined && num(value.output_tokens) === undefined &&
      num(value.total_tokens) === undefined) {
    return undefined;
  }
  return { promptTokens, completionTokens, totalTokens };
}

function parseToolArguments(raw: string, logger?: (message: string) => void): Record<string, unknown> {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isRecord(parsed) && !Array.isArray(parsed)) return parsed;
    logger?.("Axo Cloud tool call arguments were not a JSON object; using {}");
    return {};
  } catch {
    logger?.("Axo Cloud tool call arguments were not valid JSON; using {}");
    return {};
  }
}

function errorFromEnvelope(envelope: unknown, fallbackMessage: string, token: string): AxoCloudError | null {
  if (!isRecord(envelope)) return null;
  const error = envelope.error;
  if (typeof error === "string" && error.trim().length > 0) {
    return new AxoCloudError(redactToken(error.trim(), token));
  }
  if (isRecord(error)) {
    const message = typeof error.message === "string" && error.message.trim().length > 0
      ? error.message.trim()
      : fallbackMessage;
    return new AxoCloudError(redactToken(message, token), {
      code: typeof error.code === "string" ? error.code : undefined,
      type: typeof error.type === "string" ? error.type : undefined,
    });
  }
  return null;
}

function formatHttpError(status: number, bodyText: string, retryAfterSeconds: number | undefined, token: string): AxoCloudHttpError {
  const parsed = parseAxoCloudErrorBody(bodyText, `Axo Cloud /chat/completions returned HTTP ${status}`);
  const detail = parsed.code ? `${parsed.message} (${parsed.code})` : parsed.message;
  let message: string;
  if (status === 401 || status === 403) {
    message = `Axo Cloud rejected the model token (HTTP ${status}): ${detail}. Run "Axo: Set Model Token".`;
  } else if (status === 429 && parsed.code === "upstream_rate_limited") {
    const retry = retryAfterSeconds !== undefined ? ` Retry after ${Math.ceil(retryAfterSeconds)}s.` : "";
    message = `Axo Cloud upstream rate limit (upstream_rate_limited): ${detail}.${retry}`;
  } else if (status === 429) {
    const retry = retryAfterSeconds !== undefined ? ` Retry after ${Math.ceil(retryAfterSeconds)}s.` : "";
    message = `Axo Cloud rate limited the request (HTTP 429): ${detail}.${retry}`;
  } else {
    message = `Axo Cloud /chat/completions returned HTTP ${status}: ${detail}`;
  }
  return new AxoCloudHttpError(redactToken(message, token), {
    status,
    code: parsed.code,
    type: parsed.type,
    retryAfterSeconds,
  });
}

interface PendingToolCall {
  index: number;
  id: string;
  name: string;
  args: string;
}

class ToolCallAccumulator {
  private readonly calls = new Map<number, PendingToolCall>();

  ingest(entry: unknown, fallbackIndex: number): void {
    if (!isRecord(entry)) return;
    const id = typeof entry.id === "string" ? entry.id : "";
    let index: number | undefined = typeof entry.index === "number" ? entry.index : undefined;
    if (index === undefined && id.length > 0) {
      for (const [existingIndex, call] of this.calls) {
        if (call.id === id) {
          index = existingIndex;
          break;
        }
      }
    }
    if (index === undefined) {
      // Find the first unused index starting at the delta position.
      index = fallbackIndex;
      while (this.calls.has(index)) index += 1;
    }
    let call = this.calls.get(index);
    if (!call) {
      call = { index, id: "", name: "", args: "" };
      this.calls.set(index, call);
    }
    if (id.length > 0) call.id = id;
    const fn = isRecord(entry.function) ? entry.function : undefined;
    if (fn) {
      if (typeof fn.name === "string" && fn.name.length > 0 && call.name.length === 0) {
        call.name = fn.name;
      }
      if (typeof fn.arguments === "string") {
        call.args += fn.arguments;
      }
    }
  }

  flush(onToolCall: (call: StreamedToolCall) => void, logger?: (message: string) => void): void {
    const ordered = [...this.calls.values()].sort((a, b) => a.index - b.index);
    for (const call of ordered) {
      onToolCall({
        id: call.id.length > 0 ? call.id : `call_${call.index}`,
        name: call.name.length > 0 ? call.name : "tool",
        input: parseToolArguments(call.args, logger),
      });
    }
    this.calls.clear();
  }
}

function applyUsage(payload: Record<string, unknown>, options: StreamChatOptions, result: StreamResult): void {
  const usage = parseUsage(payload.usage);
  if (!usage) return;
  result.usage = usage;
  options.onUsage?.(usage);
}

function handleNonStreamingCompletion(
  payload: unknown,
  options: StreamChatOptions,
  result: StreamResult,
): void {
  const envelopeError = errorFromEnvelope(payload, "Axo Cloud returned an error", options.token);
  if (envelopeError) throw envelopeError;
  if (!isRecord(payload)) throw new AxoCloudError("Axo Cloud returned an invalid JSON response");
  if (typeof payload.model === "string" && payload.model.length > 0) result.responseModel = payload.model;
  applyUsage(payload, options, result);
  const choice = Array.isArray(payload.choices) && isRecord(payload.choices[0]) ? payload.choices[0] : undefined;
  if (!choice) return;
  if (typeof choice.finish_reason === "string") result.finishReason = choice.finish_reason;
  const message = isRecord(choice.message) ? choice.message : undefined;
  if (!message) return;
  const thinking = typeof message.reasoning_content === "string"
    ? message.reasoning_content
    : typeof message.reasoning === "string"
      ? message.reasoning
      : "";
  if (thinking.length > 0) options.onThinking?.(thinking);
  const content = extractText(message.content);
  if (content.length > 0) options.onText(content);
  if (Array.isArray(message.tool_calls)) {
    const accumulator = new ToolCallAccumulator();
    for (let index = 0; index < message.tool_calls.length; index++) {
      const entry = message.tool_calls[index];
      if (isRecord(entry)) {
        const fn = isRecord(entry.function) ? entry.function : undefined;
        const args = typeof fn?.arguments === "string"
          ? fn.arguments
          : isRecord(fn?.arguments)
            ? JSON.stringify(fn.arguments)
            : "";
        accumulator.ingest({
          index,
          id: typeof entry.id === "string" ? entry.id : "",
          function: { name: typeof fn?.name === "string" ? fn.name : "", arguments: args },
        }, index);
      }
    }
    accumulator.flush(options.onToolCall, options.logger);
  }
}

async function* singleChunk(text: string): AsyncGenerator<string> {
  yield text;
}

export async function streamChatCompletion(options: StreamChatOptions): Promise<StreamResult> {
  const baseUrl = parseAxoCloudBaseUrl(options.baseUrl);
  const fetcher = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const externalSignal = options.signal;
  const onExternalAbort = (): void => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }

  const headersTimeoutMs = options.headersTimeoutMs ?? DEFAULT_HEADERS_TIMEOUT_MS;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  let timeoutMessage: string | null = null;
  let headersTimer: ReturnType<typeof setTimeout> | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;

  const clearHeadersTimer = (): void => {
    if (headersTimer !== undefined) {
      clearTimeout(headersTimer);
      headersTimer = undefined;
    }
  };
  const clearIdleTimer = (): void => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };
  const armHeadersTimer = (): void => {
    if (headersTimeoutMs > 0 && Number.isFinite(headersTimeoutMs)) {
      headersTimer = setTimeout(() => {
        timeoutMessage = `timed out waiting for response headers after ${headersTimeoutMs}ms`;
        controller.abort();
      }, headersTimeoutMs);
    }
  };
  const armIdleTimer = (): void => {
    clearIdleTimer();
    if (idleTimeoutMs > 0 && Number.isFinite(idleTimeoutMs)) {
      idleTimer = setTimeout(() => {
        timeoutMessage = `stream stalled for ${idleTimeoutMs}ms without data`;
        controller.abort();
      }, idleTimeoutMs);
    }
  };
  const timeoutFailure = (): AxoCloudError =>
    new AxoCloudError(`Axo Cloud /chat/completions ${timeoutMessage ?? "timed out"}`);
  const rethrowOrTimeout = (error: unknown): never => {
    if (externalSignal?.aborted) throw error;
    if (timeoutMessage !== null) throw timeoutFailure();
    throw error;
  };

  try {
    armHeadersTimer();
    let response: Response;
    try {
      response = await fetcher(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${options.token}`,
          "Content-Type": "application/json",
          Accept: "text/event-stream",
        },
        body: JSON.stringify(options.body),
        redirect: "error",
        signal: controller.signal,
      });
    } catch (error) {
      if (externalSignal?.aborted) throw error;
      if (timeoutMessage !== null) throw timeoutFailure();
      const detail = error instanceof Error ? redactToken(error.message, options.token) : "request failed";
      throw new AxoCloudError(`Failed to reach Axo Cloud /chat/completions: ${detail}`, { cause: error });
    } finally {
      clearHeadersTimer();
    }

    if (!response.ok) {
      armIdleTimer();
      let bodyText = "";
      try {
        bodyText = await readBoundedText(response, MAX_ERROR_RESPONSE_BYTES);
      } catch (error) {
        if (externalSignal?.aborted || timeoutMessage !== null) rethrowOrTimeout(error);
        bodyText = "";
      } finally {
        clearIdleTimer();
      }
      throw formatHttpError(
        response.status,
        bodyText,
        parseRetryAfter(response.headers.get("retry-after")),
        options.token,
      );
    }

    const result: StreamResult = { finishReason: null };
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    const isSseType = contentType.includes("text/event-stream");

    if (contentType.includes("application/json")) {
      armIdleTimer();
      let text = "";
      try {
        text = await readBoundedText(response, 4 * 1024 * 1024);
      } catch (error) {
        rethrowOrTimeout(error);
      } finally {
        clearIdleTimer();
      }
      let payload: unknown;
      try {
        payload = JSON.parse(text);
      } catch {
        throw new AxoCloudError("Axo Cloud returned invalid JSON");
      }
      handleNonStreamingCompletion(payload, options, result);
      return result;
    }

    if (!response.body) {
      throw new AxoCloudError("Axo Cloud returned an empty response body");
    }

    let eventSource: AsyncIterable<Uint8Array | string>;
    if (!isSseType) {
      armIdleTimer();
      let text = "";
      try {
        text = await readBoundedText(response, 4 * 1024 * 1024);
      } catch (error) {
        rethrowOrTimeout(error);
      } finally {
        clearIdleTimer();
      }
      if (text.trimStart().startsWith("{")) {
        let payload: unknown;
        try {
          payload = JSON.parse(text);
        } catch {
          throw new AxoCloudError("Axo Cloud returned invalid JSON");
        }
        handleNonStreamingCompletion(payload, options, result);
        return result;
      }
      eventSource = singleChunk(text);
    } else {
      eventSource = response.body as unknown as AsyncIterable<Uint8Array>;
    }

    const accumulator = new ToolCallAccumulator();
    let sawDone = false;
    let sawFinishReason = false;
    armIdleTimer();
    try {
      for await (const event of parseSseStream(eventSource)) {
        armIdleTimer();
        if (externalSignal?.aborted) break;
        if (event.event === "error") {
          const raw = event.data.trim();
          throw new AxoCloudError(redactToken(raw.length > 0 ? raw : "Axo Cloud stream error", options.token));
        }
        const data = event.data.trim();
        if (data.length === 0) continue;
        if (data === "[DONE]") {
          sawDone = true;
          break;
        }

        let payload: unknown;
        try {
          payload = JSON.parse(data);
        } catch {
          options.logger?.("Ignoring malformed Axo Cloud SSE data frame");
          continue;
        }
        if (!isRecord(payload)) continue;

        const envelopeError = errorFromEnvelope(payload, "Axo Cloud stream error", options.token);
        if (envelopeError) throw envelopeError;

        if (typeof payload.model === "string" && payload.model.length > 0 && !result.responseModel) {
          result.responseModel = payload.model;
        }
        applyUsage(payload, options, result);

        const choice = Array.isArray(payload.choices) && isRecord(payload.choices[0]) ? payload.choices[0] : undefined;
        if (!choice) continue;
        if (typeof choice.finish_reason === "string" && choice.finish_reason.length > 0) {
          result.finishReason = choice.finish_reason;
          sawFinishReason = true;
        }
        const delta = isRecord(choice.delta) ? choice.delta : undefined;
        if (!delta) continue;

        const thinking = typeof delta.reasoning_content === "string"
          ? delta.reasoning_content
          : typeof delta.reasoning === "string"
            ? delta.reasoning
            : typeof delta.thinking === "string"
              ? delta.thinking
              : "";
        if (thinking.length > 0) options.onThinking?.(thinking);

        const content = extractText(delta.content);
        if (content.length > 0) options.onText(content);

        if (Array.isArray(delta.tool_calls)) {
          for (let index = 0; index < delta.tool_calls.length; index++) {
            accumulator.ingest(delta.tool_calls[index], index);
          }
        }
      }
    } catch (error) {
      rethrowOrTimeout(error);
    } finally {
      clearIdleTimer();
    }

    if (externalSignal?.aborted) {
      throw new DOMException("Request was aborted", "AbortError");
    }
    if (!sawDone && !sawFinishReason) {
      throw new AxoCloudError("Axo Cloud stream ended before completion (missing finish_reason or [DONE])");
    }

    accumulator.flush(options.onToolCall, options.logger);
    return result;
  } finally {
    clearHeadersTimer();
    clearIdleTimer();
    externalSignal?.removeEventListener("abort", onExternalAbort);
  }
}
