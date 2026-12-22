import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { chromePath, startApp, startCloud } from "./fake-cloud.mjs";

const browserOptions = { skip: !existsSync(chromePath) && "Set CHROME_PATH to run this browser test", timeout: 60_000 };
const base = "/__tests__/chat";
const integrationsPath = `${base}/settings/integrations`;

async function mockMcpfs(page, initialStatus, initialLegacyItems = []) {
  const state = {
    requests: [],
    removedLegacy: [],
    legacyItems: structuredClone(initialLegacyItems),
    status: structuredClone(initialStatus ?? {
      connected: false,
      endpointUrl: null,
      dashboardUrl: null,
      state: "disconnected",
      servers: [],
      toolCount: 0,
      syncedAt: null,
      lastError: null,
    }),
  };

  await page.route("**/api/v1/account/mcpfs**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const subpath = url.pathname.replace(/^.*\/api\/v1\/account\/mcpfs/, "") || "/";
    const body = request.method() === "POST" ? request.postDataJSON() : null;
    state.requests.push({ method: request.method(), subpath, body });
    const respond = (payload, status = 200) => route.fulfill({
      status,
      contentType: "application/json",
      body: JSON.stringify(payload),
    });

    if (request.method() === "GET" && subpath === "/") {
      return respond(state.status);
    }
    if (request.method() === "GET" && subpath === "/legacy") {
      return respond({ items: state.legacyItems, dashboardUrl: state.status.dashboardUrl });
    }
    if (request.method() === "POST" && subpath === "/connect") {
      const endpointUrl = String(body?.url ?? "").replace(/\/+$/, "").endsWith("/mcp")
        ? String(body?.url).replace(/\/+$/, "")
        : `${String(body?.url ?? "").replace(/\/+$/, "")}/mcp`;
      const origin = new URL(endpointUrl).origin;
      state.status = {
        connected: true,
        endpointUrl,
        dashboardUrl: `${origin}/mcp_servers`,
        state: "ready",
        servers: [
          { name: "axo", state: "ready", toolCount: 62, nativeInAxoCloud: true },
          { name: "cf", state: "ready", toolCount: 18, description: "Cloudflare Workers, D1, R2 and DNS" },
          { name: "linear", state: "ready", toolCount: 24, description: "Issues, projects and cycles" },
          { name: "shotkit", state: "ready", toolCount: 9, description: "Video & media rendering" },
        ],
        toolCount: 113,
        syncedAt: new Date().toISOString(),
        lastError: null,
      };
      return respond({ status: state.status, signInUrl: null });
    }
    if (request.method() === "POST" && subpath === "/sync") {
      state.status = {
        ...state.status,
        syncedAt: new Date().toISOString(),
      };
      return respond(state.status);
    }
    if (request.method() === "POST" && subpath === "/disconnect") {
      state.status = {
        connected: false,
        endpointUrl: null,
        dashboardUrl: null,
        state: "disconnected",
        servers: [],
        toolCount: 0,
        syncedAt: null,
        lastError: null,
      };
      return respond(state.status);
    }
    return respond({ error: "unexpected mcpfs route" }, 404);
  });

  await page.route("**/api/v1/account/apps/*/remove", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const service = decodeURIComponent(url.pathname.split("/").slice(-2, -1)[0]);
    const body = request.postDataJSON() ?? {};
    state.removedLegacy.push({ service, account: body.account ?? null });
    state.legacyItems = state.legacyItems.filter((item) => !(item.service === service && (item.kind !== "app" || item.account === body.account)));
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ removed: true }) });
  });

  return state;
}

