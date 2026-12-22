import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { mcpfsStatusSchema } from "@axo/protocol";
import { Keyring } from "../src/auth/keys";
import { formatSessionToken, newSessionToken } from "../src/auth/session";
import { harness, signIn } from "./harness";
import { CallLog } from "../src/audit/call-log";
import { RETIRED_APPS_MESSAGE } from "../src/http/activity";
import { CLOUD_MCPFS_TIMEOUT_MS, CLOUD_TOOL_TIMEOUT_MS } from "../src/cloud-agent/cloud-tools";
import { createCloudTools } from "../src/mcp/cloud-tools-bridge";
import { McpfsConnection } from "../src/mcpfs/connection";
import { MCPFS_CALLBACK_URL, McpfsEndpointError, normalizeMcpfsEndpoint } from "../src/mcpfs/oauth";
import { MCPFS_FLOW_COOKIE, completeMcpfsSignIn, serveMcpfs, startMcpfsSignIn } from "../src/http/mcpfs";
import { sqlStorage } from "./sql-storage";

const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "cloudflare:workers") {
      return { url: "data:text/javascript,export class RpcTarget {}; export class DurableObject {}; export class WorkerEntrypoint {}", shortCircuit: true };
    }
    return next(specifier, context);
  },
});
const { AccountApps } = await import("../src/apps/account");
hook.deregister();

const ACCOUNT = "cdd8b0b9-f50a-42d2-8a9a-1eb58870042e";
const HOST = "2b6fd6d0-393e-4fa8-bc1a-0dc4294ac468";
const SESSION = "a74b2d64-2480-437f-b1c8-ec0da2e54ea2";
const GENERATION = "3ce68fda-2545-4497-9dd6-5a3301aa4171";
const SECRET = "mcpfs-test-keyring-secret-at-least-thirty-two-bytes";

type FakeToolDef = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  _meta?: Record<string, unknown>;
};

class FakeMcpfsServer {
  readonly origin: string;
  readonly url: string;
  requireAuth = true;
  /** Mirrors live https://leostera.mcpfs.xyz when set to ["authorization_code"]. */
  grantTypesSupported: string[] | undefined = ["authorization_code"];
  /** Rejects refresh_token in DCR even when grant_types_supported is omitted. */
  rejectRefreshInDcr = true;
  issueRefreshTokens = false;
  tokenLifetime = 3600;
  expectedRedirectUri = MCPFS_CALLBACK_URL;
  upstreamErrorByTool = new Map<string, string>();
  hangTools = new Set<string>();
  tools: FakeToolDef[] = [
    {
      name: "linear__list_issues",
      description: "List issues from Linear.",
      inputSchema: { type: "object", properties: { team: { type: "string" } } },
      _meta: { mcpfs: { server: "linear", url: "https://mcp.linear.app/mcp" } },
    },
    {
      name: "shotkit__render_video",
      description: "Render a video composition in ShotKit.",
      inputSchema: { type: "object", properties: { project: { type: "string" } } },
      _meta: { mcpfs: { server: "shotkit", url: "https://shotkit.example.test/mcp" } },
    },
    {
      name: "axo__hosts_list",
      description: "List paired Axo hosts.",
      inputSchema: { type: "object", properties: {} },
      _meta: { mcpfs: { server: "axo", url: "https://axo.leostera.dev/mcp" } },
    },
    {
      name: "axo__agents_list",
      description: "List managed Axo agents.",
      inputSchema: { type: "object", properties: {} },
      _meta: { mcpfs: { server: "axo", url: "https://axo.leostera.dev/mcp" } },
    },
  ];
  readonly dcrRequests: Array<Record<string, unknown>> = [];
  readonly toolCalls: Array<{ name: string; args: unknown; token: string | null }> = [];
  readonly tokenRequests: URLSearchParams[] = [];
  readonly clients = new Set<string>();
  private readonly codes = new Map<string, { challenge: string; clientId: string; used: boolean }>();
  private readonly accessTokens = new Set<string>();
  private readonly refreshTokens = new Set<string>();

  constructor(host = "leostera.mcpfs.xyz") {
    this.origin = `https://${host}`;
    this.url = `${this.origin}/mcp`;
  }

  approve(authorizeUrl: string): URL {
    const url = new URL(authorizeUrl);
    assert.equal(url.origin, this.origin);
    assert.equal(url.pathname, "/oauth/authorize");
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    const challenge = url.searchParams.get("code_challenge");
    const clientId = url.searchParams.get("client_id");
    const redirectUri = url.searchParams.get("redirect_uri");
    const state = url.searchParams.get("state");
    assert.ok(challenge && clientId && redirectUri && state);
    const code = randomBytes(12).toString("hex");
    this.codes.set(code, { challenge, clientId, used: false });
    const back = new URL(redirectUri);
    back.searchParams.set("code", code);
    back.searchParams.set("state", state);
    return back;
  }

  revokeAccessTokens(): void {
    this.accessTokens.clear();
  }

  leaks(text: string): boolean {
    return [...this.accessTokens, ...this.refreshTokens].some((secret) => text.includes(secret));
  }

