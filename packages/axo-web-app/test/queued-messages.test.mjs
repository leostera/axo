import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { chromePath, hostId, listed, record, sid, startApp, startCloud } from "./fake-cloud.mjs";

const chat = sid(1);
const queuedRows = page => page.locator(".conversation-footer").getByTestId("pending-prompt");

async function assertQueue(page, expected) {
  const rows = queuedRows(page);
  assert.equal(await page.getByTestId("transcript").getByTestId("pending-prompt").count(), 0);
  assert.equal(await rows.count(), expected.length);
  const input = await page.getByRole("textbox", { name: "Message", exact: true }).boundingBox();
  for (const [index, text] of expected.entries()) {
    const row = rows.nth(index);
    assert.ok((await row.textContent()).includes(text), `Expected row ${index + 1} to contain ${text}`);
    const bounds = await row.boundingBox();
    assert.ok(bounds && bounds.y >= 0 && bounds.y + bounds.height <= input.y + 1, "Queue rows stay above the input");
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= page.viewportSize().width + 1, "Queue fits the viewport");
  }
}

for (const [name, viewport] of [
  ["desktop", { width: 1180, height: 900 }],
  ["phone", { width: 390, height: 844 }],
]) {
  test(`host queue stays above the input as output, receipts and cancellations arrive (${name})`, {
    skip: !existsSync(chromePath) && "Chrome/Chromium is required",
    timeout: 60_000,
  }, async () => {
    const history = Array.from({ length: 30 }, (_, i) => record(i + 1, {
      role: i % 2 ? "assistant" : "user",
      timestamp: 1_700_000_000_000 + i,
      content: [{ type: "text", text: `Earlier message ${i + 1}: checking the preview and its next step.` }],
    }));
    const cloud = await startCloud(new Map([[chat, history]]), [{ ...listed(chat, "Queue", history.length), status: "working" }]);
    let app;
    try {
      app = await startApp(cloud);
      const page = await app.browser.newPage({ viewport });
      const errors = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.goto(`${app.appUrl}/__tests__/chat/${hostId}/${chat}`, { waitUntil: "networkidle" });
      await page.getByText("Earlier message 30:", { exact: false }).waitFor();
      const queue = (commandId, text) => cloud.custom(chat, "axo.command.queued",
        { commandId, text, delivery: "followUp", attachments: [] });
      const first = "Then check the image.";
      const second = "Also check the recording.";
      const rows = queuedRows(page);
      queue("queue-first", first);
      await rows.first().waitFor();
      cloud.write(chat, { role: "assistant", timestamp: 1_700_000_001_000, content: [{ type: "text", text: "Output after the first queued prompt." }] });
      await page.getByText("Output after the first queued prompt.", { exact: true }).waitFor();
      queue("queue-second", second);
      await rows.nth(1).waitFor();
      cloud.write(chat, { role: "assistant", timestamp: 1_700_000_002_000, content: [
        { type: "text", text: "More output while both prompts wait." },
        { type: "toolCall", id: "queue-tool", name: "read", arguments: { path: "preview.ts" } },
      ] });
      await page.getByTestId("tool-card").waitFor();
      await assertQueue(page, [first, second]);
      assert.equal(await rows.getByRole("button", { name: /^(Steer|Delete|More actions)$/ }).count(), 0, "Host-accepted prompts are read-only");

      // Changing the viewport while following keeps the tail visible too.
      await page.setViewportSize({ ...viewport, height: viewport.height - 200 });
      await page.waitForFunction(() => {
        const element = document.querySelector('[data-testid="transcript"]');
        return element.scrollHeight - element.clientHeight - element.scrollTop < 1;
      });
      await assertQueue(page, [first, second]);
      await page.setViewportSize(viewport);

      // A fixed queue tail must not hide the new-output indicator from a reader in history.
      await page.getByTestId("transcript").evaluate(element => { element.scrollTop = 50; });
      await page.getByRole("button", { name: "Jump to latest", exact: true }).waitFor().catch(async error => {
        const state = await page.getByTestId("transcript").evaluate(element => ({
          top: element.scrollTop, height: element.clientHeight, content: element.scrollHeight,
          jump: document.querySelector(".jump-button")?.outerHTML,
        }));
        throw new Error(`${error.message}; scroll: ${JSON.stringify(state)}; errors: ${JSON.stringify(errors)}`);
      });
      cloud.write(chat, { role: "assistant", timestamp: 1_700_000_003_000, content: [{ type: "text", text: "New output above the waiting queue." }] });
      await page.getByRole("button", { name: "Jump to new message", exact: true }).waitFor();
      await assertQueue(page, [first, second]);
      await page.getByRole("button", { name: "Jump to new message", exact: true }).click();
      await page.getByText("New output above the waiting queue.", { exact: true }).waitFor();
      const output = process.env.TEST_UNDECLARED_OUTPUTS_DIR;
      if (output) await page.screenshot({ path: resolve(output, `web-queue-tail-${name}.png`) });

      // Once picked up, the real user message occupies its normal place; only the other stays queued.
      cloud.custom(chat, "axo.command", { commandId: "queue-first" });
      cloud.write(chat, { role: "user", content: [{ type: "text", text: first }] });
      cloud.write(chat, { role: "assistant", timestamp: 1_700_000_004_000, content: [{ type: "text", text: "The image is checked." }] });
      await page.getByText("The image is checked.", { exact: true }).waitFor();
      await page.getByTestId("transcript").getByText(first, { exact: true }).waitFor();
      await assertQueue(page, [second]);
      await page.reload({ waitUntil: "networkidle" });
      await rows.first().waitFor();
      await assertQueue(page, [second]);
      cloud.custom(chat, "axo.command.cancelled", { commandId: "queue-second" });
      await rows.first().waitFor({ state: "detached" });
      assert.equal(await page.getByTestId("transcript").getByText(second, { exact: true }).count(), 0);
      assert.deepEqual(errors, []);
      assert.equal(cloud.prompts.length, 0, "Rendering/reordering must never send a prompt");
    } finally {
      if (app) await app.close();
      else { cloud.wss.close(); cloud.http.close(); }
    }
  });

  test(`Axo follow-ups can be edited, deleted and steered before delivery (${name})`, {
    skip: !existsSync(chromePath) && "Chrome/Chromium is required",
    timeout: 60_000,
  }, async t => {
    const history = [record(1, { role: "user", content: [{ type: "text", text: "Run the replay." }] })];
    const cloud = await startCloud(new Map([[chat, history]]), [{ ...listed(chat, "Queue", history.length), status: "working" }]);
    let app;
    try {
      app = await startApp(cloud);
      const page = await app.browser.newPage({ viewport });
      const errors = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.goto(`${app.appUrl}/__tests__/chat/${hostId}/${chat}`, { waitUntil: "networkidle" });
      const working = page.getByTestId("agent-activity");
      await working.waitFor();
      const input = page.getByRole("textbox", { name: "Message", exact: true });
      const rows = queuedRows(page);
      const row = text => rows.filter({ hasText: text });
      const action = (text, name) => row(text).getByRole("button", { name, exact: true });
      const followUp = async text => {
        await input.fill(text);
        if (name === "desktop") {
          await input.press("Alt+Enter");
        } else {
          await page.getByRole("button", { name: "Send", exact: true }).click({ button: "right" });
          const sendAs = page.getByRole("menu", { name: "Send as" });
          assert.equal(await sendAs.getByRole("menuitem", { name: /Steer/ }).locator('svg[data-icon="steer"]').count(), 1);
          assert.equal(await sendAs.getByRole("menuitem", { name: /Follow up/ }).locator('svg[data-icon="queued"]').count(), 1);
          await sendAs.getByRole("menuitem", { name: /Follow up/ }).click();
        }
        await row(text).waitFor();
        assert.equal(await input.inputValue(), "");
      };
      const editor = page.getByRole("textbox", { name: "Edit queued message", exact: true });
      const beginEdit = async text => {
        await action(text, "More actions").click();
        const edit = page.getByRole("menuitem", { name: "Edit message", exact: true });
        if (output) {
          await edit.waitFor();
          await page.waitForTimeout(200); // Let the menu finish opening for the screenshot.
          await page.screenshot({ path: resolve(output, `web-queue-menu-${name}.png`) });
        }
        await edit.click();
        assert.equal(await editor.inputValue(), text);
      };
      const first = "Compare the baseline.";
      const second = "Check the seed.";
      const edited = "Check seed 42 on both runtimes.";
      const draft = "Keep this draft separate.";
      await followUp(first);
      await followUp(second);
      await assertQueue(page, [first, second]);
      await input.fill(draft);
      const output = process.env.TEST_UNDECLARED_OUTPUTS_DIR;
      if (output) await page.screenshot({ path: resolve(output, `web-queue-actions-${name}.png`) });
      await beginEdit(second);
      await editor.fill("Discard this change.");
      await page.getByRole("button", { name: "Cancel", exact: true }).click();
      await editor.waitFor({ state: "detached" });
      await assertQueue(page, [first, second]);
      assert.equal(await input.inputValue(), draft);
      await beginEdit(second);
      await editor.fill(edited);
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await row(edited).waitFor();
      await assertQueue(page, [first, edited]);
      assert.equal(await input.inputValue(), draft);
      assert.equal(cloud.prompts.length, 0, "Editing a follow-up must not deliver it");

      await page.reload({ waitUntil: "networkidle" });
      await working.waitFor();
      await row(edited).waitFor();
      await assertQueue(page, [first, edited]);
      await action(first, "Delete").click();
      await row(first).waitFor({ state: "detached" });
      await assertQueue(page, [edited]);
      const last = "Report the result.";
      await followUp(last);
      assert.equal(cloud.prompts.length, 0, "Restoring or deleting queued messages must not send them");

      await input.fill(draft);
      await action(edited, "Steer").click();
      await t.waitFor(() => assert.equal(cloud.prompts.length, 1));
      const steer = cloud.prompts[0];
      assert.deepEqual([steer.sessionId, steer.text, steer.delivery], [chat, edited, "steer"]);
      cloud.custom(chat, "axo.command", { commandId: steer.commandId });
      cloud.write(chat, { role: "user", content: [{ type: "text", text: edited }] });
      await row(edited).waitFor({ state: "detached" });
      await assertQueue(page, [last]);
      assert.equal(await input.inputValue(), draft);

      let final = last;
      if (name === "desktop") {
        // The agent can finish while the user is typing. Wait for Save before sending the edit.
        await beginEdit(last);
        final = "Report both traces.";
        await editor.fill(final);
        cloud.status(chat, "ready");
        await working.waitFor({ state: "detached" });
        assert.equal(cloud.prompts.length, 1);
        assert.equal(await editor.inputValue(), final);
        await page.getByRole("button", { name: "Save", exact: true }).click();
      } else {
        cloud.status(chat, "ready");
      }
      await t.waitFor(() => assert.equal(cloud.prompts.length, 2));
      const sent = cloud.prompts[1];
      assert.deepEqual([sent.sessionId, sent.text, sent.delivery], [chat, final, undefined], "Follow up uses the default delivery on the wire");
      assert.notEqual(sent.commandId, steer.commandId);
      assert.equal(await input.inputValue(), draft);
      cloud.custom(chat, "axo.command", { commandId: sent.commandId });
      cloud.write(chat, { role: "user", content: [{ type: "text", text: final }] });
      cloud.status(chat, "ready");
      await page.getByTestId("pending-prompt").first().waitFor({ state: "detached" });
      await page.reload({ waitUntil: "networkidle" });
      await input.waitFor();
      await assertQueue(page, []);
      assert.equal(cloud.prompts.length, 2, "A subsequent ready status or reload must not resend a follow-up");
      assert.deepEqual(errors, []);
    } finally {
      if (app) await app.close();
      else { cloud.wss.close(); cloud.http.close(); }
    }
  });
}

