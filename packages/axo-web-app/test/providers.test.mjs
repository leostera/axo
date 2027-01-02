import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { cloudProviderRequestSchema, cloudProviderTargetKey } from "@axo/protocol";
import { chromePath, hostId, now, sid, sleep, startApp, startCloud } from "./fake-cloud.mjs";

const browserOptions = { skip: !existsSync(chromePath) && "Set CHROME_PATH to run this browser test", timeout: 60_000 };
const base = "/__tests__/chat";
const providersPath = base + "/settings/providers";
const flowIds = { openai: sid(1), xai: sid(2), anthropic: sid(3) };
const autoModel = { provider: "axo-auto", id: "automodel", name: "Auto", providerLabel: "Auto · Fallback Policy", thinkingLevels: ["off", "high"] };
const cloudHost = { hostId, hostGeneration: "f9c5761c-3b2d-42a8-bb19-9a8c0b8cf230", label: "Axo Cloud", hostKind: "cloud", online: true, lastSeenAt: now };
const cloudModels = [
  { provider: "anthropic:" + sid(101), id: "claude-sonnet", name: "Sonnet · Personal", providerLabel: "Anthropic · Personal", thinkingLevels: ["off", "high"] },
  { provider: "openai:" + sid(102), id: "gpt-5", name: "GPT-5 · Work", providerLabel: "OpenAI · Work", thinkingLevels: ["off", "low", "high"] },
];

async function mockProviders(page, options = {}) {
  let accountCounter = 100;
  const labels = new Map();
  const state = {
    requests: [], pollTimes: [], pending: options.pending ?? 1, expiresIn: options.expiresIn ?? 60_000,
    intervalMs: options.intervalMs ?? 300, rejectKey: false, rejectLoad: false, rejectTest: false,
    snapshot: { providers: [
      ["anthropic", "Anthropic"], ["openai", "OpenAI"], ["xai", "xAI"], ["google", "Google"], ["cloudflare", "Cloudflare AI Gateway"],
    ].map(([id, label]) => ({
      id, label, accounts: [], connected: false, supportsDeviceLogin: id === "openai" || id === "xai",
      supportsOAuthCodeLogin: id === "anthropic", supportsApiKey: true,
      models: [{ id: id + "-model", label: label + " model" }],
    })), defaultModel: null, defaultSelection: null, fallbackPolicy: { enabled: false, primary: null, fallbacks: [] }, cooldowns: [] },
  };
  state.addAccount = (id, label, authKind = "apiKey") => {
    const provider = state.snapshot.providers.find(item => item.id === id);
    const account = { accountId: sid(++accountCounter), provider: id, label, connected: true, authKind,
      defaultModel: null, modelPolicy: { allowed: [], forbidden: [] }, generation: 1, createdAt: Date.now(), updatedAt: Date.now(), models: structuredClone(provider.models),
      ...(authKind === "apiKey" ? { keyHint: "…1234" } : {}),
    };
    provider.accounts.push(account); provider.connected = true;
    return account;
  };
  await page.route("**/api/v1/account/providers", async route => {
    const request = route.request();
    const body = cloudProviderRequestSchema.parse(request.method() === "POST" ? request.postDataJSON() : { op: "get" });
    state.requests.push(body);
    const respond = (json, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(json) });
    const provider = state.snapshot.providers.find(item => item.id === body.provider);
    const account = provider?.accounts.find(item => item.accountId === body.accountId);
    switch (body.op) {
      case "get": return state.rejectLoad ? respond({ error: "offline" }, 503) : respond(state.snapshot);
      case "startLogin":
        labels.set(body.provider, body.label);
        return respond(body.provider === "anthropic"
          ? { kind: "oauthCode", flowId: flowIds.anthropic, authorizeUrl: "https://auth.example/authorize", expiresAt: Date.now() + state.expiresIn }
          : { kind: "deviceCode", flowId: flowIds[body.provider], userCode: "AXO-1234", verificationUrl: "https://auth.example/device", expiresAt: Date.now() + state.expiresIn, intervalMs: state.intervalMs });
      case "pollLogin":
        state.pollTimes.push(Date.now());
        if (state.pending-- > 0) return respond({ status: "pending", intervalMs: state.intervalMs + 200 });
        return respond({ status: "connected", accountId: state.addAccount(body.provider, labels.get(body.provider) || "Personal", "deviceCode").accountId });
      case "completeLogin": state.addAccount(body.provider, labels.get(body.provider) || "Claude account", "oauthCode"); return respond(state.snapshot);
      case "connectApiKey":
        if (state.rejectKey) return respond({ error: `Invalid secret ${body.apiKey}` }, 400);
        state.addAccount(body.provider, body.label || "Personal"); return respond(state.snapshot);
      case "disconnect": {
        assert.ok(account, "remove identifies a single account");
        provider.accounts = provider.accounts.filter(item => item !== account); provider.connected = provider.accounts.some(item => item.connected);
        const same = target => target?.provider === body.provider && target.accountId === body.accountId;
        if (same(state.snapshot.defaultSelection)) state.snapshot.defaultSelection = null;
        if (same(state.snapshot.fallbackPolicy.primary)) state.snapshot.fallbackPolicy.primary = null;
        state.snapshot.fallbackPolicy.fallbacks = state.snapshot.fallbackPolicy.fallbacks.filter(target => !same(target));
        return respond(state.snapshot);
      }
      case "rename": assert.ok(account); account.label = body.label; return respond(state.snapshot);
      case "test": {
        assert.ok(account, "test identifies a single account");
        if (state.rejectTest) return respond({ error: "provider unavailable" }, 502);
        account.connected = true;
        state.snapshot.cooldowns = state.snapshot.cooldowns.filter(item => !item.targetKey.startsWith(`${account.provider}:${account.accountId}:`));
        return respond({ ok: true });
      }
      case "setAccountDefault": assert.ok(account); account.defaultModel = body.model === null ? null : { model: body.model, ...(body.thinking ? { thinking: body.thinking } : {}) }; return respond(state.snapshot);
      case "setModelPolicy": assert.ok(account); account.modelPolicy = { allowed: body.allowed ?? body.allowedModels ?? body.modelPolicy?.allowed ?? [], forbidden: body.forbidden ?? body.forbiddenModels ?? body.modelPolicy?.forbidden ?? [] }; return respond(state.snapshot);
      case "setDefaultSelection": state.snapshot.defaultSelection = body.defaultSelection; return respond(state.snapshot);
      case "setFallbackPolicy": state.snapshot.fallbackPolicy = body.fallbackPolicy; return respond(state.snapshot);
      case "clearCooldowns": state.snapshot.cooldowns = body.target ? state.snapshot.cooldowns.filter(item => item.targetKey !== cloudProviderTargetKey(body.target)) : []; return respond(state.snapshot);
      default: throw new Error("Unexpected provider operation: " + body.op);
    }
  });
  return state;
}

