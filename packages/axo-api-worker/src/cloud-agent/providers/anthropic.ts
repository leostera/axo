import type { CloudAssistantMessage, CloudCompletionInput, CloudContent, CloudToolDefinition, CloudUserContent, Adapter, Wire } from "./types";
import { argumentsJSON, argumentsObject, eventJSON, number, object, previewArguments, ProviderStreamError, providerErrorStatus, sameModel, string, updateTotal } from "./transport";

const CLAUDE_CODE_VERSION = "2.1.322";
const CLAUDE_CODE_SYSTEM_PREFIX = "You are Claude Code, Anthropic's official CLI for Claude.";
const CLAUDE_CODE_TOOLS = [
  "Read", "Write", "Edit", "Bash", "Grep", "Glob", "AskUserQuestion", "EnterPlanMode",
  "ExitPlanMode", "KillShell", "NotebookEdit", "Skill", "Task", "TaskOutput", "TodoWrite", "WebFetch", "WebSearch",
] as const;
const CLAUDE_CODE_TOOL_LOOKUP = new Map<string, string>(CLAUDE_CODE_TOOLS.map(name => [name.toLowerCase(), name]));

const toClaudeCodeName = (name: string) => CLAUDE_CODE_TOOL_LOOKUP.get(name.toLowerCase()) ?? name;
const fromClaudeCodeName = (name: string, tools: CloudToolDefinition[]) => {
  const lower = name.toLowerCase();
  return tools.find(tool => tool.name.toLowerCase() === lower)?.name ?? name;
};
const normalizeToolCallId = (id: string) => id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);

/** Anthropic rejects top-level anyOf/oneOf/allOf/not on tool input_schema and requires an object schema with properties. */
function anthropicInputSchema(schema: Record<string, unknown>): Wire {
  const properties = schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)
    ? schema.properties
    : {};
  return {
    type: "object",
    properties,
    ...(Array.isArray(schema.required) ? { required: schema.required } : {}),
    ...(schema.additionalProperties !== undefined ? { additionalProperties: schema.additionalProperties } : {}),
    ...(schema.$defs !== undefined ? { $defs: schema.$defs } : {}),
    ...(schema.definitions !== undefined ? { definitions: schema.definitions } : {}),
  };
}

function anthropicMaxTokens(model: string): number {
  if (/claude-3-5/i.test(model)) return 8_192;
  if (/claude-3-(?!7)/i.test(model)) return 4_096;
  return 16_384;
}

/**
 * Mirrors Pi's `anthropic.json` `forceAdaptiveThinking` catalog: Opus/Sonnet 4.6+,
 * all Claude 5+ families (including bare aliases like `claude-opus-5` and `claude-sonnet-5`),
 * and Mythos/Fable models require adaptive thinking + `output_config.effort` and reject
 * legacy `budget_tokens`. Minor versions are bounded to 1–2 digits so 8-digit Claude 4.0
 * snapshots (`claude-opus-4-20250514`) do not false-match.
 */
function usesAdaptiveThinking(model: string): boolean {
  return /claude-(?:(?:opus|sonnet)-4[-.](?:[6-9]|[1-9]\d)|4[-.](?:[6-9]|[1-9]\d)-(?:opus|sonnet)|[a-z]+-(?:[5-9]|[1-9]\d+)|(?:[5-9]|[1-9]\d+)-[a-z]+|(?:mythos|fable))(?:[-.]|$)/i.test(model);
}

/**
 * Models supporting native `"xhigh"` effort (Opus 4.7+, all Claude 5+ families, Mythos/Fable).
 * Opus 4.6 and Sonnet 4.6 only accept low/medium/high/max.
 */
function supportsNativeXhighEffort(model: string): boolean {
  return /claude-(?:opus-4[-.](?:[7-9]|[1-9]\d)|4[-.](?:[7-9]|[1-9]\d)-opus|[a-z]+-(?:[5-9]|[1-9]\d+)|(?:[5-9]|[1-9]\d+)-[a-z]+|(?:mythos|fable))(?:[-.]|$)/i.test(model);
}

