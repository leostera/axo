import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { BRANCH_CHANGED } from "@axo/protocol";
import { chromePath, hostId, listed, now, record, sid, startApp, startCloud } from "./fake-cloud.mjs";

const entry = (n, data = {}) => ({ hostId, sessionId: sid(n), branchId: sid(1), name: "Cinex AC-3 audio", createdAt: n, ...data });
const point = cursor => ({ cursor, hash: record(cursor, null).hash });
const saved = cursor => ({ epoch: 1, ...point(cursor) });
const message = (cursor, role, text) => record(cursor, { role, timestamp: 1_700_000_000_000 + cursor, content: [{ type: "text", text }] });
const original = [
  message(1, "user", "Isolate the audio burst."),
  // Several pieces of one record must still point to the same cloud cursor.
  record(2, { role: "assistant", timestamp: 1_700_000_000_002, content: [
    { type: "thinking", thinking: "Checking the layout" }, { type: "text", text: "Byte 9 is part of the BSI metadata." },
  ] }),
  message(3, "user", "Try a synthetic frame first."),
  message(4, "assistant", "The rebuilt frame passes both decoders."),
];

async function open(t, phone, transcripts, sessions, branches, hosts) {
  const cloud = await startCloud(transcripts, sessions, { branches, hosts });
  const app = await startApp(cloud);
  t.after(() => app.close());
  const page = await app.browser.newPage({
    viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    hasTouch: phone, reducedMotion: "reduce",
  });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const url = n => app.appUrl + "/__tests__/chat/" + hostId + "/" + sid(n);
  const shot = async label => {
    if (process.env.TEST_UNDECLARED_OUTPUTS_DIR)
      await page.screenshot({ path: resolve(process.env.TEST_UNDECLARED_OUTPUTS_DIR, "branches-" + label + (phone ? "-phone" : "") + ".png") });
  };
  return { page, cloud, errors, url, shot };
}

async function openPicker(page, name) {
  const button = page.locator(".conversation-header").getByRole("button", { name, exact: true });
  await button.waitFor();
  assert.equal((await button.innerText()).trim(), "", name + " is icon-only");
  assert.equal(await button.locator("svg").count(), 1, name + " uses a single icon");
  await button.click();
  const menu = page.getByRole("menu", { name, exact: true });
  await menu.waitFor();
  return menu;
}

