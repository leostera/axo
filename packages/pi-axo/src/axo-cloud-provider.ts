import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  ExtensionAPI,
  ProviderConfig,
  ProviderModelConfig,
} from "@earendil-works/pi-coding-agent";
import type { AnyModel, RefreshModelsContext } from "@earendil-works/pi-ai";

export type AxoCloudChatModelConfig = Extract<ProviderModelConfig, { reasoning: boolean }>;

export const AXO_CLOUD_PROVIDER_ID = "axo-cloud";
export const AXO_CLOUD_PROVIDER_NAME = "Axo Cloud";
export const DEFAULT_AXO_CLOUD_ORIGIN = "https://axo.leostera.dev";
export const DEFAULT_AXO_CLOUD_BASE_URL = `${DEFAULT_AXO_CLOUD_ORIGIN}/inference/v1`;
export const AXO_CLOUD_AUTOMODEL_ID = "axo-auto/automodel";
export const AXO_CLOUD_TOKEN_ENV = "AXO_CLOUD_MODEL_TOKEN";
export const AXO_CLOUD_BASE_URL_ENV = "AXO_CLOUD_BASE_URL";
export const AXO_CLOUD_PINNED_PROVIDERS_ENV = "AXO_CLOUD_PINNED_PROVIDERS";
export const AXO_CLOUD_TOKEN_PREFIX = "axo_mp_";

export const DEFAULT_MODELS_CACHE_TTL_MS = 5 * 60_000;
export const MODELS_FETCH_TIMEOUT_MS = 10_000;
export const MAX_MODELS_RESPONSE_BYTES = 2 * 1024 * 1024;
export const MAX_MODELS_COUNT = 2048;

const DEFAULT_CONTEXT_WINDOW = 200_000;
const DEFAULT_MAX_TOKENS = 16_384;
const PROVIDER_SLUG_PATTERN = /^[a-z0-9][a-z0-9:-]{0,127}$/;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

export const AXO_CLOUD_DEFAULT_COMPAT: NonNullable<AxoCloudChatModelConfig["compat"]> = {
  supportsStore: false,
  supportsDeveloperRole: false,
  supportsUsageInStreaming: true,
  maxTokensField: "max_tokens",
};

export interface AxoCloudRawModel {
  id: string;
  object?: string;
  created?: number;
  owned_by?: string;
  name?: string;
  display_name?: string;
  reasoning?: boolean;
  input?: unknown;
  context_window?: number;
  contextWindow?: number;
  max_tokens?: number;
  maxTokens?: number;
  cost?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
  };
}

export interface AxoCloudProviderOptions {
  providerId?: string;
  providerName?: string;
  baseUrl?: string;
  providerSlug?: string;
  environment?: NodeJS.ProcessEnv;
  agentDir?: string;
  fetchImpl?: typeof fetch;
  cacheTtlMs?: number;
  now?: () => number;
  timeoutMs?: number;
}

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "localhost" || normalized === "127.0.0.1" || normalized === "::1";
}

/**
 * Validates and normalizes an Axo Cloud gateway base URL (e.g. `https://axo.leostera.dev/inference/v1`
 * or `https://axo.leostera.dev/inference/providers/anthropic/v1`).
 * Requires HTTPS for non-loopback hosts and rejects embedded credentials, query strings, and fragments.
 */