  fetcher(): typeof fetch {
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const response = await this.handle(request, init?.signal ?? undefined);
      return response ?? new Response("not found", { status: 404 });
    }) as typeof fetch;
  }

  async handle(request: Request, signal?: AbortSignal): Promise<Response | undefined> {
    const url = new URL(request.url);
    if (url.origin !== this.origin) return undefined;
    const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json", ...headers },
      });

    if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
      return json({
        resource: this.url,
        authorization_servers: [this.origin],
        bearer_methods_supported: ["header"],
        scopes_supported: ["mcp"],
      });
    }
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return json({
        issuer: this.origin,
        authorization_endpoint: `${this.origin}/oauth/authorize`,
        token_endpoint: `${this.origin}/oauth/token`,
        registration_endpoint: `${this.origin}/oauth/register`,
        response_types_supported: ["code"],
        ...(this.grantTypesSupported ? { grant_types_supported: this.grantTypesSupported } : {}),
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
        scopes_supported: ["mcp"],
      });
    }
    if (url.pathname === "/oauth/register" && request.method === "POST") {
      const body = (await request.json()) as { redirect_uris?: string[]; grant_types?: string[] };
      this.dcrRequests.push(body);
      assert.deepEqual(body.redirect_uris, [this.expectedRedirectUri]);
      if (this.rejectRefreshInDcr && Array.isArray(body.grant_types) && body.grant_types.includes("refresh_token")) {
        return json({ error: "invalid_client_metadata", error_description: "unsupported grant_type refresh_token" }, 400);
      }
      const clientId = `mcpfs-client-${randomBytes(4).toString("hex")}`;
      this.clients.add(clientId);
      return json({ ...body, client_id: clientId }, 201);
    }
    if (url.pathname === "/oauth/token" && request.method === "POST") {
      const form = new URLSearchParams(await request.text());
      this.tokenRequests.push(form);
      if (!this.clients.has(form.get("client_id") ?? "")) {
        return json({ error: "invalid_client" }, 401);
      }
      if (form.get("grant_type") === "authorization_code") {
        const entry = this.codes.get(form.get("code") ?? "");
        const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
        if (!entry || entry.used || entry.challenge !== challenge || entry.clientId !== form.get("client_id")) {
          return json({ error: "invalid_grant" }, 400);
        }
        entry.used = true;
        return json(this.issueTokens());
      }
      if (form.get("grant_type") === "refresh_token") {
        const token = form.get("refresh_token") ?? "";
        if (!this.refreshTokens.delete(token)) {
          return json({ error: "invalid_grant" }, 400);
        }
        return json(this.issueTokens());
      }
      return json({ error: "unsupported_grant_type" }, 400);
    }
    if (url.pathname === "/mcp" && request.method === "POST") {
      const token = /^Bearer (.+)$/.exec(request.headers.get("Authorization") ?? "")?.[1] ?? null;
      if (this.requireAuth && (!token || !this.accessTokens.has(token))) {
        return json(
          { error: "unauthorized" },
          401,
          { "WWW-Authenticate": `Bearer resource_metadata="${this.origin}/.well-known/oauth-protected-resource/mcp"` },
        );
      }
      const message = (await request.json()) as { id?: number; method: string; params?: { name?: string; arguments?: unknown } };
      if (message.id === undefined) return new Response(null, { status: 202 });
      if (message.method === "initialize") {
        return json(
          { jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "mcpfs", version: "1.0.0" } } },
          200,
          { "Mcp-Session-Id": "mcpfs-session-1" },
        );
      }
      if (message.method === "tools/list") {
        return json({ jsonrpc: "2.0", id: message.id, result: { tools: this.tools } });
      }
      if (message.method === "tools/call") {
        const name = message.params?.name ?? "";
        this.toolCalls.push({ name, args: message.params?.arguments, token });
        if (this.hangTools.has(name)) {
          return new Promise<Response>((_, reject) => {
            if (signal?.aborted) {
              reject(signal.reason ?? new Error("aborted"));
              return;
            }
            signal?.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), { once: true });
          });
        }
        const errText = this.upstreamErrorByTool.get(name);
        const result = errText
          ? { isError: true, content: [{ type: "text", text: errText }] }
          : { content: [{ type: "text", text: JSON.stringify({ invoked: name, args: message.params?.arguments }) }] };
        return json({ jsonrpc: "2.0", id: message.id, result });
      }
      return json({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
    }
    return json({ error: "not found" }, 404);
  }

  private issueTokens() {
    const accessToken = `mcpfs-at-${randomBytes(12).toString("hex")}`;
    this.accessTokens.add(accessToken);
    if (this.issueRefreshTokens) {
      const refreshToken = `mcpfs-rt-${randomBytes(12).toString("hex")}`;
      this.refreshTokens.add(refreshToken);
      return { access_token: accessToken, refresh_token: refreshToken, token_type: "Bearer", expires_in: this.tokenLifetime };
    }
    return { access_token: accessToken, token_type: "Bearer", expires_in: this.tokenLifetime };
  }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 60; i++) await Promise.resolve();
}

