import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { chromePath, hostId, listed, record, sid, startApp, startCloud } from "./fake-cloud.mjs";

const asset = `sha256:${"ab".repeat(32)}`;
const html = `<!doctype html><html><head></head><body><button id="add">Add star</button><output id="count">0 stars</output><script>let n=0;document.getElementById('add').onclick=()=>document.getElementById('count').textContent=(++n)+' stars';</script></body></html>`;
const details = { webview: 1, asset, title: "Constellation", alt: "Interactive star counter", height: 200, size: Buffer.byteLength(html) };

const browserOptions = {
  skip: !existsSync(chromePath) && "Set CHROME_PATH to run the browser acceptance test",
  timeout: 60_000,
};

test("a stored tool result is interactive inline and on its encoded standalone route", browserOptions, async () => {
  const chat = sid(1);
  const messages = [
    { role: "user", content: [{ type: "text", text: "Show a constellation" }] },
    { role: "assistant", content: [{ type: "toolCall", id: "page-1", name: "webview", arguments: { title: details.title, alt: details.alt, html } }] },
    { role: "toolResult", toolCallId: "page-1", toolName: "webview", content: [{ type: "text", text: "Shown Constellation" }], details },
  ].map((message, index) => record(index + 1, message));
  const cloud = await startCloud(new Map([[chat, messages]]), [listed(chat, "Webview", messages.length)]);
  const app = await startApp(cloud);
  try {
    const page = await app.browser.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/api/auth/me", route => route.fulfill({ json: {
      authenticated: true, accountId: sid(9), expiresAt: "2099-01-01T00:00:00Z", profile: { name: "Fixture", email: null },
    } }));
    await page.route("**/api/v1/account/assets/*", route => route.fulfill({
      contentType: "text/html", headers: { "Content-Disposition": "attachment; filename=constellation.html" }, body: html,
    }));
    await page.goto(`${app.appUrl}/__tests__/chat/${hostId}/${chat}`, { waitUntil: "networkidle" });
    const frame = page.frameLocator('iframe[title="Interactive star counter"]');
    await frame.getByRole("button", { name: "Add star" }).click();
    await frame.getByText("1 stars", { exact: true }).waitFor();
    assert.equal(await page.locator("iframe").getAttribute("sandbox"), "allow-scripts");
    const isolation = await frame.locator("body").evaluate(() => {
      const denied = operation => { try { operation(); return false; } catch { return true; } };
      return { cookies: denied(() => document.cookie), storage: denied(() => localStorage.setItem("probe", "1")), parent: denied(() => parent.document.body) };
    });
    assert.deepEqual(isolation, { cookies: true, storage: true, parent: true });
    const href = await page.getByRole("link", { name: "Open", exact: true }).getAttribute("href");
    assert.equal(href, `/w/${encodeURIComponent(asset)}`);
    await page.getByRole("link", { name: "Open", exact: true }).click();
    const standalone = page.frameLocator('iframe[title="Interactive page by the agent"]');
    await standalone.getByRole("button", { name: "Add star" }).click();
    await standalone.getByText("1 stars", { exact: true }).waitFor();
    assert.equal(new URL(page.url()).pathname, href, "opening a page never restores the previous chat");
    await page.getByRole("link", { name: "Back to Axo" }).waitFor();
    assert.deepEqual(errors, []);
  } finally {
    await app.close();
  }
});

test("tool arguments without a successful stored result never execute HTML", browserOptions, async () => {
  const chat = sid(2);
  const messages = [
    { role: "assistant", content: [{ type: "toolCall", id: "page-failed", name: "webview", arguments: { title: details.title, alt: details.alt, html } }] },
    { role: "toolResult", toolCallId: "page-failed", toolName: "webview", isError: true, content: [{ type: "text", text: "Axo did not store the page." }] },
  ].map((message, index) => record(index + 1, message));
  const cloud = await startCloud(new Map([[chat, messages]]), [listed(chat, "Failed page", messages.length)]);
  const app = await startApp(cloud);
  try {
    const page = await app.browser.newPage();
    await page.goto(`${app.appUrl}/__tests__/chat/${hostId}/${chat}`, { waitUntil: "networkidle" });
    await page.getByTestId("tool-card").waitFor();
    assert.equal(await page.locator("iframe").count(), 0);
  } finally {
    await app.close();
  }
});
