import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { chromePath, hostId, listed, now, record, sid, startApp, startCloud } from "./fake-cloud.mjs";

const options = { skip: !existsSync(chromePath) && "Set CHROME_PATH to run this browser test", timeout: 60_000 };
const button = (scope, name) => scope.getByRole("button", { name, exact: true });
const link = (scope, name) => scope.getByRole("link", { name, exact: true });
const heading = (page, name) => page.getByRole("heading", { name, exact: true }).waitFor();
async function capture(page, name) {
  if (process.env.TEST_UNDECLARED_OUTPUTS_DIR) await page.screenshot({
    path: resolve(process.env.TEST_UNDECLARED_OUTPUTS_DIR, "projects-" + name + ".png"),
  });
}

async function fixture({ extraProject, sessionContext, projectUsage, extraSessions = [], models } = {}) {
  const hosts = [
    { hostId, hostGeneration: sid(51), label: "Mac Studio", hostKind: "macos", online: true, lastSeenAt: now },
    { hostId: sid(52), hostGeneration: sid(53), label: "Starbase 2", hostKind: "linux", online: true, lastSeenAt: now },
  ];
  const sessions = [
    listed(sid(1), "Spock DST manager", 1),
    { ...listed(sid(2), "Spock replay", 1), hostId: sid(52), status: "working" },
    listed(sid(3), "AlloyKit benchmarks", 1),
    listed(sid(4), "Check timer ordering", 1),
    ...extraSessions,
  ];
  sessions[0].metadata.lastMessageAt -= 86_400; // Earlier, alongside the active replay on the other host.
  const transcripts = new Map(sessions.map(s => [s.sessionId, [record(1, { role: "user", content: s.metadata.name })]]));
  const projects = [{ id: sid(72), name: "AlloyKit", instructions: "", icon: "bolt", sessions: [], pinned: false, archived: false }];
  if (extraProject) projects.push(extraProject);
  const cloud = await startCloud(transcripts, sessions, { hosts, projects, sessionContext, projectUsage, models });
  const app = await startApp(cloud);
  const page = await app.browser.newPage({ viewport: { width: 1200, height: 800 } });
  page.setDefaultTimeout(6000);
  const base = app.appUrl + "/__tests__/chat";
  return { app, cloud, page, base };
}

test("project icons and custom emoji follow the project through settings, tabs and reloads", options, async () => {
  const { app, cloud, page, base } = await fixture();
  const more = scope => button(scope, "More icons and emoji");
  try {
    await page.goto(base + "/projects/");
    await button(page, "New project").click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Project name").fill("KeystoneDB");
    await more(dialog).click();
    await capture(page, "icons-create");
    await button(dialog, "database").click();
    await button(dialog, "Create project").click();
    await page.locator(".conversation-project .symbol-database").waitFor();
    const project = cloud.projectState.projects.find(p => p.name === "KeystoneDB");
    assert.equal(project.symbol, "database");
    const other = await app.browser.newPage();
    await other.goto(base + "/projects/");
    await other.locator(".pinned-project-link .symbol-database").waitFor();
    await button(page, "Project settings").click();
    const settings = page.getByRole("form", { name: "Project settings" });
    const save = button(settings, "Save changes");
    await more(settings).click();
    await capture(page, "icons-settings");
    await button(settings, "🦀").click();
    await button(settings, "Discard changes").click();
    await more(settings).locator(".symbol-database").waitFor();
    await more(settings).click();
    const emoji = settings.getByLabel("Custom emoji");
    for (const invalid of ["hello", "🚀🪐"]) {
      await emoji.fill(invalid);
      await settings.getByText("Use a single emoji.").waitFor();
      assert.equal(await settings.evaluate(form => form.checkValidity()), false);
    }
    await emoji.fill("🇦🇷");
    await button(settings, "Discard changes").click();
    assert.equal(await emoji.inputValue(), "");
    await emoji.fill("👩🏽‍💻");
    await emoji.press("Enter");
    assert.equal(project.symbol, "database");
    await save.click();
    await other.locator(".pinned-project-link .symbol-emoji").filter({ hasText: "👩🏽‍💻" }).waitFor();
    assert.equal(project.symbol, "👩🏽‍💻");
    await page.reload();
    await more(settings).locator(".symbol-emoji").waitFor();
    await page.setViewportSize({ width: 360, height: 780 });
    await more(settings).click();
    await capture(page, "icons-phone");
    assert.ok(await settings.evaluate(form => form.scrollWidth <= form.clientWidth));
    await emoji.press("Escape");
    await button(settings, "bolt").click();
    await save.click();
    await other.locator(".pinned-project-link .symbol-bolt").waitFor();
    assert.equal(project.symbol, undefined);
    assert.equal(project.icon, "bolt");
  } finally { await app.close(); }
});

