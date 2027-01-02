import { Hono } from "hono";
import { z } from "zod";
import {
  cloudModelPolicyAllows,
  cloudModelPolicyReason,
  cloudProviderIdSchema,
  cloudProvidersSnapshotSchema,
  type CloudProviderId,
  type CloudProvidersSnapshot,
  type ThinkingLevel,
} from "@axo/protocol";
import { Keyring, type KeyEnvironment } from "../auth/keys";
import {
  modelTokenDigests,
  parseModelToken,
  type ModelGatewayAuditEntry,
  type ModelTokenAuditUsage,
} from "../auth/model-tokens";
import {
  streamCloudCompletion,
  type CloudAssistantMessage,
  type CloudContent,
  type CloudMessage,
  type CloudToolChoice,
  type CloudToolDefinition,
  type CloudUserContent,
  type CloudUserPart,
} from "../cloud-agent/providers";
import { cloudTransientCooldownMs } from "../cloud-providers";
import {
  AUTO_MODEL,
  CloudRoutesExhausted,
  CloudRunRouter,
  cloudRouteChain,
  modelPolicyAllowsTarget,
  modelPolicyRejectsTarget,
  safeCloudFailure,
  selectedTarget,
  targetUnavailable,
  type CloudRouteTarget,
  type CloudRoutingAccount,
} from "../cloud-agent/routing";

const MAX_CHAT_BODY_BYTES = 8 * 1024 * 1024; // 8 MiB
const MAX_MESSAGES = 2_048;
const MAX_TOOLS = 256;
const MAX_STOP_SEQUENCES = 16;
const MAX_TOKENS_CAP = 262_144;
const ZERO_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };

const ALLOWED_IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);
const DATA_URI_RE = /^data:([a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+);base64,([A-Za-z0-9+/=\s]+)$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PROVIDER_SLUG_ALIASES: Record<string, CloudProviderId> = {
  anthropic: "anthropic",
  openai: "openai",
  xai: "xai",
  google: "google",
  cloudflare: "cloudflare",
  "cloudflare-ai-gateway": "cloudflare",
};

const KNOWN_PROVIDER_PREFIXES = new Set([
  "axo-auto",
  "anthropic",
  "openai",
  "xai",
  "google",
  "cloudflare",
  "cloudflare-ai-gateway",
]);

export type PinnedProvider =
  | { kind: "auto"; slug: "axo-auto" }
  | { kind: "provider"; provider: CloudProviderId; accountId?: string; slug: string };

export type ModelGatewayOptions = {
  fetcher?: typeof fetch;
  now?: () => number;
};

type GatewayErrorSpec = {
  status: number;
  message: string;
  type: string;
  code: string;
  headers?: Record<string, string>;
};

class GatewayHttpError extends Error {
  constructor(readonly spec: GatewayErrorSpec) {
    super(spec.message);
  }
}

function openAiJson(body: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "private, no-store",
      Pragma: "no-cache",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders,
    },
  });
}

function openAiError(spec: GatewayErrorSpec): Response {
  return openAiJson(
    {
      error: {
        message: spec.message,
        type: spec.type,
        code: spec.code,
      },
    },
    spec.status,
    spec.headers,
  );
}

/** JSON 404 for unknown subpaths under `/inference/*` (never HTML or plain text). */
export function modelGatewayNotFound(): Response {
  return openAiError({
    status: 404,
    message: "Not found.",
    type: "invalid_request_error",
    code: "not_found",
  });
}

/** JSON 503 OpenAI error envelope for unexpected failures inside the `/inference/*` sub-app. */
export function modelGatewayServiceUnavailable(): Response {
  return openAiError({
    status: 503,
    message: "Service unavailable.",
    type: "service_unavailable_error",
    code: "service_unavailable",
  });
}

/**
 * Isolated Hono sub-app for the OpenAI-compatible inference gateway under `/inference/*`.
 * Keeps cookie CORS middleware and plain-text error handlers completely separated from gateway routes.
 */
export function createInferenceApp(options: ModelGatewayOptions = {}): Hono<{ Bindings: Env }> {
  const inference = new Hono<{ Bindings: Env }>();

  inference.all("/inference/v1/models", (context) =>
    serveOpenAiModels(
      context.req.raw,
      context.env,
      context.executionCtx as ExecutionContext,
      undefined,
      options,
    ),
  );
  inference.all("/inference/v1/chat/completions", (context) =>
    serveOpenAiChatCompletions(
      context.req.raw,
      context.env,
      context.executionCtx as ExecutionContext,
      undefined,
      options,
    ),
  );
  inference.all("/inference/providers/:provider/v1/models", (context) =>
    serveOpenAiModels(
      context.req.raw,
      context.env,
      context.executionCtx as ExecutionContext,
      context.req.param("provider"),
      options,
    ),
  );
  inference.all("/inference/providers/:provider/v1/chat/completions", (context) =>
    serveOpenAiChatCompletions(
      context.req.raw,
      context.env,
      context.executionCtx as ExecutionContext,
      context.req.param("provider"),
      options,
    ),
  );

  inference.notFound(() => modelGatewayNotFound());
  inference.onError(() => modelGatewayServiceUnavailable());
  return inference;
}

/**
 * Resolve a URL-safe `:provider` slug for `/inference/providers/:provider/v1/*`:
 * - `axo-auto` -> virtual auto-routing endpoint
 * - `anthropic`, `openai`, `xai`, `google`, `cloudflare`, `cloudflare-ai-gateway` -> physical provider
 * - `<provider>--<uuid>` or `<provider>:<uuid>` -> explicit account within a multi-account provider
 */
export function parsePinnedProviderSlug(rawSlug: string): PinnedProvider | null {
  const normalized = rawSlug.trim().toLowerCase();
  if (!normalized || normalized.length > 128) return null;
  if (normalized === "axo-auto") return { kind: "auto", slug: "axo-auto" };
  const direct = PROVIDER_SLUG_ALIASES[normalized];
  if (direct) return { kind: "provider", provider: direct, slug: normalized };

  const dashSplit = normalized.indexOf("--");
  const colonSplit = normalized.indexOf(":");
  let base: string;
  let accountId: string;
  if (dashSplit > 0) {
    base = normalized.slice(0, dashSplit);
    accountId = normalized.slice(dashSplit + 2);
  } else if (colonSplit > 0) {
    base = normalized.slice(0, colonSplit);
    accountId = normalized.slice(colonSplit + 1);
  } else {
    return null;
  }
  const provider = PROVIDER_SLUG_ALIASES[base];
  if (!provider || !UUID_RE.test(accountId)) return null;
  return { kind: "provider", provider, accountId: accountId.toLowerCase(), slug: normalized };
}

type OpenAiModelObject = {
  id: string;
  object: "model";
  created: number;
  owned_by: "axo-cloud";
};

function buildOpenAiModelList(
  snapshot: CloudProvidersSnapshot,
  pinned: PinnedProvider | null,
  createdSec: number,
): OpenAiModelObject[] | null {
  const seen = new Set<string>();
  const data: OpenAiModelObject[] = [];
  const push = (id: string) => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    data.push({ id, object: "model", created: createdSec, owned_by: "axo-cloud" });
  };

  if (pinned?.kind === "auto") {
    push(AUTO_MODEL.id);
    return data;
  }

  if (pinned?.kind === "provider") {
    const provider = snapshot.providers.find((p) => p.id === pinned.provider);
    const connected = (provider?.accounts ?? []).filter(
      (account) => account.connected && (!pinned.accountId || account.accountId === pinned.accountId),
    );
    if (connected.length === 0) return null;
    for (const account of connected) {
      if (account.models.length > 0) {
        for (const model of account.models) {
          if (cloudModelPolicyAllows(account.modelPolicy, model.id)) push(model.id);
        }
      } else if (account.defaultModel && cloudModelPolicyAllows(account.modelPolicy, account.defaultModel.model)) {
        push(account.defaultModel.model);
      }
    }
    return data;
  }

  // Aggregate gateway: `axo-auto/automodel` first, then every connected provider's allowed models.
  push(`${AUTO_MODEL.provider}/${AUTO_MODEL.id}`);
  for (const provider of snapshot.providers) {
    const connected = provider.accounts.filter((account) => account.connected);
    if (connected.length === 0) continue;
    const multiAccount = connected.length > 1;
    for (const account of connected) {
      const prefix = multiAccount ? `${provider.id}:${account.accountId}` : provider.id;
      if (account.models.length > 0) {
        for (const model of account.models) {
          if (cloudModelPolicyAllows(account.modelPolicy, model.id)) push(`${prefix}/${model.id}`);
        }
      } else if (account.defaultModel && cloudModelPolicyAllows(account.modelPolicy, account.defaultModel.model)) {
        push(`${prefix}/${account.defaultModel.model}`);
      }
    }
  }
  return data;
}

