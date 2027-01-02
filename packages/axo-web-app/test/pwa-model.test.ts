import assert from "node:assert/strict";
import { test } from "node:test";
import {
  activateWaitingServiceWorker,
  initPwa,
  isIosDevice,
  isIosInstallHint,
  isStandaloneDisplay,
  promptInstall,
  pwaStore,
} from "../src/pwa.ts";

class FakeWindow extends EventTarget {
  mediaMatches = false;
  readonly mediaListeners = new Set<() => void>();
  matchMedia(query: string) {
    const self = this;
    return {
      media: query,
      get matches() { return self.mediaMatches; },
      addEventListener(type: string, listener: () => void) {
        if (type === "change") self.mediaListeners.add(listener);
      },
      removeEventListener(type: string, listener: () => void) {
        if (type === "change") self.mediaListeners.delete(listener);
      },
    };
  }
  setStandalone(value: boolean) {
    this.mediaMatches = value;
    for (const listener of this.mediaListeners) listener();
  }
}

function fakeNav(overrides: Partial<Record<string, unknown>> = {}): Navigator {
  return {
    onLine: true,
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0 Safari/537.36",
    platform: "MacIntel",
    maxTouchPoints: 0,
    ...overrides,
  } as unknown as Navigator;
}

function installPromptEvent(outcome: "accepted" | "dismissed") {
  let prevented = false;
  let prompted = 0;
  const event = new Event("beforeinstallprompt");
  Object.defineProperty(event, "preventDefault", { value: () => { prevented = true; } });
  Object.defineProperty(event, "prompt", { value: async () => { prompted += 1; } });
  Object.defineProperty(event, "userChoice", { value: Promise.resolve({ outcome, platform: "web" }) });
  return { event, wasPrevented: () => prevented, promptCalls: () => prompted };
}

function fakeServiceWorker() {
  const registrations: Array<{ url: string; options?: RegistrationOptions }> = [];
  let waitingMessage: unknown = null;
  let waiting = true;
  const container = {
    register: async (url: string, options?: RegistrationOptions) => {
      registrations.push({ url, options });
      return {} as ServiceWorkerRegistration;
    },
    getRegistration: async () => waiting
      ? { waiting: { postMessage: (message: unknown) => { waitingMessage = message; } } } as unknown as ServiceWorkerRegistration
      : undefined,
  } as unknown as ServiceWorkerContainer;
  return {
    container,
    registrations,
    waitingMessage: () => waitingMessage,
    setWaiting(value: boolean) { waiting = value; },
  };
}

test("standalone and iOS detection cover display-mode, navigator.standalone, and iPadOS", () => {
  const win = new FakeWindow();
  const nav = fakeNav();
  assert.equal(isStandaloneDisplay(win as unknown as Window, nav), false);
  win.mediaMatches = true;
  assert.equal(isStandaloneDisplay(win as unknown as Window, nav), true);
  win.mediaMatches = false;
  assert.equal(isStandaloneDisplay(win as unknown as Window, { ...nav, standalone: true } as unknown as Navigator), true);

  assert.equal(isIosDevice(fakeNav({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)", platform: "iPhone" })), true);
  assert.equal(isIosDevice(fakeNav({ userAgent: "Mozilla/5.0 (Macintosh)", platform: "MacIntel", maxTouchPoints: 5 })), true);
  assert.equal(isIosDevice(fakeNav()), false);
  assert.equal(isIosDevice(fakeNav({ userAgent: "Mozilla/5.0 (Linux; Android 15)", platform: "Linux armv8l" })), false);
  assert.equal(isIosInstallHint(fakeNav({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)", platform: "iPhone" }), win as unknown as Window), true);
  win.mediaMatches = true;
  assert.equal(isIosInstallHint(fakeNav({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)", platform: "iPhone" }), win as unknown as Window), false);
});

test("beforeinstallprompt capture, promptInstall outcomes, appinstalled, and online events update the store", async () => {
  const win = new FakeWindow();
  const nav = fakeNav();
  const sw = fakeServiceWorker();
  let notifications = 0;
  const unsubscribe = pwaStore.subscribe(() => { notifications += 1; });
  try {
    assert.deepEqual(initPwa({ win: win as unknown as Window, nav, sw: sw.container, prod: false }), {
      canInstall: false,
      installed: false,
      iosInstallHint: false,
      online: true,
    });

    const accepted = installPromptEvent("accepted");
    win.dispatchEvent(accepted.event);
    assert.equal(accepted.wasPrevented(), true);
    assert.equal(pwaStore.getSnapshot().canInstall, true);
    assert.equal(await promptInstall(), true);
    assert.equal(accepted.promptCalls(), 1);
    assert.deepEqual(pwaStore.getSnapshot(), { canInstall: false, installed: true, iosInstallHint: false, online: true });
    assert.ok(notifications > 0);

    // A dismissed prompt clears the one-shot prompt without marking the app installed.
    initPwa({ win: win as unknown as Window, nav, sw: sw.container, prod: false });
    const dismissed = installPromptEvent("dismissed");
    win.dispatchEvent(dismissed.event);
    assert.equal(await promptInstall(), false);
    assert.deepEqual(pwaStore.getSnapshot(), { canInstall: false, installed: false, iosInstallHint: false, online: true });

    // appinstalled and standalone display-mode changes hide the install affordance.
    const next = installPromptEvent("accepted");
    win.dispatchEvent(next.event);
    win.dispatchEvent(new Event("appinstalled"));
    assert.deepEqual(pwaStore.getSnapshot(), { canInstall: false, installed: true, iosInstallHint: false, online: true });

    initPwa({ win: win as unknown as Window, nav, sw: sw.container, prod: false });
    win.setStandalone(true);
    assert.equal(pwaStore.getSnapshot().installed, true);
    win.setStandalone(false);
    assert.equal(pwaStore.getSnapshot().installed, false);

    // Online/offline events update the offline banner state.
    (nav as unknown as { onLine: boolean }).onLine = false;
    win.dispatchEvent(new Event("offline"));
    assert.equal(pwaStore.getSnapshot().online, false);
    (nav as unknown as { onLine: boolean }).onLine = true;
    win.dispatchEvent(new Event("online"));
    assert.equal(pwaStore.getSnapshot().online, true);
  } finally {
    unsubscribe();
  }
});

test("iOS hint appears only outside standalone mode", () => {
  const win = new FakeWindow();
  const iosNav = fakeNav({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)", platform: "iPhone" });
  assert.deepEqual(initPwa({ win: win as unknown as Window, nav: iosNav, sw: null, prod: false }), {
    canInstall: false,
    installed: false,
    iosInstallHint: true,
    online: true,
  });
  win.setStandalone(true);
  assert.equal(pwaStore.getSnapshot().iosInstallHint, false);
  assert.equal(pwaStore.getSnapshot().installed, true);
});

test("service worker registers only in production and waiting workers receive SKIP_WAITING", async () => {
  const win = new FakeWindow();
  const nav = fakeNav();
  const sw = fakeServiceWorker();

  initPwa({ win: win as unknown as Window, nav, sw: sw.container, prod: false });
  assert.equal(sw.registrations.length, 0);

  initPwa({ win: win as unknown as Window, nav, sw: sw.container, prod: true });
  assert.deepEqual(sw.registrations, [{ url: "/sw.js", options: { scope: "/" } }]);

  assert.equal(await activateWaitingServiceWorker(), true);
  assert.deepEqual(sw.waitingMessage(), { type: "SKIP_WAITING" });

  sw.setWaiting(false);
  assert.equal(await activateWaitingServiceWorker(), false);
});
