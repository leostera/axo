import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { chromePath, hostId, listed, record, sid, startApp, startCloud } from "./fake-cloud.mjs";

const browserOptions = {
  skip: !existsSync(chromePath) && "Set CHROME_PATH to run this browser acceptance test",
  timeout: 60_000,
};

test("PWA manifest, install affordance in settings, standalone hiding, and offline banner", browserOptions, async () => {
  const chat = sid(1);
  const history = [record(1, { role: "user", content: "Hello PWA" })];
  const cloud = await startCloud(new Map([[chat, history]]), [listed(chat, "PWA", 1)]);
  const app = await startApp(cloud);
  try {
    const page = await app.browser.newPage({ viewport: { width: 1100, height: 800 } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${app.appUrl}/__tests__/chat/${hostId}/${chat}`, { waitUntil: "networkidle" });
    await page.getByText("Hello PWA", { exact: true }).waitFor();

    // Served shell carries the installable metadata and PWA links.
    assert.equal(await page.locator('link[rel="manifest"]').getAttribute("href"), "/manifest.webmanifest");
    assert.equal(await page.locator('meta[name="mobile-web-app-capable"]').getAttribute("content"), "yes");
    assert.equal(await page.locator('meta[name="apple-mobile-web-app-capable"]').getAttribute("content"), "yes");
    assert.equal(await page.locator('meta[name="apple-mobile-web-app-status-bar-style"]').getAttribute("content"), "default");
    assert.equal(await page.locator('meta[name="apple-mobile-web-app-title"]').getAttribute("content"), "Axo");
    assert.equal(await page.locator('meta[name="theme-color"]').count(), 2);
    assert.equal(await page.locator('link[rel="apple-touch-icon"]').getAttribute("href"), "/apple-touch-icon.png");

    const assets = await page.evaluate(async () => {
      const manifestResponse = await fetch("/manifest.webmanifest");
      const manifest = await manifestResponse.json();
      const offlineResponse = await fetch("/offline.html");
      const icons = await Promise.all(manifest.icons.map(async (icon) => {
        const response = await fetch(icon.src);
        return { src: icon.src, status: response.status, type: response.headers.get("content-type") };
      }));
      return {
        manifestStatus: manifestResponse.status,
        manifestType: manifestResponse.headers.get("content-type"),
        manifest,
        offlineStatus: offlineResponse.status,
        offlineType: offlineResponse.headers.get("content-type"),
        offlineText: await offlineResponse.text(),
        icons,
      };
    });
    assert.equal(assets.manifestStatus, 200);
    assert.match(assets.manifestType, /^application\/manifest\+json/);
    assert.equal(assets.manifest.name, "Axo");
    assert.equal(assets.manifest.short_name, "Axo");
    assert.equal(assets.manifest.start_url, "/app");
    assert.equal(assets.manifest.scope, "/");
    assert.equal(assets.manifest.display, "standalone");
    assert.match(assets.manifest.description, /Axo/);
    for (const size of ["192x192", "512x512"]) {
      for (const purpose of ["any", "maskable"]) {
        assert.ok(assets.manifest.icons.some((icon) => icon.sizes === size && icon.type === "image/png" && (icon.purpose ?? "any").split(/\s+/).includes(purpose)), `${size} ${purpose}`);
      }
    }
    for (const icon of assets.icons) {
      assert.equal(icon.status, 200, icon.src);
      assert.match(icon.type, /^image\/png/i, icon.src);
    }
    assert.equal(assets.offlineStatus, 200);
    assert.match(assets.offlineType, /^text\/html/i);
    assert.match(assets.offlineText, /You’re offline/);

    // Chromium beforeinstallprompt surfaces a subtle Settings → General install button.
    await page.evaluate(() => {
      window.__installPromptCalls = 0;
      const event = new Event("beforeinstallprompt");
      Object.defineProperty(event, "preventDefault", { value: () => {} });
      Object.defineProperty(event, "prompt", { value: async () => { window.__installPromptCalls += 1; } });
      Object.defineProperty(event, "userChoice", { value: Promise.resolve({ outcome: "accepted", platform: "web" }) });
      window.dispatchEvent(event);
    });
    const chats = page.getByRole("navigation", { name: "Chats" });
    await chats.getByRole("button", { name: "Settings", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "Settings" });
    await settings.getByText("Install app", { exact: true }).waitFor();
    await settings.getByRole("button", { name: "Install Axo app" }).click();
    await page.waitForFunction(() => window.__installPromptCalls === 1);
    await settings.getByText("Install app", { exact: true }).waitFor({ state: "detached" });
    await settings.getByRole("button", { name: "Close Settings" }).click();

    // Going offline shows a non-blocking status banner and reconnecting clears it.
    await page.context().setOffline(true);
    await page.getByText("You’re offline. Reconnect to send messages and sync chats.", { exact: true }).waitFor();
    await page.context().setOffline(false);
    await page.getByText("You’re offline. Reconnect to send messages and sync chats.", { exact: true }).waitFor({ state: "detached" });
    assert.deepEqual(errors, []);

    // Installed standalone mode hides the install affordance even if a prompt event arrives.
    const standalone = await app.browser.newPage({ viewport: { width: 1100, height: 800 } });
    await standalone.addInitScript(() => {
      const original = window.matchMedia.bind(window);
      window.matchMedia = (query) => query.includes("display-mode: standalone")
        ? { matches: true, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }
        : original(query);
    });
    await standalone.goto(`${app.appUrl}/__tests__/chat/${hostId}/${chat}`, { waitUntil: "networkidle" });
    await standalone.getByText("Hello PWA", { exact: true }).waitFor();
    await standalone.evaluate(() => {
      const event = new Event("beforeinstallprompt");
      Object.defineProperty(event, "preventDefault", { value: () => {} });
      Object.defineProperty(event, "prompt", { value: async () => {} });
      Object.defineProperty(event, "userChoice", { value: Promise.resolve({ outcome: "dismissed", platform: "web" }) });
      window.dispatchEvent(event);
    });
    await standalone.getByRole("navigation", { name: "Chats" }).getByRole("button", { name: "Settings", exact: true }).click();
    const standaloneSettings = standalone.getByRole("dialog", { name: "Settings" });
    await standaloneSettings.getByText("General", { exact: true }).first().waitFor();
    assert.equal(await standaloneSettings.getByText("Install app", { exact: true }).count(), 0);
    await standalone.close();

    // iOS Safari gets an Add to Home Screen hint in Settings → General.
    const ios = await app.browser.newPage({ viewport: { width: 390, height: 844 } });
    await ios.addInitScript(() => {
      Object.defineProperty(navigator, "userAgent", { get: () => "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1" });
      Object.defineProperty(navigator, "platform", { get: () => "iPhone" });
    });
    await ios.goto(`${app.appUrl}/__tests__/chat/${hostId}/${chat}`, { waitUntil: "networkidle" });
    await ios.getByText("Hello PWA", { exact: true }).waitFor();
    await ios.getByRole("button", { name: "Chats menu" }).click();
    await ios.getByRole("navigation", { name: "Chats" }).getByRole("button", { name: "Settings", exact: true }).click();
    const iosSettings = ios.getByRole("dialog", { name: "Settings" });
    await iosSettings.getByText("Install app", { exact: true }).waitFor();
    await iosSettings.getByText("On iPhone and iPad: tap Share, then Add to Home Screen to install Axo.", { exact: true }).waitFor();
    await ios.close();
  } finally {
    await app.close();
  }
});
