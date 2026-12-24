/**
 * Detects when the running SPA bundle is behind the Worker serving `/api/health`.
 *
 * The site's Vite build bakes both `__AXO_BUILD__` (full commit SHA, matching `/api/health`) and
 * `__AXO_WEB_BUILD__` (short commit SHA shown in the UI) into the client bundle. Comparing against
 * `/api/health` requires no extra Worker fields and works across deploys, rollbacks, and restarts.
 */

const FULL_SHA = /^[0-9a-f]{40}$/i;
const SHORT_SHA = /^[0-9a-f]{7,39}$/i;

export const DEFAULT_MIN_CHECK_INTERVAL_MS = 30_000;
export const DEFAULT_MIN_RECONNECT_INTERVAL_MS = 5_000;
export const DEFAULT_PERIODIC_INTERVAL_MS = 5 * 60_000;
export const DEFAULT_FETCH_TIMEOUT_MS = 10_000;

export type BuildCheckReason =
  | "startup"
  | "visibility"
  | "focus"
  | "online"
  | "periodic"
  | "reconnect"
  | "manual";

export interface BuildUpdateState {
  /** Build identifier baked into the currently executing bundle. */
  readonly clientBuild: string;
  /** Newer build advertised by the server, or null when current or unknown. */
  readonly availableBuild: string | null;
  /** Build the user explicitly dismissed, if any. */
  readonly dismissedBuild: string | null;
  /** True when the non-blocking update prompt should be shown. */
  readonly promptVisible: boolean;
}

export interface BuildUpdateMonitorOptions {
  readonly clientBuild?: string;
  readonly healthUrl?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly now?: () => number;
  readonly isVisible?: () => boolean;
  readonly isOnline?: () => boolean;
  readonly minCheckIntervalMs?: number;
  readonly minReconnectIntervalMs?: number;
  readonly periodicIntervalMs?: number;
  readonly fetchTimeoutMs?: number;
  readonly setInterval?: typeof globalThis.setInterval;
  readonly clearInterval?: typeof globalThis.clearInterval;
  readonly setTimeout?: typeof globalThis.setTimeout;
  readonly clearTimeout?: typeof globalThis.clearTimeout;
}

/** Returns the running bundle's build identifier, preferring the exact full commit when defined. */
export function currentWebBuild(): string {
  if (typeof __AXO_BUILD__ === "string" && __AXO_BUILD__.trim()) return __AXO_BUILD__.trim();
  if (typeof __AXO_WEB_BUILD__ === "string" && __AXO_WEB_BUILD__.trim()) return __AXO_WEB_BUILD__.trim();
  return "dev";
}

/**
 * True when `serverBuild` identifies a different build from `clientBuild`.
 * Unknown or `"dev"` builds never report a mismatch; short and full commit SHAs for the same
 * commit (with matching dirty `+` status) are treated as equal.
 */
export function isBuildMismatch(clientBuild: string, serverBuild: string): boolean {
  const client = clientBuild.trim();
  const server = serverBuild.trim();
  if (!client || !server || client === "dev" || server === "dev") return false;
  if (client === server) return false;

  const clientDirty = client.endsWith("+");
  const serverDirty = server.endsWith("+");
  if (clientDirty === serverDirty) {
    const c = (clientDirty ? client.slice(0, -1) : client).toLowerCase();
    const s = (serverDirty ? server.slice(0, -1) : server).toLowerCase();
    if (c === s && FULL_SHA.test(c)) return false;
    if (SHORT_SHA.test(c) && FULL_SHA.test(s) && s.startsWith(c)) return false;
    if (FULL_SHA.test(c) && SHORT_SHA.test(s) && c.startsWith(s)) return false;
  }
  return true;
}

/** Extracts the advertised build string from a `/api/health` JSON body. */
export function parseHealthBuild(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const record = payload as Record<string, unknown>;
  if (record.ok !== true || typeof record.build !== "string") return null;
  const build = record.build.trim();
  return build || null;
}

function makeState(
  clientBuild: string,
  availableBuild: string | null,
  dismissedBuild: string | null,
): BuildUpdateState {
  return Object.freeze({
    clientBuild,
    availableBuild,
    dismissedBuild,
    promptVisible: availableBuild !== null && availableBuild !== dismissedBuild,
  });
}

/**
 * Throttled, silent `/api/health` watcher for SPA build mismatches.
 * Exposes `subscribe` and `getSnapshot` for React's `useSyncExternalStore`.
 */
