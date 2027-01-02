import { z } from "zod";
import {
  cloudProviderRequestSchema, defaultCloudModelSchema, cloudProviderIdSchema,
  cloudflareAccountIdSchema, cloudflareGatewayIdSchema,
  cloudDefaultSelectionSchema, cloudFallbackPolicySchema, cloudProviderTargetSchema, cloudProviderTargetKey,
  cloudProviderCooldownSchema, cloudAccountDefaultModelSchema, cloudProviderAccountSchema,
  cloudModelPolicySchema, normalizeCloudModelPolicy,
  type CloudProviderAccount, type CloudProviderTarget, type CloudDefaultSelection, type CloudFallbackPolicy, type CloudProviderCooldown,
  type CloudProviderId, type CloudProviderRequest, type CloudProviderResult,
  type CloudProvidersSnapshot, type CloudProviderLogin, type CloudProviderPoll,
} from "@axo/protocol";
import { requestDeviceCode, pollDeviceCode, refreshOpenAIGrant, revokeOpenAIGrant, DEVICE_CODE_LIFETIME_MS, DEVICE_VERIFICATION_URL, type OpenAIGrant } from "@axo/apps";
import { startAnthropicLogin, completeAnthropicLogin, startXaiLogin, pollXaiLogin, refreshProviderGrant, type ProviderOAuthGrant } from "./cloud-provider-oauth";

export class CloudProviderRefused extends Error {}
class CatalogError extends CloudProviderRefused {
  constructor(
    message: string,
    readonly diagnostic: string,
    readonly transient: boolean,
    readonly statusCode?: number,
  ) {
    super(message);
  }
}
const PURPOSE = "axo-cloud-provider-v1";
const MARGIN_MS = 5 * 60_000;
const TTL_MS = 15 * 60_000;
const DEFAULT_COOLDOWN_MS = 15_000;
const TRANSIENT_DEFAULT_COOLDOWN_MS = 5_000;
const TRANSIENT_MAX_COOLDOWN_MS = 60_000;
const RETRY_AFTER_COOLDOWN_MAX_MS = 300_000;
const QUOTA_COOLDOWN_MS = 300_000;
const TRANSIENT_STATUS = new Set([408, 429, 500, 502, 503, 504, 529]);

export function cloudTransientCooldownMs(cooldownMs?: number): number {
  return Math.min(TRANSIENT_MAX_COOLDOWN_MS, Math.max(1_000, cooldownMs ?? TRANSIENT_DEFAULT_COOLDOWN_MS));
}

/** Transient provider pressure cools a route briefly; auth/quota failures and Retry-After stay bounded. */
export function cloudCooldownDurationMs(
  failure: { statusCode?: number; retryAfterMs?: number },
  policy: { cooldownMs?: number },
): number {
  const base = policy.cooldownMs ?? DEFAULT_COOLDOWN_MS;
  const status = failure.statusCode;
  if (status === 401 || status === 403) return Math.max(TTL_MS, base);
  if (status === 402) return Math.max(QUOTA_COOLDOWN_MS, base);
  if (status !== undefined && TRANSIENT_STATUS.has(status)) {
    if (failure.retryAfterMs !== undefined) {
      return Math.min(RETRY_AFTER_COOLDOWN_MAX_MS, Math.max(1_000, failure.retryAfterMs, policy.cooldownMs ?? 0));
    }
    return cloudTransientCooldownMs(policy.cooldownMs);
  }
  return base;
}
const CATALOG_TTL_MS = 5 * 60_000;
export const CATALOG_TIMEOUT_MS = 8_000;
const RESOLVE_TIMEOUT_MS = 15_000;
const MAX_MODELS = 2048;
const MAX_CLOUDFLARE_CATALOG_MODELS = 260;
const MAX_RAW_CATALOG_ITEMS = 8192;
type CloudModel = CloudProvidersSnapshot["providers"][number]["models"][number];
type CatalogConnection = { resolved: ResolvedCloudProvider; row: Row; identity: string };
type CatalogResult = { models: CloudModel[]; connection: CatalogConnection; diagnostic: string | null };
type CatalogCache = {
  identity: string;
  generation: number;
  expiresAt: number;
  models?: CloudModel[];
  lastKnownGood?: CloudModel[];
  pending?: Promise<CatalogResult>;
};
const modelId = z.string().trim().min(1).max(256).regex(/^[\w./:@+-]+$/);
const modelLabel = z.string().trim().min(1).max(256).regex(/^[^\u0000-\u001f\u007f]+$/);
const persistedCatalogSchema = z.array(z.object({ id: modelId, label: modelLabel }).strict()).min(1).max(MAX_MODELS);
const catalogEnvelope = z.object({
  data: z.array(z.unknown()).max(MAX_RAW_CATALOG_ITEMS).optional(), models: z.array(z.unknown()).max(MAX_MODELS).optional(),
  has_more: z.boolean().optional(), last_id: z.string().max(1024).optional(), nextPageToken: z.string().max(1024).optional(),
});
const apiModel = z.object({ id: modelId, display_name: modelLabel.optional(), name: modelLabel.optional() });
const codexModel = z.object({ slug: modelId, display_name: modelLabel.optional() });
const geminiModel = z.object({ name: modelId, displayName: modelLabel.optional(), supportedGenerationMethods: z.array(z.string().max(128)).max(32) });

const CLOUDFLARE_CHAT_PREFIX_PLAN: ReadonlyArray<readonly [prefix: string, weight: number]> = [
  ["workers-ai", 6],
  ["anthropic", 4],
  ["openai", 4],
  ["google-ai-studio", 4],
  ["deepseek", 3],
  ["grok", 2],
  ["mistral", 2],
  ["groq", 1],
  ["xai", 1],
  ["moonshot", 1],
  ["cerebras", 1],
  ["fireworks", 1],
  ["cohere", 1],
  ["perplexity-ai", 1],
  ["aws-bedrock", 1],
  ["google-vertex-ai", 1],
  ["azure-openai", 1],
  ["openrouter", 1],
];
const CLOUDFLARE_CHAT_PREFIX_INDEX = new Map<string, number>(
  CLOUDFLARE_CHAT_PREFIX_PLAN.map(([prefix], index) => [prefix, index]),
);
const CLOUDFLARE_NON_CHAT_RE = /(?:^|\/|-)(?:flux|seedance|seedream|lyria|imagine|rmbg|upscale|vectorize|tts|stt|whisper|scribe|embed|embedding|rerank|moderation|prompt-guard|video|image|audio|music|search|neurons)(?:$|\/|-|_|\.)|:(?:batch|tee)$/i;
const CLOUDFLARE_DATED_SNAPSHOT_RE = /-(?:20\d{6}|20\d{2}-\d{2}-\d{2}|0\d{3}|1[0-2]\d{2})$/;
const CLOUDFLARE_WORKERS_AI_SUPPLEMENTAL: readonly CloudModel[] = [
  { id: "workers-ai/@cf/deepseek-ai/deepseek-v4.1-flash-1214", label: "workers-ai/@cf/deepseek-ai/deepseek-v4.1-flash-1214" },
  { id: "workers-ai/@cf/deepseek-ai/deepseek-v4.1-flash", label: "workers-ai/@cf/deepseek-ai/deepseek-v4.1-flash" },
  { id: "workers-ai/@cf/thinkingmachines/inkling-2-small", label: "workers-ai/@cf/thinkingmachines/inkling-2-small" },
  { id: "workers-ai/@cf/zai-org/glm-5.3", label: "workers-ai/@cf/zai-org/glm-5.3" },
  { id: "workers-ai/@cf/qwen/qwen3.8-27b", label: "workers-ai/@cf/qwen/qwen3.8-27b" },
  { id: "workers-ai/@cf/openai/gpt-oss-120b", label: "workers-ai/@cf/openai/gpt-oss-120b" },
  { id: "workers-ai/@cf/google/gemma-4-26b-a4b-it", label: "workers-ai/@cf/google/gemma-4-26b-a4b-it" },
  { id: "workers-ai/@cf/zai-org/glm-4.7-flash", label: "workers-ai/@cf/zai-org/glm-4.7-flash" },
];
const workersAiSearchEnvelope = z.object({
  success: z.boolean().optional(),
  result: z.array(z.object({
    name: modelId,
    properties: z.array(z.object({
      property_id: z.string().max(128),
      value: z.unknown().optional(),
    })).optional(),
  })).max(200).optional(),
});

function cloudflareAccountIdFromBaseUrl(baseUrl: string): string | null {
  const match = /^https:\/\/gateway\.ai\.cloudflare\.com\/v1\/([a-f0-9]{32})\//i.exec(baseUrl);
  return match?.[1] ?? null;
}