test("projects keep sessions on their own hosts, sync pins and edits, archive without closing chats", options, async () => {
  const { app, cloud, page, base } = await fixture();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.goto(base);
    const nav = page.getByRole("navigation", { name: "Chats" });
    await link(nav, "Projects").click();
    const dialog = page.getByRole("dialog");
    await button(page, "New project").click();
    await dialog.getByLabel("Project name").fill("Spock");
    await button(dialog, "orbit").click();
    await dialog.getByLabel("Project instructions").fill("Keep the same seed on both hosts.");
    await dialog.getByRole("button", { name: /Spock DST manager/ }).click();
    await dialog.getByRole("button", { name: /Spock replay/ }).click();
    await button(dialog, "2 selected").click();
    await button(dialog, "Back to matches").click();
    await capture(page, "create");
    await button(dialog, "Create project").click();
    await page.locator(".conversation-project").filter({ hasText: "Spock" }).waitFor();
    const project = cloud.projectState.projects.find(p => p.name === "Spock");
    assert.deepEqual(project.sessions, [{ hostId, sessionId: sid(1) }, { hostId: sid(52), sessionId: sid(2) }]);
    const path = base + "/projects/" + project.id + "/";
    assert.equal(page.url(), path);
    await heading(page, "What should we coordinate?");
    await capture(page, "coordinator");
    await button(page, "Sessions 2").click();
    const detail = page.getByRole("region", { name: "Project sessions" });
    assert.equal(await detail.locator(".sessions-row a").count(), 2);
    assert.equal(await nav.locator(".chat-row").filter({ hasText: "Spock" }).count(), 0);
    await nav.locator(".pinned-project-link").getByRole("img", { name: "Working" }).waitFor();
    assert.equal(await nav.locator(".pinned-project-link").textContent(), "Spock");
    await capture(page, "detail");
    await button(detail, "Actions for Spock replay").click();
    await detail.getByRole("menuitem", { name: "Pin to the top" }).click();
    const shortcut = nav.getByRole("region", { name: "Pinned" }).getByText("Spock replay", { exact: true });
    await shortcut.waitFor();
    await button(detail, "Actions for Spock replay").click();
    await detail.getByRole("menuitem", { name: "Unpin", exact: true }).click();
    assert.equal(await nav.locator(".chat-row").filter({ hasText: "Spock" }).count(), 0);
    await page.reload();
    await heading(page, "Spock");
    const other = await app.browser.newPage();
    other.setDefaultTimeout(6000);
    await other.goto(base + "/sessions/");
    await other.locator(".pinned-project-link").filter({ hasText: "Spock" }).waitFor();
    const list = other.getByRole("region", { name: "All sessions" });
    await list.getByText("1–2 of 2").waitFor();
    await button(list, "All 2").waitFor();
    assert.equal(await list.getByRole("link", { name: /Spock/ }).count(), 0);
    await list.getByRole("combobox", { name: "Project" }).selectOption(project.id);
    await list.getByRole("link", { name: /Spock replay/ }).waitFor();
    await button(list, "Clear filters").click();
    await list.getByRole("link", { name: /Check timer ordering/ }).waitFor();
    await button(detail, "Project settings").click();
    const settings = page.getByRole("region", { name: "Project settings" });
    await settings.getByLabel("Project name").fill("Spock DST");
    await button(settings, "Save changes").click();
    await settings.getByText("Saved", { exact: true }).waitFor();
    await capture(page, "settings");
    await other.locator(".pinned-project-link").filter({ hasText: "Spock DST" }).waitFor({ timeout: 5000 });
    await settings.getByLabel("Pin to sidebar").uncheck();
    await button(settings, "Save changes").click();
    await settings.getByText("Saved", { exact: true }).waitFor();
    await button(settings, "Back to project").click();
    await heading(page, "Spock DST");
    assert.equal(await nav.locator(".pinned-project-link").count(), 0);
    await button(detail, "Add sessions").click();
    await dialog.getByRole("button", { name: /Check timer ordering/ }).click();
    await button(dialog, "Add sessions").click();
    await detail.getByText("Check timer ordering", { exact: true }).waitFor();
    await list.getByText("1–1 of 1").waitFor();
    assert.equal(await list.getByRole("link", { name: /Check timer ordering/ }).count(), 0);
    assert.deepEqual(await other.locator(".chat-row-name").allTextContents(), ["AlloyKit benchmarks"]);
    await other.close();
    await button(detail, "Actions for Spock DST manager").click();
    await detail.getByRole("menuitem", { name: "Make coordinator" }).click();
    await button(dialog, "Make coordinator").click();
    await detail.locator(".sessions-row").filter({ hasText: "Spock DST manager" }).getByText(/Coordinator/).waitFor();
    assert.deepEqual(project.coordinator, { hostId, sessionId: sid(1) });
    await button(detail, "Project settings").click();
    await button(settings, "Archive project").click();
    await button(dialog, "Archive project").click();
    await button(settings, "Restore project").waitFor();
    await button(settings, "Back to project").click();
    await detail.waitFor();
    assert.deepEqual(await nav.locator(".chat-row-name").allTextContents(), ["AlloyKit benchmarks"]);
    await link(detail, "All projects").click();
    const directory = page.getByRole("region", { name: "Projects" });
    await directory.getByRole("button", { name: /^Archived/ }).click();
    await link(directory, "Spock DST").click();
    await button(detail, "Project settings").click();
    await button(settings, "Restore project").click();
    await button(dialog, "Restore project").click();
    await button(settings, "Archive project").waitFor();
    await button(settings, "Back to project").click();
    await button(page, "Sessions 3").click();
    await button(detail, "New session").waitFor();
    assert.equal(project.sessions.length, 3);
    assert.equal(cloud.prompts.length, 0);
    assert.deepEqual(errors, []);
  } catch (error) {
    await capture(page, "failure");
    throw error;
  } finally { await app.close(); }
});

test("move a session, find it by project, and start a scoped chat without changing global drafts", options, async () => {
  const { app, cloud, page, base } = await fixture();
  try {
    const nav = page.getByRole("navigation", { name: "Chats" });
    const dialog = page.getByRole("dialog");
    const composer = page.getByPlaceholder("Message Axo");
    const project = cloud.projectState.projects[0];
    project.instructions = "Check the baseline first.";
    await page.goto(base);
    await button(nav, "New chat").click();
    await composer.fill("My separate draft");
    await nav.locator(".chat-row").filter({ hasText: "AlloyKit benchmarks" }).click({ button: "right" });
    await page.getByRole("menuitem", { name: /Move to project/ }).click();
    await button(dialog, "AlloyKit").click();
    await dialog.waitFor({ state: "hidden" });
    assert.equal(await nav.locator(".chat-row").filter({ hasText: "AlloyKit benchmarks" }).count(), 0);
    await button(nav, "Search chats").click();
    await dialog.getByLabel("Search chats").fill("benchmarks");
    await dialog.locator(".search-result").filter({ hasText: "AlloyKit benchmarks" }).waitFor();
    await dialog.getByLabel("Search chats").fill("project:alloykit");
    assert.equal(await dialog.locator(".search-result").count(), 1);
    await dialog.locator(".search-result").click();
    await heading(page, "AlloyKit benchmarks");
    await page.locator(".conversation-project").filter({ hasText: "AlloyKit" }).waitFor();
    await button(page, "Sessions 1").click();
    await button(page, "New session").click();
    await page.reload();
    await page.locator(".conversation-project").filter({ hasText: "AlloyKit" }).waitFor();
    assert.equal(await composer.inputValue(), "");
    await composer.fill("Run the corpus");
    await button(nav, "New chat").click();
    assert.equal(await composer.inputValue(), "My separate draft");
    await page.goBack();
    await page.locator(".conversation-project").filter({ hasText: "AlloyKit" }).waitFor();
    assert.equal(await composer.inputValue(), "Run the corpus");
    await composer.press("Enter");
    await page.waitForURL(base + "/" + hostId + "/*");
    await page.locator(".conversation-project").filter({ hasText: "AlloyKit" }).waitFor();
    assert.equal(project.sessions.length, 2);
    assert.equal(cloud.prompts.length, 1);
    assert.equal(cloud.prompts[0].sessionId, project.sessions[1].sessionId);
    assert.equal(cloud.prompts[0].text, "Run the corpus");
    await page.setViewportSize({ width: 390, height: 750 });
    await button(page, "Open workspace").click();
    await button(page, "Sessions 2").waitFor();
    await capture(page, "phone");
    await button(page, "Close workspace").click();
    await button(page, "Chats menu").click();
    await link(nav, "Sessions").click();
    const list = page.getByRole("region", { name: "All sessions" });
    await list.getByText("1–3 of 3").waitFor();
    await list.getByLabel("Search sessions").fill("project:AlloyKit");
    await list.getByText("1–2 of 2").waitFor();
    await button(list, "Select sessions").click();
    await list.getByLabel("Select page").check();
    await button(list, "Move to project").click();
    await button(dialog, "Remove from project").click();
    await dialog.waitFor({ state: "hidden" });
    assert.equal(project.sessions.length, 0);
    await button(list, "Clear filters").click();
    await list.getByText("1–5 of 5").waitFor();
    await button(page, "Chats menu").click();
    await nav.locator(".chat-row").filter({ hasText: "AlloyKit benchmarks" }).waitFor();
    assert.equal(cloud.prompts.length, 1);
  } catch (error) {
    await capture(page, "flow-failure");
    throw error;
  } finally { await app.close(); }
});