export function parseAxoCloudBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error("Axo Cloud base URL must not be empty");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Axo Cloud base URL is invalid");
  }
  if (parsed.username !== "" || parsed.password !== "" || parsed.search !== "" || parsed.hash !== "") {
    throw new Error("Axo Cloud base URL must not include credentials, query parameters, or fragments");
  }
  if (parsed.protocol === "https:") {
    // Allowed for all hosts.
  } else if (parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname)) {
    // Allowed for loopback dev/test servers only.
  } else {
    throw new Error("Axo Cloud base URL must use https (http is allowed only for loopback hosts)");
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${normalizedPath}`;
}

/** Validates a URL-safe cloud provider slug (e.g. `anthropic`, `cloudflare-ai-gateway`, or `openai--<uuid>`). */
export function validateProviderSlug(slug: string): string {
  const normalized = slug.trim().toLowerCase();
  if (!PROVIDER_SLUG_PATTERN.test(normalized)) {
    throw new Error(`Invalid Axo Cloud provider slug: ${slug}`);
  }
  return normalized;
}

/** Derives the aggregate `/inference/v1` base URL from an Axo origin (e.g. `AXO_RELAY_URL`). */
export function aggregateBaseUrlFromOrigin(originUrl: string): string {
  const normalized = parseAxoCloudBaseUrl(originUrl);
  const parsed = new URL(normalized);
  if (parsed.pathname !== "" && parsed.pathname !== "/") {
    throw new Error("Axo origin URL must not include a path");
  }
  return `${parsed.origin}/inference/v1`;
}

/** Builds a provider-pinned gateway URL (`<origin>/inference/providers/<slug>/v1`) from an origin or gateway base URL. */
export function providerPinnedBaseUrl(originOrBaseUrl: string, providerSlug: string): string {
  const normalized = parseAxoCloudBaseUrl(originOrBaseUrl);
  const parsed = new URL(normalized);
  const slug = validateProviderSlug(providerSlug);
  return `${parsed.origin}/inference/providers/${slug}/v1`;
}

export function resolvePiAgentDir(environment: NodeJS.ProcessEnv = process.env): string {
  const override = environment.PI_CODING_AGENT_DIR?.trim();
  if (override && override.length > 0) return override;
  const home = environment.HOME?.trim();
  return join(home && home.length > 0 ? home : homedir(), ".pi", "agent");
}

function readConfiguredModelsJsonBaseUrl(agentDir: string, providerId: string): string | null {
  try {
    const raw = readFileSync(join(agentDir, "models.json"), "utf8");
    const parsed = JSON.parse(raw) as { providers?: Record<string, { baseUrl?: unknown }> };
    const candidate = parsed?.providers?.[providerId]?.baseUrl;
    if (typeof candidate !== "string" || candidate.trim().length === 0) return null;
    return parseAxoCloudBaseUrl(candidate);
  } catch {
    return null;
  }
}

/**
 * Resolves the effective Axo Cloud gateway base URL in precedence order:
 * 1. Explicit `AXO_CLOUD_BASE_URL`
 * 2. `AXO_RELAY_URL` origin + `/inference/v1`
 * 3. `<agent-dir>/models.json` `providers["axo-cloud"].baseUrl`
 * 4. Production aggregate gateway `https://axo.leostera.dev/inference/v1`
 */
export function resolveAxoCloudBaseUrl(
  environment: NodeJS.ProcessEnv = process.env,
  agentDir: string = resolvePiAgentDir(environment),
): string {
  const explicit = environment[AXO_CLOUD_BASE_URL_ENV]?.trim();
  if (explicit && explicit.length > 0) {
    return parseAxoCloudBaseUrl(explicit);
  }
  const relay = environment.AXO_RELAY_URL?.trim();
  if (relay && relay.length > 0) {
    return aggregateBaseUrlFromOrigin(relay);
  }
  const configured = readConfiguredModelsJsonBaseUrl(agentDir, AXO_CLOUD_PROVIDER_ID);
  if (configured !== null) return configured;
  return DEFAULT_AXO_CLOUD_BASE_URL;
}

export function formatAxoCloudModelName(modelId: string): string {
  if (modelId === AXO_CLOUD_AUTOMODEL_ID) return "Axo Auto (automodel)";
  return modelId;
}

export function defaultAutomodelConfig(
  overrides?: Partial<AxoCloudChatModelConfig>,
): AxoCloudChatModelConfig {
  return {
    type: "chat",
    id: AXO_CLOUD_AUTOMODEL_ID,
    name: "Axo Auto (automodel)",
    api: "openai-completions",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: DEFAULT_CONTEXT_WINDOW,
    maxTokens: DEFAULT_MAX_TOKENS,
    compat: { ...AXO_CLOUD_DEFAULT_COMPAT },
    ...overrides,
  };
}

function isPositiveFiniteInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && Number.isInteger(value);
}

function parseInputModalities(value: unknown): ("text" | "image")[] {
  if (!Array.isArray(value)) return ["text", "image"];
  const modalities = value.filter((item): item is "text" | "image" => item === "text" || item === "image");
  return modalities.length > 0 ? modalities : ["text", "image"];
}

function parseCost(cost: AxoCloudRawModel["cost"]): AxoCloudChatModelConfig["cost"] {
  const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
  return {
    input: num(cost?.input),
    output: num(cost?.output),
    cacheRead: num(cost?.cacheRead),
    cacheWrite: num(cost?.cacheWrite),
  };
}

