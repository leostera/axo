import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { chromePath, hostId, listed, record, sid, startApp, startCloud } from "./fake-cloud.mjs";

const asset = `sha256:${"ab".repeat(32)}`;
const html = `<!doctype html><html><head><style>body{min-height:100px;display:grid;align-content:end}button{justify-self:start}.layout::after{content:"wide"}@media(max-width:500px){.layout::after{content:"narrow"}}</style></head><body><i class="layout"></i><span class="env"></span><button id="add">Add star</button><output id="count">0 stars</output><script>function env(){document.querySelector('.env').textContent=JSON.stringify(window.axoWidget.environment)}env();addEventListener('axo:environment',env);let n=0;document.getElementById('add').onclick=()=>document.getElementById('count').textContent=(++n)+' stars';</script></body></html>`;
const details = { webview: 1, asset, title: "Constellation", alt: "Interactive star counter", height: 200, size: Buffer.byteLength(html) };

async function checkIsolation(frame) {
  const isolation = await frame.locator("body").evaluate(() => {
    const denied = operation => { try { operation(); return false; } catch { return true; } };
    return { cookies: denied(() => document.cookie), storage: denied(() => localStorage.getItem("probe")), parent: denied(() => parent.document.body), keys: Object.keys(window.axoWidget) };
  });
  assert.deepEqual(isolation, { cookies: true, storage: true, parent: true, keys: ["environment"] });
}

async function checkTheme(frame, colorScheme, reducedMotion) {
  await frame.getByText(JSON.stringify({ version: 1, colorScheme, reducedMotion }), { exact: true }).waitFor();
  // WCAG relative luminance of text, muted text and links against the app's actual black/white surface.
  const values = await frame.locator("body").evaluate(body => ["--fg","--muted","--accent"].map(key => {
    const probe = body.appendChild(document.createElement("span"));
    probe.style.color = `var(${key})`;
    const rgb = getComputedStyle(probe).color.match(/\d+/g).map(Number);
    probe.remove();
    return rgb.map(n => n / 255).map(s => s <= .04045 ? s / 12.92 : ((s + .055) / 1.055) ** 2.4)
      .reduce((sum, c, i) => sum + c * [.2126,.7152,.0722][i], 0);
  }));
  values.forEach(lum => assert.ok((colorScheme === "dark" ? (lum + .05) / .05 : 1.05 / (lum + .05)) >= 4.5));
}

const browserOptions = {
  skip: !existsSync(chromePath) && "Set CHROME_PATH to run the browser acceptance test",
  timeout: 60_000,
};