const options = { skip: !existsSync(chromePath) && "Chrome/Chromium is required", timeout: 60_000 };
for (const phone of [false, true]) test("Branch at a message, edit, follow history, restore and backtrack on " + (phone ? "phone" : "desktop"), options, async t => {
  const transcripts = new Map([[sid(1), [...original]]]);
  const sessions = [listed(sid(1), entry(1).name, 4)];
  const calls = [];
  const fork = entry(2, { name: "Compare in FFmpeg", branchId: sid(2), parent: { hostId, sessionId: sid(1), cursor: 2 } });
  const edited = [...original.slice(0, 2), message(3, "user", "Use the original frame instead.")];
  const v1 = entry(1, { version: "edit", keep: 2, saved: saved(4) });
  const v2 = entry(3, { version: "restore", keep: 2, saved: saved(3) });
  const v3 = entry(4, { version: "backtrack", keep: 2, saved: saved(4) });
  const plans = [
    { rows: original.slice(0, 2), entries: [entry(1), fork] },
    { rows: edited, entries: [v1, { ...fork, parent: { ...fork.parent, sessionId: sid(3) } }, entry(3)] },
    { rows: original, entries: [v1, fork, v2, entry(4)] },
    { rows: original.slice(0, 2), entries: [v1, fork, v2, v3, entry(5)] },
  ];
  let snapshot = { revision: 0, entries: [] };
  let reject = false;
  const { page, cloud, url, shot, errors } = await open(t, phone, transcripts, sessions, (request, send) => {
    if (request.op === "list") return snapshot;
    if (reject) { reject = false; return { error: { code: -32009, message: "Conversation changed" } }; }
    calls.push(request);
    const { rows, entries } = plans[snapshot.revision];
    snapshot = { revision: snapshot.revision + 1, entries };
    const child = entries.at(-1);
    transcripts.set(child.sessionId, rows);
    sessions.push(listed(child.sessionId, child.name, rows.length));
    for (const s of sessions) {
      if (entries.find(e => e.sessionId === s.sessionId)?.version) {
        s.metadata = { ...s.metadata, archived: true, hasAgent: false };
      }
    }
    send("axo.client.sessions", { hostId, sessions });
    send(BRANCH_CHANGED, { hostId, sessionId: request.sessionId });
    return { ...snapshot, opened: { hostId, sessionId: child.sessionId } };
  });
  await page.addInitScript(id => {
    // A browser supporting native sharing must still show only the requested footer actions.
    Object.defineProperty(navigator, "share", { configurable: true, value: async () => {} });
    if (!localStorage.getItem("sidebar.pinnedSessions.v1")) localStorage.setItem("sidebar.pinnedSessions.v1", JSON.stringify([id]));
  }, sid(1));
  const pins = () => page.evaluate(() => JSON.parse(localStorage.getItem("sidebar.pinnedSessions.v1")));
  const input = page.getByRole("textbox", { name: "Message", exact: true });
  const reply = page.locator(".assistant-message").first();
  const user = page.locator(".user-message").last();
  const actions = async (row, readOnly = false) => {
    const footer = row.locator(".message-actions");
    await row.getByRole("button", { name: "Copy message", exact: true }).focus();
    assert.equal(await footer.getByRole("button", { name: "More actions" }).count(), 0);
    assert.equal(await footer.locator('[aria-haspopup="menu"]').count(), 0);
    assert.deepEqual(await footer.getByRole("button").evaluateAll(buttons => buttons.map(button => button.getAttribute("aria-label"))),
      readOnly ? ["Copy message", "Fork from here"] : (await row.getAttribute("class")).includes("user-message")
        ? ["Copy message", "Edit & resend", "Fork from here", "Backtrack to here"]
        : ["Copy message", "Fork from here", "Backtrack to here"]);
    assert.equal(await footer.getByRole("button", { name: "Copy message", exact: true }).count(), 1);
    assert.equal(await page.getByRole("menu", { name: "Message actions" }).count(), 0);
    const bounds = await footer.evaluate(el => {
      const buttons = [...el.querySelectorAll("button, time")].map(node => {
        const box = node.getBoundingClientRect();
        return { top: box.top, bottom: box.bottom, left: box.left, right: box.right };
      });
      return { buttons, width: innerWidth };
    });
    for (const box of bounds.buttons) {
      assert.ok(box.left >= 0 && box.right <= bounds.width, "Every action stays in the viewport");
      assert.ok(box.top < bounds.buttons[0].bottom && box.bottom > bounds.buttons[0].top, "Actions and timestamp share one row");
    }
    for (const button of await footer.getByRole("button").all()) {
      assert.equal((await button.innerText()).trim(), "", "Actions are icon-only");
      assert.equal(await button.locator("svg").count(), 1);
      assert.ok(await button.getAttribute("title"), "Each action has a tooltip");
    }
  };
  await page.goto(url(1));
  const picker = page.getByRole("button", { name: "Branches", exact: true });
  const versions = page.getByRole("button", { name: "Versions", exact: true });
  await reply.getByRole("button", { name: "Fork from here" }).waitFor();
  assert.equal(await picker.count(), 0);
  assert.equal(await versions.count(), 0);
  await input.fill("Unsent draft");
  await actions(reply);
  await actions(user);
  if (!phone) await reply.hover();
  await shot("inline-actions");
  assert.equal(await reply.getByRole("button", { name: "Edit & resend" }).count(), 0);
  assert.equal(await user.getByRole("button", { name: "Edit & resend" }).count(), 1);
  assert.equal(await page.locator(".assistant-message").last().getByRole("button", { name: "Backtrack to here" }).isDisabled(), true);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  for (const row of [user, reply]) {
    await row.getByRole("button", { name: "Copy message", exact: true }).click();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), await row.locator(".markdown").innerText());
  }
  // Right-click and the context-menu key no longer open a custom action menu.
  await reply.dispatchEvent("contextmenu", { bubbles: true, cancelable: true });
  await reply.dispatchEvent("keydown", { key: "F10", shiftKey: true, bubbles: true });
  assert.equal(await page.getByRole("menu", { name: "Message actions" }).count(), 0);
  const forkButton = reply.getByRole("button", { name: "Fork from here", exact: true });
  if (phone) await forkButton.tap();
  else { await forkButton.focus(); await forkButton.press("Enter"); }
  const dialog = page.getByRole("dialog", { name: "Fork from here" });
  await dialog.getByLabel("Session name").fill(fork.name);
  await shot("fork");
  await dialog.getByText("Create fork").click();
  const origin = page.getByRole("link", { name: /Forked from/ });
  await origin.waitFor();
  await picker.waitFor();
  assert.equal(await versions.count(), 0);
  assert.equal(page.url(), url(2));
  assert.deepEqual(calls[0].at, point(2));
  assert.equal(calls[0].name, fork.name);
  assert.equal(await input.inputValue(), "");
  await origin.click();
  const child = page.getByRole("link", { name: /Forked to/ });
  await child.waitFor();
  assert.equal(page.url(), url(1) + "#at-2");
  assert.equal(await child.count(), 1);
  await shot("trails");
  assert.equal(await input.inputValue(), "Unsent draft");
  await actions(user);
  await user.getByRole("button", { name: "Edit & resend", exact: true }).click();
  const editor = page.getByRole("textbox", { name: "Edit message" });
  await editor.fill("Use the original frame instead.");
  await shot("edit");
  reject = true;
  await page.getByText("Send edit", { exact: true }).click();
  await page.getByText("Conversation changed", { exact: true }).waitFor();
  assert.equal(await editor.inputValue(), "Use the original frame instead.");
  await page.getByText("Send edit", { exact: true }).click();
  await page.waitForURL(url(3));
  await page.locator(".user-bubble").getByText("Use the original frame instead.", { exact: true }).waitFor();
  assert.deepEqual(calls[1].at, point(3));
  assert.equal(calls[1].text, "Use the original frame instead.");
  assert.equal(await input.inputValue(), "Unsent draft");
  assert.deepEqual(await pins(), [sid(3)]);
  const branches = await openPicker(page, "Branches");
  assert.equal(await branches.getByRole("menuitem").count(), 2, "Only the two active branches are listed");
  await branches.getByRole("menuitem", { name: /Compare in FFmpeg/ }).click();
  await origin.waitFor();
  assert.equal(page.url(), url(2) + "#at-2");
  assert.equal(await versions.count(), 0, "The fork has no versions of its own");
  await origin.click();
  await page.getByRole("link", { name: "Previous version" }).click();
  const restore = page.getByRole("button", { name: "Restore version" });
  await restore.waitFor();
  assert.equal(await input.count(), 0);
  await page.getByText("The rebuilt frame passes both decoders.", { exact: true }).waitFor();
  await actions(user, true);
  assert.equal(await user.getByRole("button", { name: "Fork from here" }).count(), 1);
  assert.equal(await user.getByRole("button", { name: "Edit & resend" }).count(), 0);
  assert.equal(await user.getByRole("button", { name: "Backtrack to here" }).count(), 0);
  cloud.write(sid(1), { role: "assistant", content: "Later native activity" });
  await page.reload({ waitUntil: "networkidle" });
  await restore.waitFor();
  assert.equal(page.url(), url(1) + "#at-2");
  assert.equal(await page.getByText("Later native activity").count(), 0);
  await user.getByRole("button", { name: "Fork from here" }).waitFor();
  const history = await openPicker(page, "Versions");
  await history.getByRole("menuitem", { name: /Before edit/ }).waitFor();
  assert.equal(await history.getByRole("menuitem").count(), 1, "Versions excludes active branches");
  assert.equal(await history.getByText(fork.name).count(), 0);
  await shot("history");
  await page.keyboard.press("Escape");
  await restore.click();
  await page.waitForURL(url(4));
  await input.waitFor();
  assert.deepEqual(await pins(), [sid(4)]);
  assert.equal(calls[2].head, 4);
  assert.equal(calls[2].at, undefined);
  await actions(reply);
  await reply.getByRole("button", { name: "Backtrack to here", exact: true }).click();
  await page.getByRole("button", { name: "Backtrack", exact: true }).click();
  await page.waitForURL(url(5));
  await page.getByRole("button", { name: /3 previous versions/ }).click();
  await page.getByRole("menuitem", { name: /Before backtrack/ }).waitFor();
  assert.deepEqual(calls.map(call => call.op), ["fork", "edit", "restore", "backtrack"]);
  assert.deepEqual(calls.map(call => call.revision), [0, 1, 2, 3]);
  assert.equal(cloud.prompts.length, 0);
  assert.deepEqual(errors, []);
});

