import { anthropicAdapter } from "./anthropic";
import { openaiAdapter } from "./openai";
import { xaiAdapter } from "./xai";
import { ProviderStreamError } from "./transport";
import type { Adapter, CloudAssistantMessage, CloudCompletionInput } from "./types";

type CloudflareRoute =
  | { kind: "anthropic"; model: string; subpath: "/anthropic" }
  | { kind: "openai"; model: string; subpath: "/openai" }
  | { kind: "compat"; model: string; subpath: "/compat" };

/**
 * Route Cloudflare AI Gateway models to the matching native wire protocol:
 * - Anthropic (`anthropic/claude-*` or `claude-*`) -> `/anthropic/v1/messages`
 * - OpenAI (`openai/gpt-*`, `openai/o[1-9]*`, `gpt-*`, `o[1-9]*`) -> `/openai/responses`
 * - Everything else (`workers-ai/*`, `google-ai-studio/*`, `grok/*`, `deepseek/*`, `openrouter/*`, ...)
 *   -> `/compat/chat/completions`
 */
export function resolveCloudflareRoute(model: string): CloudflareRoute {
  const anthropicMatch = /^(?:anthropic\/)+(claude-.+)$/.exec(model);
  if (anthropicMatch) return { kind: "anthropic", model: anthropicMatch[1]!, subpath: "/anthropic" };
  if (/^claude-/.test(model)) return { kind: "anthropic", model, subpath: "/anthropic" };

  const openaiMatch = /^(?:openai\/)+((?:gpt-|o[1-9]).+)$/.exec(model);
  if (openaiMatch) return { kind: "openai", model: openaiMatch[1]!, subpath: "/openai" };
  if (/^(?:gpt-|o[1-9])/.test(model)) return { kind: "openai", model, subpath: "/openai" };

  return { kind: "compat", model, subpath: "/compat" };
}

function gatewayHeaders(headers: Record<string, string>, apiKey: string): Record<string, string> {
  const next: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (lower === "authorization" || lower === "x-api-key") continue;
    next[key] = value;
  }
  next["cf-aig-authorization"] = `Bearer ${apiKey}`;
  return next;
}

export function cloudflareAdapter(input: CloudCompletionInput, message: CloudAssistantMessage): Adapter {
  const credential = input.resolved.credential;
  if (credential.kind !== "apiKey") throw new ProviderStreamError("Invalid Cloudflare AI Gateway credential");

  const route = resolveCloudflareRoute(input.model);
  const gatewayBase = input.resolved.baseUrl.replace(/\/$/, "");
  const delegatedInput: CloudCompletionInput = {
    ...input,
    model: route.model,
    resolved: {
      ...input.resolved,
      baseUrl: `${gatewayBase}${route.subpath}`,
    },
    // Preserve sameModel() thinking-signature replay when stripping leading provider prefixes.
    messages: route.model === input.model
      ? input.messages
      : input.messages.map(entry => (
        entry.role === "assistant" && entry.provider === input.resolved.provider && entry.accountId === input.resolved.accountId && entry.model === input.model
          ? { ...entry, model: route.model }
          : entry
      )),
  };

  const inner = route.kind === "anthropic"
    ? anthropicAdapter(delegatedInput, message)
    : route.kind === "openai"
      ? openaiAdapter(delegatedInput, message)
      : xaiAdapter(delegatedInput, message);

  return {
    ...inner,
    headers: gatewayHeaders(inner.headers, credential.apiKey),
  };
}