async function completeSignIn(connection: McpfsConnection, server: FakeMcpfsServer, signInUrl: string) {
  const nonce = new URL(signInUrl).searchParams.get("flow");
  assert.ok(nonce);
  const opened = await connection.openFlow(nonce);
  assert.ok(opened);
  const callback = server.approve(opened.authorizeUrl);
  const code = callback.searchParams.get("code");
  assert.ok(code);
  return connection.completeFlow(opened.nonce, code);
}

test("normalizeMcpfsEndpoint normalizes bare origins and blocks SSRF and self-origin loops", () => {
  assert.deepEqual(normalizeMcpfsEndpoint("https://leostera.mcpfs.xyz"), {
    endpointUrl: "https://leostera.mcpfs.xyz/mcp",
    dashboardUrl: "https://leostera.mcpfs.xyz/mcp_servers",
  });
  assert.deepEqual(normalizeMcpfsEndpoint("https://custom.example.com/custom/mcp/"), {
    endpointUrl: "https://custom.example.com/custom/mcp",
    dashboardUrl: "https://custom.example.com/mcp_servers",
  });
  for (const invalid of [
    "",
    "http://leostera.mcpfs.xyz/mcp",
    "https://user:pass@leostera.mcpfs.xyz/mcp",
    "https://localhost/mcp",
    "https://127.0.0.1/mcp",
    "https://169.254.169.254/latest/meta-data",
    "https://10.0.0.5/mcp",
    "https://192.168.1.10/mcp",
    "https://[::1]/mcp",
    "https://axo.leostera.dev/mcp",
  ]) {
    assert.throws(() => normalizeMcpfsEndpoint(invalid), McpfsEndpointError, invalid);
  }
});

test("McpfsConnection handles non-refreshable OAuth (grant_types_supported=['authorization_code']), seals secrets, and deduplicates self-mount", async () => {
  const server = new FakeMcpfsServer("leostera.mcpfs.xyz");
  const sql = sqlStorage();
  const keys = Keyring.legacy(SECRET);
  const log = new CallLog(sql, keys, ACCOUNT);
  const bg: Promise<unknown>[] = [];
  let now = 1_700_000_000_000;

  const connection = new McpfsConnection({
    sql,
    keys,
    accountId: ACCOUNT,
    fetcher: server.fetcher(),
    waitUntil: (promise) => { bg.push(promise); },
    log,
    now: () => now,
  });

  assert.equal(connection.isConnected(), false);
  assert.equal(connection.status().state, "disconnected");

  const connected = await connection.connect("https://leostera.mcpfs.xyz");
  assert.ok(connected.signInUrl);
  assert.equal(connected.status.state, "needsSignIn");
  assert.equal(connected.status.endpointUrl, "https://leostera.mcpfs.xyz/mcp");
  assert.equal(connected.status.dashboardUrl, "https://leostera.mcpfs.xyz/mcp_servers");
  assert.deepEqual(server.dcrRequests[0]?.grant_types, ["authorization_code"]);

  const completed = await completeSignIn(connection, server, connected.signInUrl);
  assert.deepEqual(completed, { ok: true });

  const status = mcpfsStatusSchema.parse(connection.status());
  assert.equal(status.connected, true);
  assert.equal(status.state, "ready");
  assert.equal(status.servers.length, 3);
  const axoServer = status.servers.find((s) => s.name === "axo");
  assert.equal(axoServer?.nativeInAxoCloud, true);
  assert.equal(status.servers.find((s) => s.name === "linear")?.nativeInAxoCloud, undefined);

  // Credentials stay sealed in SQLite and never leak into status snapshots.
  const rawRow = sql.exec("SELECT * FROM mcpfs_connection WHERE singleton = 1").toArray();
  assert.equal(server.leaks(JSON.stringify(rawRow)), false);
  assert.equal(server.leaks(JSON.stringify(status)), false);

  // Self-mount deduplication: default search excludes axo, explicit server: "axo" includes it.
  const defaultAll = connection.searchCloudTools({ query: "" });
  assert.deepEqual(defaultAll.tools.map((t) => `${t.server}.${t.tool}`), ["linear.list_issues", "shotkit.render_video"]);
  const defaultHosts = connection.searchCloudTools({ query: "hosts" });
  assert.equal(defaultHosts.total, 0);
  const explicitAxo = connection.searchCloudTools({ server: "axo", query: "hosts" });
  assert.deepEqual(explicitAxo.tools.map((t) => `${t.server}.${t.tool}`), ["axo.hosts_list"]);

  // Normal upstream tool error (even mentioning "401 Unauthorized") NEVER drops Axo's mcpfs grant.
  server.upstreamErrorByTool.set("shotkit__render_video", "ShotKit API error: 401 Unauthorized — re-auth ShotKit");
  const upstreamErr = (await connection.callCloudTool({
    hostId: HOST,
    sessionId: SESSION,
    callId: crypto.randomUUID(),
    server: "shotkit",
    tool: "render_video",
    args: { project: "demo" },
  })) as { isError: boolean; error: string; dashboardUrl?: string };
  assert.equal(upstreamErr.isError, true);
  assert.match(upstreamErr.error, /401 Unauthorized/);
  assert.equal(upstreamErr.dashboardUrl, "https://leostera.mcpfs.xyz/mcp_servers");
  assert.equal(connection.status().state, "ready", "upstream isError must never invalidate Axo's mcpfs OAuth grant");

  // Subsequent call still works with the exact same grant!
  const okResult = await connection.callCloudTool({
    hostId: HOST,
    sessionId: SESSION,
    callId: crypto.randomUUID(),
    server: "linear",
    tool: "list_issues",
    args: { team: "AXO" },
  });
  assert.deepEqual(okResult, { invoked: "linear__list_issues", args: { team: "AXO" } });

  // Actual HTTP 401 from mcpfs gateway itself (with no refresh token) cleanly transitions to needsSignIn.
  server.revokeAccessTokens();
  await assert.rejects(
    connection.callCloudTool({
      hostId: HOST,
      sessionId: SESSION,
      callId: crypto.randomUUID(),
      server: "linear",
      tool: "list_issues",
      args: {},
    }),
    /Settings → Integrations/,
  );
  assert.equal(connection.status().state, "needsSignIn");
  assert.equal(connection.isConnected(), false);

  // Call log hash chain remains intact and verified.
  const chain = await log.verify();
  assert.equal(chain.verified, true);
  assert.ok(chain.events >= 6);

  // Disconnect clears all stored connection state.
  const disconnected = connection.disconnect();
  assert.equal(disconnected.state, "disconnected");
  assert.equal(disconnected.connected, false);
  assert.equal(disconnected.endpointUrl, null);
  now += 1000;
});

