import type { CloudAssistantMessage, CloudCompletionInput, CloudContent, CloudUserContent, Adapter, Wire } from "./types";
import { appendText, argumentsObject, array, eventJSON, number, object, ProviderStreamError, providerErrorStatus, sameModel, string, updateTotal } from "./transport";

function userParts(content: CloudUserContent): Wire[] {
  if (typeof content === "string") return [{ text: content }];
  const parts = content.flatMap((part): Wire[] => {
    if (part.type === "text") return part.text ? [{ text: part.text }] : [];
    return [{ inlineData: { mimeType: part.mimeType, data: part.data } }];
  });
  return parts.length ? parts : [{ text: "" }];
}

const NATIVE_PARTS = "axo_google_parts";
function nativeParts(input: CloudCompletionInput, message: CloudAssistantMessage): Wire[] | undefined {
  if (!sameModel(input, message)) return;
  for (const part of message.content) {
    if (part.type !== "thinking" || !part.thinkingSignature) continue;
    try {
      const signature = object(JSON.parse(part.thinkingSignature));
      if (signature.type === NATIVE_PARTS) return array(signature.parts).map(object);
    } catch { /* A different provider's signature is not a Gemini replay envelope. */ }
  }
}
function replay(input: CloudCompletionInput): Wire[] {
  const contents: Wire[] = [];
  const nativeIds = new Set<string>();
  for (const message of input.messages) {
    if (message.role === "assistant") for (const part of nativeParts(input, message) ?? []) {
      const id = object(part.functionCall).id;
      if (typeof id === "string") nativeIds.add(id);
    }
  }
  for (const message of input.messages) {
    let role: string, parts: Wire[];
    if (message.role === "user") { role = "user"; parts = userParts(message.content); }
    else if (message.role === "toolResult") {
      role = "user";
      parts = [{ functionResponse: {
        name: message.toolName, ...(nativeIds.has(message.toolCallId) ? { id: message.toolCallId } : {}),
        response: message.isError ? { error: message.content } : { result: message.content },
      } }];
    } else {
      role = "model";
      // Signatures can live on ANY native part, including tool calls. The public union
      // only has thinkingSignature, so a serializable, empty thinking carrier retains
      // the exact native parts for replay without widening the persisted message schema.
      parts = nativeParts(input, message) ?? message.content.flatMap((part): Wire[] => {
        if (part.type === "text") return part.text ? [{ text: part.text }] : [];
        if (part.type === "toolCall") return [{ functionCall: { name: part.name, args: part.arguments } }];
        return [];
      });
    }
    if (!parts.length) continue;
    const last = contents.at(-1);
    if (last?.role === role) (last.parts as Wire[]).push(...parts);
    else contents.push({ role, parts });
  }
  return contents;
}