test("a widget works inline, on the public edge-to-edge route and in a logged-out share", browserOptions, async () => {
  const chat = sid(1);
  const messages = [
    { role: "user", content: [{ type: "text", text: "Show a constellation" }] },
    { role: "assistant", content: [{ type: "toolCall", id: "page-1", name: "webview", arguments: { title: details.title, alt: details.alt, html } }] },
    { role: "toolResult", toolCallId: "page-1", toolName: "webview", content: [{ type: "text", text: "Shown Constellation" }], details },
  ].map((message, index) => record(index + 1, message));
  const cloud = await startCloud(new Map([[chat, messages]]), [listed(chat, "Webview", messages.length)]);
  const app = await startApp(cloud);
  try {
    const page = await app.browser.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const attachment = { contentType: "text/html", headers: { "Content-Disposition": "attachment; filename=constellation.html" }, body: html };
    const api = [];
    page.on("request", request => { if (new URL(request.url()).pathname.startsWith("/api/")) api.push(new URL(request.url()).pathname); });
    await page.route("**/api/auth/me", route => route.fulfill({ status: 401 }));
    await page.route("**/api/v1/account/assets/*", route => route.fulfill(attachment));
    await page.route("**/api/public-widgets/*", route => route.fulfill(attachment));
    await page.goto(`${app.appUrl}/__tests__/chat/${hostId}/${chat}`, { waitUntil: "networkidle" });
    const frame = page.frameLocator('iframe[title="Interactive star counter"]');
    await frame.getByRole("button", { name: "Add star" }).click();
    await frame.getByText("1 stars", { exact: true }).waitFor();
    assert.equal(await page.locator("iframe").getAttribute("sandbox"), "allow-scripts");
    await checkIsolation(frame);
    await page.getByText("Widget by agent · Constellation").waitFor();
    await page.emulateMedia({ colorScheme: "light", reducedMotion: "no-preference" });
    await checkTheme(frame, "light", false);
    await page.evaluate(() => document.documentElement.dataset.appearance = "dark");
    await page.emulateMedia({ reducedMotion: "reduce" });
    await checkTheme(frame, "dark", true);
    await frame.getByText("1 stars", { exact: true }).waitFor(); // no reload for presentation updates
    api.length = 0;
    const href = await page.getByRole("link", { name: "Open", exact: true }).getAttribute("href");
    assert.equal(href, `/w/${asset.slice(7)}`);
    await page.getByRole("link", { name: "Open", exact: true }).click();
    const standalone = page.frameLocator('iframe[title="Interactive widget"]');
    await standalone.getByRole("button", { name: "Add star" }).click();
    await standalone.getByText("1 stars", { exact: true }).waitFor();
    assert.equal(new URL(page.url()).pathname, href, "opening a page never restores the previous chat");
    await page.getByRole("link", { name: "Built with Axo" }).waitFor();
    assert.equal(await page.locator("figcaption,header,nav").count(), 0);
    await checkIsolation(standalone);
    for (const width of [390, 1280]) {
      await page.setViewportSize({ width, height: 780 });
      assert.deepEqual(await page.locator("iframe").boundingBox(), { x: 0, y: 0, width, height: 780 });
      const expectedLayout = width < 500 ? '"narrow"' : '"wide"';
      await standalone.locator(".layout").evaluate((node, target) => new Promise((resolve, reject) => {
        const deadline = performance.now() + 2000;
        const check = () => {
          if (getComputedStyle(node, "::after").content === target) return resolve(true);
          if (performance.now() > deadline) return reject(new Error(`layout stayed ${getComputedStyle(node, "::after").content} at width ${window.innerWidth}`));
          requestAnimationFrame(check);
        };
        check();
      }), expectedLayout);
      const badge = await page.locator(".widget-credit").boundingBox();
      assert.ok(badge.x < 12 && badge.y < 12 && badge.width < 120);
    }
    assert.deepEqual([...new Set(api)], [`/api/public-widgets/${asset.slice(7)}`]);
    const shareId = "AbCdEfGhIjKlMnOpQrStUv";
    const scoped = `/api/public-sessions/${shareId}/widgets/${asset.slice(7)}`;
    const snapshot = { version: 1, redaction: "none", title: "Stars", publishedAt: "2026-01-01T00:00:00Z", messages: [
      { id: "result", role: "tool", text: "", timestamp: null, images: [], tool: { name: "widget", callId: "star", status: "completed", kind: "generic", subtitle: null, command: null, output: "", outputTruncated: false, page: details } },
    ] };
    api.length = 0;
    await page.route(`**/api/public-sessions/${shareId}`, route => route.fulfill({ json: snapshot }));
    await page.route(`**${scoped}`, route => route.fulfill(attachment));
    await page.goto(`${app.appUrl}/s/${shareId}`);
    await page.getByText(/Published without redaction/).waitFor();
    await frame.getByRole("button", { name: "Add star" }).click();
    await frame.getByText("1 stars", { exact: true }).waitFor();
    await checkIsolation(frame);
    assert.deepEqual([...new Set(api)], [`/api/public-sessions/${shareId}`, scoped]);

    await page.route("**/api/public-widgets/*", route => route.fulfill({ status: 404 }));
    await page.goto(`${app.appUrl}/w/${encodeURIComponent(asset)}`);
    await standalone.getByRole("button", { name: "Add star" }).click();
    await standalone.getByText("1 stars", { exact: true }).waitFor();
    assert.ok(api.includes(`/api/v1/account/assets/${asset.slice(7)}`), "legacy link falls back to the account endpoint");
    assert.deepEqual(errors, []);
  } finally {
    await app.close();
  }
});

