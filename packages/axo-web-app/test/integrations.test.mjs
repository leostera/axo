import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { chromePath, startApp, startCloud } from "./fake-cloud.mjs";

const browserOptions = { skip: !existsSync(chromePath) && "Set CHROME_PATH to run this browser test", timeout: 60_000 };
const base = "/__tests__/chat";
const integrationsPath = `${base}/settings/integrations`;

async function mockMcpfs(page, initialStatus) {
  const state = {
    requests: [],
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

    // Legacy Apps Migration Checklist is completely retired in Phase 3.
    assert.equal(await page.getByText("Legacy Apps Migration Checklist").count(), 0);
    assert.equal(state.requests.some((req) => req.subpath === "/legacy"), false);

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

test("Legacy /settings/apps* and /apps routes redirect cleanly to Settings → Integrations without legacy checklist", browserOptions, async () => {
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
    });

    for (const legacyPath of [`${base}/settings/apps`, `${base}/settings/apps/mcp`, `${base}/settings/apps/gmail`, `${base}/apps`]) {
      await page.goto(app.appUrl + legacyPath, { waitUntil: "networkidle" });
      await page.getByRole("heading", { name: "Integrations", exact: true }).waitFor();
      assert.equal(new URL(page.url()).pathname, integrationsPath);
      assert.equal(await page.locator("details.integrations-legacy").count(), 0);
      assert.equal(await page.getByRole("button", { name: "Add account" }).count(), 0);
      assert.equal(await page.getByRole("button", { name: "Add server" }).count(), 0);
    }
    assert.equal(state.requests.some((req) => req.subpath === "/legacy"), false);
    assert.deepEqual(errors, []);
  } finally {
    await app.close();
  }
});
