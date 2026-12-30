import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { chromePath, hostId, listed, record, sid, startApp, startCloud } from "./fake-cloud.mjs";

for (const [name, viewport] of [
  ["desktop", { width: 1180, height: 900 }],
  ["phone", { width: 390, height: 844 }],
]) test(`Jump skips 200 replies and fetches the unseen tail without animations (${name})`, {
  skip: !existsSync(chromePath) && "Chrome/Chromium required", timeout: 60_000,
}, async () => {
  const chat = sid(1);
  const history = Array.from({ length: 30 }, (_, i) => record(i + 1, { role: "user", content: `History ${i + 1}` }));
  const cloud = await startCloud(new Map([[chat, history]]), [listed(chat, "Jump", history.length)]);
  let app;
  try {
    app = await startApp(cloud);
    const page = await app.browser.newPage({ viewport });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`${app.appUrl}/__tests__/chat/${hostId}/${chat}`, { waitUntil: "networkidle" });
    await page.getByText("History 30", { exact: true }).waitFor();
    await page.getByTestId("transcript").evaluate(element => { element.scrollTop = 50; });
    for (let i = 0; i < 200; i++) cloud.write(chat, {
      role: "assistant", timestamp: 1_700_000_001_000 + i,
      content: [{ type: "text", text: `Backlog ${i}: ${"a reply waiting to be revealed ".repeat(60)}` }],
    });
    cloud.write(chat, { role: "user", content: "The local tail before fetching" });
    await page.getByRole("button", { name: "Jump to new message", exact: true }).waitFor();
    await page.waitForFunction(() => document.querySelector(".word-in"));
    cloud.pause();
    // Only a new read can discover these: they have not been broadcast to the browser.
    for (let i = 0; i < 10; i++) history.push(record(history.length + 1, {
      role: "assistant", timestamp: 1_700_000_002_000 + i,
      content: [{ type: "text", text: i === 9 ? "The fetched newest message" : `Unseen reply ${i}` }],
    }));
    const opened = once(cloud.http, "session-open");
    await page.getByRole("button", { name: "Jump to new message", exact: true }).click();
    const [request] = await opened;
    assert.equal(request.sessionId, chat);
    assert.ok(request.have, "fetch from the held cursor instead of discarding loaded history");
    // Even with the read deliberately blocked, local presentation must finish immediately.
    await page.getByText("The local tail before fetching", { exact: true }).waitFor();
    assert.equal(await page.locator(".word-in, .message-enter").count(), 0);
    cloud.resume();
    await page.getByText("The fetched newest message", { exact: true }).waitFor();
    cloud.progress(chat, { message: {
      role: "assistant", timestamp: 1_700_000_003_000,
      content: [{ type: "text", text: "New live words are fully visible too" }],
    } });
    await page.getByText("New live words are fully visible too", { exact: true }).waitFor();
    await page.waitForFunction(() => {
      const element = document.querySelector("[data-testid=transcript]");
      return element && element.scrollHeight - element.clientHeight - element.scrollTop < 2;
    });
    assert.equal(await page.locator(".word-in, .message-enter").count(), 0);
    assert.equal(cloud.prompts.length, 0);
    assert.deepEqual(errors, []);
  } finally {
    if (app) await app.close(); else { cloud.wss.close(); cloud.http.close(); }
  }
});

