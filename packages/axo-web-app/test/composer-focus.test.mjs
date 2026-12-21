import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { chromePath, hostId, listed, record, sid, startApp, startCloud } from "./fake-cloud.mjs";

const options = { skip: !existsSync(chromePath) && "Set CHROME_PATH to run browser tests", timeout: 60_000 };
const button = (page, name) => page.getByRole("button", { name, exact: true });
const composer = page => page.getByRole("textbox", { name: "Message", exact: true });
const focused = locator => locator.evaluate(element => element === document.activeElement);
const expectComposer = page => page.waitForFunction(() =>
  document.activeElement === document.querySelector('textarea[aria-label="Message"]'));

async function fixture(t) {
  const sessions = [listed(sid(1), "First chat", 40), listed(sid(2), "Second chat", 1)];
  const transcripts = new Map(sessions.map(session => [session.sessionId,
    Array.from({ length: session.head }, (_, i) => record(i + 1, {
      role: i % 2 ? "assistant" : "user", content: `History ${session.sessionId} row ${i + 1}\n\nA longer paragraph keeps the transcript scrollable while testing focus restoration.`,
    })),
  ]));
  const projects = [71, 72].map((n, i) => ({ id: sid(n), name: `Project ${i + 1}`, icon: "folder",
    instructions: "", pinned: true, archived: false, sessions: [] }));
  const cloud = await startCloud(transcripts, sessions, { projects });
  const app = await startApp(cloud);
  t.after(() => app.close());
  const base = app.appUrl + "/__tests__/chat";
  async function pageFor(context = {}) {
    const page = await app.browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce", ...context });
    page.setDefaultTimeout(6000);
    await page.addInitScript(() => {
      window.composerFocusCalls = [];
      const focus = HTMLElement.prototype.focus;
      HTMLElement.prototype.focus = function(options) {
        if (this.matches('textarea[aria-label="Message"]')) window.composerFocusCalls.push(options);
        return focus.call(this, options);
      };
    });
    await page.goto(`${base}/${hostId}/${sid(1)}`);
    await page.getByRole("heading", { name: "First chat", exact: true }).waitFor();
    return page;
  }
  return { app, cloud, base, pageFor };
}

async function select(page, name) {
  await page.getByRole("navigation", { name: "Chats", exact: true }).getByText(name, { exact: true }).click();
  await page.getByRole("heading", { level: 1, name, exact: true }).waitFor();
}

// Exercise a selection change while a modal owns focus, without dismissing that modal.
// A real pointer cannot reach the inert background; late navigation can still update it.
async function backgroundSelect(page, name) {
  await page.locator(".chats-panel .chat-row").filter({ hasText: name }).evaluate(row => row.click());
  await page.getByRole("heading", { level: 1, name, exact: true }).waitFor();
}

test("composer follows sessions, projects, repeated New chat and Ask Axo with preventScroll", options, async t => {
  const { pageFor } = await fixture(t);
  const page = await pageFor();
  await expectComposer(page);
  for (const name of ["Second chat", "First chat", "Second chat"]) {
    await select(page, name);
    await expectComposer(page);
  }
  for (let i = 0; i < 2; i++) {
    await button(page, "New chat").click();
    await expectComposer(page);
  }
  await composer(page).fill("Preserved project draft");
  // Filing changes projectId without changing draftKey; focus still follows the choice.
  for (const name of ["Project 1", "Project 2"]) {
    await page.locator(".destination-project").click();
    await page.getByRole("menuitemradio", { name, exact: true }).click();
    await expectComposer(page);
    assert.equal(await composer(page).inputValue(), "Preserved project draft");
  }
  // Project workspace navigation mounts a coordinator, rather than only changing filing.
  for (const name of ["Project 1", "Project 2"]) {
    await page.locator(".pinned-project-link").filter({ hasText: name }).click();
    await expectComposer(page);
    await page.locator(".conversation-project").filter({ hasText: name }).waitFor();
  }
  for (let i = 0; i < 2; i++) {
    await page.getByRole("link", { name: "Ask Axo", exact: true }).click();
    await expectComposer(page);
  }
  const calls = await page.evaluate(() => window.composerFocusCalls);
  assert.ok(calls.length >= 12, "each navigation requests focus, even when the destination is already selected");
  assert.ok(calls.every(call => call?.preventScroll === true));
  await page.screenshot({ path: "/tmp/axo-web-autofocus-desktop.png" });
});

