import { z } from "zod";
import {
  cloudProviderRequestSchema, defaultCloudModelSchema,
  type CloudProviderId, type CloudProviderRequest, type CloudProviderResult,
  type CloudProvidersSnapshot, type CloudProviderLogin, type CloudProviderPoll,
} from "@axo/protocol";
import { requestDeviceCode, pollDeviceCode, refreshOpenAIGrant, revokeOpenAIGrant, DEVICE_CODE_LIFETIME_MS, DEVICE_VERIFICATION_URL, type OpenAIGrant } from "@axo/apps";
import { startAnthropicLogin, completeAnthropicLogin, startXaiLogin, pollXaiLogin, refreshProviderGrant, type ProviderOAuthGrant } from "./cloud-provider-oauth";

export class CloudProviderRefused extends Error {}
const PURPOSE = "axo-cloud-provider-v1";
const MARGIN_MS = 5 * 60_000;
const TTL_MS = 15 * 60_000;
const CATALOG_TTL_MS = 5 * 60_000;
const CATALOG_TIMEOUT_MS = 3000;
const MAX_MODELS = 2048;
type CloudModel = CloudProvidersSnapshot["providers"][number]["models"][number];
type CatalogConnection = { resolved: ResolvedCloudProvider; row: Row | undefined; appAccount: string | null; identity: string };
type CatalogCache = { identity: string; expiresAt: number; models?: CloudModel[]; pending?: Promise<CloudModel[]> };
const modelId = z.string().trim().min(1).max(256).regex(/^[\w./:@+-]+$/);
const modelLabel = z.string().trim().min(1).max(256).regex(/^[^\u0000-\u001f\u007f]+$/);
const catalogEnvelope = z.object({
  data: z.array(z.unknown()).max(MAX_MODELS).optional(), models: z.array(z.unknown()).max(MAX_MODELS).optional(),
  has_more: z.boolean().optional(), last_id: z.string().max(1024).optional(), nextPageToken: z.string().max(1024).optional(),
});
const apiModel = z.object({ id: modelId, display_name: modelLabel.optional(), name: modelLabel.optional() });
const codexModel = z.object({ slug: modelId, display_name: modelLabel.optional() });
const geminiModel = z.object({ name: modelId, displayName: modelLabel.optional(), supportedGenerationMethods: z.array(z.string().max(128)).max(32) });

async function catalogDeadline<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void work.catch(() => undefined);
    throw new CloudProviderRefused("Model catalog timed out");
  }
  let abort!: () => void;
  const aborted = new Promise<never>((_, reject) => { abort = () => reject(new CloudProviderRefused("Model catalog timed out")); signal.addEventListener("abort", abort, { once: true }); });
  try { return await Promise.race([work, aborted]); }
  finally { signal.removeEventListener("abort", abort); }
}

function parseCatalogModels(resolved: ResolvedCloudProvider, body: z.infer<typeof catalogEnvelope>): CloudModel[] {
  const values = resolved.provider === "google" || resolved.credential.kind === "openai" ? body.models : body.data;
  if (!values) throw new CloudProviderRefused("Invalid model catalog");
  return values.flatMap((value): CloudModel[] => {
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
  z.object({ kind: z.literal("apiKey"), apiKey: secret }),
  z.object({ kind: z.literal("openai"), accessToken: secret, refreshToken: secret, expiresAt: z.number().nullable(), email: z.string().nullable(), chatgptAccountId: z.string().nullable(), plan: z.string().nullable() }),
  z.object({ kind: z.enum(["anthropic", "xai"]), accessToken: secret, refreshToken: secret, expiresAt: z.number(), accountLabel: z.string().optional() }),
]);
type Credential = z.infer<typeof credentialSchema>;
type Row = { id: CloudProviderId; generation: number; sealed: string | null; updated_at: number };
type FlowRow = { id: string; provider: CloudProviderId; generation: number; sealed: string; expires_at: number; next_poll: number; interval_ms: number; status: string };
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
] as const;

/** The store needs sealed storage, not the account-auth implementation that owns its keys. */
type SealedStorage = {
  seal(purpose: string, value: unknown): Promise<string>;
  unseal(purpose: string, sealed: string, maxBytes?: number): Promise<unknown | null>;
};

