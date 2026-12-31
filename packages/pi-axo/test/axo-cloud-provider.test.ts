import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { RefreshModelsContext } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
  type ExtensionUIContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import axoPiExtension, {
  AXO_CLOUD_AUTOMODEL_ID,
  AXO_CLOUD_PROVIDER_ID,
  DEFAULT_AXO_CLOUD_BASE_URL,
  aggregateBaseUrlFromOrigin,
  createAxoCloudProviderConfig,
  defaultAutomodelConfig,
  groupModelsByProvider,
  parseAxoCloudBaseUrl,
  parseAxoCloudModelsResponse,
  parsePinnedProviderSlugs,
  providerPinnedBaseUrl,
  registerAxoCloudProvider,
  resolveAxoCloudBaseUrl,
  validateProviderSlug,
} from "../src/index.js";

const TEST_MODEL_TOKEN = "axo_mp_test_secret_token_9876543210abcdef";

function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function writeSse(res: ServerResponse, events: unknown[]): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  for (const event of events) {
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  }
  res.write("data: [DONE]\n\n");
  res.end();
}

test("validates and resolves aggregate and provider-pinned Axo Cloud URLs", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pi-axo-cloud-url-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  assert.equal(resolveAxoCloudBaseUrl({}, dir), DEFAULT_AXO_CLOUD_BASE_URL);
  assert.equal(
    parseAxoCloudBaseUrl("https://axo.leostera.dev/inference/v1/"),
    "https://axo.leostera.dev/inference/v1",
  );
  assert.equal(
    parseAxoCloudBaseUrl("http://127.0.0.1:8787/inference/v1/"),
    "http://127.0.0.1:8787/inference/v1",
  );
  assert.equal(
    parseAxoCloudBaseUrl("http://localhost:8787/inference/v1"),
    "http://localhost:8787/inference/v1",
  );
  assert.equal(
    parseAxoCloudBaseUrl("http://[::1]:8787/inference/v1"),
    "http://[::1]:8787/inference/v1",
  );

  // Rejects non-HTTPS remote URLs, credentials, query, and fragments.
  for (const bad of [
    "",
    "not-a-url",
    "http://axo.leostera.dev/inference/v1",
    "http://10.0.0.1:8787/inference/v1",
    "https://user:pass@axo.leostera.dev/inference/v1",
    "https://axo.leostera.dev/inference/v1?foo=bar",
    "https://axo.leostera.dev/inference/v1#frag",
    "ftp://axo.leostera.dev/inference/v1",
  ]) {
    assert.throws(() => parseAxoCloudBaseUrl(bad), `expected rejection for ${bad}`);
  }

  assert.equal(
    aggregateBaseUrlFromOrigin("http://127.0.0.1:8787"),
    "http://127.0.0.1:8787/inference/v1",
  );
  assert.throws(() => aggregateBaseUrlFromOrigin("https://axo.leostera.dev/extra"));

  // Nested provider-pinned URL: /inference/providers/:provider/v1
  assert.equal(
    providerPinnedBaseUrl("https://axo.leostera.dev/inference/v1", "cloudflare-ai-gateway"),
    "https://axo.leostera.dev/inference/providers/cloudflare-ai-gateway/v1",
  );
  assert.equal(
    providerPinnedBaseUrl("http://127.0.0.1:8787", "Anthropic"),
    "http://127.0.0.1:8787/inference/providers/anthropic/v1",
  );
  assert.equal(validateProviderSlug("opencode-cf"), "opencode-cf");
  for (const badSlug of ["", "../etc", "has/slash", "-leading", "bad slug"]) {
    assert.throws(() => validateProviderSlug(badSlug), `expected rejection for slug ${badSlug}`);
  }
  assert.deepEqual(parsePinnedProviderSlugs("anthropic, openai, invalid/slug, anthropic"), ["anthropic", "openai"]);

  // Precedence: AXO_CLOUD_BASE_URL > AXO_RELAY_URL > models.json > default
  await writeFile(
    join(dir, "models.json"),
    JSON.stringify({ providers: { "axo-cloud": { baseUrl: "http://127.0.0.1:9999/inference/v1" } } }),
  );
  assert.equal(resolveAxoCloudBaseUrl({}, dir), "http://127.0.0.1:9999/inference/v1");
  assert.equal(
    resolveAxoCloudBaseUrl({ AXO_RELAY_URL: "http://127.0.0.1:8787" }, dir),
    "http://127.0.0.1:8787/inference/v1",
  );
  assert.equal(
    resolveAxoCloudBaseUrl(
      {
        AXO_RELAY_URL: "http://127.0.0.1:8787",
        AXO_CLOUD_BASE_URL: "http://localhost:4321/inference/v1",
      },
      dir,
    ),
    "http://localhost:4321/inference/v1",
  );
});

