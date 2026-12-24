import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { chromePath, hostId, listed, sid, startApp, startCloud } from "./fake-cloud.mjs";

test("build mismatch: WS reconnect surfaces non-blocking reload prompt, preserves draft, respects dismiss, and reloads cleanly", {
  skip: !existsSync(chromePath) && "Set CHROME_PATH",
  timeout: 45_000,
}, async () => {
  const id = sid(1);
  const cloud = await startCloud(new Map([[id, []]]), [listed(id, "Build check", 1)]);
  let app;
  try {
    app = await startApp(cloud);
    const page = await app.browser.newPage();
    page.setDefaultTimeout(10_000);
    const pageErrors = [];
    page.on("pageerror", error => pageErrors.push(error.message));

    await page.goto(`${app.appUrl}/__tests__/chat/${hostId}/${id}`, { waitUntil: "networkidle" });
    const composer = page.getByRole("textbox", { name: "Message", exact: true });
    await composer.waitFor();
    await page.waitForFunction(() => {
      const el = document.querySelector('textarea[aria-label="Message"]');
      return el instanceof HTMLTextAreaElement && !el.disabled;
    });

    // Matching initial build ("test") shows no update banner.
    const banner = page.getByRole("region", { name: "New version available" });
    assert.equal(await banner.count(), 0);
    const requestsAfterStart = cloud.healthRequests;
    assert.ok(requestsAfterStart >= 1, "initial startup check ran");

    // Rapid focus / visibility bursts within cooldown do not spam /api/health.
    await page.evaluate(() => {
      for (let i = 0; i < 5; i += 1) {
        window.dispatchEvent(new Event("focus"));
        document.dispatchEvent(new Event("visibilitychange"));
      }
    });
    await page.waitForTimeout(150);
    assert.equal(cloud.healthRequests, requestsAfterStart, "rapid focus/visibility events are throttled");

    // User starts typing a draft in the composer.
    await composer.click();
    await composer.fill("Keep this draft safe");
    assert.equal(await composer.evaluate(el => document.activeElement === el), true);

    // Simulate a Worker deploy: new build on /api/health + WS disconnect/reconnect.
    cloud.setBuild("0cbb71bd00000000000000000000000000000000");
    cloud.dropSockets();

    // Banner appears non-blockingly; composer keeps both text and focus.
    await banner.waitFor();
    assert.equal(await composer.inputValue(), "Keep this draft safe");
    assert.equal(await composer.evaluate(el => document.activeElement === el), true, "banner must not steal focus");
    await composer.type("!");
    assert.equal(await composer.inputValue(), "Keep this draft safe!");

    // Dismiss hides the banner, while Settings still exposes Reload for update.
    await banner.getByRole("button", { name: "Dismiss update notice" }).click();
    await page.waitForFunction(() => !document.querySelector(".update-banner"));

    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const settingsReload = page.getByRole("button", { name: "Reload for update" });
    await settingsReload.waitFor();
    await page.getByRole("button", { name: "Close Settings" }).click();

    // Reset server build to match, type a fresh suffix immediately before Reload to verify synchronous flushCache().
    cloud.setBuild("test");
    await composer.click();
    await composer.type(" now");
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const postReloadHealth = page.waitForResponse(
      response => response.url().endsWith("/api/health") && response.status() === 200,
    );
    await Promise.all([
      page.waitForNavigation({ waitUntil: "networkidle" }),
      page.getByRole("button", { name: "Reload for update" }).click(),
    ]);
    await postReloadHealth;
    await composer.waitFor();
    assert.equal(await composer.inputValue(), "Keep this draft safe! now", "draft is flushed and restored across reload");
    assert.equal(await banner.count(), 0, "matching build after reload clears banner");
    assert.deepEqual(pageErrors, []);
  } finally {
    await app?.close();
  }
});

test("build mismatch: health endpoint failures are silent and in-flight uploads show hint without interrupting upload", {
  skip: !existsSync(chromePath) && "Set CHROME_PATH",
  timeout: 45_000,
}, async () => {
  const id = sid(2);
  const cloud = await startCloud(new Map([[id, []]]), [listed(id, "Upload mismatch", 1)]);
  let app;
  try {
    cloud.setHealthStatus(503);
    app = await startApp(cloud);
    const page = await app.browser.newPage();
    page.setDefaultTimeout(10_000);
    const pageErrors = [];
    page.on("pageerror", error => pageErrors.push(error.message));

    const health503 = page.waitForResponse(
      response => response.url().endsWith("/api/health") && response.status() === 503,
    );
    await page.goto(`${app.appUrl}/__tests__/chat/${hostId}/${id}`, { waitUntil: "networkidle" });
    await health503;
    const composer = page.getByRole("textbox", { name: "Message", exact: true });
    await composer.waitFor();
    await page.waitForFunction(() => {
      const el = document.querySelector('textarea[aria-label="Message"]');
      return el instanceof HTMLTextAreaElement && !el.disabled;
    });

    // Confirm the 503 health check actually ran and produced neither banner nor errors.
    assert.ok(cloud.healthRequests >= 1, "503 health check executed on startup");
    const banner = page.getByRole("region", { name: "New version available" });
    assert.equal(await banner.count(), 0);

    // Hold an asset PUT in flight while a new build deploys and reconnects.
    let releaseUpload;
    const uploadHeld = new Promise(resolve => { releaseUpload = resolve; });
    await page.route("**/api/v1/account/assets/*", async route => {
      if (route.request().method() === "PUT") {
        await uploadHeld;
        return route.continue();
      }
      return route.continue();
    });

    await page.locator("input[type=file]").first().setInputFiles({
      name: "photo.png",
      mimeType: "image/png",
      buffer: Buffer.from("png-bytes"),
    });
    await page.locator(".composer-file.uploading").waitFor();

    cloud.setHealthStatus(200);
    cloud.setBuild("35bce9fe00000000000000000000000000000000");
    cloud.dropSockets();

    await banner.waitFor();
    await banner.getByText("New version available · Wait for uploads to finish before reloading").waitFor();
    const reloadButton = banner.getByRole("button", { name: "Reload", exact: true });
    assert.equal(await reloadButton.isDisabled(), true, "reload is disabled while upload is in flight");
    // Upload finishes cleanly without being interrupted by any forced reload.
    releaseUpload();
    await page.locator(".composer-file.ready").waitFor();
    await banner.getByText("New version available · Reloading clears attached files", { exact: true }).waitFor();
    assert.equal(await reloadButton.isDisabled(), false, "reload re-enables once upload finishes");

    // Removing the staged attachment returns the banner to its plain prompt copy.
    await page.getByRole("button", { name: "Remove photo.png" }).click();
    await banner.getByText("New version available", { exact: true }).waitFor();

    // Clicking the banner's Reload button reloads cleanly.
    cloud.setBuild("test");
    const postReloadHealth = page.waitForResponse(
      response => response.url().endsWith("/api/health") && response.status() === 200,
    );
    await Promise.all([
      page.waitForNavigation({ waitUntil: "networkidle" }),
      reloadButton.click(),
    ]);
    await postReloadHealth;
    await composer.waitFor();
    assert.equal(await banner.count(), 0);
    assert.deepEqual(pageErrors, []);
  } finally {
    await app?.close();
  }
});