type Deps = {
  sql: SqlStorage; keys: SealedStorage; accountId: string; fetcher: typeof fetch;
  now?: () => number; waitUntil(promise: Promise<unknown>): void;
  existingChatGPT?: () => string | null;
  resolveChatGPT?: (account: string) => Promise<OpenAIGrant | null>;
};
/** Secrets only cross this boundary to trusted Worker code, never to HTTP or client RPC. */
export type { ResolvedCloudProvider } from "./cloud-contracts/types";
import type { ResolvedCloudProvider } from "./cloud-contracts/types";

export class CloudProviders {
  private readonly refreshing = new Map<string, Promise<Credential | null>>();
  private readonly catalogs = new Map<CloudProviderId, CatalogCache>();
  constructor(private readonly deps: Deps) {
    deps.sql.exec(`CREATE TABLE IF NOT EXISTS cloud_providers (
      id TEXT PRIMARY KEY, generation INTEGER NOT NULL DEFAULT 0, sealed TEXT, updated_at INTEGER NOT NULL)`);
    deps.sql.exec(`CREATE TABLE IF NOT EXISTS cloud_provider_flows (
      id TEXT PRIMARY KEY, provider TEXT NOT NULL, generation INTEGER NOT NULL, sealed TEXT NOT NULL,
      expires_at INTEGER NOT NULL, next_poll INTEGER NOT NULL, interval_ms INTEGER NOT NULL, status TEXT NOT NULL)`);
    deps.sql.exec(`CREATE TABLE IF NOT EXISTS cloud_provider_default (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), model_json TEXT)`);
  }
  private now() { return this.deps.now?.() ?? Date.now(); }
  private purpose(id: CloudProviderId) { return `${PURPOSE}\0${this.deps.accountId}\0${id}`; }
  private row(id: CloudProviderId) { return this.deps.sql.exec<Row>("SELECT * FROM cloud_providers WHERE id = ?", id).toArray()[0]; }
  private ensureRow(id: CloudProviderId) {
    this.deps.sql.exec("INSERT OR IGNORE INTO cloud_providers (id, updated_at) VALUES (?, ?)", id, this.now());
    return this.row(id)!;
  }
  private async open(row: Row): Promise<Credential | null> {
    if (!row.sealed) return null;
    const parsed = credentialSchema.safeParse(await this.deps.keys.unseal(this.purpose(row.id), row.sealed, 131_072));
    if (!parsed.success || (parsed.data.kind !== "apiKey" && parsed.data.kind !== row.id)) return null;
    return parsed.data;
  }
  private same(row: Row) { const current = this.row(row.id); return current?.generation === row.generation && current.sealed === row.sealed; }
  private defaultModel() {
    const raw = this.deps.sql.exec<{ model_json: string | null }>("SELECT model_json FROM cloud_provider_default WHERE singleton = 1").toArray()[0]?.model_json;
    if (!raw) return null;
    const parsed = defaultCloudModelSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  }
  async snapshot(): Promise<CloudProvidersSnapshot> {
    // One shared deadline and parallel requests bound the entire snapshot, not 3s per provider.
    const signal = AbortSignal.timeout(CATALOG_TIMEOUT_MS);
    const candidates = await Promise.all(CATALOG.map(async definition => {
      const preview = {
        id: definition.id, label: definition.label, connected: false,
        supportsDeviceLogin: definition.id === "openai" || definition.id === "xai",
        supportsOAuthCodeLogin: definition.id === "anthropic", supportsApiKey: true,
        models: definition.models.map(id => ({ id, label: id })), baseUrl: definition.baseUrl,
      };
      let connection: CatalogConnection | null = null;
      let provider: CloudProvidersSnapshot["providers"][number] = preview;
      try {
        connection = await catalogDeadline(this.catalogConnection(definition.id), signal);
        if (!connection) return { provider, connection, preview };
        const { credential } = connection.resolved;
        const oauth = credential.kind === "apiKey" ? null : credential;
        provider = {
          ...preview, connected: true, models: [], baseUrl: connection.resolved.baseUrl,
          authKind: connection.appAccount ? "appOAuth" : credential.kind === "apiKey" ? "apiKey" : credential.kind === "anthropic" ? "oauthCode" : "deviceCode",
          ...(connection.appAccount ? { accountLabel: connection.appAccount } : oauth?.kind === "openai" ? { accountLabel: oauth.email ?? oauth.chatgptAccountId ?? "ChatGPT account" } : oauth?.accountLabel ? { accountLabel: oauth.accountLabel } : {}),
          ...(credential.kind === "apiKey" ? { keyHint: `••••${credential.apiKey.length > 8 ? credential.apiKey.slice(-4) : ""}` } : {}),
          ...(oauth?.expiresAt ? { expiresAt: oauth.expiresAt } : {}),
          ...(connection.row ? { updatedAt: connection.row.updated_at } : {}),
        };
        provider.models = structuredClone(await catalogDeadline(this.catalog(connection, signal), signal));
      } catch { /* Connected failures are empty, never silently replaced with curated models. */ }
      return { provider, connection, preview };
    }));
    const current = await Promise.all(candidates.map(candidate => candidate.connection ? this.catalogCurrent(candidate.connection, signal) : true));
    const providers = candidates.map((candidate, index) => {
      const connection = candidate.connection;
      if (!connection) return candidate.provider;
      // Check stored generations synchronously after ALL async validations settle, too.
      const unchanged = connection.row ? this.same(connection.row)
        : !this.row(connection.resolved.provider) && this.deps.existingChatGPT?.() === connection.appAccount;
      if (current[index] && unchanged) return candidate.provider;
      return { ...candidate.preview, models: [] };
    });
    return { providers, defaultModel: this.defaultModel() };
  }