export class BuildUpdateMonitor {
  private readonly clientBuild: string;
  private readonly healthUrl: string;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly now: () => number;
  private readonly isVisible: () => boolean;
  private readonly isOnline: () => boolean;
  private readonly minCheckIntervalMs: number;
  private readonly minReconnectIntervalMs: number;
  private readonly periodicIntervalMs: number;
  private readonly fetchTimeoutMs: number;
  private readonly scheduleInterval: typeof globalThis.setInterval;
  private readonly cancelInterval: typeof globalThis.clearInterval;
  private readonly scheduleTimeout: typeof globalThis.setTimeout;
  private readonly cancelTimeout: typeof globalThis.clearTimeout;

  private readonly listeners = new Set<() => void>();
  private state: BuildUpdateState;
  private active = false;
  private inFlight = false;
  private activeController: AbortController | null = null;
  private inFlightPreviousTimestamps: { lastCheckAt: number; lastReconnectCheckAt: number } | null = null;
  private periodicTimer: ReturnType<typeof globalThis.setInterval> | null = null;
  private reconnectRetryTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  private pendingReconnect = false;
  private lastCheckAt = -Infinity;
  private lastReconnectCheckAt = -Infinity;

  constructor(options: BuildUpdateMonitorOptions = {}) {
    this.clientBuild = (options.clientBuild ?? currentWebBuild()).trim();
    this.healthUrl = options.healthUrl ?? "/api/health";
    this.fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.now = options.now ?? (() => (typeof performance !== "undefined" ? performance.now() : Date.now()));
    this.isVisible = options.isVisible ?? (() => typeof document === "undefined" || document.visibilityState !== "hidden");
    this.isOnline = options.isOnline ?? (() => typeof navigator === "undefined" || navigator.onLine !== false);
    this.minCheckIntervalMs = options.minCheckIntervalMs ?? DEFAULT_MIN_CHECK_INTERVAL_MS;
    this.minReconnectIntervalMs = options.minReconnectIntervalMs ?? DEFAULT_MIN_RECONNECT_INTERVAL_MS;
    this.periodicIntervalMs = options.periodicIntervalMs ?? DEFAULT_PERIODIC_INTERVAL_MS;
    this.fetchTimeoutMs = options.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
    this.scheduleInterval = options.setInterval ?? globalThis.setInterval.bind(globalThis);
    this.cancelInterval = options.clearInterval ?? globalThis.clearInterval.bind(globalThis);
    this.scheduleTimeout = options.setTimeout ?? globalThis.setTimeout.bind(globalThis);
    this.cancelTimeout = options.clearTimeout ?? globalThis.clearTimeout.bind(globalThis);
    this.state = makeState(this.clientBuild, null, null);
  }

  private get enabled(): boolean {
    return Boolean(this.clientBuild && this.clientBuild !== "dev" && this.healthUrl);
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): BuildUpdateState => this.state;

  private update(availableBuild: string | null, dismissedBuild: string | null): void {
    if (
      this.state.availableBuild === availableBuild
      && this.state.dismissedBuild === dismissedBuild
    ) return;
    this.state = makeState(this.clientBuild, availableBuild, dismissedBuild);
    for (const listener of this.listeners) listener();
  }

  /** Starts periodic checks and performs an initial check. Returns a stop callback. */
  start(): () => void {
    if (this.active) return () => this.stop();
    this.active = true;
    if (this.enabled) {
      if (this.periodicIntervalMs > 0) {
        this.periodicTimer = this.scheduleInterval(() => {
          void this.check("periodic");
        }, this.periodicIntervalMs);
      }
      void this.check("startup");
    }
    return () => this.stop();
  }

  /** Stops periodic checks and aborts any in-flight health request. */
  stop(): void {
    this.active = false;
    if (this.periodicTimer !== null) {
      this.cancelInterval(this.periodicTimer);
      this.periodicTimer = null;
    }
    if (this.reconnectRetryTimer !== null) {
      this.cancelTimeout(this.reconnectRetryTimer);
      this.reconnectRetryTimer = null;
    }
    this.pendingReconnect = false;
    const controller = this.activeController;
    const previous = this.inFlightPreviousTimestamps;
    this.activeController = null;
    this.inFlightPreviousTimestamps = null;
    this.inFlight = false;
    // Restore cooldown timestamps synchronously if stop() cancels an in-flight check
    // (e.g. React StrictMode double-mount), so an immediate restart can still check.
    if (controller && previous) {
      this.lastCheckAt = previous.lastCheckAt;
      this.lastReconnectCheckAt = previous.lastReconnectCheckAt;
    }
    controller?.abort();
  }