function extractBearerModelToken(request: Request): ReturnType<typeof parseModelToken> {
  // Strictly ignore Cookie auth on gateway endpoints; only Authorization: Bearer <model token>.
  const header = request.headers.get("Authorization");
  if (!header) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  if (!match) return null;
  return parseModelToken(match[1]!);
}

async function fetchProviderSnapshot(stub: ReturnType<Cloudflare.Exports["AxoAccountDirectory"]["getByName"]>): Promise<CloudProvidersSnapshot> {
  const raw = await stub.cloudProviderRequest({ op: "get" });
  try {
    const plain: unknown = JSON.parse(JSON.stringify(raw));
    return cloudProvidersSnapshotSchema.parse(plain);
  } finally {
    (raw as Partial<Disposable>)[Symbol.dispose]?.();
  }
}

export async function serveOpenAiModels(
  request: Request,
  env: KeyEnvironment,
  ctx: Pick<ExecutionContext, "exports" | "waitUntil">,
  pinnedSlug?: string,
  options: ModelGatewayOptions = {},
): Promise<Response> {
  const now = options.now ?? Date.now;
  const startedAt = now();
  if (request.method !== "GET") {
    return openAiError({
      status: 405,
      message: "Method not allowed.",
      type: "invalid_request_error",
      code: "method_not_allowed",
      headers: { Allow: "GET" },
    });
  }

  const parsedToken = extractBearerModelToken(request);
  if (!parsedToken) {
    return openAiError({
      status: 401,
      message: "Invalid or missing API key.",
      type: "authentication_error",
      code: "invalid_api_key",
      headers: { "WWW-Authenticate": 'Bearer realm="axo-cloud"' },
    });
  }

  const keys = Keyring.parse(env);
  if (!keys) {
    return openAiError({
      status: 503,
      message: "Gateway authentication is unavailable.",
      type: "service_unavailable_error",
      code: "service_unavailable",
    });
  }

  const stub = ctx.exports.AxoAccountDirectory.getByName(parsedToken.accountId);
  const digests = await modelTokenDigests(keys, parsedToken);
  let verified: { status: "unauthorized" } | { status: "ok"; tokenId: string; prefix: string; name: string };
  try {
    const raw = await stub.verifyModelToken(digests);
    try {
      verified = JSON.parse(JSON.stringify(raw)) as typeof verified;
    } finally {
      (raw as Partial<Disposable>)[Symbol.dispose]?.();
    }
  } catch {
    return openAiError({
      status: 503,
      message: "Gateway is temporarily unavailable.",
      type: "service_unavailable_error",
      code: "service_unavailable",
    });
  }

  if (verified.status === "unauthorized") {
    return openAiError({
      status: 401,
      message: "Invalid or revoked API key.",
      type: "authentication_error",
      code: "invalid_api_key",
      headers: { "WWW-Authenticate": 'Bearer realm="axo-cloud"' },
    });
  }

  const requestId = crypto.randomUUID();
  const pinned = pinnedSlug !== undefined ? parsePinnedProviderSlug(pinnedSlug) : null;
  if (pinnedSlug !== undefined && !pinned) {
    ctx.waitUntil(
      stub.recordModelGatewayAudit({
        requestId,
        operation: "models_list",
        tokenId: verified.tokenId,
        tokenPrefix: verified.prefix,
        httpStatus: 404,
        outcome: "error",
        error: "Unknown provider",
        startedAt,
        finishedAt: now(),
      }).catch(() => undefined),
    );
    return openAiError({
      status: 404,
      message: "Unknown provider.",
      type: "invalid_request_error",
      code: "provider_not_found",
    });
  }

  try {
    const snapshot = await fetchProviderSnapshot(stub);
    const data = buildOpenAiModelList(snapshot, pinned, Math.floor(startedAt / 1000));
    if (data === null) {
      ctx.waitUntil(
        stub.recordModelGatewayAudit({
          requestId,
          operation: "models_list",
          tokenId: verified.tokenId,
          tokenPrefix: verified.prefix,
          httpStatus: 404,
          outcome: "error",
          error: "Provider not configured",
          startedAt,
          finishedAt: now(),
        }).catch(() => undefined),
      );
      return openAiError({
        status: 404,
        message: "Provider is not configured for this account.",
        type: "invalid_request_error",
        code: "provider_not_found",
      });
    }
    ctx.waitUntil(
      stub.recordModelGatewayAudit({
        requestId,
        operation: "models_list",
        tokenId: verified.tokenId,
        tokenPrefix: verified.prefix,
        httpStatus: 200,
        outcome: "ok",
        error: null,
        startedAt,
        finishedAt: now(),
      }).catch(() => undefined),
    );
    return openAiJson({ object: "list", data });
  } catch {
    ctx.waitUntil(
      stub.recordModelGatewayAudit({
        requestId,
        operation: "models_list",
        tokenId: verified.tokenId,
        tokenPrefix: verified.prefix,
        httpStatus: 503,
        outcome: "error",
        error: "Catalog unavailable",
        startedAt,
        finishedAt: now(),
      }).catch(() => undefined),
    );
    return openAiError({
      status: 503,
      message: "Model catalog is temporarily unavailable.",
      type: "service_unavailable_error",
      code: "service_unavailable",
    });
  }
}

// ─── OpenAI Chat Completions Request Parsing & Translation ──────────────────

const openAiToolSchema = z.object({
  type: z.literal("function"),
  function: z.object({
    name: z.string().trim().min(1).max(256),
    description: z.string().max(32_768).optional(),
    parameters: z.record(z.string(), z.unknown()).optional(),
  }),
});

const openAiToolChoiceSchema = z.union([
  z.enum(["auto", "none", "required"]),
  z.object({
    type: z.literal("function"),
    function: z.object({
      name: z.string().trim().min(1).max(256),
    }),
  }),
]);

const openAiThinkingSchema = z.union([
  z.enum(["off", "none", "minimal", "low", "medium", "high", "xhigh", "max"]),
  z.object({
    type: z.enum(["enabled", "disabled", "adaptive"]),
    budget_tokens: z.number().int().min(0).max(MAX_TOKENS_CAP).optional(),
  }),
]);

const openAiChatRequestSchema = z.object({
  model: z.string().trim().min(1).max(512),
  messages: z.array(z.record(z.string(), z.unknown())).min(1).max(MAX_MESSAGES),
  stream: z.boolean().optional(),
  stream_options: z.object({
    include_usage: z.boolean().optional(),
  }).optional(),
  tools: z.array(openAiToolSchema).max(MAX_TOOLS).optional(),
  tool_choice: openAiToolChoiceSchema.optional(),
  max_tokens: z.number().int().min(1).max(MAX_TOKENS_CAP).nullable().optional(),
  max_completion_tokens: z.number().int().min(1).max(MAX_TOKENS_CAP).nullable().optional(),
  temperature: z.number().min(0).max(2).nullable().optional(),
  stop: z.union([
    z.string().min(1).max(256),
    z.array(z.string().min(1).max(256)).max(MAX_STOP_SEQUENCES),
  ]).nullable().optional(),
  reasoning_effort: z.enum(["off", "none", "minimal", "low", "medium", "high", "xhigh", "max"]).nullable().optional(),
  thinking: openAiThinkingSchema.nullable().optional(),
  n: z.number().int().min(1).max(1).optional(),
});