test("McpfsConnection refreshes rotating refresh tokens on HTTP 401 and retries the gateway-rejected call once", async () => {
  const server = new FakeMcpfsServer("refreshable.mcpfs.xyz");
  server.grantTypesSupported = ["authorization_code", "refresh_token"];
  server.rejectRefreshInDcr = false;
  server.issueRefreshTokens = true;

  const sql = sqlStorage();
  const keys = Keyring.legacy(SECRET);
  const connection = new McpfsConnection({
    sql,
    keys,
    accountId: ACCOUNT,
    fetcher: server.fetcher(),
    waitUntil: () => undefined,
  });

  const started = await connection.connect(server.url);
  assert.ok(started.signInUrl);
  assert.deepEqual(server.dcrRequests[0]?.grant_types, ["authorization_code", "refresh_token"]);
  assert.deepEqual(await completeSignIn(connection, server, started.signInUrl), { ok: true });

  // Force an HTTP 401 from mcpfs; single-flight refresh renews the grant and the call succeeds.
  server.revokeAccessTokens();
  const result = await connection.callCloudTool({
    hostId: HOST,
    sessionId: SESSION,
    callId: crypto.randomUUID(),
    server: "linear",
    tool: "list_issues",
    args: { team: "ENG" },
  });
  assert.deepEqual(result, { invoked: "linear__list_issues", args: { team: "ENG" } });
  assert.equal(server.tokenRequests.filter((f) => f.get("grant_type") === "refresh_token").length, 1);
  assert.equal(connection.status().state, "ready");
});

