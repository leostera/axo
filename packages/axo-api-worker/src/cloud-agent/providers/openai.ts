import type { CloudAssistantMessage, CloudCompletionInput, CloudContent, CloudUserContent, Adapter, Wire } from "./types";
import { array, argumentsJSON, eventJSON, number, object, previewArguments, ProviderStreamError, providerErrorStatus, sameModel, string, updateTotal } from "./transport";

function userContent(content: CloudUserContent): Wire[] {
  if (typeof content === "string") return [{ type: "input_text", text: content }];
  const parts = content.flatMap((part): Wire[] => {
    if (part.type === "text") return part.text ? [{ type: "input_text", text: part.text }] : [];
    if (part.type === "image") return [{ type: "input_image", image_url: `data:${part.mimeType};base64,${part.data}` }];
    return [{ type: "input_file", filename: part.name, file_data: `data:${part.mimeType};base64,${part.data}` }];
  });
  return parts.length ? parts : [{ type: "input_text", text: "" }];
}

function replay(input: CloudCompletionInput): Wire[] {
  return input.messages.flatMap((message): Wire[] => {
    if (message.role === "user") return [{ role: "user", content: userContent(message.content) }];
    if (message.role === "toolResult") return [{ type: "function_call_output", call_id: message.toolCallId, output: message.content }];
    return message.content.flatMap((part): Wire[] => {
      if (part.type === "text") return part.text ? [{ role: "assistant", content: [{ type: "output_text", text: part.text }] }] : [];
      if (part.type === "toolCall") return [{ type: "function_call", call_id: part.id, name: part.name, arguments: JSON.stringify(part.arguments) }];
      if (!sameModel(input, message) || !part.thinkingSignature) return [];
      try {
        const native = object(JSON.parse(part.thinkingSignature));
        return native.type === "reasoning" ? [native] : [];
      } catch { return []; }
    });
  });
}
type Slot = { native: Wire; parts: Map<number, CloudContent>; args: string };
function nativeParts(native: Wire): Map<number, CloudContent> {
  if (native.type === "function_call") return new Map([[0, {
    type: "toolCall", id: string(native.call_id), name: string(native.name), arguments: argumentsJSON(string(native.arguments)),
  }]]);
  if (native.type === "reasoning") return new Map([[0, {
    type: "thinking", thinking: array(native.summary).map(p => string(object(p).text)).join("\n"), thinkingSignature: JSON.stringify(native),
  }]]);
  return new Map(array(native.content).flatMap((p, index): [number, CloudContent][] => {
    const part = object(p);
    if (part.type === "output_text") return [[index, { type: "text", text: string(part.text) }]];
    if (part.type === "refusal") return [[index, { type: "text", text: string(part.refusal) }]];
    return [];
  }));
}