type ParsedChatCompletionRequest = {
  model: string;
  system: string;
  messages: CloudMessage[];
  tools: CloudToolDefinition[];
  toolChoice?: CloudToolChoice;
  stream: boolean;
  includeUsage: boolean;
  maxTokens?: number;
  temperature?: number;
  stop?: string[];
  explicitThinking?: ThinkingLevel;
};

function normalizeThinkingLevel(
  reasoningEffort: z.infer<typeof openAiChatRequestSchema>["reasoning_effort"],
  thinking: z.infer<typeof openAiChatRequestSchema>["thinking"],
): ThinkingLevel | undefined {
  const mapString = (value: string): ThinkingLevel => {
    if (value === "none" || value === "off") return "off";
    if (value === "max") return "xhigh";
    if (value === "minimal" || value === "low" || value === "medium" || value === "high" || value === "xhigh") {
      return value;
    }
    return "medium";
  };
  if (reasoningEffort) return mapString(reasoningEffort);
  if (!thinking) return undefined;
  if (typeof thinking === "string") return mapString(thinking);
  if (thinking.type === "disabled") return "off";
  if (thinking.type === "adaptive") return "medium";
  const budget = thinking.budget_tokens;
  if (budget === undefined) return "medium";
  if (budget <= 1024) return "minimal";
  if (budget <= 2048) return "low";
  if (budget <= 4096) return "medium";
  if (budget <= 8192) return "high";
  return "xhigh";
}

function extractTextContent(content: unknown, role: string): string {
  if (content === null || content === undefined) return "";
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) {
    throw new GatewayHttpError({
      status: 400,
      message: `Invalid content format for ${role} message.`,
      type: "invalid_request_error",
      code: "invalid_request",
    });
  }
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item !== "object" || item === null) {
      throw new GatewayHttpError({
        status: 400,
        message: `Invalid content part for ${role} message.`,
        type: "invalid_request_error",
        code: "invalid_request",
      });
    }
    const part = item as Record<string, unknown>;
    if (part.type === "text" && typeof part.text === "string") {
      parts.push(part.text);
    } else if (part.type === "refusal" && typeof part.refusal === "string") {
      parts.push(part.refusal);
    } else {
      throw new GatewayHttpError({
        status: 400,
        message: `Unsupported content part type for ${role} message.`,
        type: "invalid_request_error",
        code: "invalid_request",
      });
    }
  }
  return parts.join("");
}

function parseUserContent(content: unknown): CloudUserContent {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) {
    throw new GatewayHttpError({
      status: 400,
      message: "User message content must be a string or an array of content parts.",
      type: "invalid_request_error",
      code: "invalid_request",
    });
  }
  const parts: CloudUserPart[] = [];
  for (const item of content) {
    if (typeof item !== "object" || item === null) {
      throw new GatewayHttpError({
        status: 400,
        message: "Invalid user message content part.",
        type: "invalid_request_error",
        code: "invalid_request",
      });
    }
    const part = item as Record<string, unknown>;
    if (part.type === "text" && typeof part.text === "string") {
      parts.push({ type: "text", text: part.text });
      continue;
    }
    if (part.type === "image_url") {
      const imageUrl = typeof part.image_url === "string"
        ? part.image_url
        : typeof part.image_url === "object" && part.image_url !== null && typeof (part.image_url as Record<string, unknown>).url === "string"
          ? (part.image_url as Record<string, unknown>).url as string
          : null;
      if (!imageUrl) {
        throw new GatewayHttpError({
          status: 400,
          message: "Invalid image_url content part.",
          type: "invalid_request_error",
          code: "invalid_request",
        });
      }
      const match = DATA_URI_RE.exec(imageUrl);
      if (!match) {
        throw new GatewayHttpError({
          status: 400,
          message: "Only base64 data: URIs are supported for image_url inputs.",
          type: "invalid_request_error",
          code: "invalid_request",
        });
      }
      const mimeType = match[1]!.toLowerCase();
      if (!ALLOWED_IMAGE_MIME_TYPES.has(mimeType)) {
        throw new GatewayHttpError({
          status: 400,
          message: "Unsupported image MIME type.",
          type: "invalid_request_error",
          code: "invalid_request",
        });
      }
      parts.push({ type: "image", mimeType, data: match[2]!.replace(/\s+/g, "") });
      continue;
    }
    if (part.type === "file" && typeof part.file === "object" && part.file !== null) {
      const file = part.file as Record<string, unknown>;
      const fileData = typeof file.file_data === "string" ? file.file_data : null;
      const name = typeof file.filename === "string" && file.filename.trim() ? file.filename.trim() : "attachment";
      const match = fileData ? DATA_URI_RE.exec(fileData) : null;
      if (!match) {
        throw new GatewayHttpError({
          status: 400,
          message: "File content parts require a base64 data: URI in file.file_data.",
          type: "invalid_request_error",
          code: "invalid_request",
        });
      }
      parts.push({ type: "file", mimeType: match[1]!.toLowerCase(), data: match[2]!.replace(/\s+/g, ""), name });
      continue;
    }
    throw new GatewayHttpError({
      status: 400,
      message: "Unsupported user content part type.",
      type: "invalid_request_error",
      code: "invalid_request",
    });
  }
  return parts;
}

function parseToolCallArguments(raw: unknown): Record<string, unknown> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch { /* fall through */ }
    throw new GatewayHttpError({
      status: 400,
      message: "Assistant tool_calls function.arguments must be a valid JSON object string.",
      type: "invalid_request_error",
      code: "invalid_request",
    });
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  throw new GatewayHttpError({
    status: 400,
    message: "Invalid assistant tool_calls function.arguments.",
    type: "invalid_request_error",
    code: "invalid_request",
  });
}

