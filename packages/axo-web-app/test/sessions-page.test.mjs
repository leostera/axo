import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { chromePath, hostId, listed, now, record, sid, startApp, startCloud } from "./fake-cloud.mjs";

test("Sessions fit the sidebar and both links open the complete filterable list", {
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
    const sidebarRows = page.getByRole("region", { name: "Sessions", exact: true }).locator(".chat-row-name");
    await sidebarRows.first().waitFor();
    const initial = await sidebarRows.count();
    assert.ok(initial > 0 && initial < 50);
    const navigation = page.getByRole("navigation", { name: "Chats" });
    const sessionsLink = navigation.getByRole("link", { name: "Sessions", exact: true });
    const showAll = navigation.getByRole("link", { name: "Show all" });
    assert.equal(await sessionsLink.getAttribute("href"), await showAll.getAttribute("href"));
    await page.setViewportSize({ width: 1200, height: 600 });
    await page.waitForFunction(n => document.querySelectorAll('[aria-label="Sessions"] .chat-row').length < n, initial);
    assert.ok(await sidebarRows.count() > 0);
    assert.ok(await page.locator(".chat-list").evaluate(list => list.scrollHeight <= list.clientHeight));
    await page.setViewportSize({ width: 1200, height: 2250 });
    await sidebarRows.nth(49).waitFor();
    assert.equal(await sidebarRows.count(), 50);
    assert.equal(await sidebarRows.first().textContent(), "Current");
    assert.equal(await sidebarRows.last().textContent(), "Build 49");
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
    await navigation.getByRole("button", { name: "Sessions", exact: true }).click();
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

test("a silent command stays visibly working across sidebar groups and Sessions until the host settles it", {
  skip: !existsSync(chromePath) && "Set CHROME_PATH to run this browser test", timeout: 60_000,
}, async () => {
  const id = sid(1);
  const history = [
    record(1, { role: "user", content: "Build the release" }),
    record(2, { role: "assistant", timestamp: Date.now(), content: [
      { type: "toolCall", id: "build", name: "bash", arguments: { command: "cargo build --release" } },
    ] }),
  ];
  const cloud = await startCloud(new Map([[id, history]]), [listed(id, "Release", 2)]);
  const app = await startApp(cloud);
  try {
    const page = await app.browser.newPage({ viewport: { width: 1100, height: 800 } });
    await page.emulateMedia({ colorScheme: "light", reducedMotion: "no-preference" });
    await page.clock.install();
    await page.goto(`${app.appUrl}/__tests__/chat/${hostId}/${id}`, { waitUntil: "networkidle" });
    const nav = page.getByRole("navigation", { name: "Chats" });
    const spinner = nav.getByRole("img", { name: "Working" });
    assert.equal(await spinner.count(), 0);
    const age = nav.locator(".chat-row-age");
    const title = nav.locator(".chat-row-name");
    const titleWidth = (await title.boundingBox()).width;
    const centerX = async locator => {
      const { x, width } = await locator.boundingBox();
      return x + width / 2;
    };
    const timeX = await centerX(age);
    const pin = nav.locator(".chat-row-pin");
    const archive = nav.locator(".chat-row-archive");
    const slot = nav.locator(".chat-row-marker");
    const opacity = locator => locator.evaluate(el => getComputedStyle(el).opacity);
    const checkActions = async () => {
      await title.hover();
      assert.equal(await opacity(slot), "0");
      assert.equal(await opacity(pin), "1");
      assert.equal(await opacity(archive), "1");
      assert.ok(Math.abs(await centerX(archive) - timeX) < 1);
      assert.ok(await centerX(pin) < timeX);
      await page.mouse.move(0, 0);
      assert.equal(await opacity(slot), "1");
      assert.equal(await opacity(pin), "0");
      assert.equal(await opacity(archive), "0");
    };
    await checkActions();
    assert.ok(timeX > await centerX(title));
    cloud.status(id, "working");
    await spinner.waitFor();
    assert.equal((await title.boundingBox()).width, titleWidth);
    assert.ok(Math.abs(await centerX(spinner) - timeX) < 1);
    await page.getByLabel("Running", { exact: true }).waitFor();
    await page.clock.fastForward(2 * 60 * 60_000);
    await nav.locator('.chat-row-archive[title*="2h ago"]').waitFor();
    await checkActions();
    assert.equal(await nav.locator(".chat-row-age").count(), 0);
    await nav.getByRole("region", { name: "Sessions", exact: true }).getByRole("img", { name: "Working" }).waitFor();
    assert.equal(await spinner.evaluate(el => getComputedStyle(el).animationIterationCount), "infinite");
    await page.getByTestId("agent-activity").getByText("Using tools…").waitFor();
    await nav.getByRole("link", { name: "Sessions" }).click();
    const list = page.getByRole("region", { name: "All sessions" });
    const row = list.getByRole("link", { name: /Release/ });
    await row.locator(".spinner").waitFor();
    await list.getByRole("button", { name: "Actions for Release" }).click();
    await page.getByRole("menuitem", { name: "Pin to the top" }).click();
    await nav.getByRole("region", { name: "Pinned" }).getByRole("img", { name: "Working" }).waitFor();
    // A new message and a pending request change the color, never the marker's position.
    const checkMarker = async (shape, tone) => {
      for (const slot of [nav.locator(".chat-row-marker"), row.locator(".sessions-marker")]) {
        const marker = slot.locator(`.${shape}[data-tone="${tone}"]`);
        await marker.waitFor();
        if (await slot.evaluate(el => el.classList.contains("chat-row-marker"))) {
          assert.ok(Math.abs(await centerX(marker) - timeX) < 1);
        }
        assert.equal(await slot.locator(":scope > *").count(), 1);
        const color = await marker.evaluate(el => getComputedStyle(el).color);
        if (tone === "attention") assert.equal(color, "rgb(255, 59, 48)");
        if (tone === "unread") assert.equal(color, "rgb(0, 122, 255)");
      }
    };
    const filter = list.getByRole("combobox", { name: "Status" });
    await filter.selectOption("working");
    await checkMarker("spinner", "seen");
    const time = await page.evaluate(() => Date.now());
    cloud.activity(id, Math.floor(time / 1000));
    await checkMarker("spinner", "unread");
    const ask = number => cloud.ask({ id: sid(number), sessionId: id, kind: "confirm", askedBy: "agent",
      message: "Run release checks?", createdAt: time, expiresAt: time + 300_000 });
    ask(10);
    await checkMarker("spinner", "attention");
    await checkActions();
    await filter.selectOption("needsAttention");
    await checkMarker("spinner", "attention");
    cloud.settle(sid(10));
    await list.getByText("No matching sessions").waitFor();
    await filter.selectOption("working");
    await checkMarker("spinner", "unread");
    ask(11);
    await checkMarker("spinner", "attention");
    cloud.status(id, "ready");
    await list.getByText("No matching sessions").waitFor();
    await list.getByRole("button", { name: "Clear filters" }).click();
    await checkMarker("status-dot", "attention");
    cloud.settle(sid(11));
    await checkMarker("status-dot", "unread");
    await checkActions();
    await row.getByText("Ready").waitFor();
    await nav.getByRole("button", { name: "Mark all read" }).click();
    await nav.locator(".status-dot").waitFor({ state: "detached" });
    await nav.locator(".chat-row-marker .chat-row-age").waitFor();
    assert.equal(await row.locator(".spinner, .status-dot").count(), 0);
  } finally { await app.close(); }
});

test("search and Sessions show each reported agent logo and leave older sessions unbranded", {
  skip: !existsSync(chromePath) && "Set CHROME_PATH to run this browser test", timeout: 60_000,
}, async () => {
  const agents = ["pi", "codex", "opencode", "claude-code"];
  const sessions = [...agents, undefined].map((agent, i) => {
    const row = listed(sid(i + 1), `Build ${i + 1}`, 1);
    if (agent) row.metadata.agent = agent;
    return row;
  });
  const transcripts = new Map(sessions.map(row => [row.sessionId, [record(1, { role: "user", content: row.metadata.name })]]));
  const app = await startApp(await startCloud(transcripts, sessions));
  try {
    const page = await app.browser.newPage({ viewport: { width: 1200, height: 800 } });
    await page.goto(`${app.appUrl}/__tests__/chat/${hostId}/${sid(1)}`, { waitUntil: "networkidle" });
    const checkBrands = async selector => {
      const logos = page.locator(`${selector} [data-brand]`);
      await logos.first().waitFor();
      assert.deepEqual((await logos.evaluateAll(els => els.map(el => el.dataset.brand))).sort(), [...agents].sort());
      for (const logo of await logos.all()) assert.ok(await logo.isVisible());
    };
    await page.locator(".conversation-header").getByText("Build 1", { exact: true }).waitFor();
    assert.equal(await page.locator(".conversation-header [data-brand]").count(), 0);
    await page.getByRole("button", { name: "Search chats", exact: true }).click();
    await checkBrands(".search-result .agent-logo");
    await page.keyboard.press("Escape");
    await page.getByRole("link", { name: "Sessions", exact: true }).click();
    await page.locator(".sessions-agent").getByText("Unknown").waitFor();
    for (const width of [1200, 390, 320]) {
      await page.setViewportSize({ width, height: 800 });
      await checkBrands(".sessions-agent");
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    }
  } finally { await app.close(); }
});

test("desktop sidebar gives its space to the current view and leaves mobile navigation independent", {
  skip: !existsSync(chromePath) && "Set CHROME_PATH to run this browser test", timeout: 60_000,
}, async () => {
  const transcripts = new Map([[sid(1), [record(1, { role: "user", content: "First" })]]]);
  const cloud = await startCloud(transcripts, [listed(sid(1), "Build", 1)]);
  const app = await startApp(cloud);
  try {
    const desktop = { width: 1200, height: 800 };
    const page = await app.browser.newPage({ viewport: desktop });
    page.setDefaultTimeout(6000);
    const base = app.appUrl + "/__tests__/chat";
    const button = name => page.getByRole("button", { name, exact: true });
    const show = button("Show sidebar");
    const hide = button("Hide sidebar");
    const chats = page.getByRole("navigation", { name: "Chats" });
    const content = page.locator(".layer-conversation");

    cloud.pause();
    await page.goto(base + "/" + hostId + "/" + sid(1));
    await chats.waitFor();
    await hide.press("Enter");
    await show.waitFor();
    await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Show sidebar");
    cloud.resume();
    await page.getByText("First", { exact: true }).waitFor();
    assert.ok(await show.evaluate(button => document.activeElement === button));
    assert.equal(await chats.count(), 0);
    assert.equal((await content.boundingBox()).width, desktop.width);
    await button("Chat info").click();
    await page.getByRole("complementary", { name: "Chat info" }).waitFor();
    assert.equal((await content.boundingBox()).x, 0);

    await page.reload();
    await show.waitFor();
    await page.setViewportSize({ width: 390, height: 800 });
    await button("Chats menu").click();
    await chats.waitFor();
    assert.equal(await hide.count(), 0);
    await button("Conversation").click();
    await page.setViewportSize(desktop);
    await show.waitFor();

    await page.goto(base + "/sessions/");
    await page.getByRole("heading", { name: "Sessions", exact: true }).waitFor();
    await show.click();
    await chats.waitFor();
    assert.ok((await content.boundingBox()).x > 0);
    await page.reload();
    await hide.waitFor();
  } finally { await app.close(); }
});
