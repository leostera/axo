import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { existsSync, realpathSync } from "node:fs";
import { once } from "node:events";
import { resolve } from "node:path";
import { test } from "node:test";
import react from "@vitejs/plugin-react";
import { chromium } from "playwright-core";
import { WebSocketServer } from "ws";
import { createServer as createViteServer } from "vite";
import { mockDictation } from "./dictation-fixture.mjs";

const hostId = "1e1e7f91-3d8f-4f97-8f71-4fc7d53313c6";
const hostGeneration = "f9c5761c-3b2d-42a8-bb19-9a8c0b8cf230";
const now = "2026-10-16T12:00:00.000Z";
const siteRoot = resolve(import.meta.dirname, "../../../sites/axo.leostera.dev");
const chromePath = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const clientHost = { hostId, hostGeneration, label: "Browser fixture Mac", hostKind: "macos", online: true, lastSeenAt: now };
/** A second Mac of the account's, with no chats yet. */
const studioHost = { hostId: "2e2e7f91-3d8f-4f97-8f71-4fc7d53313c7", hostGeneration: "a9c5761c-3b2d-42a8-bb19-9a8c0b8cf231", label: "Mac Studio", hostKind: "macos", model: { identifier: "Mac13,2", name: "Mac Studio" }, online: true, lastSeenAt: now };

/** A chat as the ClientDO lists it. */
function listed({ sessionId, status = "ready", head = 0, ...metadata }) {
  return {
    hostId, sessionId, epoch: head ? 1 : null, head, status,
    metadata: { name: null, emoji: null, folderName: null, hasAgent: true, createdAt: null, lastMessageAt: null, archived: false, ...metadata },
  };
}

function json(response, value, origin, status = 200) {
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json");
  response.setHeader("Cache-Control", "private, no-store");
  response.setHeader("Access-Control-Allow-Origin", origin ?? "http://127.0.0.1:5173");
  response.setHeader("Access-Control-Allow-Credentials", "true");
  response.setHeader("Vary", "Origin");
  response.end(JSON.stringify(value));
}

async function freePort() {
  const server = createNetServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolveClose, rejectClose) => server.close((error) => error ? rejectClose(error) : resolveClose()));
  return port;
}

function notify(socket, method, params) {
  socket.send(JSON.stringify({ jsonrpc: "2.0", method, params }));
}