function anthropicEffort(model: string, thinking: string): "low" | "medium" | "high" | "xhigh" | "max" {
  switch (thinking) {
    case "minimal":
    case "low":
      return "low";
    case "medium":
      return "medium";
    case "high":
      return "high";
    case "xhigh":
      if (supportsNativeXhighEffort(model)) return "xhigh";
      return /opus/i.test(model) ? "max" : "high";
    case "max":
      return "max";
    default:
      return "high";
  }
}

function anthropicErrorStatus(error: unknown): number | undefined {
  const numeric = providerErrorStatus(error);
  if (numeric !== undefined) return numeric;
  const type = object(error).type;
  switch (type) {
    case "invalid_request_error": return 400;
    case "authentication_error": return 401;
    case "permission_error": return 403;
    case "not_found_error": return 404;
    case "request_too_large": return 413;
    case "rate_limit_error": return 429;
    case "api_error": return 500;
    case "overloaded_error": return 529;
    default: return undefined;
  }
}

function userContent(content: CloudUserContent): Wire[] {
  if (typeof content === "string") return content.trim() ? [{ type: "text", text: content }] : [];
  return content.flatMap((part): Wire[] => {
    if (part.type === "text") return part.text.trim() ? [{ type: "text", text: part.text }] : [];
    if (part.type === "image") {
      return [{ type: "image", source: { type: "base64", media_type: part.mimeType, data: part.data } }];
    }
    if (part.mimeType === "application/pdf") {
      return [{
        type: "document",
        source: { type: "base64", media_type: part.mimeType, data: part.data },
        ...(part.name ? { title: part.name } : {}),
      }];
    }
    return [{ type: "text", text: `[Attached file: ${part.name} (${part.mimeType})]` }];
  });
}