test("Settings, Search, New Project and Chat Info retain focus until dismissed to the conversation", options, async t => {
  const { pageFor } = await fixture(t);
  const page = await pageFor();
  await expectComposer(page);
  for (const [open, close, title, destination] of [
    ["Settings", "Close Settings", "Settings", "Second chat"],
    ["Search chats", "Close Search", "Search", "First chat"],
  ]) {
    await button(page, open).click();
    const dialog = page.getByRole("dialog", { name: title, exact: true });
    await dialog.waitFor();
    await page.evaluate(() => { window.composerFocusCalls = []; });
    await backgroundSelect(page, destination);
    assert.equal(await composer(page).evaluate(element => element === document.activeElement), false);
    assert.equal(await dialog.evaluate(element => element.contains(document.activeElement)), true);
    assert.deepEqual(await page.evaluate(() => window.composerFocusCalls), []);
    await button(dialog, close).click();
    await expectComposer(page);
  }
  // Closing a sheet doesn't jump a reader from older history to the composer.
  const transcript = page.getByTestId("transcript");
  await transcript.getByText(/row 40/).waitFor();
  await transcript.evaluate(element => { element.scrollTop = element.scrollHeight - element.clientHeight - 100; });
  await button(page, "Jump to latest").waitFor();
  const top = await transcript.evaluate(element => element.scrollTop);
  await button(page, "Search chats").click();
  const search = page.getByRole("dialog", { name: "Search", exact: true });
  const input = search.getByRole("textbox", { name: "Search chats", exact: true });
  await input.fill("First");
  assert.equal(await focused(input), true);
  await page.keyboard.press("Escape");
  await expectComposer(page);
  assert.equal(await transcript.evaluate(element => element.scrollTop), top);
  // Keyboard toggles and result selection both return to the composer.
  await page.keyboard.press("Control+k");
  await search.waitFor();
  await page.keyboard.press("Control+k");
  await expectComposer(page);
  await button(page, "Search chats").click();
  await search.locator(".search-result").filter({ hasText: "Second chat" }).click();
  await expectComposer(page);

  await button(page, "Chat info").click();
  await page.getByRole("complementary", { name: "Chat info" }).waitFor();
  await backgroundSelect(page, "First chat");
  assert.equal(await focused(composer(page)), false);
  await button(page, "Close chat info").click();
  await expectComposer(page);

  await button(page, "New chat").click();
  await page.locator(".destination-project").click();
  await button(page.getByRole("dialog", { name: "Choose project" }), "New project").click();
  const project = page.getByRole("dialog", { name: "New project", exact: true });
  const name = project.getByLabel("Project name");
  await name.fill("Do not steal my project name");
  await backgroundSelect(page, "First chat");
  assert.equal(await focused(name), true);
  await button(project, "Cancel").click();
  await expectComposer(page);
});

for (const width of [390, 1024]) test(`coarse-pointer touch at ${width}px never automatically opens the keyboard`, options, async t => {
  const { pageFor } = await fixture(t);
  const page = await pageFor({ viewport: { width, height: 900 }, hasTouch: true, isMobile: true });
  assert.equal(await page.evaluate(() => matchMedia("(pointer: coarse)").matches), true);
  const sidebar = async () => { if (width < 900) await button(page, "Chats menu").click(); };
  await sidebar();
  await select(page, "Second chat");
  await sidebar();
  await button(page, "New chat").click();
  await sidebar();
  await page.getByRole("link", { name: "Ask Axo", exact: true }).click();
  await sidebar();
  await button(page, "Settings").click();
  await button(page.getByRole("dialog", { name: "Settings", exact: true }), "Close Settings").click();
  if (width < 900) await button(page, "Conversation").click();
  assert.equal(await focused(composer(page)), false);
  assert.deepEqual(await page.evaluate(() => window.composerFocusCalls), []);
  await page.screenshot({ path: `/tmp/axo-web-autofocus-touch-${width}.png` });
  // Touch users can still deliberately focus and type.
  await composer(page).tap();
  assert.equal(await focused(composer(page)), true);
});

