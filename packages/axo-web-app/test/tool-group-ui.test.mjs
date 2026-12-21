// Regression for fleet/MCP labels and both folded/open tool layouts at phone and desktop widths.
// AXO_WEB_SHOTS=<dir> writes the actual rendered cards for visual review.
import assert from "node:assert/strict";
import { existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { chromePath, hostId, listed, record, sid, startApp, startCloud } from "./fake-cloud.mjs";

const chat = sid(1);
const fleet = ["hosts_list", "projects_list", "agents_list"];
const long = Array.from({ length: 6 }, (_, n) => `mcp__github__list_prs_${n}_${"very_long_tool_name_".repeat(12)}`);
function transcript() {
  const messages = [{ role: "user", content: [{ type: "text", text: "Check the fleet and pull requests." }] }];
  for (const [index, names] of [fleet, long].entries()) {
    messages.push({ role: "assistant", timestamp: 1_700_000_000_000 + index, content: [
      { type: "text", text: index === 0 ? "Checking the fleet." : "Checking pull requests." },
      ...names.map((name, n) => ({ type: "toolCall", id: `t-${index}-${n}`, name, arguments: { query: "all" } })),
    ] });
    for (const [n, name] of names.entries()) messages.push({ role: "toolResult", toolCallId: `t-${index}-${n}`, toolName: name,
      content: [{ type: "text", text: "Done: no changes needed. " + "long_unbroken_output_".repeat(40) }] });
  }
  messages.push({ role: "assistant", timestamp: 1_700_000_000_003, content: [
    { type: "text", text: "One more check." },
    { type: "toolCall", id: "running", name: "agents_get", arguments: { agentId: "example" } },
  ] });
  return messages.map((message, index) => record(index + 1, message));
}

test("fleet and MCP groups stay readable without horizontal overflow on mobile and desktop", {
  skip: !existsSync(chromePath) && "Set CHROME_PATH to Chrome/Chromium",
  timeout: 120_000,
}, async () => {
  const cloud = await startCloud(new Map([[chat, transcript()]]), [{ ...listed(chat, "Tool groups", 15), status: "working" }]);
  const shots = process.env.AXO_WEB_SHOTS;
  if (shots) mkdirSync(shots, { recursive: true });
  let app;
  try {
    app = await startApp(cloud);
    const page = await app.browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`${app.appUrl}/__tests__/chat/${hostId}/${chat}`, { waitUntil: "networkidle" });
    const titles = page.getByTestId("tool-group-title");
    await titles.first().waitFor();
    assert.equal(await titles.first().innerText(), "Listed hosts, projects, and agents");
    assert.ok((await titles.nth(1).innerText()).endsWith(" · +3 more"));
    assert.ok((await titles.nth(1).innerText()).length < 200);
    const names = await page.locator(".tool-row .tool-name").allTextContents();
    assert.deepEqual(names.slice(0, 3), ["List hosts", "List projects", "List agents"]);
    assert.ok(names.every(name => !name.includes("_")), names.join("\n"));
    await page.getByText("Checking agent…", { exact: true }).waitFor();
    const fleetRow = page.locator('.tool-row[title="hosts_list"]');
    assert.equal(await fleetRow.locator(".tool-name").getAttribute("title"), "hosts_list");
    const longRow = page.locator(".tool-row").nth(3);

    for (const width of [320, 375, 768, 1440]) {
      await page.setViewportSize({ width, height: 1000 });
      await page.waitForFunction(wide => document.querySelector(".stack")?.classList.contains("wide") === wide, width >= 900);
      for (const open of [false, true]) {
        if (open) {
          await fleetRow.click();
          await longRow.click();
          assert.equal(await fleetRow.locator("..").getByLabel("Tool identifier", { exact: true }).innerText(), "hosts_list");
          assert.equal(await longRow.locator("..").getByLabel("Tool identifier", { exact: true }).innerText(), long[0]);
        }
        // Scroll containers must fit; ellipsized text itself intentionally has scrollWidth > clientWidth.
        const layout = await page.evaluate(() => {
          const overflow = [...document.querySelectorAll(".tool-card, .tool-group-heading, .tool-row, .tool-body")]
            .filter(element => element.scrollWidth > element.clientWidth)
            .map(element => ({ class: element.className, scroll: element.scrollWidth, client: element.clientWidth }));
          const collisions = [...document.querySelectorAll(".tool-row")].filter(row => {
            const name = row.querySelector(".tool-name").getBoundingClientRect();
            const status = row.querySelector(".tool-status").getBoundingClientRect();
            const chevron = row.lastElementChild.getBoundingClientRect();
            const bounds = row.getBoundingClientRect();
            return name.right > status.left || status.right > chevron.left || chevron.right > bounds.right - 4;
          }).length;
          const summary = document.querySelectorAll(".tool-group-title")[1];
          const style = getComputedStyle(summary);
          const name = document.querySelectorAll(".tool-name")[3];
          return { overflow, collisions, pageFits: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
            summaryClipped: summary.scrollWidth > summary.clientWidth, nameClipped: name.scrollWidth > name.clientWidth,
            ellipsis: style.textOverflow, nowrap: style.whiteSpace, hidden: style.overflow };
        });
        assert.deepEqual(layout.overflow, [], `${width}px ${open ? "open" : "folded"}: ${JSON.stringify(layout)}`);
        assert.equal(layout.collisions, 0, `${width}px: status and chevron never collide with labels`);
        assert.ok(layout.pageFits, `${width}px: the document never scrolls horizontally`);
        assert.ok(layout.summaryClipped && layout.nameClipped, `${width}px: stress labels exercise real truncation`);
        assert.equal(layout.ellipsis, "ellipsis");
        assert.equal(layout.nowrap, "nowrap");
        assert.equal(layout.hidden, "hidden");
        if (shots) {
          await titles.first().scrollIntoViewIfNeeded();
          await page.screenshot({ path: resolve(shots, `tool-groups-${width}-${open ? "open" : "folded"}.png`) });
        }
        if (open) { await fleetRow.click(); await longRow.click(); }
      }
    }
    assert.deepEqual(errors, []);
  } finally { await app?.close(); }
});
