// Browser verification for alive, category-tinted event & agent-message badges at desktop and mobile widths.
// AXO_WEB_SHOTS=<dir> captures desktop (1280x860) and mobile (390x844) screenshots in light & dark modes.
import assert from "node:assert/strict";
import { existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { chromePath, hostId, listed, record, sid, startApp, startCloud } from "./fake-cloud.mjs";

const chat = sid(7);

function mcpfsMailPrompt(id, cursor, address, count, eventType = "mail.received") {
  return [
    "[From a local program]",
    "",
    "[mcpfs event: upstream.event (clankmail)]",
    `id=${id} | sub=sub_evt_clank1 | cursor=${cursor} | label=inbox watcher | eventType=${eventType} | timestamp=2026-12-22T20:15:00.000Z`,
    "```json",
    JSON.stringify({
      server: "clankmail",
      eventType,
      deliveryId: id,
      payload: {
        address,
        ...(count !== undefined ? { count } : {}),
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

function mcpfsLinearIssuePrompt() {
  return [
    "[mcpfs event: upstream.event (linear)]",
    "id=evt_lin_9 | sub=sub_evt_lin1 | cursor=seq:45 | timestamp=2026-12-22T20:17:00.000Z",
    "```json",
    JSON.stringify({
      server: "linear",
      type: "issue.created",
      payload: {
        identifier: "AXO-142",
        title: "Alive event badges",
      },
    }, null, 2),
    "```",
  ].join("\n");
}

function mcpfsStripeDisplayPrompt() {
  return [
    "[mcpfs event: upstream.event (stripe)]",
    "id=evt_str_99 | sub=sub_evt_str1 | cursor=seq:46 | eventType=payment_intent.succeeded | displayTitle=Payment succeeded | displayDetail=$42.00 | displayTone=success | displayIcon=💳 | displayUrl=https://dashboard.stripe.com/payments/pi_99 | timestamp=2026-12-23T01:05:00.000Z",
    "```json",
    JSON.stringify({
      server: "stripe",
      eventType: "payment_intent.succeeded",
      amount: 4200,
      currency: "usd",
    }, null, 2),
    "```",
  ].join("\n");
}

function mcpfsLinearDisplayPrompt() {
  return [
    "[mcpfs event: upstream.event (linear)]",
    "id=evt_lin_10 | sub=sub_evt_lin1 | cursor=seq:47 | eventType=issue.urgent | displayTitle=Linear: Incident AXO-911 | displayDetail=P0 | displayTone=danger | displayIcon=warning | displayUrl=https://linear.app/axo/issue/AXO-911 | timestamp=2026-12-23T01:06:00.000Z",
    "```json",
    JSON.stringify({
      server: "linear",
      eventType: "issue.urgent",
      identifier: "AXO-911",
    }, null, 2),
    "```",
  ].join("\n");
}

function transcript() {
  const messages = [
    { role: "user", timestamp: 1_735_000_000_000, content: [{ type: "text", text: "Keep an eye on Clankmail and the workers while I grab coffee." }] },
    { role: "assistant", timestamp: 1_735_000_001_000, content: [{ type: "text", text: "Subscribed to `clankmail` and watching the active workers." }] },
    { role: "user", timestamp: 1_735_000_010_000, content: [{ type: "text", text: mcpfsMailPrompt("evt_o-1001", "seq:41", "leo@clank.im", 1) }] },
    { role: "user", timestamp: 1_735_000_011_000, content: [{ type: "text", text: mcpfsMailPrompt("evt_o-1002", "seq:42", "leo@clank.im", 3) }] },
    { role: "user", timestamp: 1_735_000_012_000, content: [{ type: "text", text: mcpfsMailPrompt("evt_o-1003", "seq:43", "leo@clank.im", undefined, "mail.held") }] },
    { role: "user", timestamp: 1_735_000_013_000, content: [{ type: "text", text: "[From a local program]\n\n[From mcpfs Coordinator (958775a4)]\nPlease verify the new event badges across desktop and mobile." }] },
    { role: "user", timestamp: 1_735_000_013_500, content: [{ type: "text", text: "[From agent: 🦊 Ask Axo (axo_cloud:550e8400-e29b-41d4-a716-446655440000)]\n\nCan you verify the Stripe payment event?" }] },
    { role: "user", timestamp: 1_735_000_014_000, content: [{ type: "text", text: "[From a local program]\n\nPlease summarize **status** for the coordinator." }] },
    { role: "assistant", timestamp: 1_735_000_015_000, content: [{ type: "text", text: "Checked the inbox and synced with the mcpfs Coordinator — everything looks good." }] },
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
    { role: "user", timestamp: 1_735_000_035_000, content: [{ type: "text", text: mcpfsServerChangedPrompt() }] },
    { role: "user", timestamp: 1_735_000_036_000, content: [{ type: "text", text: mcpfsLinearIssuePrompt() }] },
    { role: "user", timestamp: 1_735_000_037_000, content: [{ type: "text", text: mcpfsStripeDisplayPrompt() }] },
    { role: "user", timestamp: 1_735_000_038_000, content: [{ type: "text", text: mcpfsLinearDisplayPrompt() }] },
    { role: "user", timestamp: 1_735_000_050_000, content: [{ type: "text", text: "Love how alive this feed looks! Also explain why [mcpfs event: upstream.event (clankmail)] showed up earlier." }] },
    { role: "assistant", timestamp: 1_735_000_055_000, content: [{ type: "text", text: "Those were the live Clankmail wakeups — now shown as expressive collapsible badges." }] },
  ];
  return messages.map((message, index) => record(index + 1, message));
}

function structuredOriginTranscript() {
  const entries = [
    { message: { role: "user", timestamp: 1_735_000_100_000, content: [{ type: "text", text: "Hello from human composer." }] } },
    { message: { role: "assistant", timestamp: 1_735_000_101_000, content: [{ type: "text", text: "Standing by on Axo Cloud." }] } },
    {
      axoOrigin: { kind: "agent" },
      message: { role: "user", timestamp: 1_735_000_102_000, content: [{ type: "text", text: "Acknowledged — Clankmail Coordinator standing by." }] },
    },
    {
      axoOrigin: { kind: "agent", sender: { id: "axo_cloud:550e8400-e29b-41d4-a716-446655440000", name: "Cloud Helper", emoji: "☁️" } },
      message: { role: "user", timestamp: 1_735_000_103_000, content: [{ type: "text", text: "Cloud worker finished triage cleanly." }] },
    },
    {
      axoOrigin: {
        kind: "mcpfs_event",
        server: "stripe",
        eventName: "upstream.event",
        eventType: "invoice.paid",
        eventId: "evt_str_structured",
        display: {
          title: "Invoice paid",
          detail: "$99.00",
          tone: "success",
          icon: "💳",
          url: "https://dashboard.stripe.com/invoices/in_structured",
        },
        payload: { invoiceId: "in_structured", amount: 9900 },
      },
      message: { role: "user", timestamp: 1_735_000_104_000, content: [{ type: "text", text: "[mcpfs event: upstream.event (stripe)]\nid=evt_str_structured" }] },
    },
    {
      axoOrigin: {
        kind: "supervision",
        event: "completed",
        workerId: "axo_cloud:worker-42",
        workerName: "API Worker",
        workerEmoji: "🧪",
        supervisionId: "sup_cloud_1",
        reason: "All 42 tests passed.",
      },
      message: { role: "user", timestamp: 1_735_000_105_000, content: [{ type: "text", text: "Final message: All 42 tests passed." }] },
    },
    {
      axoOrigin: { kind: "timer", timerId: "tmr_cloud_1", label: "Check CI" },
      message: { role: "user", timestamp: 1_735_000_106_000, content: [{ type: "text", text: "Verify deploy health." }] },
    },
    { message: { role: "user", timestamp: 1_735_000_107_000, content: [{ type: "text", text: "Second human bubble stays blue." }] } },
  ];
  return entries.map((item, index) => (
    item.axoOrigin ? record(index + 1, item.message, { axoOrigin: item.axoOrigin }) : record(index + 1, item.message)
  ));
}

test("machine-originated wakeups render as expressive category-tinted badges while human messages stay blue bubbles", {
  skip: !existsSync(chromePath) && "Set CHROME_PATH to Chrome/Chromium",
  timeout: 120_000,
}, async () => {
  const cloud = await startCloud(
    new Map([[chat, transcript()]]),
    [{ ...listed(chat, "Alive event badges", 19), status: "ready" }],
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

    // Exactly 14 machine-originated rows become expressive badges; the 2 human prompts stay blue bubbles.
    assert.equal(await pills.count(), 14);
    assert.equal(await page.locator(".user-bubble").count(), 2);

    // Every badge defaults to collapsed: zero raw JSON blocks or expanded bodies in the DOM.
    assert.equal(await page.getByTestId("system-event-body").count(), 0);
    assert.equal(await page.getByTestId("system-event-json").count(), 0);
    const expandedStates = await page.getByTestId("system-event-toggle").evaluateAll(
      nodes => nodes.map(node => node.getAttribute("aria-expanded")),
    );
    assert.deepEqual(expandedStates, Array(14).fill("false"));

    // Verify zero raw JSON braces leaked into visible collapsed badge text.
    const collapsedTexts = await pills.allInnerTexts();
    for (const text of collapsedTexts) {
      assert.ok(!text.includes('"deliveryId"'), `collapsed badge leaked JSON: ${text}`);
      assert.ok(!text.includes("{"), `collapsed badge leaked braces: ${text}`);
    }

    // Verify expected categories, tones, icons/emojis, titles, and details.
    const expected = [
      { kind: "mcpfs", category: "mail", tone: "neutral", icon: "mail", title: "Clankmail: You got mail!", detail: "leo@clank.im" },
      { kind: "mcpfs", category: "mail", tone: "neutral", icon: "mail", title: "Clankmail: You got 3 new emails!", detail: "leo@clank.im" },
      { kind: "mcpfs", category: "mail", tone: "warning", icon: "mail", title: "Clankmail: Mail waiting for approval", detail: "leo@clank.im" },
      { kind: "localProgram", category: "agent", tone: "neutral", icon: "arrowLeft", title: "Message from mcpfs Coordinator", detail: "Please verify the new event badges across desktop and mobile." },
      { kind: "localProgram", category: "agent", tone: "neutral", icon: "arrowLeft", title: "Message from 🦊 Ask Axo", detail: "Can you verify the Stripe payment event?" },
      { kind: "localProgram", category: "agent", tone: "neutral", icon: "arrowLeft", title: "Message from another agent", detail: "Please summarize status for the coordinator." },
      { kind: "supervision", category: "supervision", tone: "success", icon: "check", title: "🧪 API Tests finished", detail: "All 42 tests passed." },
      { kind: "supervision", category: "supervision", tone: "warning", icon: "warning", title: "🚀 Deploy Worker needs input", detail: "Waiting on confirmation (Deploy): Proceed with rollout?" },
      { kind: "supervision", category: "supervision", tone: "error", icon: "close", title: "🔧 Error Watcher failed", detail: "Exit code 1" },
      { kind: "timer", category: "timer", tone: "neutral", icon: "clock", title: "Timer: Check CI", detail: "Verify the production deploy finished cleanly." },
      { kind: "mcpfs", category: "mcp", tone: "neutral", icon: "apps", title: "mcpfs: Tools synced", detail: "Linear" },
      { kind: "mcpfs", category: "mcp", tone: "neutral", icon: "bolt", title: "Linear: Issue created", detail: "Alive event badges" },
      { kind: "mcpfs", category: "mcp", tone: "success", emoji: "💳", title: "Stripe: Payment succeeded", detail: "$42.00" },
      { kind: "mcpfs", category: "mcp", tone: "error", icon: "warning", title: "Linear: Incident AXO-911", detail: "P0" },
    ];
    for (const [index, want] of expected.entries()) {
      const pill = pills.nth(index);
      assert.equal(await pill.getAttribute("data-event-kind"), want.kind);
      assert.equal(await pill.getAttribute("data-event-category"), want.category);
      assert.equal(await pill.getAttribute("data-event-tone"), want.tone);
      if (want.emoji) {
        assert.equal(await pill.getByTestId("system-event-emoji").innerText(), want.emoji);
      } else {
        assert.equal(await pill.locator(".system-event-icon > svg.icon").getAttribute("data-icon"), want.icon);
      }
      assert.equal(await pill.getByTestId("system-event-title").innerText(), want.title);
      assert.equal(await pill.getByTestId("system-event-detail").innerText(), want.detail);
      // Zero inline Copy/Edit/Fork/Backtrack footer buttons on collapsed badges.
      assert.equal(await pill.locator(".message-actions").count(), 0);
    }

    // Verify collapsed pills render as compact centered rounded capsules (border-radius: 999px, narrower than full column).
    const pillMetrics = await pills.first().evaluate(el => {
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      const parent = el.parentElement.getBoundingClientRect();
      return {
        borderRadius: style.borderRadius,
        width: rect.width,
        parentWidth: parent.width,
        centeredDelta: Math.abs((rect.left + rect.right) / 2 - (parent.left + parent.right) / 2),
      };
    });
    assert.equal(pillMetrics.borderRadius, "999px");
    assert.ok(pillMetrics.width < pillMetrics.parentWidth - 80, `collapsed pill should hug content: ${JSON.stringify(pillMetrics)}`);
    assert.ok(pillMetrics.centeredDelta < 2, `collapsed pill should be centered: ${JSON.stringify(pillMetrics)}`);

    // Capture collapsed desktop (1280x860) and mobile (390x844) screenshots in light & dark mode.
    if (shots) {
      for (const mode of ["light", "dark"]) {
        await page.evaluate(appearance => document.documentElement.setAttribute("data-appearance", appearance), mode);
        await page.setViewportSize({ width: 1280, height: 860 });
        await page.waitForFunction(() => document.querySelector(".stack")?.classList.contains("wide") === true);
        await page.locator(".user-bubble").first().scrollIntoViewIfNeeded();
        await page.screenshot({ path: resolve(shots, `alive-badges-desktop-1280x860-${mode}-top.png`) });
        await page.locator(".user-bubble").last().scrollIntoViewIfNeeded();
        await page.screenshot({ path: resolve(shots, `alive-badges-desktop-1280x860-${mode}-bottom.png`) });

        await page.setViewportSize({ width: 390, height: 844 });
        await page.waitForFunction(() => document.querySelector(".stack")?.classList.contains("wide") === false);
        await page.locator(".user-bubble").first().scrollIntoViewIfNeeded();
        await page.screenshot({ path: resolve(shots, `alive-badges-mobile-390x844-${mode}-top.png`) });
        await page.locator(".user-bubble").last().scrollIntoViewIfNeeded();
        await page.screenshot({ path: resolve(shots, `alive-badges-mobile-390x844-${mode}-bottom.png`) });
      }
      await page.evaluate(() => document.documentElement.removeAttribute("data-appearance"));
      await page.setViewportSize({ width: 1280, height: 860 });
      await page.waitForFunction(() => document.querySelector(".stack")?.classList.contains("wide") === true);
    }

    // Expand the first Clankmail badge and verify it smoothly morphs into a full-width rounded card with JSON payload.
    await pills.first().getByTestId("system-event-toggle").click();
    assert.equal(await pills.first().getByTestId("system-event-toggle").getAttribute("aria-expanded"), "true");
    await pills.first().getByTestId("system-event-body").waitFor();
    const expandedMetrics = await pills.first().evaluate(el => ({
      borderRadius: getComputedStyle(el).borderRadius,
      width: el.getBoundingClientRect().width,
      parentWidth: el.parentElement.getBoundingClientRect().width,
    }));
    assert.equal(expandedMetrics.borderRadius, "14px");
    assert.ok(Math.abs(expandedMetrics.width - expandedMetrics.parentWidth) < 2, `expanded card should fill column: ${JSON.stringify(expandedMetrics)}`);
    const jsonContent = await pills.first().getByTestId("system-event-json").innerText();
    assert.ok(jsonContent.includes('"address": "leo@clank.im"'));
    assert.ok(jsonContent.includes('"deliveryId": "evt_o-1001"'));
    assert.ok((await pills.first().getByTestId("system-event-body").innerText()).includes("evt_o-1001"));
    assert.ok((await pills.first().getByTestId("system-event-body").innerText()).includes("seq:41"));

    // Also expand the mcpfs Coordinator agent message badge to verify sender metadata + clean prose.
    await pills.nth(3).getByTestId("system-event-toggle").click();
    assert.equal(await pills.nth(3).getByTestId("system-event-toggle").getAttribute("aria-expanded"), "true");
    const agentBody = await pills.nth(3).getByTestId("system-event-body").innerText();
    assert.ok(agentBody.includes("mcpfs Coordinator"));
    assert.ok(agentBody.includes("958775a4"));
    assert.ok(agentBody.includes("Please verify the new event badges"));

    // Expand the canonical `[From agent: 🦊 Ask Axo (axo_cloud:...)]` badge and verify emoji + Agent ID metadata.
    await pills.nth(4).getByTestId("system-event-toggle").click();
    const askAxoBody = await pills.nth(4).getByTestId("system-event-body").innerText();
    assert.ok(askAxoBody.includes("🦊 Ask Axo"));
    assert.ok(askAxoBody.includes("axo_cloud:550e8400-e29b-41d4-a716-446655440000"));
    assert.ok(askAxoBody.includes("Can you verify the Stripe payment event?"));

    // Expand the Stripe server-display badge and verify safe https:// Open link button + JSON payload.
    await pills.nth(12).getByTestId("system-event-toggle").click();
    const stripeLink = pills.nth(12).getByTestId("system-event-link");
    assert.equal(await stripeLink.getAttribute("href"), "https://dashboard.stripe.com/payments/pi_99");
    assert.equal(await stripeLink.getAttribute("target"), "_blank");
    assert.equal(await stripeLink.getAttribute("rel"), "noopener noreferrer");
    assert.ok((await pills.nth(12).getByTestId("system-event-json").innerText()).includes('"amount": 4200'));

    if (shots) {
      await page.evaluate(() => document.documentElement.setAttribute("data-appearance", "light"));
      await page.setViewportSize({ width: 1280, height: 860 });
      await page.waitForFunction(() => document.querySelector(".stack")?.classList.contains("wide") === true);
      await pills.first().scrollIntoViewIfNeeded();
      await page.screenshot({ path: resolve(shots, "alive-badges-desktop-1280x860-light-expanded.png") });

      await page.evaluate(() => document.documentElement.setAttribute("data-appearance", "dark"));
      await page.screenshot({ path: resolve(shots, "alive-badges-desktop-1280x860-dark-expanded.png") });

      await page.evaluate(() => document.documentElement.setAttribute("data-appearance", "light"));
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForFunction(() => document.querySelector(".stack")?.classList.contains("wide") === false);
      await pills.first().scrollIntoViewIfNeeded();
      await page.screenshot({ path: resolve(shots, "alive-badges-mobile-390x844-light-expanded.png") });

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
          const chevron = row.querySelector(".system-event-chevron").getBoundingClientRect();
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
    await pills.nth(3).getByTestId("system-event-toggle").click();
    await pills.nth(4).getByTestId("system-event-toggle").click();
    await pills.nth(12).getByTestId("system-event-toggle").click();
    assert.equal(await page.getByTestId("system-event-body").count(), 0);

    assert.deepEqual(errors, []);
  } finally {
    await app?.close();
  }
});

test("first-class structured axoOrigin records render as alive badges with zero text prefixes in browser", {
  skip: !existsSync(chromePath) && "Set CHROME_PATH to Chrome/Chromium",
  timeout: 120_000,
}, async () => {
  const structuredChat = sid(8);
  const cloud = await startCloud(
    new Map([[structuredChat, structuredOriginTranscript()]]),
    [{ ...listed(structuredChat, "Structured axoOrigin badges", 8), status: "ready" }],
  );

  let app;
  try {
    app = await startApp(cloud);
    const page = await app.browser.newPage({ viewport: { width: 1280, height: 860 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));

    await page.goto(`${app.appUrl}/__tests__/chat/${hostId}/${structuredChat}`, { waitUntil: "networkidle" });
    const pills = page.getByTestId("system-event-pill");
    await pills.first().waitFor();

    assert.equal(await pills.count(), 5);
    assert.equal(await page.locator(".user-bubble").count(), 2);

    const expected = [
      { kind: "localProgram", category: "agent", tone: "neutral", icon: "arrowLeft", title: "Message from another agent", detail: "Acknowledged — Clankmail Coordinator standing by." },
      { kind: "localProgram", category: "agent", tone: "neutral", icon: "arrowLeft", title: "Message from ☁️ Cloud Helper", detail: "Cloud worker finished triage cleanly." },
      { kind: "mcpfs", category: "mcp", tone: "success", emoji: "💳", title: "Stripe: Invoice paid", detail: "$99.00" },
      { kind: "supervision", category: "supervision", tone: "success", icon: "check", title: "🧪 API Worker finished", detail: "All 42 tests passed." },
      { kind: "timer", category: "timer", tone: "neutral", icon: "clock", title: "Timer: Check CI", detail: "Verify deploy health." },
    ];
    for (const [index, want] of expected.entries()) {
      const pill = pills.nth(index);
      assert.equal(await pill.getAttribute("data-event-kind"), want.kind);
      assert.equal(await pill.getAttribute("data-event-category"), want.category);
      assert.equal(await pill.getAttribute("data-event-tone"), want.tone);
      if (want.emoji) {
        assert.equal(await pill.getByTestId("system-event-emoji").innerText(), want.emoji);
      } else {
        assert.equal(await pill.locator(".system-event-icon > svg.icon").getAttribute("data-icon"), want.icon);
      }
      assert.equal(await pill.getByTestId("system-event-title").innerText(), want.title);
      assert.equal(await pill.getByTestId("system-event-detail").innerText(), want.detail);
    }

    // Expand the structured Stripe mcpfs_event pill and verify safe https:// link + JSON payload.
    await pills.nth(2).getByTestId("system-event-toggle").click();
    assert.equal(await pills.nth(2).getByTestId("system-event-link").getAttribute("href"), "https://dashboard.stripe.com/invoices/in_structured");
    assert.ok((await pills.nth(2).getByTestId("system-event-json").innerText()).includes('"invoiceId": "in_structured"'));

    assert.deepEqual(errors, []);
  } finally {
    await app?.close();
  }
});