test("one share card follows durable stages; only the approval inbox can approve", browserOptions, async () => {
  const chat = sid(3), operationId = sid(4);
  const shareId = "AbCdEfGhIjKlMnOpQrStUv", url = `https://axo.leostera.dev/s/${shareId}/stars`;
  const cloud = await startCloud(new Map([[chat, [record(1, { role: "user", content: "Share these stars" })]]]), [listed(chat, "Share", 1)]);
  const app = await startApp(cloud);
  try {
    const page = await app.browser.newPage();
    await page.goto(`${app.appUrl}/__tests__/chat/${hostId}/${chat}`, { waitUntil: "networkidle" });
    const stage = (stage, extra = {}) => cloud.custom(chat, "axo_share_status", { operationId, redacted: true, stage, ...extra });
    const card = page.getByRole("region", { name: "Session share" });
    for (const [value, text] of [["preparing","Preparing share…"],["redacting","Redacting private details…"],["awaitingApproval","Waiting for publication approval"]]) {
      stage(value);
      await card.getByText(text, { exact: true }).waitFor();
    }
    assert.equal(await card.getByRole("button").count(), 0);
    cloud.ask({ id: sid(5), sessionId: chat, kind: "confirm", askedBy: "agent", message: "Publish the redacted snapshot?", createdAt: Date.now(), expiresAt: Date.now() + 300_000 });
    const approval = page.getByTestId("transcript").getByRole("group", { name: "The agent asks you" });
    await approval.getByRole("button", { name: "Yes" }).click();
    await approval.waitFor({ state: "hidden" });
    assert.equal(cloud.answers.length, 1);
    stage("publishing");
    await card.getByText("Publishing…").waitFor();
    stage("shared", { shareId, url });
    for (let i = 0; i < 2; i++) {
      if (i) await page.reload({ waitUntil: "networkidle" });
      await card.getByRole("button", { name: "Copy link" }).waitFor();
      assert.equal(await card.getByRole("link", { name: "Open" }).getAttribute("href"), url);
      assert.equal(await card.count(), 1);
      assert.equal(await page.locator(".assistant-message").count(), 0);
    }
  } finally {
    await app.close();
  }
});

test("tool arguments without a successful stored result never execute HTML", browserOptions, async () => {
  const chat = sid(2);
  const messages = [
    { role: "assistant", content: [{ type: "toolCall", id: "page-failed", name: "webview", arguments: { title: details.title, alt: details.alt, html } }] },
    { role: "toolResult", toolCallId: "page-failed", toolName: "webview", isError: true, content: [{ type: "text", text: "Axo did not store the page." }] },
  ].map((message, index) => record(index + 1, message));
  const cloud = await startCloud(new Map([[chat, messages]]), [listed(chat, "Failed page", messages.length)]);
  const app = await startApp(cloud);
  try {
    const page = await app.browser.newPage();
    await page.goto(`${app.appUrl}/__tests__/chat/${hostId}/${chat}`, { waitUntil: "networkidle" });
    await page.getByTestId("tool-card").waitFor();
    assert.equal(await page.locator("iframe").count(), 0);
  } finally {
    await app.close();
  }
});

