import { cloudProviderIdSchema, cloudProviderTargetSchema, cloudProviderTargetKey, cloudModelPolicyAllows, cloudModelPolicyReason, type CloudProviderTarget, type CloudProviderId, type CloudProvidersSnapshot, type CloudModelPolicy, type ThinkingLevel } from "@axo/protocol";
import type { ResolvedCloudProvider } from "../cloud-contracts/types";
import type { CloudAssistantMessage } from "./providers/types";
import { providerErrorStatus, providerRetryAfterMs } from "./providers/transport";

export const AUTO_MODEL = { provider: "axo-auto", id: "automodel", name: "Auto" } as const;
export type CloudRouteTarget = CloudProviderTarget;
const cloudThinking = (thinking?: ThinkingLevel) => thinking === "max" ? "xhigh" : thinking;
export type CloudRouteFailure = { reason: string; statusCode?: number; retryAfterMs?: number };
export type CloudRouteRetryOptions = {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  maxElapsedMs: number;
  maxRetryAfterWaitMs: number;
};
const DEFAULT_RETRY: CloudRouteRetryOptions = {
  maxAttempts: 3,
  baseDelayMs: 200,
  maxDelayMs: 1_000,
  maxElapsedMs: 8_000,
  maxRetryAfterWaitMs: 5_000,
};
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504, 529]);
export const cloudTargetKey = cloudProviderTargetKey;
export const qualifiedProvider = (target: Pick<CloudRouteTarget, "provider" | "accountId">) => `${target.provider}:${target.accountId}`;

/** Legacy physical selections bind to one explicit account, never to another account's credentials. */
export function selectedTarget(snapshot: CloudProvidersSnapshot, selected: { provider: string; id: string }, thinking?: ThinkingLevel): CloudRouteTarget | null {
  const [provider, accountId, extra] = selected.provider.split(":");
  if (extra !== undefined || accountId === "") return null;
  const parsed = cloudProviderIdSchema.safeParse(provider);
  if (!parsed.success) return null;
  const definition = snapshot.providers.find(p => p.id === parsed.data);
  const connected = definition?.accounts.filter(a => a.connected) ?? [];
  const pinned = snapshot.defaultSelection;
  const migratedDefaultId = pinned?.mode === "pinned" && pinned.provider === parsed.data && pinned.model === selected.id
    ? pinned.accountId : undefined;
  const explicitAccountId = accountId ?? migratedDefaultId ?? (connected.length === 1 ? connected[0]!.accountId : undefined);
  const target = cloudProviderTargetSchema.safeParse({ provider: parsed.data, accountId: explicitAccountId, model: selected.id, thinking: cloudThinking(thinking) });
  return target.success ? target.data : null;
}