export function openaiAdapter(input: CloudCompletionInput, message: CloudAssistantMessage): Adapter {
  const credential = input.resolved.credential;
  if (credential.kind !== "apiKey" && credential.kind !== "openai") throw new ProviderStreamError("Invalid OpenAI credential");
  const codex = credential.kind === "openai";
  const headers: Record<string, string> = { Authorization: `Bearer ${codex ? credential.accessToken : credential.apiKey}` };
  if (codex) {
    headers["OpenAI-Beta"] = "responses=experimental";
    headers.originator = "axo";
    if (credential.chatgptAccountId) headers["chatgpt-account-id"] = credential.chatgptAccountId;
  }
  const base = input.resolved.baseUrl.replace(/\/$/, "");
  const openaiToolChoice = input.tools.length && input.toolChoice
    ? typeof input.toolChoice === "string"
      ? input.toolChoice
      : { type: "function", name: input.toolChoice.name }
    : undefined;
  const body: Wire = {
    model: input.model, stream: true, store: false, instructions: input.system || "You are a helpful assistant.",
    input: replay(input), include: ["reasoning.encrypted_content"],
    ...(input.tools.length ? {
      tools: input.tools.map(t => ({ type: "function", name: t.name, description: t.description, parameters: t.inputSchema, strict: false })),
      ...(openaiToolChoice !== undefined ? { tool_choice: openaiToolChoice } : {}),
    } : {}),
    ...(!codex ? { max_output_tokens: input.maxTokens ?? 16_384 } : {}),
  };
  const gptMajor = Number(/^gpt-(\d+)(?:[.-]|$)/.exec(input.model)?.[1] ?? 0);
  if (gptMajor >= 5 || /^o[1-9]/.test(input.model)) {
    const cannotDisable = codex || gptMajor >= 6 || /codex/.test(input.model) || /^o[1-9]/.test(input.model);
    const effort = input.thinking === "off" || input.thinking === "none" ? cannotDisable ? "low" : "none"
      : input.thinking === "minimal" && (codex || gptMajor >= 6 || /^gpt-5\.[2-9]/.test(input.model)) ? "low" : input.thinking;
    body.reasoning = { effort: effort || "medium", summary: "auto" };
  }
  if (input.temperature !== undefined && !codex && !body.reasoning) {
    body.temperature = input.temperature;
  }
  const slots = new Map<number, Slot>();
  let completed = false;
  const sync = () => { message.content = [...slots].sort(([a], [b]) => a - b).flatMap(([, slot]) => [...slot.parts].sort(([a], [b]) => a - b).map(([, part]) => part)); };
  const slotFor = (index: number) => {
    const slot = slots.get(index);
    if (!slot) throw new ProviderStreamError("OpenAI delta has no output item");
    return slot;
  };
  const finalize = (index: number, native: Wire) => {
    const slot = slots.get(index);
    // Some backends omit encrypted_content in output_item.done but supply it in completed.
    const merged = { ...slot?.native, ...native };
    if (!merged.encrypted_content && slot?.native.encrypted_content) merged.encrypted_content = slot.native.encrypted_content;
    const parts = nativeParts(merged);
    slots.set(index, { native: merged, parts, args: string(merged.arguments) });
  };
  return {
    url: base.endsWith("/responses") ? base : `${base}/responses`, headers, body,
    event(event) {
      const e = eventJSON(event), type = e.type ?? event.event;
      if (type === "error" || type === "response.failed") throw new ProviderStreamError("OpenAI stream reported an error", providerErrorStatus(e.error) ?? providerErrorStatus(object(e.response).error) ?? providerErrorStatus(e));
      if (type === "response.output_item.added") {
        const native = object(e.item), index = number(e.output_index);
        // Incomplete arguments are allowed only while streaming, never on the final result.
        const initial = native.type === "function_call" ? { ...native, arguments: "{}" } : native;
        slots.set(index, { native, parts: nativeParts(initial), args: string(native.arguments) });
      } else if (type === "response.output_item.done") {
        finalize(number(e.output_index), object(e.item));
      } else if (type === "response.output_text.delta" || type === "response.refusal.delta") {
        const slot = slotFor(number(e.output_index)), index = number(e.content_index);
        let part = slot.parts.get(index);
        if (!part) { part = { type: "text", text: "" }; slot.parts.set(index, part); }
        if (part.type === "text") part.text += string(e.delta);
      } else if (type === "response.reasoning_summary_text.delta" || type === "response.reasoning_text.delta") {
        const slot = slotFor(number(e.output_index));
        const part = slot.parts.get(0);
        if (part?.type === "thinking") part.thinking += string(e.delta);
      } else if (type === "response.reasoning_summary_part.added") {
        const part = slotFor(number(e.output_index)).parts.get(0);
        if (part?.type === "thinking" && part.thinking && number(e.summary_index) > 0) part.thinking += "\n";
      } else if (type === "response.function_call_arguments.delta") {
        const slot = slotFor(number(e.output_index));
        slot.args += string(e.delta);
        const part = slot.parts.get(0);
        if (part?.type === "toolCall") part.arguments = previewArguments(slot.args);
      } else if (type === "response.function_call_arguments.done") {
        const slot = slotFor(number(e.output_index));
        slot.args = string(e.arguments);
        const part = slot.parts.get(0);
        if (part?.type === "toolCall") part.arguments = argumentsJSON(slot.args);
      } else if (type === "response.completed" || type === "response.incomplete" || type === "response.done") {
        const response = object(e.response);
        if (response.status === "failed" || response.error) throw new ProviderStreamError("OpenAI response failed", providerErrorStatus(response.error));
        if (response.output !== undefined) array(response.output).forEach((item, index) => finalize(index, object(item)));
        const u = object(response.usage), details = object(u.input_tokens_details);
        message.usage.cacheRead = number(details.cached_tokens);
        message.usage.input = Math.max(0, number(u.input_tokens) - message.usage.cacheRead);
        message.usage.output = number(u.output_tokens);
        updateTotal(message);
        const reason = object(response.incomplete_details).reason;
        message.stopReason = reason === "max_output_tokens" ? "length" : type === "response.incomplete" || response.status === "incomplete" ? "error" : "stop";
        sync();
        if (message.stopReason === "stop" && message.content.some(p => p.type === "toolCall")) message.stopReason = "toolUse";
        completed = true;
        return true;
      }
      sync();
      return false;
    },
    finish() {
      if (!completed) throw new ProviderStreamError("OpenAI stream ended before completion");
      for (const slot of slots.values()) {
        const part = slot.parts.get(0);
        if (part?.type === "toolCall") part.arguments = argumentsJSON(slot.args);
      }
      sync();
    },
  };
}