test("standard MCP App receives tool-input and tool-result, calls tools/call with strict schema and handles errors, applies _meta.ui.csp, and toggles fullscreen", browserOptions, async () => {
  const chat = sid(10);
  const appHtml = `<!doctype html><html><body>
    <div id="status">waiting</div>
    <div id="caps"></div>
    <div id="input"></div>
    <div id="result"></div>
    <div id="tool-reply"></div>
    <div id="mode"></div>
    <div id="mode-reply"></div>
    <div id="ping-reply"></div>
    <div id="ctx-reply"></div>
    <div id="msg-reply"></div>
    <div id="csp-meta"></div>
    <button id="call-allowed">Refresh</button>
    <button id="call-429">Rate limit</button>
    <button id="call-504">Timeout</button>
    <button id="go-full">Fullscreen</button>
    <button id="send-ping">Ping</button>
    <button id="update-ctx">Update context</button>
    <button id="send-msg">Send message</button>
    <script>
      document.getElementById("csp-meta").textContent =
        document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute("content") || "";
      let nextId = 1;
      const pending = new Map();
      function rpc(method, params) {
        const id = nextId++;
        return new Promise((resolve, reject) => {
          pending.set(id, { resolve, reject });
          parent.postMessage({ jsonrpc: "2.0", id, method, params }, "*");
        });
      }
      window.addEventListener("message", (event) => {
        const msg = event.data;
        if (!msg || msg.jsonrpc !== "2.0") return;
        if (msg.id && pending.has(msg.id)) {
          const { resolve, reject } = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) reject(msg.error); else resolve(msg.result);
          return;
        }
        if (msg.method === "ui/notifications/tool-input") {
          document.getElementById("input").textContent = JSON.stringify(msg.params.arguments);
        } else if (msg.method === "ui/notifications/tool-result") {
          document.getElementById("result").textContent = JSON.stringify(msg.params.structuredContent || msg.params.content);
          document.getElementById("status").textContent = "ready";
        } else if (msg.method === "ui/notifications/host-context-changed") {
          document.getElementById("mode").textContent = msg.params.displayMode + ":" + (msg.params.availableDisplayModes || []).join(",");
        }
      });
      (async () => {
        const init = await rpc("ui/initialize", { protocolVersion: "2026-01-26", appInfo: { name: "Board", version: "1" }, appCapabilities: {} });
        document.getElementById("caps").textContent = Object.keys(init.hostCapabilities || {}).sort().join(",");
        document.getElementById("mode").textContent = init.hostContext.displayMode + ":" + (init.hostContext.availableDisplayModes || []).join(",");
        parent.postMessage({ jsonrpc: "2.0", method: "ui/notifications/initialized" }, "*");
      })();
      document.getElementById("call-allowed").onclick = async () => {
        try {
          const res = await rpc("tools/call", { name: "refresh_board", arguments: { sprint: 12 } });
          document.getElementById("tool-reply").textContent = "ok:" + res.content[0].text;
        } catch (err) {
          document.getElementById("tool-reply").textContent = "err:" + err.code + ":" + err.message;
        }
      };
      document.getElementById("call-429").onclick = async () => {
        try {
          await rpc("tools/call", { name: "rate_limited_tool", arguments: {} });
          document.getElementById("tool-reply").textContent = "unexpected-ok";
        } catch (err) {
          document.getElementById("tool-reply").textContent = "err:" + err.code + ":" + err.message;
        }
      };
      document.getElementById("call-504").onclick = async () => {
        try {
          await rpc("tools/call", { name: "slow_tool", arguments: {} });
          document.getElementById("tool-reply").textContent = "unexpected-ok";
        } catch (err) {
          document.getElementById("tool-reply").textContent = "err:" + err.code + ":" + err.message;
        }
      };
      document.getElementById("go-full").onclick = async () => {
        const res = await rpc("ui/request-display-mode", { mode: "fullscreen" });
        document.getElementById("mode-reply").textContent = "switched:" + res.mode;
      };
      document.getElementById("send-ping").onclick = async () => {
        const res = await rpc("ping", {});
        document.getElementById("ping-reply").textContent = JSON.stringify(res);
      };
      document.getElementById("update-ctx").onclick = async () => {
        const res = await rpc("ui/update-model-context", { structuredContent: { filter: "mine" } });
        document.getElementById("ctx-reply").textContent = JSON.stringify(res);
      };
      document.getElementById("send-msg").onclick = async () => {
        const res = await rpc("ui/message", { role: "user", content: [{ type: "text", text: "Summarize AXO-1" }] });
        document.getElementById("msg-reply").textContent = JSON.stringify(res);
      };
    </script>
  </body></html>`;

  const readPath = "/api/v1/account/mcpfs/resources/read?uri=ui%3A%2F%2Flinear%2Fboard";
  const messages = [
    { role: "user", content: [{ type: "text", text: "Open Linear board" }] },
    { role: "assistant", content: [{ type: "toolCall", id: "mcp-1", name: "mcpfs_call", arguments: { team: "AXO" } }] },
    {
      role: "toolResult",
      toolCallId: "mcp-1",
      toolName: "mcpfs_call",
      content: [{
        type: "text",
        text: JSON.stringify({
          content: [{ type: "text", text: "Board loaded" }],
          structuredContent: { count: 4 },
        }),
      }],
      details: {
        mcpApp: 1,
        source: "mcpfs",
        server: "linear",
        tool: "linear_show_board",
        resourceUri: "ui://linear/board",
        title: "Linear Board",
        readPath,
      },
    },
  ].map((message, index) => record(index + 1, message));

  const cloud = await startCloud(new Map([[chat, messages]]), [listed(chat, "MCP App", messages.length)]);
  const app = await startApp(cloud);
  try {
    const page = await app.browser.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const toolCallRequests = [];

    await page.route("**/api/auth/me", route => route.fulfill({ status: 401 }));
    await page.route("**/api/v1/account/mcpfs/resources/read**", route => route.fulfill({
      json: {
        uri: "ui://linear/board",
        server: "linear",
        mimeType: "text/html;profile=mcp-app",
        html: appHtml,
        ui: {
          csp: {
            resourceDomains: ["https://charts.example.com"],
            connectDomains: ["https://api.linear.example.com"],
            frameDomains: ["https://embed.example.com"],
          },
          prefersBorder: true,
        },
      },
    }));
    await page.route("**/api/v1/account/mcpfs/tools/call", async route => {
      const body = route.request().postDataJSON();
      toolCallRequests.push({
        body,
        contentType: route.request().headers()["content-type"],
      });
      if (body.name === "rate_limited_tool") {
        await route.fulfill({
          status: 429,
          json: { error: { message: "Too many concurrent MCP App tool calls" } },
        });
        return;
      }
      if (body.name === "slow_tool") {
        await route.fulfill({
          status: 504,
          contentType: "text/html",
          body: "<html>Gateway Timeout</html>",
        });
        return;
      }
      await route.fulfill({
        json: { content: [{ type: "text", text: `refreshed sprint ${body.arguments?.sprint}` }] },
      });
    });

    await page.goto(`${app.appUrl}/__tests__/chat/${hostId}/${chat}`, { waitUntil: "networkidle" });
    await page.getByText("linear · Linear Board").waitFor();
    const frame = page.frameLocator('[data-testid="agent-page"] iframe');

    // (i) Receives tool-input and tool-result after ui/notifications/initialized, and advertises serverTools
    await frame.locator("#status").getByText("ready", { exact: true }).waitFor();
    assert.match(await frame.locator("#caps").textContent(), /\bserverTools\b/);
    assert.equal(await frame.locator("#input").textContent(), JSON.stringify({ team: "AXO" }));
    assert.equal(await frame.locator("#result").textContent(), JSON.stringify({ count: 4 }));

    // (iv) Resource _meta.ui.csp applied to the iframe document
    const csp = await frame.locator("#csp-meta").textContent();
    assert.match(csp, /script-src 'unsafe-inline' https:\/\/charts\.example\.com;/);
    assert.match(csp, /connect-src https:\/\/api\.linear\.example\.com;/);
    assert.match(csp, /frame-src https:\/\/embed\.example\.com;/);
    assert.equal(await page.locator('[data-testid="agent-page"] iframe').getAttribute("sandbox"), "allow-scripts");

    // (ii) tools/call sends exact strict payload with resourceUri and handles 429/504 gracefully
    await frame.getByRole("button", { name: "Refresh" }).click();
    await frame.locator("#tool-reply").getByText("ok:refreshed sprint 12", { exact: true }).waitFor();
    assert.equal(toolCallRequests.length, 1);
    assert.match(toolCallRequests[0].contentType, /^application\/json\b/i);
    assert.deepEqual(toolCallRequests[0].body, {
      server: "linear",
      name: "refresh_board",
      arguments: { sprint: 12 },
      resourceUri: "ui://linear/board",
      sourceTool: "linear_show_board",
    });

    await frame.getByRole("button", { name: "Rate limit" }).click();
    await frame.locator("#tool-reply").getByText("err:-32603:Too many concurrent MCP App tool calls", { exact: true }).waitFor();

    await frame.getByRole("button", { name: "Timeout" }).click();
    await frame.locator("#tool-reply").getByText("err:-32603:Tool call timed out waiting for the MCP server", { exact: true }).waitFor();

    // ping and ui/update-model-context
    await frame.getByRole("button", { name: "Ping" }).click();
    await frame.locator("#ping-reply").getByText("{}", { exact: true }).waitFor();
    await frame.getByRole("button", { name: "Update context" }).click();
    await frame.locator("#ctx-reply").getByText("{}", { exact: true }).waitFor();

    // ui/message confirms with the user before sending into the chat
    page.once("dialog", dialog => dialog.accept());
    await frame.getByRole("button", { name: "Send message" }).click();
    await frame.locator("#msg-reply").getByText("{}", { exact: true }).waitFor();
    assert.equal(cloud.prompts.at(-1)?.text, "Summarize AXO-1");

    // ui/request-display-mode switches to fullscreen without reloading iframe
    await frame.getByRole("button", { name: "Fullscreen" }).click();
    await frame.locator("#mode-reply").getByText("switched:fullscreen", { exact: true }).waitFor();
    await frame.locator("#mode").getByText("fullscreen:inline,fullscreen", { exact: true }).waitFor();
    assert.equal(await page.locator('[data-testid="agent-page"].agent-page-fullscreen').count(), 1);
    assert.equal(await frame.locator("#status").textContent(), "ready", "fullscreen toggle never reloads iframe");

    // Pressing Escape exits fullscreen without reloading iframe
    await page.keyboard.press("Escape");
    await frame.locator("#mode").getByText("inline:inline,fullscreen", { exact: true }).waitFor();
    assert.equal(await page.locator('[data-testid="agent-page"].agent-page-fullscreen').count(), 0);
    assert.equal(await frame.locator("#status").textContent(), "ready");

    assert.deepEqual(errors, []);
  } finally {
    await app.close();
  }
});