  private async catalogConnection(id: CloudProviderId): Promise<CatalogConnection | null> {
    const before = this.row(id);
    const appAccount = !before && id === "openai" ? this.deps.existingChatGPT?.() ?? null : null;
    const resolved = await this.resolve(id);
    const row = this.row(id);
    if (!resolved || before?.generation !== row?.generation || (!row && appAccount !== (this.deps.existingChatGPT?.() ?? null))) return null;
    const identity = JSON.stringify([this.deps.accountId, id, row?.generation, row?.sealed, appAccount, resolved.credential]);
    return { resolved, row, appAccount, identity };
  }
  private async catalogCurrent(connection: CatalogConnection, signal: AbortSignal): Promise<boolean> {
    const { row, appAccount, resolved } = connection;
    if (row) return this.same(row);
    if (this.row(resolved.provider) || !appAccount || this.deps.existingChatGPT?.() !== appAccount) return false;
    try {
      const latest = await catalogDeadline(Promise.resolve(this.deps.resolveChatGPT?.(appAccount)), signal);
      return !this.row(resolved.provider) && this.deps.existingChatGPT?.() === appAccount && JSON.stringify(latest) === JSON.stringify(resolved.credential);
    } catch { return false; }
  }
  private async catalog(connection: CatalogConnection, signal: AbortSignal): Promise<CloudModel[]> {
    const id = connection.resolved.provider;
    const cached = this.catalogs.get(id);
    if (cached?.identity === connection.identity) {
      if (cached.models && cached.expiresAt > this.now()) return cached.models;
      if (cached.pending) return catalogDeadline(cached.pending, signal);
    }
    const slot: CatalogCache = { identity: connection.identity, expiresAt: 0 };
    this.catalogs.set(id, slot);
    slot.pending = (async () => {
      try {
        const models = await this.fetchCatalog(connection.resolved, signal);
        if (!signal.aborted && this.catalogs.get(id) === slot && await this.catalogCurrent(connection, signal)) {
          slot.models = models; slot.expiresAt = this.now() + CATALOG_TTL_MS;
          return models;
        }
      } catch { /* Failure bodies and credentials never cross the public boundary. */ }
      if (this.catalogs.get(id) === slot) this.catalogs.delete(id);
      return [];
    })();
    try { return await catalogDeadline(slot.pending, signal); }
    finally { slot.pending = undefined; }
  }
  private async fetchCatalog(resolved: ResolvedCloudProvider, signal: AbortSignal): Promise<CloudModel[]> {
    const { url, headers } = catalogRequest(resolved);
    const models = new Map<string, CloudModel>();
    const seenPages = new Set<string>();
    for (let page = 0; page < 10; page++) {
      const response = await catalogDeadline(this.deps.fetcher(url.href, { headers, signal, redirect: "manual" }), signal);
      if (!response.ok || !response.body) { void response.body?.cancel().catch(() => undefined); throw new CloudProviderRefused("Model catalog unavailable"); }
      const reader = response.body.getReader();
      let text = "", bytes = 0;
      const decoder = new TextDecoder();
      try {
        for (;;) {
          const chunk = await catalogDeadline(reader.read(), signal);
          if (chunk.done) break;
          bytes += chunk.value.byteLength;
          if (bytes > 1_048_576) throw new CloudProviderRefused("Model catalog too large");
          text += decoder.decode(chunk.value, { stream: true });
        }
        text += decoder.decode();
      } finally { void reader.cancel().catch(() => undefined); reader.releaseLock(); }
      const body = catalogEnvelope.parse(JSON.parse(text));
      for (const model of parseCatalogModels(resolved, body)) {
        models.set(model.id, models.get(model.id) ?? model);
        if (models.size > MAX_MODELS) throw new CloudProviderRefused("Model catalog too large");
      }
      const next = resolved.provider === "google" ? body.nextPageToken : resolved.provider === "anthropic" && body.has_more ? body.last_id : undefined;
      if (!next) {
        if (body.has_more) throw new CloudProviderRefused("Invalid model catalog pagination");
        return [...models.values()];
      }
      if (seenPages.has(next)) throw new CloudProviderRefused("Invalid model catalog pagination");
      seenPages.add(next);
      url.searchParams.set(resolved.provider === "google" ? "pageToken" : "after_id", next);
    }
    throw new CloudProviderRefused("Model catalog has too many pages");
  }

