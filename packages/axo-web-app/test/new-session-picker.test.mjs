import assert from "node:assert/strict";
import { existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { chromePath, hostId, now, sid, sleep, startApp, startCloud } from "./fake-cloud.mjs";

const options = { skip: !existsSync(chromePath) && "Set CHROME_PATH to run browser tests", timeout: 60_000 };
const screenshots = process.env.TEST_UNDECLARED_OUTPUTS_DIR ?? "/tmp/axo-new-session-picker";
mkdirSync(screenshots, { recursive: true });
const button = (page, name) => page.getByRole("button", { name, exact: true });
async function capture(page, name) { await page.screenshot({ path: resolve(screenshots, name + ".png") }); }
async function fits(page) {
  const bounds = await page.locator(".destination-popover").boundingBox();
  const viewport = page.viewportSize();
  assert.ok(bounds.x >= 7 && bounds.x + bounds.width <= viewport.width - 7, JSON.stringify(bounds));
  assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= viewport.height, JSON.stringify(bounds));
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
}
async function fixture(width, touch = false) {
  const projects = [
    { id: sid(71), name: "Zebra", icon: "bolt", symbol: "🦓", instructions: "", sessions: [], pinned: true, archived: false },
    { id: sid(72), name: "AlloyKit", icon: "orbit", symbol: "database", instructions: "", sessions: [], pinned: false, archived: false },
    { id: sid(73), name: "Archived", icon: "folder", instructions: "", sessions: [], pinned: false, archived: true },
    ...Array.from({ length: 24 }, (_, index) => ({ id: sid(200 + index), name: `Project ${index}`, icon: "folder", instructions: "", sessions: [], pinned: false, archived: false })),
  ];
  const hosts = [
    { hostId, hostGeneration: sid(51), label: "Mac Studio", hostKind: "macos", model: { identifier: "Mac14,13", name: "Mac Studio" }, online: true, lastSeenAt: now },
    { hostId: sid(52), hostGeneration: sid(53), label: "Cloudflare MacBook Pro", hostKind: "macos", model: { identifier: "Mac14,5", name: "MacBook Pro" }, online: true, lastSeenAt: now },
    { hostId: sid(54), hostGeneration: sid(55), label: "Axo Cloud", hostKind: "cloud", online: true, lastSeenAt: now },
    { hostId: sid(56), hostGeneration: sid(57), label: "Offline Linux", hostKind: "linux", online: false, lastSeenAt: now },
  ];
  const cloud = await startCloud(new Map(), [], { projects, hosts });
  const app = await startApp(cloud);
  const page = await app.browser.newPage({ viewport: { width, height: 900 }, hasTouch: touch, isMobile: touch });
  page.setDefaultTimeout(8000);
  const base = app.appUrl + "/__tests__/chat";
  await page.goto(base);
  // Startup chooses a host from the authoritative directory.
  await page.getByRole("textbox", { name: "Message", exact: true }).waitFor();
  return { app, cloud, page, base, projects };
}