test("opening a project is passive and its first coordinator message binds exactly one session", options, async () => {
  const { app, cloud, page, base } = await fixture();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    const project = cloud.projectState.projects[0];
    project.sessions.push({ hostId, sessionId: sid(3) });
    project.instructions = "Measure before optimizing.";
    const url = base + "/projects/" + project.id + "/";
    await page.goto(url);
    await heading(page, "What should we coordinate?");
    assert.equal(project.coordinator, undefined);
    assert.equal(cloud.prompts.length, 0);
    const composer = page.getByPlaceholder("Message Axo");
    await composer.fill("Plan the benchmark runs");
    await button(page, "Sessions 1").click();
    await button(page, "Back to project").click();
    assert.equal(await composer.inputValue(), "Plan the benchmark runs");
    await composer.press("Enter");
    await button(page, "Sessions 2").waitFor();
    await page.waitForFunction(() => !document.querySelector(".empty-chat h2")?.textContent?.includes("coordinate"));
    assert.deepEqual(project.coordinator, project.sessions[1]);
    assert.equal(cloud.prompts.length, 1);
    assert.equal(cloud.prompts[0].sessionId, project.coordinator.sessionId);
    assert.equal(cloud.prompts[0].text, "Plan the benchmark runs");
    assert.equal(page.url(), url);
    await page.reload();
    await page.locator(".project-workspace .conversation-header").waitFor();
    assert.equal(await page.locator(".project-member").count(), 2);
    assert.equal(await page.locator(".chat-row-name").filter({ hasText: "New session" }).count(), 0);
    await page.locator(".project-member").filter({ hasText: "AlloyKit benchmarks" }).click();
    await page.waitForURL(base + "/" + hostId + "/" + sid(3));
    assert.equal(cloud.prompts.length, 1);
    assert.deepEqual(errors, []);
  } catch (error) {
    await capture(page, "coordinator-failure");
    throw error;
  } finally { await app.close(); }
});

const coordinator = { hostId, sessionId: sid(1) };
const replay = { hostId: sid(52), sessionId: sid(2) };
const timer = { hostId, sessionId: sid(4) };
const spock = {
  id: sid(74), name: "Spock", icon: "orbit", archived: false, pinned: false, instructions: "",
  sessions: [coordinator, replay, timer], coordinator,
};

test("the project workspace follows member links, settings and scoped drafts without an extra navbar", options, async () => {
  const { app, cloud, page, base } = await fixture({ extraProject: spock });
  const workspace = page.getByRole("complementary", { name: "Workspace" });
  const input = page.getByPlaceholder("Message Axo");
  const home = base + "/projects/" + spock.id + "/";
  const member = base + "/" + replay.hostId + "/" + replay.sessionId;
  try {
    await page.goto(home);
    await heading(page, "Spock DST manager");
    assert.equal(await page.getByRole("group", { name: "Project view" }).count(), 0);
    assert.equal(await button(page, "Archive project").count(), 0);
    const chat = page.getByRole("region", { name: "Conversation" });
    const before = await chat.boundingBox();
    assert.ok(before.x > 0 && before.y === 0);
    assert.equal(before.x + before.width, (await workspace.boundingBox()).x);
    cloud.ask({ id: sid(81), sessionId: timer.sessionId, kind: "confirm", askedBy: "agent",
      message: "Compare the timer runs?", createdAt: Date.now(), expiresAt: Date.now() + 300_000 });
    await workspace.getByText("Needs you · 1").waitFor();
    assert.deepEqual((await workspace.locator("summary").allTextContents()).map(text => text.trim()), ["Needs you · 1", "Working · 1", "Idle · 1"]);
    await capture(page, "workspace");
    const search = workspace.getByLabel("Search workspace sessions");
    await search.fill("starbase");
    assert.equal(await workspace.locator(".project-member").count(), 1);
    await search.press("Escape");
    cloud.settle(sid(81));
    await workspace.getByText("Idle · 2").waitFor();
    const resize = page.getByRole("separator", { name: "Resize workspace" });
    await resize.press("ArrowLeft");
    assert.ok((await chat.boundingBox()).width < before.width);
    await button(workspace, "Close workspace").click();
    await workspace.waitFor({ state: "hidden" });
    await button(page, "Open workspace").click();
    await workspace.waitFor();
    await button(page, "Hide sidebar").click();
    assert.equal((await chat.boundingBox()).x, 0);
    await workspace.locator(".project-member").filter({ hasText: "Spock replay" }).click();
    await page.waitForURL(member);
    await heading(page, "Spock replay");
    await page.reload();
    await workspace.locator('.project-member[aria-current="true"]').filter({ hasText: "Spock replay" }).waitFor();
    await input.fill("Compare seed 42");
    await capture(page, "member");
    await button(page, "Project settings").click();
    await page.waitForURL(home + "?view=settings");
    await button(page, "Show sidebar").click();
    await button(page, "Back to project").click();
    await page.waitForURL(member);
    await heading(page, "Spock replay");
    assert.equal(await input.inputValue(), "Compare seed 42");
    await button(workspace, "New session").click();
    await page.waitForURL(home + "new");
    await workspace.waitFor();
    assert.equal(await input.inputValue(), "");
    await input.fill("My session draft");
    await workspace.getByRole("button", { name: /Coordinator/ }).click();
    await page.waitForURL(home);
    await heading(page, "Spock DST manager");
    await page.goBack();
    await page.waitForURL(home + "new");
    assert.equal(await input.inputValue(), "My session draft");
    await page.setViewportSize({ width: 900, height: 800 });
    await button(page, "Open workspace").click();
    assert.ok((await workspace.boundingBox()).x > 0);
    await button(workspace, "Close workspace").click();
    await page.setViewportSize({ width: 390, height: 800 });
    await button(page, "Open workspace").click();
    await workspace.waitFor();
    await page.keyboard.press("Escape");
    await button(page, "Open workspace").waitFor();
    await button(page, "Project settings").click();
    await heading(page, "Project settings");
    await capture(page, "settings-phone");
    await button(page, "Back to project").click();
    await page.waitForURL(home + "new");
    assert.equal(await input.inputValue(), "My session draft");
    assert.equal(cloud.prompts.length, 0);
  } catch (error) {
    await capture(page, "workspace-failure");
    throw error;
  } finally { await app.close(); }
});