function parseChatCompletionRequest(raw: unknown): ParsedChatCompletionRequest {
  const parsed = openAiChatRequestSchema.safeParse(raw);
  if (!parsed.success) {
    throw new GatewayHttpError({
      status: 400,
      message: "Invalid chat completion request.",
      type: "invalid_request_error",
      code: "invalid_request",
    });
  }
  const body = parsed.data;
  const systemParts: string[] = [];
  const messages: CloudMessage[] = [];
  const toolNameById = new Map<string, string>();

  for (const entry of body.messages) {
    const role = entry.role;
    if (role === "system" || role === "developer") {
      const text = extractTextContent(entry.content, role);
      if (text) systemParts.push(text);
      continue;
    }
    if (role === "user") {
      messages.push({ role: "user", content: parseUserContent(entry.content) });
      continue;
    }
    if (role === "assistant") {
      const parts: CloudContent[] = [];
      const reasoning = typeof entry.reasoning_content === "string"
        ? entry.reasoning_content
        : typeof entry.reasoning === "string"
          ? entry.reasoning
          : "";
      if (reasoning) parts.push({ type: "thinking", thinking: reasoning });
      const text = extractTextContent(entry.content, "assistant");
      if (text) parts.push({ type: "text", text });
      let hasToolCalls = false;
      if (entry.tool_calls !== undefined && entry.tool_calls !== null) {
        if (!Array.isArray(entry.tool_calls)) {
          throw new GatewayHttpError({
            status: 400,
            message: "Assistant tool_calls must be an array.",
            type: "invalid_request_error",
            code: "invalid_request",
          });
        }
        for (const rawCall of entry.tool_calls) {
          if (typeof rawCall !== "object" || rawCall === null) {
            throw new GatewayHttpError({
              status: 400,
              message: "Invalid assistant tool_call entry.",
              type: "invalid_request_error",
              code: "invalid_request",
            });
          }
          const call = rawCall as Record<string, unknown>;
          const fn = typeof call.function === "object" && call.function !== null
            ? (call.function as Record<string, unknown>)
            : null;
          const id = typeof call.id === "string" ? call.id.trim() : "";
          const name = fn && typeof fn.name === "string" ? fn.name.trim() : "";
          if (!id || !name) {
            throw new GatewayHttpError({
              status: 400,
              message: "Assistant tool_calls entries require non-empty id and function.name.",
              type: "invalid_request_error",
              code: "invalid_request",
            });
          }
          const args = parseToolCallArguments(fn?.arguments);
          toolNameById.set(id, name);
          parts.push({ type: "toolCall", id, name, arguments: args });
          hasToolCalls = true;
        }
      }
      messages.push({
        role: "assistant",
        content: parts,
        usage: { ...ZERO_USAGE },
        stopReason: hasToolCalls ? "toolUse" : "stop",
        provider: "",
        model: "",
        timestamp: 0,
      });
      continue;
    }
    if (role === "tool") {
      const toolCallId = typeof entry.tool_call_id === "string" ? entry.tool_call_id.trim() : "";
      if (!toolCallId) {
        throw new GatewayHttpError({
          status: 400,
          message: "Tool messages require a non-empty tool_call_id.",
          type: "invalid_request_error",
          code: "invalid_request",
        });
      }
      const explicitName = typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : undefined;
      const toolName = explicitName ?? toolNameById.get(toolCallId) ?? "tool";
      const content = extractTextContent(entry.content, "tool");
      messages.push({ role: "toolResult", toolCallId, toolName, content });
      continue;
    }
    throw new GatewayHttpError({
      status: 400,
      message: "Unsupported message role.",
      type: "invalid_request_error",
      code: "invalid_request",
    });
  }

  if (messages.length === 0) {
    throw new GatewayHttpError({
      status: 400,
      message: "At least one non-system message is required.",
      type: "invalid_request_error",
      code: "invalid_request",
    });
  }

  const tools: CloudToolDefinition[] = (body.tools ?? []).map((tool) => ({
    name: tool.function.name,
    description: tool.function.description ?? "",
    inputSchema: tool.function.parameters ?? { type: "object", properties: {} },
  }));

  const toolChoice: CloudToolChoice | undefined = body.tool_choice
    ? typeof body.tool_choice === "string"
      ? body.tool_choice
      : { type: "function", name: body.tool_choice.function.name }
    : undefined;

  const stop = body.stop === undefined || body.stop === null
    ? undefined
    : typeof body.stop === "string"
      ? [body.stop]
      : body.stop.length > 0
        ? body.stop
        : undefined;

  const maxTokens = body.max_completion_tokens ?? body.max_tokens ?? undefined;
  const temperature = body.temperature ?? undefined;
  const explicitThinking = normalizeThinkingLevel(body.reasoning_effort, body.thinking);

  return {
    model: body.model,
    system: systemParts.join("\n\n"),
    messages,
    tools,
    ...(toolChoice !== undefined ? { toolChoice } : {}),
    stream: body.stream ?? false,
    includeUsage: body.stream_options?.include_usage === true,
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(temperature !== undefined ? { temperature } : {}),
    ...(stop !== undefined ? { stop } : {}),
    ...(explicitThinking !== undefined ? { explicitThinking } : {}),
  };
}

// ─── Route Resolution (Aggregate & Provider-Pinned) ─────────────────────────

type ResolvedRoutePlan = {
  targets: CloudRouteTarget[];
  pinnedRouter: boolean;
  responseModel: (target: CloudRouteTarget) => string;
};

function hasKnownProviderPrefix(model: string): boolean {
  const slash = model.indexOf("/");
  if (slash <= 0) return false;
  const head = model.slice(0, slash).toLowerCase();
  if (KNOWN_PROVIDER_PREFIXES.has(head)) return true;
  const colon = head.indexOf(":");
  if (colon > 0) {
    const providerPart = head.slice(0, colon);
    const accountPart = head.slice(colon + 1);
    if (KNOWN_PROVIDER_PREFIXES.has(providerPart) && UUID_RE.test(accountPart)) return true;
  }
  return false;
}

function normalizeProviderPrefix(rawPrefix: string): string | null {
  const lower = rawPrefix.toLowerCase();
  if (lower === "axo-auto") return "axo-auto";
  const direct = PROVIDER_SLUG_ALIASES[lower];
  if (direct) return direct;
  const colon = lower.indexOf(":");
  if (colon > 0) {
    const base = PROVIDER_SLUG_ALIASES[lower.slice(0, colon)];
    const accountId = lower.slice(colon + 1);
    if (base && UUID_RE.test(accountId)) return `${base}:${accountId}`;
  }
  return null;
}

function applyExplicitThinking(
  targets: CloudRouteTarget[],
  explicitThinking: ThinkingLevel | undefined,
): CloudRouteTarget[] {
  if (!explicitThinking) return targets;
  const normalized = explicitThinking === "max" ? "xhigh" : explicitThinking;
  return targets.map((target) => ({ ...target, thinking: normalized }));
}

function policyErrorMessage(provider: string, model: string, reason: "forbidden" | "not_allowed"): string {
  return reason === "forbidden"
    ? `Model "${model}" is forbidden by the ${provider} model policy.`
    : `Model "${model}" is not in the allowed models for provider ${provider}.`;
}

function rejectPolicy(provider: string, model: string, reason: "forbidden" | "not_allowed" | null): void {
  if (!reason) return;
  throw new GatewayHttpError({
    status: 403,
    message: policyErrorMessage(provider, model, reason),
    type: "permission_error",
    code: "model_not_allowed",
  });
}

function strongestPolicyReason(
  accounts: ReadonlyArray<{ modelPolicy: Parameters<typeof cloudModelPolicyReason>[0] }>,
  model: string,
): "forbidden" | "not_allowed" | null {
  const reasons = accounts.map((account) => cloudModelPolicyReason(account.modelPolicy, model)).filter((reason): reason is "forbidden" | "not_allowed" => reason !== null);
  if (reasons.length === 0) return null;
  return reasons.includes("forbidden") ? "forbidden" : "not_allowed";
}

function resolveAutoTargets(
  snapshot: CloudProvidersSnapshot,
  explicitThinking: ThinkingLevel | undefined,
): CloudRouteTarget[] {
  const rawTargets = cloudRouteChain(snapshot, AUTO_MODEL, explicitThinking, { ignoreModelPolicy: true });
  if (rawTargets.length === 0) {
    throw new GatewayHttpError({
      status: 503,
      message: "No primary route is configured for axo-auto/automodel.",
      type: "service_unavailable_error",
      code: "no_routes_configured",
    });
  }
  const allowed = rawTargets.filter((target) => modelPolicyAllowsTarget(snapshot, target));
  if (allowed.length === 0) {
    throw new GatewayHttpError({
      status: 403,
      message: "All configured axo-auto/automodel targets are blocked by provider model policy.",
      type: "permission_error",
      code: "model_not_allowed",
    });
  }
  return applyExplicitThinking(allowed, explicitThinking);
}