test("Cloud tools expose mcpfs_servers/mcpfs_search/mcpfs_call when connected with 120s timeout and suppress unsigned builtin apps", async (t) => {
  const server = new FakeMcpfsServer("leostera.mcpfs.xyz");
  server.requireAuth = false;
  const sql = sqlStorage();
  const keys = Keyring.legacy(SECRET);
  const log = new CallLog(sql, keys, ACCOUNT);
  const connection = new McpfsConnection({
    sql,
    keys,
    accountId: ACCOUNT,
    fetcher: server.fetcher(),
    waitUntil: () => undefined,
    log,
  });
  await connection.connect(server.url);
  assert.equal(connection.isConnected(), true);

  // Verify AccountApps exposes only native account tools (no built-in apps).
  const apps = new AccountApps({
    accountId: ACCOUNT,
    loader: {} as never,
    hosts: () => [{ hostId: HOST, hostGeneration: GENERATION, label: "Studio", linkedAt: 1 }],
    presence: async () => ({ online: true, hostGeneration: GENERATION }),
    callHost: async () => { throw new Error("unused"); },
    waitUntil: () => undefined,
    log,
  });
  assert.equal(apps.cloudTools().some((tool) => tool.service === "apps.gmail"), false, "legacy built-in apps are retired");

  const mcpfsCalls: Array<Record<string, unknown>> = [];
  const cancellations: string[] = [];
  const controller = new AbortController();
  const manager = {
    clientHosts: async () => [{ hostId: HOST, hostGeneration: GENERATION, label: "Studio", hostKind: "macos" }],
    listCloudAppTools: async () => apps.cloudTools(),
    callCloudAppTool: async () => ({ ok: true }),
    cancelCloudAppTool: async () => undefined,
    listCloudMcpfsServers: async () => connection.cloudServers(),
    searchCloudMcpfsTools: async (query: Parameters<McpfsConnection["searchCloudTools"]>[0]) => connection.searchCloudTools(query),
    callCloudMcpfsTool: async (input: Parameters<McpfsConnection["callCloudTool"]>[0]) => {
      mcpfsCalls.push(input as unknown as Record<string, unknown>);
      return connection.callCloudTool(input);
    },
    cancelCloudMcpfsTool: async (callId: string) => {
      cancellations.push(callId);
      connection.cancelCloudTool(callId);
    },
    cloudProjectRequest: async () => ({ result: { revision: 1, projects: [] } }),
    supervisionsList: async () => [],
    coordinatorProject: async () => null,
  };
  const exports = {
    AxoAccountDirectory: { getByName: () => manager },
    AxoHostDO: { getByName: () => ({ presence: async () => ({ online: true, hostGeneration: GENERATION }) }) },
    AxoAssetsDO: { getByName: () => ({ list: async () => ({ assets: [], next: null, usage: { bytes: 0, count: 0 } }) }) },
  };
  const tools = await createCloudTools({
    accountId: ACCOUNT,
    hostId: HOST,
    sessionId: SESSION,
    env: {} as Env,
    exports,
    signal: controller.signal,
  });

  const names = tools.definitions.map((d) => d.name);
  assert.ok(names.includes("mcpfs_servers"));
  assert.ok(names.includes("mcpfs_search"));
  assert.ok(names.includes("mcpfs_call"));
  assert.ok(tools.definitions.length < 120, "compact cloud surface stays below 120-tool threshold");

  const serversResult = JSON.parse(await tools.call("mcpfs_servers", {})) as { connected: boolean; servers: Array<{ name: string; nativeInAxoCloud?: boolean }> };
  assert.equal(serversResult.connected, true);
  assert.equal(serversResult.servers.find((s) => s.name === "axo")?.nativeInAxoCloud, true);

  const searchResult = JSON.parse(await tools.call("mcpfs_search", { query: "video" })) as { tools: Array<{ server: string; tool: string }> };
  assert.deepEqual(searchResult.tools.map((tool) => `${tool.server}.${tool.tool}`), ["shotkit.render_video"]);

  const callResult = JSON.parse(await tools.call("mcpfs_call", {
    server: "linear",
    tool: "list_issues",
    arguments: { team: "CORE" },
  })) as { invoked: string; args: Record<string, unknown> };
  assert.deepEqual(callResult, { invoked: "linear__list_issues", args: { team: "CORE" } });
  assert.equal(mcpfsCalls.at(-1)?.timeoutMs, CLOUD_MCPFS_TIMEOUT_MS);

  // 120s timeout survives past the legacy 30s CLOUD_TOOL_TIMEOUT_MS and cancels cleanly at 120s.
  server.hangTools.add("shotkit__render_video");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let resolved = false;
  const slow = tools.call("mcpfs_call", {
    server: "shotkit",
    tool: "render_video",
    arguments: { project: "long-render" },
  }).then((text) => {
    resolved = true;
    return text;
  });
  await settle();
  t.mock.timers.tick(CLOUD_TOOL_TIMEOUT_MS + 30_000);
  await settle();
  assert.equal(resolved, false, "mcpfs_call must not time out at legacy 30s or 60s");
  t.mock.timers.tick(CLOUD_MCPFS_TIMEOUT_MS - (CLOUD_TOOL_TIMEOUT_MS + 30_000));
  const timedOut = JSON.parse(await slow) as { error: string; outcome: string };
  assert.match(timedOut.error, /timed out/i);
  assert.equal(timedOut.outcome, "unknown");
  await settle();
  assert.equal(cancellations.length, 1);
});