test("two tabs share edits and deliver a default follow-up exactly once", {
  skip: !existsSync(chromePath) && "Chrome/Chromium is required",
  timeout: 60_000,
}, async t => {
  const history = [record(1, { role: "user", content: [{ type: "text", text: "Run the replay." }] })];
  const cloud = await startCloud(new Map([[chat, history]]), [{ ...listed(chat, "Queue", history.length), status: "working" }]);
  let app;
  try {
    app = await startApp(cloud);
    const context = await app.browser.newContext();
    const sender = await context.newPage();
    const reviewer = await context.newPage();
    const tabs = [sender, reviewer];
    const errors = [];
    for (const page of tabs) {
      page.on("pageerror", error => errors.push(error.message));
      await page.goto(`${app.appUrl}/__tests__/chat/${hostId}/${chat}`, { waitUntil: "networkidle" });
      await page.getByTestId("agent-activity").waitFor();
    }

    await sender.bringToFront();
    const input = sender.getByRole("textbox", { name: "Message", exact: true });
    const original = "Compare the traces.";
    await input.fill(original);
    await sender.getByRole("button", { name: "Send", exact: true }).hover();
    await sender.mouse.down();
    const enable = sender.getByRole("menuitemcheckbox", { name: /Turn on queuing/ });
    await enable.waitFor();
    await sender.mouse.up();
    await enable.click();
    assert.equal(await input.inputValue(), original);
    await input.press("Enter");
    for (const tab of tabs) await queuedRows(tab).filter({ hasText: original }).waitFor();
    await assertQueue(sender, [original]);
    assert.equal(cloud.prompts.length, 0, "Enter queues by default while working");

    await reviewer.bringToFront();
    await queuedRows(reviewer).getByRole("button", { name: "More actions" }).click();
    await reviewer.getByRole("menuitem", { name: "Edit message" }).click();
    const revised = "Compare both traces with seed 42.";
    await reviewer.getByRole("textbox", { name: "Edit queued message" }).fill(revised);
    await reviewer.getByRole("button", { name: "Save", exact: true }).click();
    for (const page of tabs) {
      await queuedRows(page).filter({ hasText: revised }).getByRole("button", { name: "Steer" }).waitFor();
      await assertQueue(page, [revised]);
    }
    assert.equal(cloud.prompts.length, 0);

    // Both tabs observe delivery. Neither tab should send a duplicate prompt.
    cloud.status(chat, "ready");
    await t.waitFor(() => assert.equal(cloud.prompts.length, 1));
    const sent = cloud.prompts[0];
    assert.deepEqual([sent.sessionId, sent.text, sent.delivery], [chat, revised, undefined]);
    cloud.custom(chat, "axo.command", { commandId: sent.commandId });
    cloud.write(chat, { role: "user", content: [{ type: "text", text: revised }] });
    for (const page of tabs) {
      await page.getByTestId("transcript").getByText(revised, { exact: true }).waitFor();
      await page.getByTestId("pending-prompt").first().waitFor({ state: "detached" });
    }
    await Promise.all(tabs.map(page => page.reload({ waitUntil: "networkidle" })));
    for (const page of tabs) {
      await page.getByTestId("transcript").getByText(revised, { exact: true }).waitFor();
      await assertQueue(page, []);
    }
    assert.equal(cloud.prompts.length, 1, "Neither tab may resend the edited follow-up after reload");
    assert.deepEqual(errors, []);
  } finally {
    if (app) await app.close();
    else { cloud.wss.close(); cloud.http.close(); }
  }
});

