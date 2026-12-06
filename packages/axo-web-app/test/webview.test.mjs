import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { chromePath, hostId, listed, record, sid, startApp, startCloud } from "./fake-cloud.mjs";

const asset = `sha256:${"ab".repeat(32)}`;
const html = `<!doctype html><html><head><style>body{min-height:100px;display:grid;align-content:end}button{justify-self:start}.layout::after{content:"wide"}@media(max-width:500px){.layout::after{content:"narrow"}}</style></head><body><i class="layout"></i><span class="env"></span><button id="add">Add star</button><output id="count">0 stars</output><script>function env(){document.querySelector('.env').textContent=JSON.stringify(window.axoWidget.environment)}env();addEventListener('axo:environment',env);let n=0;document.getElementById('add').onclick=()=>document.getElementById('count').textContent=(++n)+' stars';</script></body></html>`;
const details = { webview: 1, asset, title: "Constellation", alt: "Interactive star counter", height: 200, size: Buffer.byteLength(html) };

async function checkIsolation(frame) {
  const isolation = await frame.locator("body").evaluate(() => {
    const denied = operation => { try { operation(); return false; } catch { return true; } };
    return { cookies: denied(() => document.cookie), storage: denied(() => localStorage.getItem("probe")), parent: denied(() => parent.document.body), keys: Object.keys(window.axoWidget) };
  });
  assert.deepEqual(isolation, { cookies: true, storage: true, parent: true, keys: ["environment"] });
}

async function checkTheme(frame, colorScheme, reducedMotion) {
  await frame.getByText(JSON.stringify({ version: 1, colorScheme, reducedMotion }), { exact: true }).waitFor();
  // WCAG relative luminance of text, muted text and links against the app's actual black/white surface.
  const values = await frame.locator("body").evaluate(body => ["--fg","--muted","--accent"].map(key => {
    const probe = body.appendChild(document.createElement("span"));
    probe.style.color = `var(${key})`;
    const rgb = getComputedStyle(probe).color.match(/\d+/g).map(Number);
    probe.remove();
    return rgb.map(n => n / 255).map(s => s <= .04045 ? s / 12.92 : ((s + .055) / 1.055) ** 2.4)
      .reduce((sum, c, i) => sum + c * [.2126,.7152,.0722][i], 0);
  }));
  values.forEach(lum => assert.ok((colorScheme === "dark" ? (lum + .05) / .05 : 1.05 / (lum + .05)) >= 4.5));
}

const browserOptions = {
  skip: !existsSync(chromePath) && "Set CHROME_PATH to run the browser acceptance test",
  timeout: 60_000,
};