test("HTTP /api/v1/account/mcpfs/* routes enforce browser session + cookie binding end-to-end", async () => {
  const server = new FakeMcpfsServer("leostera.mcpfs.xyz");
  const sql = sqlStorage();
  const keys = Keyring.legacy(SECRET);
  const connection = new McpfsConnection({
    sql,
    keys,
    accountId: ACCOUNT,
    fetcher: server.fetcher(),
    waitUntil: () => undefined,
  });

  const sessionToken = formatSessionToken(newSessionToken(ACCOUNT));
  const sessionCookie = `__Host-axo_session=${sessionToken}`;
  const env = {
    OAUTH_CLIENT_ID: "test-client",
    SESSION_SECRET: SECRET,
  };
  const managerStub = {
    verifySession: async () => ({
      profile: { email: "leo@example.test", name: "Leo" },
      expiresAt: Date.now() + 60_000,
      digest: "digest-1",
      scope: null,
    }),
    getMcpfs: async () => connection.status(),
    listCloudMcpfsServers: async () => connection.cloudServers(),
    connectMcpfs: async (url: string) => connection.connect(url),
    reconnectMcpfs: async () => connection.reconnect(),
    syncMcpfs: async () => connection.sync(),
    disconnectMcpfs: async () => connection.disconnect(),
    openMcpfsFlow: async (nonce: string) => connection.openFlow(nonce),
    completeMcpfsFlow: async (nonce: string, code: string) => connection.completeFlow(nonce, code),
  };
  const exports = {
    AxoAccountManager: { getByName: () => managerStub },
    AxoAccountDirectory: { getByName: () => managerStub },
    AxoIdentityIndex: { getByName: () => ({}) },
    AxoPairingIndex: { getByName: () => ({}) },
    AxoPairingRateLimit: { getByName: () => ({}) },
  };
  const ctx = { exports: { AxoAccountDirectory: { getByName: () => managerStub } }, waitUntil: () => undefined } as unknown as ExecutionContext;
  const authHeaders = (mutate = false) => ({
    Cookie: sessionCookie,
    ...(mutate ? { Origin: "https://axo.leostera.dev", "Content-Type": "application/json" } : {}),
  });

  // Initial GET status is disconnected.
  const initial = await serveMcpfs(new Request("https://axo.leostera.dev/api/v1/account/mcpfs", { headers: authHeaders() }), env as never, exports as never, ctx, "status");
  assert.equal(initial.status, 200);
  assert.equal((await initial.json() as { state: string }).state, "disconnected");

  // POST connect returns signInUrl.
  const connectRes = await serveMcpfs(
    new Request("https://axo.leostera.dev/api/v1/account/mcpfs/connect", {
      method: "POST",
      headers: authHeaders(true),
      body: JSON.stringify({ url: "https://leostera.mcpfs.xyz" }),
    }),
    env as never,
    exports as never,
    ctx,
    "connect",
  );
  assert.equal(connectRes.status, 200);
  const { signInUrl } = (await connectRes.json()) as { signInUrl: string };
  assert.ok(signInUrl.startsWith("https://axo.leostera.dev/api/v1/account/mcpfs/oauth/start?flow="));

  // GET /oauth/start redirects to mcpfs authorize URL and sets __Host-axo_mcpfs_oauth cookie.
  const startRes = await startMcpfsSignIn(new Request(signInUrl, { headers: authHeaders() }), env as never, exports as never, ctx);
  assert.equal(startRes.status, 302);
  const authorizeUrl = startRes.headers.get("Location");
  const setCookieHeader = startRes.headers.get("Set-Cookie") ?? "";
  assert.ok(authorizeUrl);
  assert.ok(setCookieHeader.includes(`${MCPFS_FLOW_COOKIE}=`));
  const flowCookiePair = setCookieHeader.split(";")[0] ?? "";

  // Approving at mcpfs produces callback URL.
  const callbackUrl = server.approve(authorizeUrl);

  // Missing flow cookie is rejected.
  const badCallback = await completeMcpfsSignIn(new Request(callbackUrl, { headers: authHeaders() }), env as never, exports as never, ctx);
  assert.equal(badCallback.status, 302);
  assert.match(badCallback.headers.get("Location") ?? "", /error=/);

  // Valid flow cookie completes sign-in and redirects to /app/settings/integrations?mcpfs=connected.
  const goodCallback = await completeMcpfsSignIn(
    new Request(callbackUrl, { headers: { Cookie: `${sessionCookie}; ${flowCookiePair}` } }),
    env as never,
    exports as never,
    ctx,
  );
  assert.equal(goodCallback.status, 302);
  assert.equal(goodCallback.headers.get("Location"), "https://axo.leostera.dev/app/settings/integrations?mcpfs=connected");

  // GET /servers now returns connected servers.
  const serversRes = await serveMcpfs(new Request("https://axo.leostera.dev/api/v1/account/mcpfs/servers", { headers: authHeaders() }), env as never, exports as never, ctx, "servers");
  assert.equal(serversRes.status, 200);
  const serversJson = (await serversRes.json()) as { connected: boolean; servers: Array<{ name: string }> };
  assert.equal(serversJson.connected, true);
  assert.deepEqual(serversJson.servers.map((s) => s.name), ["axo", "linear", "shotkit"]);

  // POST /disconnect clears the connection.
  const disconnectRes = await serveMcpfs(new Request("https://axo.leostera.dev/api/v1/account/mcpfs/disconnect", { method: "POST", headers: authHeaders(true) }), env as never, exports as never, ctx, "disconnect");
  assert.equal(disconnectRes.status, 200);
  assert.equal((await disconnectRes.json() as { state: string }).state, "disconnected");
});