function normalizeRawModel(entry: unknown): AxoCloudChatModelConfig | null {
  if (typeof entry !== "object" || entry === null) return null;
  const raw = entry as AxoCloudRawModel;
  if (typeof raw.id !== "string") return null;
  const id = raw.id.trim();
  if (id.length === 0 || id.length > 256 || CONTROL_CHAR_PATTERN.test(id)) return null;

  const rawName = typeof raw.name === "string" && raw.name.trim().length > 0 && !CONTROL_CHAR_PATTERN.test(raw.name)
    ? raw.name.trim().slice(0, 256)
    : typeof raw.display_name === "string" && raw.display_name.trim().length > 0 && !CONTROL_CHAR_PATTERN.test(raw.display_name)
      ? raw.display_name.trim().slice(0, 256)
      : formatAxoCloudModelName(id);

  const contextWindow = isPositiveFiniteInteger(raw.context_window)
    ? raw.context_window
    : isPositiveFiniteInteger(raw.contextWindow)
      ? raw.contextWindow
      : DEFAULT_CONTEXT_WINDOW;
  const maxTokens = isPositiveFiniteInteger(raw.max_tokens)
    ? raw.max_tokens
    : isPositiveFiniteInteger(raw.maxTokens)
      ? raw.maxTokens
      : DEFAULT_MAX_TOKENS;

  return {
    type: "chat",
    id,
    name: rawName,
    api: "openai-completions",
    reasoning: typeof raw.reasoning === "boolean" ? raw.reasoning : true,
    input: parseInputModalities(raw.input),
    cost: parseCost(raw.cost),
    contextWindow,
    maxTokens: Math.min(maxTokens, contextWindow),
    compat: { ...AXO_CLOUD_DEFAULT_COMPAT },
  };
}

/**
 * Parses an OpenAI-compatible `GET /models` list payload (`{ object: "list", data: [...] }`)
 * into Pi `ProviderChatModelConfig[]`, keeping `axo-auto/automodel` first when present.
 */
export function parseAxoCloudModelsResponse(payload: unknown): AxoCloudChatModelConfig[] {
  if (typeof payload !== "object" || payload === null) {
    throw new Error("Axo Cloud /models response must be a JSON object");
  }
  const record = payload as { data?: unknown };
  if (!Array.isArray(record.data)) {
    throw new Error("Axo Cloud /models response is missing a data array");
  }

  const seen = new Set<string>();
  const models: AxoCloudChatModelConfig[] = [];
  for (const item of record.data) {
    if (models.length >= MAX_MODELS_COUNT) break;
    const normalized = normalizeRawModel(item);
    if (normalized === null || seen.has(normalized.id)) continue;
    seen.add(normalized.id);
    models.push(normalized);
  }

  const autoIndex = models.findIndex(model => model.id === AXO_CLOUD_AUTOMODEL_ID);
  if (autoIndex > 0) {
    const [autoModel] = models.splice(autoIndex, 1);
    if (autoModel) models.unshift(autoModel);
  }
  return models;
}

/**
 * Groups provider-qualified aggregate model IDs (`provider/model`) by provider slug,
 * stripping the leading `provider/` prefix so each group can back `/inference/providers/:provider/v1`.
 */
export function groupModelsByProvider(
  models: readonly AxoCloudChatModelConfig[],
): Map<string, AxoCloudChatModelConfig[]> {
  const groups = new Map<string, AxoCloudChatModelConfig[]>();
  for (const model of models) {
    const slash = model.id.indexOf("/");
    if (slash <= 0 || slash >= model.id.length - 1) continue;
    const slug = model.id.slice(0, slash).toLowerCase();
    if (!PROVIDER_SLUG_PATTERN.test(slug)) continue;
    const bareId = model.id.slice(slash + 1);
    const list = groups.get(slug) ?? [];
    list.push({
      ...model,
      id: bareId,
      name: model.name === model.id ? bareId : model.name,
    });
    groups.set(slug, list);
  }
  return groups;
}

