import type { CloudAssistantMessage, CloudCompletionInput } from "./providers/types";
export type { CloudToolDefinition, CloudToolChoice, CloudContent, CloudUserPart, CloudUserContent, CloudAssistantMessage, CloudMessage, CloudCompletionInput } from "./providers/types";
import { anthropicAdapter } from "./providers/anthropic";
import { openaiAdapter } from "./providers/openai";
import { xaiAdapter } from "./providers/xai";
import { googleAdapter } from "./providers/google";
import { cloudflareAdapter } from "./providers/cloudflare";
import { abortable, parseRetryAfterMs, providerRetryAfterMs, readSSE, ProviderStreamError, providerErrorStatus } from "./providers/transport";

/** Classify only known machine codes. Never reflect upstream messages, prompts or credentials. */
async function providerFailure(response: Response, signal: AbortSignal): Promise<string> {
  const prefix = `Provider request failed (HTTP ${response.status})`;
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel();
    return `${prefix}. Reconnect this provider in Settings → Providers.`;
  }
  if ((response.status === 400 || response.status === 404) && response.body) {
    const reader = response.body.getReader();
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
      for (;;) {
        const chunk = await abortable(reader.read(), deadline);
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > 8192) return prefix;
        chunks.push(chunk.value);
      }
      const body = new Uint8Array(bytes);
      let offset = 0;
      for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
      const error = JSON.parse(new TextDecoder().decode(body))?.error;
      if (error?.code === "model_not_found" || error?.subreason === "model_not_in_accessible_catalog" || error?.param === "model")
        return `${prefix}. The selected model is not available for this account. Choose a current model in Settings → Providers.`;
    } catch { signal.throwIfAborted(); }
    finally { void reader.cancel().catch(() => undefined); reader.releaseLock(); }
    return prefix;
  }
  await response.body?.cancel();
  if (response.status === 402) return `${prefix}. The provider account is out of credits or quota.`;
  return response.status === 429 ? `${prefix}. The provider is rate limited or its quota is exhausted. Try later or switch providers.` : prefix;
}

/** Every callback owns a full, independent snapshot; failures retain already streamed content. */
export async function streamCloudCompletion(input: CloudCompletionInput): Promise<CloudAssistantMessage> {
  const message: CloudAssistantMessage = {
    role: "assistant", content: [], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
    stopReason: "stop", provider: input.resolved.provider, accountId: input.resolved.accountId, model: input.model, timestamp: Date.now(),
  };
  const emit = () => input.onDelta(structuredClone(message));
  try {
    input.signal.throwIfAborted();
    const factory = { anthropic: anthropicAdapter, openai: openaiAdapter, xai: xaiAdapter, google: googleAdapter, cloudflare: cloudflareAdapter }[input.resolved.provider];
    const adapter = factory(input, message);
    const response = await abortable((input.fetcher ?? fetch)(adapter.url, {
      method: "POST", headers: { "Content-Type": "application/json", Accept: "text/event-stream", ...adapter.headers },
      body: JSON.stringify(adapter.body), signal: input.signal, redirect: "manual",
    }), input.signal);
    if (!response.ok) {
      const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
      throw new ProviderStreamError(await providerFailure(response, input.signal), response.status, retryAfterMs);
    }
    if (!response.body) throw new ProviderStreamError("Provider returned no stream");
    await readSSE(response.body, input.signal, async (event) => {
      if (event.data === "[DONE]") return true;
      const done = adapter.event(event);
      await emit();
      return done;
    });
    input.signal.throwIfAborted();
    adapter.finish();
    const calls = message.content.filter(part => part.type === "toolCall");
    const ids = new Set<string>();
    for (const call of calls) {
      if (!call.id || !call.name || ids.has(call.id)) throw new ProviderStreamError("Invalid tool call identity");
      ids.add(call.id);
    }
    if (message.stopReason === "toolUse" && !calls.length) throw new ProviderStreamError("Provider returned no tool calls");
    if (message.stopReason === "error" && !message.errorMessage) message.errorMessage = "Provider could not complete the response";
  } catch (error) {
    message.stopReason = input.signal.aborted ? "aborted" : "error";
    message.errorMessage = input.signal.aborted ? "Request aborted" : error instanceof ProviderStreamError ? error.message : "Provider stream failed";
    const statusCode = providerErrorStatus(error);
    if (!input.signal.aborted && statusCode !== undefined) message.statusCode = statusCode;
    const retryAfterMs = providerRetryAfterMs(error);
    if (!input.signal.aborted && retryAfterMs !== undefined) message.retryAfterMs = retryAfterMs;
  }
  await emit();
  return structuredClone(message);
}