export function cloudRouteChain(snapshot: CloudProvidersSnapshot, selected: { provider: string; id: string }, thinking?: ThinkingLevel, options: { ignoreModelPolicy?: boolean } = {}): CloudRouteTarget[] {
  const policy = snapshot.fallbackPolicy;
  const isAuto = selected.provider === AUTO_MODEL.provider && selected.id === AUTO_MODEL.id;
  const primary = isAuto
    ? policy.primary : selectedTarget(snapshot, selected, thinking);
  // An ambiguous legacy identity is not authorization to select a sibling or a fallback.
  if (!primary && cloudProviderIdSchema.safeParse(selected.provider).success) return [];
  const targets = [primary, ...(policy.enabled ? policy.fallbacks : [])].filter((target): target is CloudRouteTarget => target !== null);
  const seen = new Set<string>();
  const chain = targets.filter(target => {
    const key = cloudTargetKey(target);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).map(target => ({ ...target, thinking: target.thinking ?? policy.thinking ?? cloudThinking(thinking) ?? "off" }));
  if (options.ignoreModelPolicy) return chain;
  // A directly selected physical model that its account's policy rejects must not silently
  // fall back to a different model. Auto filters each candidate/fallback individually.
  if (!isAuto && primary && !modelPolicyAllowsTarget(snapshot, primary)) return [];
  return chain.filter(target => modelPolicyAllowsTarget(snapshot, target));
}

export function accountModelPolicy(snapshot: CloudProvidersSnapshot, target: Pick<CloudRouteTarget, "provider" | "accountId">): CloudModelPolicy | undefined {
  return snapshot.providers.find(p => p.id === target.provider)?.accounts.find(a => a.accountId === target.accountId)?.modelPolicy;
}

export function modelPolicyRejectsTarget(snapshot: CloudProvidersSnapshot, target: CloudRouteTarget): "forbidden" | "not_allowed" | null {
  return cloudModelPolicyReason(accountModelPolicy(snapshot, target), target.model);
}

export function modelPolicyAllowsTarget(snapshot: CloudProvidersSnapshot, target: CloudRouteTarget): boolean {
  return cloudModelPolicyAllows(accountModelPolicy(snapshot, target), target.model);
}

export function targetUnavailable(
  snapshot: CloudProvidersSnapshot,
  target: CloudRouteTarget,
  now = Date.now(),
  options: { allowEmptyCatalog?: boolean; ignoreCooldown?: boolean } = {},
): string | null {
  const account = snapshot.providers.find(p => p.id === target.provider)?.accounts.find(a => a.accountId === target.accountId);
  if (!account?.connected) return "account disconnected or missing";
  const policyRejection = cloudModelPolicyReason(account.modelPolicy, target.model);
  if (policyRejection) return `model not allowed by policy (${policyRejection})`;
  if (!options.ignoreCooldown && snapshot.cooldowns.some(c => c.targetKey === cloudTargetKey(target) && c.expiresAt > now)) return "cooldown active";
  if (!account.models.some(model => model.id === target.model)) {
    if (options.allowEmptyCatalog && account.models.length === 0) return null;
    return "model unavailable";
  }
  return null;
}

/** Only machine status and retry numbers cross this boundary, never SDK messages, bodies or headers. */
export function safeCloudFailure(error: unknown): CloudRouteFailure {
  const statusCode = providerErrorStatus(error);
  const retryAfterMs = providerRetryAfterMs(error);
  return {
    reason: statusCode ? `provider HTTP ${statusCode}` : "provider completion failed",
    ...(statusCode ? { statusCode } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  };
}

type RouteAttempt = { target: CloudRouteTarget; outcome: string; tried: boolean; statusCode?: number; retryAfterMs?: number };

type CloudRunRouterOptions = {
  pinned?: boolean;
  retry?: Partial<CloudRouteRetryOptions>;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => number;
  random?: () => number;
};

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
export class CloudRoutesExhausted extends Error {
  constructor(readonly attempts: RouteAttempt[]) {
    super(`Cloud provider routes exhausted. ${attempts.length ? attempts.map(a => `${a.tried ? "Tried" : "Skipped"} ${cloudTargetKey(a.target)} (${a.outcome})`).join("; ") : "No primary target is configured."} Check Settings → Providers or try again after cooldowns expire.`);
  }
  get lastTarget() { return this.attempts.filter(a => a.tried).at(-1)?.target; }
}

export type CloudRoutingAccount = {
  resolveCloudProvider(provider?: CloudProviderId, accountId?: string): Promise<ResolvedCloudProvider | null>;
  recordCloudProviderCooldown(target: CloudRouteTarget, failure: CloudRouteFailure): Promise<unknown>;
  clearCloudProviderCooldown?(target: CloudRouteTarget, expected?: CloudRouteFailure): Promise<unknown>;
};

/** A run advances monotonically after failures. Success stays sticky across tool follow-ups. */
export class CloudRunRouter {
  private index = 0;
  private sticky = false;
  private readonly attempts: RouteAttempt[] = [];
  private readonly retry: CloudRouteRetryOptions;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly now: () => number;
  private readonly random: () => number;
  constructor(
    private readonly targets: CloudRouteTarget[],
    private readonly account: CloudRoutingAccount,
    private readonly snapshot: () => Promise<CloudProvidersSnapshot>,
    private readonly signal: AbortSignal,
    private readonly options: CloudRunRouterOptions = {},
  ) {
    this.retry = { ...DEFAULT_RETRY, ...options.retry };
    this.sleep = options.sleep ?? defaultSleep;
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
  }

  async complete(dispatch: (target: CloudRouteTarget, resolved: ResolvedCloudProvider) => Promise<CloudAssistantMessage>,
    onDispatch: (target: CloudRouteTarget) => void = () => {}): Promise<CloudAssistantMessage> {
    while (this.index < this.targets.length) {
      this.signal.throwIfAborted();
      const target = this.targets[this.index]!;
      // A successful route owns the tool loop: sibling runs' cooldowns or transient
      // catalog failures must not move it. Credentials/disconnection are still resolved fresh.
      let bypassedCooldown = false;
      if (!this.sticky) {
        const snapshot = await this.snapshot();
        this.signal.throwIfAborted();
        // Cooldowns are a circuit-breaker for Auto/fallback chains. When a user explicitly
        // pinned this model, always honor their direct choice (and clear stale cooldown on recovery).
        const explicitPrimary = Boolean(this.options.pinned) && this.index === 0;
        const now = this.now();
        const cooldown = snapshot.cooldowns.find(c => c.targetKey === cloudTargetKey(target) && c.expiresAt > now);
        bypassedCooldown = explicitPrimary && Boolean(cooldown);
        const unavailable = targetUnavailable(snapshot, target, now, {
          allowEmptyCatalog: explicitPrimary,
          ignoreCooldown: explicitPrimary,
        });
        if (unavailable) {
          const retryAfterMs = unavailable === "cooldown active" && cooldown ? Math.max(0, cooldown.expiresAt - now) : undefined;
          this.skip(target, unavailable, retryAfterMs, unavailable === "cooldown active" ? cooldown?.statusCode : undefined);
          continue;
        }
      }
      let failure: CloudRouteFailure;
      const resolution = await this.providerOperation(() => this.account.resolveCloudProvider(target.provider, target.accountId));
      if (!resolution.ok) failure = resolution.failure;
      else {
        const resolved = resolution.value;
        if (!resolved) { this.skip(target, "account disconnected or missing"); continue; }
        if (resolved.provider !== target.provider || resolved.accountId !== target.accountId)
          throw new Error("Cloud provider resolution returned a different account identity");
        // Session persistence/UI errors are not provider failures and must never cool an account.
        onDispatch(target);
        const targetStartedAt = this.now();
        let earlyFailure: CloudRouteFailure | undefined;
        for (let attempt = 1; ; attempt++) {
          this.signal.throwIfAborted();
          const completion = await this.providerOperation(() => dispatch(target, resolved));
          if (!completion.ok) failure = completion.failure;
          else {
            const message = completion.value;
            // A provider-local abort without user cancellation is still a provider failure.
            if (message.stopReason !== "error" && message.stopReason !== "aborted") {
              this.sticky = true;
              if ((bypassedCooldown || earlyFailure) && this.account.clearCloudProviderCooldown) {
                await this.account.clearCloudProviderCooldown(target, earlyFailure).catch(() => {});
              }
              return { ...message, provider: target.provider, accountId: target.accountId, model: target.model };
            }
            failure = safeCloudFailure(message);
          }
          this.signal.throwIfAborted();
          const delay = this.retryDelayMs(failure, attempt, targetStartedAt);
          if (delay === null) break;
          // When another route exists, make transient pressure visible to concurrent requests before sleeping.
          if (!earlyFailure && this.index + 1 < this.targets.length) {
            earlyFailure = failure.retryAfterMs !== undefined ? { ...failure, retryAfterMs: delay } : failure;
            await this.account.recordCloudProviderCooldown(target, earlyFailure).catch(() => undefined);
          }
          try {
            await this.sleep(delay, this.signal);
          } catch (error) {
            if (earlyFailure && this.account.clearCloudProviderCooldown) {
              await this.account.clearCloudProviderCooldown(target, earlyFailure).catch(() => undefined);
            }
            throw error;
          }
          this.signal.throwIfAborted();
        }
      }
      this.signal.throwIfAborted();
      this.attempts.push({
        target, outcome: failure.reason, tried: true,
        ...(failure.statusCode !== undefined ? { statusCode: failure.statusCode } : {}),
        ...(failure.retryAfterMs !== undefined ? { retryAfterMs: failure.retryAfterMs } : {}),
      });
      this.sticky = false;
      this.index++;
      // Persist before advancing so another run/Worker restart observes the same cooldown.
      await this.account.recordCloudProviderCooldown(target, failure).catch(() => undefined);
      this.signal.throwIfAborted();
    }
    throw new CloudRoutesExhausted([...this.attempts]);
  }

  /** Exponential backoff with full jitter; honor a bounded Retry-After or fall back to another route. */
  private retryDelayMs(failure: CloudRouteFailure, attempt: number, startedAt: number): number | null {
    if (attempt >= this.retry.maxAttempts) return null;
    if (failure.statusCode === undefined || !RETRYABLE_STATUS.has(failure.statusCode)) return null;
    const elapsed = Math.max(0, this.now() - startedAt);
    const remaining = this.retry.maxElapsedMs - elapsed;
    if (remaining <= 0) return null;
    let delay: number;
    if (failure.retryAfterMs !== undefined) {
      if (failure.retryAfterMs > this.retry.maxRetryAfterWaitMs) return null;
      if (failure.retryAfterMs > remaining) return null;
      delay = Math.min(remaining, failure.retryAfterMs + Math.floor(this.random() * Math.min(100, this.retry.maxDelayMs)));
    } else {
      const cap = Math.min(this.retry.maxDelayMs, this.retry.baseDelayMs * 2 ** (attempt - 1));
      delay = Math.min(remaining, Math.floor(this.random() * cap));
    }
    return Math.max(0, delay);
  }

  private async providerOperation<T>(operation: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; failure: CloudRouteFailure }> {
    this.signal.throwIfAborted();
    try {
      const value = await operation();
      this.signal.throwIfAborted();
      return { ok: true, value };
    } catch (error) {
      this.signal.throwIfAborted();
      return { ok: false, failure: safeCloudFailure(error) };
    }
  }

  private skip(target: CloudRouteTarget, outcome: string, retryAfterMs?: number, statusCode?: number) {
    this.sticky = false;
    this.attempts.push({
      target, outcome, tried: false,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      ...(statusCode !== undefined ? { statusCode } : {}),
    });
    this.index++;
  }
}