function resolveGatewayTargets(
  snapshot: CloudProvidersSnapshot,
  requestedModel: string,
  pinned: PinnedProvider | null,
  explicitThinking: ThinkingLevel | undefined,
): ResolvedRoutePlan {
  if (pinned?.kind === "auto") {
    if (requestedModel === AUTO_MODEL.id || requestedModel === `${AUTO_MODEL.provider}/${AUTO_MODEL.id}`) {
      const targets = resolveAutoTargets(snapshot, explicitThinking);
      return {
        targets,
        pinnedRouter: false,
        responseModel: (target) => `${target.provider}/${target.model}`,
      };
    }
    if (hasKnownProviderPrefix(requestedModel)) {
      throw new GatewayHttpError({
        status: 400,
        message: "Model provider prefix does not match pinned provider axo-auto.",
        type: "invalid_request_error",
        code: "provider_mismatch",
      });
    }
    throw new GatewayHttpError({
      status: 404,
      message: "Model not found for provider axo-auto. Expected automodel.",
      type: "invalid_request_error",
      code: "model_not_found",
    });
  }

  if (pinned?.kind === "provider") {
    const providerDef = snapshot.providers.find((p) => p.id === pinned.provider);
    const connected = (providerDef?.accounts ?? []).filter(
      (account) => account.connected && (!pinned.accountId || account.accountId === pinned.accountId),
    );
    if (connected.length === 0) {
      throw new GatewayHttpError({
        status: 404,
        message: "Provider is not configured for this account.",
        type: "invalid_request_error",
        code: "provider_not_found",
      });
    }

    let bareModel = requestedModel;
    let accountId = pinned.accountId;
    if (pinned.provider === "cloudflare") {
      const lowerModel = requestedModel.toLowerCase();
      const aliases = ["cloudflare", "cloudflare-ai-gateway"] as const;
      let stripped = false;
      for (const alias of aliases) {
        if (lowerModel.startsWith(`${alias}/`)) {
          bareModel = requestedModel.slice(alias.length + 1);
          stripped = true;
          break;
        }
        const match = new RegExp(`^${alias}:([0-9a-f-]{36})/`, "i").exec(requestedModel);
        if (match) {
          const prefixAccountId = match[1]!.toLowerCase();
          const allowed = accountId ? accountId === prefixAccountId : connected.some((a) => a.accountId === prefixAccountId);
          if (!allowed) {
            throw new GatewayHttpError({
              status: 400,
              message: "Model provider prefix does not match pinned provider cloudflare.",
              type: "invalid_request_error",
              code: "provider_mismatch",
            });
          }
          accountId = prefixAccountId;
          bareModel = requestedModel.slice(match[0].length);
          stripped = true;
          break;
        }
      }
      if (!stripped && (
        lowerModel.startsWith("axo-auto/") ||
        /^(?:anthropic|openai|xai|google):[0-9a-f-]{36}\//i.test(requestedModel)
      )) {
        throw new GatewayHttpError({
          status: 400,
          message: "Model provider prefix does not match pinned provider cloudflare.",
          type: "invalid_request_error",
          code: "provider_mismatch",
        });
      }
    } else {
      const lowerModel = requestedModel.toLowerCase();
      const ownPrefix = `${pinned.provider}/`;
      if (lowerModel.startsWith(ownPrefix)) {
        bareModel = requestedModel.slice(ownPrefix.length);
      } else {
        const match = new RegExp(`^${pinned.provider}:([0-9a-f-]{36})/`, "i").exec(requestedModel);
        if (match) {
          const prefixAccountId = match[1]!.toLowerCase();
          const allowed = accountId ? accountId === prefixAccountId : connected.some((a) => a.accountId === prefixAccountId);
          if (!allowed) {
            throw new GatewayHttpError({
              status: 400,
              message: `Model provider prefix does not match pinned provider ${pinned.provider}.`,
              type: "invalid_request_error",
              code: "provider_mismatch",
            });
          }
          accountId = prefixAccountId;
          bareModel = requestedModel.slice(match[0].length);
        } else if (hasKnownProviderPrefix(requestedModel)) {
          throw new GatewayHttpError({
            status: 400,
            message: `Model provider prefix does not match pinned provider ${pinned.provider}.`,
            type: "invalid_request_error",
            code: "provider_mismatch",
          });
        }
      }
    }

    if (!bareModel) {
      throw new GatewayHttpError({
        status: 400,
        message: "Model id must not be empty.",
        type: "invalid_request_error",
        code: "invalid_request",
      });
    }

    const selector = accountId ? `${pinned.provider}:${accountId}` : pinned.provider;
    let target = selectedTarget(snapshot, { provider: selector, id: bareModel }, explicitThinking);
    if (!target && !accountId && connected.length > 1) {
      const matching = connected.filter((account) => account.models.some((m) => m.id === bareModel));
      if (matching.length === 0) {
        if (connected.every((account) => !cloudModelPolicyAllows(account.modelPolicy, bareModel))) {
          rejectPolicy(pinned.provider, bareModel, strongestPolicyReason(connected, bareModel));
        }
      } else {
        const allowedMatching = matching.filter((account) => cloudModelPolicyAllows(account.modelPolicy, bareModel));
        if (allowedMatching.length === 0) {
          rejectPolicy(pinned.provider, bareModel, strongestPolicyReason(matching, bareModel));
        }
        if (allowedMatching.length > 1) {
          throw new GatewayHttpError({
            status: 400,
            message: "Multiple accounts are connected for this provider; specify a provider account slug.",
            type: "invalid_request_error",
            code: "ambiguous_provider_account",
          });
        }
        target = selectedTarget(
          snapshot,
          { provider: `${pinned.provider}:${allowedMatching[0]!.accountId}`, id: bareModel },
          explicitThinking,
        );
      }
    }
    if (!target) {
      if (accountId || connected.length === 1) {
        const account = accountId ? connected.find((a) => a.accountId === accountId) : connected[0];
        if (account) rejectPolicy(pinned.provider, bareModel, cloudModelPolicyReason(account.modelPolicy, bareModel));
      }
      throw new GatewayHttpError({
        status: 404,
        message: "Model not found for this provider.",
        type: "invalid_request_error",
        code: "model_not_found",
      });
    }
    rejectPolicy(pinned.provider, bareModel, modelPolicyRejectsTarget(snapshot, target));
    const unavailable = targetUnavailable(snapshot, target, Date.now(), {
      allowEmptyCatalog: true,
      ignoreCooldown: true,
    });
    if (unavailable) {
      throw new GatewayHttpError({
        status: 404,
        message: "Model is not available for this provider.",
        type: "invalid_request_error",
        code: "model_not_found",
      });
    }

    const effectiveTarget: CloudRouteTarget = {
      ...target,
      thinking: target.thinking ?? "off",
    };
    return {
      targets: [effectiveTarget],
      pinnedRouter: true,
      responseModel: (resolved) => resolved.model,
    };
  }

  // Aggregate gateway (`/inference/v1/chat/completions`)
  if (requestedModel === `${AUTO_MODEL.provider}/${AUTO_MODEL.id}`) {
    const targets = resolveAutoTargets(snapshot, explicitThinking);
    return {
      targets,
      pinnedRouter: false,
      responseModel: (target) => `${target.provider}/${target.model}`,
    };
  }

  const slash = requestedModel.indexOf("/");
  if (slash <= 0 || slash === requestedModel.length - 1) {
    throw new GatewayHttpError({
      status: 400,
      message: "Model must be qualified as <provider>/<model> or axo-auto/automodel.",
      type: "invalid_request_error",
      code: "invalid_request",
    });
  }
  const rawProviderPart = requestedModel.slice(0, slash);
  const modelId = requestedModel.slice(slash + 1);
  const normalizedProvider = normalizeProviderPrefix(rawProviderPart);
  if (!normalizedProvider || normalizedProvider === "axo-auto") {
    throw new GatewayHttpError({
      status: 404,
      message: "Model not found.",
      type: "invalid_request_error",
      code: "model_not_found",
    });
  }

  const baseProvider = normalizedProvider.split(":")[0]!;
  if (!cloudProviderIdSchema.safeParse(baseProvider).success) {
    throw new GatewayHttpError({
      status: 404,
      message: "Model not found.",
      type: "invalid_request_error",
      code: "model_not_found",
    });
  }

  const primaryTarget = selectedTarget(snapshot, { provider: normalizedProvider, id: modelId }, explicitThinking);
  if (!primaryTarget) {
    const providerDef = snapshot.providers.find((p) => p.id === baseProvider);
    const connectedCount = providerDef?.accounts.filter((a) => a.connected).length ?? 0;
    if (!normalizedProvider.includes(":") && connectedCount > 1) {
      throw new GatewayHttpError({
        status: 400,
        message: "Multiple accounts are connected for this provider; qualify the model as <provider>:<accountId>/<model>.",
        type: "invalid_request_error",
        code: "ambiguous_provider_account",
      });
    }
    throw new GatewayHttpError({
      status: 404,
      message: "Model not found.",
      type: "invalid_request_error",
      code: "model_not_found",
    });
  }

  const primaryAccount = snapshot.providers
    .find((p) => p.id === primaryTarget.provider)
    ?.accounts.find((a) => a.accountId === primaryTarget.accountId);
  rejectPolicy(baseProvider, modelId, cloudModelPolicyReason(primaryAccount?.modelPolicy, modelId));

  const primaryUnavailable = targetUnavailable(snapshot, primaryTarget, Date.now(), {
    allowEmptyCatalog: true,
    ignoreCooldown: true,
  });
  if (primaryUnavailable) {
    throw new GatewayHttpError({
      status: 404,
      message: "Model is not available for this account.",
      type: "invalid_request_error",
      code: "model_not_found",
    });
  }

  const rawChain = cloudRouteChain(snapshot, { provider: normalizedProvider, id: modelId }, explicitThinking, { ignoreModelPolicy: true });
  const chain = rawChain.filter((target) => modelPolicyAllowsTarget(snapshot, target));
  const targets = explicitThinking
    ? chain.map((target, index) => (index === 0 ? { ...target, thinking: explicitThinking === "max" ? "xhigh" : explicitThinking } : target))
    : chain;

  return {
    targets,
    pinnedRouter: true,
    responseModel: (target) => `${target.provider}/${target.model}`,
  };
}