test("the workspace bounds long lists and keeps the open session reachable", options, async () => {
  const extraSessions = Array.from({ length: 60 }, (_, i) => listed(sid(100 + i), "Replay " + i, 1));
  extraSessions[59].metadata.lastMessageAt -= 172800;
  const project = { ...spock, sessions: [...spock.sessions, ...extraSessions.map(({ sessionId }) => ({ hostId, sessionId }))] };
  const { app, page, base } = await fixture({ extraProject: project, extraSessions });
  try {
    await page.goto(base + "/" + hostId + "/" + sid(159));
    await heading(page, "Replay 59");
    const workspace = page.getByRole("complementary", { name: "Workspace" });
    await workspace.locator('.project-member[aria-current="true"]').filter({ hasText: "Replay 59" }).waitFor();
    assert.equal(await workspace.locator("details").filter({ hasText: "Idle" }).locator(".project-member").count(), 50);
    await button(workspace, "Show all 63 sessions").click();
    await page.getByLabel("Search sessions").fill("Replay 59");
    await page.getByText("1–1 of 1").waitFor();
    await button(page, "Clear filters").click();
    await page.reload();
    await page.getByText("1–50 of 63").waitFor();
    await button(page, "Back to project").click();
    await heading(page, "Replay 59");
  } finally { await app.close(); }
});

test("inspect assigned roles and user context for a coordinator, a past turn and a pending draft", options, async () => {
  const project = { ...spock, instructions: "Keep the same seed." };
  const assignment = { projectId: project.id, projectName: project.name };
  const current = { role: "coordinator", ...assignment, instructions: project.instructions, revision: 1797436380000 };
  const before = { role: "member", ...assignment, instructions: "Compare all seeds.", revision: 1797087300000 };
  const commandId = sid(83);
  const { app, cloud, page, base } = await fixture({
    extraProject: project,
    sessionContext(request) {
      assert.equal(request.hostId, coordinator.hostId);
      assert.equal(request.sessionId, coordinator.sessionId);
      if (request.commandId) assert.equal(request.commandId, commandId);
      return { current, supplied: request.commandId ? before : null };
    },
  });
  try {
    await page.setViewportSize({ width: 1440, height: 1080 });
    await page.goto(base + "/projects/" + project.id + "/");
    await heading(page, "Spock DST manager");
    cloud.write(coordinator.sessionId, { role: "assistant", content: "The timer test passes locally. I can check it again on Starbase 2." });
    cloud.custom(coordinator.sessionId, "axo.command", { commandId });
    cloud.write(coordinator.sessionId, { role: "user", content: "Run the replay" });
    cloud.write(coordinator.sessionId, { role: "assistant", content: "The event order matched on both hosts with seed 42." });
    await page.getByText("Run the replay", { exact: true }).waitFor();
    await button(page, "Chat info").click();
    const inspect = page.getByRole("region", { name: "Instructions" });
    const picker = inspect.getByLabel("Inspect instructions");
    await inspect.getByText("Project coordinator", { exact: true }).waitFor();
    await inspect.getByText("Revision " + current.revision).waitFor();
    await inspect.locator("summary").filter({ hasText: "Axo role" }).click();
    await inspect.getByText(/agents_create/).waitFor();
    await inspect.locator("summary").filter({ hasText: "Project instructions" }).click();
    await inspect.getByText(project.instructions, { exact: true }).waitFor();
    await inspect.getByText("User context", { exact: true }).waitFor();
    await capture(page, "coordinator-instructions");
    await picker.selectOption("last");
    await inspect.getByText("No confirmed delivery yet.").waitFor();
    await button(page, "Close chat info").click();
    await page.locator(".user-message").filter({ hasText: "Run the replay" }).hover();
    await button(page, "Instructions").click();
    await inspect.getByText("Project member", { exact: true }).waitFor();
    await inspect.getByText("Revision " + before.revision).waitFor();
    await inspect.locator("summary").filter({ hasText: "Project instructions" }).click();
    await inspect.getByText(before.instructions, { exact: true }).waitFor();
    assert.equal(await picker.inputValue(), "message");
    await inspect.locator("summary").filter({ hasText: "Axo role" }).click();
    await capture(page, "turn-instructions");
    await picker.selectOption("next");
    await inspect.getByText("Project coordinator", { exact: true }).waitFor();
    await button(page, "Close chat info").click();
    await button(page, "Sessions 3").click();
    await button(page, "New session").click();
    await page.setViewportSize({ width: 390, height: 750 });
    await button(page, "Chat info").click();
    await inspect.getByText("Project member", { exact: true }).waitFor();
    await inspect.locator("summary").filter({ hasText: "Project instructions" }).click();
    await inspect.getByText(project.instructions, { exact: true }).waitFor();
    assert.ok(await inspect.evaluate(node => node.scrollWidth <= node.clientWidth));
    await capture(page, "new-session-instructions");
    assert.deepEqual(cloud.prompts, []);
  } finally { await app.close(); }
});