test("A split link loads older pages, and a saved version refuses a mismatched tip", options, async t => {
  const rows = Array.from({ length: 95 }, (_, i) => message(i + 1, i % 2 === 0 ? "user" : "assistant", "Message " + (i + 1)));
  const transcript = new Map([[sid(1), rows], [sid(2), original]]);
  const version = listed(sid(2), "Saved", 4);
  version.metadata = { ...version.metadata, archived: true, hasAgent: false };
  const { page, url, errors } = await open(t, false, transcript, [listed(sid(1), "Original", rows.length), version], () => ({
    revision: 1, entries: [entry(1), entry(2, { version: "backtrack", keep: 6, saved: { ...saved(4), epoch: 2 } })],
  }));
  await page.goto(url(1) + "#at-6");
  const link = page.getByRole("link", { name: "Previous version" });
  await link.waitFor();
  assert.equal(await page.getByRole("button", { name: "Branches" }).count(), 0, "A saved version is not a second branch");
  const bounds = await link.boundingBox();
  assert.ok(bounds.y > 0 && bounds.y < 750, "A deep link lands at its split");
  const history = await openPicker(page, "Versions");
  await history.getByRole("menuitem", { name: /Before backtrack/ }).click();
  await page.getByText(/The saved transcript has changed/).waitFor();
  assert.equal(await page.getByRole("button", { name: "Restore version" }).isDisabled(), true);
  assert.equal(await page.locator(".user-message").count(), 0);
  assert.deepEqual(errors, []);
});