test("Axo remembers a steer across a lost acknowledgement and delivers a follow-up after the tab closes", {
  skip: !existsSync(chromePath) && "Chrome/Chromium is required",
  timeout: 60_000,
}, async t => {
  const cloud = await startCloud(new Map([[chat, []]]), [{ ...listed(chat, "Queue", 0), status: "working" }]);
  let app;
  try {
    app = await startApp(cloud);
    const page = await app.browser.newPage();
    await page.goto(app.appUrl + "/__tests__/chat/" + hostId + "/" + chat, { waitUntil: "networkidle" });
    const input = page.getByRole("textbox", { name: "Message", exact: true });
    const text = "Keep the seed.";
    await input.fill(text);
    await input.press("Alt+Enter");
    cloud.skipNextPromptReply();
    await queuedRows(page).getByRole("button", { name: "Steer" }).click();
    await t.waitFor(() => assert.equal(cloud.prompts.length, 1));
    const steer = cloud.prompts[0];
    assert.deepEqual([steer.sessionId, steer.text, steer.delivery], [chat, text, "steer"]);
    // Axo accepted the steer but never replied to this tab. The host has no transcript receipt yet.
    await page.reload({ waitUntil: "networkidle" });
    await page.getByTestId("agent-activity").waitFor();
    await assertQueue(page, []);
    assert.equal(cloud.prompts.length, 1, "Reload must not replay an accepted steer");
    cloud.custom(chat, "axo.command", { commandId: steer.commandId });
    cloud.write(chat, { role: "user", content: [{ type: "text", text }] });
    await page.getByTestId("transcript").getByText(text, { exact: true }).waitFor();

    const next = "Save the traces.";
    await input.fill(next);
    await input.press("Alt+Enter");
    await queuedRows(page).filter({ hasText: next }).waitFor();
    await page.close();
    assert.equal(cloud.prompts.length, 1);
    cloud.status(chat, "ready");
    assert.deepEqual(cloud.prompts.map(prompt => prompt.text), [text, next]);
    assert.notEqual(cloud.prompts[1].commandId, steer.commandId);
  } finally {
    if (app) await app.close();
    else { cloud.wss.close(); cloud.http.close(); }
  }
});