  async request(input: CloudProviderRequest): Promise<CloudProviderResult> {
    const parsed = cloudProviderRequestSchema.safeParse(input);
    if (!parsed.success) throw new CloudProviderRefused("Invalid provider request");
    const request = parsed.data;
    switch (request.op) {
      case "get": return this.snapshot();
      case "startLogin": return this.startLogin(request.provider);
      case "pollLogin": return this.pollLogin(request.provider, request.flowId);
      case "completeLogin": await this.completeLogin(request.provider, request.flowId, request.code); break;
      case "connectApiKey": await this.save(this.ensureRow(request.provider), { kind: "apiKey", apiKey: request.apiKey }); break;
      case "disconnect": await this.disconnect(request.provider); break;
      case "test": await this.test(request.provider); return { ok: true };
      case "setDefault": {
        if (request.defaultModel) {
          const provider = (await this.snapshot()).providers.find(p => p.id === request.defaultModel!.provider);
          const id = request.defaultModel.provider;
          const current = this.row(id);
          const stillConnected = current ? !!current.sealed : id === "openai" && !!this.deps.existingChatGPT?.();
          if (!provider?.connected || !stillConnected) throw new CloudProviderRefused("Connect this provider before making it the default");
        }
        this.deps.sql.exec("INSERT INTO cloud_provider_default (singleton, model_json) VALUES (1, ?) ON CONFLICT (singleton) DO UPDATE SET model_json = excluded.model_json", request.defaultModel ? JSON.stringify(request.defaultModel) : null);
        break;
      }
    }
    return this.snapshot();
  }

  private async save(row: Row, credential: Credential, flow?: FlowRow) {
    const sealed = await this.deps.keys.seal(this.purpose(row.id), credential);
    if (flow) this.flow(flow.provider, flow.id);
    const changed = this.deps.sql.exec("UPDATE cloud_providers SET sealed = ?, generation = generation + 1, updated_at = ? WHERE id = ? AND generation = ?", sealed, this.now(), row.id, row.generation).rowsWritten;
    if (!changed) throw new CloudProviderRefused("The connection changed. Start again.");
    this.catalogs.delete(row.id);
    this.deps.sql.exec("DELETE FROM cloud_provider_flows WHERE provider = ?", row.id);
  }
  private async disconnect(id: CloudProviderId) {
    const row = this.ensureRow(id);
    // Invalidate before yielding, so an in-flight exchange/renewal can never resurrect a grant.
    this.deps.sql.exec("UPDATE cloud_providers SET sealed = NULL, generation = generation + 1, updated_at = ? WHERE id = ?", this.now(), id);
    this.catalogs.delete(id);
    this.deps.sql.exec("DELETE FROM cloud_provider_flows WHERE provider = ?", id);
    if (this.defaultModel()?.provider === id) this.deps.sql.exec("DELETE FROM cloud_provider_default WHERE singleton = 1");
    this.deps.waitUntil((async () => {
      const credential = await this.open(row);
      if (credential?.kind === "openai") await revokeOpenAIGrant(credential, this.deps.fetcher);
    })().catch(() => undefined));
  }