async function fixture(run, options = {}) {
  const sessions = [];
  const models = options.models ?? [];
  const cloud = await startCloud(new Map(), sessions, options.assistant ? { hosts: [cloudHost], models } : {});
  const app = await startApp(cloud);
  try {
    const page = await app.browser.newPage({ viewport: { width: 1100, height: 900 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const state = await mockProviders(page, options);
    await run({ app, page, state, cloud, sessions, models });
    assert.deepEqual(errors, []);
  } finally { await app.close(); }
}
async function cloudAssistantFixture(run, models = structuredClone(cloudModels)) { return fixture(run, { assistant: true, models }); }
const accountGroup = (page, name) => page.getByRole("group", { name, exact: true });
const providerRegion = (page, name) => page.getByRole("region", { name: `${name} accounts`, exact: true });
async function openProvider(page, name) { await page.locator(".provider-card").filter({ has: page.getByText(name, { exact: true }) }).click(); await providerRegion(page, name).waitFor(); }
async function addKey(page, label, secret = "fake-api-key") {
  await page.getByRole("button", { name: "Add account", exact: true }).click();
  await page.getByLabel("Account name", { exact: true }).fill(label);
  await page.getByRole("button", { name: "Use API key", exact: true }).click();
  await page.getByLabel("API key", { exact: true }).fill(secret);
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await accountGroup(page, label).waitFor();
}
const backToProviders = page => page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("button", { name: "Providers", exact: true }).click();

// Real browser actions exercise request shapes; the mock parses every request with the shared schema.
test("Providers mirrors Apps cards and supports multiple labeled accounts without replacing credentials or the chat draft", browserOptions, async () => {
  await fixture(async ({ app, page, state, cloud }) => {
    await page.goto(app.appUrl + base, { waitUntil: "networkidle" });
    const draft = page.getByRole("textbox", { name: "Message", exact: true });
    await draft.fill("Keep this draft");
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const settingsDialog = page.getByRole("dialog", { name: "Settings", exact: true });
    await settingsDialog.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: "Providers", exact: true }).click();
    await settingsDialog.getByRole("heading", { name: "Providers", exact: true }).waitFor();
    assert.equal(new URL(page.url()).pathname, providersPath);
    const box = await settingsDialog.boundingBox();
    assert.ok(box && box.width >= 960 && box.height >= 720, `Settings modal should be spacious (got ${box?.width}x${box?.height})`);
    assert.deepEqual(await page.locator(".provider-card strong").allTextContents(), ["Anthropic", "OpenAI", "xAI", "Google", "Cloudflare AI Gateway"]);
    await page.screenshot({ path: join(tmpdir(), "axo-providers-overview.png") });
    await openProvider(page, "OpenAI");
    await page.getByRole("button", { name: "Add account", exact: true }).click();
    await page.getByLabel("Account name", { exact: true }).fill("Personal");
    await page.getByRole("button", { name: "Sign in with device code", exact: true }).click();
    const deviceCode = page.getByRole("textbox", { name: "Device sign-in code", exact: true });
    await deviceCode.waitFor();
    assert.equal(await deviceCode.inputValue(), "AXO-1234");
    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async text => { window.copiedDeviceCode = text; } } }));
    await page.getByRole("button", { name: "Copy code", exact: true }).click();
    await page.getByText("Code copied.", { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.copiedDeviceCode), "AXO-1234");
    await page.evaluate(() => { navigator.clipboard.writeText = async () => { throw new Error("Clipboard unavailable"); }; });
    await page.getByRole("button", { name: "Copy code", exact: true }).click();
    await page.getByText(/copy it manually/).waitFor();
    assert.equal(await deviceCode.evaluate(input => input.readOnly && input.selectionStart === 0 && input.selectionEnd === input.value.length), true);
    const link = page.getByRole("link", { name: "Open sign-in page" });
    assert.equal(await link.getAttribute("href"), "https://auth.example/device");
    assert.equal(await link.getAttribute("rel"), "noopener noreferrer");
    await page.screenshot({ path: join(tmpdir(), "axo-providers-device-code.png") });
    await accountGroup(page, "Personal").waitFor();
    assert.equal(state.pollTimes.length, 2);
    assert.ok(state.pollTimes[1] - state.pollTimes[0] >= 450, "polling respects the updated server interval");
    await addKey(page, "Work", "fake-work-key");
    const openai = state.snapshot.providers.find(item => item.id === "openai");
    const personal = openai.accounts[0], work = openai.accounts[1];
    assert.equal(openai.accounts.length, 2);
    assert.notEqual(personal.accountId, work.accountId);
    const workRow = accountGroup(page, "Work");
    await workRow.getByRole("button", { name: "Test", exact: true }).click();
    await workRow.getByText("Connection works.", { exact: true }).waitFor();
    assert.deepEqual(state.requests.find(body => body.op === "test"), { op: "test", provider: "openai", accountId: work.accountId });
    await workRow.getByRole("button", { name: "Rename", exact: true }).click();
    await workRow.getByLabel("Account name", { exact: true }).fill("Team");
    await workRow.getByRole("button", { name: "Save name", exact: true }).click();
    const teamRow = accountGroup(page, "Team");
    await teamRow.waitFor();
    await teamRow.locator("summary").click();
    await teamRow.getByRole("button", { name: "Model", exact: true }).click();
    await page.getByRole("dialog", { name: "Choose model" }).getByRole("option", { name: /Custom model/ }).click();
    const custom = teamRow.getByLabel("Custom model ID", { exact: true });
    assert.equal(await custom.evaluate(input => input === document.activeElement), true);
    await custom.fill("invalid model");
    assert.equal(await teamRow.getByRole("button", { name: "Save account default", exact: true }).isEnabled(), false);
    await custom.fill("org/custom:latest");
    await teamRow.getByLabel("Thinking", { exact: true }).selectOption("xhigh");
    await teamRow.getByRole("button", { name: "Save account default", exact: true }).click();
    await teamRow.getByText("Account default saved.", { exact: true }).waitFor();
    assert.deepEqual(work.defaultModel, { model: "org/custom:latest", thinking: "xhigh" });
    assert.equal(personal.defaultModel, null);
    await page.screenshot({ path: join(tmpdir(), "axo-providers-accounts.png") });
    page.once("dialog", dialog => dialog.dismiss());
    await accountGroup(page, "Personal").getByRole("button", { name: "Remove Personal", exact: true }).click();
    assert.equal(state.requests.filter(body => body.op === "disconnect").length, 0);
    page.once("dialog", dialog => dialog.accept());
    await accountGroup(page, "Personal").getByRole("button", { name: "Remove Personal", exact: true }).click();
    await accountGroup(page, "Personal").waitFor({ state: "detached" });
    assert.equal(openai.accounts.length, 1);
    assert.equal(openai.accounts[0].accountId, work.accountId);
    await backToProviders(page);
    await page.locator(".provider-card").filter({ hasText: "OpenAI" }).getByText("1 account", { exact: true }).waitFor();
    assert.equal((await page.locator("body").textContent()).includes("fake-work-key"), false);
    const storage = await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage }, href: location.href }));
    assert.equal(storage.includes("fake-work-key"), false);
    await page.getByRole("button", { name: "Close Settings", exact: true }).click();
    assert.equal(await draft.inputValue(), "Keep this draft");
    assert.equal(cloud.prompts.length, 0);
  });
});

