import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { chromePath, hostId, now, sleep, startApp, startCloud } from "./fake-cloud.mjs";

const browserOptions = { skip: !existsSync(chromePath) && "Set CHROME_PATH to run this browser test", timeout: 60_000 };
const base = "/__tests__/chat";
const providersPath = base + "/settings/providers";
const flowIds = { openai: "00000001-0000-4000-8000-000000000001", xai: "00000002-0000-4000-8000-000000000002", anthropic: "00000003-0000-4000-8000-000000000003" };

async function mockProviders(page, options = {}) {
  const state = {
    requests: [], pollTimes: [], pending: options.pending ?? 1, expiresIn: options.expiresIn ?? 60_000,
    intervalMs: options.intervalMs ?? 300, rejectKey: false, rejectLoad: false, rejectTest: false,
    snapshot: { providers: [
      ["anthropic", "Anthropic"], ["openai", "OpenAI"], ["xai", "xAI"], ["google", "Google"],
    ].map(([id, label]) => ({
      id, label, connected: false, supportsDeviceLogin: id === "openai" || id === "xai",
      supportsOAuthCodeLogin: id === "anthropic", supportsApiKey: true,
      models: [{ id: id + "-model", label: label + " model" }],
    })), defaultModel: null },
  };
  await page.route("**/api/v1/account/providers", async route => {
    const request = route.request();
    const body = request.method() === "POST" ? request.postDataJSON() : { op: "get" };
    state.requests.push(body);
    const respond = (json, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(json) });
    const provider = state.snapshot.providers.find(item => item.id === body.provider);
    switch (body.op) {
      case "get": return state.rejectLoad ? respond({ error: "offline" }, 503) : respond(state.snapshot);
      case "startLogin": return respond(body.provider === "anthropic"
        ? { kind: "oauthCode", flowId: flowIds.anthropic, authorizeUrl: "https://auth.example/authorize", expiresAt: Date.now() + state.expiresIn }
        : { kind: "deviceCode", flowId: flowIds[body.provider], userCode: "AXO-1234", verificationUrl: "https://auth.example/device", expiresAt: Date.now() + state.expiresIn, intervalMs: state.intervalMs });
      case "pollLogin":
        state.pollTimes.push(Date.now());
        if (state.pending-- > 0) return respond({ status: "pending", intervalMs: state.intervalMs + 200 });
        Object.assign(provider, { connected: true, authKind: "deviceCode", accountLabel: "Personal account" });
        return respond({ status: "connected" });
      case "completeLogin":
        Object.assign(provider, { connected: true, authKind: "oauthCode", accountLabel: "Claude account" });
        return respond(state.snapshot);
      case "connectApiKey":
        if (state.rejectKey) return respond({ error: `Invalid secret ${body.apiKey}` }, 400);
        Object.assign(provider, { connected: true, authKind: "apiKey", keyHint: "…1234" });
        return respond(state.snapshot);
      case "disconnect":
        Object.assign(provider, { connected: false });
        delete provider.authKind; delete provider.accountLabel; delete provider.keyHint;
        if (state.snapshot.defaultModel?.provider === provider.id) state.snapshot.defaultModel = null;
        return respond(state.snapshot);
      case "test": return state.rejectTest ? respond({ error: "provider unavailable" }, 502) : respond({ ok: true });
      case "setDefault": state.snapshot.defaultModel = body.defaultModel; return respond(state.snapshot);
      default: return respond({ error: "unknown operation" }, 400);
    }
  });
  return state;
}

