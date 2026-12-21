import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { chromePath, hostId, listed, now, record, sid, startApp, startCloud } from "./fake-cloud.mjs";

test("directory defaults stabilize Working and Active rows but explicit sort choices win", {
  skip: !existsSync(chromePath) && "Set CHROME_PATH to run this browser test", timeout: 60_000,
}, async () => {
  const seconds = Math.floor(Date.now() / 1000);
  const sessions = ["Zulu", "  alpha", "Build 10", "build 2", "Idle newer", "Idle older"].map((name, index) => {
    const row = listed(sid(index + 1), name, 1);
    row.status = index < 3 ? "working" : index === 3 ? "starting" : "ready";
    row.metadata.createdAt = seconds - index;
    row.metadata.lastMessageAt = seconds - index;
    return row;
  });
  const cloud = await startCloud(new Map(sessions.map(row => [row.sessionId, [record(1, { role: "user", content: "hi" })]])), sessions);
  const app = await startApp(cloud);
  try {
    const page = await app.browser.newPage();
    await page.goto(`${app.appUrl}/__tests__/chat/sessions/`, { waitUntil: "networkidle" });
    const list = page.getByRole("region", { name: "All sessions" });
    const rows = list.locator(".sessions-name > span[title]");
    const names = async () => (await rows.allTextContents()).map(name => name.trim());
    const alphabetical = ["alpha", "build 2", "Build 10", "Zulu"];
    await rows.nth(5).waitFor();
    assert.deepEqual(await names(), [...alphabetical, "Idle newer", "Idle older"]);
    await list.getByRole("button", { name: /^Active/ }).click();
    assert.deepEqual(await names(), [...alphabetical, "Idle newer", "Idle older"]);
    const status = list.getByRole("combobox", { name: "Status" });
    await status.selectOption("working");
    assert.deepEqual(await names(), alphabetical);
    cloud.metadata(sid(3), { lastMessageAt: seconds + 100, statusText: "Activity tick" });
    await list.getByText("Activity tick", { exact: true }).waitFor();
    assert.deepEqual(await names(), alphabetical);
    const sort = list.getByRole("combobox", { name: "Sort sessions" });
    await sort.selectOption("activity");
    assert.deepEqual(await names(), ["Build 10", "Zulu", "alpha", "build 2"]);
    cloud.activity(sid(1), seconds + 200);
    await page.waitForFunction(() => document.querySelector(".sessions-name > span[title]")?.textContent === "Zulu");
    assert.deepEqual(await names(), ["Zulu", "Build 10", "alpha", "build 2"]);
    await sort.selectOption("created");
    assert.deepEqual(await names(), ["Zulu", "alpha", "Build 10", "build 2"]);
    await sort.selectOption("name");
    assert.deepEqual(await names(), alphabetical);
    await page.reload({ waitUntil: "networkidle" });
    await rows.nth(3).waitFor();
    assert.equal(await sort.inputValue(), "name");
    assert.deepEqual(await names(), alphabetical);
    await sort.selectOption("default");
    assert.equal(new URL(page.url()).searchParams.has("sort"), false);
    assert.deepEqual(await names(), alphabetical);
  } finally { await app.close(); }
});