test("a widget works inline, on the public edge-to-edge route and in a logged-out share", browserOptions, async () => {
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
    const attachment = { contentType: "text/html", headers: { "Content-Disposition": "attachment; filename=constellation.html" }, body: html };
    const api = [];
    page.on("request", request => { if (new URL(request.url()).pathname.startsWith("/api/")) api.push(new URL(request.url()).pathname); });
    await page.route("**/api/auth/me", route => route.fulfill({ status: 401 }));
    await page.route("**/api/v1/account/assets/*", route => route.fulfill(attachment));
    await page.route("**/api/public-widgets/*", route => route.fulfill(attachment));
    await page.goto(`${app.appUrl}/__tests__/chat/${hostId}/${chat}`, { waitUntil: "networkidle" });
    const frame = page.frameLocator('iframe[title="Interactive star counter"]');
    await frame.getByRole("button", { name: "Add star" }).click();
    await frame.getByText("1 stars", { exact: true }).waitFor();
    assert.equal(await page.locator("iframe").getAttribute("sandbox"), "allow-scripts");
    await checkIsolation(frame);
    await page.getByText("Widget by agent · Constellation").waitFor();
    await page.emulateMedia({ colorScheme: "light", reducedMotion: "no-preference" });
    await checkTheme(frame, "light", false);
    await page.evaluate(() => document.documentElement.dataset.appearance = "dark");
    await page.emulateMedia({ reducedMotion: "reduce" });
    await checkTheme(frame, "dark", true);
    await frame.getByText("1 stars", { exact: true }).waitFor(); // no reload for presentation updates
    api.length = 0;
    const href = await page.getByRole("link", { name: "Open", exact: true }).getAttribute("href");
    assert.equal(href, `/w/${asset.slice(7)}`);
    await page.getByRole("link", { name: "Open", exact: true }).click();
    const standalone = page.frameLocator('iframe[title="Interactive widget"]');
    await standalone.getByRole("button", { name: "Add star" }).click();
    await standalone.getByText("1 stars", { exact: true }).waitFor();
    assert.equal(new URL(page.url()).pathname, href, "opening a page never restores the previous chat");
    await page.getByRole("link", { name: "Built with Axo" }).waitFor();
    assert.equal(await page.locator("figcaption,header,nav").count(), 0);
    await checkIsolation(standalone);
    for (const width of [390, 1280]) {
      await page.setViewportSize({ width, height: 780 });
      assert.deepEqual(await page.locator("iframe").boundingBox(), { x: 0, y: 0, width, height: 780 });
      assert.equal(await standalone.locator(".layout").evaluate(node => getComputedStyle(node,"::after").content), width < 500 ? '"narrow"' : '"wide"');
      const badge = await page.locator(".widget-credit").boundingBox();
      assert.ok(badge.x < 12 && badge.y < 12 && badge.width < 120);
    }
    assert.deepEqual([...new Set(api)], [`/api/public-widgets/${asset.slice(7)}`]);
    const shareId = "AbCdEfGhIjKlMnOpQrStUv";
    const scoped = `/api/public-sessions/${shareId}/widgets/${asset.slice(7)}`;
    const snapshot = { version: 1, redaction: "none", title: "Stars", publishedAt: "2026-01-01T00:00:00Z", messages: [
      { id: "result", role: "tool", text: "", timestamp: null, images: [], tool: { name: "widget", callId: "star", status: "completed", kind: "generic", subtitle: null, command: null, output: "", outputTruncated: false, page: details } },
    ] };
    api.length = 0;
    await page.route(`**/api/public-sessions/${shareId}`, route => route.fulfill({ json: snapshot }));
    await page.route(`**${scoped}`, route => route.fulfill(attachment));
    await page.goto(`${app.appUrl}/s/${shareId}`);
    await page.getByText(/Published without redaction/).waitFor();
    await frame.getByRole("button", { name: "Add star" }).click();
    await frame.getByText("1 stars", { exact: true }).waitFor();
    await checkIsolation(frame);
    assert.deepEqual([...new Set(api)], [`/api/public-sessions/${shareId}`, scoped]);

    await page.route("**/api/public-widgets/*", route => route.fulfill({ status: 404 }));
    await page.goto(`${app.appUrl}/w/${encodeURIComponent(asset)}`);
    await standalone.getByRole("button", { name: "Add star" }).click();
    await standalone.getByText("1 stars", { exact: true }).waitFor();
    assert.ok(api.includes(`/api/v1/account/assets/${asset.slice(7)}`), "legacy link falls back to the account endpoint");
    assert.deepEqual(errors, []);
  } finally {
    await app.close();
  }
});

test("one share card follows durable stages; only the approval inbox can approve", browserOptions, async () => {
  const chat = sid(3), operationId = sid(4);
  const shareId = "AbCdEfGhIjKlMnOpQrStUv", url = `https://axo.leostera.dev/s/${shareId}/stars`;
  const cloud = await startCloud(new Map([[chat, [record(1, { role: "user", content: "Share these stars" })]]]), [listed(chat, "Share", 1)]);
  const app = await startApp(cloud);
  try {
    const page = await app.browser.newPage();
    await page.goto(`${app.appUrl}/__tests__/chat/${hostId}/${chat}`, { waitUntil: "networkidle" });
    const stage = (stage, extra = {}) => cloud.custom(chat, "axo_share_status", { operationId, redacted: true, stage, ...extra });
    const card = page.getByRole("region", { name: "Session share" });
    for (const [value, text] of [["preparing","Preparing share…"],["redacting","Redacting private details…"],["awaitingApproval","Waiting for publication approval"]]) {
      stage(value);
      await card.getByText(text, { exact: true }).waitFor();
    }
    assert.equal(await card.getByRole("button").count(), 0);
    cloud.ask({ id: sid(5), sessionId: chat, kind: "confirm", askedBy: "agent", message: "Publish the redacted snapshot?", createdAt: Date.now(), expiresAt: Date.now() + 300_000 });
    const approval = page.getByTestId("transcript").getByRole("group", { name: "The agent asks you" });
    await approval.getByRole("button", { name: "Yes" }).click();
    await approval.waitFor({ state: "hidden" });
    assert.equal(cloud.answers.length, 1);
    stage("publishing");
    await card.getByText("Publishing…").waitFor();
    stage("shared", { shareId, url });
    for (let i = 0; i < 2; i++) {
      if (i) await page.reload({ waitUntil: "networkidle" });
      await card.getByRole("button", { name: "Copy link" }).waitFor();
      assert.equal(await card.getByRole("link", { name: "Open" }).getAttribute("href"), url);
      assert.equal(await card.count(), 1);
      assert.equal(await page.locator(".assistant-message").count(), 0);
    }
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
