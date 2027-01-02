import {
  AXO_CLOUD_AUTOMODEL_ID,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_TOKENS,
  DEFAULT_MODELS_CACHE_TTL_MS,
  MAX_MODELS_COUNT,
  MAX_MODELS_RESPONSE_BYTES,
  MODELS_FETCH_TIMEOUT_MS,
} from "./constants.ts";
import { redactToken } from "./config.ts";
import { AxoCloudHttpError, parseAxoCloudErrorBody } from "./errors.ts";
import { readBoundedText } from "./http.ts";
import { parseAxoCloudBaseUrl } from "./url.ts";

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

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
}

export interface AxoCloudModel {
  id: string;
  name: string;
  reasoning: boolean;
  input: ("text" | "image")[];
  contextWindow: number;
  maxTokens: number;
}

export interface AxoCloudModelChatCapabilities {
  imageInput?: boolean;
  toolCalling?: boolean | number;
}

export interface AxoCloudModelChatInformation {
  id: string;
  name: string;
  family: string;
  tooltip?: string;
  detail?: string;
  version: string;
  maxInputTokens: number;
  maxOutputTokens: number;
  capabilities: AxoCloudModelChatCapabilities;
}

export function formatAxoCloudModelName(modelId: string): string {
  if (modelId === AXO_CLOUD_AUTOMODEL_ID) return "Axo Auto (automodel)";
  return modelId;
}

export function defaultAutomodel(): AxoCloudModel {
  return {
    id: AXO_CLOUD_AUTOMODEL_ID,
    name: formatAxoCloudModelName(AXO_CLOUD_AUTOMODEL_ID),
    reasoning: true,
    input: ["text", "image"],
    contextWindow: DEFAULT_CONTEXT_WINDOW,
    maxTokens: DEFAULT_MAX_TOKENS,
  };
}

export function fallbackModelForId(id: string): AxoCloudModel {
  const normalized = id.trim();
  const modelId = normalized.length > 0 ? normalized : AXO_CLOUD_AUTOMODEL_ID;
  return {
    id: modelId,
    name: formatAxoCloudModelName(modelId),
    reasoning: true,
    input: ["text", "image"],
    contextWindow: DEFAULT_CONTEXT_WINDOW,
    maxTokens: DEFAULT_MAX_TOKENS,
  };
}

export function baselineModels(defaultModelId: string = AXO_CLOUD_AUTOMODEL_ID): AxoCloudModel[] {
  const models: AxoCloudModel[] = [];
  const seen = new Set<string>();
  const add = (model: AxoCloudModel) => {
    if (seen.has(model.id)) return;
    seen.add(model.id);
    models.push(model);
  };
  const preferred = defaultModelId.trim();
  if (preferred.length > 0) add(fallbackModelForId(preferred));
  add(defaultAutomodel());
  return models;
}

function isPositiveFiniteInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && Number.isInteger(value);
}

function parseInputModalities(value: unknown): ("text" | "image")[] {
  if (!Array.isArray(value)) return ["text", "image"];
  const modalities = value.filter((item): item is "text" | "image" => item === "text" || item === "image");
  return modalities.length > 0 ? modalities : ["text", "image"];
}

function normalizeRawModel(entry: unknown): AxoCloudModel | null {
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
    id,
    name: rawName,
    reasoning: typeof raw.reasoning === "boolean" ? raw.reasoning : true,
    input: parseInputModalities(raw.input),
    contextWindow,
    maxTokens: Math.min(maxTokens, contextWindow),
  };
}

/**
 * Parses an OpenAI-compatible `GET /models` list payload (`{ object: "list", data: [...] }`),
 * keeping `axo-auto/automodel` first when present.
 */
