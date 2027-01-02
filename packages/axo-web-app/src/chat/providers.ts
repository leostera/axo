import {
  cloudModelPolicyAllows, cloudProviderLoginSchema, cloudProviderPollSchema, cloudProvidersSnapshotSchema, defaultCloudModelSchema, cloudProviderTargetSchema,
  type CloudProviderId, type CloudProviderRequest, type CloudProvidersSnapshot, type DefaultCloudModel, type CloudProviderTarget, type PiModel,
} from "@axo/protocol";

/** Credentials go straight to the account API, never to chat, browser storage or a URL. */
export class CloudProvidersClient {
  readonly url: string;
  private readonly fetcher: typeof fetch;

  constructor(url: string, fetcher: typeof fetch = (input, init) => fetch(input, init)) {
    this.url = url;
    this.fetcher = fetcher;
  }

  private async request(body?: CloudProviderRequest, signal?: AbortSignal): Promise<unknown> {
    const response = await this.fetcher(this.url, {
      method: body ? "POST" : "GET", credentials: "include", cache: "no-store", signal,
      headers: body ? { Accept: "application/json", "Content-Type": "application/json" } : { Accept: "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    // Do not reflect provider responses: they can contain a pasted credential or authorization code.
    if (!response.ok) throw new Error(`Could not update providers (${response.status}). Try again.`);
    const result: unknown = await response.json();
    signal?.throwIfAborted();
    return result;
  }

  async get(signal?: AbortSignal) {
    return cloudProvidersSnapshotSchema.parse(await this.request(undefined, signal));
  }

  async start(provider: CloudProviderId, signal?: AbortSignal, label?: string) {
    return cloudProviderLoginSchema.parse(await this.request({ op: "startLogin", provider, ...(label?.trim() ? { label: label.trim() } : {}) }, signal));
  }

  async poll(provider: CloudProviderId, flowId: string, signal?: AbortSignal) {
    return cloudProviderPollSchema.parse(await this.request({ op: "pollLogin", provider, flowId }, signal));
  }

  async change(body: Exclude<CloudProviderRequest, { op: "get" | "startLogin" | "pollLogin" | "test" }>, signal?: AbortSignal): Promise<CloudProvidersSnapshot> {
    return cloudProvidersSnapshotSchema.parse(await this.request(body, signal));
  }

  async test(provider: CloudProviderId, accountId: string, signal?: AbortSignal) {
    const result = await this.request({ op: "test", provider, accountId }, signal);
    if (!result || typeof result !== "object" || !("ok" in result) || result.ok !== true) {
      throw new Error("The provider did not confirm the connection. Try again.");
    }
  }
}

export const cloudProviderOrder = ["anthropic", "openai", "xai", "google", "cloudflare"] as const;
export const cloudThinkingLevels = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;

/** Only connected providers can be a new default; custom IDs follow the account API's grammar. */
export function cloudDefault(snapshot: CloudProvidersSnapshot, provider: string, model: string, thinking: string): DefaultCloudModel | null {
  if (!snapshot.providers.some(item => item.id === provider && item.connected)) return null;
  const parsed = defaultCloudModelSchema.safeParse({ provider, model: model.trim(), ...(thinking ? { thinking } : {}) });
  return parsed.success ? parsed.data : null;
}

/** Account identity is mandatory: two credentials for one provider must never collapse. */
export function cloudTarget(snapshot: CloudProvidersSnapshot, provider: string, accountId: string, model: string, thinking: string): CloudProviderTarget | null {
  const account = snapshot.providers.find(item => item.id === provider)?.accounts.find(account => account.accountId === accountId && account.connected);
  if (!account || !cloudModelPolicyAllows(account.modelPolicy, model.trim())) return null;
  const parsed = cloudProviderTargetSchema.safeParse({ provider, accountId, model: model.trim(), ...(thinking ? { thinking } : {}) });
  return parsed.success ? parsed.data : null;
}

export function isAutoModel(model: Pick<PiModel, "provider" | "id">): boolean {
  return model.provider === "axo-auto" && model.id === "automodel";
}

/** Auto is a routing choice, not evidence that any credential is connected. */
export function hasConnectedCloudModels(models: readonly PiModel[]): boolean {
  return models.some(model => !isAutoModel(model));
}

/** Auto always leads the catalog; preserve the server's account/model order otherwise. */
export function orderedCloudModels(models: readonly PiModel[]): PiModel[] {
  return [...models.filter(isAutoModel), ...models.filter(model => !isAutoModel(model))];
}

export function cloudProviderName(identity: string): string {
  const provider = identity.split(":")[0];
  return ({ anthropic: "Anthropic", openai: "OpenAI", xai: "xAI", google: "Google", cloudflare: "Cloudflare AI Gateway", "axo-auto": "Auto" } as Record<string, string>)[provider] ?? identity;
}

export function providerError(error: unknown): string {
  if (error instanceof Error && error.name === "ZodError") return "Axo returned an unexpected response. Reload the page and try again.";
  if (error instanceof Error && error.name === "SyntaxError") return "Axo returned an unexpected response. Reload the page and try again.";
  return error instanceof Error ? error.message : "Could not reach Axo. Try again.";
}