async function fixture(run, options = {}) {
  const cloud = await startCloud(new Map(), []);
  const app = await startApp(cloud);
  try {
    const page = await app.browser.newPage({ viewport: { width: 1100, height: 900 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const state = await mockProviders(page, options);
    await run({ app, page, state, cloud });
    assert.deepEqual(errors, []);
  } finally { await app.close(); }
}
const cloudHost = { hostId, hostGeneration: "f9c5761c-3b2d-42a8-bb19-9a8c0b8cf230", label: "Axo Cloud", hostKind: "cloud", online: true, lastSeenAt: now };
const cloudModels = [
  { provider: "anthropic", id: "claude-sonnet", name: "Sonnet", thinkingLevels: ["off", "high"] },
  { provider: "openai", id: "gpt-5", name: "GPT-5", thinkingLevels: ["off", "low", "high"] },
];

async function cloudAssistantFixture(run, models = structuredClone(cloudModels)) {
  const sessions = [];
  // Zero physical hosts: the account-owned Cloud entry is the only execution target.
  const cloud = await startCloud(new Map(), sessions, { hosts: [cloudHost], models });
  const app = await startApp(cloud);
  try {
    const page = await app.browser.newPage({ viewport: { width: 1100, height: 900 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const state = await mockProviders(page);
    await run({ app, page, cloud, sessions, state, models });
    assert.deepEqual(errors, []);
  } finally { await app.close(); }
}

const card = (page, name) => page.getByRole("region", { name, exact: true });
const connected = region => region.getByText("Connected", { exact: true }).waitFor();

test("Providers opens from Settings and connects all four providers without touching the chat draft", browserOptions, async () => {
  await fixture(async ({ app, page, state, cloud }) => {
    await page.goto(app.appUrl + base, { waitUntil: "networkidle" });
    const draft = page.getByRole("textbox", { name: "Message", exact: true });
    await draft.fill("Keep this draft");
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: "Providers", exact: true }).click();
    await page.getByRole("heading", { name: "Providers", exact: true }).waitFor();
    assert.equal(new URL(page.url()).pathname, providersPath);
    await card(page, "Anthropic").waitFor();
    assert.deepEqual(await page.locator(".provider-card h2").allTextContents(), ["Anthropic", "OpenAI", "xAI", "Google"]);
    const openai = card(page, "OpenAI");
    await openai.getByRole("button", { name: "Sign in", exact: true }).click();
    const deviceCode = openai.getByRole("textbox", { name: "Device sign-in code", exact: true });
    await deviceCode.waitFor();
    assert.equal(await deviceCode.inputValue(), "AXO-1234");
    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async text => { window.copiedDeviceCode = text; } } }));
    await openai.getByRole("button", { name: "Copy code", exact: true }).click();
    await openai.getByText("Code copied.", { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.copiedDeviceCode), "AXO-1234");
    await page.evaluate(() => { navigator.clipboard.writeText = async () => { throw new Error("Clipboard unavailable"); }; });
    await openai.getByRole("button", { name: "Copy code", exact: true }).click();
    await openai.getByText(/copy it manually/).waitFor();
    assert.equal(await deviceCode.evaluate(input => input.readOnly && input.selectionStart === 0 && input.selectionEnd === input.value.length), true, "the fallback code is selected and copyable");
    await page.screenshot({ path: join(tmpdir(), "axo-providers-device-code.png") });
    const link = openai.getByRole("link", { name: "Open sign-in page" });
    assert.equal(await link.getAttribute("href"), "https://auth.example/device");
    assert.equal(await link.getAttribute("target"), "_blank");
    assert.equal(await link.getAttribute("rel"), "noopener noreferrer");
    await connected(openai);
    assert.equal(state.pollTimes.length, 2);
    assert.ok(state.pollTimes[1] - state.pollTimes[0] >= 450, "polling respects the updated server interval");
    assert.equal(await openai.locator(".provider-code").count(), 0);
    await openai.getByRole("button", { name: "Test connection" }).click();
    await openai.getByText("Connection works.", { exact: true }).waitFor();

    const anthropic = card(page, "Anthropic");
    await anthropic.getByRole("button", { name: "Sign in", exact: true }).click();
    const code = anthropic.getByLabel("Authorization code");
    await code.waitFor();
    assert.equal(await code.getAttribute("type"), "password");
    await code.fill("fake-authorization-code");
    await anthropic.getByRole("button", { name: "Complete sign-in" }).click();
    await connected(anthropic);
    assert.ok(state.requests.some(body => body.op === "completeLogin" && body.provider === "anthropic" && body.code === "fake-authorization-code"));

    state.pending = 0;
    const xai = card(page, "xAI");
    await xai.getByRole("button", { name: "Sign in", exact: true }).click();
    await connected(xai);
    const google = card(page, "Google");
    assert.equal(await google.getByRole("button", { name: "Sign in", exact: true }).count(), 0, "Google does not advertise an unavailable OAuth flow");
    await google.getByRole("button", { name: "Use API Key" }).click();
    const key = google.getByLabel("API key", { exact: true });
    assert.equal(await key.getAttribute("type"), "password");
    await key.fill("fake-google-api-key");
    await google.getByRole("button", { name: "Connect", exact: true }).click();
    await connected(google);
    assert.equal((await page.locator("body").textContent()).includes("fake-google-api-key"), false);
    const storage = await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage }, href: location.href }));
    assert.equal(storage.includes("fake-google-api-key"), false);
    assert.equal(storage.includes("fake-authorization-code"), false);
    await page.screenshot({ path: join(tmpdir(), "axo-providers-desktop.png") });
    await page.getByRole("button", { name: "Close settings", exact: true }).click();
    await draft.waitFor();
    assert.equal(await draft.inputValue(), "Keep this draft");
    assert.equal(cloud.prompts.length, 0);
  });
});