async function fetchCloudflareWorkersAiCatalog(
  resolved: ResolvedCloudProvider,
  fetcher: typeof fetch,
  signal: AbortSignal,
): Promise<{ active: CloudModel[]; authoritative: boolean; deprecated: Set<string> }> {
  const fallback = { active: [...CLOUDFLARE_WORKERS_AI_SUPPLEMENTAL], authoritative: false, deprecated: new Set<string>() };
  if (resolved.credential.kind !== "apiKey") return fallback;
  const accountId = cloudflareAccountIdFromBaseUrl(resolved.baseUrl);
  if (!accountId) return fallback;
  try {
    const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/models/search?task=Text%20Generation&per_page=100`;
    const response = await catalogDeadline(fetcher(url, {
      headers: { Accept: "application/json", Authorization: `Bearer ${resolved.credential.apiKey}` },
      signal,
      redirect: "manual",
    }), signal);
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      return fallback;
    }
    const payload = workersAiSearchEnvelope.safeParse(await response.json());
    if (!payload.success || payload.data.success === false || !payload.data.result) return fallback;
    const withTools: CloudModel[] = [];
    const withoutTools: CloudModel[] = [];
    const deprecated = new Set<string>();
    for (const item of payload.data.result) {
      if (!item.name.startsWith("@cf/")) continue;
      const id = `workers-ai/${item.name}`;
      const props = item.properties ?? [];
      if (props.some(p => p.property_id === "planned_deprecation_date")) {
        deprecated.add(id);
        continue;
      }
      const model: CloudModel = { id, label: id };
      if (props.some(p => p.property_id === "function_calling" && p.value === "true")) withTools.push(model);
      else withoutTools.push(model);
    }
    if (withTools.length === 0 && withoutTools.length === 0) return fallback;
    return { active: [...withTools, ...withoutTools], authoritative: true, deprecated };
  } catch {
    return fallback;
  }
}

function filterCloudflareCatalogModels(items: CloudModel[], options: { excluded?: ReadonlySet<string> } = {}): CloudModel[] {
  const buckets: Array<Array<{ model: CloudModel; dated: number; order: number }>> =
    CLOUDFLARE_CHAT_PREFIX_PLAN.map(() => []);
  const seen = new Set<string>();
  for (let i = 0; i < items.length; i++) {
    const model = items[i]!;
    const id = model.id;
    if (seen.has(id) || options.excluded?.has(id)) continue;
    const parts = id.split("/");
    const prefix = parts[0] ?? "";
    const bucketIndex = CLOUDFLARE_CHAT_PREFIX_INDEX.get(prefix);
    if (bucketIndex === undefined) continue;
    // Drop malformed double-prefixed aliases (e.g. anthropic/anthropic/...) and non-chat endpoints.
    if (parts.length >= 3 && parts[0] === parts[1]) continue;
    if (prefix === "workers-ai" && !id.startsWith("workers-ai/@cf/")) continue;
    if (CLOUDFLARE_NON_CHAT_RE.test(id)) continue;
    seen.add(id);
    // Keep Workers AI canonical IDs (like deepseek-v4.1-flash-1214) unpenalized by dated-snapshot sorting.
    const dated = prefix === "workers-ai" ? 0 : CLOUDFLARE_DATED_SNAPSHOT_RE.test(id) ? 1 : 0;
    buckets[bucketIndex]!.push({ model, dated, order: i });
  }
  for (const bucket of buckets) {
    bucket.sort((a, b) => a.dated - b.dated || a.order - b.order);
  }
  // Weighted round-robin across provider prefixes so Anthropic, OpenAI, Google Gemini,
  // DeepSeek, Grok, Workers AI, Mistral, Groq, etc. all appear inside the 300-model wire cap.
  const selected: CloudModel[] = [];
  const cursors = buckets.map(() => 0);
  while (selected.length < MAX_CLOUDFLARE_CATALOG_MODELS) {
    let progressed = false;
    for (let b = 0; b < buckets.length && selected.length < MAX_CLOUDFLARE_CATALOG_MODELS; b++) {
      const bucket = buckets[b]!;
      const weight = CLOUDFLARE_CHAT_PREFIX_PLAN[b]![1];
      for (let step = 0; step < weight && cursors[b]! < bucket.length && selected.length < MAX_CLOUDFLARE_CATALOG_MODELS; step++) {
        selected.push(bucket[cursors[b]!]!.model);
        cursors[b] = cursors[b]! + 1;
        progressed = true;
      }
    }
    if (!progressed) break;
  }
  // Keep provider order clean after selection so each provider's models stay grouped together.
  return selected.sort((a, b) => {
    const ai = CLOUDFLARE_CHAT_PREFIX_INDEX.get(a.id.split("/")[0] ?? "") ?? 999;
    const bi = CLOUDFLARE_CHAT_PREFIX_INDEX.get(b.id.split("/")[0] ?? "") ?? 999;
    return ai - bi;
  });
}

async function discoverCloudflareAccountId(apiKey: string, fetcher: typeof fetch): Promise<string | null> {
  try {
    const response = await fetcher("https://api.cloudflare.com/client/v4/accounts?per_page=2", {
      headers: { Accept: "application/json", Authorization: `Bearer ${apiKey}` },
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const payload = await response.json() as { success?: boolean; result?: Array<{ id?: unknown }> };
    if (!payload?.success || !Array.isArray(payload.result) || payload.result.length !== 1) return null;
    const parsed = cloudflareAccountIdSchema.safeParse(payload.result[0]?.id);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

async function catalogDeadline<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void work.catch(() => undefined);
    throw new CatalogError("Model catalog timed out", "timeout", true);
  }
  let abort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    abort = () => reject(new CatalogError("Model catalog timed out", "timeout", true));
    signal.addEventListener("abort", abort, { once: true });
  });
  try { return await Promise.race([work, aborted]); }
  finally { signal.removeEventListener("abort", abort); }
}

function parseCatalogModels(resolved: ResolvedCloudProvider, body: z.infer<typeof catalogEnvelope>): CloudModel[] {
  const values = resolved.provider === "google" || resolved.credential.kind === "openai" ? body.models : body.data;
  if (!values) throw new CatalogError("Invalid model catalog", "invalid catalog", false);
  const parsedModels = values.flatMap((value): CloudModel[] => {
    if (resolved.provider === "google") {
      const parsed = geminiModel.safeParse(value);
      if (!parsed.success || !parsed.data.supportedGenerationMethods.includes("generateContent")) return [];
      const id = parsed.data.name.replace(/^models\//, "");
      return id ? [{ id, label: parsed.data.displayName ?? id }] : [];
    }
    if (resolved.credential.kind === "openai") {
      const parsed = codexModel.safeParse(value);
      return parsed.success ? [{ id: parsed.data.slug, label: parsed.data.display_name ?? parsed.data.slug }] : [];
    }
    const parsed = apiModel.safeParse(value);
    return parsed.success ? [{ id: parsed.data.id, label: parsed.data.display_name ?? parsed.data.name ?? parsed.data.id }] : [];
  });
  return parsedModels;
}

function catalogRequest(resolved: ResolvedCloudProvider): { url: URL; headers: Record<string, string> } {
  const { credential, provider } = resolved;
  const headers: Record<string, string> = { Accept: "application/json" };
  if (credential.kind === "openai") {
    headers.Authorization = `Bearer ${credential.accessToken}`;
    headers.originator = "axo";
    if (credential.chatgptAccountId) headers["chatgpt-account-id"] = credential.chatgptAccountId;
    return { url: new URL("https://chatgpt.com/backend-api/codex/models?client_version=1.0.0"), headers };
  }
  if (provider === "cloudflare") {
    if (credential.kind !== "apiKey") throw new CloudProviderRefused("Cloudflare AI Gateway needs an API token");
    headers["cf-aig-authorization"] = `Bearer ${credential.apiKey}`;
    return { url: new URL(`${resolved.baseUrl}/compat/models`), headers };
  }
  if (provider === "google") {
    if (credential.kind !== "apiKey") throw new CloudProviderRefused("Gemini needs an API key");
    headers["x-goog-api-key"] = credential.apiKey;
  } else if (provider === "anthropic") {
    headers["anthropic-version"] = "2023-06-01";
    if (credential.kind === "apiKey") headers["x-api-key"] = credential.apiKey;
    else { headers.Authorization = `Bearer ${credential.accessToken}`; headers["anthropic-beta"] = "oauth-2025-04-20"; }
  } else headers.Authorization = `Bearer ${credential.kind === "apiKey" ? credential.apiKey : credential.accessToken}`;
  return { url: new URL(`${resolved.baseUrl}${provider === "anthropic" ? "/v1" : ""}/models`), headers };
}
const secret = z.string().min(1).max(32_768);
const credentialSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("apiKey"),
    apiKey: secret,
    cloudflareAccountId: cloudflareAccountIdSchema.optional(),
    cloudflareGatewayId: cloudflareGatewayIdSchema.optional(),
  }),
  z.object({ kind: z.literal("openai"), accessToken: secret, refreshToken: secret, expiresAt: z.number().nullable(), email: z.string().nullable(), chatgptAccountId: z.string().nullable(), plan: z.string().nullable() }),
  z.object({ kind: z.enum(["anthropic", "xai"]), accessToken: secret, refreshToken: secret, expiresAt: z.number(), accountLabel: z.string().optional() }),
]);
type Credential = z.infer<typeof credentialSchema>;
type LegacyRow = { id: CloudProviderId; generation: number; sealed: string | null; updated_at: number };
type Row = { id: string; provider: CloudProviderId; generation: number; sealed: string | null; seal_purpose: string;
  label: string; custom_label: number; auth_kind: string; source_key: string | null; app_account: string | null;
  active: number; created_at: number; updated_at: number; default_model_json: string | null; last_catalog_json: string | null;
  model_policy_json: string | null };
type FlowRow = { account_id: string; seal_purpose: string; id: string; provider: CloudProviderId; generation: number; sealed: string; expires_at: number; next_poll: number; interval_ms: number; status: string };
const flowSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("openai"), deviceAuthId: secret, userCode: secret, intervalSeconds: z.number().positive() }),
  z.object({ kind: z.literal("xai"), deviceCode: secret }),
  z.object({ kind: z.literal("anthropic"), verifier: secret, state: secret }),
]);

const CATALOG = [
  { id: "anthropic", label: "Anthropic (Claude)", models: ["claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-4-5"], baseUrl: "https://api.anthropic.com" },
  { id: "openai", label: "OpenAI (ChatGPT)", models: ["gpt-5.4", "gpt-5.3-codex", "gpt-5.2"], baseUrl: "https://api.openai.com/v1" },
  { id: "xai", label: "Grok (xAI)", models: ["grok-4", "grok-3", "grok-3-mini"], baseUrl: "https://api.x.ai/v1" },
  { id: "google", label: "Google (Gemini)", models: ["gemini-2.5-pro", "gemini-2.5-flash", "gemini-2.5-flash-lite"], baseUrl: "https://generativelanguage.googleapis.com/v1beta" },
  { id: "cloudflare", label: "Cloudflare AI Gateway", models: ["anthropic/claude-opus-4-6", "anthropic/claude-sonnet-4-6", "openai/gpt-5.4", "workers-ai/@cf/openai/gpt-oss-120b"], baseUrl: "https://gateway.ai.cloudflare.com" },
] as const;

/** The store needs sealed storage, not the account-auth implementation that owns its keys. */
type SealedStorage = {
  seal(purpose: string, value: unknown): Promise<string>;
  unseal(purpose: string, sealed: string, maxBytes?: number): Promise<unknown | null>;
};

type Deps = {
  sql: SqlStorage; keys: SealedStorage; accountId: string; fetcher: typeof fetch;
  now?: () => number; waitUntil(promise: Promise<unknown>): void;
  transaction?<T>(work: () => T): T;
  catalogTimeoutMs?: number;
};
export type ChatGPTMigrationResult = { migrated: number; imported: number; cleared: number };
/** Secrets only cross this boundary to trusted Worker code, never to HTTP or client RPC. */
export type { ResolvedCloudProvider } from "./cloud-contracts/types";
import type { ResolvedCloudProvider } from "./cloud-contracts/types";

export class CloudProviders {
  private readonly refreshing = new Map<string, Promise<{ credential: Credential; sealed: string } | null>>();
  private readonly catalogs = new Map<string, CatalogCache>();
  private readonly catalogDiagnostics = new Map<string, string>();
  private readonly catalogBackoffUntil = new Map<string, number>();
  private readonly legacyAppOptOut: boolean;
  private chatgptMigrated = false;
  private migrating: Promise<ChatGPTMigrationResult> | null = null;

  constructor(private readonly deps: Deps) {
    // Migration preserves legacy ciphertext and sealing purposes; explicit removal erases both copies.
    deps.sql.exec(`CREATE TABLE IF NOT EXISTS cloud_providers (
      id TEXT PRIMARY KEY, generation INTEGER NOT NULL DEFAULT 0, sealed TEXT, updated_at INTEGER NOT NULL)`);
    deps.sql.exec(`CREATE TABLE IF NOT EXISTS cloud_provider_default (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), model_json TEXT)`);
    deps.sql.exec(`CREATE TABLE IF NOT EXISTS cloud_provider_flows (
      id TEXT PRIMARY KEY, provider TEXT NOT NULL, generation INTEGER NOT NULL, sealed TEXT NOT NULL,
      expires_at INTEGER NOT NULL, next_poll INTEGER NOT NULL, interval_ms INTEGER NOT NULL, status TEXT NOT NULL)`);
    deps.sql.exec(`CREATE TABLE IF NOT EXISTS cloud_provider_accounts (
      id TEXT PRIMARY KEY, provider TEXT NOT NULL, generation INTEGER NOT NULL DEFAULT 0,
      sealed TEXT, seal_purpose TEXT NOT NULL, label TEXT NOT NULL, custom_label INTEGER NOT NULL DEFAULT 0,
      auth_kind TEXT NOT NULL, source_key TEXT UNIQUE, app_account TEXT, active INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, default_model_json TEXT, last_catalog_json TEXT)`);
    deps.sql.exec(`CREATE TABLE IF NOT EXISTS cloud_provider_settings (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), selection_json TEXT, policy_json TEXT NOT NULL,
      pending_default_json TEXT, policy_configured INTEGER NOT NULL DEFAULT 0, legacy_app_optout INTEGER NOT NULL DEFAULT 0,
      chatgpt_app_migrated INTEGER NOT NULL DEFAULT 0)`);
    deps.sql.exec(`CREATE TABLE IF NOT EXISTS cloud_provider_cooldowns (
      target_key TEXT PRIMARY KEY, provider TEXT NOT NULL, account_id TEXT NOT NULL, model TEXT NOT NULL, cooldown_json TEXT NOT NULL)`);
    const accountColumns = new Set(deps.sql.exec<{ name: string }>("PRAGMA table_info(cloud_provider_accounts)").toArray().map(c => c.name));
    if (!accountColumns.has("last_catalog_json")) {
      deps.sql.exec("ALTER TABLE cloud_provider_accounts ADD COLUMN last_catalog_json TEXT");
    }
    if (!accountColumns.has("model_policy_json")) {
      deps.sql.exec("ALTER TABLE cloud_provider_accounts ADD COLUMN model_policy_json TEXT");
    }
    const legacyAppOptOut = deps.sql.exec<{ sealed: string | null }>("SELECT sealed FROM cloud_providers WHERE id = 'openai'").toArray().some(row => row.sealed === null);
    const settingsColumns = new Set(deps.sql.exec<{ name: string }>("PRAGMA table_info(cloud_provider_settings)").toArray().map(c => c.name));
    if (!settingsColumns.has("legacy_app_optout")) {
      deps.sql.exec("ALTER TABLE cloud_provider_settings ADD COLUMN legacy_app_optout INTEGER NOT NULL DEFAULT 0");
      deps.sql.exec("UPDATE cloud_provider_settings SET legacy_app_optout = ?", legacyAppOptOut ? 1 : 0);
    }
    if (!settingsColumns.has("pending_default_json")) deps.sql.exec("ALTER TABLE cloud_provider_settings ADD COLUMN pending_default_json TEXT");
    if (!settingsColumns.has("policy_configured")) deps.sql.exec("ALTER TABLE cloud_provider_settings ADD COLUMN policy_configured INTEGER NOT NULL DEFAULT 0");
    if (!settingsColumns.has("chatgpt_app_migrated")) deps.sql.exec("ALTER TABLE cloud_provider_settings ADD COLUMN chatgpt_app_migrated INTEGER NOT NULL DEFAULT 0");
    const columns = new Set(deps.sql.exec<{ name: string }>("PRAGMA table_info(cloud_provider_flows)").toArray().map(c => c.name));
    for (const column of ["account_id", "seal_purpose"]) {
      if (!columns.has(column)) deps.sql.exec(`ALTER TABLE cloud_provider_flows ADD COLUMN ${column} TEXT`);
    }
    this.migrateLegacy(legacyAppOptOut);
    this.legacyAppOptOut = !!this.settings().legacy_app_optout;
  }

  private now() { return this.deps.now?.() ?? Date.now(); }
  private catalogTimeoutMs() { return this.deps.catalogTimeoutMs ?? CATALOG_TIMEOUT_MS; }

  /** Safe non-secret status for the last failed catalog fetch with no fallback (e.g. "HTTP 401", "timeout", "unavailable"). */
  catalogDiagnostic(accountId: string): string | null {
    return this.catalogDiagnostics.get(accountId) ?? null;
  }
  private legacyPurpose(provider: CloudProviderId) { return `${PURPOSE}\0${this.deps.accountId}\0${provider}`; }
  private row(id: string) { return this.deps.sql.exec<Row>("SELECT * FROM cloud_provider_accounts WHERE id = ?", id).toArray()[0]; }
  private rows(provider?: CloudProviderId) {
    return (provider
      ? this.deps.sql.exec<Row>("SELECT * FROM cloud_provider_accounts WHERE provider = ? ORDER BY created_at, rowid", provider)
      : this.deps.sql.exec<Row>("SELECT * FROM cloud_provider_accounts ORDER BY created_at, rowid")).toArray();
  }
  private definition(provider: CloudProviderId) { return CATALOG.find(p => p.id === provider)!; }
  private same(row: Row) {
    const current = this.row(row.id);
    return !!current && current.generation === row.generation && current.sealed === row.sealed && current.active === row.active;
  }
  private parse<T>(schema: z.ZodType<T>, raw: string | null | undefined): T | null {
    if (!raw) return null;
    try { const parsed = schema.safeParse(JSON.parse(raw)); return parsed.success ? parsed.data : null; }
    catch { return null; }
  }

  /** Synchronous, idempotent copy. A source tombstone prevents restart/import resurrection. */
  private migrateLegacy(legacyAppOptOut: boolean) {
    const legacy = this.deps.sql.exec<LegacyRow>("SELECT * FROM cloud_providers").toArray();
    for (const row of legacy) {
      if (!cloudProviderIdSchema.safeParse(row.id).success) continue;
      this.deps.sql.exec(`INSERT OR IGNORE INTO cloud_provider_accounts
        (id, provider, generation, sealed, seal_purpose, label, auth_kind, source_key, active, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?)`,
        crypto.randomUUID(), row.id, row.generation, row.sealed, this.legacyPurpose(row.id), this.definition(row.id).label,
        `legacy:${row.id}`, row.sealed ? 1 : 0, row.updated_at, row.updated_at);
    }
    const oldFlows = this.deps.sql.exec<FlowRow>("SELECT * FROM cloud_provider_flows WHERE account_id IS NULL").toArray();
    for (const flow of oldFlows) {
      if (!cloudProviderIdSchema.safeParse(flow.provider).success) continue;
      let row = this.rows(flow.provider).find(r => r.source_key === `legacy:${flow.provider}`);
      if (!row) {
        row = this.createRow(flow.provider, undefined, flow.provider === "anthropic" ? "oauthCode" : "deviceCode", `legacy:${flow.provider}`);
        this.deps.sql.exec("UPDATE cloud_provider_accounts SET generation = ? WHERE id = ?", flow.generation, row.id);
      }
      this.deps.sql.exec("UPDATE cloud_provider_flows SET account_id = ?, seal_purpose = ? WHERE id = ? AND account_id IS NULL",
        row.id, `${this.legacyPurpose(flow.provider)}\0flow\0${flow.id}`, flow.id);
    }
    const oldDefault = this.parse(defaultCloudModelSchema,
      this.deps.sql.exec<{ model_json: string | null }>("SELECT model_json FROM cloud_provider_default WHERE singleton = 1").toArray()[0]?.model_json);
    const account = oldDefault ? this.rows(oldDefault.provider).find(r => r.source_key === `legacy:${oldDefault.provider}`) : undefined;
    const selection = oldDefault && account ? { mode: "pinned", ...oldDefault, accountId: account.id } : null;
    const inserted = this.deps.sql.exec(`INSERT OR IGNORE INTO cloud_provider_settings (singleton, selection_json, policy_json, pending_default_json, legacy_app_optout)
      VALUES (1, ?, ?, ?, ?)`, selection ? JSON.stringify(selection) : null, JSON.stringify({ enabled: false, primary: null, fallbacks: [] }),
      oldDefault && !account ? JSON.stringify(oldDefault) : null, legacyAppOptOut ? 1 : 0).rowsWritten;
    if (inserted && account && oldDefault) {
      const { provider: _, ...model } = oldDefault;
      this.deps.sql.exec("UPDATE cloud_provider_accounts SET default_model_json = ? WHERE id = ?", JSON.stringify(model), account.id);
    }
  }

  private createRow(provider: CloudProviderId, label: string | undefined, authKind: string, sourceKey?: string) {
    if (this.rows(provider).filter(r => r.active || this.hasFlow(r.id)).length >= 64) throw new CloudProviderRefused("Too many accounts for this provider");
    const id = crypto.randomUUID();
    const now = this.now();
    this.deps.sql.exec(`INSERT INTO cloud_provider_accounts
      (id, provider, label, custom_label, auth_kind, source_key, app_account, seal_purpose, active, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, NULL, ?, 0, ?, ?)`, id, provider, label ?? this.definition(provider).label,
      label ? 1 : 0, authKind, sourceKey ?? null,
      sourceKey === `legacy:${provider}` ? this.legacyPurpose(provider) : `axo-cloud-provider-v2\0${this.deps.accountId}\0${provider}\0${id}`, now, now);
    return this.row(id)!;
  }

  private async unsealLegacyAppChatGPT(sealed: string): Promise<Extract<Credential, { kind: "openai" }> | null> {
    const value = await this.deps.keys.unseal(`apps-grant\0${this.deps.accountId}`, sealed, 65_536);
    const parsed = credentialSchema.safeParse(value);
    return parsed.success && parsed.data.kind === "openai" ? parsed.data : null;
  }

  /**
   * Lossless, idempotent pre-Phase-3 migration (RFD0104): copies any live `apps.chatgpt` grant
   * out of `app_accounts` into an owned `deviceCode` credential sealed under `cloud_provider_accounts`,
   * preserving UUIDs, routing chains, cooldowns, and defaults so retiring `app_accounts` never
   * breaks OpenAI Codex / Cloud Ask Axo.
   */
  async migrateChatGPTApps(): Promise<ChatGPTMigrationResult> {
    if (this.migrating) return this.migrating;
    const work = this.runChatGPTMigration().finally(() => {
      if (this.migrating === work) this.migrating = null;
    });
    this.migrating = work;
    return work;
  }

  private async ensureMigrated(): Promise<void> {
    if (this.chatgptMigrated) return;
    await this.migrateChatGPTApps();
  }

  private async runChatGPTMigration(): Promise<ChatGPTMigrationResult> {
    const settings = this.settings();
    const pendingAppRows = this.deps.sql.exec<Row>(
      "SELECT * FROM cloud_provider_accounts WHERE provider = 'openai' AND (app_account IS NOT NULL OR auth_kind = 'appOAuth') ORDER BY created_at, rowid",
    ).toArray();
    if (settings.chatgpt_app_migrated && pendingAppRows.length === 0) {
      this.chatgptMigrated = true;
      return { migrated: 0, imported: 0, cleared: 0 };
    }

    const hasAppAccounts = this.deps.sql.exec(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'app_accounts'",
    ).toArray().length > 0;
    const appGrants = new Map<string, string>();
    if (hasAppAccounts) {
      const legacyRows = this.deps.sql.exec<{ account: string; grant_sealed: string }>(
        "SELECT account, grant_sealed FROM app_accounts WHERE app = 'chatgpt' AND grant_sealed IS NOT NULL ORDER BY created_at, account",
      ).toArray();
      for (const legacy of legacyRows) appGrants.set(legacy.account.toLowerCase(), legacy.grant_sealed);
    }

    let migrated = 0;
    let imported = 0;
    let cleared = 0;

    // Step 1: Migrate existing cloud_provider_accounts rows that previously borrowed apps.chatgpt.
    for (const row of pendingAppRows) {
      if (!row.active) {
        this.deps.sql.exec(
          "UPDATE cloud_provider_accounts SET app_account = NULL, auth_kind = 'deviceCode' WHERE id = ? AND active = 0",
          row.id,
        );
        continue;
      }
      if (row.sealed) {
        this.deps.sql.exec(
          "UPDATE cloud_provider_accounts SET app_account = NULL, auth_kind = 'deviceCode', updated_at = ? WHERE id = ? AND active = 1 AND generation = ?",
          this.now(), row.id, row.generation,
        );
        continue;
      }
      const appAccount = (row.app_account
        ?? (row.source_key?.startsWith("app:chatgpt:") ? row.source_key.slice("app:chatgpt:".length) : null))?.toLowerCase() ?? null;
      const legacySealed = appAccount ? appGrants.get(appAccount) : undefined;
      const credential = legacySealed ? await this.unsealLegacyAppChatGPT(legacySealed) : null;
      if (credential) {
        const sealed = await this.deps.keys.seal(row.seal_purpose, credential);
        const changed = this.deps.sql.exec(
          `UPDATE cloud_provider_accounts
           SET sealed = ?, auth_kind = 'deviceCode', app_account = NULL, updated_at = ?
           WHERE id = ? AND active = 1 AND sealed IS NULL AND generation = ?`,
          sealed, this.now(), row.id, row.generation,
        ).rowsWritten;
        if (changed) {
          this.catalogs.delete(row.id);
          migrated++;
        }
      } else {
        const changed = this.deps.sql.exec(
          `UPDATE cloud_provider_accounts
           SET app_account = NULL, auth_kind = 'deviceCode', updated_at = ?, last_catalog_json = NULL
           WHERE id = ? AND sealed IS NULL AND generation = ?`,
          this.now(), row.id, row.generation,
        ).rowsWritten;
        if (changed) {
          this.catalogs.delete(row.id);
          this.catalogDiagnostics.delete(row.id);
          cleared++;
        }
      }
    }

    // Step 2: One-time lossless import of any live apps.chatgpt rows not yet materialized in cloud_provider_accounts.
    if (!this.legacyAppOptOut && !settings.chatgpt_app_migrated) {
      const existingSourceKeys = new Set(
        this.rows("openai").map(r => r.source_key).filter((key): key is string => Boolean(key)),
      );
      for (const [account, legacySealed] of appGrants) {
        const sourceKey = `app:chatgpt:${account}`;
        if (existingSourceKeys.has(sourceKey)) continue;
        if (this.rows("openai").filter(r => r.active || this.hasFlow(r.id)).length >= 64) break;
        const credential = await this.unsealLegacyAppChatGPT(legacySealed);
        if (!credential) continue;
        const id = crypto.randomUUID();
        const now = this.now();
        const sealPurpose = `axo-cloud-provider-v2\0${this.deps.accountId}\0openai\0${id}`;
        const sealed = await this.deps.keys.seal(sealPurpose, credential);
        const inserted = this.deps.sql.exec(
          `INSERT OR IGNORE INTO cloud_provider_accounts
           (id, provider, generation, sealed, seal_purpose, label, custom_label, auth_kind, source_key, app_account, active, created_at, updated_at)
           VALUES (?, 'openai', 0, ?, ?, ?, 0, 'deviceCode', ?, NULL, 1, ?, ?)`,
          id, sealed, sealPurpose, account, sourceKey, now, now,
        ).rowsWritten;
        if (inserted) {
          existingSourceKeys.add(sourceKey);
          imported++;
        }
      }

      const pending = this.parse(defaultCloudModelSchema, this.settings().pending_default_json);
      if (pending && !this.selection()) {
        const account = this.rows(pending.provider).find(row => row.active && !!row.sealed && !!row.source_key?.startsWith("app:chatgpt:"));
        if (account) {
          const { provider: _, ...model } = pending;
          this.deps.sql.exec("UPDATE cloud_provider_accounts SET default_model_json = COALESCE(default_model_json, ?) WHERE id = ?", JSON.stringify(model), account.id);
          this.persistSelection({ mode: "pinned", ...pending, accountId: account.id });
        } else {
          this.deps.sql.exec("UPDATE cloud_provider_settings SET pending_default_json = NULL WHERE singleton = 1");
        }
      }
    }

    this.deps.sql.exec("UPDATE cloud_provider_settings SET chatgpt_app_migrated = 1 WHERE singleton = 1");
    this.chatgptMigrated = true;
    return { migrated, imported, cleared };
  }
  private hasFlow(accountId: string) {
    return !!this.deps.sql.exec("SELECT id FROM cloud_provider_flows WHERE account_id = ? AND expires_at > ? LIMIT 1", accountId, this.now()).toArray().length;
  }
  private account(provider: CloudProviderId, accountId?: string, includePending = false): Row | undefined {
    if (accountId !== undefined) {
      if (!z.uuid().safeParse(accountId).success) return undefined;
      const row = this.row(accountId);
      return row?.provider === provider && (row.active || (includePending && this.hasFlow(row.id))) ? row : undefined;
    }
    const candidates = this.rows(provider).filter(r => r.active || (includePending && this.hasFlow(r.id)));
    return candidates.length === 1 ? candidates[0] : undefined;
  }
  private requireAccount(provider: CloudProviderId, accountId?: string, includePending = false) {
    const row = this.account(provider, accountId, includePending);
    if (!row) {
      const message = accountId ? "This account is not connected to this provider"
        : this.rows(provider).some(r => r.active || includePending && this.hasFlow(r.id)) ? "Choose a specific connected account"
        : "Connect this provider before selecting an account";
      throw new CloudProviderRefused(message);
    }
    return row;
  }
  private owns(row: Row) {
    const expected = row.source_key === `legacy:${row.provider}` ? this.legacyPurpose(row.provider)
      : `axo-cloud-provider-v2\0${this.deps.accountId}\0${row.provider}\0${row.id}`;
    return row.seal_purpose === expected;
  }
  private async open(row: Row): Promise<Credential | null> {
    if (!row.sealed || !this.owns(row)) return null;
    const parsed = credentialSchema.safeParse(await this.deps.keys.unseal(row.seal_purpose, row.sealed, 131_072));
    if (!parsed.success || (parsed.data.kind !== "apiKey" && parsed.data.kind !== row.provider)) return null;
    return parsed.data;
  }
  private settings() {
    return this.deps.sql.exec<{ selection_json: string | null; policy_json: string; pending_default_json: string | null; policy_configured: number; legacy_app_optout: number; chatgpt_app_migrated: number }>("SELECT * FROM cloud_provider_settings WHERE singleton = 1").one();
  }
  private selection() { return this.parse(cloudDefaultSelectionSchema, this.settings().selection_json); }
  private policy(): CloudFallbackPolicy {
    const settings = this.settings();
    const policy = this.parse(cloudFallbackPolicySchema, settings.policy_json) ?? { enabled: false, primary: null, fallbacks: [] };
    if (!settings.policy_configured) policy.enabled = this.rows().some(row => row.active && !!row.sealed);
    return policy;
  }
  private persistSelection(selection: CloudDefaultSelection | null) {
    this.deps.sql.exec("UPDATE cloud_provider_settings SET selection_json = ?, pending_default_json = NULL WHERE singleton = 1", selection ? JSON.stringify(selection) : null);
    const model = selection?.mode === "pinned" ? { provider: selection.provider, model: selection.model, ...(selection.thinking ? { thinking: selection.thinking } : {}) } : null;
    this.deps.sql.exec(`INSERT INTO cloud_provider_default (singleton, model_json) VALUES (1, ?)
      ON CONFLICT (singleton) DO UPDATE SET model_json = excluded.model_json`, model ? JSON.stringify(model) : null);
  }
  private cooldowns() {
    const rows = this.deps.sql.exec<{ target_key: string; cooldown_json: string }>("SELECT * FROM cloud_provider_cooldowns ORDER BY target_key").toArray();
    const current: CloudProviderCooldown[] = [];
    for (const row of rows) {
      const value = this.parse(cloudProviderCooldownSchema, row.cooldown_json);
      if (value && value.expiresAt > this.now()) current.push(value);
      else this.deps.sql.exec("DELETE FROM cloud_provider_cooldowns WHERE target_key = ?", row.target_key);
    }
    return current;
  }

  async snapshot(options: { staleWhileRevalidate?: boolean } = {}): Promise<CloudProvidersSnapshot> {
    await this.ensureMigrated();
    const rows = this.rows().filter(row => row.active);
    const candidates = await Promise.all(rows.map(async row => {
      let connection: CatalogConnection | null = null;
      let account: CloudProviderAccount = {
        accountId: row.id, provider: row.provider, label: row.label, connected: false,
        authKind: this.authKind(row), generation: row.generation, createdAt: row.created_at, updatedAt: row.updated_at,
        baseUrl: this.definition(row.provider).baseUrl,
        defaultModel: this.parse(cloudAccountDefaultModelSchema, row.default_model_json), models: [],
        modelPolicy: this.modelPolicyOf(row),
      };
      const applyConnection = (conn: CatalogConnection) => {
        const { credential, baseUrl } = conn.resolved;
        const current = conn.row;
        account = {
          ...account, connected: true, baseUrl, authKind: this.authKind(current, credential),
          label: this.publicLabel(current, credential), generation: current.generation, updatedAt: current.updated_at,
          ...(credential.kind === "apiKey" ? { keyHint: `••••${credential.apiKey.length > 8 ? credential.apiKey.slice(-4) : ""}` } : {}),
          ...(credential.kind !== "apiKey" && credential.expiresAt ? { expiresAt: credential.expiresAt } : {}),
        };
      };
      try {
        // Decouple OAuth token refresh from the catalog fetch deadline so a slow cold-start refresh never starves model discovery.
        const resolveSignal = AbortSignal.timeout(RESOLVE_TIMEOUT_MS);
        // A stale-while-revalidate GET must not block on an OAuth refresh either; background catalog
        // refresh retries the refresh on 401, and gateway/runtime resolution still refreshes on demand.
        connection = await catalogDeadline(this.catalogConnection(row, { refresh: !options.staleWhileRevalidate }), resolveSignal);
        if (connection) {
          const currentConnection = connection;
          applyConnection(currentConnection);
          if (options.staleWhileRevalidate) {
            const cached = this.catalogs.get(row.id);
            const fresh = cached?.identity === currentConnection.identity && !!cached.models && cached.expiresAt > this.now();
            const stale = fresh ? cached!.models! : this.lastKnownGoodCatalog(currentConnection.row, cached);
            const backoff = this.catalogBackoffUntil.get(row.id) ?? 0;
            const inFlight = cached?.identity === currentConnection.identity && Boolean(cached.pending);
            const scheduleRefresh = () => {
              if (inFlight || this.now() < backoff) return;
              const refreshSignal = AbortSignal.timeout(this.catalogTimeoutMs());
              this.deps.waitUntil(this.catalog(currentConnection, refreshSignal).catch(() => undefined));
            };
            if (fresh) {
              account.models = structuredClone(cached!.models!);
            } else if (stale || this.catalogDiagnostics.has(row.id)) {
              // Serve the persisted/last-known-good catalog immediately (or empty after a known
              // failure) and refresh in the background. GET /api/v1/account/providers must not
              // wait on upstream model listings once a catalog or failure is known.
              if (stale) account.models = structuredClone(stale);
              scheduleRefresh();
            } else {
              // First-ever catalog for this connected account (e.g. immediate GET after OAuth
              // login): wait once for the bounded fetch so the settings page has models.
              const catalogSignal = AbortSignal.timeout(this.catalogTimeoutMs());
              const result = await this.catalog(currentConnection, catalogSignal);
              connection = result.connection;
              applyConnection(connection);
              account.models = structuredClone(result.models);
            }
          } else {
            // Synchronous snapshot (connect/login/mutations): wait for the bounded fetch.
            const catalogSignal = AbortSignal.timeout(this.catalogTimeoutMs());
            const result = await this.catalog(currentConnection, catalogSignal);
            connection = result.connection;
            applyConnection(connection);
            account.models = structuredClone(result.models);
          }
        }
      } catch { /* Public output never includes provider failure bodies or credentials. */ }
      return { row, account, connection };
    }));
    const current = await Promise.all(candidates.map(c => c.connection ? this.catalogCurrent(c.connection) : true));
    // No await after the final generation check: another account's validation may have yielded.
    const accounts = candidates.flatMap((candidate, index) => {
      const row = this.row(candidate.row.id);
      if (!row?.active || row.generation !== candidate.account.generation) return [];
      const valid = current[index] && (!candidate.connection || this.same(candidate.connection.row));
      const metadata = { label: this.publicLabel(row, candidate.connection?.resolved.credential), updatedAt: row.updated_at,
        defaultModel: this.parse(cloudAccountDefaultModelSchema, row.default_model_json),
        modelPolicy: this.modelPolicyOf(row) };
      return [{ ...candidate.account, ...metadata, ...(!valid ? { connected: false, models: [] } : {}) }];
    });
    const selection = this.selection();
    const providers = CATALOG.map(definition => {
      const entries = accounts.filter(account => account.provider === definition.id);
      const connected = entries.filter(account => account.connected);
      const preferred = connected.find(a => selection?.mode === "pinned" && a.accountId === selection.accountId) ?? connected[0];
      const models = new Map<string, CloudModel>();
      for (const account of connected) for (const model of account.models) if (!models.has(model.id)) models.set(model.id, model);
      return {
        id: definition.id, label: definition.label, accounts: entries, connected: !!preferred,
        supportsDeviceLogin: definition.id === "openai" || definition.id === "xai",
        supportsOAuthCodeLogin: definition.id === "anthropic", supportsApiKey: true,
        baseUrl: preferred?.baseUrl ?? definition.baseUrl,
        models: entries.length || rows.some(row => row.provider === definition.id) ? [...models.values()] : definition.models.map(id => ({ id, label: id })),
        ...(preferred ? { authKind: preferred.authKind, accountLabel: preferred.label, keyHint: preferred.keyHint, expiresAt: preferred.expiresAt, updatedAt: preferred.updatedAt } : {}),
      };
    });
    return { providers, defaultSelection: selection, fallbackPolicy: this.policy(), cooldowns: this.cooldowns(),
      defaultModel: selection?.mode === "pinned" ? { provider: selection.provider, model: selection.model, ...(selection.thinking ? { thinking: selection.thinking } : {}) } : null };
  }
  private authKind(row: Row, credential?: Credential): CloudProviderAccount["authKind"] {
    if (credential) return credential.kind === "apiKey" ? "apiKey" : credential.kind === "anthropic" ? "oauthCode" : "deviceCode";
    return row.auth_kind === "deviceCode" || row.auth_kind === "oauthCode" ? row.auth_kind : "apiKey";
  }
  private modelPolicyOf(row: Pick<Row, "model_policy_json">) {
    return normalizeCloudModelPolicy(this.parse(cloudModelPolicySchema, row.model_policy_json));
  }
  private publicLabel(row: Row, credential?: Credential) {
    if (row.custom_label) return row.label;
    const label = credential?.kind === "openai" ? credential.email ?? credential.chatgptAccountId
      : credential && credential.kind !== "apiKey" ? credential.accountLabel : null;
    const parsed = cloudProviderAccountSchema.shape.label.safeParse(label);
    return parsed.success ? parsed.data : row.label;
  }

  private catalogIdentity(row: Row, credential: Credential): string {
    return JSON.stringify([this.deps.accountId, row.id, row.generation, row.sealed, credential]);
  }
  private async catalogConnection(before: Row, options: { refresh?: boolean } = {}): Promise<CatalogConnection | null> {
    const resolved = await this.resolve(before.provider, before.id, options);
    const row = this.row(before.id);
    if (!resolved || !row || !row.active || before.generation !== row.generation) return null;
    return { resolved, row, identity: this.catalogIdentity(row, resolved.credential) };
  }
  private async catalogCurrent(connection: CatalogConnection): Promise<boolean> {
    return this.same(connection.row);
  }
  private lastKnownGoodCatalog(row: Row, prior?: CatalogCache): CloudModel[] | null {
    if (prior && prior.generation === row.generation && prior.lastKnownGood && prior.lastKnownGood.length > 0) {
      return prior.lastKnownGood;
    }
    const persisted = this.parse(persistedCatalogSchema, row.last_catalog_json);
    return persisted && persisted.length > 0 ? persisted : null;
  }
  private async retryCatalogAfter401(connection: CatalogConnection): Promise<{ models: CloudModel[]; connection: CatalogConnection } | { connection: CatalogConnection; error: unknown } | null> {
    const { resolved, row } = connection;
    if (resolved.credential.kind === "apiKey") return null;
    const refreshSignal = AbortSignal.timeout(RESOLVE_TIMEOUT_MS);
    let nextConnection: CatalogConnection | null = null;
    if (this.same(row)) {
      const refreshed = await catalogDeadline(this.refresh(row, resolved.credential, { invalidateOnFailure: false }), refreshSignal);
      if (!refreshed) return null;
      const updatedRow = this.row(row.id);
      if (!updatedRow || !updatedRow.active || updatedRow.generation !== row.generation || updatedRow.sealed !== refreshed.sealed) return null;
      nextConnection = {
        resolved: { ...resolved, credential: refreshed.credential },
        row: updatedRow,
        identity: this.catalogIdentity(updatedRow, refreshed.credential),
      };
    } else {
      const updatedRow = this.row(row.id);
      if (!updatedRow || !updatedRow.active || updatedRow.generation !== row.generation || !updatedRow.sealed) return null;
      nextConnection = await catalogDeadline(this.catalogConnection(updatedRow), refreshSignal);
      if (!nextConnection || nextConnection.row.sealed === row.sealed) return null;
    }
    const retrySignal = AbortSignal.timeout(this.catalogTimeoutMs());
    try {
      const models = await this.fetchCatalog(nextConnection.resolved, retrySignal);
      return { models, connection: nextConnection };
    } catch (error) {
      return { connection: nextConnection, error };
    }
  }
  private async catalog(connection: CatalogConnection, signal: AbortSignal): Promise<CatalogResult> {
    const id = connection.row.id;
    const cached = this.catalogs.get(id);
    if (cached?.identity === connection.identity) {
      if (cached.models && cached.expiresAt > this.now()) {
        return { models: cached.models, connection, diagnostic: null };
      }
      if (cached.pending) {
        try { return await catalogDeadline(cached.pending, signal); }
        catch (error) {
          const fallback = this.same(connection.row) ? this.lastKnownGoodCatalog(connection.row, cached) : null;
          if (fallback) {
            this.catalogDiagnostics.delete(id);
            return { models: fallback, connection, diagnostic: null };
          }
          const diagnostic = error instanceof CatalogError ? error.diagnostic : "timeout";
          this.catalogDiagnostics.set(id, diagnostic);
          this.catalogBackoffUntil.set(id, this.now() + 30_000);
          return { models: [], connection, diagnostic };
        }
      }
    }
    const priorLastKnownGood = this.lastKnownGoodCatalog(connection.row, cached) ?? undefined;
    const slot: CatalogCache = {
      identity: connection.identity,
      generation: connection.row.generation,
      expiresAt: 0,
      ...(priorLastKnownGood ? { lastKnownGood: priorLastKnownGood } : {}),
    };
    this.catalogs.set(id, slot);
    slot.pending = (async (): Promise<CatalogResult> => {
      let activeConnection = connection;
      let catalogError: CatalogError | null = null;
      try {
        const models = await this.fetchCatalog(activeConnection.resolved, signal);
        return this.commitCatalogSuccess(id, slot, activeConnection, models, signal);
      } catch (error) {
        if (error instanceof CatalogError && error.statusCode === 401 && activeConnection.resolved.credential.kind !== "apiKey") {
          let retried: Awaited<ReturnType<CloudProviders["retryCatalogAfter401"]>> = null;
          try { retried = await this.retryCatalogAfter401(activeConnection); }
          catch (retryError) {
            catalogError = retryError instanceof CatalogError
              ? retryError
              : new CatalogError("Model catalog unavailable", "unavailable", true);
          }
          if (retried) {
            activeConnection = retried.connection;
            if ("models" in retried) {
              return this.commitCatalogSuccess(id, slot, activeConnection, retried.models, signal, true);
            }
            catalogError = retried.error instanceof CatalogError
              ? retried.error
              : new CatalogError("Model catalog unavailable", "unavailable", true);
          } else if (!catalogError) {
            catalogError = error;
          }
        } else {
          catalogError = error instanceof CatalogError
            ? error
            : new CatalogError("Model catalog unavailable", "unavailable", true);
        }
      }
      if (catalogError.transient && this.same(activeConnection.row)) {
        const fallback = this.lastKnownGoodCatalog(activeConnection.row, slot);
        if (fallback) {
          const fallbackSlot: CatalogCache = {
            identity: activeConnection.identity,
            generation: activeConnection.row.generation,
            expiresAt: 0,
            lastKnownGood: fallback,
          };
          if (this.catalogs.get(id) === slot || !this.catalogs.has(id)) {
            this.catalogs.set(id, fallbackSlot);
          }
          this.catalogDiagnostics.delete(id);
          // Keep the stale catalog served without hammering a degraded upstream on every GET.
          this.catalogBackoffUntil.set(id, this.now() + 30_000);
          return { models: fallback, connection: activeConnection, diagnostic: null };
        }
      }
      if (this.catalogs.get(id) === slot) this.catalogs.delete(id);
      if (this.same(activeConnection.row)) {
        this.catalogDiagnostics.set(id, catalogError.diagnostic);
        this.catalogBackoffUntil.set(id, this.now() + 30_000);
      } else {
        this.catalogDiagnostics.delete(id);
        this.catalogBackoffUntil.delete(id);
      }
      return { models: [], connection: activeConnection, diagnostic: catalogError.diagnostic };
    })();
    try { return await slot.pending; }
    finally { slot.pending = undefined; }
  }
  private async commitCatalogSuccess(
    id: string,
    slot: CatalogCache,
    activeConnection: CatalogConnection,
    models: CloudModel[],
    signal: AbortSignal,
    fromRefreshRetry = false,
  ): Promise<CatalogResult> {
    const stillValid = (!signal.aborted || fromRefreshRetry)
      && (this.catalogs.get(id) === slot || (fromRefreshRetry && !this.catalogs.has(id)))
      && await this.catalogCurrent(activeConnection);
    if (stillValid) {
      const nextSlot: CatalogCache = {
        identity: activeConnection.identity,
        generation: activeConnection.row.generation,
        expiresAt: this.now() + CATALOG_TTL_MS,
        models,
        ...(models.length > 0 ? { lastKnownGood: models } : slot.lastKnownGood ? { lastKnownGood: slot.lastKnownGood } : {}),
      };
      this.catalogs.set(id, nextSlot);
      if (models.length > 0) {
        this.deps.sql.exec(
          "UPDATE cloud_provider_accounts SET last_catalog_json = ? WHERE id = ? AND active = 1 AND generation = ? AND sealed = ?",
          JSON.stringify(models), activeConnection.row.id, activeConnection.row.generation, activeConnection.row.sealed,
        );
      }
      this.catalogDiagnostics.delete(id);
      this.catalogBackoffUntil.delete(id);
      return { models, connection: activeConnection, diagnostic: null };
    }
    if (this.catalogs.get(id) === slot) this.catalogs.delete(id);
    return { models: [], connection: activeConnection, diagnostic: null };
  }

  async request(input: CloudProviderRequest): Promise<CloudProviderResult> {
    const parsed = cloudProviderRequestSchema.safeParse(input);
    if (!parsed.success) throw new CloudProviderRefused("Invalid provider request");
    await this.ensureMigrated();
    const request = parsed.data;
    const freshCatalog = request.op === "connectApiKey" || request.op === "completeLogin";
    switch (request.op) {
      case "get": return this.snapshot({ staleWhileRevalidate: true });
      case "startLogin": return this.startLogin(request.provider, request.label);
      case "pollLogin": return this.pollLogin(request.provider, request.flowId);
      case "completeLogin": await this.completeLogin(request.provider, request.flowId, request.code); break;
      case "connectApiKey": {
        if (request.provider !== "cloudflare" && (request.cloudflareAccountId !== undefined || request.cloudflareGatewayId !== undefined)) {
          throw new CloudProviderRefused("Cloudflare account and gateway IDs apply only to Cloudflare AI Gateway");
        }
        if (request.provider === "cloudflare") {
          const cloudflareAccountId = request.cloudflareAccountId ?? await discoverCloudflareAccountId(request.apiKey, this.deps.fetcher);
          if (!cloudflareAccountId) {
            throw new CloudProviderRefused("Enter your Cloudflare Account ID (32-character hex ID from the Cloudflare dashboard).");
          }
          const cloudflareGatewayId = request.cloudflareGatewayId ?? "default";
          const row = this.createRow(request.provider, request.label, "apiKey");
          await this.save(row, { kind: "apiKey", apiKey: request.apiKey, cloudflareAccountId, cloudflareGatewayId });
          break;
        }
        const row = this.createRow(request.provider, request.label, "apiKey");
        await this.save(row, { kind: "apiKey", apiKey: request.apiKey });
        break;
      }
      case "disconnect": {
        const row = this.account(request.provider, request.accountId, true);
        if (!row && request.accountId === undefined && !this.rows(request.provider).some(r => r.active || this.hasFlow(r.id))) break;
        await this.disconnect(row ?? this.requireAccount(request.provider, request.accountId, true));
        break;
      }
      case "test": await this.test(request.provider, this.requireAccount(request.provider, request.accountId).id); return { ok: true };
      case "rename": {
        const row = this.requireAccount(request.provider, request.accountId);
        this.deps.sql.exec("UPDATE cloud_provider_accounts SET label = ?, custom_label = 1, updated_at = ? WHERE id = ?", request.label, this.now(), row.id);
        break;
      }
      case "setModelPolicy": {
        const row = this.requireAccount(request.provider, request.accountId);
        const policy = normalizeCloudModelPolicy({
          allowed: request.allowed ?? request.allowedModels ?? request.modelPolicy?.allowed,
          forbidden: request.forbidden ?? request.forbiddenModels ?? request.modelPolicy?.forbidden,
        });
        const stored = policy.allowed.length || policy.forbidden.length ? JSON.stringify(policy) : null;
        this.deps.sql.exec("UPDATE cloud_provider_accounts SET model_policy_json = ?, updated_at = ? WHERE id = ?", stored, this.now(), row.id);
        break;
      }
      case "setAccountDefault": {
        const row = this.requireAccount(request.provider, request.accountId);
        const model = request.model ? { model: request.model, ...(request.thinking ? { thinking: request.thinking } : {}) } : null;
        this.deps.sql.exec("UPDATE cloud_provider_accounts SET default_model_json = ?, updated_at = ? WHERE id = ?", model ? JSON.stringify(model) : null, this.now(), row.id);
        break;
      }
      case "setDefaultSelection": {
        if (request.defaultSelection?.mode === "pinned") await this.validateTargets([request.defaultSelection]);
        this.persistSelection(request.defaultSelection);
        break;
      }
      case "setFallbackPolicy": {
        const policy = request.fallbackPolicy;
        const targets = [...(policy.primary ? [policy.primary] : []), ...policy.fallbacks];
        if (new Set(targets.map(cloudProviderTargetKey)).size !== targets.length) throw new CloudProviderRefused("Fallback targets must be unique");
        await this.validateTargets(targets);
        this.deps.sql.exec("UPDATE cloud_provider_settings SET policy_json = ?, policy_configured = 1 WHERE singleton = 1", JSON.stringify(policy));
        break;
      }
      case "clearCooldowns": {
        if (request.target) this.deps.sql.exec("DELETE FROM cloud_provider_cooldowns WHERE target_key = ?", cloudProviderTargetKey(request.target));
        else this.deps.sql.exec("DELETE FROM cloud_provider_cooldowns");
        break;
      }
      case "setDefault": {
        if (!request.defaultModel) this.persistSelection(null);
        else {
          const target = { ...request.defaultModel, accountId: this.requireAccount(request.defaultModel.provider).id };
          await this.validateTargets([target]);
          this.persistSelection({ mode: "pinned", ...target });
        }
        break;
      }
    }
    return this.snapshot({ staleWhileRevalidate: !freshCatalog });
  }
  private async validateTargets(targets: CloudProviderTarget[]) {
    const checked = await Promise.all(targets.map(async target => {
      const resolved = await this.resolve(target.provider, target.accountId);
      const row = this.row(target.accountId);
      if (!resolved || !row) throw new CloudProviderRefused("Connect this account before selecting it");
      return row;
    }));
    if (checked.some(row => !row.active || !this.same(row))) throw new CloudProviderRefused("Connect this account before selecting it");
  }

  private async save(row: Row, credential: Credential, flow?: FlowRow) {
    const sealed = await this.deps.keys.seal(row.seal_purpose, credential);
    if (flow) this.flow(flow.provider, flow.id);
    const changed = this.deps.sql.exec(`UPDATE cloud_provider_accounts
      SET sealed = ?, active = 1, generation = generation + 1, auth_kind = ?, label = ?, updated_at = ?, last_catalog_json = NULL
      WHERE id = ? AND generation = ? AND sealed IS ?`, sealed, this.authKind(row, credential), this.publicLabel(row, credential), this.now(), row.id, row.generation, row.sealed).rowsWritten;
    if (!changed) throw new CloudProviderRefused("The connection changed. Start again.");
    this.catalogs.delete(row.id);
    this.catalogDiagnostics.delete(row.id);
    this.catalogBackoffUntil.delete(row.id);
    this.deps.sql.exec("DELETE FROM cloud_provider_flows WHERE account_id = ?", row.id);
  }
  private async disconnect(row: Row) {
    // Invalidate synchronously, before revocation or any unseal can yield.
    const remove = () => {
      const now = this.now();
      this.deps.sql.exec("UPDATE cloud_provider_accounts SET active = 0, sealed = NULL, generation = generation + 1, updated_at = ?, last_catalog_json = NULL WHERE id = ?", now, row.id);
      // A rollback to the old runtime must not revive a credential the owner removed.
      if (row.source_key === `legacy:${row.provider}`) {
        this.deps.sql.exec("UPDATE cloud_providers SET sealed = NULL, generation = generation + 1, updated_at = ? WHERE id = ?", now, row.provider);
      }
    };
    if (this.deps.transaction) this.deps.transaction(remove); else remove();
    this.catalogs.delete(row.id);
    this.catalogDiagnostics.delete(row.id);
    this.catalogBackoffUntil.delete(row.id);
    this.deps.sql.exec("DELETE FROM cloud_provider_flows WHERE account_id = ?", row.id);
    this.deps.sql.exec("DELETE FROM cloud_provider_cooldowns WHERE account_id = ?", row.id);
    const selection = this.selection();
    if (selection?.mode === "pinned" && selection.accountId === row.id) this.persistSelection(null);
    const policy = this.policy();
    if (policy.primary?.accountId === row.id || policy.fallbacks.some(t => t.accountId === row.id)) {
      const next = { ...policy, primary: policy.primary?.accountId === row.id ? null : policy.primary, fallbacks: policy.fallbacks.filter(t => t.accountId !== row.id) };
      this.deps.sql.exec("UPDATE cloud_provider_settings SET policy_json = ? WHERE singleton = 1", JSON.stringify(next));
    }
    this.deps.waitUntil((async () => {
      const credential = await this.open(row);
      if (credential?.kind === "openai") await revokeOpenAIGrant(credential, this.deps.fetcher);
    })().catch(() => undefined));
  }

  private async startLogin(provider: CloudProviderId, label?: string): Promise<CloudProviderLogin> {
    if (provider === "google") throw new CloudProviderRefused("Gemini sign-in is not available here. Use a Google AI Studio API key.");
    if (provider === "cloudflare") throw new CloudProviderRefused("Cloudflare OAuth sign-in is not available here. Use a Cloudflare API token.");
    this.deps.sql.exec("DELETE FROM cloud_provider_flows WHERE expires_at <= ?", this.now());
    if (this.deps.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM cloud_provider_flows").one().n >= 8) throw new CloudProviderRefused("Too many sign-ins are waiting. Finish one or wait for it to expire.");
    const row = this.createRow(provider, label, provider === "anthropic" ? "oauthCode" : "deviceCode");
    const flowId = crypto.randomUUID();
    let expiresAt = this.now() + TTL_MS;
    let intervalMs = 5000;
    let state: z.infer<typeof flowSchema>;
    let result: CloudProviderLogin;
    if (provider === "openai") {
      const device = await requestDeviceCode(this.deps.fetcher);
      intervalMs = Math.max(1000, device.intervalSeconds * 1000);
      expiresAt = this.now() + DEVICE_CODE_LIFETIME_MS;
      state = { kind: "openai", ...device };
      result = { kind: "deviceCode", flowId, userCode: device.userCode, verificationUrl: DEVICE_VERIFICATION_URL, expiresAt, intervalMs };
    } else if (provider === "xai") {
      const device = await startXaiLogin(this.deps.fetcher);
      intervalMs = Math.max(1000, device.intervalMs);
      expiresAt = this.now() + Math.min(device.expiresInMs, TTL_MS);
      state = { kind: "xai", deviceCode: device.deviceCode };
      result = { kind: "deviceCode", flowId, userCode: device.userCode, verificationUrl: device.verificationUrl, expiresAt, intervalMs };
    } else {
      const login = await startAnthropicLogin();
      state = { kind: "anthropic", verifier: login.verifier, state: login.state };
      result = { kind: "oauthCode", flowId, authorizeUrl: login.authorizeUrl, expiresAt };
    }
    if (!Number.isSafeInteger(Math.ceil(intervalMs))) throw new CloudProviderRefused("The provider returned an invalid polling interval");
    const purpose = `${row.seal_purpose}\0flow\0${flowId}`;
    const sealed = await this.deps.keys.seal(purpose, state);
    if (!this.same(row)) throw new CloudProviderRefused("The connection changed. Start again.");
    const inserted = this.deps.sql.exec(`INSERT INTO cloud_provider_flows
      (id, provider, account_id, seal_purpose, generation, sealed, expires_at, next_poll, interval_ms, status)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending' WHERE (SELECT COUNT(*) FROM cloud_provider_flows) < 8`,
      flowId, provider, row.id, purpose, row.generation, sealed, expiresAt, this.now() + intervalMs, intervalMs).rowsWritten;
    if (!inserted) throw new CloudProviderRefused("Too many sign-ins are waiting. Finish one or wait for it to expire.");
    return result;
  }
  private flow(provider: CloudProviderId, flowId: string) {
    const flow = this.deps.sql.exec<FlowRow>("SELECT * FROM cloud_provider_flows WHERE id = ? AND provider = ?", flowId, provider).toArray()[0];
    if (!flow || flow.expires_at <= this.now() || this.row(flow.account_id)?.generation !== flow.generation) {
      if (flow) this.deps.sql.exec("DELETE FROM cloud_provider_flows WHERE id = ?", flowId);
      throw new CloudProviderRefused("This sign-in has ended. Start again.");
    }
    return flow;
  }
  private async flowState(flow: FlowRow) {
    const row = this.row(flow.account_id);
    if (!row || !this.owns(row) || flow.seal_purpose !== `${row.seal_purpose}\0flow\0${flow.id}`) throw new CloudProviderRefused("This sign-in has ended. Start again.");
    const parsed = flowSchema.safeParse(await this.deps.keys.unseal(flow.seal_purpose, flow.sealed, 131_072));
    if (!parsed.success || parsed.data.kind !== flow.provider) throw new CloudProviderRefused("This sign-in has ended. Start again.");
    return parsed.data;
  }
  private claim(flow: FlowRow) {
    if (!this.deps.sql.exec(`UPDATE cloud_provider_flows SET status = 'exchanging'
      WHERE id = ? AND status = 'pending' AND expires_at > ? AND generation =
      (SELECT generation FROM cloud_provider_accounts WHERE id = ?)`, flow.id, this.now(), flow.account_id).rowsWritten) throw new CloudProviderRefused("This sign-in is already being completed. Start again if it does not finish.");
  }
  private async finish(flow: FlowRow, credential: Credential) {
    this.flow(flow.provider, flow.id);
    await this.save(this.row(flow.account_id)!, credential, flow);
  }
  private async pollLogin(provider: CloudProviderId, flowId: string): Promise<CloudProviderPoll> {
    let flow = this.flow(provider, flowId);
    if (flow.next_poll > this.now() || flow.status === "exchanging") return { status: "pending", intervalMs: flow.interval_ms };
    const state = await this.flowState(flow);
    if (state.kind === "anthropic") throw new CloudProviderRefused("Paste the browser code to finish this sign-in");
    const claimed = this.deps.sql.exec<FlowRow>(`UPDATE cloud_provider_flows SET status = 'exchanging'
      WHERE id = ? AND status = 'pending' AND next_poll <= ? AND expires_at > ? AND generation =
      (SELECT generation FROM cloud_provider_accounts WHERE id = ?) RETURNING *`, flow.id, this.now(), this.now(), flow.account_id).toArray()[0];
    if (!claimed) return { status: "pending", intervalMs: this.flow(provider, flowId).interval_ms };
    flow = claimed;
    try {
      let grant: OpenAIGrant | ProviderOAuthGrant | null = null;
      let intervalMs = flow.interval_ms;
      if (state.kind === "openai") grant = await pollDeviceCode(state, this.deps.fetcher, this.now());
      else {
        const polled = await pollXaiLogin(state.deviceCode, this.deps.fetcher, this.now());
        if (polled.status === "connected") grant = polled.grant;
        if (polled.status === "slowDown") intervalMs = Math.max(intervalMs + 5000, polled.intervalMs ?? 0);
      }
      if (grant) { await this.finish(flow, grant); return { status: "connected" }; }
      this.deps.sql.exec("UPDATE cloud_provider_flows SET status = 'pending', interval_ms = ?, next_poll = ? WHERE id = ?", intervalMs, this.now() + intervalMs, flowId);
      return { status: "pending", intervalMs };
    } catch {
      this.deps.sql.exec("DELETE FROM cloud_provider_flows WHERE id = ?", flowId);
      throw new CloudProviderRefused("The provider did not complete sign-in. Start again.");
    }
  }
  private async completeLogin(provider: CloudProviderId, flowId: string, code: string) {
    const flow = this.flow(provider, flowId);
    const state = await this.flowState(flow);
    if (state.kind !== "anthropic") throw new CloudProviderRefused("Finish this sign-in using the device code");
    this.claim(flow);
    try {
      const grant = await completeAnthropicLogin({ ...state, code }, this.deps.fetcher, this.now());
      await this.finish(flow, grant);
    } catch {
      this.deps.sql.exec("DELETE FROM cloud_provider_flows WHERE id = ?", flowId);
      throw new CloudProviderRefused("The browser code was not accepted. Start again.");
    }
  }

  /** Worker-only. An explicit account mismatch is never reinterpreted as a provider default. */
  async resolve(provider?: CloudProviderId, accountId?: string, options: { refresh?: boolean } = {}): Promise<ResolvedCloudProvider | null> {
    await this.ensureMigrated();
    if (provider !== undefined && !cloudProviderIdSchema.safeParse(provider).success) return null;
    let row: Row | undefined;
    if (accountId !== undefined) {
      if (!z.uuid().safeParse(accountId).success) return null;
      row = this.row(accountId);
      if (!row?.active || (provider !== undefined && provider !== row.provider)) return null;
    } else {
      const selection = this.selection();
      const id = provider ?? (selection?.mode === "pinned" ? selection.provider : undefined);
      if (!id) return null;
      row = this.account(id, selection?.mode === "pinned" && selection.provider === id ? selection.accountId : undefined);
    }
    if (!row?.active || !this.owns(row)) return null;
    let credential = await this.open(row);
    if (!credential || !this.same(row)) return null;
    if (options.refresh !== false && credential.kind !== "apiKey" && credential.expiresAt !== null && credential.expiresAt - this.now() < MARGIN_MS) {
      const refreshed = await this.refresh(row, credential);
      const current = this.row(row.id);
      if (!refreshed || !current?.active || current.generation !== row.generation || current.sealed !== refreshed.sealed) return null;
      credential = refreshed.credential;
    }
    if (row.provider === "cloudflare") {
      if (credential.kind !== "apiKey" || !credential.cloudflareAccountId || !credential.cloudflareGatewayId) return null;
      return {
        provider: row.provider,
        accountId: row.id,
        credential: { kind: "apiKey", apiKey: credential.apiKey },
        baseUrl: `https://gateway.ai.cloudflare.com/v1/${credential.cloudflareAccountId}/${credential.cloudflareGatewayId}`,
      };
    }
    return { provider: row.provider, accountId: row.id, credential,
      baseUrl: credential.kind === "openai" ? "https://chatgpt.com/backend-api/codex/responses" : this.definition(row.provider).baseUrl };
  }
  private refresh(
    row: Row,
    credential: Exclude<Credential, { kind: "apiKey" }>,
    options: { invalidateOnFailure?: boolean } = {},
  ) {
    const invalidateOnFailure = options.invalidateOnFailure ?? true;
    const key = JSON.stringify([row.id, row.generation, row.sealed]);
    const running = this.refreshing.get(key);
    if (running) return running;
    const attempt = (async () => {
      try {
        // A late unseal must not spend a refresh token another request has already rotated.
        if (!this.same(row)) return null;
        const renewed = credential.kind === "openai" ? await refreshOpenAIGrant(credential, this.deps.fetcher, this.now()) : await refreshProviderGrant(credential, this.deps.fetcher, this.now());
        const sealed = await this.deps.keys.seal(row.seal_purpose, renewed);
        const changed = this.deps.sql.exec(`UPDATE cloud_provider_accounts SET sealed = ?, updated_at = ?
          WHERE id = ? AND active = 1 AND generation = ? AND sealed = ?`, sealed, this.now(), row.id, row.generation, row.sealed).rowsWritten;
        if (changed) {
          this.catalogs.delete(row.id);
          this.catalogBackoffUntil.delete(row.id);
        }
        return changed ? { credential: renewed as Credential, sealed } : null;
      } catch {
        if (invalidateOnFailure) {
          // A failed rotating-token exchange may have consumed the only usable refresh token.
          const changed = this.deps.sql.exec(`UPDATE cloud_provider_accounts SET sealed = NULL, generation = generation + 1, updated_at = ?, last_catalog_json = NULL
            WHERE id = ? AND active = 1 AND generation = ? AND sealed = ?`, this.now(), row.id, row.generation, row.sealed).rowsWritten;
          if (changed) {
            this.catalogs.delete(row.id);
            this.catalogDiagnostics.delete(row.id);
            this.catalogBackoffUntil.delete(row.id);
          }
        }
        return null;
      } finally { this.refreshing.delete(key); }
    })();
    this.refreshing.set(key, attempt);
    return attempt;
  }

  async clearCooldown(input: CloudProviderTarget, expected?: { reason: string; statusCode?: number }): Promise<void> {
    const target = cloudProviderTargetSchema.parse(input);
    await this.ensureMigrated();
    const key = cloudProviderTargetKey(target);
    if (expected) {
      const current = this.cooldowns().find(c => c.targetKey === key);
      if (!current || current.reason !== expected.reason || current.statusCode !== expected.statusCode) return;
    }
    this.deps.sql.exec("DELETE FROM cloud_provider_cooldowns WHERE target_key = ?", key);
  }

  async recordCooldown(input: CloudProviderTarget, failure: { reason: string; statusCode?: number; retryAfterMs?: number }): Promise<void> {
    const target = cloudProviderTargetSchema.parse(input);
    const parsed = z.object({
      reason: z.string().trim().min(1).max(256).regex(/^[^\u0000-\u001f\u007f]+$/),
      statusCode: z.number().int().min(100).max(599).optional(),
      retryAfterMs: z.number().int().min(0).max(86_400_000).optional(),
    }).strict().parse(failure);
    await this.ensureMigrated();
    if (!this.account(target.provider, target.accountId)) return; // A late failure cannot recreate removed state.
    const failedAt = this.now();
    const duration = cloudCooldownDurationMs(parsed, this.policy());
    const targetKey = cloudProviderTargetKey(target);
    const previous = this.cooldowns().find(c => c.targetKey === targetKey);
    const { retryAfterMs: _retryAfterMs, ...persisted } = parsed;
    const expiresAt = failedAt + duration;
    // A longer-lived cooldown (for example an auth failure) keeps its own reason/status metadata.
    const cooldown: CloudProviderCooldown = previous && previous.expiresAt > expiresAt
      ? previous
      : { targetKey, ...persisted, failedAt, expiresAt };
    this.deps.sql.exec(`INSERT INTO cloud_provider_cooldowns (target_key, provider, account_id, model, cooldown_json)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT (target_key) DO UPDATE SET cooldown_json = excluded.cooldown_json`, targetKey, target.provider, target.accountId, target.model, JSON.stringify(cooldown));
  }

  private async fetchCatalog(resolved: ResolvedCloudProvider, signal: AbortSignal): Promise<CloudModel[]> {
    const { url, headers } = catalogRequest(resolved);
    const models = new Map<string, CloudModel>();
    const seenPages = new Set<string>();
    // Start the Workers AI catalog lookup in parallel with the AI Gateway compat catalog.
    const workersAiPromise = resolved.provider === "cloudflare"
      ? fetchCloudflareWorkersAiCatalog(resolved, this.deps.fetcher, signal)
      : null;
    for (let page = 0; page < 10; page++) {
      let response: Response;
      try {
        response = await catalogDeadline(this.deps.fetcher(url.href, { headers, signal, redirect: "manual" }), signal);
      } catch (error) {
        if (error instanceof CatalogError) throw error;
        if (signal.aborted) throw new CatalogError("Model catalog timed out", "timeout", true);
        throw new CatalogError("Model catalog unavailable", "unavailable", true);
      }
      if (!response.ok || !response.body) {
        void response.body?.cancel().catch(() => undefined);
        if (!response.ok) {
          const status = response.status;
          const transient = status === 408 || status === 429 || (status >= 500 && status <= 599);
          throw new CatalogError(`Model catalog HTTP ${status}`, `HTTP ${status}`, transient, status);
        }
        throw new CatalogError("Model catalog unavailable", "unavailable", true);
      }
      const reader = response.body.getReader();
      let text = "", bytes = 0;
      const decoder = new TextDecoder();
      const maxBytes = resolved.provider === "cloudflare" ? 2_097_152 : 1_048_576;
      try {
        for (;;) {
          const chunk = await catalogDeadline(reader.read(), signal);
          if (chunk.done) break;
          bytes += chunk.value.byteLength;
          if (bytes > maxBytes) throw new CatalogError("Model catalog too large", "invalid catalog", false);
          text += decoder.decode(chunk.value, { stream: true });
        }
        text += decoder.decode();
      } catch (error) {
        if (error instanceof CatalogError) throw error;
        if (signal.aborted) throw new CatalogError("Model catalog timed out", "timeout", true);
        throw new CatalogError("Model catalog unavailable", "unavailable", true);
      } finally { void reader.cancel().catch(() => undefined); reader.releaseLock(); }
      let body: z.infer<typeof catalogEnvelope>;
      try {
        body = catalogEnvelope.parse(JSON.parse(text));
      } catch {
        throw new CatalogError("Invalid model catalog", "invalid catalog", false);
      }
      if (resolved.provider !== "cloudflare" && (body.data?.length ?? 0) > MAX_MODELS) {
        throw new CatalogError("Model catalog too large", "invalid catalog", false);
      }
      const parsedPage = parseCatalogModels(resolved, body);
      if (resolved.provider === "cloudflare") {
        if (parsedPage.length === 0) {
          void workersAiPromise?.catch(() => undefined);
          return [];
        }
        const workersAi = await workersAiPromise!;
        const compatWithoutStaleWorkersAi = workersAi.authoritative
          ? parsedPage.filter(m => !m.id.startsWith("workers-ai/"))
          : parsedPage;
        return filterCloudflareCatalogModels([...workersAi.active, ...compatWithoutStaleWorkersAi], { excluded: workersAi.deprecated });
      }
      for (const model of parsedPage) {
        models.set(model.id, models.get(model.id) ?? model);
        if (models.size > MAX_MODELS) throw new CatalogError("Model catalog too large", "invalid catalog", false);
      }
      const next = resolved.provider === "google" ? body.nextPageToken : resolved.provider === "anthropic" && body.has_more ? body.last_id : undefined;
      if (!next) {
        if (body.has_more) throw new CatalogError("Invalid model catalog pagination", "invalid catalog", false);
        return [...models.values()];
      }
      if (seenPages.has(next)) throw new CatalogError("Invalid model catalog pagination", "invalid catalog", false);
      seenPages.add(next);
      url.searchParams.set(resolved.provider === "google" ? "pageToken" : "after_id", next);
    }
    throw new CatalogError("Model catalog has too many pages", "invalid catalog", false);
  }


  private async test(id: CloudProviderId, accountId: string) {
    const resolved = await this.resolve(id, accountId);
    if (!resolved) throw new CloudProviderRefused("Connect this provider again before testing");
    const testedRow = this.row(accountId)!;
    const { credential } = resolved;
    const headers: Record<string, string> = { Accept: "application/json" };
    let url: string;
    if (credential.kind === "openai") {
      url = "https://chatgpt.com/backend-api/wham/usage";
      headers.Authorization = `Bearer ${credential.accessToken}`;
      headers.originator = "axo";
      if (credential.chatgptAccountId) headers["chatgpt-account-id"] = credential.chatgptAccountId;
    } else if (credential.kind === "anthropic") {
      // Claude subscription identity check; API keys use the public Models API below.
      url = "https://api.anthropic.com/api/oauth/profile";
      headers.Authorization = `Bearer ${credential.accessToken}`;
      headers["anthropic-beta"] = "oauth-2025-04-20";
    } else if (id === "cloudflare") {
      if (credential.kind !== "apiKey") throw new CloudProviderRefused("Cloudflare AI Gateway needs an API token");
      url = `${resolved.baseUrl}/compat/models`;
      headers["cf-aig-authorization"] = `Bearer ${credential.apiKey}`;
    } else if (id === "google") {
      if (credential.kind !== "apiKey") throw new CloudProviderRefused("Gemini needs an API key");
      url = "https://generativelanguage.googleapis.com/v1beta/models";
      headers["x-goog-api-key"] = credential.apiKey;
    } else {
      url = `${resolved.baseUrl}${id === "anthropic" ? "/v1" : ""}/models`;
      if (id === "anthropic") {
        headers["anthropic-version"] = "2023-06-01";
        if (credential.kind === "apiKey") headers["x-api-key"] = credential.apiKey;
        else { headers.Authorization = `Bearer ${credential.accessToken}`; headers["anthropic-beta"] = "oauth-2025-04-20"; }
      } else headers.Authorization = `Bearer ${credential.kind === "apiKey" ? credential.apiKey : credential.accessToken}`;
    }
    try {
      const response = await this.deps.fetcher(url, { headers, redirect: "manual", signal: AbortSignal.timeout(15_000) });
      await response.body?.cancel();
      if (!response.ok) throw new CloudProviderRefused(`The provider did not accept this connection (HTTP ${response.status}). Check your account and permissions.`);
      if (!this.same(testedRow)) throw new CloudProviderRefused("The connection changed. Test it again.");
      this.deps.sql.exec("DELETE FROM cloud_provider_cooldowns WHERE account_id = ?", accountId);
      this.catalogs.delete(accountId);
    } catch (error) {
      if (error instanceof CloudProviderRefused) throw error;
      throw new CloudProviderRefused("The provider could not be reached. Try again.");
    }
  }
}