test("Providers supports labeled OAuth and cancels, expires and unmounts device sign-in cleanly", browserOptions, async () => {
  await fixture(async ({ app, page, state }) => {
    await page.goto(app.appUrl + providersPath, { waitUntil: "networkidle" });
    await openProvider(page, "Anthropic");
    await page.getByRole("button", { name: "Add account", exact: true }).click();
    await page.getByLabel("Account name", { exact: true }).fill("Claude work");
    await page.getByRole("button", { name: "Sign in with OAuth", exact: true }).click();
    const code = page.getByLabel("Authorization code", { exact: true });
    await code.waitFor(); assert.equal(await code.getAttribute("type"), "password");
    await code.fill("fake-authorization-code");
    await page.getByRole("button", { name: "Complete sign-in", exact: true }).click();
    await accountGroup(page, "Claude work").waitFor();
    assert.ok(state.requests.some(body => body.op === "startLogin" && body.label === "Claude work"));
    assert.equal((await page.locator("body").textContent()).includes("fake-authorization-code"), false);
    await backToProviders(page); await openProvider(page, "OpenAI");
    await page.getByRole("button", { name: "Add account", exact: true }).click();
    await page.getByRole("button", { name: "Sign in with device code", exact: true }).click();
    await page.getByLabel("Device sign-in code").waitFor();
    await page.getByRole("button", { name: "Cancel sign-in", exact: true }).click();
    const polls = state.pollTimes.length; await sleep(650);
    assert.equal(state.pollTimes.length, polls);
    state.expiresIn = 150; state.intervalMs = 1000;
    await page.getByRole("button", { name: "Add account", exact: true }).click();
    await page.getByRole("button", { name: "Sign in with device code", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: "Sign-in expired" }).waitFor();
    assert.equal(await page.getByLabel("Device sign-in code").count(), 0);
    state.expiresIn = 60_000;
    await page.getByRole("button", { name: "Sign in with device code", exact: true }).click();
    await page.getByLabel("Device sign-in code").waitFor();
    await page.getByRole("button", { name: "Back", exact: true }).click();
    const before = state.pollTimes.length; await sleep(1200);
    assert.equal(state.pollTimes.length, before, "leaving provider details stops polling");
  }, { pending: 100 });
});

