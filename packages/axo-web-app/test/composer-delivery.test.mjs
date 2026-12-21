import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { ASSISTANT_METHOD, QUEUE_METHOD } from "@axo/protocol";
import { chromePath, hostId, listed, record, sid, sleep, startApp, startCloud } from "./fake-cloud.mjs";

const chat = sid(1);
const promptMethod = "axo.remote.session.prompt";
const createMethod = "axo.remote.session.create";
const options = { skip: !existsSync(chromePath) && "Chrome/Chromium is required", timeout: 60_000 };

async function eventually(check) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await sleep(25);
  }
  assert.fail("Timed out waiting for fixture state");
}

async function fixture(t, config) {
  const cloud = await startCloud(new Map([[chat, [record(1, { role: "user", content: "Earlier" })]]]),
    [listed(chat, "Composer delivery", 1)], config);
  const app = await startApp(cloud);
  t.after(() => app.close());
  const page = await app.browser.newPage({ viewport: { width: 1180, height: 900 } });
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.goto(`${app.appUrl}/__tests__/chat/${hostId}/${chat}`, { waitUntil: "networkidle" });
  await page.getByText("Earlier", { exact: true }).waitFor();
  const input = page.getByRole("textbox", { name: "Message", exact: true });
  return { cloud, app, page, input, send: page.getByRole("button", { name: "Send", exact: true }) };
}

async function editableAndFocused(input, value) {
  assert.deepEqual(await input.evaluate(element => ({
    enabled: !element.disabled, focused: document.activeElement === element, value: element.value,
  })), { enabled: true, focused: true, value });
}

for (const via of ["Enter", "Send button"]) {
  for (const next of ["", "next draft, typed while RPC waits!"]) {
    test(`${via}: slow refusal never blocks typing or clobbers ${next ? "the next draft" : "restoration"}`, options, async t => {
      const { cloud, page, input, send } = await fixture(t);
      cloud.holdReplies(promptMethod);
      await input.fill("first message");
      if (via === "Enter") await input.press("Enter");
      else await send.click();
      // Check before the RPC responds, and type through the existing focus (no fill/refocus).
      await editableAndFocused(input, "");
      await page.keyboard.type(next);
      await editableAndFocused(input, next);
      await eventually(() => cloud.repliesHeld(promptMethod) === 1);
      assert.equal(cloud.prompts[0].text, "first message");
      cloud.releaseReplies(promptMethod, { code: -32005, message: "Delivery refused" });
      if (next) await page.getByText("Not sent · your next draft is unchanged", { exact: true }).waitFor();
      else await eventually(async () => await input.inputValue() === "first message");
      await editableAndFocused(input, next || "first message");
      if (next) {
        await page.getByTestId("pending-prompt").getByRole("button", { name: "Remove", exact: true }).click();
        assert.equal(await input.inputValue(), next);
      }
    });
  }
}

test("back-to-back Enter queues payloads in order while the first RPC is pending", options, async t => {
  const { cloud, page, input, send } = await fixture(t);
  cloud.holdReplies(promptMethod);
  await input.fill("first message");
  await input.press("Enter");
  await editableAndFocused(input, "");
  await page.keyboard.type("second message");
  assert.equal(await send.isEnabled(), true);
  await page.keyboard.press("Enter");
  await editableAndFocused(input, "");
  await page.keyboard.type("third message still drafting");
  await eventually(() => cloud.repliesHeld(promptMethod) === 1);
  assert.deepEqual(cloud.prompts.map(p => p.text), ["first message"]);
  cloud.releaseReplies(promptMethod);
  await eventually(() => cloud.prompts.length === 2);
  assert.deepEqual(cloud.prompts.map(p => p.text), ["first message", "second message"]);
  await editableAndFocused(input, "third message still drafting");
});

test("slow host queue acceptance clears the composer without blocking the next message", options, async t => {
  const { cloud, page, input, send } = await fixture(t);
  cloud.status(chat, "working");
  await page.getByTestId("agent-activity").waitFor();
  cloud.holdReplies(QUEUE_METHOD);
  await input.fill("queued first");
  await input.press("Alt+Enter");
  await editableAndFocused(input, "");
  await page.keyboard.type("queued second");
  await page.keyboard.press("Alt+Enter");
  await editableAndFocused(input, "");
  await page.keyboard.type("next draft");
  await eventually(() => cloud.repliesHeld(QUEUE_METHOD) >= 1);
  cloud.releaseReplies(QUEUE_METHOD);
  await page.locator(".queue-text").filter({ hasText: "queued second" }).waitFor();
  await editableAndFocused(input, "next draft");
});

test("initial session creation gates only Send and carries the next draft into the new session", options, async t => {
  const { cloud, page, input, send } = await fixture(t);
  await page.getByRole("button", { name: "New chat", exact: true }).click();
  cloud.holdReplies(createMethod);
  await input.fill("create with this payload");
  // The destination catalog loads asynchronously; submit only once Send is available.
  await eventually(() => send.isEnabled());
  await input.press("Enter");
  await editableAndFocused(input, "");
  await page.keyboard.type("next draft during creation");
  await eventually(() => cloud.repliesHeld(createMethod) === 1);
  assert.equal(await send.isDisabled(), true);
  await editableAndFocused(input, "next draft during creation");
  cloud.releaseReplies(createMethod);
  await eventually(() => cloud.prompts.length === 1);
  assert.equal(cloud.prompts[0].text, "create with this payload");
  await editableAndFocused(input, "next draft during creation");
  await page.keyboard.type(" + after creation");
  await editableAndFocused(input, "next draft during creation + after creation");
});