function redactToken(text: string, token: string): string {
  if (!token) return text;
  return text.split(token).join("[redacted]");
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return await response.text();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(`Axo Cloud /models response exceeded ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

function storedToConfigs(
  storedModels: readonly AnyModel[],
  providerId: string,
  expectedBaseUrl: string,
): AxoCloudChatModelConfig[] {
  const restored: AxoCloudChatModelConfig[] = [];
  const seen = new Set<string>();
  for (const model of storedModels) {
    if (model.provider !== providerId) continue;
    if (model.baseUrl !== expectedBaseUrl) continue;
    if ("type" in model && model.type !== undefined && model.type !== "chat") continue;
    if (typeof model.id !== "string" || model.id.length === 0 || seen.has(model.id)) continue;
    seen.add(model.id);
    const chatModel = model as AnyModel & {
      reasoning?: boolean;
      contextWindow?: number;
      maxTokens?: number;
      compat?: AxoCloudChatModelConfig["compat"];
    };
    restored.push({
      type: "chat",
      id: chatModel.id,
      name: chatModel.name ?? formatAxoCloudModelName(chatModel.id),
      api: "openai-completions",
      reasoning: chatModel.reasoning ?? true,
      input: parseInputModalities(chatModel.input),
      cost: parseCost(chatModel.cost),
      contextWindow: isPositiveFiniteInteger(chatModel.contextWindow)
        ? chatModel.contextWindow
        : DEFAULT_CONTEXT_WINDOW,
      maxTokens: isPositiveFiniteInteger(chatModel.maxTokens)
        ? chatModel.maxTokens
        : DEFAULT_MAX_TOKENS,
      compat: chatModel.compat ?? { ...AXO_CLOUD_DEFAULT_COMPAT },
    });
  }
  return restored;
}

function configsToStoredModels(
  configs: readonly AxoCloudChatModelConfig[],
  providerId: string,
  baseUrl: string,
): AnyModel[] {
  return configs.map(config => ({
    type: "chat",
    id: config.id,
    name: config.name,
    api: config.api ?? "openai-completions",
    provider: providerId,
    baseUrl: config.baseUrl ?? baseUrl,
    reasoning: config.reasoning,
    input: config.input,
    cost: config.cost,
    contextWindow: config.contextWindow,
    maxTokens: config.maxTokens,
    ...(config.compat ? { compat: config.compat } : {}),
  })) as AnyModel[];
}

function resolveBearerToken(
  context: RefreshModelsContext,
  environment: NodeJS.ProcessEnv,
): string | null {
  if (context.credential?.type === "api_key" && typeof context.credential.key === "string") {
    const key = context.credential.key.trim();
    if (key.length > 0) return key;
  }
  const envToken = environment[AXO_CLOUD_TOKEN_ENV]?.trim();
  return envToken && envToken.length > 0 ? envToken : null;
}

export async function fetchAxoCloudModels(options: {
  baseUrl: string;
  token: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<AxoCloudChatModelConfig[]> {
  const normalizedBaseUrl = parseAxoCloudBaseUrl(options.baseUrl);
  const fetcher = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? MODELS_FETCH_TIMEOUT_MS;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;

  let response: Response;
  try {
    response = await fetcher(`${normalizedBaseUrl}/models`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${options.token}`,
        Accept: "application/json",
      },
      redirect: "error",
      signal,
    });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    const detail = error instanceof Error ? redactToken(error.message, options.token) : "request failed";
    throw new Error(`Failed to fetch Axo Cloud models: ${detail}`);
  }

  if (!response.ok) {
    throw new Error(`Axo Cloud /models returned HTTP ${response.status}`);
  }

  const text = await readBoundedText(response, MAX_MODELS_RESPONSE_BYTES);
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error("Axo Cloud /models returned invalid JSON");
  }
  return parseAxoCloudModelsResponse(payload);
}

/**
 * Creates a Pi `ProviderConfig` for Axo Cloud (`/inference/v1` by default, or
 * `/inference/providers/:slug/v1` when `providerSlug` is specified) with cached,
 * refreshable dynamic model discovery.
 */
export function createAxoCloudProviderConfig(options: AxoCloudProviderOptions = {}): ProviderConfig {
  const environment = options.environment ?? process.env;
  const agentDir = options.agentDir ?? resolvePiAgentDir(environment);
  const providerSlug = options.providerSlug ? validateProviderSlug(options.providerSlug) : undefined;
  const providerId = options.providerId ?? (providerSlug ? `${AXO_CLOUD_PROVIDER_ID}-${providerSlug}` : AXO_CLOUD_PROVIDER_ID);
  const providerName = options.providerName ?? (providerSlug ? `${AXO_CLOUD_PROVIDER_NAME} (${providerSlug})` : AXO_CLOUD_PROVIDER_NAME);
  const resolvedBaseUrl = options.baseUrl
    ? parseAxoCloudBaseUrl(options.baseUrl)
    : providerSlug
      ? providerPinnedBaseUrl(resolveAxoCloudBaseUrl(environment, agentDir), providerSlug)
      : resolveAxoCloudBaseUrl(environment, agentDir);
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_MODELS_CACHE_TTL_MS;
  const now = options.now ?? (() => Date.now());
  const baselineModels: AxoCloudChatModelConfig[] = providerSlug ? [] : [defaultAutomodelConfig()];

  return {
    name: providerName,
    baseUrl: resolvedBaseUrl,
    apiKey: `$${AXO_CLOUD_TOKEN_ENV}`,
    api: "openai-completions",
    models: baselineModels,
    async refreshModels(context: RefreshModelsContext): Promise<ProviderModelConfig[]> {
      const effectiveBaseUrl = context.baseUrl ? parseAxoCloudBaseUrl(context.baseUrl) : resolvedBaseUrl;
      const cached = context.stored
        ? storedToConfigs(context.stored.models, providerId, effectiveBaseUrl)
        : [];
      const fallback = cached.length > 0 ? cached : baselineModels;

      if (!context.allowNetwork) {
        return fallback;
      }

      const checkedAt = context.stored?.checkedAt ?? 0;
      const age = now() - checkedAt;
      const cacheFresh = cached.length > 0 && checkedAt > 0 && age >= 0 && age < cacheTtlMs;
      if (!context.force && cacheFresh) {
        return cached;
      }

      const token = resolveBearerToken(context, environment);
      if (token === null) {
        if (context.force) {
          throw new Error(
            "Axo Cloud model token is not configured; set AXO_CLOUD_MODEL_TOKEN or run `axo models token create --name <host>`",
          );
        }
        return fallback;
      }

      try {
        const fetched = await fetchAxoCloudModels({
          baseUrl: effectiveBaseUrl,
          token,
          signal: context.signal,
          fetchImpl: options.fetchImpl,
          timeoutMs: options.timeoutMs,
        });
        const models = fetched.length > 0 ? fetched : baselineModels;
        if (!context.signal.aborted && fetched.length > 0) {
          await context.publish({
            persist: {
              models: configsToStoredModels(models, providerId, effectiveBaseUrl),
              checkedAt: now(),
            },
          });
        }
        return models;
      } catch (error) {
        if (context.signal.aborted || context.force) throw error;
        return fallback;
      }
    },
  };
}