test("parses /inference/v1/models list, orders axo-auto/automodel first, deduplicates, and groups by provider", () => {
  const parsed = parseAxoCloudModelsResponse({
    object: "list",
    data: [
      { id: "anthropic/claude-sonnet-4-6", owned_by: "anthropic", context_window: 200000, max_tokens: 16384 },
      { id: "openai/gpt-5", name: "GPT-5", reasoning: true, input: ["text", "image"] },
      { id: AXO_CLOUD_AUTOMODEL_ID, owned_by: "axo" },
      { id: "anthropic/claude-sonnet-4-6" }, // duplicate
      { id: "bad\ncontrol-id" }, // rejected
      { id: "" }, // rejected
      null,
    ],
  });

  assert.deepEqual(
    parsed.map(m => m.id),
    [AXO_CLOUD_AUTOMODEL_ID, "anthropic/claude-sonnet-4-6", "openai/gpt-5"],
  );
  assert.equal(parsed[0]?.name, "Axo Auto (automodel)");
  assert.equal(parsed[1]?.api, "openai-completions");
  const compat = parsed[1]?.compat as { supportsUsageInStreaming?: boolean; supportsStore?: boolean } | undefined;
  assert.equal(compat?.supportsUsageInStreaming, true);
  assert.equal(compat?.supportsStore, false);
  assert.equal(parsed[2]?.name, "GPT-5");

  const grouped = groupModelsByProvider(parsed);
  assert.deepEqual(grouped.get("anthropic")?.map(m => m.id), ["claude-sonnet-4-6"]);
  assert.deepEqual(grouped.get("openai")?.map(m => m.id), ["gpt-5"]);
  assert.deepEqual(grouped.get("axo-auto")?.map(m => m.id), ["automodel"]);

  assert.throws(() => parseAxoCloudModelsResponse(null));
  assert.throws(() => parseAxoCloudModelsResponse({ object: "list" }));
});