/** A Session ID for fixture `n`. */
const sid = (n) => `${n.toString(16).padStart(8, "0")}-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

/** A line of Pi's session file, as the cloud holds it at `cursor`. */
function record(cursor, message) {
  const id = `entry-${cursor}`;
  const parentId = cursor > 1 ? `entry-${cursor - 1}` : null;
  // A client's receipt is a custom entry, as the Session's Pi writes it (RFD0024).
  // A prompt Pi could not take at once is in the log as queued until its receipt (RFD0033).
  const entry = message.receipt
    ? { type: "custom", id, parentId, timestamp: now, customType: "axo.command", data: { commandId: message.receipt } }
    : message.queued
      ? { type: "custom", id, parentId, timestamp: now, customType: "axo.command.queued", data: message.queued }
      : { type: "message", id, parentId, timestamp: now, message };
  return { cursor, id, format: "pi/3", hash: `sha256:${cursor.toString(16).padStart(64, "0")}`, line: JSON.stringify(entry) };
}

async function failWithContext(page, error, context) {
  throw new Error(`${error.message}\npage: ${context.pageErrors.join(" | ")}\ntext: ${await page.locator("body").innerText()}\nconsole: ${context.browserMessages.slice(-20).join(" | ")}\nmethods: ${context.methods.join(",")}`);
}

test("browser chats with Axo on a Mac: history, live replies, new chats, info, account and pairing", {
  skip: !existsSync(chromePath) && "Set CHROME_PATH to a Chrome/Chromium executable to run this browser acceptance test",
  // Many independent functional flows share this case. Keep operation deadlines
  // unchanged, but leave headroom beyond the observed near-60s cold headless run.
  timeout: 90_000,
}, async () => {
  const sessions = [listed({
    sessionId: sid(1),
    folderName: "browser-project",
    name: "Browser Agent",
    agent: "pi",
    emoji: "🦀",
    head: 4,
    pi: { model: { provider: "anthropic", id: "claude-opus-4-1", name: "Opus 4.1" }, thinkingLevel: "high" },
    // Active a minute ago: listed. The next chat has been quiet for weeks.
    lastMessageAt: Math.floor(Date.now() / 1000) - 60,
  }), listed({
    sessionId: sid(5),
    folderName: "browser-project",
    name: "Old idea",
    lastMessageAt: Math.floor(Date.now() / 1000) - 3 * 7 * 86_400,
  }), listed({
    sessionId: sid(4),
    folderName: "leo",
    name: "Plan the week",
    createdAt: Math.floor(Date.now() / 1000) - 2 * 3_600,
  }), listed({
    sessionId: sid(3),
    name: "Standalone Shell",
    hasAgent: false,
    status: null,
  })];
  // Each chat's records in the cloud.
  const transcripts = new Map([[sid(1), [
    record(1, { role: "user", content: [{ type: "text", text: "Review the latest changes." }] }),
    record(2, { role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "git status" } }] }),
    record(3, { role: "toolResult", toolCallId: "call-1", content: [{ type: "text", text: "On branch main" }] }),
    record(4, { role: "assistant", content: [{ type: "text", text: "I’ll take a **look**.\n\n## What changed\n\n- The relay now retries with `backoff`\n- History loads newest first\n  - a page at a time\n\n```swift\nlet delay = delays[min(attempt, delays.count - 1)]\n```\n\n| File | Lines |\n|---|---|\n| relay.rs | +42 |\n| peer.ts | -7 |" }] }),
  ]]]);
  const sockets = new Set();
  const methods = [];
  const prompts = [];
  const keys = [];
  const stops = [];
  /** Steers sent, held in the log until Pi takes them (RFD0033). */
  const steers = [];
  const restarts = [];
  const modelSets = [];
  const answers = [];
  let finishOnStop = null;
  let sessionCreateCount = 0;
  const forks = [];
  let forkDecision = { kind: "keep", agent: "pi" };
  let authenticated = false;
  let profile = { email: "fixture@example.test", name: null };
  let pairingRequestCount = 0;
  const tokenRequests = [];
  const macSignIns = [];
  let macPolls = 0;
  const clientRequests = [];
  const phoneSteps = [];
  const linkSteps = [];
  /** A ChatGPT device sign-in: polls so far, and whether the person has entered the code. */
  const device = { polls: 0, entered: false };
  // The account's apps (RFD0016), as the Worker lists them.
  const apps = [
    { kind: "host", name: "browser_fixture_mac", hostId, state: "online" },
    { kind: "thirdParty", name: "linear", url: "https://mcp.linear.app/mcp", state: "ready", tools: 23, icon: "https://linear.app/static/apple-touch-icon.png", syncedAt: now, lastError: null },
    { kind: "thirdParty", name: "notion", url: "https://mcp.notion.com/mcp", state: "needsSignIn", tools: 0, syncedAt: null, lastError: "the grant expired and cannot be renewed" },
    { kind: "app", name: "apps.gmail", title: "Gmail", provider: "Google", category: "communication", description: "Read, search, send and organize your mail, and manage Gmail's settings.", permissions: ["Read, search and download every message and attachment", "Send mail and replies, and write drafts", "Label, archive, trash and permanently delete mail"], state: "ready", accounts: [{ account: "ada@example.com", state: "ready", lastError: null }, { account: "grace@example.com", state: "needsSignIn", lastError: "Google refused to renew the grant" }], tools: ["get_profile", "search_messages"], lastError: null },
    { kind: "app", name: "apps.calendar", title: "Google Calendar", provider: "Google", category: "productivity", description: "See and manage your calendars and events.", permissions: ["See every calendar you can reach, and its events"], state: "needsSignIn", accounts: [], tools: ["list_events"], lastError: null },
    { kind: "app", name: "apps.drive", title: "Google Drive", provider: "Google", category: "files", description: "Find, read, upload, organize and share your files.", permissions: ["See and download every file in My Drive and shared drives"], state: "needsSignIn", accounts: [], tools: ["search_files"], lastError: null },
    { kind: "app", name: "apps.hetzner", title: "Hetzner", provider: "Hetzner", category: "developer", description: "Your Hetzner Cloud projects: servers, DNS, firewalls, volumes and storage boxes.", permissions: ["See the project's servers and their usage, and start, stop or restart them"],
      signIn: { kind: "token", helpUrl: "https://console.hetzner.com/projects", named: true, fields: [{ name: "token", label: "API token", help: "In Hetzner Console, open the project, then Security, API tokens, Generate API token.", secret: true }] },
      state: "needsSignIn", accounts: [], tools: ["list_servers", "request"], lastError: null },
    { kind: "app", name: "apps.chatgpt", title: "ChatGPT", provider: "OpenAI", category: "productivity", description: "Ask ChatGPT's models with your ChatGPT plan, signed in the way Codex is.", permissions: ["Ask ChatGPT's models, using your plan's limits"],
      signIn: { kind: "device" }, state: "needsSignIn", accounts: [], tools: ["respond", "request"], lastError: null },
    { kind: "app", name: "apps.onepassword", title: "1Password", provider: "1Password", category: "security", description: "Your passwords, keys and secure notes, from the 1Password app on your Mac.", permissions: ["Create, change and archive items"],
      signIn: { kind: "mac", setup: "On each Mac, install the 1Password command line, then turn on Integrate with 1Password CLI.", helpUrl: "https://developer.1password.com/docs/cli/reference" },
      state: "ready", accounts: [{ account: "browser_fixture_mac", state: "ready", lastError: null }], tools: ["get_item", "op"], lastError: null },
    { kind: "app", name: "apps.octopus", title: "Octopus Energy", provider: "Octopus Energy", category: "home", description: "Your Octopus Energy account: meters, half-hourly usage and tariff prices.", permissions: [],
      signIn: { kind: "token", helpUrl: "https://octopus.energy/dashboard/new/accounts/personal-details/api-access", named: false, fields: [{ name: "number", label: "Account number", help: "On your bills.", secret: false }, { name: "key", label: "API key", help: "Under API access.", secret: true }] },
      state: "needsSignIn", accounts: [], tools: ["get_account", "request"], lastError: null },
    { kind: "app", name: "apps.wise", title: "Wise", provider: "Wise", category: "finance", description: "Your Wise balances, transfers, recipients and exchange rates.", permissions: [],
      signIn: { kind: "token", helpUrl: "https://wise.com/settings/api-tokens", named: false, fields: [{ name: "token", label: "API token", help: "In Wise settings.", secret: true }] },
      state: "needsSignIn", accounts: [], tools: ["list_balances", "request"], lastError: null },
    { kind: "app", name: "apps.telegram", title: "Telegram", provider: "Telegram", category: "communication", description: "Your own Telegram account.", permissions: ["Send messages as you"],
      signIn: { kind: "phone", consoleUrl: "https://my.telegram.org/apps", clientHelp: "Create an app at my.telegram.org.", clientReady: false },
      state: "needsSignIn", accounts: [], tools: ["send_message"], lastError: null },
    { kind: "app", name: "apps.kraken", title: "Kraken", provider: "Kraken", category: "finance", description: "Your Kraken account.", permissions: [],
      signIn: { kind: "token", helpUrl: "https://pro.kraken.com/app/settings/api", named: true, fields: [{ name: "key", label: "API key", help: "In settings.", secret: true }, { name: "secret", label: "Private key", help: "Shown once.", secret: true }],
        mac: { title: "Sign in with Kraken", presets: [{ id: "read", label: "Read only", description: "See balances, orders and trades." }, { id: "trade", label: "Read and trade", description: "And place and cancel orders." }] } },
      state: "needsSignIn", accounts: [], tools: ["get_balance", "request"], lastError: null },
    { kind: "app", name: "apps.github", title: "GitHub", provider: "GitHub", category: "developer", description: "Your GitHub: repositories, issues, pull requests, code search and notifications.",
      permissions: ["See and change every repository you can reach", "See your notifications"],
      signIn: { kind: "oauth", client: { provider: "github", ready: false, consoleUrl: "https://github.com/settings/developers", redirectUri: "https://axo.leostera.dev/api/v1/connections/oauth/callback" } },
      state: "needsSignIn", accounts: [], tools: ["get_issue", "request"], lastError: null },
    { kind: "app", name: "apps.spotify", title: "Spotify", provider: "Spotify", category: "media", description: "Your Spotify: what is playing, playback on your devices, search, playlists, your library and what you listen to.",
      permissions: ["See what you are playing, on which device, and your queue", "Play, pause, skip, seek and change the volume on your devices"],
      signIn: { kind: "oauth", client: { provider: "spotify", ready: true, consoleUrl: "https://developer.spotify.com/dashboard", redirectUri: "https://axo.leostera.dev/api/v1/connections/oauth/callback" } },
      state: "ready", accounts: [{ account: "ada.l", state: "ready", lastError: null }], tools: ["get_playback", "request"], lastError: null },
    { kind: "app", name: "apps.withings", title: "Withings", provider: "Withings", category: "health", description: "Your Withings health data: weight and body composition, blood pressure, activity, workouts, sleep and ECGs.",
      permissions: ["See your body measures", "See your sleep, night by night"],
      signIn: { kind: "oauth", client: { provider: "withings", ready: false, consoleUrl: "https://developer.withings.com/dashboard/", redirectUri: "https://axo.leostera.dev/api/v1/connections/oauth/callback" } },
      state: "needsSignIn", accounts: [], tools: ["get_measures", "request"], lastError: null },
    { kind: "app", name: "apps.whatsapp", title: "WhatsApp", provider: "WhatsApp", category: "communication", description: "Read and search your WhatsApp chats, as a linked device of your account.",
      permissions: ["Read your chats", "Never sends messages or marks them as read"], signIn: { kind: "linked", helpUrl: "https://faq.whatsapp.com/378279804439436" },
      state: "needsSignIn", accounts: [], tools: ["get_me", "list_chats", "read_messages", "search"], lastError: null },
    { kind: "app", name: "apps.discord", title: "Discord", provider: "Discord", category: "communication", description: "A Discord bot of yours.", permissions: [],
      signIn: { kind: "token", helpUrl: "https://discord.com/developers/applications", named: false, fields: [{ name: "token", label: "Bot token", help: "In the portal.", secret: true }] },
      state: "needsSignIn", accounts: [], tools: ["send_message", "request"], lastError: null },
    { kind: "app", name: "apps.unifi", title: "UniFi", provider: "Ubiquiti", category: "home", description: "Your UniFi consoles.", permissions: [],
      signIn: { kind: "token", helpUrl: "https://unifi.ui.com/api", named: true, fields: [{ name: "key", label: "API key", help: "At unifi.ui.com.", secret: true }] },
      state: "needsSignIn", accounts: [], tools: ["list_hosts", "request"], lastError: null },
  ];
  const callLog = [
    { callId: "c-3", at: now, sessionId: sid(1), hostId, service: "apps.gmail", tool: "search_messages", targetHostId: null, durationMs: 210, outcome: "ok", error: null, input: { account: "ada@example.com", query: "is:unread" } },
    { callId: "c-2", at: now, sessionId: sid(1), hostId, service: "linear", tool: "list_issues", targetHostId: null, durationMs: 320, outcome: "ok", error: null, input: { team: "AXO" } },
    { callId: "c-1", at: now, sessionId: sid(1), hostId, service: "browser_fixture_mac", tool: "bash", targetHostId: hostId, durationMs: 41, outcome: "ok", error: null, input: { command: "git status", cwd: null, timeoutMs: 60000 } },
  ];
  const apiHttp = createHttpServer((request, response) => {
    const origin = request.headers.origin;
    const url = new URL(request.url, "http://127.0.0.1");
    if (request.method === "GET" && url.pathname === "/api/auth/me") {
      if (!authenticated) {
        json(response, { error: "Sign in required" }, origin, 401);
        return;
      }
      json(response, {
        authenticated: true,
        accountId: "6b0f0e0e-2c43-4b8e-9d0a-0d8f7b2b9c11",
        profile,
        expiresAt: now,
      }, origin);
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/v1/account/host-pairings") {
      pairingRequestCount++;
      json(response, { code: "B26A-NRKT", expiresAt: new Date(Date.now() + 600_000).toISOString() }, origin);
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/v1/account/apps") {
      json(response, { apps }, origin);
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/v1/account/apps/log/integrity") {
      json(response, { verified: true, events: callLog.length * 2, head: "ab".repeat(32), brokenAt: null, reason: null }, origin);
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/v1/account/apps/log") {
      const service = url.searchParams.get("service");
      json(response, { records: service ? callLog.filter((record) => record.service === service) : callLog }, origin);
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/v1/account/apps/apps.chatgpt/device") {
      json(response, { flow: "flow-1", state: "pending", userCode: "ABCD-1234", verificationUrl: "https://auth.openai.com/codex/device", intervalSeconds: 1, expiresAt: new Date(Date.now() + 900_000).toISOString() }, origin);
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/v1/account/apps/apps.chatgpt/device/poll") {
      device.polls++;
      if (!device.entered) {
        json(response, { state: "pending", userCode: "ABCD-1234", verificationUrl: "https://auth.openai.com/codex/device", intervalSeconds: 1, expiresAt: new Date(Date.now() + 900_000).toISOString() }, origin);
        return;
      }
      const chatgpt = apps.find((c) => c.name === "apps.chatgpt");
      chatgpt.accounts = [{ account: "ada@example.com", state: "ready", lastError: null }];
      chatgpt.state = "ready";
      json(response, { state: "done", account: "ada@example.com" }, origin);
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/v1/account/apps/apps.github/client") {
      // Setting up an OAuth app's client: sent once, and the secret never comes back.
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        clientRequests.push(JSON.parse(body));
        apps.find((c) => c.name === "apps.github").signIn.client.ready = true;
        json(response, { provider: "github" }, origin);
      });
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/v1/account/apps/apps.telegram/client") {
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        clientRequests.push(JSON.parse(body));
        apps.find((c) => c.name === "apps.telegram").signIn.clientReady = true;
        json(response, { provider: "telegram" }, origin);
      });
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/v1/account/apps/apps.telegram/phone-sign-in") {
      // Telegram's sign-in, a step at a time: the number, a code (wrong once), then the password.
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        const step = JSON.parse(body);
        phoneSteps.push(step);
        if (step.step === "start") return json(response, { state: "code", flow: "telegram-flow-0001", via: "app" }, origin);
        if (step.step === "code" && step.code !== "12345") return json(response, { state: "code", flow: step.flow, via: "app", error: "That code is not right." }, origin);
        if (step.step === "code") return json(response, { state: "password", flow: step.flow, hint: "pet" }, origin);
        apps.find((c) => c.name === "apps.telegram").accounts.push({ account: "@ada", state: "ready", lastError: null });
        json(response, { state: "done", account: "@ada" }, origin);
      });
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/v1/account/apps/apps.whatsapp/link") {
      // WhatsApp's linking: a QR code the phone approves at the first poll; a pairing code, cancelled.
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        const step = JSON.parse(body);
        linkSteps.push(step);
        if (step.step === "qr") return json(response, { state: "qr", flow: "whatsapp-flow-0001", qr: "2@fake-ref,fake-keys" }, origin);
        if (step.step === "code") return json(response, { state: "code", flow: "whatsapp-flow-0002", code: "ABCD-EFGH" }, origin);
        if (step.step === "cancel") return json(response, { state: "failed", error: "Cancelled." }, origin);
        if (step.flow === "whatsapp-flow-0002") return json(response, { state: "code", flow: step.flow, code: "ABCD-EFGH" }, origin);
        apps.find((c) => c.name === "apps.whatsapp").accounts.push({ account: "+447700900123", state: "ready", lastError: null });
        json(response, { state: "done", account: "+447700900123" }, origin);
      });
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/v1/account/apps/apps.github/sign-in") {
      json(response, { signInUrl: "/app/settings/apps/github?signedIn=apps.github" }, origin);
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/v1/account/apps/apps.kraken/mac-sign-in") {
      // Kraken's sign-in on a Mac: the page sends the Mac and the choice, then polls until it is done.
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        macSignIns.push(JSON.parse(body));
        json(response, { flow: "kraken-flow", state: "pending", mac: "browser_fixture_mac", expiresAt: now }, origin);
      });
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/v1/account/apps/apps.kraken/mac-sign-in/poll") {
      macPolls++;
      if (macPolls < 2) {
        json(response, { state: "pending", mac: "browser_fixture_mac", expiresAt: now }, origin);
        return;
      }
      const kraken = apps.find((c) => c.name === "apps.kraken");
      kraken.accounts.push({ account: "main", state: "ready", lastError: null });
      json(response, { state: "done", account: "main", expiresAt: now }, origin);
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/v1/account/apps/apps.hetzner/token") {
      // Adding a token app's account: Hetzner accepts only its own tokens, and the token is never sent back.
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        const { account, fields } = JSON.parse(body);
        tokenRequests.push({ account, fields });
        if (fields.token !== "hz-good-token") {
          json(response, { error: "Hetzner did not accept this token" }, origin, 400);
          return;
        }
        const hetzner = apps.find((c) => c.name === "apps.hetzner");
        hetzner.accounts.push({ account, state: "ready", lastError: null });
        hetzner.state = "ready";
        json(response, { name: "apps.hetzner", account }, origin);
      });
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/v1/account/apps") {
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        // As the Worker does: the name as typed is the title, its slug the name.
        const { name: title, url: serverUrl } = JSON.parse(body);
        const name = title.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
        const app = { kind: "thirdParty", name, title: name === title ? null : title, url: serverUrl, state: "ready", tools: 3, syncedAt: now, lastError: null };
        apps.push(app);
        json(response, { app, signInUrl: null }, origin);
      });
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/auth/logout") {
      // The Worker forgetting this browser's sign-in.
      authenticated = false;
      response.statusCode = 204;
      response.end();
      return;
    }
    response.statusCode = 404;
    response.end("not found");
  });
  const websocketServer = new WebSocketServer({ noServer: true, maxPayload: 65_536 });
  apiHttp.on("upgrade", (request, socket, head) => {
    const url = new URL(request.url, "http://127.0.0.1");
    if (url.pathname !== "/api/v1/account/client" || !/^[A-Za-z0-9_-]{8,64}$/.test(url.searchParams.get("clientId") ?? "")) {
      socket.destroy();
      return;
    }
    websocketServer.handleUpgrade(request, socket, head, (websocket) => {
      websocketServer.emit("connection", websocket, request);
    });
  });
  websocketServer.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    /** Writes a line of a chat, as Pi would, and sends it to the client. */
    const write = (sessionId, message) => {
      const lines = transcripts.get(sessionId) ?? [];
      const next = record(lines.length + 1, message);
      transcripts.set(sessionId, [...lines, next]);
      notify(socket, "axo.client.session.records", { sessionId, epoch: 1, records: [next], cursor: next.cursor });
    };
    const status = (sessionId, value) => {
      const index = sessions.findIndex((session) => session.sessionId === sessionId);
      sessions[index] = { ...sessions[index], status: value };
      notify(socket, "axo.client.sessions", { hostId, sessions: [sessions[index]] });
    };
    socket.on("message", (raw) => {
      const call = JSON.parse(raw.toString());
      if (!call.method || call.method === "axo.client.session.ack" || call.method === "axo.client.session.close") return;
      const reply = (result) => socket.send(JSON.stringify({ jsonrpc: "2.0", id: call.id, result }));
      if (call.method === "axo.client.host.rename") {
        methods.push(call.method);
        const label = call.params.name.trim() || "Mac Studio";
        if (call.params.hostId === studioHost.hostId) studioHost.label = label;
        reply({ label });
        return;
      }
      // This cloud speaks protocol 2, as one before RFD0032 does: the app falls back to it.
      if (call.method === "axo.client.hello" && call.params.protocolVersion !== 2) {
        socket.send(JSON.stringify({ jsonrpc: "2.0", id: call.id, error: { code: -32602, message: "Invalid params" } }));
        return;
      }
      if (call.method === "axo.client.hello" || call.method === "axo.client.refresh") {
        methods.push(call.method);
        reply({ hosts: [clientHost, studioHost], sessions });
        return;
      }
      if (call.method === "axo.client.assistant" && call.params.op === "get") {
        reply({ session: null, claimed: false });
        return;
      }
      if (call.method === "axo.client.session.context") {
        reply({ current: { role: "none", revision: 0 }, supplied: null });
        return;
      }
      if (call.method === "axo.client.session.open") {
        methods.push(call.method);
        const lines = transcripts.get(call.params.sessionId) ?? [];
        const records = call.params.have ? lines.filter((line) => line.cursor > call.params.have.cursor) : lines.slice(-call.params.window.last);
        reply({ epoch: lines.length ? 1 : null, records, cursor: lines.length, older: null, progress: [] });
        return;
      }
      if (call.method === "axo.elicitation.resolve") {
        methods.push(call.method);
        answers.push(call.params);
        reply({ resolved: true });
        setTimeout(() => notify(socket, "axo.elicitation.resolved", { hostId, id: call.params.elicitationId, sessionId: sid(1), action: call.params.action }), 50);
        return;
      }
      if (call.method !== "axo.client.command") {
        socket.send(JSON.stringify({ jsonrpc: "2.0", id: call.id, error: { code: -32601, message: "unknown method" } }));
        return;
      }
      const { method, params } = call.params;
      methods.push(method);
      if (method === "axo.remote.session.fork.plan") {
        reply({ sourceAgent: "pi", historyFormat: "pi/3", decision: forkDecision });
      } else if (method === "axo.remote.session.fork") {
        forks.push(call.params);
        if (!params.folder) {
          socket.send(JSON.stringify({ jsonrpc: "2.0", id: call.id, error: { code: -32000, message: "Choose a destination folder" } }));
          return;
        }
        const createdAt = Math.floor(Date.now() / 1000);
        const child = { ...listed({ sessionId: sid(8), folderName: "copy", name: "Forked chat", agent: "pi", createdAt, head: params.head }), hostId: studioHost.hostId };
        sessions.push(child);
        transcripts.set(child.sessionId, transcripts.get(params.sessionId).slice(0, params.head));
        reply({ session: { hostId: child.hostId, sessionId: child.sessionId, name: child.metadata.name, folderName: child.metadata.folderName,
          createdAt, hasAgent: true, status: child.status, shells: [], layout: null, updatedAt: new Date().toISOString() } });
      } else if (method === "axo.remote.session.create") {
        sessionCreateCount++;
        assert.equal(params.like, undefined, "a new chat starts in the Mac's home folder");
        const createdAt = Math.floor(Date.now() / 1000);
        const created = listed({ sessionId: sid(2), folderName: "leo", name: "Session 2", status: "starting", createdAt });
        sessions.push(created);
        reply({ session: { hostId, sessionId: sid(2), folderName: "leo", name: "Session 2", status: "starting", createdAt, hasAgent: true, shells: [], layout: null, updatedAt: new Date().toISOString() } });
        setTimeout(() => notify(socket, "axo.client.sessions", { hostId, sessions: [created] }), 10);
      } else if (method === "axo.remote.session.prompt" && params.delivery === "steer") {
        // Pi is busy elsewhere in this fixture: the steer waits in the log, and a restart delivers it.
        steers.push({ sessionId: params.sessionId, text: params.text, commandId: params.commandId });
        write(params.sessionId, { queued: { commandId: params.commandId, delivery: "steer", text: params.text, attachments: [] } });
        reply({ accepted: true });
      } else if (method === "axo.remote.session.commands") {
        reply({ commands: [
          { name: "review", description: "Review the diff", source: "prompt" },
          { name: "axo-share", description: "Share this conversation", source: "extension" },
          { name: "hivemind", description: "Search the team's memory", source: "skill" },
        ] });
      } else if (method === "axo.remote.agents.list") {
        reply({ agents: ["pi", "codex"] });
      } else if (method === "axo.remote.session.models") {
        reply({ models: [
          { provider: "anthropic", id: "claude-opus-4-1", name: "Opus 4.1", thinkingLevels: ["off", "low", "medium", "high"] },
          { provider: "openai", id: "gpt-5", name: "GPT-5", thinkingLevels: ["minimal", "low", "medium", "high"] },
        ] });
      } else if (method === "axo.remote.session.model.set") {
        modelSets.push(params);
        const index = sessions.findIndex((session) => session.sessionId === params.sessionId);
        const pi = sessions[index].metadata.pi;
        const model = params.model ? { ...params.model, name: params.model.id === "gpt-5" ? "GPT-5" : "Opus 4.1" } : pi.model;
        sessions[index] = { ...sessions[index], metadata: { ...sessions[index].metadata, pi: { model, thinkingLevel: params.thinkingLevel ?? pi.thinkingLevel } } };
        reply({ saved: true });
        setTimeout(() => notify(socket, "axo.client.sessions", { hostId, sessions: [sessions[index]] }), 20);
      } else if (method === "axo.remote.session.restart") {
        restarts.push(params.sessionId);
        reply({ restarted: true });
        const sessionId = params.sessionId;
        setTimeout(() => status(sessionId, "starting"), 50);
        setTimeout(() => {
          // Pi comes back and takes what waited for it, once.
          for (const steer of steers.filter((candidate) => candidate.sessionId === sessionId)) {
            write(sessionId, { receipt: steer.commandId });
            write(sessionId, { role: "user", content: [{ type: "text", text: steer.text }] });
            write(sessionId, { role: "assistant", timestamp: Date.now(), content: [{ type: "text", text: `Done with: ${steer.text}` }] });
          }
          status(sessionId, "ready");
        }, 1_200);
      } else if (method === "axo.remote.session.prompt") {
        prompts.push({ sessionId: params.sessionId, text: params.text });
        reply({ accepted: true });
        // Pi records the message, works, and answers: word by word, then whole.
        const sessionId = params.sessionId;
        // Pi stamps the reply when it starts; its progress and its record carry the stamp.
        const replyAt = Date.now();
        setTimeout(() => {
          write(sessionId, { receipt: params.commandId });
          write(sessionId, { role: "user", content: [{ type: "text", text: params.text }] });
          status(sessionId, "working");
          notify(socket, "axo.client.session.progress", { sessionId, slot: "message", snapshot: { message: { role: "assistant", content: [{ type: "text", text: "Wor" }] } } });
        }, 30);
        setTimeout(() => {
          notify(socket, "axo.client.session.progress", { sessionId, slot: "message", snapshot: { message: { role: "assistant", timestamp: replyAt, content: [{ type: "text", text: "Working on it now" }] } } });
        }, 200);
        let finished = false;
        const finish = () => {
          if (finished) return;
          finished = true;
          write(sessionId, { role: "assistant", timestamp: replyAt, content: [{ type: "text", text: `Done with: ${params.text}` }] });
          notify(socket, "axo.client.session.progress", { sessionId, slot: "message", snapshot: null });
          status(sessionId, "ready");
        };
        // "Ship it" works until it is stopped, however slowly the page gets there.
        if (params.text === "Ship it") {
          finishOnStop = () => setTimeout(finish, 300);
          setTimeout(finish, 20_000);
        } else setTimeout(finish, 400);
      } else if (method === "axo.remote.session.key") {
        keys.push(params.key);
        reply({ accepted: true });
      } else if (method === "axo.remote.session.stop") {
        stops.push(params.turnId);
        reply({ stopped: true });
        finishOnStop?.();
        finishOnStop = null;
      } else {
        socket.send(JSON.stringify({ jsonrpc: "2.0", id: call.id, error: { code: -32601, message: "unknown method" } }));
      }
    });
  });

  let vite;
  let browser;
  try {
    apiHttp.listen(0, "127.0.0.1");
    await once(apiHttp, "listening");
    const apiPort = apiHttp.address().port;
    const appPort = await freePort();
    const appUrl = `http://127.0.0.1:${appPort}`;
    vite = await createViteServer({
      configFile: false,
      root: siteRoot,
      define: {
        "import.meta.env.VITE_AXO_API_BASE_URL": JSON.stringify(appUrl),
        __AXO_WEB_BUILD__: JSON.stringify("test"),
      },
      plugins: [react()],
      // The web app from its sources, as a workspace link gives it, even where it is an installed
      // package (Bazel's node_modules): Vite only converts the CommonJS imports of sources.
      resolve: { dedupe: ["react", "react-dom"], alias: { "@axo/web-app": resolve(import.meta.dirname, "../src/main.tsx") } },
      server: {
        host: "127.0.0.1",
        port: appPort,
        strictPort: true,
        // The repository, where it is and where its files really are (Bazel links them from its output tree).
        fs: { allow: [resolve(siteRoot, "../.."), resolve(realpathSync(resolve(siteRoot, "index.html")), "../../..")] },
        proxy: {
          "/api": { target: `http://127.0.0.1:${apiPort}`, changeOrigin: true, ws: true },
        },
      },
      logLevel: "error",
    });
    await vite.listen();
    browser = await chromium.launch({
      executablePath: chromePath,
      headless: true,
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
    });
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    // A server's icon, from its own site: here, a stand-in.
    await page.route("https://linear.app/static/apple-touch-icon.png", (route) => route.fulfill({
      contentType: "image/svg+xml",
      body: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" rx="22" fill="#5e6ad2"/><path d="M22 60l18 18M22 44l34 34M28 30l42 42M40 22l38 38" stroke="#fff" stroke-width="7" stroke-linecap="round"/></svg>`,
    }));
    const context = { pageErrors: [], browserMessages: [], methods };
    page.on("pageerror", (error) => context.pageErrors.push(error.message));
    page.on("console", (message) => context.browserMessages.push(`${message.type()}: ${message.text()}`));
    // AXO_WEB_SHOTS=<dir> keeps a picture of each step, to compare with the phone's.
    const shot = async (name) => {
      console.log(`browser acceptance stage: ${name}`);
      if (process.env.AXO_WEB_SHOTS) await page.screenshot({ path: resolve(process.env.AXO_WEB_SHOTS, `web-${name}.png`) });
    };
    const expect = (locator) => locator.waitFor({ timeout: 10_000 }).catch((error) => failWithContext(page, error, context));

    await page.goto(`${appUrl}/`, { waitUntil: "networkidle" });
    // The landing page is Axo and a way in.
    await expect(page.getByRole("img", { name: "Axo" }));
    assert.ok((await page.getByRole("link", { name: "Continue with Cloudflare" }).getAttribute("href"))
      .endsWith("/api/auth/cloudflare/start"), "the landing page starts the Worker's Cloudflare sign-in");

    await page.addInitScript(mockDictation, { text: "and check the logs", needsDownload: true });
    await page.goto(`${appUrl}/__tests__/chat`, { waitUntil: "networkidle" });
    const chats = page.getByRole("navigation", { name: "Chats" });
    // One recent-first list. A bare terminal session is not a chat.
    assert.equal(await chats.getByRole("button", { name: "Apps", exact: true }).count(), 0, "no Apps action without an apps API");
    const recent = chats.locator(".chat-list");
    const group = (name) => chats.getByRole("region", { name });
    await expect(recent.getByRole("button", { name: /^Old idea/ }));
    assert.equal(await group("Active").count(), 0);
    assert.equal(await group("Earlier").count(), 0);
    assert.deepEqual(await group("Sessions").locator(".chat-row-name").allTextContents(), ["Browser Agent", "Plan the week", "Old idea"]);
    assert.deepEqual(await recent.locator(".chat-row-age").allTextContents(), ["1m", "2h", "3w"]);
    // Pinning puts a chat on top, from its pin under the pointer or from its menu, and the pin is kept.
    await recent.getByRole("button", { name: /^Old idea/ }).hover();
    await recent.getByRole("button", { name: "Pin Old idea" }).click();
    await page.mouse.move(0, 0);
    assert.deepEqual(await group("Pinned").locator(".chat-row-name").allTextContents(), ["Old idea"]);
    await recent.getByRole("button", { name: /^Plan the week/ }).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Pin to the top" }).click();
    await page.mouse.move(0, 0);
    assert.deepEqual(await group("Pinned").locator(".chat-row-name").allTextContents(), ["Old idea", "Plan the week"], "in the order pinned");
    assert.deepEqual(await group("Sessions").locator(".chat-row-name").allTextContents(), ["Browser Agent"]);
    await shot("pinned-chats");
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("sidebar.pinnedSessions.v1")).length), 2);
    await recent.getByRole("button", { name: /^Plan the week/ }).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Unpin" }).click();
    await recent.getByRole("button", { name: "Unpin Old idea" }).click();
    await page.mouse.move(0, 0);
    assert.equal(await group("Pinned").count(), 0);
    assert.deepEqual(await group("Sessions").locator(".chat-row-name").allTextContents(), ["Browser Agent", "Plan the week", "Old idea"]);
    assert.equal(await page.getByText("Standalone Shell").count(), 0);
    assert.equal(await chats.getByRole("button", { name: "browser-project", exact: true }).count(), 0, "no folder tree");
    await shot("recent-chats");
    // Nothing is opened on its own: a new chat waits for its first message.
    await expect(page.getByRole("heading", { name: "New chat", exact: true }));
    await expect(page.getByText("What are we working on?"));
    assert.equal(new URL(page.url()).pathname, "/__tests__/chat");
    await shot("new-chat");

    // Even with two Macs, rows have one leading session icon, a title and one activity slot.
    for (const row of await recent.locator(".chat-row").all()) {
      assert.deepEqual(await row.evaluate(el => Array.from(el.children, child => child.classList[0])),
        ["session-icon", "chat-row-name", "chat-row-marker"]);
    }
    // A new chat selects its destination on the shelf above the message card.
    const composer = page.locator(".conversation-footer .composer");
    const destination = page.locator(".new-session-shelf");
    await page.getByLabel("Message").fill("Check the disk");
    await destination.getByRole("button", { name: "Host: Browser fixture Mac" }).click();
    const startOn = page.getByRole("menu", { name: "Start on" });
    await shot("new-chat-host-menu");
    await startOn.getByRole("menuitemradio", { name: /Mac Studio/ }).click();
    await expect(destination.getByRole("button", { name: "Host: Mac Studio" }));
    assert.equal(await page.getByLabel("Message").inputValue(), "Check the disk", "what is typed comes along");
    await destination.getByRole("button", { name: "Host: Mac Studio" }).click();
    await startOn.getByRole("menuitemradio", { name: /Browser fixture Mac/ }).click();
    await expect(destination.getByRole("button", { name: "Host: Browser fixture Mac" }));
    await page.getByLabel("Message").fill("");

    // A chat's history: words, Markdown and the tools Pi used.
    await chats.getByRole("button", { name: /^Browser Agent/ }).click();
    await expect(page.getByRole("heading", { name: "Browser Agent", exact: true }));
    await expect(page.getByText("Review the latest changes.", { exact: true }));
    await expect(page.locator("strong", { hasText: "look" }));
    const tool = page.getByTestId("tool-card");
    await expect(tool.getByText("git status", { exact: true }));
    await expect(tool.getByLabel("Completed"));
    // Output stays folded until asked for.
    assert.equal(await tool.getByText("On branch main").count(), 0);
    await tool.getByRole("button", { name: /^Ran command git status/ }).click();
    await expect(tool.getByLabel("Input").getByText("$ git status"));
    await expect(tool.getByText("On branch main"));
    await shot("history");

    // The host picker asks about a fork (not a move), and a missing folder needs another confirmation.
    const parentPath = new URL(page.url()).pathname;
    const parentDraft = page.getByLabel("Message", { exact: true });
    await parentDraft.fill("Unsent on the parent");
    const chooseStudio = async () => {
      await composer.getByRole("button", { name: "Host: Browser fixture Mac" }).click();
      await page.getByRole("menu", { name: "Fork to" }).getByRole("menuitemradio", { name: /Mac Studio/ }).click();
    };
    const forkDialog = page.getByRole("dialog", { name: "Do you want to fork this session to Mac Studio?" });
    await chooseStudio();
    await expect(forkDialog.getByText(/Project files are not copied/));
    await expect(forkDialog.getByText("Continue with Pi."));
    await forkDialog.getByRole("button", { name: "Cancel" }).click();
    assert.equal(forks.length, 0);
    assert.equal(await parentDraft.inputValue(), "Unsent on the parent");
    forkDecision = { kind: "unavailable" };
    await chooseStudio();
    await expect(forkDialog.getByText(/No compatible coding agent/));
    assert.equal(await forkDialog.getByRole("button", { name: "Fork session" }).count(), 0);
    await forkDialog.getByRole("button", { name: "Cancel" }).click();
    forkDecision = { kind: "choose", agents: ["codex"] };
    await chooseStudio();
    const agentChoice = forkDialog.getByLabel("Choose a coding agent on Mac Studio");
    await expect(agentChoice);
    assert.equal(await forkDialog.getByRole("button", { name: "Fork session" }).isDisabled(), true);
    await agentChoice.selectOption("codex");
    await forkDialog.getByRole("button", { name: "Fork session" }).click();
    await expect(forkDialog.getByRole("alert").getByText("Choose a destination folder"));
    assert.equal(new URL(page.url()).pathname, parentPath);
    await forkDialog.getByLabel("Destination folder on Mac Studio").fill("/projects/copy");
    assert.equal(forks.length, 1);
    await forkDialog.getByRole("button", { name: "Fork session" }).click();
    await expect(page.getByRole("heading", { name: "Forked chat" }));
    await expect(page.getByText("Review the latest changes.", { exact: true }));
    assert.equal(new URL(page.url()).pathname, `/__tests__/chat/${studioHost.hostId}/${sid(8)}`);
    assert.deepEqual(forks.map(({ hostId, params }) => [hostId, params.sourceHostId, params.sessionId, params.epoch, params.head, params.folder, params.agent]), [
      [studioHost.hostId, hostId, sid(1), 1, 4, undefined, "codex"],
      [studioHost.hostId, hostId, sid(1), 1, 4, "/projects/copy", "codex"],
    ]);
    await chats.getByRole("button", { name: /^Browser Agent/ }).click();
    assert.equal(await parentDraft.inputValue(), "Unsent on the parent");
    await parentDraft.fill("");

    // The open chat is in the URL: a reload opens it again, and Back goes to where it was before.
    assert.equal(new URL(page.url()).pathname, `/__tests__/chat/${hostId}/${sid(1)}`);
    await page.reload({ waitUntil: "networkidle" });
    await expect(page.getByRole("heading", { name: "Browser Agent", exact: true }));
    await expect(page.getByText("Review the latest changes.", { exact: true }));
    await chats.getByRole("button", { name: /^Plan the week/ }).click();
    await expect(page.getByRole("heading", { name: "Plan the week", exact: true }));
    assert.equal(new URL(page.url()).pathname, `/__tests__/chat/${hostId}/${sid(4)}`);
    await page.goBack();
    await expect(page.getByRole("heading", { name: "Browser Agent", exact: true }));
    assert.equal(new URL(page.url()).pathname, `/__tests__/chat/${hostId}/${sid(1)}`);
    // A chat that is gone opens a new one, and so does an old integer Session URL.
    for (const gone of [sid(99), "1"]) {
      await page.goto(`${appUrl}/__tests__/chat/${hostId}/${gone}`, { waitUntil: "networkidle" });
      await expect(page.getByRole("heading", { name: "New chat", exact: true }));
      await page.waitForFunction(() => location.pathname === "/__tests__/chat", null, { timeout: 5_000 });
    }
    await chats.getByRole("button", { name: /^Browser Agent/ }).click();
    await expect(page.getByRole("heading", { name: "Browser Agent", exact: true }));

    // Sending: the message shows at once, then Pi's reply as it is written and once it is whole.
    const box = page.getByRole("textbox", { name: "Message" });
    await page.waitForFunction(() => !document.querySelector("textarea[aria-label='Message']")?.disabled, null, { timeout: 10_000 });
    // Pasting puts plain words where the caret is.
    await box.fill("Ship ");
    await box.evaluate((field) => {
      const data = new DataTransfer();
      data.setData("text/plain", "it\r\nnow");
      data.setData("text/html", "<b>it</b>");
      field.setSelectionRange(5, 5);
      field.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    });
    assert.equal(await box.inputValue(), "Ship it\nnow");
    // Too long for the Mac: said so, and not sent.
    await box.fill("x".repeat(16_001));
    await expect(page.getByText("Too long to send", { exact: false }));
    assert.equal(await page.getByRole("button", { name: "Send" }).isDisabled(), true);
    // The box's +: Photos and Files (no camera to point on a desktop; Plugins once the account's
    // apps are reachable, which this fixture leaves out), by keyboard too.
    await box.fill("");
    const add = page.getByRole("button", { name: "Add photos, files and more" });
    await add.click();
    const addMenu = page.getByRole("menu", { name: "Add" });
    assert.deepEqual(await addMenu.getByRole("menuitem").allTextContents(), ["Photos", "Files"]);
    assert.equal(await addMenu.getByRole("menuitem", { name: "Photos" }).evaluate(item => item === document.activeElement), true, "focus starts on the first");
    await page.keyboard.press("ArrowDown");
    assert.equal(await addMenu.getByRole("menuitem", { name: "Files" }).evaluate(item => item === document.activeElement), true);
    await shot("composer-add-menu");
    await page.keyboard.press("Escape");
    assert.equal(await addMenu.count(), 0);
    assert.equal(await add.evaluate(button => button === document.activeElement), true, "back on the +");
    await add.click();
    const chooser = page.waitForEvent("filechooser");
    await addMenu.getByRole("menuitem", { name: "Files" }).click();
    assert.equal((await chooser).isMultiple(), true, "Files picks files");
    // Dictation prepares before opening the microphone; Stop puts the transcript in the draft.
    await box.fill("");
    await page.getByRole("button", { name: "Talk" }).click();
    const listening = page.getByRole("group", { name: "Listening" });
    await expect(page.getByText(/Your audio stays in this browser/));
    assert.equal(await listening.count(), 0);
    await page.getByRole("button", { name: "Download" }).click();
    await expect(listening.getByText("Listening on this device…"));
    await shot("voice-listening");
    await listening.getByRole("button", { name: "Stop" }).click();
    await page.waitForFunction(() => document.querySelector("textarea[aria-label='Message']")?.value === "and check the logs", null, { timeout: 5_000 });
    assert.equal(await page.getByRole("button", { name: "Talk" }).count(), 1, "voice stays next to Send");
    assert.equal(await page.getByRole("button", { name: "Send" }).isDisabled(), false);
    // Cancellation during inference and inference failure leave the typed draft alone.
    await box.fill("Keep this draft");
    await page.evaluate(() => { window.dictationFixture.hold = true; });
    await page.getByRole("button", { name: "Talk" }).click();
    await listening.getByRole("button", { name: "Send" }).click();
    await page.waitForFunction(() => window.dictationFixture.inferences === 2);
    await listening.getByRole("button", { name: "Cancel" }).click();
    assert.equal(await box.inputValue(), "Keep this draft");
    await page.evaluate(() => {
      window.dictationFixture.hold = false;
      window.dictationFixture.failure = "Dictation failed (fixture).";
    });
    await page.getByRole("button", { name: "Talk" }).click();
    await listening.getByRole("button", { name: "Send" }).click();
    await expect(page.getByText("Dictation failed (fixture)."));
    assert.equal(await box.inputValue(), "Keep this draft");
    assert.equal(prompts.length, 0);
    await page.getByRole("button", { name: "Dismiss" }).click();
    await page.evaluate(() => { window.dictationFixture.failure = null; });
    // Shift-Enter starts a new line rather than sending.
    await box.fill("first line");
    await box.press("Shift+Enter");
    await box.pressSequentially("second line");
    assert.equal(await box.inputValue(), "first line\nsecond line");
    assert.equal(prompts.length, 0, "Shift-Enter sends nothing");
    // On a touch screen Return is how a new line goes in; Send sends.
    await page.evaluate(() => {
      const matchMedia = window.matchMedia.bind(window);
      window.realMatchMedia = window.matchMedia;
      window.matchMedia = query => {
        const list = matchMedia(query);
        return query === "(pointer: coarse)" ? Object.create(list, { matches: { value: true } }) : list;
      };
    });
    await box.fill("on the phone");
    await box.press("Enter");
    assert.equal(await box.inputValue(), "on the phone\n");
    assert.equal(prompts.length, 0, "Return on a touch screen sends nothing");
    await page.evaluate(() => { window.matchMedia = window.realMatchMedia; });
    await box.fill("Ship it");
    await box.press("Enter");
    // While Axo works it says so under the last message, with a way to stop it that asks first.
    const activity = page.getByTestId("agent-activity");
    await expect(activity.getByText("Thinking…"));
    // The reply being written comes in a word at a time, its words fading in; history just appears.
    await expect(page.locator(".word-in", { hasText: "now" }));
    assert.equal(await page.locator(".message:not(.message-enter) .markdown .word-in").count(), 4, "only the live reply's words fade in");
    // Once recorded, the reply carries on as the same message on screen: it is not shown again.
    const writing = await page.locator(".assistant-message", { hasText: "Working on it now" }).elementHandle();
    await shot("working");
    // The x stops at once: no question first.
    await activity.getByRole("button", { name: "Stop the reply" }).click();
    await expect(activity.getByText("Stopping…"));
    assert.equal(await page.getByRole("alertdialog").count(), 0, "a stop does not ask");
    assert.equal(stops.length, 1, "the stop names the turn the chat shows running");
    assert.match(stops[0], /^entry-\d+$/);
    assert.deepEqual(keys, [], "a stop is not a key press");
    await expect(page.getByText("Done with: Ship it", { exact: true }));
    assert.ok(await writing.evaluate(element => element.isConnected && element.textContent.includes("Done with: Ship it")), "the recorded reply is the one that was being written");
    assert.deepEqual(prompts[0], { sessionId: sid(1), text: "Ship it" });
    assert.equal(await page.getByTestId("pending-prompt").count(), 0, "the agent's record of the message retires the pending one");
    assert.equal(await box.inputValue(), "");

    // `/` lists what this chat's Pi runs, narrows as it is typed, and Enter puts the command in the box (RFD0033).
    await box.fill("/");
    const slash = page.getByRole("listbox", { name: "Commands" });
    await expect(slash.getByRole("option", { name: /\/review/ }));
    assert.deepEqual(await slash.locator(".slash-name").allTextContents(), ["/review", "/axo-share", "/hivemind"]);
    await shot("composer-slash");
    await box.pressSequentially("sh");
    assert.deepEqual(await slash.locator(".slash-name").allTextContents(), ["/axo-share"]);
    await box.press("Enter");
    assert.equal(await box.inputValue(), "/axo-share ", "Enter picks; it does not send");
    assert.equal(await slash.count(), 0, "arguments close the list");
    await box.fill("/");
    await expect(slash.getByRole("option").first());
    await box.press("ArrowDown");
    assert.equal(await slash.getByRole("option", { name: /\/axo-share/ }).getAttribute("aria-selected"), "true");
    await box.press("Escape");
    assert.equal(await slash.count(), 0, "Escape closes it");
    assert.equal(await box.inputValue(), "/");

    // Holding Send offers how a working agent takes the message: Steer waits in the log, shown as Steering.
    await box.fill("use bun");
    // Holding Send opens the menu: letting go sends nothing, and the box keeps the focus.
    const sendButton = page.getByRole("button", { name: "Send" });
    const sendBox = await sendButton.boundingBox();
    await page.mouse.move(sendBox.x + sendBox.width / 2, sendBox.y + sendBox.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(600);
    await page.mouse.up();
    const sendAs = page.getByRole("menu", { name: "Send as" });
    await expect(sendAs);
    assert.equal(steers.length + prompts.length, 1, "holding sends nothing");
    assert.equal(await box.inputValue(), "use bun");
    await page.keyboard.press("Escape");
    assert.equal(await sendAs.count(), 0);
    await sendButton.click({ button: "right" });
    assert.deepEqual(await sendAs.getByRole("menuitem").evaluateAll(items => items.map(item => item.querySelector(".send-menu-text").firstChild.textContent)), ["Steer", "Follow up"]);
    assert.deepEqual(await sendAs.getByRole("menuitem").evaluateAll(items => items.map(item => item.querySelector("svg[data-icon]")?.getAttribute("data-icon"))), ["steer", "queued"]);
    await shot("composer-send-as");
    await sendAs.getByRole("menuitem", { name: /Steer/ }).click();
    await expect(page.getByTestId("pending-prompt").getByText("Steering · read at the agent's next step"));
    assert.deepEqual(steers.map(({ text }) => text), ["use bun"]);
    assert.equal(prompts.length, 1, "a steer is not also a follow-up");
    // Reloaded, it is still there: from the log alone.
    await page.reload({ waitUntil: "networkidle" });
    await expect(page.getByTestId("pending-prompt").getByText("Steering · read at the agent's next step"));
    assert.equal(await page.getByTestId("pending-prompt").count(), 1);

    // The model and thinking level, beside Send: picking either asks Pi, and the box names what Pi then says it runs.
    const model = page.getByRole("button", { name: "Thinking: High" });
    await model.click();
    const modelMenu = page.locator(".model-menu[role=dialog]");
    await expect(modelMenu.getByRole("radiogroup", { name: "Thinking level" }));
    await shot("composer-model-menu");
    assert.equal(await modelMenu.getByRole("combobox").count(), 0);
    await page.getByRole("button", { name: /^Model:/ }).click();
    await expect(modelMenu.getByRole("option", { name: /GPT-5/ }));
    assert.equal(await modelMenu.getByRole("option", { name: /Opus 4.1/ }).getAttribute("aria-selected"), "true");
    assert.deepEqual(await modelMenu.locator(".menu-section").allTextContents(), ["anthropic", "openai"]);
    await modelMenu.getByRole("option", { name: /GPT-5/ }).click();
    await expect(page.getByRole("button", { name: "Model: GPT-5" }));
    await page.getByRole("button", { name: /^Thinking:/ }).click();
    await modelMenu.getByText("Low", { exact: true }).click();
    await expect(page.getByRole("button", { name: "Thinking: Low" }));
    assert.deepEqual(modelSets.map(({ model, thinkingLevel }) => [model?.id, thinkingLevel]), [["gpt-5", undefined], [undefined, "low"]]);

    // Restart, from the chat's info: it asks first, says Restarting until Pi is back, and what waited is then delivered.
    await page.getByRole("button", { name: "Chat info" }).click();
    const chatInfo = page.getByRole("complementary", { name: "Chat info" });
    await expect(chatInfo.getByText("GPT-5 · Low"));
    await chatInfo.getByRole("button", { name: "Restart Pi" }).click();
    const confirmRestart = page.getByRole("alertdialog", { name: "Restart Pi?" });
    await confirmRestart.getByRole("button", { name: "Cancel" }).click();
    assert.equal(restarts.length, 0, "cancel restarts nothing");
    await chatInfo.getByRole("button", { name: "Restart Pi" }).click();
    await confirmRestart.getByRole("button", { name: "Restart" }).click();
    await expect(chatInfo.getByText("Restarting…"));
    await expect(page.getByText("Restarting Pi…").first());
    await shot("info-restarting");
    assert.deepEqual(restarts, [sid(1)]);
    await expect(page.getByText("Done with: use bun", { exact: true }));
    await expect(chatInfo.getByRole("button", { name: "Restart Pi" }));
    assert.equal(await page.getByTestId("pending-prompt").count(), 0, "the steer is delivered once, and is no longer waiting");
    await chatInfo.getByRole("button", { name: "Close chat info" }).click();

    // The agent asks the person yes or no (RFD0029): a card in its chat, answered from here. It
    // waits above the message box, so it is seen wherever the reader is in the history.
    await page.locator(".transcript").evaluate((element) => { element.scrollTop = 0; });
    const elicitationId = "6c4e2f0a-1b2c-4d3e-8f9a-0b1c2d3e4f5a";
    for (const socket of sockets) notify(socket, "axo.elicitation.requested", { hostId, elicitation: {
      id: elicitationId, sessionId: sid(1), kind: "confirm",
      message: "Delete the branch feat/old-ui? It has 3 unmerged commits.", createdAt: Date.now(), expiresAt: Date.now() + 300_000,
    } });
    await page.getByTestId("elicitation-bell").click();
    const requests = page.getByRole("dialog", { name: "Requests", exact: true });
    const card = requests.getByRole("group", { name: "The agent asks you" });
    await expect(card.getByText("Delete the branch feat/old-ui? It has 3 unmerged commits."));
    const shown = await card.boundingBox();
    const viewport = page.viewportSize();
    assert.ok(shown && shown.y >= 0 && shown.y + shown.height <= viewport.height, `the card is on screen: ${JSON.stringify(shown)}`);
    assert.equal(await page.locator(".transcript .elicitation-card").count(), 0, "not also at the end of the transcript");
    await shot("elicitation");
    await page.emulateMedia({ colorScheme: "dark" });
    await shot("elicitation-dark");
    await page.emulateMedia({ colorScheme: "light" });
    await card.getByRole("button", { name: "Yes" }).click();
    await card.waitFor({ state: "detached", timeout: 10_000 }).catch((error) => failWithContext(page, error, context));
    // The authenticated account client answers without creating or enrolling a device key.
    assert.deepEqual(answers, [{ hostId, elicitationId, action: "accept" }]);
    await requests.waitFor({ state: "hidden" });
    assert.equal(await page.getByTestId("elicitation-bell").isDisabled(), true);

    // A new chat: its first message starts it in the Mac's home folder.
    await chats.getByRole("button", { name: "New chat", exact: true }).click();
    await expect(page.getByRole("heading", { name: "New chat", exact: true }));
    const agents = page.locator(".agent-picker");
    await agents.locator("summary").click();
    await page.getByRole("menu", { name: "Coding agents" }).waitFor();
    assert.equal(await agents.getByRole("menuitemradio").count(), 2);
    assert.equal(await agents.locator('[data-brand="codex"]').count(), 1);
    assert.equal(await agents.getByRole("menuitemradio", { name: "Claude Code" }).count(), 0);
    await agents.press("Escape");
    await box.fill("Start fresh");
    await box.press("Enter");
    await expect(page.getByRole("heading", { name: "Session 2", exact: true }));
    await expect(page.getByText("Done with: Start fresh", { exact: true }));
    assert.equal(sessionCreateCount, 1);
    assert.deepEqual(prompts[1], { sessionId: sid(2), text: "Start fresh" });
    // Send in the listening bar sends what was said.
    await page.getByText("Done with: Start fresh", { exact: true }).waitFor();
    await page.evaluate(() => { window.dictationFixture.needsDownload = false; });
    await page.getByRole("button", { name: "Talk" }).click();
    await expect(listening.getByText("Listening on this device…"));
    await listening.getByRole("button", { name: "Send" }).click();
    await expect(page.getByText("Done with: and check the logs", { exact: true }));
    assert.deepEqual(prompts[2], { sessionId: sid(2), text: "and check the logs" });
    // The new chat appears in Sessions and in the URL.
    await expect(group("Sessions").getByRole("button", { name: /^Session 2/ }));
    assert.equal(new URL(page.url()).pathname, `/__tests__/chat/${hostId}/${sid(2)}`);

    // Search across folders and titles without taking focus from the query.
    await chats.getByRole("button", { name: "Search chats" }).click();
    const search = page.getByRole("dialog", { name: "Search" });
    const query = search.getByRole("textbox", { name: "Search chats" });
    await expect(search.getByRole("group", { name: "Recent chats" }));
    await query.fill("browser-project");
    await query.press("ArrowDown");
    assert.equal(await query.getAttribute("aria-activedescendant"), await search.getByRole("button", { name: /Old idea/ }).getAttribute("id"));
    await query.fill("no matching chat");
    await expect(search.getByText("No matching chats", { exact: true }));
    await search.getByRole("button", { name: "Clear search" }).click();
    assert.ok(await query.evaluate(input => input === document.activeElement));
    await query.fill("week");
    await search.getByRole("button", { name: /Plan the week/ }).click();
    await expect(page.getByRole("heading", { name: "Plan the week", exact: true }));
    await chats.getByRole("button", { name: /^Session 2/ }).click();

    // The chat's info.
    await page.getByRole("button", { name: "Chat info" }).click();
    const info = page.getByRole("complementary", { name: "Chat info" });
    await expect(info.getByText("Folder", { exact: true }));
    await expect(info.getByText("Browser fixture Mac, online"));
    await shot("info");
    await info.getByRole("button", { name: "Close chat info" }).click();

    // The sidebar identity opens Machines directly. It never replaces the list of chats.
    const accountButton = chats.getByRole("button", { name: /^Machines for / });
    assert.equal(await accountButton.locator(".account-name").textContent(), "Fixture");
    assert.equal(await accountButton.locator("small").textContent(), "fixture@example.test");
    await accountButton.click();
    const preferences = page.getByRole("dialog", { name: "Settings", exact: true });
    const machines = preferences.getByRole("region", { name: "Machines" });
    assert.equal(await page.locator(".layer-account").count(), 0);
    assert.equal(await machines.locator(".mac-row[aria-current=true] strong").textContent(), "Browser fixture Mac");
    await expect(machines.getByText("Browser fixture Mac"));
    await expect(machines.getByText("Online · 4 chats"));
    // Known Macs keep their hardware shape; unknown hardware gets a neutral computer.
    assert.equal(await machines.locator(".mac-row-wrap", { hasText: "Mac Studio" }).locator(".mac-icon").getAttribute("data-icon"), "macStudio");
    assert.equal(await machines.locator(".mac-row-wrap", { hasText: "Browser fixture Mac" }).locator(".mac-icon").getAttribute("data-icon"), "desktop");
    await shot("machines");

    // A Mac is named by its person: the pencil, a name, Enter.
    const studioRow = machines.locator(".mac-row-wrap", { hasText: "Mac Studio" });
    await studioRow.hover();
    await studioRow.getByRole("button", { name: "Rename Mac Studio" }).click();
    const nameField = machines.getByLabel("Name for Mac Studio");
    await nameField.fill("Cancel this edit");
    await nameField.press("Escape");
    await studioRow.getByRole("button", { name: "Rename Mac Studio" }).click();
    await nameField.fill("Leo's Studio");
    await shot("machines-rename");
    await nameField.press("Enter");
    await expect(machines.getByText("Leo's Studio", { exact: true }));
    assert.ok(methods.includes("axo.client.host.rename"));
    await machines.getByRole("button", { name: "Pair a Mac" }).click();
    const pairing = page.getByRole("dialog", { name: "Pair a Mac" });
    await expect(pairing.getByText("B26A-NRKT", { exact: true }));
    assert.equal(pairingRequestCount, 1);
    await shot("pairing");
    assert.equal(await pairing.getByRole("link", { name: "Open on this Mac" }).getAttribute("href"), "axo://pair/B26A-NRKT");
    // A Mac without Axo: download it, or install it from Terminal with this code.
    assert.equal(await pairing.getByRole("link", { name: "Download Axo" }).getAttribute("href"), "/cdn/Axo.app.zip");
    await expect(pairing.getByText(/^curl -fsSL 'http:\/\/[^']+\/install\?code=B26A-NRKT' \| sh$/));
    await pairing.getByRole("button", { name: "Close Pair a Mac" }).click();
    await expect(machines.getByText("Leo's Studio", { exact: true }));
    await machines.getByRole("button", { name: /^Leo's Studio/ }).click();
    await preferences.waitFor({ state: "hidden" });
    await expect(page.getByRole("heading", { name: "New chat", exact: true }));
    await expect(destination.getByRole("button", { name: "Host: Leo's Studio" }));
    await expect(chats.getByRole("button", { name: /^Browser Agent/ }));

    // On a phone-sized screen the layers stack: the conversation first, the chats a swipe or a tap away.
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByRole("button", { name: "Chats menu" }));
    const chatsLeft = () => page.locator(".layer-conversation").evaluate((layer) => layer.getBoundingClientRect().left);
    assert.equal(await chatsLeft(), 0);
    await page.getByRole("button", { name: "Chats menu" }).click();
    await page.waitForFunction(() => document.querySelector(".layer-conversation").getBoundingClientRect().left > 200, null, { timeout: 5_000 });
    await page.waitForTimeout(500);
    await shot("phone-chats");
    await accountButton.click();
    await expect(machines.getByText("Leo's Studio", { exact: true }));
    await shot("phone-machines");
    await preferences.getByRole("button", { name: "Close Settings" }).click();
    await expect(chats);
    await chats.getByRole("button", { name: /^Browser Agent/ }).click();
    await page.waitForFunction(() => document.querySelector(".layer-conversation").getBoundingClientRect().left === 0, null, { timeout: 5_000 });
    await expect(page.getByRole("heading", { name: "Browser Agent", exact: true }));
    await shot("phone-chat");
    // Nothing swipes the panes: a sideways drag over a message, by finger or by mouse to select
    // its text, leaves the conversation where it is; only the bars' buttons move the panes.
    // The newest message: the chat opens at its end, so the oldest may be scrolled away.
    const message = page.locator(".layer-conversation .message p").last();
    const messageBox = await message.boundingBox();
    await message.evaluate((element, { y }) => {
      for (const [type, x] of [["pointerdown", 320], ["pointermove", 200], ["pointermove", 60], ["pointerup", 20]]) {
        element.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: "touch", pointerId: 7, isPrimary: true, clientX: x, clientY: y }));
      }
      for (const [type, x] of [["pointerdown", 20], ["pointermove", 200], ["pointerup", 360]]) {
        element.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: "touch", pointerId: 8, isPrimary: true, clientX: x, clientY: y }));
      }
    }, { y: messageBox.y + messageBox.height / 2 });
    await page.mouse.move(messageBox.x + 2, messageBox.y + messageBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(messageBox.x + messageBox.width - 2, messageBox.y + messageBox.height / 2, { steps: 8 });
    await page.mouse.up();
    await page.waitForTimeout(400);
    assert.ok((await page.evaluate(() => window.getSelection()?.toString() ?? "")).length > 0, "the drag selected the message's text");
    assert.match(await page.locator(".stack").getAttribute("class"), /at-conversation/, "no pane moved");
    assert.equal(await chatsLeft(), 0);
    assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector(".stack")).touchAction), "auto", "a long press can select text");
    await page.evaluate(() => window.getSelection()?.removeAllRanges());
    await page.emulateMedia({ colorScheme: "dark" });
    await shot("phone-chat-dark");
    await page.setViewportSize({ width: 1440, height: 960 });
    await shot("desktop-dark");
    await page.emulateMedia({ colorScheme: "light" });

    // Signed out, the app is the sign-in; signed in, it is the chats; signing out ends it.
    await page.goto(`${appUrl}/app`, { waitUntil: "networkidle" });
    await expect(page.getByRole("link", { name: "Continue with Cloudflare" }));
    authenticated = true;
    await page.reload({ waitUntil: "networkidle" });
    await expect(page.getByRole("navigation", { name: "Chats" }).getByRole("button", { name: /^Browser Agent/ }));
    assert.equal(await accountButton.locator(".account-name").textContent(), "fixture@example.test");
    assert.equal(await accountButton.getAttribute("title"), "Manage machines · fixture@example.test");
    assert.equal(await accountButton.locator(".avatar").textContent(), "FE");

    // Missing or blank profile fields must not reuse an earlier identity.
    profile = { email: "  ", name: null };
    await page.reload({ waitUntil: "networkidle" });
    assert.equal(await accountButton.locator(".account-name").textContent(), "Account");
    await expect(accountButton.locator('[data-icon="person"]'));
    profile = { email: "fixture@example.test", name: null };

    // Settings keeps the selected chat in place. Both layouts edit the same preferences.
    const settingsButton = chats.getByRole("button", { name: "Settings", exact: true });
    const sections = preferences.getByRole("navigation", { name: "Settings sections" });
    const chatSettings = sections.getByRole("button", { name: "Chats" });
    const sessionLimit = preferences.getByRole("combobox", { name: "Session limit" });
    await settingsButton.click();
    await preferences.getByRole("radio", { name: "Dark" }).check();
    await chatSettings.click();
    assert.equal(await preferences.getByRole("combobox", { name: "Active for" }).count(), 0);
    await sessionLimit.selectOption("10");
    await page.keyboard.press("Escape");
    await preferences.waitFor({ state: "hidden" });
    await page.reload({ waitUntil: "networkidle" });
    assert.equal(await page.locator("html").getAttribute("data-appearance"), "dark");
    await settingsButton.click();
    await preferences.getByRole("radio", { name: "System" }).check();
    await page.setViewportSize({ width: 375, height: 667 });
    await chatSettings.click();
    assert.equal(await sessionLimit.inputValue(), "10");
    await sessionLimit.selectOption("50");
    assert.ok(await sections.evaluate(nav => nav.scrollWidth <= nav.clientWidth));
    await sections.getByRole("button", { name: "Machines" }).click();
    assert.ok(await machines.evaluate(el => el.scrollWidth <= el.clientWidth));
    await expect(preferences.getByRole("button", { name: "Pair a Mac" }));
    await page.setViewportSize({ width: 1440, height: 960 });
    await sections.getByRole("button", { name: "Apps" }).click();
    await preferences.waitFor({ state: "hidden" });
    await expect(page.getByRole("region", { name: "Apps", exact: true }));
    await page.getByRole("button", { name: "Close settings" }).click();

    // The direct sidebar action opens the account's existing Apps page.
    await chats.getByRole("button", { name: "Apps", exact: true }).click();
    await expect(page.getByRole("region", { name: "Apps", exact: true }));
    assert.equal(new URL(page.url()).pathname, "/app/settings/apps");
    await page.getByRole("button", { name: "Close settings" }).click();
    await expect(chats.getByRole("button", { name: /^Browser Agent/ }));

    // A server's sign-in comes back to Settings › Apps › MCP servers, which says how it went
    // and drops the query from the URL.
    await page.goto(`${appUrl}/app/settings/apps/mcp?signedIn=linear`, { waitUntil: "networkidle" });
    const servers = page.getByRole("region", { name: "MCP servers" });
    await expect(servers.getByText("Signed in to linear."));
    assert.equal(new URL(page.url()).pathname + new URL(page.url()).search, "/app/settings/apps/mcp");
    await expect(servers.locator(".connection-row strong", { hasText: "notion" }));
    assert.deepEqual(await servers.locator(".connection-row strong").allTextContents(), ["linear", "notion"]);
    assert.equal(await servers.getByRole("button", { name: "Sign in" }).count(), 1, "only the server that needs it offers sign-in");
    await servers.getByRole("button", { name: "Add server" }).click();
    await servers.getByLabel("Name").fill("Docs: work");
    await servers.getByLabel("Server URL").fill("https://docs.example.com/mcp");
    await servers.getByRole("button", { name: "Add", exact: true }).click();
    await expect(servers.getByText("Added Docs: work."));
    await expect(servers.locator(".connection-row strong", { hasText: "Docs: work" }));
    await expect(servers.getByText("codemode.docs_work", { exact: true }));
    await shot("apps-servers");

    // Apps: a grid of every app and server, with filters and what Sessions used lately.
    await servers.getByRole("navigation", { name: "Breadcrumb" }).getByRole("link", { name: "Apps" }).click();
    const apps = page.getByRole("region", { name: "Apps" });
    assert.equal(new URL(page.url()).pathname, "/app/settings/apps");
    await expect(apps.getByRole("link", { name: /Gmail/ }).getByText("2 accounts"));
    const cards = () => apps.locator(".app-card strong").allTextContents();
    assert.deepEqual(await cards(), ["Gmail", "Google Calendar", "Google Drive", "Hetzner", "ChatGPT", "1Password", "Octopus Energy", "Wise", "Telegram", "Kraken", "GitHub", "Spotify", "Withings", "WhatsApp", "Discord", "UniFi",
      "GitHub MCP", "Cloudflare", "Cloudflare Docs", "Cloudflare Observability", "Cloudflare Browser", "Cloudflare Containers", "Cloudflare Radar", "Hugging Face", "Ahrefs", "Strava", "Stripe", "PayPal",
      "linear", "notion", "Docs: work", "Add MCP server"]);
    await expect(apps.getByText("Log intact · 6 entries"));
    await expect(apps.getByLabel("Recent activity").locator(".call-row strong", { hasText: "Gmail · Search messages" }));
    await page.waitForFunction(() => [...document.querySelectorAll(".app-card img")].every((img) => img.complete && img.naturalWidth > 0));
    assert.equal(await apps.locator(".app-card img").count(), 29, "every app and known server has its maker's logo, and linear its site's icon");
    await shot("apps");
    await apps.getByRole("radio", { name: /^Connected/ }).click();
    assert.deepEqual(await cards(), ["Gmail", "1Password", "Spotify", "linear", "Docs: work"], "only what is connected");
    await apps.getByRole("radio", { name: /^All/ }).first().click();
    await apps.getByRole("radio", { name: /^Files/ }).click();
    assert.deepEqual(await cards(), ["Google Drive"]);
    await apps.getByRole("radio", { name: /^All/ }).last().click();
    await apps.getByLabel("Search apps").fill("cal");
    assert.deepEqual(await cards(), ["Google Calendar"]);
    await apps.getByLabel("Search apps").fill("");
    // A known server has its own page, and is added there as many times as there are accounts, each under a name of the person's.
    await apps.getByRole("link", { name: /Strava/ }).click();
    assert.equal(new URL(page.url()).pathname, "/app/settings/apps/mcp/strava");
    const strava = page.getByRole("region", { name: "Strava" });
    await expect(strava.getByRole("heading", { name: "Strava" }));
    await strava.getByRole("button", { name: "Add account" }).click();
    assert.equal(await strava.getByLabel("Name").inputValue(), "Strava", "the first is named for the server");
    await strava.getByRole("button", { name: "Add and sign in" }).click();
    await expect(strava.getByText("Added Strava."));
    await strava.getByRole("button", { name: "Add account" }).click();
    await strava.getByLabel("Name").fill("Strava: Mariana");
    await strava.getByRole("button", { name: "Add and sign in" }).click();
    await expect(strava.locator(".connection-row strong", { hasText: "Strava: Mariana" }));
    assert.deepEqual(await strava.locator(".connection-row strong").allTextContents(), ["Strava", "Strava: Mariana"]);
    await expect(strava.getByText("codemode.strava_mariana", { exact: true }));
    await shot("apps-server-strava");
    await page.goBack();
    assert.equal(new URL(page.url()).pathname, "/app/settings/apps");
    assert.equal(await apps.getByRole("link", { name: /Strava/ }).locator("small").textContent(), "2 accounts");
    // Every app is a link to its page: ⌘-click opens it in a new tab and leaves this one on Apps.
    assert.equal(await apps.getByRole("link", { name: /Gmail/ }).getAttribute("href"), "/app/settings/apps/gmail");
    assert.equal(await apps.getByRole("link", { name: "See all" }).getAttribute("href"), "/app/settings/apps/activity");
    const opened = page.context().waitForEvent("page");
    await apps.getByRole("link", { name: /Gmail/ }).click({ modifiers: [process.platform === "darwin" ? "Meta" : "Control"] });
    const tab = await opened;
    await tab.waitForLoadState();
    assert.equal(new URL(tab.url()).pathname, "/app/settings/apps/gmail");
    await tab.close();
    assert.equal(new URL(page.url()).pathname, "/app/settings/apps");
    await apps.getByRole("link", { name: /Gmail/ }).click();
    const gmail = page.getByRole("region", { name: "Gmail" });
    assert.equal(new URL(page.url()).pathname, "/app/settings/apps/gmail");
    await expect(gmail.getByRole("heading", { name: "Gmail" }));
    assert.deepEqual(await gmail.locator(".connection-row strong").allTextContents(), ["ada@example.com", "grace@example.com"]);
    assert.equal(await gmail.getByRole("button", { name: "Sign in" }).count(), 1, "the account whose grant was refused offers sign-in");
    assert.equal(await gmail.getByRole("button", { name: "Add account" }).count(), 1);
    assert.equal(await gmail.getByRole("button", { name: "Remove ada@example.com" }).count(), 1);
    assert.equal(await gmail.locator(".permissions li").count(), 3, "the page says what Gmail lets Axo do");
    await expect(gmail.locator(".call-row strong", { hasText: "Search messages" }));
    assert.deepEqual(await gmail.locator(".call-row strong").allTextContents(), ["Search messages"], "only Gmail's activity");
    assert.deepEqual(await gmail.locator(".call-row small").first().textContent(), "ada@example.com · is:unread");
    await shot("apps-gmail");
    await page.emulateMedia({ colorScheme: "dark" });
    await shot("apps-gmail-dark");
    await page.emulateMedia({ colorScheme: "light" });

    await page.setViewportSize({ width: 390, height: 844 });
    await shot("apps-gmail-phone");
    await page.goBack();
    await expect(page.getByRole("region", { name: "Apps" }).getByRole("link", { name: /Gmail/ }).getByText("2 accounts"));
    await shot("apps-phone");
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goForward();
    await expect(page.getByRole("region", { name: "Gmail" }).getByRole("heading", { name: "Gmail" }));

    // The browser's Back goes back a page; a reload stays on it.
    await page.goBack();
    await expect(page.getByRole("region", { name: "Apps" }).getByRole("link", { name: /Gmail/ }).getByText("2 accounts"));
    await page.getByRole("region", { name: "Apps" }).getByRole("link", { name: "See all" }).click();
    const activityPage = page.getByRole("region", { name: "Activity" });
    await expect(activityPage.locator(".call-row strong", { hasText: "linear · List issues" }));
    assert.deepEqual(await activityPage.locator(".call-row strong").allTextContents(), ["Gmail · Search messages", "linear · List issues", "browser_fixture_mac · Bash"]);
    await page.reload({ waitUntil: "networkidle" });
    await expect(page.getByRole("region", { name: "Activity" }).locator(".call-row strong", { hasText: "linear · List issues" }));
    await page.getByRole("button", { name: "Close settings" }).click();
    await expect(page.getByRole("navigation", { name: "Chats" }).getByRole("button", { name: /^Browser Agent/ }));
    assert.equal(await page.getByRole("region", { name: "Activity" }).count(), 0);
    assert.ok(!new URL(page.url()).pathname.startsWith("/app/settings"), page.url());

    // A token app: Add account asks for a name and the token, and the token is never shown again.
    await page.goto(`${appUrl}/app/settings/apps/hetzner`, { waitUntil: "networkidle" });
    const hetzner = page.getByRole("region", { name: "Hetzner" });
    await hetzner.getByRole("button", { name: "Add account" }).click();
    await expect(hetzner.getByRole("link", { name: "Open Hetzner" }));
    await hetzner.getByLabel("Account name").fill("Personal");
    await hetzner.getByLabel("API token").fill("hz-bad-token");
    assert.equal(await hetzner.getByLabel("API token").getAttribute("type"), "password");
    await shot("apps-hetzner-add");
    await hetzner.getByRole("button", { name: "Add", exact: true }).click();
    await expect(hetzner.getByText("Hetzner did not accept this token"));
    await hetzner.getByLabel("API token").fill("hz-good-token");
    await hetzner.getByRole("button", { name: "Add", exact: true }).click();
    await expect(hetzner.getByText("Added personal."));
    assert.deepEqual(await hetzner.locator(".connection-row strong").allTextContents(), ["personal"]);
    assert.equal(await hetzner.getByLabel("API token").count(), 0, "the form is gone, and the token with it");
    assert.deepEqual(tokenRequests.map((r) => r.account), ["personal", "personal"]);
    assert.equal((await page.content()).includes("hz-good-token"), false);
    await shot("apps-hetzner");

    // Kraken signs in on a Mac: choose what Axo may do and the Mac, then finish in the browser there.
    await page.goto(`${appUrl}/app/settings/apps/kraken`, { waitUntil: "networkidle" });
    const kraken = page.getByRole("region", { name: "Kraken" });
    await kraken.getByRole("button", { name: "Add account" }).click();
    await kraken.getByLabel("Account name").fill("Main");
    await kraken.getByLabel("Read and trade").check();
    assert.equal(await kraken.getByLabel("Mac").inputValue(), "browser_fixture_mac");
    await shot("apps-kraken-signin");
    await kraken.getByRole("button", { name: "Sign in with Kraken" }).click();
    await expect(kraken.getByText("Finish in the browser on browser_fixture_mac"));
    await shot("apps-kraken-waiting");
    await expect(kraken.getByText("Added main."));
    assert.deepEqual(macSignIns, [{ mac: "browser_fixture_mac", preset: "trade", account: "main" }]);
    assert.deepEqual(await kraken.locator(".connection-row strong").allTextContents(), ["main"]);
    await kraken.getByRole("button", { name: "Add account" }).click();
    await kraken.getByRole("button", { name: "Paste a key instead" }).click();
    await expect(kraken.getByLabel("Private key"));

    // An OAuth app of the person's own: set up its client first, then add accounts.
    await page.goto(`${appUrl}/app/settings/apps/github`, { waitUntil: "networkidle" });
    const github = page.getByRole("region", { name: "GitHub" });
    await expect(github.getByRole("heading", { name: "Set up GitHub" }));
    assert.equal(await github.getByRole("button", { name: "Add account" }).count(), 0, "no account before the client");
    assert.equal(await github.getByLabel("Redirect URI").textContent(), "https://axo.leostera.dev/api/v1/connections/oauth/callback");
    assert.equal(await github.getByRole("link", { name: "Open GitHub" }).getAttribute("href"), "https://github.com/settings/developers");
    await github.getByLabel("Client ID").fill(" Ov23liClient ");
    await github.getByLabel("Client secret").fill("gh-client-secret");
    assert.equal(await github.getByLabel("Client secret").getAttribute("type"), "password");
    await shot("apps-github-setup");
    await github.getByRole("button", { name: "Save", exact: true }).click();
    await expect(github.getByText("GitHub is set up. Add an account."));
    assert.deepEqual(clientRequests, [{ clientId: "Ov23liClient", clientSecret: "gh-client-secret" }]);
    assert.equal(await github.getByLabel("Client secret").count(), 0, "the form is gone, and the secret with it");
    assert.equal((await page.content()).includes("gh-client-secret"), false);
    await expect(github.getByRole("button", { name: "Add account" }));
    await expect(github.getByText("Signs in with your own GitHub OAuth app."));
    await shot("apps-github");
    await github.getByRole("button", { name: "Change client" }).click();
    await expect(github.getByRole("heading", { name: "Change GitHub client" }));
    await github.getByRole("button", { name: "Cancel" }).click();
    await expect(github.getByRole("button", { name: "Add account" }));
    await github.getByRole("button", { name: "Add account" }).click();
    await page.waitForURL(/signedIn=apps\.github/);

    // A phone app: the person's own API ID first, then their number, the code and their password.
    await page.goto(`${appUrl}/app/settings/apps/telegram`, { waitUntil: "networkidle" });
    const telegram = page.getByRole("region", { name: "Telegram" });
    await expect(telegram.getByRole("heading", { name: "Set up Telegram" }));
    assert.equal(await telegram.getByRole("link", { name: "Open Telegram" }).getAttribute("href"), "https://my.telegram.org/apps");
    await telegram.getByLabel("api_id").fill("1234567");
    await telegram.getByLabel("api_hash").fill("0123456789abcdef0123456789abcdef");
    await shot("apps-telegram-setup");
    await telegram.getByRole("button", { name: "Save", exact: true }).click();
    await expect(telegram.getByText("Telegram is set up. Add an account."));
    assert.deepEqual(clientRequests.at(-1), { clientId: "1234567", clientSecret: "0123456789abcdef0123456789abcdef" });
    await telegram.getByRole("button", { name: "Add account" }).click();
    await telegram.getByLabel("Phone number").fill("+44 7700 900123");
    await telegram.getByRole("button", { name: "Send code" }).click();
    await expect(telegram.getByText("Telegram sent a code to your Telegram app on another device."));
    await telegram.getByLabel("Code").fill("11111");
    await telegram.getByRole("button", { name: "Continue" }).click();
    await expect(telegram.getByText("That code is not right."));
    await telegram.getByLabel("Code").fill("12345");
    await telegram.getByRole("button", { name: "Continue" }).click();
    await expect(telegram.getByText("Hint: pet."));
    assert.equal(await telegram.getByLabel("Password").getAttribute("type"), "password");
    await shot("apps-telegram-password");
    await telegram.getByLabel("Password").fill("hunter2");
    await telegram.getByRole("button", { name: "Continue" }).click();
    await expect(telegram.getByText("Added @ada."));
    assert.deepEqual(await telegram.locator(".connection-row strong").allTextContents(), ["@ada"]);
    assert.deepEqual(phoneSteps, [
      { step: "start", phone: "+44 7700 900123" },
      { step: "code", flow: "telegram-flow-0001", code: "11111" },
      { step: "code", flow: "telegram-flow-0001", code: "12345" },
      { step: "password", flow: "telegram-flow-0001", password: "hunter2" },
    ]);

    // WhatsApp links as a device: a QR code to scan, which the phone approves; or a pairing code for a number.
    await page.goto(`${appUrl}/app/settings/apps/whatsapp`, { waitUntil: "networkidle" });
    const whatsapp = page.getByRole("region", { name: "WhatsApp" });
    await whatsapp.getByRole("button", { name: "Link account" }).click();
    await whatsapp.getByRole("button", { name: /Use a pairing code/ }).click();
    await whatsapp.getByLabel("Phone number").fill("+44 7700 900123");
    await whatsapp.getByRole("button", { name: "Get a code" }).click();
    await expect(whatsapp.getByLabel("Pairing code").getByText("ABCD-EFGH"));
    await shot("apps-whatsapp-code");
    await whatsapp.getByRole("button", { name: "Cancel" }).click();
    await whatsapp.getByRole("button", { name: "Link account" }).click();
    await shot("apps-whatsapp-choose");
    await whatsapp.getByRole("button", { name: /Scan a QR code/ }).click();
    await page.waitForFunction(() => document.querySelector("img.link-qr")?.naturalWidth > 0);
    await shot("apps-whatsapp-qr");
    await expect(whatsapp.getByText("Linked +447700900123."));
    assert.deepEqual(await whatsapp.locator(".connection-row strong").allTextContents(), ["+447700900123"]);
    assert.deepEqual(linkSteps.map((step) => step.step), ["code", "cancel", "qr", "poll"]);
    assert.deepEqual(linkSteps[0], { step: "code", phone: "+44 7700 900123" });

    // An OAuth app of another provider, set up: its own logo and maker, and Add account as Google's.
    await page.goto(`${appUrl}/app/settings/apps/spotify`, { waitUntil: "networkidle" });
    const spotify = page.getByRole("region", { name: "Spotify" });
    await expect(spotify.getByRole("heading", { name: "Spotify" }));
    assert.equal(await spotify.locator(".app-meta").textContent(), "Spotify · Media");
    assert.deepEqual(await spotify.locator(".connection-row strong").allTextContents(), ["ada.l"]);
    assert.equal(await spotify.getByRole("button", { name: "Add account" }).count(), 1);
    await page.waitForFunction(() => [...document.querySelectorAll(".app-info img")].every((img) => img.complete && img.naturalWidth > 0));
    await shot("apps-spotify");

    await page.goto(`${appUrl}/app/settings/apps/withings`, { waitUntil: "networkidle" });
    const withingsPage = page.getByRole("region", { name: "Withings" });
    await expect(withingsPage.getByRole("heading", { name: "Set up Withings" }));
    assert.equal(await withingsPage.locator(".app-meta").textContent(), "Withings · Health");
    await page.waitForFunction(() => [...document.querySelectorAll(".app-info img")].every((img) => img.complete && img.naturalWidth > 0));
    await shot("apps-withings");

    // A device sign-in: the code to enter at OpenAI, until the person has.
    await page.goto(`${appUrl}/app/settings/apps/chatgpt`, { waitUntil: "networkidle" });
    const chatgpt = page.getByRole("region", { name: "ChatGPT" });
    await chatgpt.getByRole("button", { name: "Add account" }).click();
    await expect(chatgpt.getByLabel("Sign-in code").getByText("ABCD-1234"));
    assert.equal(await chatgpt.getByRole("link", { name: "Open OpenAI" }).getAttribute("href"), "https://auth.openai.com/codex/device");
    await shot("apps-chatgpt-code");
    await page.waitForFunction(() => true, null, { timeout: 100 });
    device.entered = true;
    await expect(chatgpt.getByText("Added ada@example.com."));
    assert.deepEqual(await chatgpt.locator(".connection-row strong").allTextContents(), ["ada@example.com"]);
    assert.equal(await chatgpt.getByLabel("Sign-in code").count(), 0);
    await shot("apps-chatgpt");

    // A Mac app: its accounts are the Macs, with no Add account, and what to set up on a Mac.
    await page.goto(`${appUrl}/app/settings/apps/onepassword`, { waitUntil: "networkidle" });
    const onepassword = page.getByRole("region", { name: "1Password" });
    await expect(onepassword.getByText("Your Macs are its accounts."));
    assert.deepEqual(await onepassword.locator(".connection-row strong").allTextContents(), ["browser_fixture_mac"]);
    assert.equal(await onepassword.getByRole("button", { name: "Add account" }).count(), 0);
    assert.equal(await onepassword.getByRole("button", { name: /^Remove/ }).count(), 0);
    await shot("apps-onepassword");

    // Where sign-ins used to come back still works: on the app's page.
    await page.goto(`${appUrl}/app/apps?signedIn=apps.gmail`, { waitUntil: "networkidle" });
    await expect(page.getByRole("region", { name: "Gmail" }).getByText("Account added."));
    assert.equal(new URL(page.url()).pathname, "/app/settings/apps/gmail");
    await page.getByRole("button", { name: "Close settings" }).click();

    await page.getByRole("navigation", { name: "Chats" }).getByRole("button", { name: "Settings" }).click();
    await page.getByRole("dialog", { name: "Settings" }).getByRole("button", { name: "Sign out" }).click();
    await expect(page.getByRole("link", { name: "Continue with Cloudflare" }));

    // A first visit from the Mac bubble signs in and returns to the assistant. The ordinary
    // account settings, including sign-out, must remain reachable in its narrow web view.
    await page.route("**/api/auth/cloudflare/start", route => {
      authenticated = true;
      return route.fulfill({ status: 302, headers: { location: appUrl + "/app" } });
    });
    await page.setViewportSize({ width: 428, height: 620 });
    const bubbleUrl = appUrl + "/app/assistant?surface=bubble";
    await page.goto(bubbleUrl);
    await page.getByRole("link", { name: "Continue with Cloudflare" }).click();
    await expect(page.getByRole("heading", { name: "Axo assistant" }));
    await page.getByRole("button", { name: "Chat info", exact: true }).click();
    await expect(page.getByText("Account assistant", { exact: true }));
    await page.getByRole("button", { name: "Close chat info" }).click();
    assert.equal(page.url(), bubbleUrl);
    await shot("assistant-bubble");
    await page.getByRole("button", { name: "Chats menu" }).click();
    await settingsButton.click();
    await expect(preferences.getByRole("button", { name: "Sign out" }));

    assert.deepEqual(context.pageErrors, []);
    assert.ok(!methods.some((method) => method.startsWith("axo.remote.terminal")), "the browser follows chats, not terminals");
  } finally {
    await browser?.close();
    await vite?.close();
    for (const socket of sockets) socket.close(1000, "test complete");
    websocketServer.close();
    await new Promise((resolveClose) => apiHttp.close(() => resolveClose()));
  }
});