export function parseAxoCloudModelsResponse(payload: unknown): AxoCloudModel[] {
  if (typeof payload !== "object" || payload === null) {
    throw new Error("Axo Cloud /models response must be a JSON object");
  }
  const record = payload as { data?: unknown };
  if (!Array.isArray(record.data)) {
    throw new Error("Axo Cloud /models response is missing a data array");
  }

  const seen = new Set<string>();
  const models: AxoCloudModel[] = [];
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

export function orderModels(models: readonly AxoCloudModel[], defaultModelId: string): AxoCloudModel[] {
  const preferred = defaultModelId.trim();
  if (preferred.length === 0) return [...models];
  const index = models.findIndex(model => model.id === preferred);
  if (index <= 0) return [...models];
  const ordered = [...models];
  const [model] = ordered.splice(index, 1);
  if (model) ordered.unshift(model);
  return ordered;
}

export interface MapModelOptions {
  detail?: string;
  tooltipSuffix?: string;
  reasoning?: boolean;
}

export function mapModelToChatInformation(
  model: AxoCloudModel,
  options: MapModelOptions = {},
): AxoCloudModelChatInformation {
  const contextWindow = Math.max(1, model.contextWindow);
  const maxOutputTokens = Math.max(1, Math.min(model.maxTokens, contextWindow));
  const maxInputTokens = Math.max(1, contextWindow - Math.min(maxOutputTokens, contextWindow - 1));
  const reasoning = options.reasoning ?? model.reasoning;
  const tooltipBase = `${model.name} (${model.id}) · ${contextWindow.toLocaleString("en-US")} token context${reasoning ? " · reasoning" : ""}`;
  const tooltip = options.tooltipSuffix ? `${tooltipBase} · ${options.tooltipSuffix}` : tooltipBase;
  return {
    id: model.id,
    name: model.name,
    family: model.id,
    tooltip,
    detail: options.detail ?? "Axo Cloud",
    version: "1",
    maxInputTokens,
    maxOutputTokens,
    capabilities: {
      imageInput: model.input.includes("image"),
      toolCalling: true,
    },
  };
}

export interface FetchModelsOptions {
  baseUrl: string;
  token: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export async function fetchAxoCloudModels(options: FetchModelsOptions): Promise<AxoCloudModel[]> {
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
    const body = await readBoundedText(response, 64 * 1024).catch(() => "");
    const parsed = parseAxoCloudErrorBody(body, `Axo Cloud /models returned HTTP ${response.status}`);
    const message = redactToken(
      parsed.code ? `${parsed.message} (${parsed.code})` : parsed.message,
      options.token,
    );
    throw new AxoCloudHttpError(message, {
      status: response.status,
      code: parsed.code,
      type: parsed.type,
    });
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

export type CatalogSource = "network" | "cache" | "fallback";

export interface CatalogResult {
  models: AxoCloudModel[];
  source: CatalogSource;
  error?: Error;
}

export interface ModelCatalogOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
  cacheTtlMs?: number;
  failureBackoffMs?: number;
  timeoutMs?: number;
  defaultModelId?: () => string;
}

export interface LoadCatalogOptions {
  baseUrl: string;
  token: string | null;
  force?: boolean;
  signal?: AbortSignal;
}

/**
 * Caches the gateway model catalog per base URL for 5 minutes, falls back to the last
 * good catalog or the baseline automodel when offline/unauthenticated, and surfaces
 * the underlying error so the provider can prompt for auth.
 */
export class ModelCatalog {
  private cache: { baseUrl: string; models: AxoCloudModel[]; fetchedAt: number } | null = null;
  private failure: { baseUrl: string; token: string; at: number; error: Error } | null = null;
  private readonly fetchImpl?: typeof fetch;
  private readonly now: () => number;
  private readonly cacheTtlMs: number;
  private readonly failureBackoffMs: number;
  private readonly timeoutMs?: number;
  private readonly defaultModelId: () => string;

  constructor(options: ModelCatalogOptions = {}) {
    this.fetchImpl = options.fetchImpl;
    this.now = options.now ?? (() => Date.now());
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_MODELS_CACHE_TTL_MS;
    this.failureBackoffMs = options.failureBackoffMs ?? 30_000;
    this.timeoutMs = options.timeoutMs;
    this.defaultModelId = options.defaultModelId ?? (() => AXO_CLOUD_AUTOMODEL_ID);
  }

  clear(): void {
    this.cache = null;
    this.failure = null;
  }

  peek(): AxoCloudModel[] | null {
    return this.cache ? [...this.cache.models] : null;
  }

  async load(options: LoadCatalogOptions): Promise<CatalogResult> {
    const fallback = baselineModels(this.defaultModelId());
    const cached = this.cache && this.cache.baseUrl === options.baseUrl ? this.cache : null;
    const age = cached ? this.now() - cached.fetchedAt : Number.NaN;
    const fresh = cached !== null && !options.force && Number.isFinite(age) && age >= 0 && age < this.cacheTtlMs;
    if (fresh && cached) {
      return { models: [...cached.models], source: "cache" };
    }

    if (!options.token) {
      return { models: cached ? [...cached.models] : fallback, source: cached ? "cache" : "fallback" };
    }

    const recentFailure = this.failure &&
      this.failure.baseUrl === options.baseUrl &&
      this.failure.token === options.token
      ? this.failure
      : null;
    const failureAge = recentFailure ? this.now() - recentFailure.at : Number.NaN;
    if (recentFailure && !options.force && Number.isFinite(failureAge) && failureAge >= 0 && failureAge < this.failureBackoffMs) {
      return cached
        ? { models: [...cached.models], source: "cache", error: recentFailure.error }
        : { models: fallback, source: "fallback", error: recentFailure.error };
    }

    try {
      const fetched = await fetchAxoCloudModels({
        baseUrl: options.baseUrl,
        token: options.token,
        signal: options.signal,
        fetchImpl: this.fetchImpl,
        timeoutMs: this.timeoutMs,
      });
      const models = fetched.length > 0 ? fetched : fallback;
      this.cache = { baseUrl: options.baseUrl, models, fetchedAt: this.now() };
      this.failure = null;
      return { models: [...models], source: "network" };
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      if (!options.signal?.aborted) {
        this.failure = { baseUrl: options.baseUrl, token: options.token, at: this.now(), error: failure };
      }
      if (cached) {
        return { models: [...cached.models], source: "cache", error: failure };
      }
      return { models: fallback, source: "fallback", error: failure };
    }
  }
}
