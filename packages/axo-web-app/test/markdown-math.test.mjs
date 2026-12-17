import assert from "node:assert/strict";
import { test } from "node:test";
import { hostId, listed, record, sid, startApp, startCloud } from "./fake-cloud.mjs";

test("web chat typesets completed math without changing the source or fetching embedded URLs", { timeout: 60_000 }, async () => {
  const session = sid(1);
  const stamp = Date.now();
  const line = (id, role, text) => record(id, { role, timestamp: stamp + id, content: [{ type: "text", text }] });
  const question = "Compare $x^2$ with the literal `$x^2$`. It costs $5 or $10.";
  const answer = [
    String.raw`Use \(\sqrt{x}\).`,
    String.raw`$$\frac{1}{2}$$`,
    String.raw`Invalid: $\noSuchCommand{x}$`,
    String.raw`$\includegraphics{https://example.invalid/chat.png}$`,
  ].join("\n\n");
  const cloud = await startCloud(new Map([[session, [line(1, "user", question), line(2, "assistant", answer)]]]), [listed(session, "Math", 2)]);
  let app;
  try {
    app = await startApp(cloud);
    const page = await app.browser.newPage();
    const outbound = [];
    await page.route("https://example.invalid/**", route => { outbound.push(route.request().url()); return route.abort(); });
    await page.goto(`${app.appUrl}/__tests__/chat/${hostId}/${session}`);
    await page.locator(".user-message math msup").waitFor({ state: "attached" });
    const reply = page.locator(".assistant-message").last();
    await reply.locator("math msqrt").waitFor({ state: "attached" });
    await reply.locator("math mfrac").waitFor({ state: "attached" });
    assert.equal(await page.locator(".user-message code").textContent(), "$x^2$");
    assert.match(await page.locator(".user-message").textContent(), /It costs \$5 or \$10\./);
    assert.ok((await reply.textContent()).includes(String.raw`$\noSuchCommand{x}$`));
    assert.equal(await reply.locator("img, a[href^='https://example.invalid']").count(), 0);
    assert.deepEqual(outbound, []);
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: app.appUrl });
    const copy = reply.getByRole("button", { name: "Copy response" });
    const actions = reply.locator(".message-actions");
    const userTime = page.locator(".user-message .message-time");
    const opacity = locator => locator.evaluate(el => getComputedStyle(el).opacity);
    const before = await reply.boundingBox();
    await page.locator(".user-bubble").hover();
    assert.equal(await opacity(userTime), "1");
    assert.equal(await opacity(actions), "0");
    await reply.hover();
    assert.equal(await opacity(userTime), "0");
    assert.equal(await opacity(actions), "1");
    assert.deepEqual(await reply.boundingBox(), before);
    await page.mouse.move(0, 0);
    assert.equal(await opacity(actions), "0");
    await page.keyboard.press("Tab");
    await copy.focus();
    assert.equal(await opacity(actions), "1");
    await copy.click();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), answer);

    const streamed = String.raw`A streamed integral: $\int_0^1 x\,dx`;
    cloud.status(session, "working");
    const progress = text => cloud.progress(session, { message: { role: "assistant", timestamp: stamp + 100, content: [{ type: "text", text }] } });
    progress(streamed);
    await page.waitForFunction(source => [...document.querySelectorAll(".assistant-message")].some(el => el.textContent.includes(source)), streamed);
    progress(streamed + "$");
    await page.locator(".assistant-message math annotation").filter({ hasText: "\\int_0^1" }).waitFor({ state: "attached" });
  } finally {
    await app?.close();
    if (!app) { cloud.wss.close(); cloud.http.close(); }
  }
});
