import type { CloudAssistantMessage, CloudCompletionInput, CloudContent, CloudUserContent, Adapter, Wire } from "./types";
import { appendText, array, argumentsJSON, eventJSON, number, object, previewArguments, ProviderStreamError, providerErrorStatus, sameModel, string, updateTotal } from "./transport";

function userContent(content: CloudUserContent): string | Wire[] {
  if (typeof content === "string") return content;
  const parts: Wire[] = [];
  let hasMedia = false;
  for (const part of content) {
    if (part.type === "text") {
      if (part.text) parts.push({ type: "text", text: part.text });
    } else if (part.type === "image") {
      hasMedia = true;
      parts.push({ type: "image_url", image_url: { url: `data:${part.mimeType};base64,${part.data}` } });
    } else {
      // Chat Completions (xAI and Cloudflare AI Gateway /compat) degrades inline documents to text.
      parts.push({
        type: "text",
        text: `[Attached file: ${part.name} (${part.mimeType}); inline file content is not supported by this provider — inspect via app_assets_read if needed]`,
      });
    }
  }
  if (!hasMedia) {
    return parts.map(part => string(part.text)).filter(Boolean).join("\n\n");
  }
  return parts;
}

function replay(input: CloudCompletionInput): Wire[] {
  return [
    ...(input.system ? [{ role: "system", content: input.system }] : []),
    ...input.messages.map((message): Wire => {
      if (message.role === "user") return { role: "user", content: userContent(message.content) };
      if (message.role === "toolResult") return { role: "tool", tool_call_id: message.toolCallId, content: message.content };
      const calls = message.content.filter(p => p.type === "toolCall");
      const reasoning = sameModel(input, message) ? message.content.filter(p => p.type === "thinking").map(p => p.thinking).join("\n") : "";
      return {
        role: "assistant", content: message.content.filter(p => p.type === "text").map(p => p.text).join("") || null,
        ...(reasoning ? { reasoning_content: reasoning } : {}),
        ...(calls.length ? { tool_calls: calls.map(p => ({ id: p.id, type: "function", function: { name: p.name, arguments: JSON.stringify(p.arguments) } })) } : {}),
      };
    }),
  ];
}

export function xaiAdapter(input: CloudCompletionInput, message: CloudAssistantMessage): Adapter {
  const credential = input.resolved.credential;
  if (credential.kind !== "apiKey" && credential.kind !== "xai") throw new ProviderStreamError("Invalid xAI credential");
  const calls = new Map<number, { block: Extract<CloudContent, { type: "toolCall" }>; args: string }>();
  let completed = false;
  const xaiToolChoice = input.tools.length && input.toolChoice
    ? typeof input.toolChoice === "string"
      ? input.toolChoice
      : { type: "function", function: { name: input.toolChoice.name } }
    : undefined;
  return {
    url: `${input.resolved.baseUrl.replace(/\/$/, "")}/chat/completions`,
    headers: { Authorization: `Bearer ${credential.kind === "apiKey" ? credential.apiKey : credential.accessToken}` },
    body: {
      model: input.model, stream: true, stream_options: { include_usage: true }, messages: replay(input),
      ...(input.maxTokens !== undefined ? { max_tokens: input.maxTokens } : {}),
      ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
      ...(input.stop?.length ? { stop: input.stop } : {}),
      ...(input.tools.length ? {
        tools: input.tools.map(t => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.inputSchema } })),
        ...(xaiToolChoice !== undefined ? { tool_choice: xaiToolChoice } : {}),
      } : {}),
      ...(/^grok-3-mini/.test(input.model) && input.thinking !== "off" && input.thinking !== "none" ? { reasoning_effort: ["high", "xhigh"].includes(input.thinking) ? "high" : "low" } : {}),
    },
    event(event) {
      const e = eventJSON(event);
      if (e.error) throw new ProviderStreamError("xAI stream reported an error", providerErrorStatus(e.error));
      if (e.usage) {
        const u = object(e.usage);
        message.usage.cacheRead = number(object(u.prompt_tokens_details).cached_tokens);
        message.usage.input = Math.max(0, number(u.prompt_tokens) - message.usage.cacheRead);
        message.usage.output = number(u.completion_tokens);
        updateTotal(message);
      }
      for (const raw of array(e.choices)) {
        const choice = object(raw);
        if (number(choice.index) !== 0) continue;
        const delta = object(choice.delta);
        const reasoningDelta = delta.reasoning_content ?? delta.reasoning;
        if (reasoningDelta) appendText(message, "thinking", string(reasoningDelta));
        if (delta.content) appendText(message, "text", string(delta.content));
        for (const rawCall of array(delta.tool_calls)) {
          const call = object(rawCall), fn = object(call.function), index = number(call.index);
          let state = calls.get(index);
          if (!state) {
            const block: Extract<CloudContent, { type: "toolCall" }> = { type: "toolCall", id: "", name: "", arguments: {} };
            state = { block, args: "" }; calls.set(index, state); message.content.push(block);
          }
          if (call.id !== undefined) state.block.id += string(call.id);
          if (fn.name !== undefined) state.block.name += string(fn.name);
          if (fn.arguments !== undefined) state.args += string(fn.arguments);
          state.block.arguments = previewArguments(state.args);
        }
        if (choice.finish_reason) {
          const reason = string(choice.finish_reason);
          message.stopReason = reason === "length" ? "length" : reason === "tool_calls" ? "toolUse" : reason === "stop" ? "stop" : "error";
          completed = true;
        }
      }
      // The usage-only chunk arrives AFTER finish_reason; do not cancel early.
      return false;
    },
    finish() {
      if (!completed) throw new ProviderStreamError("xAI stream ended before completion");
      for (const { block, args } of calls.values()) block.arguments = argumentsJSON(args);
      if (calls.size && message.stopReason === "stop") message.stopReason = "toolUse";
    },
  };
}