test("typing before the first host hello survives connection without losing keystrokes", options, async t => {
  const cloud = await startCloud(new Map(), []);
  cloud.holdReplies("axo.client.hello");
  const app = await startApp(cloud);
  t.after(() => app.close());
  const page = await app.browser.newPage();
  await page.goto(`${app.appUrl}/__tests__/chat/`, { waitUntil: "domcontentloaded" });
  const input = page.getByRole("textbox", { name: "Message", exact: true });
  await input.waitFor();
  await input.focus();
  await page.keyboard.type("draft before the first connection");
  await editableAndFocused(input, "draft before the first connection");
  await eventually(() => cloud.repliesHeld("axo.client.hello") >= 1).catch(async error => {
    throw new Error(`${error.message}; held=${cloud.repliesHeld("axo.client.hello")}; body=${await page.locator("body").innerText()}`);
  });
  cloud.releaseReplies("axo.client.hello");
  await eventually(async () => await page.getByText("Loading chats…", { exact: true }).count() === 0);
  await editableAndFocused(input, "draft before the first connection");
  await page.keyboard.type(" and after");
  await editableAndFocused(input, "draft before the first connection and after");
});

test("offline and reconnecting hosts gate only Send, never typing", options, async t => {
  const { cloud, page, input, send } = await fixture(t);
  await input.fill("before offline");
  cloud.hostOnline(false);
  await eventually(() => send.isDisabled());
  await editableAndFocused(input, "before offline");
  await page.keyboard.type(" + offline typing");
  cloud.hostOnline(true);
  await eventually(() => send.isEnabled());
  cloud.pause();
  for (const socket of cloud.wss.clients) socket.close(1012, "Fixture reconnect");
  await eventually(() => send.isDisabled());
  await editableAndFocused(input, "before offline + offline typing");
  await page.keyboard.type(" + reconnect typing");
  await editableAndFocused(input, "before offline + offline typing + reconnect typing");
  cloud.resume();
  await eventually(() => send.isEnabled());
  assert.equal(await input.inputValue(), "before offline + offline typing + reconnect typing");
});

test("the assistant voice bridge queues behind a slow send without blocking the next typed draft", options, async t => {
  const hosts = [{ hostId, hostGeneration: sid(98), label: "Axo Cloud", hostKind: "cloud", online: true, lastSeenAt: new Date().toISOString() }];
  const { cloud, app } = await fixture(t, { hosts });
  const page = await app.browser.newPage({ viewport: { width: 540, height: 660 } });
  await page.goto(`${app.appUrl}/__tests__/chat/assistant?surface=bubble`, { waitUntil: "networkidle" });
  const input = page.getByRole("textbox", { name: "Message", exact: true });
  const send = page.getByRole("button", { name: "Send", exact: true });
  await page.waitForFunction(() => typeof window.axoAssistantVoice === "function");
  await input.fill("first question");
  await eventually(() => send.isEnabled());
  cloud.holdReplies(promptMethod);
  await input.press("Enter");
  await eventually(() => cloud.repliesHeld(promptMethod) === 1);
  await editableAndFocused(input, "");
  const spoken = page.evaluate(() => window.axoAssistantVoice("voice-during-delivery", "spoken follow-up"));
  await page.getByTestId("pending-prompt").filter({ hasText: "spoken follow-up" }).waitFor();
  await page.keyboard.type("next typed question");
  cloud.releaseReplies(promptMethod);
  assert.equal(await spoken, "sent");
  await eventually(() => cloud.prompts.length === 2);
  assert.deepEqual(cloud.prompts.map(p => p.text), ["first question", "spoken follow-up"]);
  await editableAndFocused(input, "next typed question");
});

test("Ask Axo remains editable during lookup, creation and delivery", options, async t => {
  const hosts = [{ hostId, hostGeneration: sid(98), label: "Axo Cloud", hostKind: "cloud", online: true, lastSeenAt: new Date().toISOString() }];
  const { cloud, app, page, input, send } = await fixture(t, { hosts });
  cloud.holdReplies(ASSISTANT_METHOD);
  await page.goto(`${app.appUrl}/__tests__/chat/assistant`, { waitUntil: "domcontentloaded" });
  await input.waitFor();
  await eventually(() => cloud.repliesHeld(ASSISTANT_METHOD) > 0);
  assert.equal(await input.isEnabled(), true);
  await input.focus();
  await page.keyboard.type("question while resolving");
  assert.equal(await send.isDisabled(), true);
  cloud.releaseReplies(ASSISTANT_METHOD);
  await eventually(() => send.isEnabled());
  await editableAndFocused(input, "question while resolving");
  cloud.holdReplies(createMethod);
  cloud.holdReplies(promptMethod);
  await page.keyboard.press("Enter");
  await editableAndFocused(input, "");
  await page.keyboard.type("next question while creating");
  await eventually(() => cloud.repliesHeld(createMethod) === 1);
  cloud.releaseReplies(createMethod);
  await eventually(() => cloud.repliesHeld(promptMethod) === 1);
  await editableAndFocused(input, "next question while creating");
  await page.keyboard.type(" and delivering");
  cloud.releaseReplies(promptMethod);
  assert.equal(cloud.prompts[0].text, "question while resolving");
  await editableAndFocused(input, "next question while creating and delivering");
});