test("sending a message while scrolled up (with or without reveal backlog) pins to bottom and clears Jump button; manual scroll-up during streaming stays put", {
  skip: !existsSync(chromePath) && "Chrome/Chromium required", timeout: 60_000,
}, async () => {
  const chat = sid(2);
  const history = Array.from({ length: 30 }, (_, i) => record(
    i + 1,
    i % 2 === 0
      ? { role: "user", content: [{ type: "text", text: `History question ${i + 1}` }] }
      : { role: "assistant", timestamp: 1_700_000_000_000 + i, content: [{ type: "text", text: `History answer ${i + 1}: ${"details ".repeat(25)}` }] },
  ));
  const cloud = await startCloud(new Map([[chat, history]]), [listed(chat, "Send autoscroll", history.length)]);
  let app;
  try {
    app = await startApp(cloud);
    const page = await app.browser.newPage({ viewport: { width: 1180, height: 760 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`${app.appUrl}/__tests__/chat/${hostId}/${chat}`, { waitUntil: "networkidle" });
    await page.getByText("History answer 30:", { exact: false }).waitFor();

    const transcript = page.getByTestId("transcript");
    const textarea = page.getByRole("textbox", { name: "Message" });
    const waitPinned = () => page.waitForFunction(() => {
      const el = document.querySelector("[data-testid=transcript]");
      return el && el.scrollHeight - el.clientHeight - el.scrollTop < 2;
    }, null, { timeout: 5_000 });

    // 1. User scrolls up manually -> Jump button appears -> sends message -> scrolls to bottom & hides Jump button.
    const box = await transcript.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, -700);
    await page.getByRole("button", { name: "Jump to latest", exact: true }).waitFor();

    await textarea.fill("First sent while scrolled up");
    await textarea.press("Enter");
    await page.getByText("First sent while scrolled up", { exact: true }).waitFor();
    await waitPinned();
    assert.equal(await page.locator(".jump-button").count(), 0, "Jump button must clear on send");

    // Server echoes the user message with matching commandId -> stays pinned and visible.
    const firstPrompt = cloud.prompts.at(-1);
    cloud.write(chat, { role: "user", id: firstPrompt.commandId, content: [{ type: "text", text: firstPrompt.text }] });
    await waitPinned();
    assert.equal(await page.locator(".jump-button").count(), 0);
    const firstBubbleVisible = await page.getByText("First sent while scrolled up", { exact: true }).evaluate(el => {
      const rect = el.getBoundingClientRect();
      const footer = document.querySelector(".conversation-footer").getBoundingClientRect();
      return rect.top >= 0 && rect.bottom <= footer.bottom;
    });
    assert.equal(firstBubbleVisible, true, "Newly sent message must be scrolled into view");

    // 2. User scrolls up while a multi-message reveal backlog is active -> sends message -> flushes backlog, scrolls to bottom, hides Jump button.
    await page.mouse.wheel(0, -700);
    await page.getByRole("button", { name: "Jump to latest", exact: true }).waitFor();
    for (let i = 0; i < 4; i++) {
      cloud.write(chat, {
        role: "assistant",
        timestamp: 1_700_000_010_000 + i,
        content: [{ type: "text", text: `Backlog reply ${i}: ${"streaming text ".repeat(50)}` }],
      });
    }
    await page.getByRole("button", { name: "Jump to new message", exact: true }).waitFor();

    await textarea.fill("Urgent message over backlog");
    await page.locator(".send-button").click();
    await page.getByText("Urgent message over backlog", { exact: true }).waitFor();
    await waitPinned();
    assert.equal(await page.locator(".jump-button").count(), 0, "Backlog Jump button must clear on send");
    const secondPrompt = cloud.prompts.at(-1);
    cloud.write(chat, { role: "user", id: secondPrompt.commandId, content: [{ type: "text", text: secondPrompt.text }] });
    await waitPinned();
    assert.equal(await page.locator(".jump-button").count(), 0);

    // 3. Viewport growth clamp + concurrent tall message (e.g. mobile keyboard dismiss on send) stays pinned with no Jump button.
    await page.setViewportSize({ width: 1180, height: 500 });
    await waitPinned();
    await page.setViewportSize({ width: 1180, height: 760 });
    cloud.write(chat, { role: "user", content: [{ type: "text", text: "Tall follow-up\n".repeat(16) }] });
    await page.getByText("Tall follow-up", { exact: false }).first().waitFor();
    await waitPinned();
    assert.equal(await page.locator(".jump-button").count(), 0, "Viewport clamp + new message must not false-detach");

    // 4. Existing behavior preserved: scrolling up during streaming stays put and shows "Jump to new message".
    const box4 = await transcript.boundingBox();
    await page.mouse.move(box4.x + box4.width / 2, box4.y + box4.height / 2);
    await page.mouse.wheel(0, -600);
    await page.getByRole("button", { name: "Jump to latest", exact: true }).waitFor();
    const pausedTop = await transcript.evaluate(el => el.scrollTop);
    cloud.status(chat, "working");
    cloud.progress(chat, {
      message: { role: "assistant", timestamp: 1_700_000_050_000, content: [{ type: "text", text: "Live streamed reply while reading history ".repeat(25) }] },
    });
    await page.getByRole("button", { name: "Jump to new message", exact: true }).waitFor();
    const afterStreamTop = await transcript.evaluate(el => el.scrollTop);
    assert.ok(Math.abs(afterStreamTop - pausedTop) < 5, `scroll position stayed put during streaming (${pausedTop} -> ${afterStreamTop})`);

    assert.deepEqual(errors, []);
  } finally {
    if (app) await app.close(); else { cloud.wss.close(); cloud.http.close(); }
  }
});