test("Providers saves catalog and custom cloud defaults, thinking and clearing, with only connected choices", browserOptions, async () => {
  await fixture(async ({ app, page, state }) => {
    Object.assign(state.snapshot.providers[1], { connected: true, authKind: "appOAuth" });
    Object.assign(state.snapshot.providers[3], { connected: true, authKind: "apiKey", keyHint: "…1234" });
    await page.goto(app.appUrl + providersPath, { waitUntil: "networkidle" });
    const provider = page.getByLabel("Default provider");
    await provider.waitFor();
    await page.getByRole("heading", { name: "Default Cloud Model", exact: true }).waitFor();
    await card(page, "OpenAI").getByText("Connected via ChatGPT App", { exact: true }).waitFor();
    assert.match(await card(page, "OpenAI").textContent(), /Your ChatGPT App stays connected/);
    assert.deepEqual(await provider.locator("option").allTextContents(), ["Choose provider", "OpenAI", "Google"]);
    assert.equal(await page.getByRole("button", { name: "Save default" }).isEnabled(), false);
    await provider.selectOption("openai");
    await page.getByLabel("Thinking", { exact: true }).selectOption("off");
    await page.getByRole("button", { name: "Save default" }).click();
    await page.getByText("Current default: openai / openai-model · off", { exact: true }).waitFor();
    assert.deepEqual(state.snapshot.defaultModel, { provider: "openai", model: "openai-model", thinking: "off" });
    await page.getByRole("combobox", { name: "Default model", exact: true }).selectOption("custom");
    const custom = page.getByLabel("Custom model ID");
    await custom.waitFor();
    assert.equal(await custom.evaluate(input => input === document.activeElement), true);
    await custom.fill("invalid model id");
    assert.equal(await page.getByRole("button", { name: "Save default" }).isEnabled(), false);
    await custom.fill("org/custom:latest");
    await page.getByLabel("Thinking", { exact: true }).selectOption("xhigh");
    await page.getByRole("button", { name: "Save default" }).click();
    await page.getByText("Current default: openai / org/custom:latest · xhigh", { exact: true }).waitFor();
    await page.screenshot({ path: join(tmpdir(), "axo-providers-app-oauth-default.png") });
    await page.reload({ waitUntil: "networkidle" });
    assert.equal(await page.getByLabel("Custom model ID").inputValue(), "org/custom:latest");
    await page.getByLabel("Default provider").selectOption("google");
    assert.equal(await page.getByLabel("Thinking", { exact: true }).inputValue(), "", "changing providers resets model-specific thinking");
    await page.getByRole("button", { name: "Save default" }).click();
    await page.getByText("Current default: google / google-model", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Clear default" }).click();
    await page.getByText("No cloud default selected.", { exact: true }).waitFor();
    page.once("dialog", dialog => dialog.dismiss());
    await card(page, "Google").getByRole("button", { name: "Disconnect" }).click();
    assert.equal(state.requests.filter(body => body.op === "disconnect").length, 0, "canceling preserves the credential");
    page.once("dialog", dialog => dialog.accept());
    await card(page, "Google").getByRole("button", { name: "Disconnect" }).click();
    await card(page, "Google").getByText("Not connected", { exact: true }).waitFor();
    assert.deepEqual(await page.getByLabel("Default provider").locator("option").allTextContents(), ["Choose provider", "OpenAI"]);
    assert.ok(state.requests.filter(body => body.op === "setDefault").length >= 4);
    let disconnectMessage = "";
    page.once("dialog", async dialog => { disconnectMessage = dialog.message(); await dialog.accept(); });
    await card(page, "OpenAI").getByRole("button", { name: "Disconnect", exact: true }).click();
    await card(page, "OpenAI").getByText("Not connected", { exact: true }).waitFor();
    assert.match(disconnectMessage, /Your ChatGPT App stays connected in Settings → Apps/);
    assert.ok(state.requests.some(body => body.op === "disconnect" && body.provider === "openai"));
  });
});

test("Providers cancels polling, expires sign-in, and stops background work when leaving the page", browserOptions, async () => {
  await fixture(async ({ app, page, state }) => {
    await page.goto(app.appUrl + providersPath, { waitUntil: "networkidle" });
    const openai = card(page, "OpenAI");
    await openai.getByRole("button", { name: "Sign in", exact: true }).click();
    await openai.getByRole("textbox", { name: "Device sign-in code", exact: true }).waitFor();
    await openai.getByRole("button", { name: "Cancel sign-in" }).click();
    const polls = state.pollTimes.length;
    await page.waitForTimeout(650);
    assert.equal(state.pollTimes.length, polls, "cancel removes the scheduled poll");
    assert.equal(await openai.locator(".provider-code").count(), 0);
    state.expiresIn = 150;
    state.intervalMs = 1000;
    await card(page, "Anthropic").getByRole("button", { name: "Sign in", exact: true }).click();
    await card(page, "Anthropic").getByRole("alert").waitFor();
    assert.match(await card(page, "Anthropic").getByRole("alert").textContent(), /expired/);
    assert.equal(await card(page, "Anthropic").getByLabel("Authorization code").count(), 0);
    state.expiresIn = 60_000;
    await openai.getByRole("button", { name: "Sign in", exact: true }).click();
    await openai.getByRole("textbox", { name: "Device sign-in code", exact: true }).waitFor();
    await page.getByRole("button", { name: "Close settings", exact: true }).click();
    const before = state.pollTimes.length;
    await page.waitForTimeout(1200);
    assert.equal(state.pollTimes.length, before, "unmount stops polling");
    await page.goBack({ waitUntil: "networkidle" });
  }, { pending: 100 });
});

test("Providers shows retryable load, key and test failures without reflecting credentials; fits a phone", browserOptions, async () => {
  await fixture(async ({ app, page, state }) => {
    state.rejectLoad = true;
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(app.appUrl + providersPath, { waitUntil: "networkidle" });
    await page.getByRole("alert").waitFor();
    state.rejectLoad = false;
    await page.getByRole("button", { name: "Try again", exact: true }).click();
    await card(page, "Google").getByRole("button", { name: "Use API Key" }).click();
    const key = card(page, "Google").getByLabel("API key", { exact: true });
    state.rejectKey = true;
    await key.fill("fake-rejected-secret");
    await card(page, "Google").getByRole("button", { name: "Connect", exact: true }).click();
    await card(page, "Google").getByRole("alert").waitFor();
    assert.equal(await key.inputValue(), "", "secret is cleared on submit, including failure");
    assert.equal((await page.locator("body").textContent()).includes("fake-rejected-secret"), false);
    state.rejectKey = false;
    await key.fill("fake-valid-secret");
    await card(page, "Google").getByRole("button", { name: "Connect", exact: true }).click();
    await connected(card(page, "Google"));
    state.rejectTest = true;
    await card(page, "Google").getByRole("button", { name: "Test connection" }).click();
    await card(page, "Google").getByRole("alert").waitFor();
    state.rejectTest = false;
    await card(page, "Google").getByRole("button", { name: "Test connection" }).click();
    await card(page, "Google").getByText("Connection works.", { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    for (const region of await page.locator(".provider-card").all()) {
      const bounds = await region.boundingBox();
      assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 390, JSON.stringify(bounds));
    }
    await page.getByRole("region", { name: "Providers", exact: true }).evaluate(element => { element.scrollTop = 0; });
    await page.screenshot({ path: join(tmpdir(), "axo-providers-phone.png") });
    await page.keyboard.press("Escape");
    await page.getByRole("region", { name: "Providers", exact: true }).waitFor({ state: "detached" });
    await page.goBack();
    await page.getByRole("heading", { name: "Providers", exact: true }).waitFor();
    await page.goForward();
    await page.getByRole("region", { name: "Providers", exact: true }).waitFor({ state: "detached" });
  });
});

test("Ask Axo needs no physical hosts: first prompt, streaming tools, model switching and reload use Cloud", browserOptions, async () => {
  await cloudAssistantFixture(async ({ app, page, cloud, sessions }) => {
    await page.goto(app.appUrl + base + "/assistant", { waitUntil: "networkidle" });
    await page.getByRole("heading", { name: "Ask Axo", exact: true }).waitFor();
    await page.getByTestId("transcript").getByText("Axo Cloud", { exact: true }).waitFor();
    const draft = page.getByRole("textbox", { name: "Message", exact: true });
    await draft.fill("Which projects need me?");
    await page.getByRole("button", { name: "Model: Cloud default", exact: true }).click();
    const picker = page.getByRole("dialog", { name: "Choose model", exact: true });
    await picker.getByRole("option", { name: /GPT-5/ }).click();
    await page.getByRole("button", { name: "Model: GPT-5", exact: true }).waitFor();
    await draft.press("Enter");
    for (let i = 0; i < 100 && !cloud.prompts.length; i++) await sleep(20);
    assert.equal(cloud.prompts.length, 1);
    assert.equal(sessions.length, 1);
    const sessionId = sessions[0].sessionId;
    assert.deepEqual(cloud.assistant.session, { hostId, sessionId });
    assert.equal(cloud.prompts[0].target.hostId, hostId);
    assert.equal(cloud.prompts[0].text, "Which projects need me?");
    assert.deepEqual(cloud.modelSets[0].model, { provider: "openai", id: "gpt-5" });
    assert.equal(new URL(page.url()).pathname, base + "/assistant");

    cloud.custom(sessionId, "axo.command", { commandId: cloud.prompts[0].commandId });
    cloud.write(sessionId, { role: "user", content: [{ type: "text", text: cloud.prompts[0].text }] });
    cloud.status(sessionId, "working");
    const timestamp = Date.now();
    cloud.progress(sessionId, { message: { role: "assistant", timestamp, content: [{ type: "text", text: "Checking your projects now" }] } });
    await page.getByText("Checking your projects now", { exact: true }).waitFor();
    cloud.write(sessionId, { role: "assistant", timestamp, content: [
      { type: "text", text: "Checking your projects now" },
      { type: "toolCall", id: "cloud-projects", name: "projects_list", arguments: {} },
    ] });
    cloud.progress(sessionId, null);
    await page.getByTestId("tool-card").waitFor();
    cloud.toolProgress(sessionId, "cloud-projects", { partialResult: { content: [{ type: "text", text: "Found your project" }] } });
    cloud.write(sessionId, { role: "toolResult", toolCallId: "cloud-projects", toolName: "projects_list", content: [{ type: "text", text: "Axo needs a review" }] });
    cloud.toolProgress(sessionId, "cloud-projects", null);
    cloud.write(sessionId, { role: "assistant", timestamp: timestamp + 1, content: [{ type: "text", text: "Axo is ready for your review." }], stopReason: "stop" });
    cloud.status(sessionId, "ready");
    await page.getByText("Axo is ready for your review.", { exact: true }).waitFor();
    await page.getByTestId("tool-card").getByRole("button").first().click();
    await page.getByTestId("tool-card").getByText("Axo needs a review", { exact: true }).waitFor();

    await page.getByRole("button", { name: "Model: GPT-5", exact: true }).click();
    await picker.getByRole("option", { name: /Sonnet/ }).click();
    await page.getByRole("button", { name: "Model: Sonnet", exact: true }).waitFor();
    await page.getByRole("button", { name: /^Thinking:/ }).click();
    await page.getByRole("dialog", { name: "Thinking level", exact: true }).getByRole("radio", { name: "High", exact: true }).check();
    await page.getByRole("button", { name: "Thinking: High", exact: true }).waitFor();
    await page.getByRole("dialog", { name: "Thinking level", exact: true }).waitFor({ state: "detached" });
    assert.deepEqual(cloud.modelSets.map(({ model, thinkingLevel }) => [model?.id, thinkingLevel]), [["gpt-5", undefined], ["claude-sonnet", undefined], [undefined, "high"]]);
    await page.screenshot({ path: join(tmpdir(), "axo-cloud-assistant-tools.png") });
    await page.reload({ waitUntil: "networkidle" });
    await page.getByText("Axo is ready for your review.", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Model: Sonnet", exact: true }).waitFor();
    assert.equal(sessions.length, 1, "opening and reloading Ask Axo never creates another session");
    await draft.fill("Keep my draft while a provider is disconnected");
    cloud.rejectNextModelChange();
    await page.getByRole("button", { name: "Model: Sonnet", exact: true }).click();
    await picker.getByRole("option", { name: /GPT-5/ }).click();
    await picker.getByRole("alert").getByText("Connect a cloud provider in Settings → Providers to use Axo Cloud.", { exact: true }).waitFor();
    await page.getByRole("status", { name: "Connect a provider", exact: true }).waitFor();
    assert.equal(await draft.inputValue(), "Keep my draft while a provider is disconnected");
    assert.equal(await page.getByRole("button", { name: "Model: Sonnet", exact: true }).count(), 1, "a refused model switch never changes the selection");
    assert.equal(cloud.prompts.length, 1);
  });
});

test("Ask Axo without a provider offers inline Settings → Providers and keeps its draft through setup", browserOptions, async () => {
  await cloudAssistantFixture(async ({ app, page, cloud, models, sessions }) => {
    await page.goto(app.appUrl + base + "/assistant", { waitUntil: "networkidle" });
    const banner = page.getByRole("status", { name: "Connect a provider", exact: true });
    await banner.waitFor();
    const draft = page.getByRole("textbox", { name: "Message", exact: true });
    await draft.fill("Keep my cloud question");
    cloud.requireProviderOnNextPrompt();
    await draft.press("Enter");
    await page.getByRole("alert").getByText("Connect a cloud provider in Settings → Providers to use Axo Cloud.", { exact: true }).waitFor();
    assert.equal(await draft.inputValue(), "Keep my cloud question");
    assert.equal(sessions.length, 1, "Cloud can create a session before a provider is connected");
    assert.equal(sessions[0].metadata.pi.model, null);
    await page.screenshot({ path: join(tmpdir(), "axo-cloud-assistant-no-provider.png") });
    await page.setViewportSize({ width: 390, height: 844 });
    await sleep(300); // Let the existing sidebar and viewport-resize transitions settle before capturing.
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.screenshot({ path: join(tmpdir(), "axo-cloud-assistant-no-provider-phone.png") });
    await page.setViewportSize({ width: 1100, height: 900 });
    await banner.getByRole("link", { name: "Settings → Providers", exact: true }).click();
    assert.equal(new URL(page.url()).pathname, providersPath);
    await card(page, "OpenAI").getByRole("button", { name: "Use API Key", exact: true }).click();
    await card(page, "OpenAI").getByLabel("API key", { exact: true }).fill("fake-cloud-key");
    await card(page, "OpenAI").getByRole("button", { name: "Connect", exact: true }).click();
    await connected(card(page, "OpenAI"));
    models.push(structuredClone(cloudModels[1])); // The connected provider's catalog now appears through get_models.
    await page.getByRole("button", { name: "Close settings", exact: true }).click();
    await banner.waitFor({ state: "detached" });
    assert.equal(await page.getByRole("alert").count(), 0, "successful provider refresh clears the setup error");
    assert.equal(new URL(page.url()).pathname, base + "/assistant");
    assert.equal(await draft.inputValue(), "Keep my cloud question");
    assert.equal(cloud.assistant.session.sessionId, sessions[0].sessionId);
    assert.equal(cloud.prompts.length, 1, "setup never automatically resends the refused prompt");
    await page.getByRole("button", { name: "Model: Cloud default", exact: true }).click();
    const picker = page.getByRole("dialog", { name: "Choose model", exact: true });
    await picker.getByRole("option", { name: /GPT-5/ }).waitFor();
    assert.equal(await picker.getByRole("option", { name: /Sonnet/ }).count(), 0, "only connected-provider models are offered");
    await picker.getByRole("option", { name: /GPT-5/ }).click();
    await picker.waitFor({ state: "detached" });
    await draft.press("Enter");
    for (let i = 0; i < 100 && cloud.prompts.length < 2; i++) await sleep(20);
    assert.equal(cloud.prompts.length, 2);
    assert.equal(cloud.prompts[1].sessionId, sessions[0].sessionId);
    assert.equal(cloud.prompts[1].text, "Keep my cloud question");
    assert.equal(sessions.length, 1, "connecting a provider resumes the same Cloud conversation");
  }, []);
});