test("Cloud routing pins account-qualified models, saves ordered thinking overrides and clears cooldowns", browserOptions, async () => {
  await fixture(async ({ app, page, state }) => {
    const personal = state.addAccount("openai", "Personal"), work = state.addAccount("openai", "Work"), google = state.addAccount("google", "Backup");
    const target = account => ({ provider: account.provider, accountId: account.accountId, model: account.models[0].id });
    state.snapshot.cooldowns = [personal, work].map(account => ({ targetKey: cloudProviderTargetKey(target(account)), reason: "Rate limited", statusCode: 429, failedAt: Date.now(), expiresAt: Date.now() + 60_000 }));
    await page.goto(app.appUrl + providersPath, { waitUntil: "networkidle" });
    await page.getByRole("heading", { name: "Cloud routing", exact: true }).waitFor();
    const selection = page.locator(".provider-routing > form").first();
    await selection.getByLabel("Default selection", { exact: true }).selectOption("pinned");
    assert.deepEqual(await selection.getByLabel("Account", { exact: true }).locator("option").allTextContents(), ["Choose account", "OpenAI · Personal", "OpenAI · Work", "Google · Backup"]);
    await selection.getByLabel("Account", { exact: true }).selectOption(`openai:${work.accountId}`);
    await selection.getByLabel("Thinking", { exact: true }).selectOption("off");
    await selection.getByRole("button", { name: "Save default", exact: true }).click();
    await page.getByText(/Current default: Work · openai-model/).waitFor();
    assert.deepEqual(state.snapshot.defaultSelection, { mode: "pinned", ...target(work), thinking: "off" });
    const policy = page.locator(".provider-policy");
    await policy.getByLabel("Enable automatic fallback", { exact: true }).check();
    await policy.locator(":scope > label").filter({ hasText: "Thinking" }).getByRole("combobox").selectOption("medium");
    const primary = policy.getByRole("group", { name: "Primary", exact: true });
    await primary.getByLabel("Account", { exact: true }).selectOption(`openai:${personal.accountId}`);
    await primary.getByLabel("Thinking", { exact: true }).selectOption("high");
    await policy.getByRole("button", { name: "Add fallback", exact: true }).click();
    const fallback1 = policy.getByRole("group", { name: "Fallback 1", exact: true });
    await fallback1.getByLabel("Account", { exact: true }).selectOption(`openai:${work.accountId}`);
    await fallback1.getByLabel("Thinking", { exact: true }).selectOption("low");
    await policy.getByRole("button", { name: "Add fallback", exact: true }).click();
    const fallback2 = policy.getByRole("group", { name: "Fallback 2", exact: true });
    await fallback2.getByLabel("Account", { exact: true }).selectOption(`google:${google.accountId}`);
    await fallback2.getByLabel("Thinking", { exact: true }).selectOption("off");
    await policy.getByRole("button", { name: "Move fallback 2 up", exact: true }).click();
    assert.equal(await fallback1.getByLabel("Account", { exact: true }).inputValue(), `google:${google.accountId}`);
    assert.equal(await fallback1.getByLabel("Thinking", { exact: true }).inputValue(), "off");
    await policy.getByRole("button", { name: "Move fallback 1 up", exact: true }).click();
    assert.equal(await primary.getByLabel("Account", { exact: true }).inputValue(), `google:${google.accountId}`);
    assert.equal(await primary.getByLabel("Thinking", { exact: true }).inputValue(), "off");
    assert.equal(await fallback1.getByLabel("Account", { exact: true }).inputValue(), `openai:${personal.accountId}`);
    await policy.getByRole("button", { name: "Move primary down", exact: true }).click();
    assert.equal(await primary.getByLabel("Thinking", { exact: true }).inputValue(), "high");
    await policy.getByLabel("Cooldown (seconds)", { exact: true }).fill("30");
    await policy.getByRole("button", { name: "Save routing policy", exact: true }).click();
    await page.getByText("Routing policy saved.", { exact: true }).waitFor();
    assert.deepEqual(state.snapshot.fallbackPolicy, { enabled: true, thinking: "medium", primary: { ...target(personal), thinking: "high" }, fallbacks: [{ ...target(google), thinking: "off" }, { ...target(work), thinking: "low" }], cooldownMs: 30_000 });
    await page.screenshot({ path: join(tmpdir(), "axo-providers-routing.png"), fullPage: true });
    await page.reload({ waitUntil: "networkidle" });
    assert.equal(await selection.getByLabel("Account", { exact: true }).inputValue(), `openai:${work.accountId}`);
    assert.equal(await fallback1.getByLabel("Account", { exact: true }).inputValue(), `google:${google.accountId}`);
    await policy.getByRole("button", { name: "Remove fallback 2", exact: true }).click();
    await policy.getByRole("button", { name: "Save routing policy", exact: true }).click();
    await page.getByText("Routing policy saved.", { exact: true }).waitFor();
    assert.equal(state.snapshot.fallbackPolicy.fallbacks.length, 1);
    await openProvider(page, "OpenAI");
    const personalRow = accountGroup(page, "Personal");
    await personalRow.getByText(/^Cooling down/).waitFor();
    await page.getByRole("region", { name: "Model cooldowns", exact: true }).waitFor();
    await personalRow.getByRole("button", { name: "Test", exact: true }).click();
    await personalRow.getByText("Connection works.", { exact: true }).waitFor();
    assert.equal(await personalRow.getByText(/^Cooling down/).count(), 0, "successful test refreshes cleared account cooldowns");
    assert.equal(state.snapshot.cooldowns.length, 1);
    await backToProviders(page);
    state.snapshot.cooldowns.push({ targetKey: cloudProviderTargetKey(target(personal)), reason: "Quota exhausted", failedAt: Date.now(), expiresAt: Date.now() + 60_000 });
    await page.reload({ waitUntil: "networkidle" });
    await page.getByRole("button", { name: "Clear cooldown for Personal openai-model", exact: true }).click();
    assert.equal(state.snapshot.cooldowns.length, 1);
    await page.getByRole("button", { name: "Clear all cooldowns", exact: true }).click();
    await page.getByRole("region", { name: "Model cooldowns", exact: true }).waitFor({ state: "detached" });
    await selection.getByLabel("Default selection", { exact: true }).selectOption("auto");
    await selection.getByRole("button", { name: "Save default", exact: true }).click();
    await page.getByText(/Current default: Auto/).waitFor();
    assert.deepEqual(state.snapshot.defaultSelection, { mode: "auto" });
    await selection.getByRole("button", { name: "Clear default", exact: true }).click();
    await page.getByText(/No cloud default selected/).waitFor();
    assert.equal(state.snapshot.defaultSelection, null);
  });
});