test("promote across machines without moving chats, sending prompts or changing drafts", options, async () => {
  const project = { ...spock, instructions: "Compare the same seed." };
  const { app, cloud, page, base } = await fixture({ extraProject: project });
  try {
    const url = base + "/projects/" + project.id + "/";
    await page.goto(url);
    await heading(page, "Spock DST manager");
    const dialog = page.getByRole("dialog");
    const composer = page.getByPlaceholder("Message Axo");
    await composer.fill("Unsent work on the original machine");
    assert.equal(await button(page, "Archive project").count(), 0);
    await button(page, "Project settings").click();
    await button(page, "Archive project").click();
    await button(dialog, "Cancel").click();
    await button(page, "Back to project").click();
    await heading(page, "Spock DST manager");
    assert.equal(await composer.inputValue(), "Unsent work on the original machine");
    const row = page.locator(".project-member").filter({ hasText: "Spock replay" });
    await row.hover();
    await button(page, "Actions for Spock replay").click();
    await page.getByRole("menuitem", { name: "Make coordinator" }).click();
    assert.match(await dialog.innerText(), /Spock replay on Starbase 2.*Spock DST manager/s);
    await capture(page, "change-coordinator");
    await button(dialog, "Cancel").click();
    assert.deepEqual(project.coordinator, coordinator);
    await button(page, "Sessions 3").click();
    await button(page, "Actions for Spock DST manager").click();
    assert.equal(await page.getByRole("menuitem", { name: "Make coordinator" }).count(), 0);
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 390, height: 750 });
    await button(page, "Actions for Spock replay").click();
    await page.getByRole("menuitem", { name: "Make coordinator" }).click();
    await capture(page, "change-coordinator-mobile");
    assert.equal(await button(dialog, "Promote and draft brief").count(), 0);
    await button(dialog, "Make coordinator").click();
    await dialog.waitFor({ state: "hidden" });
    await button(page, "Back to project").click();
    await heading(page, "Spock replay");
    assert.equal(page.url(), url);
    assert.deepEqual(project.coordinator, replay);
    assert.deepEqual(project.sessions, [coordinator, replay, timer]);
    assert.equal(await composer.inputValue(), "");
    await button(page, "Open workspace").click();
    await button(page, "Sessions 3").click();
    await button(page, "Actions for Spock DST manager").click();
    await page.getByRole("menuitem", { name: "Make coordinator" }).click();
    await button(dialog, "Make coordinator").click();
    await dialog.waitFor({ state: "hidden" });
    await button(page, "Back to project").click();
    await heading(page, "Spock DST manager");
    assert.equal(await composer.inputValue(), "Unsent work on the original machine");
    assert.deepEqual(project.coordinator, coordinator);
    assert.equal(cloud.prompts.length, 0);
  } finally { await app.close(); }
});

test("a coordinator change on another device invalidates the open confirmation", options, async () => {
  const project = { ...spock };
  const { app, cloud, page, base } = await fixture({ extraProject: project });
  try {
    const url = base + "/projects/" + project.id + "/";
    await page.goto(url);
    await heading(page, "Spock DST manager");
    await page.locator(".project-member").filter({ hasText: "Spock replay" }).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Make coordinator" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.waitFor();
    const other = await app.browser.newPage();
    other.setDefaultTimeout(6000);
    await other.goto(url + "?view=sessions");
    await button(other, "Actions for Check timer ordering").click();
    await other.getByRole("menuitem", { name: "Make coordinator" }).click();
    await button(other.getByRole("dialog"), "Make coordinator").click();
    await dialog.getByRole("alert").waitFor();
    assert.ok(await button(dialog, "Make coordinator").isDisabled());
    await button(dialog, "Cancel").click();
    await heading(page, "Check timer ordering");
    assert.deepEqual(project.coordinator, timer);
    assert.equal(cloud.prompts.length, 0);
  } finally { await app.close(); }
});
const managerUsage = {
  head: 120, through: 120, messages: 78, toolCalls: 34, assistantMessages: 40, meteredMessages: 40, pricedMessages: 40,
  input: 25300, output: 48700, cacheWrite: 341500, cacheRead: 6800000, totalTokens: 7215500, costUSD: 4.75,
};
const replayUsage = {
  head: 80, through: 60, messages: 27, toolCalls: 15, assistantMessages: 20, meteredMessages: 16, pricedMessages: 5,
  input: 14700, output: 11300, cacheWrite: 58500, cacheRead: 700000, totalTokens: 784500, costUSD: 0.65,
};
const usageRegion = page => page.getByRole("region", { name: "Project usage", exact: true });

