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

async function fixture() {
  const hosts = [
    { hostId, hostGeneration: sid(51), label: "Mac Studio", hostKind: "macos", online: true, lastSeenAt: now },
    { hostId: sid(52), hostGeneration: sid(53), label: "Starbase 2", hostKind: "linux", online: true, lastSeenAt: now },
  ];
  const sessions = [
    listed(sid(1), "Spock DST manager", 1),
    { ...listed(sid(2), "Spock replay", 1), hostId: sid(52), status: "working" },
    listed(sid(3), "AlloyKit benchmarks", 1),
    listed(sid(4), "Check timer ordering", 1),
  ];
  sessions[0].metadata.lastMessageAt -= 86_400; // Earlier, alongside the active replay on the other host.
  const transcripts = new Map(sessions.map(s => [s.sessionId, [record(1, { role: "user", content: s.metadata.name })]]));
  const projects = [{ id: sid(72), name: "AlloyKit", instructions: "", icon: "bolt", sessions: [], pinned: false, archived: false }];
  const cloud = await startCloud(transcripts, sessions, { hosts, projects });
  const app = await startApp(cloud);
  const page = await app.browser.newPage({ viewport: { width: 1200, height: 800 } });
  page.setDefaultTimeout(6000);
  const base = app.appUrl + "/__tests__/chat";
  return { app, cloud, page, base };
}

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
    await heading(page, "Spock");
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
    await button(detail, "Edit project").click();
    await dialog.getByLabel("Project name").fill("Spock DST");
    await button(dialog, "Save changes").click();
    await heading(page, "Spock DST");
    await other.locator(".pinned-project-link").filter({ hasText: "Spock DST" }).waitFor({ timeout: 5000 });
    await button(detail, "Unpin project").click();
    await button(detail, "Pin project").waitFor();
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
    await detail.locator(".sessions-row").filter({ hasText: "Spock DST manager" }).getByText(/Coordinator/).waitFor();
    assert.deepEqual(project.coordinator, { hostId, sessionId: sid(1) });
    await button(detail, "Archive project").click();
    await button(dialog, "Archive project").click();
    await button(detail, "Restore project").waitFor();
    assert.deepEqual(await nav.locator(".chat-row-name").allTextContents(), ["AlloyKit benchmarks"]);
    await link(detail, "All projects").click();
    const directory = page.getByRole("region", { name: "Projects" });
    await directory.getByRole("button", { name: /^Archived/ }).click();
    await link(directory, "Spock DST").click();
    await button(detail, "Restore project").click();
    await button(dialog, "Restore project").click();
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
    await page.locator(".conversation-project").click();
    await heading(page, "AlloyKit");
    await button(page, "Sessions 1").click();
    await button(page, "New session").click();
    await page.reload();
    await page.locator(".draft-instructions").waitFor();
    assert.equal(await composer.inputValue(), "");
    await composer.fill("Run the corpus");
    await button(nav, "New chat").click();
    assert.equal(await composer.inputValue(), "My separate draft");
    await page.goBack();
    await page.locator(".draft-instructions").waitFor();
    assert.equal(await composer.inputValue(), "Run the corpus");
    await composer.press("Enter");
    await page.waitForURL(base + "/" + hostId + "/*");
    await page.locator(".conversation-project").waitFor();
    assert.equal(project.sessions.length, 2);
    assert.equal(cloud.prompts.length, 1);
    assert.equal(cloud.prompts[0].sessionId, project.sessions[1].sessionId);
    assert.match(cloud.prompts[0].text, /Run the corpus[\s\S]+Check the baseline first/);
    await page.setViewportSize({ width: 390, height: 750 });
    await page.locator(".conversation-project").click();
    await heading(page, "AlloyKit");
    await capture(page, "phone");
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
    await button(page, "Coordinator").click();
    assert.equal(await composer.inputValue(), "Plan the benchmark runs");
    await composer.press("Enter");
    await button(page, "Sessions 2").waitFor();
    await page.locator(".draft-instructions").waitFor({ state: "detached" });
    await page.waitForFunction(() => !document.querySelector(".empty-chat h2")?.textContent?.includes("coordinate"));
    assert.deepEqual(project.coordinator, project.sessions[1]);
    assert.equal(cloud.prompts.length, 1);
    assert.equal(cloud.prompts[0].sessionId, project.coordinator.sessionId);
    assert.match(cloud.prompts[0].text, /Plan the benchmark runs[\s\S]+coordinate the project AlloyKit[\s\S]+Measure before optimizing/);
    assert.ok(cloud.prompts[0].text.includes(hostId + "/" + sid(3)));
    assert.equal(page.url(), url);
    await page.reload();
    await page.locator(".project-workspace .conversation-header").waitFor();
    assert.equal(await page.locator(".project-member").count(), 1);
    assert.equal(await page.locator(".chat-row-name").filter({ hasText: "New session" }).count(), 0);
    await page.locator(".project-member").click();
    await page.waitForURL(base + "/" + hostId + "/" + sid(3));
    assert.equal(cloud.prompts.length, 1);
    assert.deepEqual(errors, []);
  } catch (error) {
    await capture(page, "coordinator-failure");
    throw error;
  } finally { await app.close(); }
});