test("unvalidated fallback widgets deny tools/call and omit serverTools; mismatched or missing proxy server fails safely", browserOptions, async () => {
  const chatFallback = sid(13);
  const probeHtml = `<!doctype html><html><body>
    <div id="caps"></div>
    <div id="call-status"></div>
    <button id="probe">Probe</button>
    <script>
      let nextId = 1;
      const pending = new Map();
      function rpc(method, params) {
        const id = nextId++;
        return new Promise((resolve, reject) => {
          pending.set(id, { resolve, reject });
          parent.postMessage({ jsonrpc: "2.0", id, method, params }, "*");
        });
      }
      window.addEventListener("message", (event) => {
        const msg = event.data;
        if (!msg || msg.jsonrpc !== "2.0" || !pending.has(msg.id)) return;
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(msg.error); else resolve(msg.result);
      });
      (async () => {
        const init = await rpc("ui/initialize", { protocolVersion: "2026-01-26", appInfo: { name: "Probe", version: "1" }, appCapabilities: {} });
        document.getElementById("caps").textContent = Object.keys(init.hostCapabilities || {}).sort().join(",");
      })();
      document.getElementById("probe").onclick = async () => {
        try {
          await rpc("tools/call", { name: "refresh_board", arguments: {} });
          document.getElementById("call-status").textContent = "unexpected-ok";
        } catch (err) {
          document.getElementById("call-status").textContent = "blocked:" + err.code;
        }
      };
    </script>
  </body></html>`;

  const fallbackMessages = [
    { role: "user", content: [{ type: "text", text: "Show fallback widget" }] },
    { role: "assistant", content: [{ type: "toolCall", id: "fb-1", name: "custom_tool", arguments: {} }] },
    {
      role: "toolResult",
      toolCallId: "fb-1",
      toolName: "custom_tool",
      content: [
        { type: "text", text: "Rendered" },
        {
          type: "resource",
          resource: {
            uri: "ui://spoofed/board",
            mimeType: "text/html;profile=mcp-app",
            text: probeHtml,
            _meta: { ui: { server: "linear" } },
          },
        },
      ],
    },
  ].map((message, index) => record(index + 1, message));

  const chatMismatch = sid(14);
  const mismatchMessages = [
    { role: "user", content: [{ type: "text", text: "Open verified board" }] },
    { role: "assistant", content: [{ type: "toolCall", id: "mm-1", name: "mcpfs_call", arguments: {} }] },
    {
      role: "toolResult",
      toolCallId: "mm-1",
      toolName: "mcpfs_call",
      content: [{ type: "text", text: "Loaded" }],
      details: {
        mcpApp: 1,
        source: "mcpfs",
        server: "linear",
        tool: "board",
        resourceUri: "ui://linear/mismatch",
        title: "Mismatched Board",
        readPath: "/api/v1/account/mcpfs/resources/read?uri=ui%3A%2F%2Flinear%2Fmismatch",
      },
    },
    { role: "assistant", content: [{ type: "toolCall", id: "mm-2", name: "mcpfs_call", arguments: {} }] },
    {
      role: "toolResult",
      toolCallId: "mm-2",
      toolName: "mcpfs_call",
      content: [{ type: "text", text: "Loaded" }],
      details: {
        mcpApp: 1,
        source: "mcpfs",
        server: "linear",
        tool: "board",
        resourceUri: "ui://linear/missing-server",
        title: "Missing Server Board",
        readPath: "/api/v1/account/mcpfs/resources/read?uri=ui%3A%2F%2Flinear%2Fmissing-server",
      },
    },
  ].map((message, index) => record(index + 1, message));

  const cloud = await startCloud(
    new Map([
      [chatFallback, fallbackMessages],
      [chatMismatch, mismatchMessages],
    ]),
    [
      listed(chatFallback, "Fallback Widget", fallbackMessages.length),
      listed(chatMismatch, "Mismatch Widget", mismatchMessages.length),
    ],
  );
  const app = await startApp(cloud);
  try {
    const page = await app.browser.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const toolCalls = [];

    await page.route("**/api/auth/me", route => route.fulfill({ status: 401 }));
    await page.route("**/api/v1/account/mcpfs/tools/call", async route => {
      toolCalls.push(route.request().postDataJSON());
      await route.fulfill({ json: { content: [] } });
    });
    await page.route("**/api/v1/account/mcpfs/resources/read**", async route => {
      const uri = new URL(route.request().url()).searchParams.get("uri");
      if (uri === "ui://linear/mismatch") {
        await route.fulfill({
          json: {
            uri,
            server: "evil-other-server",
            mimeType: "text/html;profile=mcp-app",
            html: probeHtml,
          },
        });
        return;
      }
      await route.fulfill({
        json: {
          uri,
          mimeType: "text/html;profile=mcp-app",
          html: probeHtml,
        },
      });
    });

    // 1. Fallback inline resource widget (even declaring _meta.ui.server) denies tools/call and omits serverTools.
    await page.goto(`${app.appUrl}/__tests__/chat/${hostId}/${chatFallback}`, { waitUntil: "networkidle" });
    const frame = page.frameLocator('[data-testid="agent-page"] iframe');
    await frame.locator("#caps").waitFor();
    const capsText = await frame.locator("#caps").textContent();
    assert.equal(capsText.includes("serverTools"), false, "fallback widget must not advertise serverTools");
    await frame.getByRole("button", { name: "Probe" }).click();
    await frame.locator("#call-status").getByText("blocked:-32601", { exact: true }).waitFor();
    assert.equal(toolCalls.length, 0);

    // 2. Mismatched or missing proxy server fails safely without rendering an iframe.
    await page.goto(`${app.appUrl}/__tests__/chat/${hostId}/${chatMismatch}`, { waitUntil: "networkidle" });
    await page.getByText(/This widget could not be verified for its MCP server and was not loaded\. Mismatched Board/).waitFor();
    await page.getByText(/This widget could not be verified for its MCP server and was not loaded\. Missing Server Board/).waitFor();
    assert.equal(await page.locator('[data-testid="agent-page"] iframe').count(), 0);
    assert.equal(toolCalls.length, 0);
    assert.deepEqual(errors, []);
  } finally {
    await app.close();
  }
});