  private async startLogin(id: CloudProviderId): Promise<CloudProviderLogin> {
    if (id === "google") throw new CloudProviderRefused("Gemini sign-in is not available here. Use a Google AI Studio API key.");
    this.deps.sql.exec("DELETE FROM cloud_provider_flows WHERE expires_at <= ?", this.now());
    const count = this.deps.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM cloud_provider_flows").one().n;
    if (count >= 8) throw new CloudProviderRefused("Too many sign-ins are waiting. Finish one or wait for it to expire.");
    const row = this.ensureRow(id);
    const flowId = crypto.randomUUID();
    let expiresAt = this.now() + TTL_MS;
    let intervalMs = 5000;
    let state: z.infer<typeof flowSchema>;
    let result: CloudProviderLogin;
    if (id === "openai") {
      const device = await requestDeviceCode(this.deps.fetcher);
      intervalMs = Math.max(1000, device.intervalSeconds * 1000);
      expiresAt = this.now() + DEVICE_CODE_LIFETIME_MS;
      state = { kind: "openai", ...device };
      result = { kind: "deviceCode", flowId, userCode: device.userCode, verificationUrl: DEVICE_VERIFICATION_URL, expiresAt, intervalMs };
    } else if (id === "xai") {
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
    const sealed = await this.deps.keys.seal(`${this.purpose(id)}\0flow\0${flowId}`, state);
    if (!this.same(row)) throw new CloudProviderRefused("The connection changed. Start again.");
    const inserted = this.deps.sql.exec("INSERT INTO cloud_provider_flows (id, provider, generation, sealed, expires_at, next_poll, interval_ms, status) SELECT ?, ?, ?, ?, ?, ?, ?, 'pending' WHERE (SELECT COUNT(*) FROM cloud_provider_flows) < 8", flowId, id, row.generation, sealed, expiresAt, this.now() + intervalMs, intervalMs).rowsWritten;
    if (!inserted) throw new CloudProviderRefused("Too many sign-ins are waiting. Finish one or wait for it to expire.");
    return result;
  }
  private flow(id: CloudProviderId, flowId: string) {
    const flow = this.deps.sql.exec<FlowRow>("SELECT * FROM cloud_provider_flows WHERE id = ? AND provider = ?", flowId, id).toArray()[0];
    if (!flow || flow.expires_at <= this.now() || this.row(id)?.generation !== flow.generation) {
      if (flow) this.deps.sql.exec("DELETE FROM cloud_provider_flows WHERE id = ?", flowId);
      throw new CloudProviderRefused("This sign-in has ended. Start again.");
    }
    return flow;
  }
  private async flowState(flow: FlowRow) {
    const parsed = flowSchema.safeParse(await this.deps.keys.unseal(`${this.purpose(flow.provider)}\0flow\0${flow.id}`, flow.sealed, 131_072));
    if (!parsed.success || parsed.data.kind !== flow.provider) throw new CloudProviderRefused("This sign-in has ended. Start again.");
    return parsed.data;
  }
  private claim(flow: FlowRow) {
    if (!this.deps.sql.exec("UPDATE cloud_provider_flows SET status = 'exchanging' WHERE id = ? AND status = 'pending' AND expires_at > ? AND generation = (SELECT generation FROM cloud_providers WHERE id = ?)", flow.id, this.now(), flow.provider).rowsWritten) throw new CloudProviderRefused("This sign-in is already being completed. Start again if it does not finish.");
  }
  private async finish(flow: FlowRow, credential: Credential) {
    this.flow(flow.provider, flow.id);
    await this.save(this.row(flow.provider)!, credential, flow);
  }
  private async pollLogin(id: CloudProviderId, flowId: string): Promise<CloudProviderPoll> {
    let flow = this.flow(id, flowId);
    if (flow.next_poll > this.now() || flow.status === "exchanging") return { status: "pending", intervalMs: flow.interval_ms };
    const state = await this.flowState(flow);
    if (state.kind === "anthropic") throw new CloudProviderRefused("Paste the browser code to finish this sign-in");
    // Check the deadline again at the atomic claim: unsealing can overlap another poll.
    const claimed = this.deps.sql.exec<FlowRow>("UPDATE cloud_provider_flows SET status = 'exchanging' WHERE id = ? AND status = 'pending' AND next_poll <= ? AND expires_at > ? AND generation = (SELECT generation FROM cloud_providers WHERE id = ?) RETURNING *", flow.id, this.now(), this.now(), id).toArray()[0];
    if (!claimed) return { status: "pending", intervalMs: this.flow(id, flowId).interval_ms };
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
      if (grant) {
        await this.finish(flow, grant);
        return { status: "connected" };
      }
      this.deps.sql.exec("UPDATE cloud_provider_flows SET status = 'pending', interval_ms = ?, next_poll = ? WHERE id = ?", intervalMs, this.now() + intervalMs, flowId);
      return { status: "pending", intervalMs };
    } catch {
      this.deps.sql.exec("DELETE FROM cloud_provider_flows WHERE id = ?", flowId);
      throw new CloudProviderRefused("The provider did not complete sign-in. Start again.");
    }
  }
  private async completeLogin(id: CloudProviderId, flowId: string, code: string) {
    const flow = this.flow(id, flowId);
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

  /** Internal only: no HTTP route or client RPC forwards this method. */
  async resolve(provider?: CloudProviderId): Promise<ResolvedCloudProvider | null> {
    const id = provider ?? this.defaultModel()?.provider;
    if (!id) return null;
    const row = this.row(id);
    if (!row && id === "openai") {
      const account = this.deps.existingChatGPT?.();
      const credential = account ? await this.deps.resolveChatGPT?.(account) : null;
      if (!credential || this.row(id)) return null;
      return { provider: id, credential, baseUrl: "https://chatgpt.com/backend-api/codex/responses" };
    }
    if (!row?.sealed) return null;
    let credential = await this.open(row);
    if (!credential || !this.same(row)) return null;
    if (credential.kind !== "apiKey" && credential.expiresAt !== null && credential.expiresAt - this.now() < MARGIN_MS) credential = await this.refresh(row, credential);
    if (!credential || this.row(id)?.generation !== row.generation) return null;
    return { provider: id, credential, baseUrl: credential.kind === "openai" ? "https://chatgpt.com/backend-api/codex/responses" : CATALOG.find(p => p.id === id)!.baseUrl };
  }
  private refresh(row: Row, credential: Exclude<Credential, { kind: "apiKey" }>): Promise<Credential | null> {
    const key = `${row.id}:${row.generation}`;
    const running = this.refreshing.get(key);
    if (running) return running;
    const attempt = (async () => {
      try {
        // Re-read after unsealing: another completed renewal may already have rotated this token.
        const latest = this.row(row.id);
        if (!latest || latest.generation !== row.generation) return null;
        if (latest.sealed !== row.sealed) return this.open(latest);
        const renewed = credential.kind === "openai" ? await refreshOpenAIGrant(credential, this.deps.fetcher, this.now()) : await refreshProviderGrant(credential, this.deps.fetcher, this.now());
        const sealed = await this.deps.keys.seal(this.purpose(row.id), renewed);
        const changed = this.deps.sql.exec("UPDATE cloud_providers SET sealed = ?, updated_at = ? WHERE id = ? AND generation = ? AND sealed = ?", sealed, this.now(), row.id, row.generation, row.sealed).rowsWritten;
        return changed ? renewed : null;
      } catch {
        // An unanswered rotating-token exchange may have consumed the only refresh token.
        this.deps.sql.exec("UPDATE cloud_providers SET sealed = NULL, generation = generation + 1 WHERE id = ? AND generation = ? AND sealed = ?", row.id, row.generation, row.sealed);
        return null;
      } finally { this.refreshing.delete(key); }
    })();
    this.refreshing.set(key, attempt);
    return attempt;
  }
  private async test(id: CloudProviderId) {
    const resolved = await this.resolve(id);
    if (!resolved) throw new CloudProviderRefused("Connect this provider again before testing");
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
    } catch (error) {
      if (error instanceof CloudProviderRefused) throw error;
      throw new CloudProviderRefused("The provider could not be reached. Try again.");
    }
  }
}
