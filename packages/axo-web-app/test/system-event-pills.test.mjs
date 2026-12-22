// Browser verification for quiet collapsible event & coordination pills at desktop and mobile widths.
// AXO_WEB_SHOTS=<dir> captures desktop (1280x860) and mobile (390x844) screenshots for visual review.
import assert from "node:assert/strict";
import { existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { chromePath, hostId, listed, record, sid, startApp, startCloud } from "./fake-cloud.mjs";

const chat = sid(7);

function mcpfsMailPrompt(id, cursor, address, count) {
  return [
    "[From a local program]",
    "",
    "[mcpfs event: upstream.event (clankmail)]",
    `id=${id} | sub=sub_evt_clank1 | cursor=${cursor} | label=inbox watcher | eventType=mail.received | timestamp=2026-12-22T20:15:00.000Z`,
    "```json",
    JSON.stringify({
      server: "clankmail",
      eventType: "mail.received",
      deliveryId: id,
      payload: {
        address,
        count,
      },
    }, null, 2),
    "```",
  ].join("\n");
}

function mcpfsServerChangedPrompt() {
  return [
    "[mcpfs event: server.changed (linear)]",
    "id=evt_srv_1 | sub=sub_evt_lin1 | cursor=seq:44 | timestamp=2026-12-22T20:16:00.000Z",
    "```json",
    JSON.stringify({
      name: "linear",
      payload: {
        effect: "synced",
      },
    }, null, 2),
    "```",
  ].join("\n");
}

function transcript() {
  const messages = [
    { role: "user", timestamp: 1_735_000_000_000, content: [{ type: "text", text: "Keep an eye on clankmail and the workers while I grab coffee." }] },
    { role: "assistant", timestamp: 1_735_000_001_000, content: [{ type: "text", text: "Subscribed to `clankmail` and watching the active workers." }] },
    { role: "user", timestamp: 1_735_000_010_000, content: [{ type: "text", text: mcpfsMailPrompt("evt_o-1001", "seq:41", "leo@clank.im", 1) }] },
    { role: "user", timestamp: 1_735_000_011_000, content: [{ type: "text", text: mcpfsMailPrompt("evt_o-1002", "seq:42", "leo@clank.im", 2) }] },
    { role: "user", timestamp: 1_735_000_012_000, content: [{ type: "text", text: mcpfsServerChangedPrompt() }] },
    { role: "assistant", timestamp: 1_735_000_015_000, content: [{ type: "text", text: "Checked the inbox — two new messages from CI, both green." }] },
    { role: "user", timestamp: 1_735_000_020_000, content: [{ type: "text", text: [
      "[Supervision: completed] 🧪 API Tests (macbook:sess-123) — supervision sup_abc123",
      "Final message: All 42 tests passed.",
      'Use agents_history(agentId: "macbook:sess-123") if you need full output.',
    ].join("\n") }] },
    { role: "user", timestamp: 1_735_000_021_000, content: [{ type: "text", text: [
      "[From a local program]",
      "",
      "[Supervision: blocked] 🚀 Deploy Worker (macbook:sess-456) — supervision sup_def456",
      "Waiting on confirmation (Deploy): Proceed with rollout? [elicitation elic_1]",
      'Use agents_get(agentId: "macbook:sess-456") or agents_history(agentId: "macbook:sess-456") to inspect.',
    ].join("\n") }] },
    { role: "user", timestamp: 1_735_000_022_000, content: [{ type: "text", text: [
      "[Supervision: failed] 🔧 Error Watcher (macbook:sess-789) — supervision sup_ghi789",
      "Reason: Exit code 1",
      'Use agents_get(agentId: "macbook:sess-789") or agents_history(agentId: "macbook:sess-789") to inspect.',
    ].join("\n") }] },
    { role: "user", timestamp: 1_735_000_030_000, content: [{ type: "text", text: "[Timer: Check CI]\nVerify the production deploy finished cleanly." }] },
    { role: "user", timestamp: 1_735_000_040_000, content: [{ type: "text", text: "[From a local program]\n\nPlease summarize **status** for the coordinator." }] },
    { role: "user", timestamp: 1_735_000_050_000, content: [{ type: "text", text: "Thanks! Also explain why [mcpfs event: upstream.event (clankmail)] showed up earlier." }] },
    { role: "assistant", timestamp: 1_735_000_055_000, content: [{ type: "text", text: "Those were the buffered clankmail wakeups — now folded cleanly into quiet pills." }] },
  ];
  return messages.map((message, index) => record(index + 1, message));
}

test("machine-originated wakeups render as collapsed quiet pills while ordinary human messages stay blue bubbles", {
  skip: !existsSync(chromePath) && "Set CHROME_PATH to Chrome/Chromium",
  timeout: 120_000,
}, async () => {
  const cloud = await startCloud(
    new Map([[chat, transcript()]]),
    [{ ...listed(chat, "Quiet event pills", 13), status: "ready" }],
  );
  const shots = process.env.AXO_WEB_SHOTS;
  if (shots) mkdirSync(shots, { recursive: true });

  let app;
  try {
    app = await startApp(cloud);
    const page = await app.browser.newPage({ viewport: { width: 1280, height: 860 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));

    await page.goto(`${app.appUrl}/__tests__/chat/${hostId}/${chat}`, { waitUntil: "networkidle" });
    const pills = page.getByTestId("system-event-pill");
    await pills.first().waitFor();

    // Exactly 8 machine-originated rows become quiet pills; the 2 human prompts stay blue bubbles.
    assert.equal(await pills.count(), 8);
    assert.equal(await page.locator(".user-bubble").count(), 2);

    // Every pill defaults to collapsed: zero raw JSON blocks or expanded bodies in the DOM.
    assert.equal(await page.getByTestId("system-event-body").count(), 0);
    assert.equal(await page.getByTestId("system-event-json").count(), 0);
    const expandedStates = await page.getByTestId("system-event-toggle").evaluateAll(
      nodes => nodes.map(node => node.getAttribute("aria-expanded")),
    );
    assert.deepEqual(expandedStates, Array(8).fill("false"));

    // Verify zero raw JSON braces leaked into visible collapsed pill text.
    const collapsedTexts = await pills.allInnerTexts();
    for (const text of collapsedTexts) {
      assert.ok(!text.includes('"deliveryId"'), `collapsed pill leaked JSON: ${text}`);
      assert.ok(!text.includes("{"), `collapsed pill leaked braces: ${text}`);
    }

    // Verify expected titles, details, icons, and supervision status dots.
    const expected = [
      { kind: "mcpfs", icon: "mail", title: "clankmail · mail.received", detail: "leo@clank.im · 1 new" },
      { kind: "mcpfs", icon: "mail", title: "clankmail · mail.received", detail: "leo@clank.im · 2 new" },
      { kind: "mcpfs", icon: "apps", title: "linear · server.changed", detail: "synced" },
      { kind: "supervision", icon: "eye", dot: "tone-success", title: "🧪 API Tests · completed", detail: "All 42 tests passed." },
      { kind: "supervision", icon: "eye", dot: "tone-warning", title: "🚀 Deploy Worker · blocked", detail: "Waiting on confirmation (Deploy): Proceed with rollout?" },
      { kind: "supervision", icon: "eye", dot: "tone-error", title: "🔧 Error Watcher · failed", detail: "Exit code 1" },
      { kind: "timer", icon: "history", title: "Timer · Check CI", detail: "Verify the production deploy finished cleanly." },
      { kind: "localProgram", icon: "sessions", title: "Agent message", detail: "Please summarize status for the coordinator." },
    ];
    for (const [index, want] of expected.entries()) {
      const pill = pills.nth(index);
      assert.equal(await pill.getAttribute("data-event-kind"), want.kind);
      assert.equal(await pill.locator(".system-event-toggle > svg.icon").first().getAttribute("data-icon"), want.icon);
      assert.equal(await pill.getByTestId("system-event-title").innerText(), want.title);
      assert.equal(await pill.getByTestId("system-event-detail").innerText(), want.detail);
      if (want.dot) {
        assert.equal(await pill.locator(`.system-event-dot.${want.dot}`).count(), 1);
      }
      // Zero inline Copy/Edit/Fork/Backtrack footer buttons on collapsed pills.
      assert.equal(await pill.locator(".message-actions").count(), 0);
    }

    // Capture collapsed desktop (1280x860) and mobile (390x844) screenshots in light & dark mode.
    if (shots) {
      for (const mode of ["light", "dark"]) {
        await page.evaluate(appearance => document.documentElement.setAttribute("data-appearance", appearance), mode);
        await page.setViewportSize({ width: 1280, height: 860 });
        await page.waitForFunction(() => document.querySelector(".stack")?.classList.contains("wide") === true);
        await pills.first().scrollIntoViewIfNeeded();
        await page.screenshot({ path: resolve(shots, `event-pills-desktop-1280x860-${mode}-collapsed.png`) });

        await page.setViewportSize({ width: 390, height: 844 });
        await page.waitForFunction(() => document.querySelector(".stack")?.classList.contains("wide") === false);
        await pills.first().scrollIntoViewIfNeeded();
        await page.screenshot({ path: resolve(shots, `event-pills-mobile-390x844-${mode}-collapsed.png`) });
      }
      await page.evaluate(() => document.documentElement.removeAttribute("data-appearance"));
      await page.setViewportSize({ width: 1280, height: 860 });
      await page.waitForFunction(() => document.querySelector(".stack")?.classList.contains("wide") === true);
    }

    // Expand the first mcpfs mail pill and verify structured metadata + JSON payload appear.
    await pills.first().getByTestId("system-event-toggle").click();
    assert.equal(await pills.first().getByTestId("system-event-toggle").getAttribute("aria-expanded"), "true");
    await pills.first().getByTestId("system-event-body").waitFor();
    const jsonContent = await pills.first().getByTestId("system-event-json").innerText();
    assert.ok(jsonContent.includes('"address": "leo@clank.im"'));
    assert.ok(jsonContent.includes('"deliveryId": "evt_o-1001"'));
    assert.ok((await pills.first().getByTestId("system-event-body").innerText()).includes("evt_o-1001"));
    assert.ok((await pills.first().getByTestId("system-event-body").innerText()).includes("seq:41"));

    // Also expand a supervision pill to verify its full formatted body appears.
    await pills.nth(3).getByTestId("system-event-toggle").click();
    assert.equal(await pills.nth(3).getByTestId("system-event-toggle").getAttribute("aria-expanded"), "true");
    assert.ok((await pills.nth(3).getByTestId("system-event-body").innerText()).includes("agents_history"));

    if (shots) {
      await page.evaluate(() => document.documentElement.setAttribute("data-appearance", "light"));
      await page.setViewportSize({ width: 1280, height: 860 });
      await page.waitForFunction(() => document.querySelector(".stack")?.classList.contains("wide") === true);
      await pills.first().scrollIntoViewIfNeeded();
      await page.screenshot({ path: resolve(shots, "event-pills-desktop-1280x860-light-expanded.png") });

      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForFunction(() => document.querySelector(".stack")?.classList.contains("wide") === false);
      await pills.first().scrollIntoViewIfNeeded();
      await page.screenshot({ path: resolve(shots, "event-pills-mobile-390x844-light-expanded.png") });

      await page.evaluate(() => document.documentElement.removeAttribute("data-appearance"));
    }

    // Verify zero horizontal overflow or layout collisions on desktop and mobile widths.
    for (const [width, height] of [[1280, 860], [390, 844]]) {
      await page.setViewportSize({ width, height });
      await page.waitForFunction(wide => document.querySelector(".stack")?.classList.contains("wide") === wide, width >= 900);
      const layout = await page.evaluate(() => {
        const overflow = [...document.querySelectorAll(".system-event-pill, .system-event-toggle, .system-event-body")]
          .filter(el => el.scrollWidth > el.clientWidth)
          .map(el => ({ class: el.className, scroll: el.scrollWidth, client: el.clientWidth }));
        const collisions = [...document.querySelectorAll(".system-event-toggle")].filter(row => {
          const title = row.querySelector(".system-event-title").getBoundingClientRect();
          const chevron = row.lastElementChild.getBoundingClientRect();
          const bounds = row.getBoundingClientRect();
          return title.right > chevron.left || chevron.right > bounds.right - 4;
        }).length;
        return {
          overflow,
          collisions,
          pageFits: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
        };
      });
      assert.deepEqual(layout.overflow, [], `${width}x${height}: ${JSON.stringify(layout)}`);
      assert.equal(layout.collisions, 0, `${width}x${height}: title and chevron must not collide`);
      assert.equal(layout.pageFits, true, `${width}x${height}: page must not overflow horizontally`);
    }

    // Collapsing again hides the expanded body and JSON block completely.
    await pills.first().getByTestId("system-event-toggle").click();
    assert.equal(await pills.first().getByTestId("system-event-toggle").getAttribute("aria-expanded"), "false");
    assert.equal(await pills.first().getByTestId("system-event-body").count(), 0);
    await pills.nth(3).getByTestId("system-event-toggle").click();
    assert.equal(await page.getByTestId("system-event-body").count(), 0);

    assert.deepEqual(errors, []);
  } finally {
    await app?.close();
  }
});