function replay(input: CloudCompletionInput, oauth: boolean): Wire[] {
  const messages: Wire[] = [];
  for (const message of input.messages) {
    let role: string, content: Wire[];
    if (message.role === "user") {
      role = "user";
      content = userContent(message.content);
    } else if (message.role === "toolResult") {
      role = "user";
      content = [{ type: "tool_result", tool_use_id: normalizeToolCallId(message.toolCallId), content: message.content, is_error: !!message.isError }];
    } else {
      role = "assistant";
      content = message.content.flatMap((part): Wire[] => {
        if (part.type === "text") return part.text.trim() ? [{ type: "text", text: part.text }] : [];
        if (part.type === "toolCall") {
          return [{
            type: "tool_use",
            id: normalizeToolCallId(part.id),
            name: oauth ? toClaudeCodeName(part.name) : part.name,
            input: part.arguments,
          }];
        }
        if (!sameModel(input, message) || !part.thinkingSignature?.trim()) return [];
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
  const betas: string[] = [];
  if (oauth) {
    betas.push("claude-code-20250219", "oauth-2025-04-20");
    headers.Authorization = `Bearer ${credential.accessToken}`;
    headers["anthropic-dangerous-direct-browser-access"] = "true";
    headers["user-agent"] = `claude-cli/${CLAUDE_CODE_VERSION}`;
    headers["x-app"] = "cli";
  } else if (credential.kind === "apiKey") {
    headers["x-api-key"] = credential.apiKey;
  }
  const system: Wire[] = [
    ...(oauth ? [{ type: "text", text: CLAUDE_CODE_SYSTEM_PREFIX, cache_control: { type: "ephemeral" } }] : []),
    ...(input.system.trim() ? [{ type: "text", text: input.system, ...(oauth ? { cache_control: { type: "ephemeral" } } : {}) }] : []),
  ];
  const maxTokens = input.maxTokens ?? anthropicMaxTokens(input.model);
  const forcedToolChoice = input.tools.length > 0 && (
    input.toolChoice === "required" || (typeof input.toolChoice === "object" && input.toolChoice !== null)
  );
  const anthropicToolChoice = input.tools.length && input.toolChoice
    ? input.toolChoice === "auto"
      ? { type: "auto" }
      : input.toolChoice === "none"
        ? { type: "none" }
        : input.toolChoice === "required"
          ? { type: "any" }
          : { type: "tool", name: oauth ? toClaudeCodeName(input.toolChoice.name) : input.toolChoice.name }
    : undefined;
  const body: Wire = {
    model: input.model, stream: true, max_tokens: maxTokens,
    ...(system.length ? { system } : {}),
    messages: replay(input, oauth),
    ...(input.stop?.length ? { stop_sequences: input.stop } : {}),
    ...(input.tools.length ? {
      tools: input.tools.map(t => ({
        name: oauth ? toClaudeCodeName(t.name) : t.name,
        description: t.description,
        input_schema: anthropicInputSchema(t.inputSchema),
      })),
      ...(anthropicToolChoice ? { tool_choice: anthropicToolChoice } : {}),
    } : {}),
  };
  const supportsThinking = !/claude-3-(?!7)/i.test(input.model);
  if (supportsThinking && !forcedToolChoice && input.thinking !== "off" && input.thinking !== "none") {
    if (usesAdaptiveThinking(input.model)) {
      body.thinking = { type: "adaptive", display: "summarized" };
      body.output_config = { effort: anthropicEffort(input.model, input.thinking) };
    } else if (maxTokens > 1024) {
      const budget = ({ minimal: 1024, low: 2048, medium: 4096, high: 8192, xhigh: 12_288, max: 12_288 } as Record<string, number>)[input.thinking] ?? 4096;
      body.thinking = { type: "enabled", budget_tokens: Math.max(1024, Math.min(budget, maxTokens - 1024)) };
      betas.push("interleaved-thinking-2025-05-14");
    }
  }
  if (input.temperature !== undefined && !body.thinking) {
    body.temperature = input.temperature;
  }
  if (betas.length) headers["anthropic-beta"] = betas.join(",");
  const blocks = new Map<number, CloudContent>();
  const ignoredBlocks = new Set<number>();
  const args = new Map<number, string>();
  let stopped = false;
  const usage = (raw: unknown) => {
    const u = object(raw);
    if (u.input_tokens !== undefined && u.input_tokens !== null) message.usage.input = number(u.input_tokens);
    if (u.output_tokens !== undefined && u.output_tokens !== null) message.usage.output = number(u.output_tokens);
    if (u.cache_read_input_tokens !== undefined && u.cache_read_input_tokens !== null) message.usage.cacheRead = number(u.cache_read_input_tokens);
    if (u.cache_creation_input_tokens !== undefined && u.cache_creation_input_tokens !== null) message.usage.cacheWrite = number(u.cache_creation_input_tokens);
    updateTotal(message);
  };
  const finalize = (index: number) => {
    const block = blocks.get(index);
    if (block?.type === "toolCall" && args.has(index)) block.arguments = argumentsJSON(args.get(index)!);
  };
  const base = input.resolved.baseUrl.replace(/\/$/, "");
  return {
    url: `${base}/v1/messages${oauth ? "?beta=true" : ""}`, headers, body,
    event(event) {
      const e = eventJSON(event);
      switch (e.type ?? event.event) {
        case "error": throw new ProviderStreamError("Anthropic stream reported an error", anthropicErrorStatus(e.error));
        case "message_start": usage(object(e.message).usage); break;
        case "content_block_start": {
          const index = number(e.index), native = object(e.content_block);
          let block: CloudContent;
          switch (native.type) {
            case "text": block = { type: "text", text: string(native.text) }; break;
            case "thinking": block = { type: "thinking", thinking: string(native.thinking), thinkingSignature: string(native.signature) }; break;
            case "redacted_thinking": block = { type: "thinking", thinking: "", thinkingSignature: JSON.stringify({ type: "redacted_thinking", data: string(native.data) }) }; break;
            case "tool_use": {
              const name = string(native.name);
              block = {
                type: "toolCall",
                id: string(native.id),
                name: oauth ? fromClaudeCodeName(name, input.tools) : name,
                arguments: argumentsObject(native.input ?? {}),
              };
              break;
            }
            default: ignoredBlocks.add(index); return false;
          }
          blocks.set(index, block); message.content.push(block);
          break;
        }
        case "content_block_delta": {
          const index = number(e.index), block = blocks.get(index), delta = object(e.delta);
          if (ignoredBlocks.has(index)) break;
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
        case "content_block_stop": {
          const index = number(e.index);
          if (ignoredBlocks.delete(index)) break;
          finalize(index);
          break;
        }
        case "message_delta": {
          usage(e.usage);
          const reason = object(e.delta).stop_reason;
          if (reason === "tool_use") message.stopReason = "toolUse";
          else if (reason === "max_tokens") message.stopReason = "length";
          else if (reason === "refusal" || reason === "sensitive") message.stopReason = "error";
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