test("refreshModels restores cache offline, respects cache TTL, refreshes on force, and redacts token on errors", async () => {
  let currentTime = 1_000_000;
  let fetchCalls = 0;
  let serverStatus = 200;
  let serverModels = [
    { id: AXO_CLOUD_AUTOMODEL_ID },
    { id: "anthropic/claude-sonnet-4-6" },
  ];
  let failNetwork = false;

  const mockFetch: typeof fetch = async (url, init) => {
    fetchCalls += 1;
    assert.equal(String(url), "http://127.0.0.1:8787/inference/v1/models");
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("Authorization"), `Bearer ${TEST_MODEL_TOKEN}`);
    if (failNetwork) {
      throw new Error(`connect ECONNREFUSED using ${TEST_MODEL_TOKEN}`);
    }
    return new Response(JSON.stringify({ object: "list", data: serverModels }), {
      status: serverStatus,
      headers: { "Content-Type": "application/json" },
    });
  };

  const config = createAxoCloudProviderConfig({
    baseUrl: "http://127.0.0.1:8787/inference/v1",
    environment: { AXO_CLOUD_MODEL_TOKEN: TEST_MODEL_TOKEN },
    fetchImpl: mockFetch,
    cacheTtlMs: 60_000,
    now: () => currentTime,
  });
  assert.ok(config.refreshModels);

  let persisted: RefreshModelsContext["stored"] | undefined;
  const makeContext = (overrides: Partial<RefreshModelsContext>): RefreshModelsContext => ({
    credential: { type: "api_key", key: TEST_MODEL_TOKEN },
    stored: persisted,
    publish: async publication => {
      if (publication.persist) persisted = publication.persist;
      return true;
    },
    allowNetwork: true,
    force: false,
    signal: new AbortController().signal,
    baseUrl: "http://127.0.0.1:8787/inference/v1",
    ...overrides,
  });

  // 1. Offline with empty cache returns baseline automodel without hitting network.
  const offlineInitial = await config.refreshModels(makeContext({ allowNetwork: false }));
  assert.deepEqual(offlineInitial.map(m => m.id), [AXO_CLOUD_AUTOMODEL_ID]);
  assert.equal(fetchCalls, 0);

  // 2. Network refresh fetches live list and persists snapshot.
  const onlineFirst = await config.refreshModels(makeContext({ allowNetwork: true }));
  assert.equal(fetchCalls, 1);
  assert.deepEqual(onlineFirst.map(m => m.id), [AXO_CLOUD_AUTOMODEL_ID, "anthropic/claude-sonnet-4-6"]);
  assert.equal(persisted?.models.length, 2);

  // 3. Within TTL and not forced -> serves from cache with zero network calls.
  currentTime += 10_000;
  const cachedHit = await config.refreshModels(makeContext({ allowNetwork: true, force: false }));
  assert.equal(fetchCalls, 1);
  assert.deepEqual(cachedHit.map(m => m.id), [AXO_CLOUD_AUTOMODEL_ID, "anthropic/claude-sonnet-4-6"]);

  // 4. Forced refresh bypasses TTL and picks up newly added Cloud model.
  serverModels = [
    { id: AXO_CLOUD_AUTOMODEL_ID },
    { id: "anthropic/claude-sonnet-4-6" },
    { id: "google/gemini-2.5-pro" },
  ];
  const forced = await config.refreshModels(makeContext({ allowNetwork: true, force: true }));
  assert.equal(fetchCalls, 2);
  assert.deepEqual(
    forced.map(m => m.id),
    [AXO_CLOUD_AUTOMODEL_ID, "anthropic/claude-sonnet-4-6", "google/gemini-2.5-pro"],
  );

  // 5. Offline phase restores persisted 3 models.
  const offlineRestored = await config.refreshModels(makeContext({ allowNetwork: false }));
  assert.equal(fetchCalls, 2);
  assert.equal(offlineRestored.length, 3);

  // 6. Stale cache + transient error falls back to cached list silently when not forced.
  currentTime += 120_000;
  failNetwork = true;
  const gracefulFallback = await config.refreshModels(makeContext({ allowNetwork: true, force: false }));
  assert.equal(fetchCalls, 3);
  assert.equal(gracefulFallback.length, 3);

  // 7. Forced refresh error surfaces cleanly AND redacts the bearer token.
  await assert.rejects(
    () => config.refreshModels!(makeContext({ allowNetwork: true, force: true })),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(!err.message.includes(TEST_MODEL_TOKEN), "error message must never contain raw token");
      assert.ok(err.message.includes("[redacted]"));
      return true;
    },
  );

  // 8. HTTP error status on forced refresh surfaces status code cleanly.
  failNetwork = false;
  serverStatus = 401;
  await assert.rejects(
    () => config.refreshModels!(makeContext({ allowNetwork: true, force: true })),
    /HTTP 401/,
  );
});

test("forced refresh without a configured model token reports a clear error", async () => {
  const config = createAxoCloudProviderConfig({
    baseUrl: "http://127.0.0.1:8787/inference/v1",
    environment: {},
  });
  const context: RefreshModelsContext = {
    credential: undefined,
    stored: undefined,
    publish: async () => true,
    allowNetwork: true,
    force: true,
    signal: new AbortController().signal,
    baseUrl: "http://127.0.0.1:8787/inference/v1",
  };
  await assert.rejects(
    () => config.refreshModels!(context),
    /model token is not configured/i,
  );
});