  private scheduleReconnectRetry(delayMs: number): void {
    if (!this.active || this.reconnectRetryTimer !== null) return;
    this.reconnectRetryTimer = this.scheduleTimeout(() => {
      this.reconnectRetryTimer = null;
      if (!this.active) return;
      void this.check("reconnect");
    }, Math.max(0, delayMs));
  }

  /** Hides the prompt for the currently detected build; a newer build will prompt again. */
  dismiss = (): void => {
    if (!this.state.availableBuild) return;
    this.update(this.state.availableBuild, this.state.availableBuild);
  };

  /**
   * Checks `/api/health` if allowed by rate limits, online state, and visibility.
   * Never throws; network, timeout, and non-2xx errors are ignored silently.
   */
  async check(reason: BuildCheckReason = "manual"): Promise<void> {
    if (!this.enabled) return;
    if (!this.isOnline()) return;
    if (reason === "periodic" && !this.isVisible()) return;
    if (this.inFlight) {
      // Never lose a reconnect or online recovery arriving while an older request is still in flight.
      if (reason === "reconnect" || reason === "online") this.pendingReconnect = true;
      return;
    }

    const timestamp = this.now();
    if (reason === "reconnect" || reason === "online") {
      const elapsed = timestamp - this.lastReconnectCheckAt;
      if (elapsed < this.minReconnectIntervalMs) {
        // Coalesce reconnect/online bursts into a single trailing check once cooldown expires.
        this.scheduleReconnectRetry(this.minReconnectIntervalMs - elapsed);
        return;
      }
      if (this.reconnectRetryTimer !== null) {
        this.cancelTimeout(this.reconnectRetryTimer);
        this.reconnectRetryTimer = null;
      }
    } else if (reason !== "manual") {
      if (timestamp - this.lastCheckAt < this.minCheckIntervalMs) return;
    }

    const previousCheckAt = this.lastCheckAt;
    const previousReconnectAt = this.lastReconnectCheckAt;
    this.lastCheckAt = timestamp;
    if (reason === "reconnect" || reason === "online") this.lastReconnectCheckAt = timestamp;

    const controller = new AbortController();
    this.inFlight = true;
    this.activeController = controller;
    this.inFlightPreviousTimestamps = {
      lastCheckAt: previousCheckAt,
      lastReconnectCheckAt: previousReconnectAt,
    };
    const timeout = this.fetchTimeoutMs > 0
      ? this.scheduleTimeout(() => {
        controller.abort();
      }, this.fetchTimeoutMs)
      : null;

    try {
      const response = await this.fetchImpl(this.healthUrl, {
        cache: "no-store",
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return;
      }
      const payload = await response.json();
      if (this.activeController !== controller) return;
      const serverBuild = parseHealthBuild(payload);
      if (!serverBuild) return;

      if (isBuildMismatch(this.clientBuild, serverBuild)) {
        // Keep dismissal only if the user already dismissed this exact build.
        const dismissed = this.state.dismissedBuild === serverBuild ? serverBuild : null;
        this.update(serverBuild, dismissed);
      } else {
        // Retain dismissedBuild across transient rollouts/flapping so a dismissed build does not re-prompt.
        this.update(null, this.state.dismissedBuild);
      }
    } catch {
      // Offline, timeout, invalid JSON, and aborted requests are handled silently.
    } finally {
      if (timeout !== null) this.cancelTimeout(timeout);
      if (this.activeController === controller) {
        this.activeController = null;
        this.inFlightPreviousTimestamps = null;
        this.inFlight = false;
        if (this.pendingReconnect) {
          this.pendingReconnect = false;
          if (this.active) void this.check("reconnect");
        }
      }
    }
  }
}

/** Connects visibility, window focus, online, and bfcache restore events to a `BuildUpdateMonitor`. */
export function attachBrowserBuildListeners(monitor: BuildUpdateMonitor): () => void {
  const onVisibility = () => {
    if (document.visibilityState === "visible") void monitor.check("visibility");
  };
  const onFocus = () => {
    void monitor.check("focus");
  };
  const onOnline = () => {
    void monitor.check("online");
  };
  const onPageShow = (event: PageTransitionEvent) => {
    if (event.persisted) void monitor.check("visibility");
  };
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("focus", onFocus);
  window.addEventListener("online", onOnline);
  window.addEventListener("pageshow", onPageShow);
  return () => {
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("focus", onFocus);
    window.removeEventListener("online", onOnline);
    window.removeEventListener("pageshow", onPageShow);
  };
}