test("Edits respect skill invocation, attachments and destination-specific fork choices", options, async t => {
  const skill = '<skill name="mcpfs" location="/tmp/mcpfs/SKILL.md">\nReferences are relative to /tmp/mcpfs.\n\nFind tools.\n</skill>';
  const history = [
    message(1, "user", "Read this\n[Attached image: axo.png at /tmp/a.png axo-asset:sha256:" + "a".repeat(64) + "]"),
    message(2, "user", skill + "\n\nuse $mcpfs today"),
    message(3, "assistant", "Read the tools."),
  ];
  const hosts = [
    { hostId, hostGeneration: sid(10), label: "Mac", hostKind: "macos", online: true, lastSeenAt: now },
    { hostId: sid(9), hostGeneration: sid(11), label: "Starbase", hostKind: "windows", online: true, lastSeenAt: now },
  ];
  const calls = [];
  const { page, url, errors } = await open(t, false, new Map([[sid(1), history]]), [listed(sid(1), "Read tools", 3)], request => {
    if (request.op === "list") return { revision: 0, entries: [] };
    calls.push(request);
    return { error: { code: -32009, message: "Busy attempt " + calls.length } };
  }, hosts);
  await page.goto(url(1));
  const edit = page.getByRole("button", { name: "Edit & resend", exact: true });
  assert.equal(await edit.first().isDisabled(), true, "Never resend with an implicit attachment loss");
  await edit.last().click();
  const editor = page.getByRole("textbox", { name: "Edit message" });
  assert.equal(await editor.inputValue(), "use $mcpfs today");
  await editor.fill("use $mcpfs again");
  await page.getByText("Run $mcpfs again").waitFor();
  await editor.press("Control+Enter");
  await page.getByText("Busy attempt 1").waitFor();
  assert.equal(calls[0].skill, "mcpfs");
  await editor.fill("use $other instead");
  await page.getByText("Send as plain text").waitFor();
  await editor.press("Control+Enter");
  await page.getByText("Busy attempt 2").waitFor();
  assert.equal(calls[1].skill, undefined);
  await editor.press("Escape");
  const row = page.locator(".assistant-message");
  const fork = row.getByRole("button", { name: "Fork from here", exact: true });
  await fork.focus();
  await fork.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Fork from here" });
  await dialog.getByLabel("Machine").selectOption(sid(9));
  const path = dialog.getByLabel("Destination folder");
  await path.fill("relative");
  assert.equal(await dialog.getByText("Create fork").isDisabled(), true);
  await path.fill("C:\\src\\axo");
  await dialog.getByText(/fork opens in Codex/).waitFor();
  await dialog.getByText("Create fork").click();
  await dialog.getByText("Busy attempt 3").waitFor();
  await dialog.getByText("Create fork").click();
  await dialog.getByText("Busy attempt 4").waitFor();
  assert.equal(calls[2].agent, "codex");
  assert.equal(calls[2].folder, "C:\\src\\axo");
  assert.equal(calls[2].destinationHostId, sid(9));
  assert.equal(calls[2].requestId, calls[3].requestId);
  assert.deepEqual(errors, []);
});