test("cache is invalidated by baseUrl change or a backward clock jump", async () => {
  let currentTime = 5_000_000;
  let fetchCalls = 0;
  const mockFetch: typeof fetch = async () => {
    fetchCalls += 1;
    return new Response(JSON.stringify({ object: "list", data: [{ id: AXO_CLOUD_AUTOMODEL_ID }, { id: "openai/gpt-5" }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  const config = createAxoCloudProviderConfig({
    baseUrl: "http://127.0.0.1:8787/inference/v1",
    environment: { AXO_CLOUD_MODEL_TOKEN: TEST_MODEL_TOKEN },
    fetchImpl: mockFetch,
    cacheTtlMs: 60_000,
    now: () => currentTime,
  });
  let persisted: RefreshModelsContext["stored"] | undefined;
  const context = (overrides: Partial<RefreshModelsContext> = {}): RefreshModelsContext => ({
    credential: { type: "api_key", key: TEST_MODEL_TOKEN },
    stored: persisted,
    publish: async publication => {
      if (publication.persist) persisted = publication.persist;
      return true;
    },
    allowNetwork: true,
    force: false,
    signal: new AbortController().signal,
    baseUrl: "http://127.0.0.1:8787/inference/v1",
    ...overrides,
  });
  await config.refreshModels!(context());
  assert.equal(fetchCalls, 1);

  // Same baseUrl and fresh cache: no network.
  currentTime += 1000;
  await config.refreshModels!(context());
  assert.equal(fetchCalls, 1);

  // Different baseUrl invalidates the stored catalog even within TTL.
  await config.refreshModels!(context({ baseUrl: "http://127.0.0.1:8788/inference/v1" }));
  assert.equal(fetchCalls, 2);

  // Backward clock jump does not keep the cache fresh indefinitely.
  currentTime -= 10_000_000;
  await config.refreshModels!(context({ baseUrl: "http://127.0.0.1:8788/inference/v1" }));
  assert.equal(fetchCalls, 3);
});

test("registerAxoCloudProvider reports pinned-provider refresh errors and registers /axo-models-refresh", async () => {
  const registered: string[] = [];
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
  const fakePi = {
    registerProvider(name: string) {
      registered.push(name);
    },
    registerCommand(name: string, command: { handler: (args: string, ctx: unknown) => Promise<void> }) {
      commands.set(name, command);
    },
  } as unknown as ExtensionAPI;
  registerAxoCloudProvider(fakePi, {
    environment: {
      AXO_CLOUD_BASE_URL: "http://127.0.0.1:8787/inference/v1",
      AXO_CLOUD_PINNED_PROVIDERS: "anthropic,openai",
    },
  });
  const command = commands.get("axo-models-refresh");
  assert.ok(command);
  const notices: Array<[string, string]> = [];
  await command.handler("", {
    modelRegistry: {
      refresh: async () => ({
        aborted: false,
        errors: new Map([["axo-cloud-openai", new Error("openai down")]]),
      }),
      getAll: () => [],
    },
    ui: { notify: (message: string, level: string) => notices.push([level, message]) },
  });
  assert.equal(notices.length, 1);
  assert.equal(notices[0]![0], "warning");
  assert.ok(notices[0]![1].includes("axo-cloud-openai: openai down"));
});

test("remote-view mode does not register Axo Cloud provider; standalone mode does", async () => {
  const registered: string[] = [];
  const commands: string[] = [];
  const fakePi = {
    registerProvider(name: string) {
      registered.push(name);
    },
    registerCommand(name: string) {
      commands.push(name);
    },
  } as unknown as ExtensionAPI;

  const result = registerAxoCloudProvider(fakePi, {
    environment: {
      AXO_CLOUD_BASE_URL: "http://127.0.0.1:8787/inference/v1",
      AXO_CLOUD_PINNED_PROVIDERS: "anthropic,openai",
    },
  });
  assert.deepEqual(result.providerIds, ["axo-cloud", "axo-cloud-anthropic", "axo-cloud-openai"]);
  assert.deepEqual(registered, ["axo-cloud", "axo-cloud-anthropic", "axo-cloud-openai"]);
  assert.deepEqual(commands, ["axo-models-refresh"]);
  assert.equal(defaultAutomodelConfig().id, AXO_CLOUD_AUTOMODEL_ID);

  // Actual entry point in remote-view mode must not register axo-cloud.
  const remoteRegistered: string[] = [];
  const remoteCommands: string[] = [];
  const noop = () => undefined;
  const remotePi = new Proxy(
    {
      registerProvider(name: string) {
        remoteRegistered.push(name);
      },
      registerCommand(name: string) {
        remoteCommands.push(name);
      },
      registerTool: noop,
      on: noop,
    },
    { get: (target, key) => (key in target ? target[key as keyof typeof target] : key === "then" ? undefined : noop) },
  ) as unknown as ExtensionAPI;
  const saved = {
    AXO_SOCKET: process.env.AXO_SOCKET,
    AXO_REMOTE_HOST_ID: process.env.AXO_REMOTE_HOST_ID,
    AXO_REMOTE_SESSION_ID: process.env.AXO_REMOTE_SESSION_ID,
    AXO_REMOTE_HOST_LABEL: process.env.AXO_REMOTE_HOST_LABEL,
  };
  process.env.AXO_SOCKET = "/tmp/axo-remote-test.sock";
  process.env.AXO_REMOTE_HOST_ID = "11111111-2222-4333-8444-555555555555";
  process.env.AXO_REMOTE_SESSION_ID = "66666666-7777-4888-8999-aaaaaaaaaaaa";
  process.env.AXO_REMOTE_HOST_LABEL = "Other Mac";
  try {
    await axoPiExtension(remotePi);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  assert.ok(remoteRegistered.length > 0, "remote view registers its own provider");
  assert.ok(!remoteRegistered.includes("axo-cloud"), "remote view must not register Axo Cloud");
  assert.ok(!remoteCommands.includes("axo-models-refresh"));
});

test("env-only AXO_CLOUD_MODEL_TOKEN resolves through Pi's $ interpolation", async t => {
  const directory = await mkdtemp(join(tmpdir(), "pi-axo-cloud-env-only-"));
  const agentDir = join(directory, "agent");
  await mkdir(agentDir, { recursive: true });
  t.after(() => rm(directory, { recursive: true, force: true }));

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.headers.authorization !== `Bearer ${TEST_MODEL_TOKEN}`) {
      sendJson(res, 401, { error: { message: "unauthorized", type: "authentication_error" } });
      return;
    }
    if (req.method === "GET" && url.pathname === "/inference/v1/models") {
      sendJson(res, 200, {
        object: "list",
        data: [{ id: AXO_CLOUD_AUTOMODEL_ID }, { id: "anthropic/claude-sonnet-4-6" }],
      });
      return;
    }
    sendJson(res, 404, { error: { message: "not found", type: "invalid_request_error" } });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}/inference/v1`;

  const saved = {
    AXO_CLOUD_BASE_URL: process.env.AXO_CLOUD_BASE_URL,
    AXO_CLOUD_MODEL_TOKEN: process.env.AXO_CLOUD_MODEL_TOKEN,
    AXO_CLOUD_PINNED_PROVIDERS: process.env.AXO_CLOUD_PINNED_PROVIDERS,
    AXO_PI_BRIDGE_SOCKET: process.env.AXO_PI_BRIDGE_SOCKET,
    AXO_SOCKET: process.env.AXO_SOCKET,
    AXO_PI_SESSION_FILE: process.env.AXO_PI_SESSION_FILE,
    AXO_SESSION_ID: process.env.AXO_SESSION_ID,
    AXO_PANE_ID: process.env.AXO_PANE_ID,
    AXO_PI_BRIDGE_TOKEN: process.env.AXO_PI_BRIDGE_TOKEN,
    AXO_REMOTE_HOST_ID: process.env.AXO_REMOTE_HOST_ID,
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
  };
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  for (const key of [
    "AXO_PI_BRIDGE_SOCKET",
    "AXO_SOCKET",
    "AXO_PI_SESSION_FILE",
    "AXO_SESSION_ID",
    "AXO_PANE_ID",
    "AXO_PI_BRIDGE_TOKEN",
    "AXO_REMOTE_HOST_ID",
    "AXO_CLOUD_PINNED_PROVIDERS",
  ]) {
    delete process.env[key];
  }
  process.env.AXO_CLOUD_BASE_URL = baseUrl;
  process.env.AXO_CLOUD_MODEL_TOKEN = TEST_MODEL_TOKEN;
  process.env.PI_CODING_AGENT_DIR = agentDir;

  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  const settingsManager = SettingsManager.inMemory();
  const sessionManager = SessionManager.create(directory, join(directory, "sessions"));
  const resourceLoader = new DefaultResourceLoader({
    cwd: directory,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [axoPiExtension],
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd: directory,
    agentDir,
    modelRuntime,
    sessionManager,
    settingsManager,
    resourceLoader,
    noTools: "all",
  });
  t.after(() => session.dispose());
  const ui = new Proxy(
    { notify: () => undefined },
    { get: (target, key) => (key in target ? target[key as "notify"] : key === "then" ? undefined : () => undefined) },
  ) as unknown as ExtensionUIContext;
  await session.bindExtensions({ uiContext: ui, mode: "tui" });

  const auth = await modelRuntime.getAuth("axo-cloud");
  assert.ok(auth, "env token configures axo-cloud auth");
  assert.equal(auth.auth.apiKey, TEST_MODEL_TOKEN, "$AXO_CLOUD_MODEL_TOKEN resolves to the env value");
  const refreshed = await modelRuntime.refresh({ providers: [AXO_CLOUD_PROVIDER_ID], force: true });
  assert.equal(refreshed.errors.size, 0);
  assert.deepEqual(
    modelRuntime.getModels(AXO_CLOUD_PROVIDER_ID).map(model => model.id),
    [AXO_CLOUD_AUTOMODEL_ID, "anthropic/claude-sonnet-4-6"],
  );
});

test("end-to-end Pi SDK integration against mock /inference/v1 and /inference/providers/:provider/v1 gateway (streaming, reasoning, tool calls, refresh, error envelope)", async t => {
  const directory = await mkdtemp(join(tmpdir(), "pi-axo-cloud-e2e-"));
  const agentDir = join(directory, "agent");
  await mkdir(agentDir, { recursive: true });
  t.after(() => rm(directory, { recursive: true, force: true }));

  const recordedRequests: Array<{ method: string; path: string; auth: string | undefined; body?: Record<string, unknown> }> = [];
  let gatewayModels = [
    { id: AXO_CLOUD_AUTOMODEL_ID, object: "model", owned_by: "axo" },
    { id: "anthropic/claude-sonnet-4-6", object: "model", owned_by: "anthropic" },
    { id: "openai/gpt-5", object: "model", owned_by: "openai" },
  ];
  let completionTurn = 0;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const auth = req.headers.authorization;
    if (auth !== `Bearer ${TEST_MODEL_TOKEN}`) {
      sendJson(res, 401, {
        error: { message: "Invalid model token", type: "authentication_error", code: "invalid_api_key" },
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/inference/v1/models") {
      recordedRequests.push({ method: "GET", path: url.pathname, auth });
      sendJson(res, 200, { object: "list", data: gatewayModels });
      return;
    }

    if (req.method === "GET" && url.pathname === "/inference/providers/anthropic/v1/models") {
      recordedRequests.push({ method: "GET", path: url.pathname, auth });
      sendJson(res, 200, {
        object: "list",
        data: [{ id: "claude-sonnet-4-6", object: "model", owned_by: "anthropic" }],
      });
      return;
    }

    if (req.method === "POST" && (url.pathname === "/inference/v1/chat/completions" || url.pathname === "/inference/providers/anthropic/v1/chat/completions")) {
      const raw = await readRequestBody(req);
      const body = JSON.parse(raw) as Record<string, unknown>;
      recordedRequests.push({ method: "POST", path: url.pathname, auth, body });

      assert.equal(body.stream, true, "Pi streams chat completions");
      assert.deepEqual(body.stream_options, { include_usage: true }, "include_usage must be requested");

      const messages = Array.isArray(body.messages) ? (body.messages as Array<Record<string, unknown>>) : [];
      const hasToolResult = messages.some(message => message.role === "tool");

      if (url.pathname === "/inference/providers/anthropic/v1/chat/completions") {
        assert.equal(body.model, "claude-sonnet-4-6");
        writeSse(res, [
          {
            id: "chatcmpl-pinned",
            object: "chat.completion.chunk",
            created: 1700000000,
            model: "claude-sonnet-4-6",
            choices: [{ index: 0, delta: { role: "assistant", content: "Pinned OK" }, finish_reason: null }],
          },
          {
            id: "chatcmpl-pinned",
            object: "chat.completion.chunk",
            created: 1700000000,
            model: "claude-sonnet-4-6",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
          },
        ]);
        return;
      }

      completionTurn += 1;
      if (completionTurn === 1 && !hasToolResult) {
        // Turn 1: stream reasoning_content + tool_call chunks.
        writeSse(res, [
          {
            id: "chatcmpl-1",
            object: "chat.completion.chunk",
            created: 1700000000,
            model: body.model,
            choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "Let me check the echo tool." }, finish_reason: null }],
          },
          {
            id: "chatcmpl-1",
            object: "chat.completion.chunk",
            created: 1700000000,
            model: body.model,
            choices: [{
              index: 0,
              delta: {
                tool_calls: [{ index: 0, id: "call_echo_1", type: "function", function: { name: "echo_ping", arguments: "{\"value\":" } }],
              },
              finish_reason: null,
            }],
          },
          {
            id: "chatcmpl-1",
            object: "chat.completion.chunk",
            created: 1700000000,
            model: body.model,
            choices: [{
              index: 0,
              delta: {
                tool_calls: [{ index: 0, function: { arguments: "\"hello-cloud\"}" } }],
              },
              finish_reason: null,
            }],
          },
          {
            id: "chatcmpl-1",
            object: "chat.completion.chunk",
            created: 1700000000,
            model: body.model,
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
            usage: { prompt_tokens: 40, completion_tokens: 15, total_tokens: 55 },
          },
        ]);
        return;
      }

      // Turn 2 (after tool execution): stream final text + usage.
      writeSse(res, [
        {
          id: "chatcmpl-2",
          object: "chat.completion.chunk",
          created: 1700000001,
          model: body.model,
          choices: [{ index: 0, delta: { role: "assistant", content: "Cloud tool says: " }, finish_reason: null }],
        },
        {
          id: "chatcmpl-2",
          object: "chat.completion.chunk",
          created: 1700000001,
          model: body.model,
          choices: [{ index: 0, delta: { content: "echoed:hello-cloud" }, finish_reason: null }],
        },
        {
          id: "chatcmpl-2",
          object: "chat.completion.chunk",
          created: 1700000001,
          model: body.model,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 70, completion_tokens: 10, total_tokens: 80 },
        },
      ]);
      return;
    }

    sendJson(res, 404, {
      error: { message: `Unknown inference route: ${url.pathname}`, type: "invalid_request_error", code: "not_found" },
    });
  });

  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}/inference/v1`;

  // Store the model token in Pi's auth.json (the exact way `axo models token create` does).
  await writeFile(
    join(agentDir, "auth.json"),
    JSON.stringify({
      [AXO_CLOUD_PROVIDER_ID]: { type: "api_key", key: TEST_MODEL_TOKEN },
      "axo-cloud-anthropic": { type: "api_key", key: TEST_MODEL_TOKEN },
    }),
    { mode: 0o600 },
  );

  const savedEnv = {
    AXO_CLOUD_BASE_URL: process.env.AXO_CLOUD_BASE_URL,
    AXO_CLOUD_MODEL_TOKEN: process.env.AXO_CLOUD_MODEL_TOKEN,
    AXO_CLOUD_PINNED_PROVIDERS: process.env.AXO_CLOUD_PINNED_PROVIDERS,
    AXO_PI_BRIDGE_SOCKET: process.env.AXO_PI_BRIDGE_SOCKET,
    AXO_SOCKET: process.env.AXO_SOCKET,
    AXO_PI_SESSION_FILE: process.env.AXO_PI_SESSION_FILE,
    AXO_SESSION_ID: process.env.AXO_SESSION_ID,
    AXO_PANE_ID: process.env.AXO_PANE_ID,
    AXO_PI_BRIDGE_TOKEN: process.env.AXO_PI_BRIDGE_TOKEN,
    AXO_REMOTE_HOST_ID: process.env.AXO_REMOTE_HOST_ID,
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
  };
  t.after(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  delete process.env.AXO_PI_BRIDGE_SOCKET;
  delete process.env.AXO_SOCKET;
  delete process.env.AXO_PI_SESSION_FILE;
  delete process.env.AXO_SESSION_ID;
  delete process.env.AXO_PANE_ID;
  delete process.env.AXO_PI_BRIDGE_TOKEN;
  delete process.env.AXO_REMOTE_HOST_ID;
  delete process.env.AXO_CLOUD_MODEL_TOKEN; // Force auth.json resolution!
  process.env.AXO_CLOUD_BASE_URL = baseUrl;
  process.env.AXO_CLOUD_PINNED_PROVIDERS = "anthropic";
  process.env.PI_CODING_AGENT_DIR = agentDir;

  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  const settingsManager = SettingsManager.inMemory();
  const sessionManager = SessionManager.create(directory, join(directory, "sessions"));

  let toolExecutedWith: string | undefined;
  const toolExtension = (pi: ExtensionAPI) => {
    pi.registerTool({
      name: "echo_ping",
      label: "Echo Ping",
      description: "Echo a test value",
      parameters: Type.Object({ value: Type.String() }),
      async execute(_toolCallId, params) {
        toolExecutedWith = params.value;
        return {
          content: [{ type: "text", text: `echoed:${params.value}` }],
          details: { value: params.value },
        };
      },
    });
  };

  const resourceLoader = new DefaultResourceLoader({
    cwd: directory,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [axoPiExtension, toolExtension],
  });
  await resourceLoader.reload();

  const { session } = await createAgentSession({
    cwd: directory,
    agentDir,
    modelRuntime,
    sessionManager,
    settingsManager,
    resourceLoader,
    noTools: "builtin",
  });
  t.after(() => session.dispose());

  const notices: string[] = [];
  const ui = new Proxy(
    { notify: (message: string) => { notices.push(message); } },
    { get: (target, key) => (key in target ? target[key as "notify"] : key === "then" ? undefined : () => undefined) },
  ) as unknown as ExtensionUIContext;
  await session.bindExtensions({ uiContext: ui, mode: "tui" });

  // Refresh discovers live models from both /inference/v1/models and /inference/providers/anthropic/v1/models.
  const refreshResult = await modelRuntime.refresh({ providers: [AXO_CLOUD_PROVIDER_ID, "axo-cloud-anthropic"], force: true });
  assert.equal(refreshResult.errors.size, 0);

  const cloudModels = modelRuntime.getModels(AXO_CLOUD_PROVIDER_ID);
  assert.deepEqual(
    cloudModels.map(m => m.id),
    [AXO_CLOUD_AUTOMODEL_ID, "anthropic/claude-sonnet-4-6", "openai/gpt-5"],
  );
  const pinnedModels = modelRuntime.getModels("axo-cloud-anthropic");
  assert.deepEqual(pinnedModels.map(m => m.id), ["claude-sonnet-4-6"]);

  // Run a full streaming + reasoning + tool-call + tool-result conversation through axo-auto/automodel.
  const automodel = modelRuntime.getModel(AXO_CLOUD_PROVIDER_ID, AXO_CLOUD_AUTOMODEL_ID);
  assert.ok(automodel);
  await session.setModel(automodel);
  assert.equal(session.model?.id, AXO_CLOUD_AUTOMODEL_ID);
  await session.prompt("Call echo_ping with hello-cloud");
  await session.waitForIdle();

  assert.equal(toolExecutedWith, "hello-cloud");
  const assistantMessages = session.sessionManager
    .getEntries()
    .flatMap(entry =>
      entry.type === "message" && entry.message.role === "assistant" && Array.isArray(entry.message.content)
        ? [entry.message]
        : [],
    );

  assert.equal(assistantMessages.length, 2, "expected tool-call turn and final answer turn");
  const firstBlocks = assistantMessages[0]!.content;
  assert.ok(
    firstBlocks.some(block => block.type === "thinking" && block.thinking.includes("echo tool")),
    "reasoning_content should stream into Pi thinking block",
  );
  assert.ok(
    firstBlocks.some(block => block.type === "toolCall" && block.name === "echo_ping"),
    "streamed tool_calls should parse into Pi toolCall block",
  );
  const finalBlocks = assistantMessages[1]!.content;
  assert.ok(
    finalBlocks.some(block => block.type === "text" && block.text.includes("echoed:hello-cloud")),
    "final streamed assistant text should appear",
  );

  // Also verify provider-pinned endpoint (/inference/providers/anthropic/v1) with bare model ID.
  const pinnedModel = modelRuntime.getModel("axo-cloud-anthropic", "claude-sonnet-4-6");
  assert.ok(pinnedModel);
  await session.setModel(pinnedModel);
  assert.equal(session.model?.id, "claude-sonnet-4-6");
  await session.prompt("Say Pinned OK");
  await session.waitForIdle();
  const pinnedRequest = recordedRequests.find(req => req.path === "/inference/providers/anthropic/v1/chat/completions");
  assert.ok(pinnedRequest, "provider-pinned completion should hit /inference/providers/anthropic/v1/chat/completions");

  // Add a brand-new model on the Cloud gateway and verify live refresh picks it up without restarting Pi.
  gatewayModels = [
    ...gatewayModels,
    { id: "xai/grok-4", object: "model", owned_by: "xai" },
  ];
  const refreshCommand = session.extensionRunner.getCommand("axo-models-refresh");
  assert.ok(refreshCommand, "/axo-models-refresh command must be registered");
  await modelRuntime.refresh({ providers: [AXO_CLOUD_PROVIDER_ID], force: true });
  assert.ok(
    modelRuntime.getModels(AXO_CLOUD_PROVIDER_ID).some(m => m.id === "xai/grok-4"),
    "new Cloud model must appear after refresh without upgrading harness",
  );
});