// ─── CloudAssistantMessage -> OpenAI Chat Completions Mapping ───────────────

function mapFinishReason(stopReason: CloudAssistantMessage["stopReason"]): "stop" | "tool_calls" | "length" {
  if (stopReason === "toolUse") return "tool_calls";
  if (stopReason === "length") return "length";
  return "stop";
}

function openAiUsage(usage: CloudAssistantMessage["usage"]) {
  const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
  const completionTokens = usage.output;
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
    ...(usage.cacheRead > 0 ? { prompt_tokens_details: { cached_tokens: usage.cacheRead } } : {}),
  };
}

function auditUsageOf(usage: CloudAssistantMessage["usage"]): ModelTokenAuditUsage {
  const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
  const completionTokens = usage.output;
  return {
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    ...(usage.cacheRead > 0 ? { cacheReadTokens: usage.cacheRead } : {}),
    ...(usage.cacheWrite > 0 ? { cacheWriteTokens: usage.cacheWrite } : {}),
  };
}

function extractText(message: CloudAssistantMessage): string {
  return message.content
    .filter((part): part is Extract<CloudContent, { type: "text" }> => part.type === "text")
    .map((part) => part.text)
    .join("");
}

function extractThinking(message: CloudAssistantMessage): string {
  return message.content
    .filter((part): part is Extract<CloudContent, { type: "thinking" }> => part.type === "thinking" && part.thinking.length > 0)
    .map((part) => part.thinking)
    .join("\n");
}

function extractToolCalls(message: CloudAssistantMessage) {
  return message.content
    .filter((part): part is Extract<CloudContent, { type: "toolCall" }> => part.type === "toolCall")
    .map((call) => ({
      id: call.id,
      type: "function" as const,
      function: {
        name: call.name,
        arguments: JSON.stringify(call.arguments),
      },
    }));
}

function buildCompletionResponse(
  completionId: string,
  createdSec: number,
  model: string,
  message: CloudAssistantMessage,
) {
  const text = extractText(message);
  const reasoning = extractThinking(message);
  const toolCalls = extractToolCalls(message);
  return {
    id: completionId,
    object: "chat.completion",
    created: createdSec,
    model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: toolCalls.length > 0 && text.length === 0 ? null : text,
          ...(reasoning.length > 0 ? { reasoning_content: reasoning } : {}),
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: mapFinishReason(message.stopReason),
      },
    ],
    usage: openAiUsage(message.usage),
  };
}

const MAX_UPSTREAM_RETRY_AFTER_SECONDS = 300;
const MAX_COOLDOWN_RETRY_AFTER_SECONDS = 86_400;

function retryAfterHeaders(retryAfterMs: number | undefined, maxSeconds = MAX_UPSTREAM_RETRY_AFTER_SECONDS): Record<string, string> {
  if (retryAfterMs === undefined) return {};
  return { "Retry-After": String(Math.min(maxSeconds, Math.max(1, Math.ceil(retryAfterMs / 1000)))) };
}

function transientRetryAfterMs(upstreamRetryAfterMs: number | undefined, policyCooldownMs: number | undefined): number {
  if (upstreamRetryAfterMs !== undefined) {
    return Math.min(MAX_UPSTREAM_RETRY_AFTER_SECONDS * 1000, Math.max(1_000, upstreamRetryAfterMs, policyCooldownMs ?? 0));
  }
  return cloudTransientCooldownMs(policyCooldownMs);
}

function quotaExhaustedSpec(): GatewayErrorSpec {
  return {
    status: 402,
    message: "Upstream provider quota or credits exhausted. Check the provider account or switch models.",
    type: "insufficient_quota",
    code: "upstream_quota_exhausted",
  };
}

function attemptStatus(attempt: { statusCode?: number; outcome: string }): number | undefined {
  if (attempt.statusCode !== undefined) return attempt.statusCode;
  const match = /^provider HTTP (\d{3})$/.exec(attempt.outcome);
  return match ? Number(match[1]) : undefined;
}

function classifyExhaustedError(error: CloudRoutesExhausted, policyCooldownMs?: number): GatewayErrorSpec {
  const tried = error.attempts.filter((attempt) => attempt.tried);
  if (tried.length === 0) {
    if (error.attempts.some((attempt) => attempt.outcome.startsWith("model not allowed by policy"))) {
      return {
        status: 403,
        message: "Requested model is blocked by provider model policy.",
        type: "permission_error",
        code: "model_not_allowed",
      };
    }
    if (error.attempts.some((attempt) => attempt.outcome === "model unavailable")) {
      return {
        status: 404,
        message: "Requested model is not available.",
        type: "invalid_request_error",
        code: "model_not_found",
      };
    }
    if (error.attempts.some((attempt) => attempt.outcome === "cooldown active")) {
      const cooldownAttempts = error.attempts.filter((attempt) => attempt.outcome === "cooldown active");
      if (cooldownAttempts.some((attempt) => attemptStatus(attempt) === 402)) return quotaExhaustedSpec();
      const remaining = cooldownAttempts
        .filter((attempt) => attempt.retryAfterMs !== undefined)
        .map((attempt) => attempt.retryAfterMs!);
      return {
        status: 503,
        message: "All configured provider routes are temporarily in cooldown. Try again later.",
        type: "service_unavailable_error",
        code: "routes_in_cooldown",
        headers: retryAfterHeaders(remaining.length > 0 ? Math.min(...remaining) : undefined, MAX_COOLDOWN_RETRY_AFTER_SECONDS),
      };
    }
    return {
      status: 503,
      message: "No configured provider route is currently available.",
      type: "service_unavailable_error",
      code: "no_routes_available",
    };
  }

  const last = tried.at(-1)!;
  const upstreamStatus = attemptStatus(last);
  if (tried.some((attempt) => attemptStatus(attempt) === 402)) return quotaExhaustedSpec();
  if (upstreamStatus === 429) {
    return {
      status: 429,
      message: "Upstream provider rate limit exceeded.",
      type: "rate_limit_error",
      code: "upstream_rate_limited",
      headers: retryAfterHeaders(transientRetryAfterMs(last.retryAfterMs, policyCooldownMs)),
    };
  }
  if (upstreamStatus === 401 || upstreamStatus === 403) {
    return {
      status: 502,
      message: "Upstream provider authentication failed. Reconnect the provider in Axo Cloud settings.",
      type: "upstream_error",
      code: "upstream_auth_error",
    };
  }
  if (upstreamStatus === 404) {
    return {
      status: 404,
      message: "Requested model was not found by the upstream provider.",
      type: "invalid_request_error",
      code: "model_not_found",
    };
  }
  if (upstreamStatus === 400 || upstreamStatus === 422) {
    return {
      status: 400,
      message: "Upstream provider rejected the request parameters.",
      type: "invalid_request_error",
      code: "upstream_bad_request",
    };
  }
  return {
    status: upstreamStatus && upstreamStatus >= 500 && upstreamStatus <= 599 ? 502 : 503,
    message: "Upstream provider failed to complete the request.",
    type: "upstream_error",
    code: "upstream_unavailable",
    headers: retryAfterHeaders(transientRetryAfterMs(last.retryAfterMs, policyCooldownMs)),
  };
}

// ─── POST /inference/v1/chat/completions & /providers/:provider/v1/chat/completions ─