test("real Worker + AxoAccountManager DO round-trips /api/v1/account/mcpfs/* with OAuth PKCE S256 and account isolation", async () => {
  const server = new FakeMcpfsServer("leostera.mcpfs.xyz");
  const h = await harness({ outbound: (request) => server.handle(request as unknown as Request) as never });
  try {
    const accountA = await signIn(h, "mcpfs-a");
    const accountB = await signIn(h, "mcpfs-b");

    // Unauthenticated & cross-origin mutations rejected.
    assert.equal((await fetch(new URL("api/v1/account/mcpfs", h.url))).status, 401);
    assert.equal((await fetch(new URL("api/v1/account/mcpfs/connect", h.url), {
      method: "POST",
      headers: { Cookie: accountA.headers.Cookie ?? "", Origin: "https://evil.example", "Content-Type": "application/json" },
      body: JSON.stringify({ url: server.url }),
    })).status, 403);

    // Account A connects via real HTTP router + AxoAccountManager DO.
    const connectRes = await fetch(new URL("api/v1/account/mcpfs/connect", h.url), {
      method: "POST",
      headers: { ...accountA.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://leostera.mcpfs.xyz" }),
    });
    assert.equal(connectRes.status, 200);
    const connected = (await connectRes.json()) as { status: { state: string }; signInUrl: string };
    assert.equal(connected.status.state, "needsSignIn");
    assert.ok(connected.signInUrl.includes("/api/v1/account/mcpfs/oauth/start?flow="));

    // Open /oauth/start in Account A's browser.
    const startPath = new URL(connected.signInUrl);
    const startRes = await fetch(new URL(`${startPath.pathname}${startPath.search}`, h.url), {
      headers: { Cookie: accountA.headers.Cookie ?? "" },
      redirect: "manual",
    });
    assert.equal(startRes.status, 302);
    const authorizeUrl = startRes.headers.get("Location");
    const flowCookie = (startRes.headers.get("Set-Cookie") ?? "").split(";")[0] ?? "";
    assert.ok(authorizeUrl);
    assert.ok(flowCookie.startsWith(`${MCPFS_FLOW_COOKIE}=`));

    // Approve at mcpfs and complete callback in Account A's browser.
    const callback = server.approve(authorizeUrl);
    const callbackRes = await fetch(new URL(`${callback.pathname}${callback.search}`, h.url), {
      headers: { Cookie: `${accountA.headers.Cookie ?? ""}; ${flowCookie}` },
      redirect: "manual",
    });
    assert.equal(callbackRes.status, 302);
    assert.equal(callbackRes.headers.get("Location"), "https://axo.leostera.dev/app/settings/integrations?mcpfs=connected");

    // Account A sees ready status & servers; Account B remains isolated & disconnected.
    const statusA = mcpfsStatusSchema.parse(await (await fetch(new URL("api/v1/account/mcpfs", h.url), { headers: accountA.headers })).json());
    assert.equal(statusA.connected, true);
    assert.equal(statusA.state, "ready");
    assert.deepEqual(statusA.servers.map((s) => s.name), ["axo", "linear", "shotkit"]);
    assert.equal(server.leaks(JSON.stringify(statusA)), false);

    const statusB = mcpfsStatusSchema.parse(await (await fetch(new URL("api/v1/account/mcpfs", h.url), { headers: accountB.headers })).json());
    assert.equal(statusB.connected, false);
    assert.equal(statusB.state, "disconnected");

    // Sync and disconnect work through the real DO.
    const syncedA = mcpfsStatusSchema.parse(await (await fetch(new URL("api/v1/account/mcpfs/sync", h.url), {
      method: "POST",
      headers: accountA.headers,
    })).json());
    assert.equal(syncedA.connected, true);

    const disconnectedA = mcpfsStatusSchema.parse(await (await fetch(new URL("api/v1/account/mcpfs/disconnect", h.url), {
      method: "POST",
      headers: accountA.headers,
    })).json());
    assert.equal(disconnectedA.state, "disconnected");
  } finally {
    await h.close();
  }
});

test("Phase 3: AccountApps.cloudTools exposes only native notify/assets and cloud-tools advertises Fleet + native + mcpfs directly", async () => {
  const sql = sqlStorage();
  const keys = Keyring.legacy(SECRET);
  const apps = new AccountApps({
    accountId: ACCOUNT,
    loader: {} as never,
    hosts: () => [{ hostId: HOST, hostGeneration: GENERATION, label: "Studio", linkedAt: 1 }],
    presence: async () => ({ online: true, hostGeneration: GENERATION }),
    callHost: async () => { throw new Error("No host calls expected"); },
    waitUntil: () => undefined,
    assets: { list: async () => ({ assets: [], next: null, usage: { bytes: 0, count: 0 } }) } as never,
    notify: async () => ({ id: "n1", queued: true }),
    log: new CallLog(sql, keys, ACCOUNT),
  });

  const cloudTools = apps.cloudTools();
  assert.deepEqual(
    cloudTools.map((t) => `${t.service}.${t.name}`),
    ["notify.send", "assets.list", "assets.get", "assets.read", "assets.save"],
  );

  const controller = new AbortController();
  const manager = {
    clientHosts: async () => [{ hostId: HOST, hostGeneration: GENERATION, label: "Studio", hostKind: "macos" }],
    listCloudMcpfsServers: async () => ({
      connected: true,
      endpointUrl: "https://leostera.mcpfs.xyz/mcp",
      dashboardUrl: "https://leostera.mcpfs.xyz/mcp_servers",
      state: "ready",
      servers: [{ name: "linear", state: "ready", toolCount: 10 }],
      syncedAt: new Date().toISOString(),
      lastError: null,
    }),
    searchCloudMcpfsTools: async () => ({ tools: [], total: 0 }),
    callCloudMcpfsTool: async () => ({ ok: true }),
    cancelCloudMcpfsTool: async () => undefined,
    listCloudAppTools: async () => cloudTools,
    callCloudAppTool: async (input: { service: string; tool: string }) => ({ service: input.service, tool: input.tool }),
    cancelCloudAppTool: async () => undefined,
    supervisionsUpsert: async () => ({}),
    supervisionsRemove: async () => ({ removed: false }),
    supervisionsList: async () => [],
    coordinatorProject: async () => null,
  };
  const tools = await createCloudTools({
    accountId: ACCOUNT,
    hostId: HOST,
    sessionId: SESSION,
    env: {} as Env,
    exports: {
      AxoAccountDirectory: { getByName: () => manager },
      AxoHostDO: { getByName: () => ({ presence: async () => ({ online: true, hostGeneration: GENERATION }) }) },
      AxoAssetsDO: { getByName: () => ({ list: async () => ({ assets: [], next: null, usage: { bytes: 0, count: 0 } }), head: async () => null }) },
    },
    signal: controller.signal,
  });

  const advertisedNames = new Set(tools.definitions.map((d) => d.name));
  assert.ok(advertisedNames.has("mcpfs_servers"));
  assert.ok(advertisedNames.has("mcpfs_search"));
  assert.ok(advertisedNames.has("mcpfs_call"));
  assert.ok(advertisedNames.has("app_notify_send"));
  assert.ok(advertisedNames.has("app_assets_list"));
  assert.ok(advertisedNames.has("hosts_list"));
  assert.equal(advertisedNames.has("apps_tools_search"), false, "legacy discovery router is retired");
  assert.equal(advertisedNames.has("apps_tools_call"), false, "legacy discovery router is retired");
  assert.ok(tools.definitions.length < 120, `compact cloud tool surface (${tools.definitions.length} < 120)`);
});

test("Phase 3 real Worker + DO E2E: legacy /apps returns 410 Gone for iOS 108, /connections/oauth and /mcpfs/legacy are removed, activity & mcpfs work", async () => {
  const mcpfsServer = new FakeMcpfsServer("leostera.mcpfs.xyz");

  const h = await harness({
    outbound: async (request) => {
      const req = request as unknown as Request;
      const answer = await mcpfsServer.handle(req);
      if (answer) return answer as never;
      return undefined as never;
    },
  });

  try {
    const accountA = await signIn(h, "phase3-a");

    // 1. Unauthenticated /api/v1/account/apps still enforces 401 auth boundary.
    assert.equal((await fetch(new URL("api/v1/account/apps", h.url))).status, 401);

    // 2. Authenticated legacy /api/v1/account/apps* returns graceful 410 Gone JSON for un-updated iOS 108 clients.
    const retiredList = await fetch(new URL("api/v1/account/apps", h.url), { headers: accountA.headers });
    assert.equal(retiredList.status, 410);
    assert.deepEqual(await retiredList.json(), { error: RETIRED_APPS_MESSAGE });

    const retiredRemove = await fetch(new URL("api/v1/account/apps/apps.gmail/remove", h.url), {
      method: "POST",
      headers: { ...accountA.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ account: "ada@example.com" }),
    });
    assert.equal(retiredRemove.status, 410);
    assert.deepEqual(await retiredRemove.json(), { error: RETIRED_APPS_MESSAGE });

    // 3. Legacy /api/v1/account/mcpfs/legacy and /api/v1/connections/oauth/* routes are removed (404).
    assert.equal((await fetch(new URL("api/v1/account/mcpfs/legacy", h.url), { headers: accountA.headers })).status, 404);
    assert.equal((await fetch(new URL("api/v1/connections/oauth/start?flow=00000000-0000-4000-8000-000000000000", h.url), { headers: accountA.headers })).status, 404);
    assert.equal((await fetch(new URL("api/v1/connections/oauth/callback?code=x&state=y", h.url), { headers: accountA.headers })).status, 404);

    // 4. Activity & integrity routes (/api/v1/account/activity* and legacy /api/v1/account/apps/log* aliases) work end-to-end.
    for (const path of ["api/v1/account/activity", "api/v1/account/apps/log"]) {
      const res = await fetch(new URL(path, h.url), { headers: accountA.headers });
      assert.equal(res.status, 200, path);
      const body = (await res.json()) as { records: unknown[] };
      assert.ok(Array.isArray(body.records));
    }
    for (const path of ["api/v1/account/activity/integrity", "api/v1/account/apps/log/integrity"]) {
      const res = await fetch(new URL(path, h.url), { headers: accountA.headers });
      assert.equal(res.status, 200, path);
      const body = (await res.json()) as { verified: boolean; events: number };
      assert.equal(body.verified, true);
    }

    // 5. First-class mcpfs connect stays 100% intact.
    const connectRes = await fetch(new URL("api/v1/account/mcpfs/connect", h.url), {
      method: "POST",
      headers: { ...accountA.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://leostera.mcpfs.xyz" }),
    });
    assert.equal(connectRes.status, 200);
    const statusRes = await fetch(new URL("api/v1/account/mcpfs", h.url), { headers: accountA.headers });
    assert.equal(statusRes.status, 200);
    const status = mcpfsStatusSchema.parse(await statusRes.json());
    assert.equal(status.endpointUrl, "https://leostera.mcpfs.xyz/mcp");
    assert.equal(status.dashboardUrl, "https://leostera.mcpfs.xyz/mcp_servers");
  } finally {
    await h.close();
  }
});