test("Settings → Integrations connects mcpfs, shows connected server preview on desktop + mobile, syncs, and disconnects", browserOptions, async () => {
  const cloud = await startCloud(new Map(), []);
  const app = await startApp(cloud);
  try {
    const page = await app.browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const state = await mockMcpfs(page);

    // Sidebar promotes Integrations as the primary nav item (no top-level Apps entry).
    await page.goto(app.appUrl + base, { waitUntil: "networkidle" });
    const sidebar = page.getByRole("navigation", { name: "Chats" });
    await sidebar.getByRole("button", { name: "Integrations", exact: true }).waitFor();
    assert.equal(await sidebar.getByRole("button", { name: "Apps", exact: true }).count(), 0);

    // Settings sheet exposes Integrations and Providers without a duplicate top-level Apps row.
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const nav = page.getByRole("navigation", { name: "Settings sections" });
    assert.equal(await nav.getByRole("button", { name: "Apps", exact: true }).count(), 0);
    await nav.getByRole("button", { name: "Integrations", exact: true }).click();
    await page.getByRole("heading", { name: "Integrations", exact: true }).waitFor();
    assert.equal(new URL(page.url()).pathname, integrationsPath);

    // With zero legacy apps, the Legacy Apps Migration Checklist stays hidden.
    assert.equal(await page.getByText("Legacy Apps Migration Checklist").count(), 0);

    // Disconnected state shows placeholder and Connect button.
    const urlInput = page.getByLabel("mcpfs endpoint URL");
    assert.equal(await urlInput.getAttribute("placeholder"), "https://<handle>.mcpfs.xyz/mcp");
    await page.getByText("Not connected", { exact: true }).waitFor();
    await page.screenshot({ path: join(tmpdir(), "axo-integrations-disconnected-desktop.png"), animations: "disabled" });

    // Connect https://leostera.mcpfs.xyz/mcp.
    await urlInput.fill("https://leostera.mcpfs.xyz/mcp");
    await page.getByRole("button", { name: "Connect mcpfs", exact: true }).click();
    await page.getByText("Connected", { exact: true }).waitFor();
    await page.getByText("https://leostera.mcpfs.xyz/mcp", { exact: true }).waitFor();
    await page.getByText("Native in Axo Cloud", { exact: true }).waitFor();
    await page.getByText("shotkit", { exact: true }).waitFor();

    const manageLink = page.getByRole("link", { name: /Manage servers in mcpfs/ });
    assert.equal(await manageLink.getAttribute("href"), "https://leostera.mcpfs.xyz/mcp_servers");
    assert.equal(await manageLink.getAttribute("rel"), "noopener noreferrer");

    // Verify zero horizontal overflow on desktop and capture desktop screenshot.
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true);
    await page.screenshot({ path: join(tmpdir(), "axo-integrations-connected-desktop.png"), animations: "disabled" });

    // Sync works cleanly.
    await page.getByRole("button", { name: "Sync now", exact: true }).click();
    await page.getByText(/Synced 4 servers/).waitFor();

    // Verify crisp mobile layout (390x844) with zero horizontal overflow and capture screenshot.
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true);
    await page.screenshot({ path: join(tmpdir(), "axo-integrations-connected-mobile.png"), animations: "disabled" });

    // Disconnect flow (with confirm dialog).
    page.once("dialog", (dialog) => dialog.accept());
    await page.getByRole("button", { name: "Disconnect", exact: true }).click();
    await page.getByText("Not connected", { exact: true }).waitFor();
    assert.ok(state.requests.some((req) => req.subpath === "/connect"));
    assert.ok(state.requests.some((req) => req.subpath === "/sync"));
    assert.ok(state.requests.some((req) => req.subpath === "/disconnect"));
    assert.deepEqual(errors, []);
  } finally {
    await app.close();
  }
});

test("Legacy /settings/apps redirects to Integrations with collapsible read-only Legacy Apps Migration Checklist on desktop + mobile", browserOptions, async () => {
  const cloud = await startCloud(new Map(), []);
  const app = await startApp(cloud);
  try {
    const page = await app.browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const state = await mockMcpfs(page, {
      connected: true,
      endpointUrl: "https://leostera.mcpfs.xyz/mcp",
      dashboardUrl: "https://leostera.mcpfs.xyz/mcp_servers",
      state: "ready",
      servers: [
        { name: "axo", state: "ready", toolCount: 62, nativeInAxoCloud: true },
        { name: "linear", state: "ready", toolCount: 24, description: "Issues, projects and cycles" },
      ],
      toolCount: 86,
      syncedAt: new Date().toISOString(),
      lastError: null,
    }, [
      { kind: "app", service: "apps.gmail", title: "Gmail", account: "ada@example.com", url: null, state: "ready", lastError: null },
      { kind: "thirdParty", service: "legacy_linear", title: "Linear (legacy)", account: null, url: "https://mcp.linear.app/mcp", state: "needsSignIn", lastError: "token expired" },
    ]);

    // Legacy /settings/apps redirects cleanly to /settings/integrations and expands the checklist.
    await page.goto(app.appUrl + `${base}/settings/apps`, { waitUntil: "networkidle" });
    await page.getByRole("heading", { name: "Integrations", exact: true }).waitFor();
    assert.equal(new URL(page.url()).pathname, integrationsPath);

    const checklist = page.locator("details.integrations-legacy");
    await checklist.waitFor();
    assert.equal(await checklist.getAttribute("open"), "");
    await checklist.getByText("Gmail", { exact: true }).waitFor();
    await checklist.getByText("Linear (legacy)", { exact: true }).waitFor();
    assert.equal(await checklist.getByRole("link", { name: /Move to mcpfs/ }).count(), 2);
    // Read-only: no legacy "Add account" or "Add server" forms exist.
    assert.equal(await page.getByRole("button", { name: "Add account" }).count(), 0);
    assert.equal(await page.getByRole("button", { name: "Add server" }).count(), 0);

    // Desktop + mobile screenshots with expanded Legacy Apps Migration Checklist and zero overflow.
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true);
    await page.screenshot({ path: join(tmpdir(), "axo-integrations-legacy-checklist-desktop.png"), animations: "disabled" });
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true);
    await page.screenshot({ path: join(tmpdir(), "axo-integrations-legacy-checklist-mobile.png"), animations: "disabled" });
    await page.setViewportSize({ width: 1280, height: 900 });

    // One-click Sign out / Remove clears both legacy items and hides the checklist.
    page.once("dialog", (dialog) => dialog.accept());
    await checklist.getByRole("button", { name: "Sign out", exact: true }).click();
    await page.getByText("Signed out Gmail (ada@example.com).", { exact: true }).waitFor();
    assert.equal(await checklist.getByText("Gmail", { exact: true }).count(), 0);

    page.once("dialog", (dialog) => dialog.accept());
    await checklist.getByRole("button", { name: "Remove", exact: true }).click();
    await page.getByText("Removed Linear (legacy).", { exact: true }).waitFor();
    assert.equal(await page.locator("details.integrations-legacy").count(), 0);
    assert.deepEqual(state.removedLegacy, [
      { service: "apps.gmail", account: "ada@example.com" },
      { service: "legacy_linear", account: null },
    ]);
    assert.deepEqual(errors, []);
  } finally {
    await app.close();
  }
});