test("usage loads on demand across hosts, shows partial coverage and drills into session breakdowns", options, async () => {
  const requests = [];
  const { app, cloud, page, base } = await fixture({
    extraProject: spock,
    projectUsage(request) {
      requests.push(request);
      return { revision: request.revision, rows: request.sessions.map(ref => ({
        ...ref, inherited: ref.sessionId === replay.sessionId ? 2 : 0,
        usage: ref.sessionId === replay.sessionId ? replayUsage : ref.sessionId === coordinator.sessionId ? managerUsage : null,
      })) };
    },
  });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    const url = base + "/projects/" + spock.id + "/";
    await page.goto(url);
    await button(page, "Sessions 3").click();
    await button(page, "Usage").waitFor();
    assert.deepEqual(requests, []);
    cloud.pause();
    await button(page, "Usage").click();
    const usage = usageRegion(page);
    await button(usage, "Project settings").waitFor();
    const totals = usage.getByRole("region", { name: "Project totals" });
    await totals.getByText("Partial totals · 3 pending").waitFor();
    cloud.resume();
    await totals.getByText("8,000,000", { exact: true }).waitFor();
    assert.deepEqual(requests[0], { id: spock.id, revision: 0, sessions: spock.sessions });
    assert.equal(page.url(), url + "?view=usage");
    for (const text of ["Partial totals · 1 syncing · 1 unavailable", "56 of 60 replies metered individually", "Priced subtotal",
      "$5.40", "45 of 60 replies priced individually", "105", "49", "40,000", "60,000", "400,000", "7,500,000"]) {
      assert.equal(await totals.getByText(text, { exact: true }).count(), 1, text);
    }
    const table = usage.getByRole("table");
    assert.match(await table.innerText(), /Coordinator · Mac Studio/);
    assert.match(await table.innerText(), /Unavailable · Mac Studio/);
    await capture(page, "usage");
    await button(usage, "Usage details for Spock replay").click();
    const detail = usage.getByRole("region", { name: "Breakdown for Spock replay" });
    assert.match(await detail.innerText(), /Synced 60 of 80 records/);
    assert.match(await detail.innerText(), /Excludes 2 copied records/);
    assert.match(await detail.innerText(), /700,000/);
    await capture(page, "usage-detail");
    await page.setViewportSize({ width: 390, height: 844 });
    await capture(page, "usage-mobile");
    for (const locator of [usage, usage.locator(".usage-scroll"), usage.locator(".projects-heading")]) {
      assert.ok(await locator.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    }
    assert.ok(await table.getByRole("rowheader").first().evaluate(el => el.clientWidth >= 180));
    await usage.getByLabel("Sort usage").selectOption("session");
    assert.match(await table.getByRole("rowheader").first().innerText(), /Check timer ordering/);
    await usage.getByLabel("Find a session").fill("starbase");
    assert.equal(await table.getByRole("rowheader").count(), 1);
    assert.match(await totals.innerText(), /8,000,000/);
    await link(usage, "Spock replay").click();
    await page.waitForURL(base + "/" + replay.hostId + "/" + replay.sessionId);
    await page.goBack();
    await usageRegion(page).getByText("8,000,000", { exact: true }).waitFor();
    assert.equal(await usageRegion(page).getByLabel("Find a session").inputValue(), "starbase");
    assert.deepEqual(errors, []);
  } catch (error) {
    await capture(page, "usage-failure");
    throw error;
  } finally { await app.close(); }
});

test("usage is readable on archived projects, retries errors and distinguishes unknown prices from zero", options, async () => {
  let usage;
  const { app, page, base } = await fixture({
    extraProject: { ...spock, sessions: [coordinator], archived: true },
    projectUsage({ revision, sessions }) {
      if (!usage) return { error: { code: -32004, message: "Usage unavailable" } };
      return { revision, rows: sessions.map(ref => ({ ...ref, inherited: 0, usage })) };
    },
  });
  try {
    await page.goto(base + "/projects/" + spock.id + "/?view=usage");
    const scope = usageRegion(page);
    await scope.getByRole("alert").waitFor();
    assert.equal(await button(scope, "Coordinator").count(), 0);
    await button(scope, "Project settings").waitFor();
    usage = { ...managerUsage, pricedMessages: 0, costUSD: 0 };
    await button(scope, "Try again").click();
    const totals = scope.getByRole("region", { name: "Project totals" });
    await totals.getByText("0 of 40 replies priced").waitFor();
    assert.doesNotMatch(await scope.innerText(), /\$0\.00/);
    assert.equal(await scope.getByRole("cell", { name: "—", exact: true }).count(), 1);
    usage = { ...managerUsage, costUSD: 0 };
    await button(scope, "Refresh usage").click();
    await totals.getByText("$0.00").waitFor();
    assert.match(await totals.innerText(), /Reported cost/);
    usage = { ...managerUsage, meteredMessages: 0, pricedMessages: 0, totalTokens: 7300000 };
    await button(scope, "Refresh usage").click();
    await totals.getByText("7,300,000").waitFor();
    await totals.getByText("$4.75").waitFor();
    assert.match(await totals.innerText(), /0 of 40 replies metered individually/);
    assert.match(await totals.innerText(), /0 of 40 replies priced individually/);
    assert.equal(await totals.locator(".usage-bar").count(), 0);
    for (const name of ["7.3M", "$4.75"]) {
      assert.equal(await scope.getByRole("cell", { name, exact: true }).count(), 1);
    }
    await page.goto(base + "/projects/" + sid(72) + "/?view=usage");
    await scope.getByText("Usage appears when this project has sessions.").waitFor();
  } catch (error) {
    await capture(page, "usage-archived-failure");
    throw error;
  } finally { await app.close(); }
});

test("usage rolls staged reads forward once per session across result pages", options, async () => {
  const refs = [coordinator, ...Array.from({ length: 50 }, (_, i) => ({ hostId, sessionId: sid(100 + i) }))];
  const reads = [];
  let first = true;
  const { app, page, base } = await fixture({
    extraProject: { ...spock, sessions: refs },
    projectUsage({ revision, sessions }) {
      reads.push(...sessions);
      const rows = sessions.map(ref => ({
        ...ref, inherited: 0, usage: first && ref.sessionId === coordinator.sessionId ? replayUsage : managerUsage,
      }));
      first = false;
      return { revision, rows };
    },
  });
  try {
    await page.goto(base + "/projects/" + spock.id + "/?view=usage");
    const usage = usageRegion(page);
    const totals = usage.getByRole("region", { name: "Project totals" });
    await totals.getByText("51 of 51 sessions reporting").waitFor();
    await totals.getByText("$242.25").waitFor();
    assert.deepEqual(reads, [...refs, coordinator]);
    assert.equal(await usage.getByRole("rowheader").count(), 50);
    await button(usage, "Next page").click();
    assert.equal(await usage.getByRole("rowheader").count(), 1);
    assert.match(await totals.innerText(), /367,990,500/);
    assert.equal(reads.length, 52);
  } finally { await app.close(); }
});

test("project settings preserve a draft across an external rename and save instructions after review", options, async () => {
  const { app, cloud, page, base } = await fixture();
  try {
    const project = cloud.projectState.projects[0];
    const url = base + "/projects/" + project.id + "/?view=settings";
    await page.goto(url);
    const settings = page.getByRole("form", { name: "Project settings" });
    const instructions = settings.getByLabel("Project instructions");
    const draft = "Run the benchmark on both machines.\n" + "覚".repeat(6000);
    await instructions.fill(draft);

    const other = await app.browser.newPage();
    other.setDefaultTimeout(6000);
    await other.goto(url);
    await other.getByLabel("Project name").fill("AlloyKit benchmarks");
    await button(other, "Save changes").click();
    await settings.getByRole("alert").filter({ hasText: "changed elsewhere" }).waitFor();
    assert.equal(await instructions.inputValue(), draft);
    assert.ok(await button(settings, "Save changes").isDisabled());

    await button(settings, "Discard changes").click();
    assert.equal(await settings.getByLabel("Project name").inputValue(), "AlloyKit benchmarks");
    assert.equal(await instructions.inputValue(), "");
    await instructions.fill(draft);
    await button(settings, "Save changes").click();
    await settings.getByText("Saved", { exact: true }).waitFor();
    assert.equal(project.name, "AlloyKit benchmarks");
    assert.equal(project.instructions, draft);
    assert.deepEqual(cloud.prompts, []);
  } finally { await app.close(); }
});