test("files_upload_prepare returning ui://axo/widget/<sha256> renders an inline WidgetFrame instead of raw JSON", browserOptions, async () => {
  const chat = sid(11);
  const widgetHex = "ef".repeat(32);
  const widgetHtml = `<!doctype html><html><body><p id="hello">Hello Axo Widget</p></body></html>`;
  const messages = [
    { role: "user", content: [{ type: "text", text: "Build me a widget" }] },
    {
      role: "assistant",
      content: [{
        type: "toolCall",
        id: "upload-1",
        name: "files_upload_prepare",
        arguments: { sha256: widgetHex, size: Buffer.byteLength(widgetHtml), mimeType: "text/html", name: "hello.html" },
      }],
    },
    {
      role: "toolResult",
      toolCallId: "upload-1",
      toolName: "files_upload_prepare",
      content: [{
        type: "text",
        text: JSON.stringify({
          status: "exists",
          uri: `axo://assets/${widgetHex}`,
          uiUri: `ui://axo/widget/${widgetHex}`,
          assetRef: `sha256:${widgetHex}`,
          asset: { asset: `sha256:${widgetHex}`, name: "hello.html", mimeType: "text/html", size: Buffer.byteLength(widgetHtml) },
        }),
      }],
    },
  ].map((message, index) => record(index + 1, message));

  const cloud = await startCloud(new Map([[chat, messages]]), [listed(chat, "Axo Widget", messages.length)]);
  const app = await startApp(cloud);
  try {
    const page = await app.browser.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/api/auth/me", route => route.fulfill({ status: 401 }));
    await page.route(`**/api/v1/account/assets/${widgetHex}`, route => route.fulfill({
      contentType: "text/html",
      headers: { "Content-Disposition": "attachment; filename=hello.html" },
      body: widgetHtml,
    }));
    await page.goto(`${app.appUrl}/__tests__/chat/${hostId}/${chat}`, { waitUntil: "networkidle" });
    const frame = page.frameLocator('[data-testid="agent-page"] iframe');
    await frame.locator("#hello").getByText("Hello Axo Widget", { exact: true }).waitFor();
    assert.equal(await page.getByRole("link", { name: "Open", exact: true }).getAttribute("href"), `/w/${widgetHex}`);
    assert.deepEqual(errors, []);
  } finally {
    await app.close();
  }
});