/** Parses optional comma-separated provider slugs from `AXO_CLOUD_PINNED_PROVIDERS`. */
export function parsePinnedProviderSlugs(raw: string | undefined): string[] {
  if (!raw) return [];
  const slugs: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    const trimmed = part.trim().toLowerCase();
    if (trimmed.length === 0) continue;
    if (!PROVIDER_SLUG_PATTERN.test(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    slugs.push(trimmed);
  }
  return slugs;
}

/**
 * Registers the Axo Cloud aggregate provider (`axo-cloud` -> `/inference/v1`), any optional
 * provider-pinned entries from `AXO_CLOUD_PINNED_PROVIDERS`, and `/axo-models-refresh`.
 */
export function registerAxoCloudProvider(
  pi: ExtensionAPI,
  options: AxoCloudProviderOptions = {},
): { providerIds: string[]; baseUrl: string } {
  const environment = options.environment ?? process.env;
  const agentDir = options.agentDir ?? resolvePiAgentDir(environment);
  const aggregateConfig = createAxoCloudProviderConfig({ ...options, environment, agentDir });
  const aggregateId = options.providerId ?? AXO_CLOUD_PROVIDER_ID;
  const baseUrl = aggregateConfig.baseUrl ?? DEFAULT_AXO_CLOUD_BASE_URL;

  pi.registerProvider(aggregateId, aggregateConfig);
  const providerIds = [aggregateId];

  const pinnedSlugs = parsePinnedProviderSlugs(environment[AXO_CLOUD_PINNED_PROVIDERS_ENV]);
  for (const slug of pinnedSlugs) {
    const pinnedId = `${AXO_CLOUD_PROVIDER_ID}-${slug}`;
    pi.registerProvider(
      pinnedId,
      createAxoCloudProviderConfig({
        ...options,
        environment,
        agentDir,
        providerId: pinnedId,
        providerSlug: slug,
        baseUrl: providerPinnedBaseUrl(baseUrl, slug),
      }),
    );
    providerIds.push(pinnedId);
  }

  pi.registerCommand("axo-models-refresh", {
    description: "Refresh available Axo Cloud models from the gateway",
    handler: async (_args, commandContext) => {
      const result = await commandContext.modelRegistry.refresh({
        providers: providerIds,
        force: true,
      });
      const failures = providerIds
        .map(provider => [provider, result.errors.get(provider)] as const)
        .filter((entry): entry is readonly [string, Error] => entry[1] !== undefined);
      if (failures.length > 0) {
        const detail = failures.map(([provider, error]) => `${provider}: ${error.message}`).join("; ");
        commandContext.ui.notify(`Axo Cloud model refresh failed: ${detail}`, "warning");
        return;
      }
      const count = commandContext.modelRegistry
        .getAll()
        .filter(model => providerIds.includes(model.provider)).length;
      commandContext.ui.notify(`Refreshed Axo Cloud catalog (${count} model${count === 1 ? "" : "s"} available).`, "info");
    },
  });

  return { providerIds, baseUrl };
}
