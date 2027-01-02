/**
 * Progressive Web App plumbing: install prompt capture, standalone/iOS detection, online state,
 * and service-worker registration. Browser globals are read lazily through initPwa() so unit tests
 * can drive the same logic with a fake environment.
 */

export interface BeforeInstallPromptEvent extends Event {
  readonly platforms?: readonly string[];
  readonly userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
  prompt(): Promise<void>;
}

export interface PwaState {
  readonly canInstall: boolean;
  readonly installed: boolean;
  readonly iosInstallHint: boolean;
  readonly online: boolean;
}

export interface PwaEnvironment {
  readonly win?: Window;
  readonly nav?: Navigator;
  readonly sw?: ServiceWorkerContainer | null;
  readonly prod?: boolean;
  readonly swUrl?: string;
}

type Listener = () => void;

const listeners = new Set<Listener>();
let state: PwaState = Object.freeze({ canInstall: false, installed: false, iosInstallHint: false, online: true });
let deferredPrompt: BeforeInstallPromptEvent | null = null;
let appInstalled = false;
let activeEnvironment: PwaEnvironment = {};
let cleanup: (() => void) | null = null;

function notify(next: PwaState): void {
  state = Object.freeze(next);
  for (const listener of listeners) listener();
}

export const pwaStore = {
  subscribe(listener: Listener): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  getSnapshot(): PwaState {
    return state;
  },
};

export function isStandaloneDisplay(win?: Window, nav?: Navigator): boolean {
  const match = win?.matchMedia?.("(display-mode: standalone)")?.matches === true;
  return match || (nav as { standalone?: boolean } | undefined)?.standalone === true;
}

export function isIosDevice(nav?: Navigator): boolean {
  if (!nav) return false;
  const ua = nav.userAgent ?? "";
  const platform = nav.platform ?? "";
  return /iPad|iPhone|iPod/.test(ua) || (platform === "MacIntel" && (nav.maxTouchPoints ?? 0) > 1);
}

export function isIosInstallHint(nav?: Navigator, win?: Window): boolean {
  return isIosDevice(nav) && !isStandaloneDisplay(win, nav);
}

function isProdBuild(): boolean {
  return (import.meta as ImportMeta & { env?: { PROD?: boolean } }).env?.PROD === true;
}

function browserEnvironment(): PwaEnvironment {
  const win = typeof window !== "undefined" ? window : undefined;
  const nav = typeof navigator !== "undefined" ? navigator : undefined;
  const sw = typeof navigator !== "undefined" && "serviceWorker" in navigator ? navigator.serviceWorker : null;
  return { win, nav, sw, prod: isProdBuild() };
}

/** Wires install/online listeners and, in production, registers /sw.js. Safe to call once at boot. */
export function initPwa(env: PwaEnvironment = browserEnvironment()): PwaState {
  cleanup?.();
  const win = env.win;
  const nav = env.nav;
  const sw = env.sw;
  const prod = env.prod ?? isProdBuild();
  activeEnvironment = { win, nav, sw, prod };
  deferredPrompt = null;
  appInstalled = false;

  const refresh = (patch: Partial<PwaState> = {}): void => {
    const installed = appInstalled || isStandaloneDisplay(win, nav);
    notify({
      canInstall: deferredPrompt !== null,
      installed,
      iosInstallHint: !installed && isIosDevice(nav),
      online: nav?.onLine !== false,
      ...patch,
    });
  };

  const teardown: Array<() => void> = [];
  const on = (target: EventTarget | undefined, type: string, listener: (event: Event) => void): void => {
    target?.addEventListener?.(type, listener);
    teardown.push(() => target?.removeEventListener?.(type, listener));
  };
  on(win, "beforeinstallprompt", (event) => {
    event.preventDefault?.();
    deferredPrompt = event as BeforeInstallPromptEvent;
    refresh();
  });
  on(win, "appinstalled", () => {
    deferredPrompt = null;
    appInstalled = true;
    refresh({ installed: true, iosInstallHint: false });
  });
  on(win, "online", () => refresh({ online: true }));
  on(win, "offline", () => refresh({ online: false }));
  const media = win?.matchMedia?.("(display-mode: standalone)");
  const onMediaChange = () => refresh();
  media?.addEventListener?.("change", onMediaChange);
  teardown.push(() => media?.removeEventListener?.("change", onMediaChange));
  cleanup = () => {
    for (const stop of teardown) stop();
    cleanup = null;
  };

  refresh();
  if (prod && sw && typeof sw.register === "function") {
    void sw.register(env.swUrl ?? "/sw.js", { scope: "/" }).catch(() => {});
  }
  return state;
}

/** Shows Chromium's install prompt if the browser offered one. */
export async function promptInstall(): Promise<boolean> {
  const prompt = deferredPrompt;
  if (!prompt) return false;
  deferredPrompt = null;
  try {
    await prompt.prompt();
    const choice = await prompt.userChoice;
    const accepted = choice?.outcome === "accepted";
    if (accepted) appInstalled = true;
    const win = activeEnvironment.win;
    const nav = activeEnvironment.nav;
    const installed = appInstalled || isStandaloneDisplay(win, nav);
    notify({
      canInstall: false,
      installed,
      iosInstallHint: !installed && isIosDevice(nav),
      online: nav?.onLine !== false,
    });
    return accepted;
  } catch {
    const win = activeEnvironment.win;
    const nav = activeEnvironment.nav;
    const installed = appInstalled || isStandaloneDisplay(win, nav);
    notify({
      canInstall: false,
      installed,
      iosInstallHint: !installed && isIosDevice(nav),
      online: nav?.onLine !== false,
    });
    return false;
  }
}

/** Asks a waiting service worker to activate; used before an explicit reload for updates. */
export async function activateWaitingServiceWorker(): Promise<boolean> {
  const sw = activeEnvironment.sw;
  if (!sw || typeof sw.getRegistration !== "function") return false;
  try {
    const registration = await sw.getRegistration();
    const waiting = registration?.waiting;
    if (!waiting) return false;
    waiting.postMessage({ type: "SKIP_WAITING" });
    return true;
  } catch {
    return false;
  }
}