test("A non-Pi session keeps its branch links and explains unavailable actions", options, async t => {
  const child = listed(sid(2), "FFmpeg", original.length);
  child.metadata.agent = "codex";
  const { page, url } = await open(t, false, new Map([[sid(1), original], [sid(2), original]]),
    [listed(sid(1), "Original", original.length), child], () => ({
      revision: 1, entries: [entry(1), entry(2, { branchId: sid(2), name: "FFmpeg", parent: { hostId, sessionId: sid(1), cursor: 2 } })],
    }));
  await page.goto(url(2));
  const origin = page.getByRole("link", { name: /Forked from/ });
  await origin.waitFor();
  const row = page.locator(".user-message").first();
  for (const name of ["Fork from here", "Backtrack to here", "Edit & resend"]) {
    const button = row.getByRole("button", { name, exact: true });
    assert.equal(await button.isDisabled(), true);
    assert.equal(await button.getAttribute("title"), "Branching requires a Pi session.");
  }
  assert.equal(await row.getByRole("button", { name: "Copy message", exact: true }).isEnabled(), true);
  await origin.click();
  await page.getByRole("link", { name: /Forked to/ }).waitFor();
  assert.equal(page.url(), url(1) + "#at-2");
});

for (const phone of [false, true]) test("Message action toolbars never overlap adjacent messages on " + (phone ? "phone" : "desktop"), options, async t => {
  const history = [
    message(1, "user", "what policies do I need to add to the cloudflare api token?"),
    message(2, "user", "please use the actual provider logos"),
    message(3, "assistant", "First reply block."),
    message(4, "assistant", "Second reply block."),
    message(5, "user", "Final user prompt."),
  ];
  const { page, url, shot, errors } = await open(t, phone, new Map([[sid(1), history]]), [listed(sid(1), "Adjacent messages", history.length)], () => ({
    revision: 0, entries: [],
  }));
  await page.goto(url(1));
  await page.getByText("Final user prompt.", { exact: true }).waitFor();

  const rows = page.locator(".transcript-column > .message");
  const count = await rows.count();
  assert.equal(count, 5);

  for (let i = 0; i < count - 1; i++) {
    const current = rows.nth(i);
    const next = rows.nth(i + 1);
    const footer = current.locator("> .message-actions");
    assert.equal(await footer.count(), 1);
    if (!phone) await current.hover();
    else await footer.scrollIntoViewIfNeeded();

    const geometry = await page.evaluate(([curEl, nextEl]) => {
      const actions = curEl.querySelector(":scope > .message-actions");
      const actionsRect = actions.getBoundingClientRect();
      const nextRect = nextEl.getBoundingClientRect();
      const controls = [...actions.querySelectorAll("button, time")].flatMap(node => {
        const rect = node.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return [];
        const midX = rect.left + rect.width / 2;
        const bottomY = rect.bottom - Math.min(2, rect.height / 4);
        const midY = rect.top + rect.height / 2;
        const hitMid = document.elementFromPoint(midX, midY);
        const hitBottom = document.elementFromPoint(midX, bottomY);
        return [{
          tag: node.tagName.toLowerCase(),
          label: node.getAttribute("aria-label") || node.textContent?.trim() || "",
          top: rect.top,
          bottom: rect.bottom,
          hitMidInside: node.contains(hitMid),
          hitBottomInside: node.contains(hitBottom),
          hitBottomClass: hitBottom?.className || "",
        }];
      });
      return {
        actionsBottom: actionsRect.bottom,
        nextTop: nextRect.top,
        gap: nextRect.top - actionsRect.bottom,
        controls,
      };
    }, [await current.elementHandle(), await next.elementHandle()]);

    if (i === 0) {
      await shot("consecutive-user-actions");
      if (!phone) assert.ok(geometry.controls.some(control => control.tag === "time"), "Hovered user message shows its timestamp without clipping");
    }
    assert.ok(geometry.controls.length >= 3, `Expected visible action buttons on row ${i}`);
    assert.ok(geometry.gap >= 4, `Row ${i} toolbar overlaps row ${i + 1}: gap=${geometry.gap.toFixed(1)}px`);
    for (const control of geometry.controls) {
      assert.ok(control.bottom <= geometry.nextTop, `Control ${control.label} bottom (${control.bottom}) crosses next message top (${geometry.nextTop})`);
      assert.equal(control.hitMidInside, true, `Control ${control.label} center is occluded by ${control.hitBottomClass}`);
      assert.equal(control.hitBottomInside, true, `Control ${control.label} lower edge is occluded by ${control.hitBottomClass}`);
    }
  }
  assert.deepEqual(errors, []);
});