test("Ask Axo shares one conversation between the sidebar and a fresh Mac bubble", options, async () => {
  const { app, cloud, page, base } = await fixture();
  try {
    await page.goto(base);
    const input = page.getByPlaceholder("Message Axo");
    await input.fill("Ordinary draft");
    const logo = link(page, "Ask Axo");
    assert.equal(await page.locator(".chat-actions").getByText("Ask Axo").count(), 0);
    const mascot = logo.locator(".header-mascot");
    await mascot.waitFor();
    const bounds = await mascot.boundingBox();
    await page.mouse.move(bounds.x + 4, bounds.y + 6);
    await page.mouse.down();
    await page.mouse.move(bounds.x + 16, bounds.y + 6, { steps: 3 });
    await page.mouse.up();
    assert.equal(await input.inputValue(), "Ordinary draft");
    await mascot.click();
    await page.getByText(/Check on your projects/).waitFor();
    assert.equal(await logo.getAttribute("aria-current"), "page");
    assert.equal(await input.inputValue(), "");
    assert.equal(cloud.assistant.session, null);
    const bubble = await app.browser.newPage({ viewport: { width: 540, height: 660 } });
    bubble.setDefaultTimeout(6000);
    await bubble.goto(base + "/assistant?surface=bubble");
    await bubble.getByText(/Check on your projects/).waitFor();
    const reply = bubble.getByPlaceholder("Message Axo");
    await reply.fill("Check AlloyKit too");
    async function waitForPrompt(count) {
      for (let i = 0; i < 100 && cloud.prompts.length < count; i++) await new Promise(resolve => setTimeout(resolve, 40));
      assert.equal(cloud.prompts.length, count, await page.locator("body").innerText());
    }
    const speak = (words, id = sid(95)) =>
      bubble.evaluate(([id, words]) => window.axoAssistantVoice(id, words), [id, words]);
    assert.equal(await page.evaluate(() => typeof window.axoAssistantVoice), "undefined");
    assert.equal(await speak("Do not replace the typed draft"), "busy");
    const first = "How is Spock doing?";
    await input.fill(first);
    await input.press("Enter");
    await waitForPrompt(1);
    const { sessionId } = cloud.assistant.session;
    assert.equal(cloud.prompts.length, 1);
    assert.equal(cloud.prompts[0].sessionId, sessionId);
    assert.equal(cloud.prompts[0].text, first);
    cloud.write(sessionId, { role: "user", content: cloud.prompts[0].text });
    cloud.write(sessionId, { role: "assistant", content: "Spock has two checks left." });
    await bubble.getByText("Spock has two checks left.").waitFor();
    assert.equal(await reply.inputValue(), "Check AlloyKit too");
    assert.equal(await bubble.locator(".user-bubble").first().innerText(), first);
    await reply.press("Enter");
    await waitForPrompt(2);
    assert.equal(cloud.prompts[1].text, "Check AlloyKit too");
    assert.equal(cloud.prompts[1].sessionId, sessionId);
    await reply.clear();
    assert.equal(await speak("Send that to the Spock coordinator"), "sent");
    assert.equal(await speak("Send that to the Spock coordinator"), "sent");
    await waitForPrompt(3);
    assert.equal(cloud.prompts[2].text, "Send that to the Spock coordinator");
    assert.equal(cloud.prompts[2].sessionId, sessionId);
    const { encodeVoiceRecording } = await import("../src/chat/voice-recording.ts");
    const wav = Buffer.from(await encodeVoiceRecording(new Float32Array(16000)).arrayBuffer()).toString("base64");
    assert.equal(await bubble.evaluate(wav => window.axoAssistantVoice(crypto.randomUUID(), "Audio check", wav), wav), "sent");
    await waitForPrompt(4);
    assert.equal(cloud.prompts[3].attachments[0].name, "voice-message.wav");
    assert.equal(cloud.prompts[3].attachments[0].size, 32044);
    assert.equal(cloud.prompts[3].text, "Audio check");
    await button(page, "New chat").click();
    assert.equal(await input.inputValue(), "Ordinary draft");
    await page.goBack();
    await page.getByText("Spock has two checks left.").waitFor();
    assert.equal(page.url(), base + "/assistant");
    await page.reload();
    await page.getByText("Spock has two checks left.").waitFor();
    await button(page, "New chat").click();
    await logo.press("Enter");
    await page.getByText("Spock has two checks left.").waitFor();
    assert.equal(await page.locator("#chat-sidebar").getByText("New session", { exact: true }).count(), 0);
    assert.equal(cloud.assistant.session.sessionId, sessionId);
    assert.equal(cloud.prompts.length, 4);
  } finally {
    await app.close();
  }
});