test("optional purpose and status text render live without replacing names or activity", {
  skip: !existsSync(chromePath) && "Set CHROME_PATH to run this browser test", timeout: 60_000,
}, async () => {
  const id = sid(1), memberId = sid(2), projectId = sid(74);
  const member = listed(memberId, "Layout review", 1);
  member.metadata.purpose = "Review compact session layouts";
  member.metadata.statusText = "Checking the workspace";
  member.status = "working";
  const cloud = await startCloud(new Map([
    [id, [record(1, { role: "user", content: "Ship the web UI" })]],
    [memberId, [record(1, { role: "user", content: "Review the layouts" })]],
  ]), [listed(id, "Release", 1), member], { projects: [{
    id: projectId, name: "Web polish", icon: "cube", instructions: "", pinned: true, archived: false,
    sessions: [{ hostId, sessionId: memberId }],
  }] });
  const app = await startApp(cloud);
  try {
    const page = await app.browser.newPage({ viewport: { width: 1200, height: 800 } });
    const base = `${app.appUrl}/__tests__/chat`;
    await page.goto(`${base}/${hostId}/${id}`, { waitUntil: "networkidle" });
    const row = page.locator(".chat-row").filter({ hasText: "Release" });
    const header = page.locator(".conversation-header");
    await row.waitFor();
    assert.equal(await row.locator(".session-details").count(), 0);
    assert.equal(await header.locator(".session-details").count(), 0);
    const rowHeight = (await row.boundingBox()).height;
    const headerHeight = (await header.boundingBox()).height;
    const purpose = "Ship a compact session overview with readable context across every workspace and narrow screen";
    const statusText = "Running <checks> & reviewing layouts";
    cloud.metadata(id, { purpose, statusText });
    for (const surface of [row, header]) {
      await surface.getByText(statusText, { exact: true }).waitFor();
      assert.equal(await surface.locator(".session-purpose").textContent(), purpose);
      assert.equal(await surface.locator(".session-purpose").getAttribute("title"), `Purpose: ${purpose}`);
      assert.equal(await surface.locator(".session-status-text").getAttribute("title"), `Status: ${statusText}`);
      assert.equal(await surface.locator("checks").count(), 0, "context renders as text, never markup");
    }
    assert.equal((await row.boundingBox()).height, rowHeight);
    assert.equal((await header.boundingBox()).height, headerHeight);
    await page.getByRole("heading", { name: "Release", exact: true }).waitFor();
    assert.equal(await row.locator(".chat-row-marker").count(), 1);
    assert.ok(await row.locator(".session-purpose").evaluate(el => el.scrollWidth > el.clientWidth
      && getComputedStyle(el).textOverflow === "ellipsis"));

    cloud.metadata(id, { statusText: "Ready for review" });
    await header.getByText("Ready for review", { exact: true }).waitFor();
    await page.getByRole("navigation", { name: "Chats" }).getByRole("link", { name: "Sessions", exact: true }).click();
    const directoryRow = page.locator(".sessions-row").filter({ hasText: "Release" });
    await directoryRow.getByText("Ready for review", { exact: true }).waitFor();
    assert.equal(await directoryRow.locator(".session-purpose").textContent(), purpose);
    assert.equal(await directoryRow.locator(".sessions-state").textContent(), "Ready");
    cloud.metadata(id, { statusText: undefined });
    await directoryRow.locator(".session-status-text").waitFor({ state: "hidden" });
    assert.equal(await directoryRow.locator(".session-purpose").textContent(), purpose);
    cloud.metadata(id, { purpose: undefined, statusText: undefined });
    await directoryRow.locator(".session-details").waitFor({ state: "hidden" });
    await row.locator(".session-details").waitFor({ state: "hidden" });
    await directoryRow.getByRole("link").click();
    await header.locator(".session-details").waitFor({ state: "hidden" });
    assert.equal((await header.boundingBox()).height, headerHeight);

    await page.goto(`${base}/projects/${projectId}/`, { waitUntil: "networkidle" });
    const workspace = page.getByRole("complementary", { name: "Workspace" });
    const memberRow = workspace.locator(".project-member").filter({ hasText: "Layout review" });
    await memberRow.getByText("Checking the workspace", { exact: true }).waitFor();
    assert.equal(await memberRow.locator(".session-purpose").textContent(), member.metadata.purpose);
    assert.equal(await memberRow.getByRole("img", { name: "Working", exact: true }).count(), 1);
    await memberRow.click();
    await header.getByText("Checking the workspace", { exact: true }).waitFor();
    cloud.metadata(memberId, { purpose: undefined, statusText: "Final checks" });
    await memberRow.getByText("Final checks", { exact: true }).waitFor();
    assert.equal(await memberRow.locator(".session-purpose").count(), 0);
    await header.getByText("Final checks", { exact: true }).waitFor();
    await workspace.getByRole("button", { name: "Close workspace", exact: true }).click();
    await page.setViewportSize({ width: 390, height: 844 });
    await header.locator(".session-status-text").waitFor();
    assert.ok(await header.evaluate(el => el.scrollWidth <= el.clientWidth), "context never widens the header");
    cloud.metadata(memberId, { statusText: undefined });
    await header.locator(".session-details").waitFor({ state: "hidden" });
  } finally { await app.close(); }
});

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
      const rowNameBox = await row.locator(".sessions-name").boundingBox();
      for (const slot of [nav.locator(".chat-row-marker"), row.locator(".sessions-marker")]) {
        const marker = slot.locator(`.${shape}[data-tone="${tone}"]`);
        await marker.waitFor();
        if (await slot.evaluate(el => el.classList.contains("chat-row-marker"))) {
          assert.ok(Math.abs(await centerX(marker) - timeX) < 1);
        } else {
          const markerBox = await marker.boundingBox();
          assert.ok(markerBox.x >= rowNameBox.x + rowNameBox.width, "sessions marker stays on the right of the session title");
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

test("a session keeps the question and selected choices in place after an indefinite wait and reload", {
  skip: !existsSync(chromePath) && "Set CHROME_PATH to run this browser test", timeout: 60_000,
}, async () => {
  const sessionId = sid(1);
  const before = "The latest build passed all release checks.";
  const after = "The build is signed and ready to distribute.";
  const message = "Who should receive this build, and on which devices?";
  const cloud = await startCloud(new Map([
    [sessionId, [record(1, { role: "user", content: "Help me plan the next beta release." }), record(2, { role: "assistant", content: before })]],
    [sid(2), [record(1, { role: "user", content: "Review the onboarding guide." })]],
  ]), [listed(sessionId, "Beta release", 2), listed(sid(2), "Documentation", 1)]);
  const app = await startApp(cloud);
  try {
    const page = await app.browser.newPage({ viewport: { width: 1180, height: 780 }, reducedMotion: "reduce" });
    await page.clock.install();
    await page.goto(`${app.appUrl}/__tests__/chat/${hostId}/${sessionId}`, { waitUntil: "networkidle" });
    const transcript = page.getByTestId("transcript");
    const form = transcript.getByRole("form", { name: "Beta rollout" });
    const answer = transcript.getByRole("group", { name: "Answered question" });
    await transcript.getByText(before, { exact: true }).waitFor();
    await page.evaluate(() => {
      const schedule = window.setTimeout;
      window.oversizedTimers = [];
      window.setTimeout = (fn, delay, ...args) => {
        if (delay > 2 ** 31 - 1) window.oversizedTimers.push(delay);
        return schedule(fn, delay, ...args);
      };
    });
    cloud.ask({
      id: sid(10), sessionId, askedBy: "agent", kind: "form", title: "Beta rollout", message,
      // The host represents timeoutMs: 0 as a far-future expiry on the wire.
      createdAt: Date.now(), expiresAt: 253_402_300_799_999,
      form: { requestedSchema: { type: "object", required: ["audience", "devices"], properties: {
        audience: { type: "string", title: "Audience", enum: ["staff", "all"], enumNames: ["Internal testers", "Public beta"] },
        devices: { type: "array", title: "Devices", items: { anyOf: [
          { const: "desktop", title: "Mac" }, { const: "phone", title: "iPhone" }, { const: "tablet", title: "iPad" },
        ] } },
      } } },
    });
    await form.waitFor();
    await page.clock.fastForward(60 * 60_000);
    await form.getByRole("combobox", { name: "Audience" }).selectOption({ label: "Internal testers" });
    await form.getByRole("checkbox", { name: "Mac" }).check();
    await form.getByRole("checkbox", { name: "iPhone" }).check();
    // This record arrives after the question but before its resolution.
    cloud.write(sessionId, { role: "assistant", content: after });
    await transcript.getByText(after, { exact: true }).waitFor();
    cloud.holdAnswers();
    await form.getByRole("button", { name: "Submit" }).click();
    await answer.getByText("Submitted", { exact: true }).waitFor();
    assert.deepEqual(cloud.answers, [{ hostId, elicitationId: sid(10), action: "accept", content: { audience: "staff", devices: ["desktop", "phone"] } }]);
    cloud.releaseAnswers();
    const checkAnswer = async () => {
      await answer.getByText("Internal testers", { exact: true }).waitFor();
      assert.equal(await answer.count(), 1);
      assert.equal(await form.count(), 0);
      assert.equal(await answer.locator("button, input, select").count(), 0);
      assert.deepEqual(await answer.locator("dt").allTextContents(), ["Audience", "Devices"]);
      assert.deepEqual(await answer.locator("dd > span").allTextContents(), ["Internal testers", "Mac, iPhone"]);
      const text = await transcript.innerText();
      assert.ok(text.includes(before) && text.indexOf(before) < text.indexOf(message) && text.indexOf(message) < text.indexOf(after));
    };
    await checkAnswer();
    assert.deepEqual(await page.evaluate(() => window.oversizedTimers), []);
    const other = answer.getByText("iPad", { exact: true });
    assert.equal(await other.isVisible(), false);
    await answer.locator("details").filter({ hasText: "iPad" }).getByText("Other choices").click();
    await other.waitFor();
    await page.reload({ waitUntil: "networkidle" });
    await checkAnswer();
    const output = process.env.TEST_UNDECLARED_OUTPUTS_DIR;
    if (output) await page.screenshot({ path: resolve(output, "answered.png") });

    const nav = page.getByRole("navigation", { name: "Chats" });
    await nav.getByText("Documentation", { exact: true }).click();
    await transcript.getByText("Review the onboarding guide.", { exact: true }).waitFor();
    assert.equal(await answer.count(), 0);
    assert.equal(await transcript.getByText(message, { exact: true }).count(), 0);
    await nav.getByText("Beta release", { exact: true }).click();
    await checkAnswer();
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

test("live tool execution keeps sidebar, Sessions, Stop button and tool card working despite lagged ready notices", {
  skip: !existsSync(chromePath) && "Set CHROME_PATH to run this browser test", timeout: 60_000,
}, async () => {
  const id = sid(1);
  const history = [
    record(1, { role: "user", content: "Check build" }),
    record(2, { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Ready." }] }),
  ];
  const cloud = await startCloud(new Map([[id, history]]), [listed(id, "Build", 2)]);
  const app = await startApp(cloud);
  try {
    const page = await app.browser.newPage({ viewport: { width: 1100, height: 800 } });
    page.setDefaultTimeout(6000);
    await page.goto(`${app.appUrl}/__tests__/chat/${hostId}/${id}`);
    await page.getByText("Ready.", { exact: true }).waitFor();
    const nav = page.getByRole("navigation", { name: "Chats" });

    // Durable append delivers a live tool call without status("working") ever arriving.
    cloud.write(id, { role: "user", content: "Run test suite" });
    cloud.write(id, {
      role: "assistant",
      stopReason: "toolUse",
      content: [{ type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "pnpm test" } }],
    });
    // A duplicate ready notice (e.g. head/metadata update) must NOT flip the UI to idle.
    cloud.status(id, "ready");

    await page.getByTestId("agent-activity").getByText("Using tools…").waitFor();
    await page.getByLabel("Running", { exact: true }).waitFor();
    assert.equal(await page.getByRole("button", { name: "Stop the reply" }).isEnabled(), true);
    await nav.getByRole("img", { name: "Working" }).waitFor();

    // Sessions page also reports Working, not Ready.
    await nav.getByRole("link", { name: "Sessions" }).click();
    const list = page.getByRole("region", { name: "All sessions" });
    await list.getByRole("link", { name: /Build/ }).getByText("Working", { exact: true }).waitFor();

    // Return to the chat, finish the tool call, then send the terminal assistant reply.
    await nav.locator(".chat-row", { hasText: "Build" }).click();
    cloud.write(id, { role: "toolResult", toolCallId: "tc-1", content: [{ type: "text", text: "ok" }] });
    cloud.status(id, "ready");
    // Still awaiting final assistant reply after toolResult.
    await page.getByTestId("agent-activity").waitFor();
    await nav.getByRole("img", { name: "Working" }).waitFor();

    // Terminal assistant reply settles everything cleanly.
    cloud.write(id, { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "All green." }] });
    await page.getByText("All green.", { exact: true }).waitFor();
    assert.equal(await page.getByTestId("agent-activity").count(), 0);
    assert.equal(await nav.getByRole("img", { name: "Working" }).count(), 0);
  } finally { await app.close(); }
});