test("fine-pointer narrow keyboard layouts focus immediately but never behind the sidebar drawer", options, async t => {
  const { pageFor } = await fixture(t);
  const page = await pageFor({ viewport: { width: 820, height: 900 } });
  assert.equal(await page.evaluate(() => matchMedia("(pointer: coarse)").matches), false);
  await expectComposer(page);
  await button(page, "Chats menu").click();
  await page.evaluate(() => { window.composerFocusCalls = []; });
  await backgroundSelect(page, "Second chat");
  await expectComposer(page); // Explicit selection closes the drawer.
  await button(page, "Chats menu").click();
  await page.evaluate(() => { window.composerFocusCalls = []; });
  await button(page, "Settings").click();
  await button(page.getByRole("dialog", { name: "Settings", exact: true }), "Close Settings").click();
  assert.deepEqual(await page.evaluate(() => window.composerFocusCalls), []);
  await button(page, "Conversation").click();
  await expectComposer(page);
});

test("local Fork and Backtrack dialogs return focus after Cancel, Close and Escape", options, async t => {
  const { pageFor } = await fixture(t);
  const page = await pageFor();
  await expectComposer(page);
  const row = page.locator(".user-message").last();
  for (const [action, title] of [["Fork from here", "Fork from here"], ["Backtrack to here", "Backtrack to this message?"]]) {
    for (const dismiss of ["Cancel", "Close", "Escape"]) {
      await button(row, "More actions").click();
      await page.getByRole("menuitem", { name: action, exact: true }).click();
      const dialog = page.getByRole("dialog", { name: title, exact: true });
      await dialog.waitFor();
      assert.equal(await focused(composer(page)), false);
      if (dismiss === "Escape") await page.keyboard.press("Escape");
      else await button(dialog, dismiss).click();
      await dialog.waitFor({ state: "detached" });
      await expectComposer(page);
    }
  }
});

test("compact workspace dismissal returns to the fine-pointer composer by Close or Escape", options, async t => {
  const { pageFor } = await fixture(t);
  const page = await pageFor({ viewport: { width: 700, height: 900 } });
  await button(page, "Chats menu").click();
  await page.locator(".pinned-project-link").filter({ hasText: "Project 1" }).click();
  await expectComposer(page);
  for (const dismiss of ["Close workspace", "Escape"]) {
    await button(page, "Open workspace").click();
    await button(page, "Close workspace").waitFor();
    assert.equal(await page.evaluate(() => document.activeElement?.matches('textarea[aria-label="Message"]')), false);
    if (dismiss === "Escape") await page.keyboard.press("Escape");
    else await button(page, dismiss).click();
    await expectComposer(page);
  }
});

test("locally owned Requests and tool-output sheets restore composer focus on dismissal", options, async t => {
  const { pageFor, cloud } = await fixture(t);
  const page = await pageFor();
  await expectComposer(page);
  cloud.ask({ id: sid(91), sessionId: sid(1), kind: "confirm", askedBy: "agent", message: "Continue?",
    createdAt: Date.now(), expiresAt: Date.now() + 300_000 });
  await button(page, "Requests, 1 pending").click();
  const inbox = page.getByRole("dialog", { name: "Requests", exact: true });
  await inbox.waitFor();
  await button(inbox, "Close requests").click();
  await expectComposer(page);
  cloud.settle(sid(91));
  cloud.write(sid(1), { role: "assistant", content: [{ type: "toolCall", id: "focus-output", name: "bash", arguments: { command: "list files" } }] });
  cloud.write(sid(1), { role: "toolResult", toolCallId: "focus-output", toolName: "bash", content: [{ type: "text", text: Array.from({ length: 30 }, (_, i) => `Output line ${i}`).join("\n") }] });
  await page.getByTestId("tool-card").locator(".tool-row").click();
  for (const dismiss of ["Close bash output", "Escape"]) {
    await page.getByRole("button", { name: /See full output/ }).click();
    const output = page.getByRole("dialog", { name: "bash output", exact: true });
    await output.waitFor();
    if (dismiss === "Escape") await page.keyboard.press("Escape");
    else await button(output, dismiss).click();
    await expectComposer(page);
  }
});