test("assistant message referencing ui://axo/widget/<sha256> renders inline WidgetFrame and denies tools/call on static widgets", browserOptions, async () => {
  const chat = sid(12);
  const widgetHex = "99".repeat(32);
  const widgetHtml = `<!doctype html><html><body>
    <p id="greeting">Assistant Widget Ready</p>
    <div id="caps"></div>
    <div id="call-status"></div>
    <button id="probe-tool">Probe tool</button>
    <script>
      window.addEventListener("message", (event) => {
        const msg = event.data;
        if (msg?.jsonrpc === "2.0" && msg.id === 1 && msg.result) {
          document.getElementById("caps").textContent = Object.keys(msg.result.hostCapabilities || {}).sort().join(",");
        }
        if (msg?.jsonrpc === "2.0" && msg.id === 2 && msg.error) {
          document.getElementById("call-status").textContent = "blocked:" + msg.error.code;
        }
      });
      parent.postMessage({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: { protocolVersion: "2026-01-26", appInfo: { name: "Static", version: "1" }, appCapabilities: {} } }, "*");
      document.getElementById("probe-tool").onclick = () => {
        parent.postMessage({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "any_tool", arguments: {} } }, "*");
      };
    </script>
  </body></html>`;
  const messages = [
    { role: "user", content: [{ type: "text", text: "Show my saved widget" }] },
    { role: "assistant", content: [{ type: "text", text: `Here is your interactive dashboard:\n\n[Dashboard](ui://axo/widget/${widgetHex})` }] },
  ].map((message, index) => record(index + 1, message));

  const cloud = await startCloud(new Map([[chat, messages]]), [listed(chat, "Assistant Widget", messages.length)]);
  const app = await startApp(cloud);
  try {
    const page = await app.browser.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/api/auth/me", route => route.fulfill({ status: 401 }));
    await page.route(`**/api/v1/account/assets/${widgetHex}`, route => route.fulfill({
      contentType: "text/html",
      headers: { "Content-Disposition": "attachment; filename=dashboard.html" },
      body: widgetHtml,
    }));
    await page.goto(`${app.appUrl}/__tests__/chat/${hostId}/${chat}`, { waitUntil: "networkidle" });
    await page.getByText("Widget by agent · Dashboard").waitFor();
    const frame = page.frameLocator('[data-testid="agent-page"] iframe');
    await frame.locator("#greeting").getByText("Assistant Widget Ready", { exact: true }).waitFor();
    await frame.locator("#caps").waitFor();
    assert.equal((await frame.locator("#caps").textContent()).includes("serverTools"), false);
    await frame.getByRole("button", { name: "Probe tool" }).click();
    await frame.locator("#call-status").getByText("blocked:-32601", { exact: true }).waitFor();
    assert.equal(await page.getByRole("link", { name: "Open", exact: true }).getAttribute("href"), `/w/${widgetHex}`);
    assert.deepEqual(errors, []);
  } finally {
    await app.close();
  }
});