test("Providers handles load/key/test failures without secrets and fits a phone", browserOptions, async () => {
  await fixture(async ({ app, page, state }) => {
    state.rejectLoad = true;
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(app.appUrl + providersPath, { waitUntil: "networkidle" });
    await page.getByRole("alert").waitFor(); state.rejectLoad = false;
    await page.getByRole("button", { name: "Try again", exact: true }).click();
    await openProvider(page, "Google");
    await page.getByRole("button", { name: "Add account", exact: true }).click();
    assert.equal(await page.getByRole("button", { name: /Sign in with/ }).count(), 0);
    await page.getByLabel("Account name", { exact: true }).fill("Phone account");
    await page.getByRole("button", { name: "Use API key", exact: true }).click();
    const key = page.getByLabel("API key", { exact: true });
    state.rejectKey = true; await key.fill("fake-rejected-secret");
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    await page.getByRole("alert").waitFor(); assert.equal(await key.inputValue(), "");
    assert.equal((await page.locator("body").textContent()).includes("fake-rejected-secret"), false);
    state.rejectKey = false; await key.fill("fake-valid-secret");
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    const row = accountGroup(page, "Phone account"); await row.waitFor();
    state.rejectTest = true; await row.getByRole("button", { name: "Test", exact: true }).click();
    await row.getByRole("alert").waitFor(); state.rejectTest = false;
    await row.getByRole("button", { name: "Test", exact: true }).click();
    await row.getByText("Connection works.", { exact: true }).waitFor();
    await row.locator("summary").click();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.screenshot({ path: join(tmpdir(), "axo-providers-phone.png"), fullPage: true });
    await page.keyboard.press("Escape");
    await page.getByRole("heading", { name: "Providers", exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("region", { name: "Providers", exact: true }).waitFor({ state: "detached" });
  });
});

test("Saving either routing form preserves the other form’s unsaved draft", browserOptions, async () => {
  await fixture(async ({ app, page, state }) => {
    const personal = state.addAccount("openai", "Personal"), work = state.addAccount("openai", "Work");
    const target = account => ({ provider: "openai", accountId: account.accountId, model: "openai-model" });
    await page.goto(app.appUrl + providersPath, { waitUntil: "networkidle" });
    const selection = page.locator(".provider-routing > form").first();
    const policy = page.locator(".provider-policy");
    const primary = policy.getByRole("group", { name: "Primary", exact: true });
    await policy.getByLabel("Enable automatic fallback", { exact: true }).check();
    await primary.getByLabel("Account", { exact: true }).selectOption(`openai:${personal.accountId}`);
    await policy.getByRole("button", { name: "Add fallback", exact: true }).click();
    const fallback = policy.getByRole("group", { name: "Fallback 1", exact: true });
    await fallback.getByLabel("Account", { exact: true }).selectOption(`openai:${work.accountId}`);
    await fallback.getByLabel("Thinking", { exact: true }).selectOption("low");
    await policy.getByLabel("Cooldown (seconds)", { exact: true }).fill("45");
    await selection.getByLabel("Default selection", { exact: true }).selectOption("pinned");
    await selection.getByLabel("Account", { exact: true }).selectOption(`openai:${personal.accountId}`);
    await selection.getByRole("button", { name: "Save default", exact: true }).click();
    await page.getByText("Conversation default saved.", { exact: true }).waitFor();
    assert.deepEqual(state.snapshot.defaultSelection, { mode: "pinned", ...target(personal) });
    assert.deepEqual(state.snapshot.fallbackPolicy, { enabled: false, primary: null, fallbacks: [] }, "saving the default does not save the policy draft");
    assert.equal(await policy.getByLabel("Enable automatic fallback", { exact: true }).isChecked(), true);
    assert.equal(await primary.getByLabel("Account", { exact: true }).inputValue(), `openai:${personal.accountId}`);
    assert.equal(await fallback.getByLabel("Account", { exact: true }).inputValue(), `openai:${work.accountId}`);
    assert.equal(await fallback.getByLabel("Thinking", { exact: true }).inputValue(), "low");
    assert.equal(await policy.getByLabel("Cooldown (seconds)", { exact: true }).inputValue(), "45");
    await selection.getByLabel("Account", { exact: true }).selectOption(`openai:${work.accountId}`);
    await selection.getByRole("button", { name: "Model", exact: true }).click();
    await page.getByRole("dialog", { name: "Choose model" }).getByRole("option", { name: /Custom model/ }).click();
    await selection.getByLabel("Custom model ID", { exact: true }).fill("custom:unsaved");
    await selection.getByLabel("Thinking", { exact: true }).selectOption("high");
    await policy.getByRole("button", { name: "Save routing policy", exact: true }).click();
    await page.getByText("Routing policy saved.", { exact: true }).waitFor();
    assert.deepEqual(state.snapshot.fallbackPolicy, { enabled: true, primary: target(personal), fallbacks: [{ ...target(work), thinking: "low" }], cooldownMs: 45_000 });
    assert.deepEqual(state.snapshot.defaultSelection, { mode: "pinned", ...target(personal) }, "saving the policy does not save the default draft");
    assert.equal(await selection.getByLabel("Default selection", { exact: true }).inputValue(), "pinned");
    assert.equal(await selection.getByLabel("Account", { exact: true }).inputValue(), `openai:${work.accountId}`);
    assert.equal(await selection.getByLabel("Custom model ID", { exact: true }).inputValue(), "custom:unsaved");
    assert.equal(await selection.getByLabel("Thinking", { exact: true }).inputValue(), "high");
    await page.getByRole("button", { name: "Clear default", exact: true }).click();
    await page.getByText(/No cloud default selected/).waitFor();
    assert.equal(await fallback.getByLabel("Account", { exact: true }).inputValue(), `openai:${work.accountId}`, "clearing the default also preserves the policy");
  });
});

test("Routing keeps custom editors attached to models when accounts match and primary changes", browserOptions, async () => {
  await fixture(async ({ app, page, state }) => {
    const account = state.addAccount("openai", "Work");
    account.models.push({ id: "second-catalog", label: "Second catalog model" });
    const target = model => ({ provider: "openai", accountId: account.accountId, model });
    state.snapshot.fallbackPolicy = { enabled: true, primary: target("openai-model"), fallbacks: [target("custom:one"), target("second-catalog")] };
    await page.goto(app.appUrl + providersPath, { waitUntil: "networkidle" });
    const policy = page.locator(".provider-policy");
    const primary = policy.getByRole("group", { name: "Primary", exact: true });
    const fallback1 = policy.getByRole("group", { name: "Fallback 1", exact: true });
    const fallback2 = policy.getByRole("group", { name: "Fallback 2", exact: true });
    assert.equal(await fallback1.getByLabel("Custom model ID", { exact: true }).inputValue(), "custom:one");
    await policy.getByRole("button", { name: "Move fallback 2 up", exact: true }).click();
    assert.equal(await fallback1.getByRole("button", { name: "Model", exact: true }).textContent(), "Second catalog model");
    assert.equal(await fallback1.getByLabel("Custom model ID", { exact: true }).count(), 0);
    assert.equal(await fallback2.getByLabel("Custom model ID", { exact: true }).inputValue(), "custom:one");
    await policy.getByRole("button", { name: "Move fallback 2 up", exact: true }).click();
    await policy.getByRole("button", { name: "Move fallback 1 up", exact: true }).click();
    assert.equal(await primary.getByLabel("Custom model ID", { exact: true }).inputValue(), "custom:one");
    assert.equal(await fallback1.getByLabel("Custom model ID", { exact: true }).count(), 0);
    await primary.getByRole("button", { name: "Remove primary", exact: true }).click();
    await primary.getByText(/No primary configured/).waitFor();
    await policy.getByRole("button", { name: "Move fallback 1 up", exact: true }).click();
    assert.equal(await primary.getByRole("button", { name: "Model", exact: true }).textContent(), "OpenAI model");
    assert.equal(await policy.getByRole("group", { name: /^Fallback/ }).count(), 1);
    await policy.getByRole("button", { name: "Save routing policy", exact: true }).click();
    await page.getByText("Routing policy saved.", { exact: true }).waitFor();
    assert.deepEqual(state.snapshot.fallbackPolicy, { enabled: true, primary: target("openai-model"), fallbacks: [target("second-catalog")] });
  });
});

test("Account cooldowns expire live and disconnected credentials can be tested again", browserOptions, async () => {
  await fixture(async ({ app, page, state }) => {
    const account = state.addAccount("openai", "Retry account", "deviceCode"); account.connected = false;
    state.snapshot.cooldowns = [{ targetKey: `openai:${account.accountId}:openai-model`, reason: "Rate limited", failedAt: Date.now(), expiresAt: Date.now() + 3000 }];
    await page.goto(app.appUrl + providersPath, { waitUntil: "networkidle" });
    await openProvider(page, "OpenAI");
    const row = accountGroup(page, "Retry account");
    await row.getByText(/^Cooling down/).waitFor();
    await row.getByText(/^Cooling down/).waitFor({ state: "detached" });
    await page.getByRole("region", { name: "Model cooldowns", exact: true }).waitFor({ state: "detached" });
    assert.equal(await row.getByRole("button", { name: "Test", exact: true }).isEnabled(), true);
    await row.getByRole("button", { name: "Test", exact: true }).click();
    await row.getByText("Connection works.", { exact: true }).waitFor();
    assert.equal(account.connected, true);
    let confirmation;
    page.once("dialog", dialog => { confirmation = dialog.message(); return dialog.dismiss(); });
    await row.getByRole("button", { name: "Remove Retry account", exact: true }).click();
    assert.match(confirmation, /Its saved credential will be removed/);
    assert.equal(state.snapshot.providers.find(item => item.id === "openai").accounts.length, 1);
  });
});

test("Cloud model picker puts Auto first, groups named accounts and keeps Auto selected while showing its actual route", browserOptions, async () => {
  const personal = { ...cloudModels[1], provider: "openai:" + sid(101), name: "GPT-5 · Personal", providerLabel: "OpenAI · Personal" };
  await cloudAssistantFixture(async ({ app, page, cloud, sessions }) => {
    await page.goto(app.appUrl + base + "/assistant", { waitUntil: "networkidle" });
    await page.getByRole("button", { name: "Model: Cloud default", exact: true }).click();
    const picker = page.getByRole("dialog", { name: "Choose model", exact: true });
    assert.match(await picker.getByRole("option").first().textContent(), /^Auto/);
    await picker.getByRole("group", { name: "OpenAI · Personal", exact: true }).waitFor();
    await picker.getByRole("group", { name: "OpenAI · Work", exact: true }).waitFor();
    await picker.getByRole("option", { name: /^Auto/ }).click();
    await page.getByRole("button", { name: "Model: Auto", exact: true }).waitFor();
    const draft = page.getByRole("textbox", { name: "Message", exact: true });
    await draft.fill("Use my routing policy"); await draft.press("Enter");
    for (let i = 0; i < 100 && !cloud.prompts.length; i++) await sleep(20);
    assert.equal(cloud.prompts.length, 1);
    assert.deepEqual(sessions[0].metadata.pi.model, { provider: "axo-auto", id: "automodel", name: "Auto" });
    sessions[0].metadata.pi.actualModel = { provider: "openai", accountId: sid(102), id: "gpt-5", accountLabel: "Work", thinking: "high" };
    cloud.status(sessions[0].sessionId, "ready");
    await page.getByRole("button", { name: "Model: Auto · OpenAI · Work · gpt-5", exact: true }).waitFor();
    sessions[0].metadata.pi.actualModel = { ...sessions[0].metadata.pi.actualModel, accountLabel: "Team" };
    cloud.status(sessions[0].sessionId, "ready");
    await page.getByRole("button", { name: "Model: Auto · OpenAI · Team · gpt-5", exact: true }).waitFor();
    await page.reload({ waitUntil: "networkidle" });
    await page.getByRole("button", { name: "Model: Auto · OpenAI · Team · gpt-5", exact: true }).click();
    assert.equal(await picker.getByRole("option", { name: /^Auto/ }).getAttribute("aria-selected"), "true");
    assert.equal(await picker.getByRole("option", { name: /GPT-5 · Work/ }).getAttribute("aria-selected"), "false");
    await page.screenshot({ path: join(tmpdir(), "axo-providers-auto-picker.png") });
    await picker.getByRole("option", { name: /GPT-5 · Work/ }).click();
    await page.getByRole("button", { name: "Model: GPT-5 · Work", exact: true }).waitFor();
    assert.deepEqual(cloud.modelSets.at(-1).model, { provider: "openai:" + sid(102), id: "gpt-5" });
  }, [personal, cloudModels[1], autoModel]);
});

test("Auto alone does not hide provider setup or overwrite a Cloud draft", browserOptions, async () => {
  await cloudAssistantFixture(async ({ app, page }) => {
    await page.goto(app.appUrl + base + "/assistant", { waitUntil: "networkidle" });
    const banner = page.getByRole("status", { name: "Connect a provider", exact: true });
    await banner.waitFor();
    const draft = page.getByRole("textbox", { name: "Message", exact: true });
    await draft.fill("Keep my Auto draft");
    await page.getByRole("button", { name: "Model: Cloud default", exact: true }).click();
    const picker = page.getByRole("dialog", { name: "Choose model", exact: true });
    await picker.getByText("Connect a provider in Settings → Providers to use Auto.", { exact: true }).waitFor();
    await picker.getByRole("option", { name: /^Auto/ }).click();
    await page.getByRole("button", { name: "Model: Auto", exact: true }).waitFor();
    await banner.waitFor(); assert.equal(await draft.inputValue(), "Keep my Auto draft");
  }, [autoModel]);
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
    await page.getByRole("button", { name: "Model: GPT-5 · Work", exact: true }).waitFor();
    await draft.press("Enter");
    for (let i = 0; i < 100 && !cloud.prompts.length; i++) await sleep(20);
    assert.equal(cloud.prompts.length, 1);
    assert.equal(sessions.length, 1);
    const sessionId = sessions[0].sessionId;
    assert.deepEqual(cloud.assistant.session, { hostId, sessionId });
    assert.equal(cloud.prompts[0].target.hostId, hostId);
    assert.equal(cloud.prompts[0].text, "Which projects need me?");
    assert.deepEqual(cloud.modelSets[0].model, { provider: "openai:" + sid(102), id: "gpt-5" });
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

    await page.getByRole("button", { name: "Model: GPT-5 · Work", exact: true }).click();
    await picker.getByRole("option", { name: /Sonnet/ }).click();
    await page.getByRole("button", { name: "Model: Sonnet · Personal", exact: true }).waitFor();
    await page.getByRole("button", { name: /^Thinking:/ }).click();
    await page.getByRole("dialog", { name: "Thinking level", exact: true }).getByRole("radio", { name: "High", exact: true }).check();
    await page.getByRole("button", { name: "Thinking: High", exact: true }).waitFor();
    await page.getByRole("dialog", { name: "Thinking level", exact: true }).waitFor({ state: "detached" });
    assert.deepEqual(cloud.modelSets.map(({ model, thinkingLevel }) => [model?.id, thinkingLevel]), [["gpt-5", undefined], ["claude-sonnet", undefined], [undefined, "high"]]);
    await page.screenshot({ path: join(tmpdir(), "axo-cloud-assistant-tools.png") });
    await page.reload({ waitUntil: "networkidle" });
    await page.getByText("Axo is ready for your review.", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Model: Sonnet · Personal", exact: true }).waitFor();
    assert.equal(sessions.length, 1, "opening and reloading Ask Axo never creates another session");
    await draft.fill("Keep my draft while a provider is disconnected");
    cloud.rejectNextModelChange();
    await page.getByRole("button", { name: "Model: Sonnet · Personal", exact: true }).click();
    await picker.getByRole("option", { name: /GPT-5/ }).click();
    await picker.getByRole("alert").getByText("Connect a cloud provider in Settings → Providers to use Axo Cloud.", { exact: true }).waitFor();
    await page.getByRole("status", { name: "Connect a provider", exact: true }).waitFor();
    assert.equal(await draft.inputValue(), "Keep my draft while a provider is disconnected");
    assert.equal(await page.getByRole("button", { name: "Model: Sonnet · Personal", exact: true }).count(), 1, "a refused model switch never changes the selection");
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
    await openProvider(page, "OpenAI");
    await addKey(page, "Work", "fake-cloud-key");
    models.push(structuredClone(cloudModels[1])); // The connected provider's catalog now appears through get_models.
    await page.getByRole("button", { name: "Close Settings", exact: true }).click();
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

test("Cloud session e2e: fuzzy searches Cloudflare multi-provider models and renders terminal cloud errors visibly", browserOptions, async () => {
  const cfCatalog = [
    { provider: "cloudflare:acct-cf", providerLabel: "Cloudflare AI Gateway · Cloudflare Work", id: "anthropic/claude-opus-4-6", name: "anthropic/claude-opus-4-6 · Cloudflare Work", thinkingLevels: ["off", "high"] },
    { provider: "cloudflare:acct-cf", providerLabel: "Cloudflare AI Gateway · Cloudflare Work", id: "google-ai-studio/gemini-3-pro", name: "google-ai-studio/gemini-3-pro · Cloudflare Work", thinkingLevels: ["off", "high"] },
    { provider: "cloudflare:acct-cf", providerLabel: "Cloudflare AI Gateway · Cloudflare Work", id: "deepseek/deepseek-v4.1-flash", name: "deepseek/deepseek-v4.1-flash · Cloudflare Work", thinkingLevels: ["off", "high"] },
    { provider: "cloudflare:acct-cf", providerLabel: "Cloudflare AI Gateway · Cloudflare Work", id: "workers-ai/@cf/openai/gpt-oss-120b", name: "workers-ai/@cf/openai/gpt-oss-120b · Cloudflare Work", thinkingLevels: ["off", "low"] },
  ];
  await cloudAssistantFixture(async ({ app, page, cloud, sessions }) => {
    await page.goto(app.appUrl + base + "/assistant", { waitUntil: "networkidle" });
    await page.getByRole("button", { name: "Model: Cloud default", exact: true }).click();
    const picker = page.getByRole("dialog", { name: "Choose model", exact: true });
    const search = picker.getByRole("combobox", { name: "Search models", exact: true });
    await search.fill("deep seek");
    const firstDeepSeek = await picker.getByRole("option").first().textContent();
    assert.match(firstDeepSeek, /deepseek-v4\.1-flash/);
    await search.fill("gemini");
    const firstGemini = await picker.getByRole("option").first().textContent();
    assert.match(firstGemini, /gemini-3-pro/);
    await picker.getByRole("option", { name: /gemini-3-pro/ }).click();
    await picker.waitFor({ state: "detached" });

    // Start the Cloud session by sending a prompt and verify both reply and visible terminal error rendering.
    const draft = page.getByRole("textbox", { name: "Message", exact: true });
    await draft.fill("Test Cloudflare Gemini");
    await draft.press("Enter");
    for (let i = 0; i < 100 && cloud.prompts.length < 1; i++) await sleep(20);
    assert.equal(cloud.prompts.length, 1);
    const sid = sessions[0].sessionId;
    cloud.write(sid, {
      role: "assistant",
      api: "axo-cloud",
      content: [],
      stopReason: "error",
      errorMessage: "Cloud provider routes exhausted. Tried cloudflare:acct-cf:google-ai-studio/gemini-3-pro (provider HTTP 403).",
      timestamp: Date.now(),
    });
    await page.getByText(/Provider authentication or permission failed \(HTTP 401\/403\)/).waitFor();
  }, cfCatalog);
});

test("Providers model picker never overlaps Thinking or gets clipped inside Accounts cards", browserOptions, async () => {
  await fixture(async ({ app, page, state }) => {
    const cf = state.addAccount("cloudflare", "Cloudflare Work");
    cf.models = [
      { id: "workers-ai/@cf/deepseek-ai/deepseek-v4.1-flash-1214", label: "workers-ai/@cf/deepseek-ai/deepseek-v4.1-flash-1214" },
      { id: "workers-ai/@cf/thinkingmachines/inkling-2-small", label: "workers-ai/@cf/thinkingmachines/inkling-2-small" },
      { id: "workers-ai/@cf/zai-org/glm-5.3", label: "workers-ai/@cf/zai-org/glm-5.3" },
      { id: "anthropic/claude-opus-4-6", label: "anthropic/claude-opus-4-6" },
      { id: "google-ai-studio/gemini-3-pro", label: "google-ai-studio/gemini-3-pro" },
    ];
    cf.defaultModel = { model: cf.models[0].id, thinking: "high" };
    state.snapshot.fallbackPolicy = {
      enabled: true,
      primary: { provider: "cloudflare", accountId: cf.accountId, model: cf.models[0].id, thinking: "high" },
      fallbacks: [],
    };
    await page.goto(app.appUrl + providersPath, { waitUntil: "networkidle" });

    // 1. In Cloud routing -> Primary, a long Workers AI model name must truncate cleanly and never overlap Thinking.
    const primary = page.getByRole("group", { name: "Primary", exact: true });
    await primary.scrollIntoViewIfNeeded();
    const primaryModelBtn = primary.getByRole("button", { name: "Model", exact: true });
    const primaryThinking = primary.getByLabel("Thinking", { exact: true });
    const modelBox = await primaryModelBtn.boundingBox();
    const thinkingBox = await primaryThinking.boundingBox();
    assert.ok(modelBox && thinkingBox, "both Primary Model and Thinking controls must be visible");
    assert.ok(modelBox.x + modelBox.width <= thinkingBox.x + 1, `Model trigger (${modelBox.x + modelBox.width}) must not overlap Thinking (${thinkingBox.x})`);
    await page.screenshot({ path: join(tmpdir(), "axo-providers-routing-long-model.png") });

    // 2. Inside Provider detail -> Accounts -> Default model, the portaled popover must not be clipped by overflow: hidden.
    await openProvider(page, "Cloudflare AI Gateway");
    const row = accountGroup(page, "Cloudflare Work");
    await row.locator("summary").click();
    const acctModelBtn = row.getByRole("button", { name: "Model", exact: true });
    const acctThinking = row.getByLabel("Thinking", { exact: true });
    const acctModelBox = await acctModelBtn.boundingBox();
    const acctThinkingBox = await acctThinking.boundingBox();
    assert.ok(acctModelBox && acctThinkingBox);
    assert.ok(acctModelBox.x + acctModelBox.width <= acctThinkingBox.x + 1, "Account default Model must not overlap Thinking");

    await acctModelBtn.click();
    const popover = page.getByRole("dialog", { name: "Choose model", exact: true });
    await popover.waitFor();
    const popBox = await popover.boundingBox();
    assert.ok(popBox, "model search popover must render");
    assert.ok(popBox.height >= 200, `popover must not be clipped by the Accounts card (height=${popBox.height})`);
    assert.ok(popBox.y + popBox.height <= 900, "popover must stay inside the viewport");
    await page.screenshot({ path: join(tmpdir(), "axo-providers-account-popover.png") });

    // Fuzzy search inside the portaled popover works and Escape closes only the popover, not Settings.
    const search = popover.getByRole("combobox", { name: "Search models", exact: true });
    await search.fill("glm 5.3");
    await popover.getByRole("option", { name: /glm-5\.3/ }).click();
    await popover.waitFor({ state: "detached" });
    assert.match(await acctModelBtn.textContent(), /glm-5\.3/);
  });
});

test("Provider account model policy editor saves allowlist/denylist and clears the restriction", browserOptions, async () => {
  await fixture(async ({ app, page, state }) => {
    await page.goto(app.appUrl + providersPath, { waitUntil: "networkidle" });
    await openProvider(page, "OpenAI");
    await addKey(page, "Policy", "fake-policy-key");
    const row = accountGroup(page, "Policy");
    await row.getByRole("button", { name: /Model policy/ }).click();
    await row.getByLabel("Allowed models (optional allowlist)").fill("bad pattern");
    assert.equal(await row.getByRole("button", { name: "Save model policy", exact: true }).isEnabled(), false);
    await row.getByText(/without spaces/).waitFor();
    await row.getByLabel("Allowed models (optional allowlist)").fill("gpt-5.*\ngpt-4o");
    await row.getByLabel("Forbidden models (denylist)").fill("gpt-5.4, gpt-5.4");
    await row.getByRole("button", { name: "Save model policy", exact: true }).click();
    await row.getByText("Model policy saved.", { exact: true }).waitFor();
    const account = state.snapshot.providers.find(item => item.id === "openai").accounts.find(item => item.label === "Policy");
    assert.deepEqual(account.modelPolicy, { allowed: ["gpt-5.*", "gpt-4o"], forbidden: ["gpt-5.4"] });
    assert.match(await row.getByRole("button", { name: /Model policy/ }).textContent(), /2 allowed · 1 forbidden/);
    await row.getByRole("button", { name: "Clear restriction", exact: true }).click();
    await row.getByText("Model policy cleared.", { exact: true }).waitFor();
    assert.deepEqual(account.modelPolicy, { allowed: [], forbidden: [] });
    assert.match(await row.getByRole("button", { name: /Model policy/ }).textContent(), /No restriction/);
  });
});
