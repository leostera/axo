import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { chromePath, hostId, listed, now, record, sid, startApp, startCloud } from "./fake-cloud.mjs";

test("Earlier fits the sidebar and both links open the complete filterable list", {
  skip: !existsSync(chromePath) && "Set CHROME_PATH to run this browser test", timeout: 60_000,
}, async () => {
  const serverId = sid(101);
  const hosts = [
    { hostId, hostGeneration: sid(100), label: "Desk Mac", hostKind: "macos", online: true, lastSeenAt: now },
    { hostId: serverId, hostGeneration: sid(102), label: "Starbase", hostKind: "linux", online: true, lastSeenAt: now },
  ];
  const yesterday = Math.floor(Date.now() / 1000) - 86_400;
  const older = (n, name, computer = hostId) => {
    const row = listed(sid(n), name, 1);
    row.hostId = computer;
    row.metadata.lastMessageAt = yesterday - n;
    return row;
  };
  const sessions = [
    listed(sid(1), "Current", 1),
    ...Array.from({ length: 996 }, (_, i) => older(i + 2, `Build ${i + 1}`)),
    older(998, "Spock baseline"), older(999, "Spock replay", serverId), older(1000, "Release", serverId),
  ];
  sessions[998].metadata.folderName = "timers";
  sessions[998].metadata.agent = "codex";
  const transcripts = new Map(sessions.map(row => [row.sessionId, [record(1, { role: "user", content: row.metadata.name })]]));
  const app = await startApp(await startCloud(transcripts, sessions, { hosts }));
  try {
    const page = await app.browser.newPage({ viewport: { width: 1200, height: 800 } });
    const base = `${app.appUrl}/__tests__/chat`;
    await page.goto(`${base}/${hostId}/${sid(1)}`, { waitUntil: "networkidle" });
    const earlier = page.getByRole("region", { name: "Earlier" }).locator(".chat-row-name");
    const initial = await earlier.count();
    assert.ok(initial > 0 && initial < 50);
    const navigation = page.getByRole("navigation", { name: "Chats" });
    const sessionsLink = navigation.getByRole("link", { name: "Sessions", exact: true });
    const showAll = navigation.getByRole("link", { name: "Show all" });
    assert.equal(await sessionsLink.getAttribute("href"), await showAll.getAttribute("href"));
    await page.setViewportSize({ width: 1200, height: 600 });
    await page.waitForFunction(n => document.querySelectorAll('[aria-label="Earlier"] .chat-row').length < n, initial);
    assert.ok(await earlier.count() > 0);
    assert.ok(await page.locator(".chat-list").evaluate(list => list.scrollHeight <= list.clientHeight));
    await page.setViewportSize({ width: 1200, height: 2250 });
    await earlier.nth(49).waitFor();
    assert.equal(await earlier.count(), 50);
    assert.equal(await earlier.last().textContent(), "Build 50");
    await page.setViewportSize({ width: 1200, height: 800 });
    await showAll.click();
    await page.getByRole("heading", { name: "Sessions", exact: true }).waitFor();
    assert.equal(new URL(page.url()).pathname, "/__tests__/chat/sessions/");

    const search = page.getByRole("searchbox", { name: "Search sessions" });
    const computer = page.getByRole("combobox", { name: "Computer" });
    const list = page.getByRole("region", { name: "All sessions" });
    const replay = list.getByRole("link", { name: /Spock replay/ });
    const baseline = list.getByRole("link", { name: /Spock baseline/ });
    assert.equal(await list.getByRole("link").count(), 50);
    await list.getByRole("button", { name: "Next page" }).click();
    await list.getByText("51–100 of 1000").waitFor();
    await search.fill("spock");
    await baseline.waitFor();
    await computer.selectOption(serverId);
    await baseline.waitFor({ state: "hidden" });
    const checkFilters = async () => {
      await replay.waitFor();
      assert.equal(new URL(page.url()).searchParams.get("q"), "spock");
      assert.equal(await search.inputValue(), "spock");
      assert.equal(await computer.inputValue(), serverId);
      assert.equal(await baseline.count(), 0);
      assert.equal(await list.getByRole("link", { name: /Release/ }).count(), 0);
    };
    await checkFilters();
    await replay.click();
    await page.waitForURL(`${base}/${serverId}/${sid(999)}`);
    await page.getByRole("heading", { name: "Spock replay", exact: true }).waitFor();
    await page.goBack();
    await checkFilters();
    await page.reload();
    await checkFilters();
    await list.getByRole("button", { name: "Clear filters" }).click();
    await list.getByRole("button", { name: /^Earlier/ }).click();
    await list.getByText("1–50 of 999").waitFor();
    await list.getByRole("button", { name: "Close sessions" }).click();
    await search.waitFor({ state: "hidden" });
    await navigation.getByRole("button", { name: /^Earlier/ }).click();
    await showAll.waitFor({ state: "hidden" });
    await sessionsLink.click();
    await list.getByText("1–50 of 1000").waitFor();
    await list.getByRole("combobox", { name: "Agent" }).selectOption("codex");
    await search.fill("TIMERS starbase");
    await replay.waitFor();
    await list.getByRole("button", { name: "Actions for Spock replay" }).click();
    await list.getByRole("menuitem", { name: "Pin to the top" }).click();
    await list.getByRole("button", { name: /^Pinned/ }).click();
    await replay.waitFor();
    await list.getByRole("combobox", { name: "Status" }).selectOption("working");
    await list.getByText("No matching sessions").waitFor();
  } finally { await app.close(); }
});