test("coarse-pointer iPad keyboard navigation focuses, but a subsequent tap never summons the keyboard", options, async t => {
  const { pageFor } = await fixture(t);
  const page = await pageFor({ viewport: { width: 1024, height: 900 }, hasTouch: true, isMobile: true });
  assert.equal(await page.evaluate(() => matchMedia("(pointer: coarse)").matches), true);
  assert.equal(await focused(composer(page)), false);
  await page.keyboard.press("Control+n");
  await expectComposer(page);
  await button(page, "Settings").tap();
  await button(page.getByRole("dialog", { name: "Settings", exact: true }), "Close Settings").tap();
  assert.equal(await focused(composer(page)), false);
  await page.keyboard.press("Control+k");
  await page.getByRole("dialog", { name: "Search", exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await expectComposer(page);
  await page.evaluate(() => { window.composerFocusCalls = []; });
  await select(page, "Second chat");
  assert.equal(await focused(composer(page)), false);
  assert.deepEqual(await page.evaluate(() => window.composerFocusCalls), []);
});

test("inline branch edits, queued-message edits, rename inputs and elicitation forms keep control", options, async t => {
  const { pageFor, cloud } = await fixture(t);
  const page = await pageFor();
  await expectComposer(page);
  const noFocusOnReturn = async () => {
    await button(page, "Settings").click();
    await page.evaluate(() => { window.composerFocusCalls = []; });
    await button(page.getByRole("dialog", { name: "Settings", exact: true }), "Close Settings").click();
    assert.equal(await focused(composer(page)), false);
    assert.deepEqual(await page.evaluate(() => window.composerFocusCalls), []);
  };
  const user = page.locator(".user-message").last();
  await button(user, "More actions").click();
  await page.getByRole("menuitem", { name: "Edit & resend", exact: true }).click();
  const branch = page.getByRole("textbox", { name: "Edit message", exact: true });
  await branch.fill("Keep editing this branch");
  await noFocusOnReturn();
  assert.equal(await branch.inputValue(), "Keep editing this branch");
  await button(page.locator(".branch-edit"), "Cancel").click();

  cloud.status(sid(1), "working");
  await page.getByTestId("agent-activity").waitFor();
  await composer(page).fill("Queued draft");
  await composer(page).press("Alt+Enter");
  const queue = page.locator(".queue-row").filter({ hasText: "Queued draft" });
  await button(queue, "More actions").click();
  await page.getByRole("menuitem", { name: "Edit message", exact: true }).click();
  const editor = page.getByRole("textbox", { name: "Edit queued message", exact: true });
  await editor.fill("Keep editing this queue item");
  await noFocusOnReturn();
  assert.equal(await editor.inputValue(), "Keep editing this queue item");
  await button(page.locator(".queue-row"), "Cancel").click();

  await button(page, "Settings").click();
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  await button(settings, "Machines").click();
  await button(settings, "Rename Mac").click();
  const rename = settings.locator(".mac-name-input");
  await rename.fill("Unfinished rename");
  await backgroundSelect(page, "Second chat");
  assert.equal(await focused(rename), true);
  await button(settings, "Close Settings").click();
  await expectComposer(page);

  cloud.ask({
    id: sid(90), sessionId: sid(2), askedBy: "agent", kind: "form", title: "Deployment details",
    message: "Choose a label", createdAt: Date.now(), expiresAt: Date.now() + 300_000,
    form: { requestedSchema: { type: "object", required: ["label"], properties: {
      label: { type: "string", title: "Label" },
    } } },
  });
  const answer = page.getByRole("textbox", { name: /^Label/ });
  await answer.fill("Still answering");
  await noFocusOnReturn();
  assert.equal(await answer.inputValue(), "Still answering");
  // Ordinary live transcript updates must not focus the composer either.
  await answer.focus();
  cloud.write(sid(2), { role: "assistant", content: "Live update while answering" });
  await page.getByText("Live update while answering", { exact: true }).waitFor();
  assert.equal(await focused(answer), true);
});