for (const width of [320, 375, 1440]) test(`new session destination shelf: host, project, filing and keyboard at ${width}px`, options, async () => {
  const { app, cloud, page } = await fixture(width);
  const shelf = page.locator(".new-session-shelf");
  const field = page.getByRole("textbox", { name: "Message", exact: true });
  const popup = page.locator(".destination-popover");
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    await button(shelf, "Host: Mac Studio").waitFor();
    assert.equal(await page.locator(".composer-toolbar .host-picker").count(), 0);
    await field.fill("Keep my draft");
    await button(shelf, "Host: Mac Studio").click();
    await popup.waitFor();
    await fits(page);
    assert.equal(await popup.getByRole("menuitemradio", { name: /Mac Studio/ }).getAttribute("aria-checked"), "true");
    assert.ok(await popup.getByRole("menuitemradio", { name: /Offline Linux/ }).isDisabled());
    await capture(page, `host-${width}`);
    await popup.getByRole("menuitemradio", { name: /Axo Cloud/ }).waitFor();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await button(shelf, "Host: Cloudflare MacBook Pro").waitFor();
    assert.equal(await field.inputValue(), "Keep my draft");
    await button(shelf, "Project: Choose project").click();
    const search = popup.getByRole("textbox", { name: "Search projects" });
    await search.waitFor();
    assert.equal(await search.evaluate(input => input === document.activeElement), true);
    assert.equal(await popup.getByRole("menuitemradio").first().getAttribute("aria-checked"), "false");
    assert.match(await popup.getByRole("menuitemradio").first().innerText(), /Zebra/);
    assert.equal(await popup.getByRole("menuitemradio", { name: "Archived", exact: true }).count(), 0);
    await fits(page);
    await capture(page, `projects-${width}`);
    await search.fill("aLLoY");
    assert.equal(await popup.getByRole("menuitemradio").count(), 1);
    await popup.locator(".symbol-database").waitFor();
    await search.press("ArrowDown");
    await page.keyboard.press("Enter");
    await button(shelf, "Project: AlloyKit").waitFor();
    assert.equal(await field.inputValue(), "Keep my draft");
    await button(shelf, "Project: AlloyKit").click();
    assert.equal(await popup.getByRole("menuitemradio", { name: "AlloyKit", exact: true }).getAttribute("aria-checked"), "true");
    await button(popup, "Don't work in a project").click();
    await button(shelf, "Project: Choose project").waitFor();
    assert.equal(await field.inputValue(), "Keep my draft");
    await button(shelf, "Project: Choose project").click();
    assert.equal(await button(popup, "Don't work in a project").getAttribute("aria-pressed"), "true");
    await search.press("Escape");
    await popup.waitFor({ state: "hidden" });
    assert.equal(await button(shelf, "Project: Choose project").evaluate(element => element === document.activeElement), true);
    await button(shelf, "Project: Choose project").click();
    await search.fill("no matches");
    await popup.getByText("No projects found").waitFor();
    await fits(page);
    await search.fill("zEbRa");
    await search.press("Enter");
    await button(shelf, "Project: Zebra").waitFor();
    await shelf.locator(".symbol-emoji").filter({ hasText: "🦓" }).waitFor();
    assert.ok((await field.boundingBox()).height < 80, "short drafts stay compact after workspace reflow");
    await capture(page, `selected-${width}`);
    await page.evaluate(() => { document.documentElement.dataset.appearance = "dark"; });
    await button(shelf, "Project: Zebra").click();
    await fits(page);
    await capture(page, `dark-${width}`);
    await search.press("Escape");
    await field.press("Enter");
    await page.getByText("Keep my draft", { exact: true }).waitFor();
    const project = cloud.projectState.projects.find(project => project.name === "Zebra");
    for (let attempt = 0; !cloud.prompts.length && attempt < 100; attempt++) await sleep(20);
    assert.equal(cloud.prompts.length, 1);
    assert.deepEqual(project.sessions, [{ hostId: sid(52), sessionId: cloud.prompts[0].sessionId }]);
    assert.equal(cloud.prompts[0].target.hostId, sid(52));
    assert.equal(await shelf.count(), 0, "existing sessions have no shelf");
    assert.deepEqual(errors, []);
  } catch (error) { await capture(page, `failure-${width}`); throw error; }
  finally { await app.close(); }
});

test("touch popovers fit the visual viewport without summoning the keyboard", options, async () => {
  const { app, page } = await fixture(375, true);
  try {
    await button(page.locator(".new-session-shelf"), "Project: Choose project").click();
    const popup = page.locator(".destination-popover");
    const search = popup.getByRole("textbox", { name: "Search projects" });
    await search.waitFor();
    assert.equal(await search.evaluate(input => input === document.activeElement), false);
    await fits(page);
    await search.fill("Alloy");
    await page.setViewportSize({ width: 375, height: 500 });
    await fits(page);
    await capture(page, "touch-375-keyboard");
    await popup.getByRole("menuitemradio", { name: "AlloyKit", exact: true }).click();
    await button(page.locator(".new-session-shelf"), "Project: AlloyKit").waitFor();
  } finally { await app.close(); }
});

test("New Project from the shelf selects the result without navigating or losing text; workspace preselects and assistant hides it", options, async () => {
  const { app, cloud, page, base, projects } = await fixture(1440);
  const shelf = page.locator(".new-session-shelf");
  const field = page.getByRole("textbox", { name: "Message", exact: true });
  try {
    await button(shelf, "Host: Mac Studio").waitFor();
    await field.fill("My project draft");
    await button(shelf, "Project: Choose project").click();
    await button(page.locator(".destination-popover"), "New project").click();
    const dialog = page.getByRole("dialog", { name: "New project", exact: true });
    await dialog.getByLabel("Project name").fill("KeystoneDB");
    await button(dialog, "Create project").click();
    await button(shelf, "Project: KeystoneDB").waitFor();
    assert.equal(await field.inputValue(), "My project draft");
    assert.ok(cloud.projectState.projects.some(project => project.name === "KeystoneDB"));
    await page.goto(base + "/projects/" + projects[1].id + "/new");
    await button(shelf, "Project: AlloyKit").waitFor();
    await button(shelf, "Project: AlloyKit").click();
    await button(page.locator(".destination-popover"), "Don't work in a project").click();
    await button(shelf, "Project: Choose project").waitFor();
    await page.goto(base + "/assistant");
    await page.getByRole("heading", { name: /Axo assistant/ }).waitFor();
    assert.equal(await shelf.count(), 0);
  } catch (error) { await capture(page, "failure-create"); throw error; }
  finally { await app.close(); }
});
