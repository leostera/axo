import type { CloudAssistantMessage, CloudCompletionInput, CloudContent, Adapter, Wire } from "./types";
import { argumentsJSON, argumentsObject, eventJSON, number, object, previewArguments, ProviderStreamError, providerErrorStatus, sameModel, string, updateTotal } from "./transport";

function replay(input: CloudCompletionInput): Wire[] {
  const messages: Wire[] = [];
  for (const message of input.messages) {
    let role: string, content: Wire[];
    if (message.role === "user") { role = "user"; content = [{ type: "text", text: message.content }]; }
    else if (message.role === "toolResult") {
      role = "user";
      content = [{ type: "tool_result", tool_use_id: message.toolCallId, content: message.content, is_error: !!message.isError }];
    } else {
      role = "assistant";
      content = message.content.flatMap((part): Wire[] => {
        if (part.type === "text") return part.text ? [{ type: "text", text: part.text }] : [];
        if (part.type === "toolCall") return [{ type: "tool_use", id: part.id, name: part.name, input: part.arguments }];
        if (!sameModel(input, message) || !part.thinkingSignature) return [];
        try {
          const native = object(JSON.parse(part.thinkingSignature));
          if (native.type === "redacted_thinking") return [{ type: "redacted_thinking", data: string(native.data) }];
        } catch { /* Normal Anthropic signatures are opaque, not JSON. */ }
        return [{ type: "thinking", thinking: part.thinking, signature: part.thinkingSignature }];
      });
    }
    if (!content.length) continue;
    const last = messages.at(-1);
    if (last?.role === role) (last.content as Wire[]).push(...content);
    else messages.push({ role, content });
  }
  return messages;
}

export function anthropicAdapter(input: CloudCompletionInput, message: CloudAssistantMessage): Adapter {
  const credential = input.resolved.credential;
  if (credential.kind !== "apiKey" && credential.kind !== "anthropic") throw new ProviderStreamError("Invalid Anthropic credential");
  const oauth = credential.kind === "anthropic";
  const headers: Record<string, string> = { "anthropic-version": "2023-06-01" };
  if (oauth) {
    headers.Authorization = `Bearer ${credential.accessToken}`;
    headers["anthropic-beta"] = "claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14";
    headers["user-agent"] = "claude-cli/2.1.2 (external, cli)";
    headers["x-app"] = "cli";
  } else if (credential.kind === "apiKey") headers["x-api-key"] = credential.apiKey;
  const system = [
    ...(oauth ? [{ type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." }] : []),
    ...(input.system ? [{ type: "text", text: input.system }] : []),
  ];
  const body: Wire = {
    model: input.model, stream: true, max_tokens: 16_384, system, messages: replay(input),
    ...(input.tools.length ? { tools: input.tools.map(t => ({ name: t.name, description: t.description, input_schema: t.inputSchema })) } : {}),
  };
  if (input.thinking !== "off" && input.thinking !== "none") {
    if (/claude-(?:opus|sonnet)-4-[6-9]/.test(input.model)) {
      body.thinking = { type: "adaptive" };
      body.output_config = { effort: input.thinking === "xhigh" ? /opus/.test(input.model) ? "max" : "high" : input.thinking === "minimal" ? "low" : input.thinking };
    } else {
      const budget = ({ minimal: 1024, low: 2048, medium: 4096, high: 8192, xhigh: 12_288 } as Record<string, number>)[input.thinking] ?? 4096;
      body.thinking = { type: "enabled", budget_tokens: budget };
      if (!oauth) headers["anthropic-beta"] = "interleaved-thinking-2025-05-14";
    }
  }
  const blocks = new Map<number, CloudContent>();
  const args = new Map<number, string>();
  let stopped = false;
  const usage = (raw: unknown) => {
    const u = object(raw);
    if (u.input_tokens !== undefined) message.usage.input = number(u.input_tokens);
    if (u.output_tokens !== undefined) message.usage.output = number(u.output_tokens);
    if (u.cache_read_input_tokens !== undefined) message.usage.cacheRead = number(u.cache_read_input_tokens);
    if (u.cache_creation_input_tokens !== undefined) message.usage.cacheWrite = number(u.cache_creation_input_tokens);
    updateTotal(message);
  };
  const finalize = (index: number) => {
    const block = blocks.get(index);
    if (block?.type === "toolCall" && args.has(index)) block.arguments = argumentsJSON(args.get(index)!);
  };
  return {
    url: `${input.resolved.baseUrl.replace(/\/$/, "")}/v1/messages`, headers, body,
    event(event) {
      const e = eventJSON(event);
      switch (e.type ?? event.event) {
        case "error": throw new ProviderStreamError("Anthropic stream reported an error", providerErrorStatus(e.error));
        case "message_start": usage(object(e.message).usage); break;
        case "content_block_start": {
          const index = number(e.index), native = object(e.content_block);
          let block: CloudContent;
          switch (native.type) {
            case "text": block = { type: "text", text: string(native.text) }; break;
            case "thinking": block = { type: "thinking", thinking: string(native.thinking), thinkingSignature: string(native.signature) }; break;
            case "redacted_thinking": block = { type: "thinking", thinking: "", thinkingSignature: JSON.stringify({ type: "redacted_thinking", data: string(native.data) }) }; break;
            case "tool_use": block = { type: "toolCall", id: string(native.id), name: string(native.name), arguments: argumentsObject(native.input) }; break;
            default: return false;
          }
          blocks.set(index, block); message.content.push(block);
          break;
        }
        case "content_block_delta": {
          const index = number(e.index), block = blocks.get(index), delta = object(e.delta);
          if (!block) throw new ProviderStreamError("Anthropic delta has no content block");
          if (delta.type === "text_delta" && block.type === "text") block.text += string(delta.text);
          if (delta.type === "thinking_delta" && block.type === "thinking") block.thinking += string(delta.thinking);
          if (delta.type === "signature_delta" && block.type === "thinking") block.thinkingSignature = (block.thinkingSignature ?? "") + string(delta.signature);
          if (delta.type === "input_json_delta" && block.type === "toolCall") {
            const json = (args.get(index) ?? "") + string(delta.partial_json);
            args.set(index, json); block.arguments = previewArguments(json);
          }
          break;
        }
        case "content_block_stop": finalize(number(e.index)); break;
        case "message_delta": {
          usage(e.usage);
          const reason = object(e.delta).stop_reason;
          if (reason === "tool_use") message.stopReason = "toolUse";
          else if (reason === "max_tokens") message.stopReason = "length";
          else if (reason === "refusal") message.stopReason = "error";
          break;
        }
        case "message_stop": stopped = true; return true;
      }
      return false;
    },
    finish() {
      if (!stopped) throw new ProviderStreamError("Anthropic stream ended before completion");
      for (const index of blocks.keys()) finalize(index);
    },
  };
}
