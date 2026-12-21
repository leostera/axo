import type { CloudAssistantMessage, CloudCompletionInput } from "./providers/types";
export type { CloudToolDefinition, CloudContent, CloudAssistantMessage, CloudMessage, CloudCompletionInput } from "./providers/types";
import { anthropicAdapter } from "./providers/anthropic";
import { openaiAdapter } from "./providers/openai";
import { xaiAdapter } from "./providers/xai";
import { googleAdapter } from "./providers/google";
import { abortable, readSSE, ProviderStreamError } from "./providers/transport";

/** Every callback owns a full, independent snapshot; failures retain already streamed content. */
export async function streamCloudCompletion(input: CloudCompletionInput): Promise<CloudAssistantMessage> {
  const message: CloudAssistantMessage = {
    role: "assistant", content: [], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
    stopReason: "stop", provider: input.resolved.provider, model: input.model, timestamp: Date.now(),
  };
  const emit = () => input.onDelta(structuredClone(message));
  try {
    input.signal.throwIfAborted();
    const factory = { anthropic: anthropicAdapter, openai: openaiAdapter, xai: xaiAdapter, google: googleAdapter }[input.resolved.provider];
    const adapter = factory(input, message);
    const response = await abortable((input.fetcher ?? fetch)(adapter.url, {
      method: "POST", headers: { "Content-Type": "application/json", Accept: "text/event-stream", ...adapter.headers },
      body: JSON.stringify(adapter.body), signal: input.signal, redirect: "manual",
    }), input.signal);
    if (!response.ok) {
      await response.body?.cancel();
      // Never reflect upstream bodies: they can contain credentials, prompts or account details.
      throw new ProviderStreamError(`Provider request failed (HTTP ${response.status})`);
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
  }
  await emit();
  return structuredClone(message);
}
