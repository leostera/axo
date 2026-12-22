// Regression for fleet/MCP labels and both folded/open tool layouts at phone and desktop widths.
// AXO_WEB_SHOTS=<dir> writes the actual rendered cards for visual review.
import assert from "node:assert/strict";
import { existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { chromePath, hostId, listed, record, sid, startApp, startCloud } from "./fake-cloud.mjs";

const chat = sid(1);
const chatSemantic = sid(2);
const workspace = [
  { name: "projects_list", arguments: {} },
  { name: "agents_list", arguments: {} },
  { name: "computer_list_apps", arguments: {} },
  { name: "computer_list_windows", arguments: { app: "Safari" } },
  { name: "agents_create", arguments: { title: "Polish Web Tool Groups", host: "macbook-pro" } },
];
const semantic = [
  { name: "hosts_list", arguments: { query: "all" } },
  { name: "elicitation_create", arguments: { title: "Approve deploy" } },
  { name: "timers_create", arguments: { name: "Check build" } },
  { name: "files_list", arguments: { path: "packages/axo-web-app" } },
  { name: "web_search", arguments: { query: "liquid glass css" } },
  { name: "mcp__clankmail__send", arguments: { subject: "Ready for review" } },
  { name: "terminals_create", arguments: { command: "pnpm test" } },
  { name: "custom_mystery_tool", arguments: {} },
];
const long = Array.from({ length: 6 }, (_, n) => ({
  name: `mcp__github__list_prs_${n}_${"very_long_tool_name_".repeat(12)}`,
  arguments: { query: "all" },
}));

function transcript() {
  const messages = [{ role: "user", content: [{ type: "text", text: "Check the workspace and pull requests." }] }];
  const groups = [
    ["Checking the workspace.", workspace],
    ["Checking pull requests.", long],
  ];
  for (const [index, [intro, calls]] of groups.entries()) {
    messages.push({ role: "assistant", timestamp: 1_700_000_000_000 + index, content: [
      { type: "text", text: intro },
      ...calls.map((call, n) => ({ type: "toolCall", id: `t-${index}-${n}`, name: call.name, arguments: call.arguments })),
    ] });
    for (const [n, call] of calls.entries()) messages.push({ role: "toolResult", toolCallId: `t-${index}-${n}`, toolName: call.name,
      content: [{ type: "text", text: "Done: no changes needed. " + "long_unbroken_output_".repeat(40) }] });
  }
  messages.push({ role: "assistant", timestamp: 1_700_000_000_004, content: [
    { type: "text", text: "One more check." },
    { type: "toolCall", id: "running", name: "agents_get", arguments: { agentId: "web-polish" } },
  ] });
  return messages.map((message, index) => record(index + 1, message));
}

function semanticTranscript() {
  const messages = [
    { role: "user", content: [{ type: "text", text: "Inspect all tool categories." }] },
    { role: "assistant", timestamp: 1_700_000_001_000, content: [
      { type: "text", text: "Running checks across connected tools." },
      ...semantic.map((call, n) => ({ type: "toolCall", id: `s-${n}`, name: call.name, arguments: call.arguments })),
    ] },
    ...semantic.map((call, n) => ({
      role: "toolResult", toolCallId: `s-${n}`, toolName: call.name,
      isError: call.name === "custom_mystery_tool",
      content: [{ type: "text", text: call.name === "custom_mystery_tool" ? "Unknown tool error" : "ok" }],
    })),
  ];
  return messages.map((message, index) => record(index + 1, message));
}

test("fleet and MCP groups collapse cleanly, map semantic icons, and never overflow on mobile or desktop", {
  skip: !existsSync(chromePath) && "Set CHROME_PATH to Chrome/Chromium",
  timeout: 120_000,
}, async () => {
  const cloud = await startCloud(
    new Map([[chat, transcript()], [chatSemantic, semanticTranscript()]]),
    [
      { ...listed(chat, "Tool groups", 20), status: "working" },
      { ...listed(chatSemantic, "Semantic icons", 12), status: "ready" },
    ],
  );
  const shots = process.env.AXO_WEB_SHOTS;
  if (shots) mkdirSync(shots, { recursive: true });
  let app;
  try {
    app = await startApp(cloud);
    const page = await app.browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`${app.appUrl}/__tests__/chat/${hostId}/${chat}`, { waitUntil: "networkidle" });
    const toggles = page.getByTestId("tool-group-toggle");
    const titles = page.getByTestId("tool-group-title");
    await titles.first().waitFor();
    assert.equal(await toggles.count(), 2);
    assert.equal(await titles.first().innerText(), "Listed projects, agents, and apps · +2 more");
    assert.ok((await titles.nth(1).innerText()).endsWith(" · +3 more"));
    assert.ok((await titles.nth(1).innerText()).length < 200);

    // Completed multi-tool groups default to collapsed; only the standalone running tool row shows.
    assert.equal(await toggles.first().getAttribute("aria-expanded"), "false");
    assert.equal(await toggles.nth(1).getAttribute("aria-expanded"), "false");
    assert.equal(await page.locator(".tool-row").count(), 1);
    await page.getByText("Checking agent…", { exact: true }).waitFor();
    await page.locator('.tool-row[title="agents_get"]').getByText("web-polish", { exact: true }).waitFor();
    await page.locator('.tool-row[title="agents_get"] svg[data-icon="sessions"]').waitFor();

    // Capture collapsed screenshots in light and dark mode at desktop and mobile.
    if (shots) {
      for (const [appearance, suffix] of [["light", "light"], ["dark", "dark"]]) {
        await page.evaluate(mode => document.documentElement.setAttribute("data-appearance", mode), appearance);
        for (const width of [1440, 390]) {
          await page.setViewportSize({ width, height: 900 });
          await page.waitForFunction(wide => document.querySelector(".stack")?.classList.contains("wide") === wide, width >= 900);
          await toggles.first().scrollIntoViewIfNeeded();
          await page.screenshot({ path: resolve(shots, `tool-groups-${width}-${suffix}-collapsed.png`) });
        }
      }
      await page.evaluate(() => document.documentElement.removeAttribute("data-appearance"));
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.waitForFunction(() => document.querySelector(".stack")?.classList.contains("wide") === true);
    }

    // Expanding the workspace group reveals all 5 rows with distinct semantic icons and uniform hairline dividers.
    await toggles.first().click();
    assert.equal(await toggles.first().getAttribute("aria-expanded"), "true");
    const workspaceExpected = [
      ["projects_list", "List projects", "folder"],
      ["agents_list", "List agents", "sessions"],
      ["computer_list_apps", "List apps", "apps"],
      ["computer_list_windows", "List windows", "laptop"],
      ["agents_create", "Start agent", "compose"],
    ];
    for (const [raw, label, icon] of workspaceExpected) {
      const row = page.locator(`.tool-row[title="${raw}"]`);
      assert.equal(await row.locator(".tool-name").innerText(), label);
      assert.equal(await row.locator(".tool-name").getAttribute("title"), raw);
      assert.equal(await row.locator("> svg.icon").first().getAttribute("data-icon"), icon, `${raw} should use ${icon}`);
    }
    await page.locator('.tool-row[title="agents_create"]').getByText("Polish Web Tool Groups", { exact: true }).waitFor();
    await page.locator('.tool-row[title="computer_list_windows"]').getByText("Safari", { exact: true }).waitFor();

    // Every row in an expanded group (including the first row directly beneath the header) shares a uniform top divider.
    const dividers = await page.evaluate(() => {
      const rows = [...document.querySelectorAll(".tool-group-expanded > .tool-row")].slice(0, 5);
      return rows.map(row => getComputedStyle(row).borderTopWidth);
    });
    assert.deepEqual(dividers, ["1px", "1px", "1px", "1px", "1px"], "uniform hairline dividers below header and between rows");

    if (shots) {
      for (const [appearance, suffix] of [["light", "light"], ["dark", "dark"]]) {
        await page.evaluate(mode => document.documentElement.setAttribute("data-appearance", mode), appearance);
        for (const width of [1440, 390]) {
          await page.setViewportSize({ width, height: 900 });
          await page.waitForFunction(wide => document.querySelector(".stack")?.classList.contains("wide") === wide, width >= 900);
          await toggles.first().scrollIntoViewIfNeeded();
          await page.screenshot({ path: resolve(shots, `tool-groups-${width}-${suffix}-expanded.png`) });
        }
      }
      await page.evaluate(() => document.documentElement.removeAttribute("data-appearance"));
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.waitForFunction(() => document.querySelector(".stack")?.classList.contains("wide") === true);
    }

    // Expand the long-name stress group too, then verify zero overflow/collisions across viewports.
    await toggles.nth(1).click();
    const names = await page.locator(".tool-row .tool-name").allTextContents();
    assert.ok(names.every(name => !name.includes("_")), names.join("\n"));
    const workspaceRow = page.locator('.tool-row[title="projects_list"]');
    const longRow = page.locator(`.tool-row[title="${long[0].name}"]`);

    for (const width of [320, 375, 768, 1440]) {
      await page.setViewportSize({ width, height: 1000 });
      await page.waitForFunction(wide => document.querySelector(".stack")?.classList.contains("wide") === wide, width >= 900);
      for (const open of [false, true]) {
        if (open) {
          await workspaceRow.click();
          await longRow.click();
          assert.equal(await workspaceRow.locator("..").getByLabel("Tool identifier", { exact: true }).innerText(), "projects_list");
          assert.equal(await longRow.locator("..").getByLabel("Tool identifier", { exact: true }).innerText(), long[0].name);
        }
        // Scroll containers must fit; ellipsized text itself intentionally has scrollWidth > clientWidth.
        const layout = await page.evaluate(() => {
          const overflow = [...document.querySelectorAll(".tool-card, .tool-group-toggle, .tool-row, .tool-body")]
            .filter(element => element.scrollWidth > element.clientWidth)
            .map(element => ({ class: element.className, scroll: element.scrollWidth, client: element.clientWidth }));
          const collisions = [...document.querySelectorAll(".tool-group-toggle, .tool-row")].filter(row => {
            const label = (row.querySelector(".tool-name") ?? row.querySelector(".tool-group-title")).getBoundingClientRect();
            const status = row.querySelector(".tool-status").getBoundingClientRect();
            const chevron = row.lastElementChild.getBoundingClientRect();
            const bounds = row.getBoundingClientRect();
            return label.right > status.left || status.right > chevron.left || chevron.right > bounds.right - 4;
          }).length;
          const summary = document.querySelectorAll(".tool-group-title")[1];
          const style = getComputedStyle(summary);
          const longLabel = document.querySelector('.tool-row[title^="mcp__github__list_prs_0_"] .tool-name');
          return { overflow, collisions, pageFits: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
            summaryClipped: summary.scrollWidth > summary.clientWidth, nameClipped: longLabel.scrollWidth > longLabel.clientWidth,
            ellipsis: style.textOverflow, nowrap: style.whiteSpace, hidden: style.overflow };
        });
        assert.deepEqual(layout.overflow, [], `${width}px ${open ? "open" : "folded"}: ${JSON.stringify(layout)}`);
        assert.equal(layout.collisions, 0, `${width}px: status and chevron never collide with labels`);
        assert.ok(layout.pageFits, `${width}px: the document never scrolls horizontally`);
        assert.ok(layout.summaryClipped && layout.nameClipped, `${width}px: stress labels exercise real truncation`);
        assert.equal(layout.ellipsis, "ellipsis");
        assert.equal(layout.nowrap, "nowrap");
        assert.equal(layout.hidden, "hidden");
        if (open) { await workspaceRow.click(); await longRow.click(); }
      }
    }

    // Collapsing the workspace group hides its inner rows again cleanly.
    await toggles.first().click();
    assert.equal(await toggles.first().getAttribute("aria-expanded"), "false");
    assert.equal(await page.locator('.tool-row[title="projects_list"]').count(), 0);

    // Failed multi-tool groups stay auto-expanded and map every semantic tool category accurately.
    await page.goto(`${app.appUrl}/__tests__/chat/${hostId}/${chatSemantic}`, { waitUntil: "networkidle" });
    const semanticToggle = page.getByTestId("tool-group-toggle").first();
    await semanticToggle.waitFor();
    assert.equal(await semanticToggle.getAttribute("aria-expanded"), "true", "failed multi-tool group stays open by default");
    await semanticToggle.getByLabel("Failed").waitFor();
    const semanticExpected = [
      ["hosts_list", "desktop"],
      ["elicitation_create", "question"],
      ["timers_create", "history"],
      ["files_list", "doc"],
      ["web_search", "search"],
      ["mcp__clankmail__send", "mail"],
      ["terminals_create", "terminal"],
      ["custom_mystery_tool", "wrench"],
    ];
    for (const [raw, icon] of semanticExpected) {
      const row = page.locator(`.tool-row[title="${raw}"]`);
      assert.equal(await row.locator("> svg.icon").first().getAttribute("data-icon"), icon, `${raw} should use ${icon}`);
    }
    if (shots) {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.waitForFunction(() => document.querySelector(".stack")?.classList.contains("wide") === true);
      await page.screenshot({ path: resolve(shots, "tool-groups-1440-semantic-failed.png") });
    }
    assert.deepEqual(errors, []);
  } finally { await app?.close(); }
});