export function googleAdapter(input: CloudCompletionInput, message: CloudAssistantMessage): Adapter {
  const credential = input.resolved.credential;
  if (credential.kind !== "apiKey") throw new ProviderStreamError("Gemini needs an API key");
  const native: Wire[] = [];
  const carrier: Extract<CloudContent, { type: "thinking" }> = { type: "thinking", thinking: "" };
  let completed = false;
  const enabled = input.thinking !== "off" && input.thinking !== "none";
  const budget = enabled ? ({ minimal: 128, low: 1024, medium: 4096, high: 8192, xhigh: 16_384 } as Record<string, number>)[input.thinking] ?? 4096 : /2\.5-pro/.test(input.model) ? 128 : 0;
  const usesThinkingLevel = /gemini-(?:[3-9]|[1-9]\d+)(?:[.-]|$)|gemini-(?:pro|flash|flash-lite)-latest/i.test(input.model);
  const noMinimalLevel = /gemini-(?:[4-9]|[1-9]\d+)(?:[.-]|$)|gemini-3\.1-pro|gemini-3\.[78]-flash|gemini-pro-latest/i.test(input.model);
  const thinkingLevel = !enabled ? "low"
    : input.thinking === "xhigh" || input.thinking === "max" ? "high"
    : input.thinking === "minimal" && noMinimalLevel ? "low"
    : input.thinking;
  const thinkingConfig = usesThinkingLevel
    ? { includeThoughts: true, thinkingLevel }
    : { includeThoughts: true, thinkingBudget: budget };
  const googleToolConfig = input.tools.length && input.toolChoice
    ? input.toolChoice === "auto"
      ? { functionCallingConfig: { mode: "AUTO" } }
      : input.toolChoice === "none"
        ? { functionCallingConfig: { mode: "NONE" } }
        : input.toolChoice === "required"
          ? { functionCallingConfig: { mode: "ANY" } }
          : { functionCallingConfig: { mode: "ANY", allowedFunctionNames: [input.toolChoice.name] } }
    : undefined;
  return {
    url: `${input.resolved.baseUrl.replace(/\/$/, "")}/models/${encodeURIComponent(input.model.replace(/^models\//, ""))}:streamGenerateContent?alt=sse`,
    headers: { "x-goog-api-key": credential.apiKey },
    body: {
      contents: replay(input), ...(input.system ? { systemInstruction: { parts: [{ text: input.system }] } } : {}),
      generationConfig: {
        maxOutputTokens: input.maxTokens ?? 32_768,
        ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
        ...(input.stop?.length ? { stopSequences: input.stop } : {}),
        thinkingConfig,
      },
      ...(input.tools.length ? {
        tools: [{ functionDeclarations: input.tools.map(t => ({ name: t.name, description: t.description, parametersJsonSchema: t.inputSchema })) }],
        ...(googleToolConfig ? { toolConfig: googleToolConfig } : {}),
      } : {}),
    },
    event(event) {
      const e = eventJSON(event);
      if (e.error) throw new ProviderStreamError("Gemini stream reported an error", providerErrorStatus(e.error));
      if (object(e.promptFeedback).blockReason) throw new ProviderStreamError("Gemini blocked the prompt");
      if (e.usageMetadata) {
        const u = object(e.usageMetadata);
        message.usage.cacheRead = number(u.cachedContentTokenCount);
        message.usage.input = Math.max(0, number(u.promptTokenCount) - message.usage.cacheRead);
        message.usage.output = number(u.candidatesTokenCount) + number(u.thoughtsTokenCount);
        updateTotal(message);
      }
      if (message.content.at(-1) === carrier) message.content.pop();
      for (const raw of array(e.candidates)) {
        const candidate = object(raw);
        if (number(candidate.index) !== 0) continue;
        for (const rawPart of array(object(candidate.content).parts)) {
          const part = object(rawPart);
          const signatureOnly = part.thoughtSignature && part.text === undefined && part.functionCall === undefined;
          if (signatureOnly && native.length) native[native.length - 1]!.thoughtSignature = part.thoughtSignature;
          else native.push(part);
          if (part.text !== undefined) appendText(message, part.thought ? "thinking" : "text", string(part.text));
          if (part.functionCall) {
            const fn = object(part.functionCall);
            message.content.push({ type: "toolCall", id: string(fn.id) || `gemini_${crypto.randomUUID()}`, name: string(fn.name), arguments: argumentsObject(fn.args === undefined ? {} : fn.args) });
          }
        }
        if (candidate.finishReason) {
          const reason = string(candidate.finishReason);
          message.stopReason = reason === "MAX_TOKENS" ? "length" : reason === "STOP" ? message.content.some(p => p.type === "toolCall") ? "toolUse" : "stop" : "error";
          completed = true;
        }
      }
      if (native.length) {
        carrier.thinkingSignature = JSON.stringify({ type: NATIVE_PARTS, parts: native });
        message.content.push(carrier);
      }
      return false;
    },
    finish() { if (!completed) throw new ProviderStreamError("Gemini stream ended before completion"); },
  };
}