test("reorder queued messages by mouse and touch drag without disturbing a draft", {
  skip: !existsSync(chromePath) && "Chrome/Chromium is required",
  timeout: 60_000,
}, async t => {
  const cloud = await startCloud(new Map([[chat, []]]), [{ ...listed(chat, "Queue", 0), status: "working" }]);
  let app;
  try {
    app = await startApp(cloud);
    const page = await app.browser.newPage();
    await page.goto(app.appUrl + "/__tests__/chat/" + hostId + "/" + chat, { waitUntil: "networkidle" });
    await page.getByTestId("agent-activity").waitFor();
    const input = page.getByRole("textbox", { name: "Message", exact: true });
    const rows = queuedRows(page);
    const row = text => rows.filter({ hasText: text });
    const menu = text => row(text).getByRole("button", { name: "More actions" }).click();
    const order = values => t.waitFor(async () => assert.deepEqual(await rows.locator(".queue-text").allTextContents(), values));
    const first = "Run the replay.", second = "Compare the traces.", third = "Record the seed.";
    for (const text of [first, second, third]) {
      await input.fill(text);
      await input.press("Alt+Enter");
      await row(text).waitFor();
    }
    await input.fill("Keep this draft.");
    await row(first).locator(".queue-symbol").dragTo(row(third).locator(".queue-symbol"));
    await order([second, third, first]);
    await row(third).locator(".queue-symbol").dragTo(row(second).locator(".queue-symbol"));
    await order([third, second, first]);

    await page.setViewportSize({ width: 390, height: 844 });
    await menu(second);
    await page.getByRole("menuitem", { name: "Edit message" }).waitFor();
    assert.equal(await page.getByRole("menuitem", { name: /^Move (up|down)$/ }).count(), 0);
    await page.keyboard.press("Escape");

    const touch = await page.context().newCDPSession(page);
    await touch.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
    const handle = async text => {
      const box = await row(text).locator(".queue-symbol").boundingBox();
      assert.ok(box);
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    };
    await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [await handle(third)] });
    await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [await handle(first)] });
    await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await touch.detach();
    await order([second, first, third]);
    assert.equal(await input.inputValue(), "Keep this draft.");
    assert.equal(cloud.prompts.length, 0);
    await page.reload({ waitUntil: "networkidle" });
    await order([second, first, third]);
    assert.equal(cloud.prompts.length, 0);
  } finally {
    if (app) await app.close();
    else { cloud.wss.close(); cloud.http.close(); }
  }
});