test("project model defaults use separate searchable catalogs, survive reload, and reset independently", options, async () => {
  const models = [
    { provider: "primary", id: "fast", name: "Fast", thinkingLevels: ["low", "medium"] },
    { provider: "other", id: "deep", name: "Deep", thinkingLevels: ["low", "high"] },
  ];
  const { app, cloud, page, base } = await fixture({ models });
  try {
    const project = cloud.projectState.projects[0];
    await page.goto(base + "/projects/" + project.id + "/?view=settings");
    const settings = page.getByRole("form", { name: "Project settings" });
    const coordinator = settings.getByRole("group", { name: "Coordinator", exact: true });
    const sessions = settings.getByRole("group", { name: "Project sessions", exact: true });
    await settings.getByLabel("Coordinator harness").selectOption("codex");
    await button(coordinator, "Model: Host default").click();
    await coordinator.getByRole("combobox", { name: "Search models" }).fill("other");
    await coordinator.getByRole("option", { name: /Deep/ }).click();
    await button(coordinator, "Thinking: Default").click();
    await coordinator.getByText("High", { exact: true }).click();
    await settings.getByLabel("Project sessions harness").selectOption("pi");
    await button(sessions, "Model: Host default").click();
    await sessions.getByRole("option", { name: /Fast/ }).click();
    await button(settings, "Save changes").click();
    await settings.getByText("Saved", { exact: true }).waitFor();
    assert.deepEqual(project.coordinatorModel, { agent: "codex", model: { provider: "other", id: "deep" }, thinkingLevel: "high" });
    assert.deepEqual(project.sessionModel, { agent: "pi", model: { provider: "primary", id: "fast" } });
    const checkControls = async () => {
      for (const label of ["Coordinator harness", "Project sessions harness", "Model catalog machine"]) {
        const width = await settings.getByLabel(label).evaluate(control => control.clientWidth);
        assert.ok(width > 88, label + " should show its selected option");
      }
    };
    await checkControls();
    await capture(page, "defaults");
    await page.reload();
    await button(coordinator, "Thinking: High").waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    await button(sessions, "Model: primary/fast").scrollIntoViewIfNeeded();
    await checkControls();
    await capture(page, "defaults-phone");
    await settings.getByLabel("Project sessions harness").selectOption("");
    await button(settings, "Save changes").click();
    await settings.getByText("Saved", { exact: true }).waitFor();
    assert.equal(project.sessionModel, undefined);
    assert.equal(project.coordinatorModel.model.id, "deep");
    assert.deepEqual(cloud.prompts, []);
    assert.deepEqual(cloud.modelSets, []);
  } finally { await app.close(); }
});

test("bracket shortcuts step across pinned projects and sessions while bare brackets still type in the composer", options, async () => {
  const { app, cloud, page, base } = await fixture({
    extraProject: { id: sid(73), name: "Spock", instructions: "", icon: "orbit", sessions: [], pinned: true, archived: false },
  });
  // Pin AlloyKit too so there are two pinned projects sorted alphabetically (AlloyKit, Spock) above sessions.
  cloud.projectState.projects[0].pinned = true;
  try {
    await page.goto(`${base}/${hostId}/${sid(1)}`, { waitUntil: "networkidle" });
    await page.locator(".pinned-project-link", { hasText: "AlloyKit" }).waitFor();
    await page.locator(".pinned-project-link", { hasText: "Spock" }).waitFor();
    // Pin one session as well so Pinned contains both projects and sessions.
    await button(page, "Pin Check timer ordering").click();

    const currentLabel = () => page.evaluate(() => {
      const active = document.querySelector('#chat-sidebar .chat-list [aria-current="page"]');
      return active?.querySelector(".project-link-name, .chat-row-name")?.textContent ?? null;
    });
    const order = await page.evaluate(() =>
      Array.from(document.querySelectorAll("#chat-sidebar .chat-list .project-link-name, #chat-sidebar .chat-list .chat-row-name"))
        .map(node => node.textContent));
    assert.equal(order[0], "AlloyKit");
    assert.equal(order[1], "Spock");
    assert.equal(order[2], "Check timer ordering");
    assert.ok(order.length >= 6);

    // Navigate to top pinned project, then step all the way down and up with Meta+BracketRight / Meta+BracketLeft
    // even while the composer has focus.
    await link(page.locator("#chat-sidebar"), "AlloyKit").click();
    await page.waitForFunction(() => document.querySelector('#chat-sidebar .pinned-project-link[aria-current="page"] .project-link-name')?.textContent === "AlloyKit");
    for (let index = 1; index < order.length; index++) {
      await page.keyboard.press("Meta+BracketRight");
      await page.waitForFunction(name => {
        const active = document.querySelector('#chat-sidebar .chat-list [aria-current="page"]');
        return active?.querySelector(".project-link-name, .chat-row-name")?.textContent === name;
      }, order[index]);
      assert.equal(await currentLabel(), order[index]);
    }
    for (let index = order.length - 2; index >= 0; index--) {
      await page.keyboard.press("Meta+BracketLeft");
      await page.waitForFunction(name => {
        const active = document.querySelector('#chat-sidebar .chat-list [aria-current="page"]');
        return active?.querySelector(".project-link-name, .chat-row-name")?.textContent === name;
      }, order[index]);
      assert.equal(await currentLabel(), order[index]);
    }

    // Bare `[` and `]` still type normally into the composer when it has focus.
    const composer = page.getByRole("textbox", { name: "Message", exact: true });
    await composer.click();
    await page.keyboard.type("[hello]");
    assert.equal(await composer.inputValue(), "[hello]");
    assert.equal(await currentLabel(), "AlloyKit", "bare brackets in composer never navigate");

    // When focus is outside editable controls, consecutive bare `]` and `[` step across projects and sessions.
    await composer.evaluate(el => el.blur());
    for (let index = 1; index < order.length; index++) {
      await page.keyboard.press("]");
      await page.waitForFunction(name => {
        const active = document.querySelector('#chat-sidebar .chat-list [aria-current="page"]');
        return active?.querySelector(".project-link-name, .chat-row-name")?.textContent === name;
      }, order[index]);
      assert.equal(await currentLabel(), order[index]);
    }
    for (let index = order.length - 2; index >= 0; index--) {
      await page.keyboard.press("[");
      await page.waitForFunction(name => {
        const active = document.querySelector('#chat-sidebar .chat-list [aria-current="page"]');
        return active?.querySelector(".project-link-name, .chat-row-name")?.textContent === name;
      }, order[index]);
      assert.equal(await currentLabel(), order[index]);
    }

    // Bracket navigation stays disabled on the /projects/ index page and while a <dialog open> is shown.
    await link(page.locator("#chat-sidebar"), "Projects").click();
    await heading(page, "Projects");
    const indexUrl = page.url();
    await page.keyboard.press("]");
    await page.keyboard.press("Meta+BracketRight");
    assert.equal(page.url(), indexUrl);
    await button(page, "New project").click();
    await page.locator("dialog.project-dialog[open]").waitFor();
    await page.keyboard.press("Meta+BracketRight");
    assert.equal(await page.locator("dialog.project-dialog[open]").count(), 1);
    assert.equal(page.url(), indexUrl);
  } finally { await app.close(); }
});
