import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { chromePath, hostId, listed, record, sid, startApp, startCloud } from "./fake-cloud.mjs";

for (const width of [1200, 375]) test(`sidebar omits descriptions while directory and workspace keep wrapped descriptions at ${width}px`, {
  skip: !existsSync(chromePath) && "Set CHROME_PATH to run this browser test", timeout: 60_000,
}, async () => {
  const id = sid(1), memberId = sid(2), blankId = sid(3), workingId = sid(4), projectId = sid(74);
  const sessions = [
    listed(id, "Blob payload prototype", 1),
    listed(memberId, "Layout review", 1),
    listed(blankId, "No description", 1),
    listed(workingId, "Active rollout", 1),
  ];
  Object.assign(sessions[0].metadata, { emoji: "👩🏽‍💻", agent: "pi" });
  Object.assign(sessions[1].metadata, { emoji: "🚀", agent: "claude-code" });
  sessions[3].status = "working";
  Object.assign(sessions[3].metadata, { emoji: "⚡", agent: "codex", purpose: "Roll out sidebar updates", statusText: "Verifying desktop rows" });
  const cloud = await startCloud(new Map(sessions.map(row => [row.sessionId, [record(1, { role: "user", content: "Review the prototype" })]])), sessions, {
    projects: [{ id: projectId, name: "Web polish", icon: "cube", instructions: "", pinned: true, archived: false,
      sessions: [{ hostId, sessionId: memberId }] }],
  });
  const app = await startApp(cloud);
  try {
    const page = await app.browser.newPage({ viewport: { width, height: 844 }, reducedMotion: "reduce" });
    page.setDefaultTimeout(8000);
    const base = `${app.appUrl}/__tests__/chat`;
    const purpose = "Minimal surgical prototype making blob payload references readable across sidebar and workspace layouts. ".repeat(2).slice(0, 200);
    const statusText = "Checking narrow screens, timestamps and activity markers without clipping descriptions or changing empty rows. ".repeat(2).slice(0, 200);
    const fullText = purpose + " · " + statusText;
    const preview = fullText.slice(0, 255).trimEnd() + "…";
    const header = page.locator(".conversation-header");
    const screenshot = async name => {
      if (process.env.TEST_UNDECLARED_OUTPUTS_DIR) await page.screenshot({ path: resolve(process.env.TEST_UNDECLARED_OUTPUTS_DIR, `description-${name}-${width}.png`) });
    };
    const checkDescription = async row => {
      const details = row.locator(".session-details");
      await details.getByText(preview, { exact: true }).waitFor();
      assert.equal(await details.getAttribute("title"), fullText);
      assert.ok(Array.from(await details.textContent()).length <= 256);
      assert.ok(await details.evaluate(el => {
        const style = getComputedStyle(el);
        return style.whiteSpace === "normal" && style.overflowWrap === "anywhere"
          && el.clientHeight > parseFloat(style.lineHeight) && el.scrollWidth <= el.clientWidth;
      }), "description wraps without horizontal clipping");
      assert.ok(await row.evaluate(el => el.scrollWidth <= el.clientWidth));
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    };
    await page.goto(`${base}/${hostId}/${id}`, { waitUntil: "networkidle" });
    if (width < 900) await page.getByRole("button", { name: "Chats menu", exact: true }).click();
    const sidebar = page.getByRole("navigation", { name: "Chats" });
    const row = sidebar.locator(".chat-row").filter({ hasText: "Blob payload prototype" });
    const blank = sidebar.locator(".chat-row").filter({ hasText: "No description" });
    const workingRow = sidebar.locator(".chat-row").filter({ hasText: "Active rollout" });
    await row.waitFor();
    await workingRow.waitFor();
    await row.locator(".session-icon-emoji").getByText("👩🏽‍💻", { exact: true }).waitFor();
    await blank.locator(".session-icon > .icon").waitFor(); // Unknown agents keep a quiet generic mark.
    for (const agent of ["pi", "codex", "opencode", "claude-code"]) {
      cloud.metadata(blankId, { agent });
      await blank.locator(`.session-icon [data-brand="${agent}"]`).waitFor();
    }
    const emptyHeight = (await row.boundingBox()).height;
    const blankHeight = (await blank.boundingBox()).height;
    const headerHeight = (await header.boundingBox()).height;
    cloud.metadata(id, { purpose, statusText });
    await header.locator(".session-purpose").getByText(purpose, { exact: true }).waitFor();
    assert.equal(await sidebar.locator(".session-details").count(), 0, "left sidebar never renders session descriptions");
    assert.equal(await row.locator(".chat-row-name").textContent(), "Blob payload prototype");
    assert.equal(await workingRow.locator(".chat-row-name").textContent(), "Active rollout");
    assert.equal((await row.boundingBox()).height, emptyHeight, "sidebar row stays compact single-line when described");
    assert.equal((await workingRow.boundingBox()).height, emptyHeight, "working sidebar row stays compact single-line when described");
    assert.equal((await blank.boundingBox()).height, blankHeight);
    assert.equal((await header.boundingBox()).height, headerHeight);
    const checkCentered = async (row, markerSelector, copySelector) => {
      const marker = await row.locator(markerSelector).boundingBox();
      const copy = await row.locator(copySelector).boundingBox();
      const markerCenter = marker.y + marker.height / 2;
      const copyCenter = copy.y + copy.height / 2;
      assert.ok(Math.abs(markerCenter - copyCenter) < 3, "metadata stays vertically centered on single-line row");
    };
    const checkTopAligned = async (row, markerSelector, copySelector) => {
      const marker = await row.locator(markerSelector).boundingBox();
      const copy = await row.locator(copySelector).boundingBox();
      assert.ok(Math.abs(marker.y - copy.y) < 4, "metadata stays on the title line");
    };
    const checkLeadingIcon = async (row, copySelector, align = checkTopAligned) => {
      await align(row, ".session-icon", copySelector);
      const icon = row.locator(".session-icon");
      const box = await icon.boundingBox();
      const copyEl = row.locator(copySelector);
      const copy = await copyEl.boundingBox();
      const copyPaddingLeft = await copyEl.evaluate(el => parseFloat(getComputedStyle(el).paddingLeft) || 0);
      assert.equal(box.width, 18);
      assert.equal(box.height, 18);
      assert.ok(box.x + box.width <= copy.x && box.x + box.width < copy.x + copyPaddingLeft,
        "session mark is to the left of the title");
      assert.equal(await icon.getAttribute("aria-hidden"), "true", "decorative marks never change row names");
    };
    await checkCentered(row, ".chat-row-marker", ".chat-row-name");
    await checkLeadingIcon(row, ".chat-row-name", checkCentered);
    await checkCentered(workingRow, ".chat-row-marker", ".chat-row-name");
    await checkLeadingIcon(workingRow, ".chat-row-name", checkCentered);
    const fallbackColor = await blank.locator(".session-icon").evaluate(el => getComputedStyle(el).color);
    await row.hover();
    assert.equal((await row.boundingBox()).height, emptyHeight, "hover actions never reflow single-line sidebar rows");
    await page.mouse.move(width - 1, 843);
    await screenshot("sidebar");
    // Selecting another row leaves a real unread dot on the described row, still centered on one line.
    await blank.click();
    await page.getByRole("heading", { name: "No description", exact: true }).waitFor();
    cloud.activity(id, Math.floor(Date.now() / 1000) + 60);
    if (width < 900) await page.getByRole("button", { name: "Chats menu", exact: true }).click();
    await row.getByRole("img", { name: "New activity", exact: true }).waitFor();
    await checkCentered(row, ".chat-row-marker", ".chat-row-name");
    await sidebar.getByRole("link", { name: "Sessions", exact: true }).click();
    const directory = page.locator(".sessions-row").filter({ hasText: "Blob payload prototype" });
    await checkDescription(directory);
    await checkTopAligned(directory, ".sessions-time", ".sessions-name");
    await directory.locator(".session-icon-emoji").getByText("👩🏽‍💻", { exact: true }).waitFor();
    await checkLeadingIcon(directory, ".sessions-name-copy");
    const directoryFallback = page.locator(".sessions-row").filter({ hasText: "No description" }).locator(".session-icon");
    await directoryFallback.locator('[data-brand="claude-code"]').waitFor();
    assert.equal(await directoryFallback.evaluate(el => getComputedStyle(el).color), fallbackColor);
    await screenshot("directory");

    await page.goto(`${base}/${hostId}/${memberId}`, { waitUntil: "networkidle" });
    if (width < 900) await page.getByRole("button", { name: "Open workspace", exact: true }).click();
    const workspace = page.getByRole("complementary", { name: "Workspace" });
    const member = workspace.locator(".project-member");
    await member.waitFor();
    await member.locator(".session-icon-emoji").getByText("🚀", { exact: true }).waitFor();
    await checkLeadingIcon(member, ".project-member-copy");
    const memberHeight = (await member.boundingBox()).height;
    cloud.metadata(memberId, { purpose, statusText });
    await checkDescription(member);
    await checkTopAligned(member, ".project-member-meta", ".project-member-copy");
    await checkLeadingIcon(member, ".project-member-copy");
    assert.ok(await workspace.evaluate(el => el.scrollWidth <= el.clientWidth));
    await page.mouse.move(width - 1, 843);
    await screenshot("workspace");
    const wrappedMemberHeight = (await member.boundingBox()).height;
    cloud.metadata(memberId, { emoji: null });
    await member.locator('.session-icon [data-brand="claude-code"]').waitFor();
    assert.equal(await member.locator(".session-icon-emoji").count(), 0);
    assert.equal(await member.locator(".session-icon").evaluate(el => getComputedStyle(el).color), fallbackColor);
    assert.equal(await member.locator(".session-icon [data-brand]").evaluate(el => getComputedStyle(el).color), fallbackColor, "fallback branding uses the shared muted color");
    await checkLeadingIcon(member, ".project-member-copy");
    assert.equal((await member.boundingBox()).height, wrappedMemberHeight, "changing the mark does not reflow the description");
    await screenshot("workspace-fallback");
    // Unbroken tokens must wrap too, not widen a rail.
    cloud.metadata(memberId, { purpose: "x".repeat(200), statusText: undefined });
    await member.getByText("x".repeat(200), { exact: true }).waitFor();
    assert.ok(await member.evaluate(el => el.scrollWidth <= el.clientWidth));
    assert.ok(await member.locator(".session-details").evaluate(el => el.scrollWidth <= el.clientWidth));
    cloud.metadata(memberId, { purpose: undefined, statusText: undefined });
    await member.locator(".session-details").waitFor({ state: "hidden" });
    assert.equal((await member.boundingBox()).height, memberHeight);
    if (width < 900) await workspace.getByRole("button", { name: "Close workspace", exact: true }).click();
    await page.goto(`${base}/${hostId}/${id}`, { waitUntil: "networkidle" });
    cloud.metadata(id, { purpose: undefined, statusText: undefined });
    await header.locator(".session-details").waitFor({ state: "hidden" });
    if (width < 900) await page.getByRole("button", { name: "Chats menu", exact: true }).click();
    assert.equal(await row.locator(".session-details").count(), 0);
    assert.equal((await row.boundingBox()).height, emptyHeight);
  } finally { await app.close(); }
});