export async function serveOpenAiChatCompletions(
  request: Request,
  env: KeyEnvironment,
  ctx: Pick<ExecutionContext, "exports" | "waitUntil">,
  pinnedSlug?: string,
  options: ModelGatewayOptions = {},
): Promise<Response> {
  const now = options.now ?? Date.now;
  const startedAt = now();
  if (request.method !== "POST") {
    return openAiError({
      status: 405,
      message: "Method not allowed.",
      type: "invalid_request_error",
      code: "method_not_allowed",
      headers: { Allow: "POST" },
    });
  }

  const parsedToken = extractBearerModelToken(request);
  if (!parsedToken) {
    return openAiError({
      status: 401,
      message: "Invalid or missing API key.",
      type: "authentication_error",
      code: "invalid_api_key",
      headers: { "WWW-Authenticate": 'Bearer realm="axo-cloud"' },
    });
  }

  const keys = Keyring.parse(env);
  if (!keys) {
    return openAiError({
      status: 503,
      message: "Gateway authentication is unavailable.",
      type: "service_unavailable_error",
      code: "service_unavailable",
    });
  }

  const requestId = crypto.randomUUID();
  const stub = ctx.exports.AxoAccountDirectory.getByName(parsedToken.accountId);
  const digests = await modelTokenDigests(keys, parsedToken);

  let verified: { status: "unauthorized" } | { status: "ok"; tokenId: string; prefix: string; name: string };
  try {
    const raw = await stub.verifyModelToken(digests);
    try {
      verified = JSON.parse(JSON.stringify(raw)) as typeof verified;
    } finally {
      (raw as Partial<Disposable>)[Symbol.dispose]?.();
    }
  } catch {
    return openAiError({
      status: 503,
      message: "Gateway is temporarily unavailable.",
      type: "service_unavailable_error",
      code: "service_unavailable",
    });
  }

  if (verified.status === "unauthorized") {
    return openAiError({
      status: 401,
      message: "Invalid or revoked API key.",
      type: "authentication_error",
      code: "invalid_api_key",
      headers: { "WWW-Authenticate": 'Bearer realm="axo-cloud"' },
    });
  }

  let auditRecorded = false;
  const finishRequest = async (audit: Omit<ModelGatewayAuditEntry, "requestId" | "operation" | "tokenId" | "tokenPrefix" | "startedAt" | "finishedAt">) => {
    if (auditRecorded) return;
    auditRecorded = true;
    await stub.recordModelGatewayAudit({
      requestId,
      operation: "chat_completions",
      tokenId: verified.tokenId,
      tokenPrefix: verified.prefix,
      startedAt,
      finishedAt: now(),
      ...audit,
    }).catch(() => undefined);
  };

  let requestedModel: string | undefined;
  let streamFlag: boolean | undefined;
  let gatewaySnapshot: CloudProvidersSnapshot | undefined;

  try {
    const pinned = pinnedSlug !== undefined ? parsePinnedProviderSlug(pinnedSlug) : null;
    if (pinnedSlug !== undefined && !pinned) {
      throw new GatewayHttpError({
        status: 404,
        message: "Unknown provider.",
        type: "invalid_request_error",
        code: "provider_not_found",
      });
    }

    const rawBody = await readBoundedJson(request, MAX_CHAT_BODY_BYTES);
    if (rawBody === "too_large") {
      throw new GatewayHttpError({
        status: 413,
        message: `Request body exceeds ${MAX_CHAT_BODY_BYTES} byte limit.`,
        type: "invalid_request_error",
        code: "request_too_large",
      });
    }
    if (rawBody === "invalid") {
      throw new GatewayHttpError({
        status: 400,
        message: "Request body must be valid UTF-8 JSON.",
        type: "invalid_request_error",
        code: "invalid_json",
      });
    }

    const parsed = parseChatCompletionRequest(rawBody);
    requestedModel = parsed.model;
    streamFlag = parsed.stream;

    const snapshot = await fetchProviderSnapshot(stub);
    gatewaySnapshot = snapshot;
    const plan = resolveGatewayTargets(snapshot, parsed.model, pinned, parsed.explicitThinking);

    const routingAccount: CloudRoutingAccount = {
      resolveCloudProvider: async (provider, accountId) => {
        const res = await stub.resolveCloudProvider(provider, accountId);
        if (!res) return null;
        try {
          return JSON.parse(JSON.stringify(res));
        } finally {
          (res as Partial<Disposable>)[Symbol.dispose]?.();
        }
      },
      recordCloudProviderCooldown: (target, failure) => stub.recordCloudProviderCooldown(target, failure),
      clearCloudProviderCooldown: (target, expected) => stub.clearCloudProviderCooldown(target, expected),
    };

    const completionId = `chatcmpl-${requestId.replaceAll("-", "")}`;
    const createdSec = Math.floor(startedAt / 1000);

    // ── Non-streaming path ──────────────────────────────────────────────────
    if (!parsed.stream) {
      const controller = new AbortController();
      const onRequestAbort = () => controller.abort();
      request.signal.addEventListener("abort", onRequestAbort, { once: true });
      let dispatchedTarget: CloudRouteTarget | undefined;
      try {
        const router = new CloudRunRouter(
          plan.targets,
          routingAccount,
          () => fetchProviderSnapshot(stub),
          controller.signal,
          { pinned: plan.pinnedRouter },
        );
        const message = await router.complete(
          (target, resolved) => streamCloudCompletion({
            resolved,
            model: target.model,
            thinking: target.thinking ?? "off",
            messages: parsed.messages,
            tools: parsed.tools,
            ...(parsed.toolChoice !== undefined ? { toolChoice: parsed.toolChoice } : {}),
            ...(parsed.maxTokens !== undefined ? { maxTokens: parsed.maxTokens } : {}),
            ...(parsed.temperature !== undefined ? { temperature: parsed.temperature } : {}),
            ...(parsed.stop !== undefined ? { stop: parsed.stop } : {}),
            system: parsed.system,
            signal: controller.signal,
            ...(options.fetcher ? { fetcher: options.fetcher } : {}),
            onDelta: () => {},
          }),
          (target) => { dispatchedTarget = target; },
        );
        const resolvedModelStr = plan.responseModel(dispatchedTarget ?? {
          provider: message.provider as CloudProviderId,
          accountId: message.accountId ?? "",
          model: message.model,
        });
        const responsePayload = buildCompletionResponse(completionId, createdSec, resolvedModelStr, message);
        await finishRequest({
          requestedModel: parsed.model,
          resolvedProvider: message.provider,
          resolvedModel: message.model,
          stream: false,
          httpStatus: 200,
          outcome: "ok",
          error: null,
          usage: auditUsageOf(message.usage),
        });
        return openAiJson(responsePayload, 200, {
          "X-Axo-Resolved-Model": `${message.provider}/${message.model}`,
        });
      } finally {
        request.signal.removeEventListener("abort", onRequestAbort);
      }
    }

    // ── Streaming (SSE) path ────────────────────────────────────────────────
    // Handshake: wait until the first content/thinking delta (or clean completion) before
    // opening the HTTP 200 text/event-stream response, so pre-content upstream failures
    // transparently fail over via CloudRunRouter and return proper HTTP 4xx/5xx JSON errors.
    const encoder = new TextEncoder();
    const controller = new AbortController();
    const onRequestAbort = () => controller.abort();
    request.signal.addEventListener("abort", onRequestAbort, { once: true });

    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
    let streamClosed = false;
    const sseStream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        streamController = ctrl;
      },
      cancel() {
        streamClosed = true;
        controller.abort();
      },
    });

    const writeFrame = (payload: string) => {
      if (streamClosed || !streamController) return;
      try {
        streamController.enqueue(encoder.encode(`data: ${payload}\n\n`));
      } catch {
        streamClosed = true;
      }
    };
    const closeStream = () => {
      if (streamClosed || !streamController) return;
      streamClosed = true;
      try {
        streamController.close();
      } catch { /* already closed */ }
    };

    type StreamStart =
      | { ok: true; resolvedHeader: string }
      | { ok: false; error: GatewayErrorSpec };
    let resolveStarted!: (outcome: StreamStart) => void;
    const started = new Promise<StreamStart>((resolve) => { resolveStarted = resolve; });
    let startSettled = false;
    const settleStart = (outcome: StreamStart) => {
      if (startSettled) return;
      startSettled = true;
      resolveStarted(outcome);
    };

    const background = (async () => {
      let streamOpened = false;
      let activeResponseModel = parsed.model;
      let activeResolvedProvider: string | undefined;
      let activeResolvedModel: string | undefined;
      let lastUsage: CloudAssistantMessage["usage"] | undefined;
      let midStreamFailed = false;

      const emitChunk = (
        delta: Record<string, unknown>,
        finishReason: "stop" | "tool_calls" | "length" | null,
      ) => {
        writeFrame(JSON.stringify({
          id: completionId,
          object: "chat.completion.chunk",
          created: createdSec,
          model: activeResponseModel,
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        }));
      };

      const openStream = (target: CloudRouteTarget) => {
        if (streamOpened) return;
        streamOpened = true;
        activeResponseModel = plan.responseModel(target);
        activeResolvedProvider = target.provider;
        activeResolvedModel = target.model;
        settleStart({ ok: true, resolvedHeader: `${target.provider}/${target.model}` });
        emitChunk({ role: "assistant", content: "" }, null);
      };

      try {
        const router = new CloudRunRouter(
          plan.targets,
          routingAccount,
          () => fetchProviderSnapshot(stub),
          controller.signal,
          { pinned: plan.pinnedRouter },
        );

        let emittedTextLen = 0;
        let emittedThinkingLen = 0;

        const message = await router.complete(
          async (target, resolved) => {
            emittedTextLen = 0;
            emittedThinkingLen = 0;
            const attempt = await streamCloudCompletion({
              resolved,
              model: target.model,
              thinking: target.thinking ?? "off",
              messages: parsed.messages,
              tools: parsed.tools,
              ...(parsed.toolChoice !== undefined ? { toolChoice: parsed.toolChoice } : {}),
              ...(parsed.maxTokens !== undefined ? { maxTokens: parsed.maxTokens } : {}),
              ...(parsed.temperature !== undefined ? { temperature: parsed.temperature } : {}),
              ...(parsed.stop !== undefined ? { stop: parsed.stop } : {}),
              system: parsed.system,
              signal: controller.signal,
              ...(options.fetcher ? { fetcher: options.fetcher } : {}),
              onDelta: (deltaMsg) => {
                if (deltaMsg.stopReason === "error" || deltaMsg.stopReason === "aborted") return;
                const fullThinking = extractThinking(deltaMsg);
                const fullText = extractText(deltaMsg);
                if (fullThinking.length > emittedThinkingLen) {
                  openStream(target);
                  emitChunk({ reasoning_content: fullThinking.slice(emittedThinkingLen) }, null);
                  emittedThinkingLen = fullThinking.length;
                }
                if (fullText.length > emittedTextLen) {
                  openStream(target);
                  emitChunk({ content: fullText.slice(emittedTextLen) }, null);
                  emittedTextLen = fullText.length;
                }
              },
            });

            // Once bytes have been sent to the client on HTTP 200 SSE, never silently fail over
            // and splice a second model's output into the same completion.
            if (streamOpened && (attempt.stopReason === "error" || attempt.stopReason === "aborted")) {
              if (!request.signal.aborted && attempt.stopReason === "error") {
                await routingAccount.recordCloudProviderCooldown(target, safeCloudFailure(attempt)).catch(() => undefined);
              }
              midStreamFailed = true;
              controller.abort();
            }
            return attempt;
          },
          (target) => {
            activeResponseModel = plan.responseModel(target);
            activeResolvedProvider = target.provider;
            activeResolvedModel = target.model;
          },
        );

        lastUsage = message.usage;
        openStream({
          provider: message.provider as CloudProviderId,
          accountId: message.accountId ?? "",
          model: message.model,
        });

        const finalThinking = extractThinking(message);
        if (finalThinking.length > emittedThinkingLen) {
          emitChunk({ reasoning_content: finalThinking.slice(emittedThinkingLen) }, null);
          emittedThinkingLen = finalThinking.length;
        }
        const finalText = extractText(message);
        if (finalText.length > emittedTextLen) {
          emitChunk({ content: finalText.slice(emittedTextLen) }, null);
          emittedTextLen = finalText.length;
        }

        const toolCalls = extractToolCalls(message);
        for (let index = 0; index < toolCalls.length; index++) {
          const call = toolCalls[index]!;
          emitChunk(
            {
              tool_calls: [
                {
                  index,
                  id: call.id,
                  type: "function",
                  function: {
                    name: call.function.name,
                    arguments: call.function.arguments,
                  },
                },
              ],
            },
            null,
          );
        }

        emitChunk({}, mapFinishReason(message.stopReason));
        if (parsed.includeUsage) {
          writeFrame(JSON.stringify({
            id: completionId,
            object: "chat.completion.chunk",
            created: createdSec,
            model: activeResponseModel,
            choices: [],
            usage: openAiUsage(message.usage),
          }));
        }
        writeFrame("[DONE]");
        closeStream();

        await finishRequest({
          requestedModel: parsed.model,
          resolvedProvider: message.provider,
          resolvedModel: message.model,
          stream: true,
          httpStatus: 200,
          outcome: "ok",
          error: null,
          usage: auditUsageOf(message.usage),
        });
      } catch (error) {
        if (streamOpened) {
          if (midStreamFailed) {
            writeFrame(JSON.stringify({
              error: {
                message: "Upstream provider stream interrupted.",
                type: "upstream_error",
                code: "upstream_stream_error",
              },
            }));
            writeFrame("[DONE]");
          }
          closeStream();
          await finishRequest({
            requestedModel: parsed.model,
            resolvedProvider: activeResolvedProvider,
            resolvedModel: activeResolvedModel,
            stream: true,
            httpStatus: 200,
            outcome: "error",
            error: midStreamFailed ? "Upstream stream interrupted" : "Client disconnected",
            ...(lastUsage ? { usage: auditUsageOf(lastUsage) } : {}),
          });
        } else {
          const spec = error instanceof CloudRoutesExhausted
            ? classifyExhaustedError(error, gatewaySnapshot?.fallbackPolicy.cooldownMs)
            : error instanceof GatewayHttpError
              ? error.spec
              : {
                  status: controller.signal.aborted ? 499 : 503,
                  message: controller.signal.aborted ? "Request cancelled." : "Upstream provider failed to complete the request.",
                  type: "upstream_error",
                  code: controller.signal.aborted ? "request_cancelled" : "upstream_unavailable",
                };
          settleStart({ ok: false, error: spec });
          closeStream();
          await finishRequest({
            requestedModel: parsed.model,
            resolvedProvider: activeResolvedProvider,
            resolvedModel: activeResolvedModel,
            stream: true,
            httpStatus: spec.status,
            outcome: "error",
            error: spec.code,
          });
        }
      } finally {
        request.signal.removeEventListener("abort", onRequestAbort);
      }
    })();

    ctx.waitUntil(background);
    const outcome = await started;
    if (!outcome.ok) {
      return openAiError(outcome.error);
    }

    return new Response(sseStream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "private, no-store",
        Pragma: "no-cache",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
        "X-Content-Type-Options": "nosniff",
        "X-Axo-Resolved-Model": outcome.resolvedHeader,
      },
    });
  } catch (error) {
    const spec = error instanceof GatewayHttpError
      ? error.spec
      : error instanceof CloudRoutesExhausted
        ? classifyExhaustedError(error, gatewaySnapshot?.fallbackPolicy.cooldownMs)
        : {
            status: 503,
            message: "Gateway request failed.",
            type: "service_unavailable_error",
            code: "service_unavailable",
          };
    await finishRequest({
      ...(requestedModel !== undefined ? { requestedModel } : {}),
      ...(streamFlag !== undefined ? { stream: streamFlag } : {}),
      httpStatus: spec.status,
      outcome: "error",
      error: spec.code,
    });
    return openAiError(spec);
  }
}

async function readBoundedJson(request: Request, maxBytes: number): Promise<unknown | "too_large" | "invalid"> {
  const contentLength = request.headers.get("Content-Length");
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await request.body?.cancel().catch(() => undefined);
      return "too_large";
    }
  }
  const reader = request.body?.getReader();
  if (!reader) return "invalid";
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        return "too_large";
      }
      chunks.push(next.value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  } catch {
    return "invalid";
  } finally {
    reader.releaseLock();
  }
}
