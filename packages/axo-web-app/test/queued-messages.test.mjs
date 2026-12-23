import assert from "node:assert/strict";
import { existsSync, mkdirSync } from "node:fs";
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

test("queued machine/event prompts render as semantic category-tinted pills while human queued rows stay plain", {
  skip: !existsSync(chromePath) && "Chrome/Chromium is required",
  timeout: 90_000,
}, async () => {
  const history = [
    record(1, { role: "user", timestamp: 1_735_000_000_000, content: [{ type: "text", text: "Keep an eye on Clankmail and the workers while tests run." }] }),
    record(2, { role: "assistant", timestamp: 1_735_000_001_000, content: [{ type: "text", text: "Running the full validation suite now — any incoming wakeups will queue cleanly below." }] }),
  ];
  const cloud = await startCloud(new Map([[chat, history]]), [{ ...listed(chat, "Pretty queue events", history.length), status: "working" }]);
  const shots = process.env.AXO_WEB_SHOTS;
  if (shots) mkdirSync(shots, { recursive: true });
  let app;
  try {
    app = await startApp(cloud);
    const page = await app.browser.newPage({ viewport: { width: 1280, height: 860 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`${app.appUrl}/__tests__/chat/${hostId}/${chat}`, { waitUntil: "networkidle" });
    await page.getByTestId("agent-activity").waitFor();

    const clankmailText = [
      "[From a local program]",
      "",
      "[mcpfs event: upstream.event (clankmail)]",
      "id=evt_q_clank_1 | sub=sub_evt_clank1 | cursor=seq:88 | label=inbox watcher | eventType=mail.received | timestamp=2026-12-23T03:10:00.000Z",
      "```json",
      JSON.stringify({
        server: "clankmail",
        eventType: "mail.received",
        deliveryId: "evt_q_clank_1",
        payload: { address: "leo@clank.im", count: 1 },
      }, null, 2),
      "```",
    ].join("\n");

    const supervisionText = [
      "[Supervision: completed] 🧪 API Tests (macbook:sess-123) — supervision sup_abc123",
      "Final message: All 42 tests passed.",
      'Use agents_history(agentId: "macbook:sess-123") if you need full output.',
    ].join("\n");

    // 1. Host-accepted raw `[mcpfs event: upstream.event (clankmail)]` prompt.
    cloud.custom(chat, "axo.command.queued", {
      commandId: "q-clankmail",
      delivery: "followUp",
      text: clankmailText,
      attachments: [],
    });

    // 2. Host-accepted clean-prose prompt with structured `axoOrigin` (e.g. Axo Cloud `agents_prompt`).
    cloud.custom(chat, "axo.command.queued", {
      commandId: "q-coord-host",
      delivery: "followUp",
      text: "Share the green commit SHA once checks finish.",
      attachments: [],
      axoOrigin: {
        kind: "agent",
        sender: { id: "cloudflare_macbook_pro:9de4ba07-c886-45d8-b515-2daae7f5a293", name: "Axo Coordinator", emoji: "🧭" },
      },
    });

    // 3. Host-accepted `[Supervision: completed]` prompt.
    cloud.custom(chat, "axo.command.queued", {
      commandId: "q-supervision",
      delivery: "followUp",
      text: supervisionText,
      attachments: [],
    });

    // 4. Held `QueueItem` with structured `origin` (account-side follow-up queue).
    cloud.enqueueFollowUp(chat, {
      id: "44444444-4444-4444-8444-444444444444",
      text: "Verify mobile queue layout too.",
      origin: {
        kind: "agent",
        sender: { id: "axo_cloud:coord-2", name: "Axo Coordinator", emoji: "🧭" },
      },
    });

    // 5. Ordinary human-typed queued follow-up (via composer Alt+Enter).
    const input = page.getByRole("textbox", { name: "Message", exact: true });
    const humanText = "Also check the build artifact size.";
    await input.fill(humanText);
    await input.press("Alt+Enter");

    const rows = queuedRows(page);
    await rows.nth(4).waitFor();
    assert.equal(await rows.count(), 5);

    // Zero raw `[mcpfs event:` / `id=evt_` / `[Supervision:` / `[From a local program]` leaked in visible queue text!
    const shelfText = await page.locator(".queue-shelf").innerText();
    for (const forbidden of ["[mcpfs event:", "id=evt_", "[Supervision:", "[From a local program]", '"deliveryId"']) {
      assert.ok(!shelfText.includes(forbidden), `Queue shelf leaked raw event markup (${forbidden}): ${shelfText}`);
    }

    // Verify all 4 event rows render semantic icons, titles, details, and category/tone classes.
    const eventBadges = page.locator(".queue-shelf").getByTestId("queue-event");
    assert.equal(await eventBadges.count(), 4);

    const expectedEvents = [
      { kind: "mcpfs", category: "mail", tone: "neutral", icon: "mail", title: "Clankmail: You got mail!", detail: "leo@clank.im" },
      { kind: "localProgram", category: "agent", tone: "neutral", icon: "arrowLeft", title: "Message from 🧭 Axo Coordinator", detail: "Share the green commit SHA once checks finish." },
      { kind: "supervision", category: "supervision", tone: "success", icon: "check", title: "🧪 API Tests finished", detail: "All 42 tests passed." },
      { kind: "localProgram", category: "agent", tone: "neutral", icon: "arrowLeft", title: "Message from 🧭 Axo Coordinator", detail: "Verify mobile queue layout too." },
    ];
    for (const [index, want] of expectedEvents.entries()) {
      const badge = eventBadges.nth(index);
      assert.equal(await badge.getAttribute("data-event-kind"), want.kind);
      assert.equal(await badge.getAttribute("data-event-category"), want.category);
      assert.equal(await badge.getAttribute("data-event-tone"), want.tone);
      assert.equal(await badge.locator(".queue-event-icon > svg.icon").getAttribute("data-icon"), want.icon);
      assert.equal(await badge.getByTestId("queue-event-title").innerText(), want.title);
      assert.equal(await badge.getByTestId("queue-event-detail").innerText(), want.detail);
    }

    // Ordinary human row keeps `.queue-text` and full edit/delete behavior untouched!
    const humanRow = rows.nth(4);
    assert.equal(await humanRow.locator(".queue-text").innerText(), humanText);
    assert.equal(await humanRow.getByTestId("queue-event").count(), 0);
    assert.equal(await humanRow.getByRole("button", { name: "Delete", exact: true }).count(), 1);
    assert.equal(await humanRow.getByRole("button", { name: "More actions", exact: true }).count(), 1);

    // Capture desktop (1280x860) and mobile (390x844) screenshots in light & dark mode + assert zero overflow.
    for (const [label, viewport] of [
      ["desktop-1280x860", { width: 1280, height: 860 }],
      ["mobile-390x844", { width: 390, height: 844 }],
    ]) {
      await page.setViewportSize(viewport);
      await page.waitForFunction(wide => document.querySelector(".stack")?.classList.contains("wide") === wide, viewport.width >= 900);
      if (shots) {
        for (const mode of ["light", "dark"]) {
          await page.evaluate(appearance => document.documentElement.setAttribute("data-appearance", appearance), mode);
          await page.screenshot({ path: resolve(shots, `pretty-queue-${label}-${mode}.png`) });
        }
        await page.evaluate(() => document.documentElement.removeAttribute("data-appearance"));
      }
      const layout = await page.evaluate(() => {
        const shelf = document.querySelector(".queue-shelf");
        const shelfRect = shelf.getBoundingClientRect();
        const overflow = [...document.querySelectorAll(".queue-row, .queue-event, .queue-event-header")]
          .filter(el => el.scrollWidth > el.clientWidth + 1)
          .map(el => ({ class: el.className, scroll: el.scrollWidth, client: el.clientWidth }));
        const outOfBounds = [...document.querySelectorAll(".queue-row")].filter(row => {
          const r = row.getBoundingClientRect();
          return r.left < shelfRect.left - 1 || r.right > shelfRect.right + 1;
        }).length;
        return {
          overflow,
          outOfBounds,
          pageFits: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
        };
      });
      assert.deepEqual(layout.overflow, [], `${label}: ${JSON.stringify(layout)}`);
      assert.equal(layout.outOfBounds, 0, `${label}: rows must stay within queue shelf`);
      assert.equal(layout.pageFits, true, `${label}: page must not overflow horizontally`);
    }

    // Expanding a queued event reveals clean prose / metadata without raw `[mcpfs event:` brackets.
    await page.setViewportSize({ width: 1280, height: 860 });
    await eventBadges.nth(0).click();
    const mailExpanded = await eventBadges.nth(0).getByTestId("queue-event-expanded").innerText();
    assert.ok(mailExpanded.includes("clankmail") && mailExpanded.includes("mail.received"));
    assert.ok(!mailExpanded.includes("[mcpfs event:"));
    await eventBadges.nth(1).click();
    assert.equal(
      await eventBadges.nth(1).getByTestId("queue-event-expanded").innerText(),
      "Share the green commit SHA once checks finish.",
    );

    // Editing and deleting the human queued message still work identically.
    await humanRow.getByRole("button", { name: "More actions", exact: true }).click();
    await page.getByRole("menuitem", { name: "Edit message", exact: true }).click();
    const editor = page.getByRole("textbox", { name: "Edit queued message", exact: true });
    await editor.fill("Check both desktop and mobile bundle sizes.");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page.locator(".queue-text").filter({ hasText: "Check both desktop and mobile bundle sizes." }).waitFor();
    await humanRow.getByRole("button", { name: "Delete", exact: true }).click();
    await page.locator(".queue-text").filter({ hasText: "Check both desktop and mobile bundle sizes." }).waitFor({ state: "detached" });
    assert.equal(await rows.count(), 4);

    assert.deepEqual(errors, []);
  } finally {
    if (app) await app.close();
    else { cloud.wss.close(); cloud.http.close(); }
  }
});
