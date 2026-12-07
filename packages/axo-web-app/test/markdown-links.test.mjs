import assert from "node:assert/strict";
import { test } from "node:test";
import { hostId, listed, record, sid, startApp, startCloud } from "./fake-cloud.mjs";

const url = "https://example.invalid/docs?q=1&lang=en#top";
const answer = `See ${url}.\n\n**www.example.invalid**\n\n[https://label.example](https://example.invalid/target)\n\n\`https://example.invalid/code\`\n\n\`\`\`text\nhttps://example.invalid/fence\n\`\`\``;

async function checkLinks(content) {
  const link = content.getByRole("link", { name: url, exact: true });
  await link.waitFor();
  assert.equal(await link.getAttribute("href"), url);
  assert.equal(await link.getAttribute("target"), "_blank");
  assert.match(await link.getAttribute("rel"), /noopener/);
  assert.equal(await content.getByRole("link", { name: "www.example.invalid", exact: true }).getAttribute("href"), "https://www.example.invalid");
  assert.equal(await content.getByRole("link", { name: "https://label.example", exact: true }).getAttribute("href"), "https://example.invalid/target");
  assert.equal(await content.locator("a a, code a").count(), 0);
  assert.equal(await content.locator("a[href$='/code'], a[href$='/fence']").count(), 0);
  assert.match(await content.textContent(), /https:\/\/example.invalid\/code/);
}

test("live messages detect URLs without fetching them or changing code and copy text", { timeout: 60_000 }, async () => {
  const session = sid(1), timestamp = Date.now();
  const line = (id, role, text) => record(id, { role, timestamp: timestamp + id, content: [{ type: "text", text }] });
  const app = await startApp(await startCloud(new Map([[session, [line(1, "user", "https://example.invalid/user"), line(2, "assistant", answer)]]]), [listed(session, "Links", 2)]));
  try {
    const page = await app.browser.newPage(), outbound = [];
    await page.context().route("https://example.invalid/**", route => {
      outbound.push(route.request().url());
      return route.fulfill({ contentType: "text/html", body: "<title>Opened link</title>" });
    });
    await page.goto(`${app.appUrl}/__tests__/chat/${hostId}/${session}`);
    await page.locator(".user-message").getByRole("link", { name: "https://example.invalid/user", exact: true }).waitFor();
    const reply = page.locator(".assistant-message").last();
    await checkLinks(reply);
    assert.deepEqual(outbound, [], "rendering a link must not fetch it");
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: app.appUrl });
    await reply.getByRole("button", { name: "Copy response" }).click();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), answer);
    const popup = page.waitForEvent("popup");
    await reply.getByRole("link", { name: url, exact: true }).click();
    const opened = await popup;
    await opened.waitForLoadState();
    assert.equal(await opened.title(), "Opened link");
    assert.equal(outbound.length, 1);
  } finally { await app.close(); }
});

test("the logged-out shared viewer detects the same plain URLs", { timeout: 60_000 }, async () => {
  const app = await startApp(await startCloud(new Map(), []));
  try {
    const page = await app.browser.newPage();
    const shareId = "AbCdEfGhIjKlMnOpQrStUv";
    await page.route(`**/api/public-sessions/${shareId}`, route => route.fulfill({ json: {
      version: 1, title: "Links", publishedAt: "2026-12-07T00:00:00Z", messages: [
        { id: "answer", role: "assistant", text: answer, timestamp: null, tool: null, images: [] },
      ],
    } }));
    await page.goto(`${app.appUrl}/s/${shareId}/links`);
    await checkLinks(page.locator(".share-transcript"));
  } finally { await app.close(); }
});
