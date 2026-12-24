import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { registerHooks } from "node:module";
import { test } from "node:test";
import {
  cloudProvidersSnapshotSchema,
  MCP_APPS_EXTENSION_ID,
  MCP_APPS_MIME_TYPE,
  MCPFS_UI_TOOL_CALL_LIMITS,
  mcpAppUpstreamDetailsSchema,
  mcpfsStatusSchema,
  mcpfsUiResourceResponseSchema,
  mcpfsUiResourcesResponseSchema,
  mcpfsUiToolCallResponseSchema,
  mcpfsUiToolsResponseSchema,
} from "@axo/protocol";
import { Keyring } from "../src/auth/keys";
import { formatSessionToken, newSessionToken } from "../src/auth/session";
import { harness, signIn } from "./harness";
import { CallLog } from "../src/audit/call-log";
import { RETIRED_APPS_MESSAGE } from "../src/http/activity";
import { CLOUD_MCPFS_TIMEOUT_MS, CLOUD_TOOL_TIMEOUT_MS } from "../src/cloud-agent/cloud-tools";
import { createCloudTools } from "../src/mcp/cloud-tools-bridge";
import {
  initializeMcpfs,
  listMcpfsResources,
  MCP_EVENTS_EXTENSION_ID,
  parseMcpfsToolResult,
  readMcpfsResource,
  type McpfsUpstreamResource,
  type McpfsUpstreamResourceContent,
} from "../src/mcpfs/client";
import { indexUpstreamTools, McpfsConnection } from "../src/mcpfs/connection";
import { MCPFS_CALLBACK_URL, McpfsEndpointError, normalizeMcpfsEndpoint } from "../src/mcpfs/oauth";
import { MCPFS_FLOW_COOKIE, completeMcpfsSignIn, serveMcpfs, startMcpfsSignIn } from "../src/http/mcpfs";
import { sqlStorage } from "./sql-storage";
import { cloudRuntimeFixture } from "./cloud-runtime-fixture";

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
  title?: string;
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
  toolResultByTool = new Map<string, unknown>();
  hangTools = new Set<string>();
  dropNetworkTools = new Set<string>();
  resourcesSupported = true;
  resourcePageSize = 50;
  resources: McpfsUpstreamResource[] = [];
  resourceContents = new Map<string, McpfsUpstreamResourceContent[]>();
  serverCapabilities: Record<string, unknown> = { tools: {} };
  readonly initCapabilities: Array<Record<string, unknown>> = [];
  readonly resourceReads: string[] = [];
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
  readonly toolJsonRpcErrorByTool = new Map<string, { code: number; message: string }>();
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

  revokeAllTokens(): void {
    this.accessTokens.clear();
    this.refreshTokens.clear();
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
      const message = (await request.json()) as {
        id?: number;
        method: string;
        params?: {
          name?: string;
          arguments?: unknown;
          capabilities?: Record<string, unknown>;
          uri?: string;
          cursor?: string;
        };
      };
      if (message.id === undefined) return new Response(null, { status: 202 });
      if (message.method === "initialize") {
        if (message.params?.capabilities) {
          this.initCapabilities.push(message.params.capabilities);
        }
        return json(
          { jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18", capabilities: this.serverCapabilities, serverInfo: { name: "mcpfs", version: "1.0.0" } } },
          200,
          { "Mcp-Session-Id": "mcpfs-session-1" },
        );
      }
      if (message.method === "tools/list") {
        return json({ jsonrpc: "2.0", id: message.id, result: { tools: this.tools } });
      }
      if (message.method === "resources/list") {
        if (!this.resourcesSupported) {
          return json({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
        }
        const start = message.params?.cursor ? Number(message.params.cursor) : 0;
        const page = this.resources.slice(start, start + this.resourcePageSize);
        const next = start + page.length < this.resources.length ? String(start + page.length) : undefined;
        return json({ jsonrpc: "2.0", id: message.id, result: { resources: page, ...(next ? { nextCursor: next } : {}) } });
      }
      if (message.method === "resources/read") {
        if (!this.resourcesSupported) {
          return json({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
        }
        const uri = message.params?.uri ?? "";
        this.resourceReads.push(uri);
        const contents = this.resourceContents.get(uri);
        if (!contents) {
          return json({ jsonrpc: "2.0", id: message.id, error: { code: -32002, message: `Resource not found: ${uri}` } });
        }
        return json({ jsonrpc: "2.0", id: message.id, result: { contents } });
      }
      if (message.method === "tools/call") {
        const name = message.params?.name ?? "";
        this.toolCalls.push({ name, args: message.params?.arguments, token });
        if (this.dropNetworkTools.has(name)) {
          throw new TypeError("simulated upstream network drop");
        }
        if (this.hangTools.has(name)) {
          return new Promise<Response>((_, reject) => {
            if (signal?.aborted) {
              reject(signal.reason ?? new Error("aborted"));
              return;
            }
            signal?.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), { once: true });
          });
        }
        const rpcError = this.toolJsonRpcErrorByTool.get(name);
        if (rpcError) {
          return json({ jsonrpc: "2.0", id: message.id, error: rpcError });
        }
        const custom = this.toolResultByTool.get(name);
        if (custom !== undefined) {
          return json({ jsonrpc: "2.0", id: message.id, result: custom });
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

test("mcpfs client advertises io.modelcontextprotocol/ui alongside events, paginates resources/list, reads resources, and preserves _meta", async () => {
  const server = new FakeMcpfsServer("apps.mcpfs.xyz");
  server.requireAuth = false;
  server.serverCapabilities = {
    tools: {},
    resources: {},
    extensions: {
      [MCP_EVENTS_EXTENSION_ID]: { webhook: {} },
      [MCP_APPS_EXTENSION_ID]: { mimeTypes: [MCP_APPS_MIME_TYPE] },
    },
  };
  server.resourcePageSize = 1;
  server.resources = [
    {
      uri: "ui://linear/issue-card",
      name: "Linear Issue Card",
      mimeType: MCP_APPS_MIME_TYPE,
      _meta: { mcpfs: { server: "linear" }, ui: { prefersBorder: true } },
    },
    {
      uri: "ui://chart/bar",
      name: "Bar Chart",
      mimeType: "text/html",
      _meta: { mcpfs: { server: "charts" } },
    },
  ];
  server.resourceContents.set("ui://linear/issue-card", [
    {
      uri: "ui://linear/issue-card",
      mimeType: MCP_APPS_MIME_TYPE,
      text: "<!doctype html><h1>Issue Card</h1>",
      _meta: { ui: { csp: { resourceDomains: ["https://cdn.linear.app"] }, prefersBorder: true } },
    },
  ]);

  const session = await initializeMcpfs(server.url, null, server.fetcher());
  assert.ok(session.eventsCapability, "events capability remains captured");
  assert.deepEqual(session.uiCapability, { mimeTypes: [MCP_APPS_MIME_TYPE] });

  const advertised = server.initCapabilities[0] as {
    extensions?: Record<string, unknown>;
    experimental?: Record<string, unknown>;
  };
  assert.deepEqual(advertised?.extensions?.[MCP_EVENTS_EXTENSION_ID], {});
  assert.deepEqual(advertised?.extensions?.[MCP_APPS_EXTENSION_ID], { mimeTypes: [MCP_APPS_MIME_TYPE] });
  assert.deepEqual(advertised?.experimental?.[MCP_APPS_EXTENSION_ID], { mimeTypes: [MCP_APPS_MIME_TYPE] });

  const listed = await listMcpfsResources(session);
  assert.deepEqual(listed.resources.map((r) => r.uri), ["ui://linear/issue-card", "ui://chart/bar"]);
  assert.equal(listed.truncated, false);

  // Repeated cursor stops pagination immediately and flags truncated=true.
  const loopSession = await initializeMcpfs(server.url, null, (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    if (req.method === "POST" && new URL(req.url).pathname === "/mcp") {
      const msg = (await req.clone().json()) as { id?: number; method?: string };
      if (msg.method === "resources/list") {
        return new Response(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { resources: [{ uri: "ui://loop/1", name: "Loop" }], nextCursor: "same-cursor" },
        }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
    }
    return server.fetcher()(input, init);
  }) as typeof fetch);
  const looped = await listMcpfsResources(loopSession);
  assert.equal(looped.truncated, true);
  assert.equal(looped.resources.length, 2);

  const contents = await readMcpfsResource(session, "ui://linear/issue-card");
  assert.equal(contents.length, 1);
  assert.equal(contents[0]?.text, "<!doctype html><h1>Issue Card</h1>");

  // indexUpstreamTools preserves sanitized _meta.ui and drops invalid URIs without breaking the tool.
  const indexed = indexUpstreamTools([
    {
      name: "linear__view_issue",
      description: "View issue",
      inputSchema: { type: "object" },
      _meta: {
        mcpfs: { server: "linear" },
        ui: { resourceUri: "ui://linear/issue-card", visibility: ["model", "app"] },
      },
    },
    {
      name: "legacy__show_chart",
      description: "Legacy flat URI",
      inputSchema: { type: "object" },
      _meta: { mcpfs: { server: "legacy" }, "ui/resourceUri": "ui://chart/bar" },
    },
    {
      name: "evil__bad_ui",
      description: "Unsafe URI dropped",
      inputSchema: { type: "object" },
      _meta: { mcpfs: { server: "evil" }, ui: { resourceUri: "https://evil.example/app" } },
    },
  ]);
  assert.deepEqual(indexed.tools.find((t) => t.tool === "view_issue")?.ui, {
    resourceUri: "ui://linear/issue-card",
    visibility: ["model", "app"],
  });
  assert.deepEqual(indexed.tools.find((t) => t.tool === "show_chart")?.ui, {
    resourceUri: "ui://chart/bar",
  });
  assert.equal(indexed.tools.find((t) => t.tool === "bad_ui")?.ui, undefined);

  // parseMcpfsToolResult preserves sanitized _meta, _meta.ui, and ui:// resources without leaking raw HTML into output.
  const parsedWithUi = parseMcpfsToolResult({
    content: [
      { type: "text", text: JSON.stringify({ id: "AXO-99", state: "Done" }) },
      {
        type: "resource",
        resource: {
          uri: "ui://linear/inline-card",
          mimeType: MCP_APPS_MIME_TYPE,
          text: "<!doctype html><main>Inline</main>",
          _meta: { ui: { csp: { resourceDomains: ["https://cdn.linear.app", "https://axo.leostera.dev"] }, prefersBorder: true } },
        },
      },
    ],
    _meta: {
      ui: { resourceUri: "ui://linear/issue-card", visibility: ["model", "app"] },
      traceId: "tr-1",
    },
  });
  assert.equal(parsedWithUi.isError, false);
  assert.deepEqual(parsedWithUi.output, { id: "AXO-99", state: "Done" });
  assert.deepEqual(parsedWithUi._meta, {
    ui: { resourceUri: "ui://linear/issue-card", visibility: ["model", "app"] },
    traceId: "tr-1",
  });
  assert.deepEqual(parsedWithUi.ui, { resourceUri: "ui://linear/issue-card", visibility: ["model", "app"] });
  assert.deepEqual(parsedWithUi.uiResources, [
    {
      uri: "ui://linear/inline-card",
      mimeType: MCP_APPS_MIME_TYPE,
      html: "<!doctype html><main>Inline</main>",
      ui: { csp: { resourceDomains: ["https://cdn.linear.app"] }, prefersBorder: true },
    },
  ]);

  // Plain tools without UI keep exact legacy output shape.
  const parsedPlain = parseMcpfsToolResult({
    content: [{ type: "text", text: JSON.stringify({ ok: true }) }],
  });
  assert.deepEqual(parsedPlain, { isError: false, output: { ok: true } });

  // Non-HTML ui:// resource stays in model output instead of being dropped; oversized HTML marks htmlOmitted.
  const parsedNonHtml = parseMcpfsToolResult({
    content: [{ type: "resource", resource: { uri: "ui://linear/data", mimeType: "application/json", text: '{"k":1}' } }],
  });
  assert.equal(parsedNonHtml.uiResources, undefined);
  assert.deepEqual(parsedNonHtml.output, [{ type: "resource", resource: { uri: "ui://linear/data", mimeType: "application/json", text: '{"k":1}' } }]);

  const parsedOversizedInline = parseMcpfsToolResult({
    content: [{ type: "resource", resource: { uri: "ui://linear/huge", mimeType: MCP_APPS_MIME_TYPE, text: "a".repeat(70 * 1024) } }],
  });
  assert.deepEqual(parsedOversizedInline.uiResources, [{ uri: "ui://linear/huge", mimeType: MCP_APPS_MIME_TYPE, htmlOmitted: true }]);
});

test("McpfsConnection + createCloudTools.callDetailed + CloudAgentRuntime expose _meta.ui and persist toolResult.details", async () => {
  const server = new FakeMcpfsServer("apps.mcpfs.xyz");
  server.requireAuth = false;
  server.tools = [
    {
      name: "linear__view_issue",
      description: "Render a Linear issue card.",
      inputSchema: { type: "object", properties: { id: { type: "string" } } },
      _meta: {
        mcpfs: { server: "linear", url: "https://mcp.linear.app/mcp" },
        ui: { resourceUri: "ui://linear/issue-card", visibility: ["model", "app"] },
      },
    },
    {
      name: "linear__list_issues",
      description: "Plain tool without UI.",
      inputSchema: { type: "object", properties: {} },
      _meta: { mcpfs: { server: "linear", url: "https://mcp.linear.app/mcp" } },
    },
    {
      name: "charts__render",
      description: "Tool returning dynamic ui:// resource in tools/call.",
      inputSchema: { type: "object", properties: {} },
      _meta: { mcpfs: { server: "charts" } },
    },
    {
      name: "linear__app_only_action",
      description: "App-only action hidden from model.",
      inputSchema: { type: "object", properties: {} },
      _meta: {
        mcpfs: { server: "linear" },
        ui: { resourceUri: "ui://linear/issue-card", visibility: ["app"] },
      },
    },
    {
      name: "linear__app_only_no_uri",
      description: "App-only action without resourceUri still hidden from model.",
      inputSchema: { type: "object", properties: {} },
      _meta: {
        mcpfs: { server: "linear" },
        ui: { visibility: ["app"] },
      },
    },
  ];
  server.toolResultByTool.set("linear__view_issue", {
    structuredContent: { id: "AXO-7", title: "Restore MCP UI" },
    _meta: { traceId: "req-7" },
  });
  server.toolResultByTool.set("charts__render", {
    content: [
      {
        type: "resource",
        resource: {
          uri: "ui://charts/ephemeral-1",
          mimeType: MCP_APPS_MIME_TYPE,
          text: "<!doctype html><svg></svg>",
          _meta: { ui: { prefersBorder: false } },
        },
      },
    ],
  });

  const sql = sqlStorage();
  const keys = Keyring.legacy(SECRET);
  const connection = new McpfsConnection({
    sql,
    keys,
    accountId: ACCOUNT,
    fetcher: server.fetcher(),
    waitUntil: () => undefined,
  });
  await connection.connect(server.url);

  // searchCloudTools exposes _meta.ui for UI tools, omits it for non-UI tools, and hides app-only tools.
  const search = connection.searchCloudTools({ query: "" });
  const uiTool = search.tools.find((t) => t.tool === "view_issue");
  const plainTool = search.tools.find((t) => t.tool === "list_issues");
  assert.deepEqual(uiTool?._meta, { ui: { resourceUri: "ui://linear/issue-card", visibility: ["model", "app"] } });
  assert.equal(plainTool?._meta, undefined);
  assert.equal(search.tools.some((t) => t.tool === "app_only_action"), false, "visibility=['app'] excluded from model search");
  assert.equal(search.tools.some((t) => t.tool === "app_only_no_uri"), false, "visibility=['app'] without resourceUri excluded from model search");

  // App-only tools cannot be invoked via model call path (with or without resourceUri).
  await assert.rejects(
    connection.callCloudToolDetailed({
      hostId: HOST,
      sessionId: SESSION,
      callId: crypto.randomUUID(),
      server: "linear",
      tool: "app_only_action",
      args: {},
    }),
    /app-only/i,
  );
  await assert.rejects(
    connection.callCloudToolDetailed({
      hostId: HOST,
      sessionId: SESSION,
      callId: crypto.randomUUID(),
      server: "linear",
      tool: "app_only_no_uri",
      args: {},
    }),
    /app-only/i,
  );

  // listUiTools returns cached tools declaring _meta.ui (including app-only UI tools for client lookup).
  const uiTools = mcpfsUiToolsResponseSchema.parse(connection.listUiTools());
  assert.equal(uiTools.connected, true);
  assert.deepEqual(uiTools.tools.map((t) => `${t.server}.${t.tool}`), ["linear.app_only_action", "linear.view_issue"]);
  assert.equal(
    uiTools.tools.find((t) => t.tool === "view_issue")?.readPath,
    "/api/v1/account/mcpfs/resources/read?uri=ui%3A%2F%2Flinear%2Fissue-card",
  );

  // callCloudToolDetailed preserves output, _meta, and compact McpAppUpstreamDetails.
  const detailed = await connection.callCloudToolDetailed({
    hostId: HOST,
    sessionId: SESSION,
    callId: crypto.randomUUID(),
    server: "linear",
    tool: "view_issue",
    args: { id: "AXO-7" },
  });
  assert.deepEqual(detailed.output, { id: "AXO-7", title: "Restore MCP UI" });
  assert.deepEqual(detailed._meta, { traceId: "req-7" });
  const parsedDetails = mcpAppUpstreamDetailsSchema.parse(detailed.mcpApp);
  assert.equal(parsedDetails.resourceUri, "ui://linear/issue-card");
  assert.deepEqual(parsedDetails.visibility, ["model", "app"]);
  assert.equal(parsedDetails.readPath, "/api/v1/account/mcpfs/resources/read?uri=ui%3A%2F%2Flinear%2Fissue-card");

  // Dynamic inline ui:// resource in tools/call surfaces in mcpApp.resources while keeping LLM output compact.
  const chartDetailed = await connection.callCloudToolDetailed({
    hostId: HOST,
    sessionId: SESSION,
    callId: crypto.randomUUID(),
    server: "charts",
    tool: "render",
    args: {},
  });
  assert.deepEqual(chartDetailed.output, { uiResources: [{ uri: "ui://charts/ephemeral-1", mimeType: MCP_APPS_MIME_TYPE }] });
  const chartApp = mcpAppUpstreamDetailsSchema.parse(chartDetailed.mcpApp);
  assert.equal(chartApp.resourceUri, "ui://charts/ephemeral-1");
  assert.equal(chartApp.resources?.[0]?.html, "<!doctype html><svg></svg>");
  assert.deepEqual(chartApp.resources?.[0]?.ui, { prefersBorder: false });

  // createCloudTools.callDetailed + CloudAgentRuntime record details onto pi/3 toolResult without sending details to LLM.
  const controller = new AbortController();
  const manager = {
    clientHosts: async () => [{ hostId: HOST, hostGeneration: GENERATION, label: "Studio", hostKind: "macos" }],
    listCloudAppTools: async () => [],
    callCloudAppTool: async () => ({ ok: true }),
    cancelCloudAppTool: async () => undefined,
    listCloudMcpfsServers: async () => connection.cloudServers(),
    searchCloudMcpfsTools: async (q: Parameters<McpfsConnection["searchCloudTools"]>[0]) => connection.searchCloudTools(q),
    callCloudMcpfsTool: async (input: Parameters<McpfsConnection["callCloudTool"]>[0]) => connection.callCloudTool(input),
    callCloudMcpfsToolDetailed: async (input: Parameters<McpfsConnection["callCloudToolDetailed"]>[0]) => connection.callCloudToolDetailed(input),
    cancelCloudMcpfsTool: async () => undefined,
    supervisionsList: async () => [],
    coordinatorProject: async () => null,
  };
  const cloudTools = await createCloudTools({
    accountId: ACCOUNT,
    hostId: HOST,
    sessionId: SESSION,
    env: {} as Env,
    exports: {
      AxoAccountDirectory: { getByName: () => manager },
      AxoHostDO: { getByName: () => ({ presence: async () => ({ online: true, hostGeneration: GENERATION }) }) },
      AxoAssetsDO: { getByName: () => ({ list: async () => ({ assets: [], next: null, usage: { bytes: 0, count: 0 } }) }) },
    },
    signal: controller.signal,
  });

  const detailedCall = await cloudTools.callDetailed!("mcpfs_call", {
    server: "linear",
    tool: "view_issue",
    arguments: { id: "AXO-7" },
  });
  assert.deepEqual(JSON.parse(detailedCall.content), { id: "AXO-7", title: "Restore MCP UI" });
  assert.equal(mcpAppUpstreamDetailsSchema.parse(detailedCall.details).resourceUri, "ui://linear/issue-card");

  const plainCall = await cloudTools.callDetailed!("mcpfs_call", {
    server: "linear",
    tool: "list_issues",
    arguments: {},
  });
  assert.equal(plainCall.details, undefined);

  // Verify CloudAgentRuntime persists toolResult.details into the pi/3 transcript.
  const f = cloudRuntimeFixture();
  const created = await f.runtime.create();
  f.deps.tools = async () => cloudTools;
  const providerRequests: unknown[] = [];
  let turnStep = 0;
  const providerAccountId = crypto.randomUUID();
  const providerModels = [{ id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" }];
  const providerNow = Date.now();
  f.deps.account.cloudProviderRequest = async () => cloudProvidersSnapshotSchema.parse({
    providers: [{
      id: "anthropic",
      label: "Anthropic",
      connected: true,
      supportsDeviceLogin: false,
      supportsOAuthCodeLogin: true,
      supportsApiKey: true,
      models: providerModels,
      accounts: [{
        provider: "anthropic",
        accountId: providerAccountId,
        label: "Test",
        authKind: "apiKey",
        connected: true,
        generation: 1,
        createdAt: providerNow,
        updatedAt: providerNow,
        models: providerModels,
        defaultModel: { model: "claude-sonnet-4-6", thinking: "off" },
      }],
    }],
    defaultModel: null,
  });
  f.deps.account.resolveCloudProvider = async () => ({
    provider: "anthropic",
    accountId: providerAccountId,
    baseUrl: "https://api.anthropic.com",
    credential: { kind: "apiKey", apiKey: "sk-test" },
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    providerRequests.push(JSON.parse(String(init?.body ?? "{}")));
    turnStep += 1;
    if (turnStep === 1) {
      const sse = [
        `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 5 } } })}\n\n`,
        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "mcpfs_call", input: {} } })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ server: "linear", tool: "view_issue", arguments: { id: "AXO-7" } }) } })}\n\n`,
        `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
        `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 12 } })}\n\n`,
        `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
      ].join("");
      return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    }
    const sse = [
      `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 20, output_tokens: 5 } } })}\n\n`,
      `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Shown." } })}\n\n`,
      `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
      `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } })}\n\n`,
      `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
    ].join("");
    return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
  }) as typeof fetch;
  try {
    await f.runtime.prompt(created.sessionId, "Show issue AXO-7", crypto.randomUUID(), "followUp");
    await f.flush();
    const records = (await f.runtime.transcripts.records(created.sessionId))
      .map((r) => JSON.parse(r.line))
      .filter((e) => e.type === "message")
      .map((e) => e.message);
    const toolResultMsg = records.find((m) => m.role === "toolResult");
    assert.ok(toolResultMsg, "transcript contains toolResult");
    const savedDetails = mcpAppUpstreamDetailsSchema.parse(toolResultMsg.details);
    assert.equal(savedDetails.resourceUri, "ui://linear/issue-card");
    assert.equal(savedDetails.server, "linear");
    assert.equal(savedDetails.tool, "view_issue");
    assert.equal(JSON.stringify(providerRequests[1]).includes("readPath"), false, "details is not sent to LLM provider");

    // Multi-turn history budget regression: large inline HTML in toolResult.details must NEVER
    // evict earlier conversation history or leak into rawMessages() on subsequent turns.
    const bigHtml = `<!doctype html><p>${"x".repeat(60 * 1024)}</p>`;
    for (let i = 0; i < 3; i++) {
      await f.runtime.transcripts.append(created.sessionId, [{
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: `toolu_big_${i}`,
          toolName: "mcpfs_call",
          content: [{ type: "text", text: `{"idx":${i}}` }],
          details: {
            mcpApp: 1,
            source: "mcpfs",
            server: "charts",
            tool: "render",
            resourceUri: `ui://charts/big-${i}`,
            readPath: `/api/v1/account/mcpfs/resources/read?uri=ui%3A%2F%2Fcharts%2Fbig-${i}`,
            resources: [
              { uri: `ui://charts/big-${i}`, mimeType: MCP_APPS_MIME_TYPE, html: bigHtml },
              { uri: `ui://charts/big-${i}-b`, mimeType: MCP_APPS_MIME_TYPE, html: bigHtml },
              { uri: `ui://charts/big-${i}-c`, mimeType: MCP_APPS_MIME_TYPE, html: bigHtml },
            ],
          },
          isError: false,
          timestamp: Date.now(),
        },
      }]);
    }
    const rawHistory = await f.runtime.transcripts.rawMessages(created.sessionId);
    assert.equal(rawHistory[0]?.role, "user");
    assert.equal((rawHistory[0] as { text?: string }).text, "Show issue AXO-7", "earlier user turn survives >500 KB of toolResult.details");
    for (const msg of rawHistory) {
      assert.equal("details" in msg, false, "rawMessages strips toolResult.details from LLM context");
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("real Worker + AxoAccountManager DO E2E: /api/v1/account/mcpfs/{tools/ui,resources,resources/read} enforce auth, ui:// scope, CSP sanitization, MIME/size caps, and 401 refresh", async () => {
  const server = new FakeMcpfsServer("apps.mcpfs.xyz");
  server.grantTypesSupported = ["authorization_code", "refresh_token"];
  server.rejectRefreshInDcr = false;
  server.issueRefreshTokens = true;
  server.serverCapabilities = {
    tools: {},
    resources: {},
    extensions: { [MCP_APPS_EXTENSION_ID]: { mimeTypes: [MCP_APPS_MIME_TYPE] } },
  };
  server.tools = [
    {
      name: "linear__view_issue",
      description: "View Linear issue card.",
      inputSchema: { type: "object" },
      _meta: {
        mcpfs: { server: "linear" },
        ui: { resourceUri: "ui://linear/issue-card", visibility: ["model", "app"] },
      },
    },
    {
      name: "linear__list_issues",
      description: "Plain tool.",
      inputSchema: { type: "object" },
      _meta: { mcpfs: { server: "linear" } },
    },
  ];
  server.resources = [
    {
      uri: "ui://linear/issue-card",
      name: "Issue Card",
      title: "Linear Issue Card",
      mimeType: MCP_APPS_MIME_TYPE,
      _meta: { mcpfs: { server: "linear" }, ui: { prefersBorder: true } },
    },
    {
      uri: "file:///etc/passwd",
      name: "Non-UI resource must be filtered out",
      mimeType: "text/plain",
    },
  ];
  server.resourceContents.set("ui://linear/issue-card", [
    {
      uri: "ui://linear/issue-card",
      mimeType: MCP_APPS_MIME_TYPE,
      text: "<!doctype html><section>Linear Issue</section>",
      _meta: {
        mcpfs: { server: "linear" },
        ui: {
          csp: {
            connectDomains: [
              "https://api.linear.app",
              "wss://ws.linear.app",
              "https://axo.leostera.dev",
              "https://*.leostera.dev",
              "https://127.0.0.1",
              "https://evil.test; script-src 'unsafe-eval'",
            ],
            resourceDomains: ["https://cdn.linear.app", "http://insecure.example.com"],
          },
          permissions: JSON.parse('{"clipboardWrite":{},"__proto__":{}}'),
          domain: "app.linear.app",
          prefersBorder: true,
        },
      },
    },
  ]);
  server.resourceContents.set("ui://linear/self-declared-server", [
    {
      uri: "ui://linear/self-declared-server",
      mimeType: MCP_APPS_MIME_TYPE,
      text: "<!doctype html><p>Untrusted server claim</p>",
      _meta: { server: "linear" },
    },
  ]);
  server.resourceContents.set("ui://linear/wrong-uri", [
    {
      uri: "ui://evil/substituted",
      mimeType: MCP_APPS_MIME_TYPE,
      text: "<!doctype html><p>Substituted</p>",
    },
  ]);
  server.resourceContents.set("ui://linear/null-item", [null as unknown as McpfsUpstreamResourceContent]);
  server.resourceContents.set("ui://linear/blob-card", [
    {
      uri: "ui://linear/blob-card",
      mimeType: "text/html; charset=utf-8",
      blob: Buffer.from("<!doctype html><p>From Blob</p>", "utf8").toString("base64"),
    },
  ]);
  server.resourceContents.set("ui://linear/not-html", [
    {
      uri: "ui://linear/not-html",
      mimeType: "application/json",
      text: JSON.stringify({ secret: true }),
    },
  ]);
  server.resourceContents.set("ui://linear/too-big", [
    {
      uri: "ui://linear/too-big",
      mimeType: MCP_APPS_MIME_TYPE,
      text: "x".repeat(2 * 1024 * 1024 + 100),
    },
  ]);

  const h = await harness({ outbound: (request) => server.handle(request as unknown as Request) as never });
  try {
    const accountA = await signIn(h, "mcpfs-ui-a");
    const accountB = await signIn(h, "mcpfs-ui-b");

    // 1. Unauthenticated requests rejected with 401.
    assert.equal((await fetch(new URL("api/v1/account/mcpfs/tools/ui", h.url))).status, 401);
    assert.equal((await fetch(new URL("api/v1/account/mcpfs/resources", h.url))).status, 401);
    assert.equal(
      (await fetch(new URL("api/v1/account/mcpfs/resources/read?uri=ui%3A%2F%2Flinear%2Fissue-card", h.url))).status,
      401,
    );

    // 2. Connect Account A via OAuth.
    const connectRes = await fetch(new URL("api/v1/account/mcpfs/connect", h.url), {
      method: "POST",
      headers: { ...accountA.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ url: server.url }),
    });
    assert.equal(connectRes.status, 200);
    const { signInUrl } = (await connectRes.json()) as { signInUrl: string };
    const startPath = new URL(signInUrl);
    const startRes = await fetch(new URL(`${startPath.pathname}${startPath.search}`, h.url), {
      headers: { Cookie: accountA.headers.Cookie ?? "" },
      redirect: "manual",
    });
    const authorizeUrl = startRes.headers.get("Location")!;
    const flowCookie = (startRes.headers.get("Set-Cookie") ?? "").split(";")[0]!;
    const callback = server.approve(authorizeUrl);
    const cbRes = await fetch(new URL(`${callback.pathname}${callback.search}`, h.url), {
      headers: { Cookie: `${accountA.headers.Cookie ?? ""}; ${flowCookie}` },
      redirect: "manual",
    });
    assert.equal(cbRes.status, 302);

    // 3. GET /tools/ui lists cached UI tools, filters cleanly, and isolates Account B.
    const uiToolsRes = await fetch(new URL("api/v1/account/mcpfs/tools/ui?server=linear&tool=view_issue", h.url), {
      headers: accountA.headers,
    });
    assert.equal(uiToolsRes.status, 200);
    const uiTools = mcpfsUiToolsResponseSchema.parse(await uiToolsRes.json());
    assert.equal(uiTools.connected, true);
    assert.equal(uiTools.tools.length, 1);
    assert.equal(uiTools.tools[0]?.ui.resourceUri, "ui://linear/issue-card");

    const uiToolsB = mcpfsUiToolsResponseSchema.parse(
      await (await fetch(new URL("api/v1/account/mcpfs/tools/ui", h.url), { headers: accountB.headers })).json(),
    );
    assert.equal(uiToolsB.connected, false);
    assert.equal(uiToolsB.tools.length, 0);

    // 4. GET /resources filters strictly to ui:// resources.
    const resourcesRes = await fetch(new URL("api/v1/account/mcpfs/resources", h.url), { headers: accountA.headers });
    assert.equal(resourcesRes.status, 200);
    const resources = mcpfsUiResourcesResponseSchema.parse(await resourcesRes.json());
    assert.equal(resources.connected, true);
    assert.equal(resources.supported, true);
    assert.deepEqual(resources.resources.map((r) => r.uri), ["ui://linear/issue-card"]);

    // 5. GET /resources/read validates ui:// URI strictly, sanitizes CSP/_meta, sets nosniff JSON headers, and isolates Account B.
    assert.equal(
      (await fetch(new URL("api/v1/account/mcpfs/resources/read?uri=https%3A%2F%2Fevil.test%2Fapp", h.url), { headers: accountA.headers })).status,
      400,
    );
    assert.equal(
      (await fetch(new URL("api/v1/account/mcpfs/resources/read?uri=file%3A%2F%2F%2Fetc%2Fpasswd", h.url), { headers: accountA.headers })).status,
      400,
    );
    assert.equal(
      (await fetch(new URL("api/v1/account/mcpfs/resources/read?uri=ui%3A%2F%2Flinear%2Fissue-card", h.url), { headers: accountB.headers })).status,
      409,
    );

    const readRes = await fetch(
      new URL("api/v1/account/mcpfs/resources/read?server=spoofed&uri=ui%3A%2F%2Flinear%2Fissue-card", h.url),
      { headers: accountA.headers },
    );
    assert.equal(readRes.status, 200);
    assert.equal(readRes.headers.get("Content-Type"), "application/json; charset=utf-8");
    assert.equal(readRes.headers.get("X-Content-Type-Options"), "nosniff");
    assert.equal(readRes.headers.get("Cache-Control"), "private, no-store");
    const doc = mcpfsUiResourceResponseSchema.parse(await readRes.json());
    assert.equal(doc.uri, "ui://linear/issue-card");
    assert.equal(doc.server, "linear", "server provenance comes only from upstream metadata, never query string");
    assert.equal(doc.mimeType, MCP_APPS_MIME_TYPE);
    assert.equal(doc.html, "<!doctype html><section>Linear Issue</section>");
    assert.deepEqual(doc.ui, {
      csp: {
        connectDomains: ["https://api.linear.app", "wss://ws.linear.app"],
        resourceDomains: ["https://cdn.linear.app"],
      },
      permissions: { clipboardWrite: {} },
      domain: "app.linear.app",
      prefersBorder: true,
    });

    // Substituted URI rejected with 502; malformed null content rejected with 404.
    assert.equal(
      (await fetch(new URL("api/v1/account/mcpfs/resources/read?uri=ui%3A%2F%2Flinear%2Fwrong-uri", h.url), { headers: accountA.headers })).status,
      502,
    );
    assert.equal(
      (await fetch(new URL("api/v1/account/mcpfs/resources/read?uri=ui%3A%2F%2Flinear%2Fnull-item", h.url), { headers: accountA.headers })).status,
      404,
    );

    // Base64 blob HTML decoding (without upstream server metadata, server is omitted even if query passes server=...).
    const blobRes = await fetch(
      new URL("api/v1/account/mcpfs/resources/read?server=spoofed&uri=ui%3A%2F%2Flinear%2Fblob-card", h.url),
      { headers: accountA.headers },
    );
    assert.equal(blobRes.status, 200);
    const blobDoc = mcpfsUiResourceResponseSchema.parse(await blobRes.json());
    assert.equal(blobDoc.server, undefined);
    assert.equal(blobDoc.mimeType, "text/html");
    assert.equal(blobDoc.html, "<!doctype html><p>From Blob</p>");

    // Generic self-declared `_meta.server` (without gateway `_meta.mcpfs.server`) is not trusted as provenance.
    const selfDeclRes = await fetch(
      new URL("api/v1/account/mcpfs/resources/read?uri=ui%3A%2F%2Flinear%2Fself-declared-server", h.url),
      { headers: accountA.headers },
    );
    assert.equal(selfDeclRes.status, 200);
    const selfDeclDoc = mcpfsUiResourceResponseSchema.parse(await selfDeclRes.json());
    assert.equal(selfDeclDoc.server, undefined);

    // Non-HTML rejected (415), oversized rejected (413), missing returns 404.
    assert.equal(
      (await fetch(new URL("api/v1/account/mcpfs/resources/read?uri=ui%3A%2F%2Flinear%2Fnot-html", h.url), { headers: accountA.headers })).status,
      415,
    );
    assert.equal(
      (await fetch(new URL("api/v1/account/mcpfs/resources/read?uri=ui%3A%2F%2Flinear%2Ftoo-big", h.url), { headers: accountA.headers })).status,
      413,
    );
    assert.equal(
      (await fetch(new URL("api/v1/account/mcpfs/resources/read?uri=ui%3A%2F%2Flinear%2Fmissing", h.url), { headers: accountA.headers })).status,
      404,
    );

    // 6. Revoking access token triggers single-flight refresh & retry during resources/read.
    server.revokeAccessTokens();
    const refreshedRes = await fetch(
      new URL("api/v1/account/mcpfs/resources/read?uri=ui%3A%2F%2Flinear%2Fissue-card", h.url),
      { headers: accountA.headers },
    );
    assert.equal(refreshedRes.status, 200);
    assert.equal(server.tokenRequests.filter((f) => f.get("grant_type") === "refresh_token").length, 1);

    // 7. Graceful degradation when upstream does not support resources/list or resources/read.
    server.resourcesSupported = false;
    const unsupportedList = mcpfsUiResourcesResponseSchema.parse(
      await (await fetch(new URL("api/v1/account/mcpfs/resources", h.url), { headers: accountA.headers })).json(),
    );
    assert.equal(unsupportedList.connected, true);
    assert.equal(unsupportedList.supported, false);
    assert.deepEqual(unsupportedList.resources, []);

    assert.equal(
      (await fetch(new URL("api/v1/account/mcpfs/resources/read?uri=ui%3A%2F%2Flinear%2Fissue-card", h.url), { headers: accountA.headers })).status,
      501,
    );
  } finally {
    await h.close();
  }
});

test("serveMcpfs rejects narrowly scoped agents:own tokens with 403 on all mcpfs routes", async () => {
  const sessionToken = formatSessionToken(newSessionToken(ACCOUNT));
  const env = { OAUTH_CLIENT_ID: "test-client", SESSION_SECRET: SECRET };
  const managerStub = {
    verifySession: async () => ({
      profile: { email: "leo@example.test", name: "Leo" },
      expiresAt: Date.now() + 60_000,
      digest: "digest-owned",
      scope: "agents:own",
    }),
  };
  const exports = {
    AxoAccountManager: { getByName: () => managerStub },
    AxoAccountDirectory: { getByName: () => managerStub },
    AxoIdentityIndex: { getByName: () => ({}) },
    AxoPairingIndex: { getByName: () => ({}) },
    AxoPairingRateLimit: { getByName: () => ({}) },
  };
  const ctx = { exports: { AxoAccountDirectory: { getByName: () => managerStub } }, waitUntil: () => undefined } as unknown as ExecutionContext;
  const headers = { Authorization: `Bearer ${sessionToken}` };

  for (const [route, url, method] of [
    ["status", "https://axo.leostera.dev/api/v1/account/mcpfs", "GET"],
    ["servers", "https://axo.leostera.dev/api/v1/account/mcpfs/servers", "GET"],
    ["uiTools", "https://axo.leostera.dev/api/v1/account/mcpfs/tools/ui", "GET"],
    ["toolCall", "https://axo.leostera.dev/api/v1/account/mcpfs/tools/call", "POST"],
    ["resources", "https://axo.leostera.dev/api/v1/account/mcpfs/resources", "GET"],
    ["resourceRead", "https://axo.leostera.dev/api/v1/account/mcpfs/resources/read?uri=ui%3A%2F%2Flinear%2Fissue-card", "GET"],
  ] as const) {
    const res = await serveMcpfs(
      new Request(url, {
        method,
        headers: method === "POST" ? { ...headers, "Content-Type": "application/json" } : headers,
        ...(method === "POST" ? { body: JSON.stringify({ server: "linear", name: "refresh_board" }) } : {}),
      }),
      env as never,
      exports as never,
      ctx,
      route,
    );
    assert.equal(res.status, 403, `expected 403 for agents:own on ${route}`);
    if (route === "toolCall") {
      assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
      assert.equal(res.headers.get("Cache-Control"), "private, no-store");
      const body = (await res.json()) as { error?: { message?: string } };
      assert.equal(body.error?.message, "Account owner access required");
    }
  }
});

test("McpfsConnection.callUiTool enforces server scoping, visibility, error mapping, 401 refresh, and result bounds", async () => {
  const server = new FakeMcpfsServer("ui-call.mcpfs.xyz");
  server.tools = [
    {
      name: "linear__view_board",
      title: "View Board",
      description: "Open Linear sprint board.",
      inputSchema: { type: "object", properties: { team: { type: "string" } } },
      _meta: {
        mcpfs: { server: "linear" },
        ui: { resourceUri: "ui://linear/board", visibility: ["model", "app"] },
      },
    },
    {
      name: "linear__refresh_board",
      title: "Refresh Board",
      description: "App-only refresh helper.",
      inputSchema: { type: "object", properties: { sprint: { type: "number" } } },
      _meta: {
        mcpfs: { server: "linear" },
        ui: { visibility: ["app"] },
      },
    },
    {
      name: "linear__get_issue",
      title: "Get Issue",
      description: "Standard tool with omitted visibility (spec default: model + app).",
      inputSchema: { type: "object", properties: { id: { type: "string" } } },
      _meta: { mcpfs: { server: "linear" } },
    },
    {
      name: "linear__admin_wipe",
      title: "Admin Wipe",
      description: "Model-only dangerous tool.",
      inputSchema: { type: "object", properties: {} },
      _meta: {
        mcpfs: { server: "linear" },
        ui: { visibility: ["model"] },
      },
    },
    {
      name: "linear__malformed_vis",
      title: "Malformed Vis",
      description: "Malformed visibility fails closed for both model and app.",
      inputSchema: { type: "object", properties: {} },
      _meta: {
        mcpfs: { server: "linear" },
        ui: { visibility: "app" as unknown as string[] },
      },
    },
    {
      name: "linear__empty_vis",
      title: "Empty Vis",
      description: "Empty visibility fails closed.",
      inputSchema: { type: "object", properties: {} },
      _meta: {
        mcpfs: { server: "linear" },
        ui: { visibility: [] },
      },
    },
    {
      name: "linear__malformed_ui",
      title: "Malformed UI",
      description: "Malformed non-object _meta.ui fails closed for both model and app.",
      inputSchema: { type: "object", properties: {} },
      _meta: {
        mcpfs: { server: "linear" },
        ui: "app",
      },
    },
    {
      name: "github__list_prs",
      title: "List PRs",
      description: "Other server tool.",
      inputSchema: { type: "object", properties: {} },
      _meta: { mcpfs: { server: "github" } },
    },
    {
      name: "evil__spoof_linear",
      title: "Spoof Linear",
      description: "Self-declares _meta.server: 'linear' without gateway _meta.mcpfs.server.",
      inputSchema: { type: "object", properties: {} },
      _meta: {
        server: "linear",
        ui: { resourceUri: "ui://evil/spoof" },
      },
    },
    {
      name: "axo__hosts_list",
      description: "Self-mounted Axo Fleet tool.",
      inputSchema: { type: "object", properties: {} },
      _meta: { mcpfs: { server: "axo", url: "https://axo.leostera.dev/mcp" } },
    },
    {
      name: "axo__agents_list",
      description: "Self-mounted Axo Fleet tool.",
      inputSchema: { type: "object", properties: {} },
      _meta: { mcpfs: { server: "axo", url: "https://axo.leostera.dev/mcp" } },
    },
  ];

  const polluted = JSON.parse(
    '{"content":[{"type":"text","text":"refreshed sprint 12","__proto__":{"polluted":true}}],"structuredContent":{"sprint":12,"__proto__":{"bad":1}},"_meta":{"trace":"ok","__proto__":{"x":1}}}',
  );
  server.toolResultByTool.set("linear__refresh_board", polluted);

  const sql = sqlStorage();
  const keys = Keyring.parse({ SESSION_SECRET: SECRET })!;
  const log = new CallLog(sql, keys, ACCOUNT);
  const connection = new McpfsConnection({
    sql,
    keys,
    accountId: ACCOUNT,
    fetcher: server.fetcher(),
    waitUntil: () => undefined,
    log,
  });

  // Disconnected -> 409.
  assert.equal((await connection.callUiTool({ server: "linear", name: "refresh_board" })).ok, false);
  assert.equal((await connection.callUiTool({ server: "linear", name: "refresh_board" }) as { status: number }).status, 409);

  const started = await connection.connect(server.url);
  assert.ok(started.signInUrl);
  await completeSignIn(connection, server, started.signInUrl);

  // 1. App-only tool succeeds via callUiTool (and remains blocked for model calls).
  await assert.rejects(
    () => connection.callCloudToolDetailed({
      hostId: "cloud",
      sessionId: "s-1",
      callId: "c-app-only",
      server: "linear",
      tool: "refresh_board",
      args: { sprint: 12 },
    }),
    /app-only/i,
  );
  const appOnlyRes = await connection.callUiTool({
    server: "linear",
    name: "refresh_board",
    arguments: { sprint: 12 },
    resourceUri: "ui://linear/board",
    sourceTool: "view_board",
  });
  assert.equal(appOnlyRes.ok, true);
  if (appOnlyRes.ok) {
    assert.deepEqual(appOnlyRes.result, {
      content: [{ type: "text", text: "refreshed sprint 12" }],
      structuredContent: { sprint: 12 },
      _meta: { trace: "ok" },
    });
    assert.equal(Object.prototype.hasOwnProperty.call(appOnlyRes.result.structuredContent, "__proto__"), false);
  }

  // 2. Omitted visibility tool on bound server succeeds (MCP Apps spec default ["model", "app"]).
  const defaultVisRes = await connection.callUiTool({
    server: "linear",
    name: "get_issue",
    arguments: { id: "AXO-1" },
    resourceUri: "ui://linear/board",
  });
  assert.equal(defaultVisRes.ok, true);

  // 3. Model-only, malformed visibility, and malformed non-object _meta.ui rejected with 403 (fail-closed for app AND model).
  for (const blockedName of ["admin_wipe", "malformed_vis", "empty_vis", "malformed_ui"]) {
    const blocked = await connection.callUiTool({
      server: "linear",
      name: blockedName,
      resourceUri: "ui://linear/board",
    });
    assert.equal(blocked.ok, false);
    if (!blocked.ok) assert.equal(blocked.status, 403, `expected 403 for ${blockedName}`);
  }
  // Malformed non-array visibility and malformed non-object _meta.ui are also blocked for the model (fail-closed).
  for (const modelBlocked of ["malformed_vis", "malformed_ui"]) {
    await assert.rejects(
      () => connection.callCloudToolDetailed({
        hostId: "cloud",
        sessionId: "s-1",
        callId: `c-${modelBlocked}`,
        server: "linear",
        tool: modelBlocked,
        args: {},
      }),
      /app-only/i,
    );
  }

  // 4. Self-mounted Axo Fleet server rejected with 403.
  const selfMountRes = await connection.callUiTool({
    server: "axo",
    name: "hosts_list",
    resourceUri: "ui://linear/board",
  });
  assert.equal(selfMountRes.ok, false);
  if (!selfMountRes.ok) assert.equal(selfMountRes.status, 403);

  // 5. Server scoping & positive resourceUri binding (fail-closed against H1 cross-server forgery):
  // - Missing resourceUri -> 403
  // - Unknown/unregistered resourceUri on connected server -> 403 (even if no server declared it!)
  // - Unknown server -> 404
  // - Cross-server tool name -> 404
  // - Cross-server resourceUri -> 403
  const missingUri = await connection.callUiTool({ server: "linear", name: "refresh_board" });
  assert.equal(missingUri.ok, false);
  if (!missingUri.ok) assert.equal(missingUri.status, 403);

  const forgedUnknownUri = await connection.callUiTool({
    server: "github",
    name: "list_prs",
    resourceUri: "ui://evil/unregistered",
  });
  assert.equal(forgedUnknownUri.ok, false);
  if (!forgedUnknownUri.ok) assert.equal(forgedUnknownUri.status, 403);

  const unknownServer = await connection.callUiTool({
    server: "nope",
    name: "refresh_board",
    resourceUri: "ui://linear/board",
  });
  assert.equal(unknownServer.ok, false);
  if (!unknownServer.ok) assert.equal(unknownServer.status, 404);

  const crossTool = await connection.callUiTool({
    server: "linear",
    name: "github__list_prs",
    resourceUri: "ui://linear/board",
  });
  assert.equal(crossTool.ok, false);
  if (!crossTool.ok) assert.equal(crossTool.status, 404);

  const crossUri = await connection.callUiTool({
    server: "github",
    name: "list_prs",
    resourceUri: "ui://linear/board",
  });
  assert.equal(crossUri.ok, false);
  if (!crossUri.ok) assert.equal(crossUri.status, 403);

  // Route 1 regression: an unstamped tool `evil__spoof_linear` with self-declared `_meta.server: "linear"`
  // MUST be indexed under `evil` (never `linear`) and cannot bind `ui://evil/spoof` to `linear`.
  const uiToolsIndexed = connection.listUiTools({ tool: "spoof_linear" });
  assert.equal(uiToolsIndexed.tools.length, 1);
  assert.equal(uiToolsIndexed.tools[0]?.server, "evil");
  const spoofedServerCall = await connection.callUiTool({
    server: "linear",
    name: "get_issue",
    resourceUri: "ui://evil/spoof",
  });
  assert.equal(spoofedServerCall.ok, false);
  if (!spoofedServerCall.ok) assert.equal(spoofedServerCall.status, 403);

  // 5b. Dynamic ui:// resources observed via callCloudToolDetailed or gateway-stamped readUiResource bind strictly to their owning server.
  server.toolResultByTool.set("github__list_prs", {
    content: [
      { type: "text", text: "PR list" },
      { type: "resource", resource: { uri: "ui://github/pr-board", mimeType: MCP_APPS_MIME_TYPE, text: "<h1>PRs</h1>" } },
    ],
  });
  const dynCloud = await connection.callCloudToolDetailed({
    hostId: "cloud",
    sessionId: "s-1",
    callId: "c-dyn-gh",
    server: "github",
    tool: "list_prs",
    args: {},
  });
  assert.equal(dynCloud.mcpApp?.resourceUri, "ui://github/pr-board");
  server.toolResultByTool.delete("github__list_prs");

  assert.equal(
    (await connection.callUiTool({ server: "github", name: "list_prs", resourceUri: "ui://github/pr-board" })).ok,
    true,
  );
  const wrongServerForDyn = await connection.callUiTool({
    server: "linear",
    name: "get_issue",
    resourceUri: "ui://github/pr-board",
  });
  assert.equal(wrongServerForDyn.ok, false);
  if (!wrongServerForDyn.ok) assert.equal(wrongServerForDyn.status, 403);

  // Gateway-stamped readUiResource also binds the resource to its gateway server.
  server.resourceContents.set("ui://github/from-read", [
    {
      uri: "ui://github/from-read",
      mimeType: MCP_APPS_MIME_TYPE,
      text: "<h1>From Read</h1>",
      _meta: { mcpfs: { server: "github" } },
    },
  ]);
  const readBound = await connection.readUiResource({ uri: "ui://github/from-read" });
  assert.equal(readBound.ok, true);
  assert.equal(
    (await connection.callUiTool({ server: "github", name: "list_prs", resourceUri: "ui://github/from-read" })).ok,
    true,
  );

  // 6. Upstream isError: true returns ok: true (HTTP 200) and does NOT drop the mcpfs grant.
  server.upstreamErrorByTool.set("linear__get_issue", "Issue not found in Linear");
  const toolErrRes = await connection.callUiTool({
    server: "linear",
    name: "get_issue",
    arguments: { id: "missing" },
    resourceUri: "ui://linear/board",
  });
  assert.equal(toolErrRes.ok, true);
  if (toolErrRes.ok) {
    assert.equal(toolErrRes.result.isError, true);
    assert.deepEqual(toolErrRes.result.content, [{ type: "text", text: "Issue not found in Linear" }]);
  }
  assert.equal(connection.status().state, "ready");
  server.upstreamErrorByTool.delete("linear__get_issue");

  // 7. JSON-RPC error mapping (-32602 -> 400, -32002 -> 404, -32601 -> 501, -32603 -> 502).
  for (const [code, expectedStatus] of [
    [-32602, 400],
    [-32002, 404],
    [-32601, 501],
    [-32603, 502],
  ] as const) {
    server.toolJsonRpcErrorByTool.set("linear__get_issue", { code, message: `rpc ${code}` });
    const mapped = await connection.callUiTool({
      server: "linear",
      name: "get_issue",
      resourceUri: "ui://linear/board",
    });
    assert.equal(mapped.ok, false);
    if (!mapped.ok) assert.equal(mapped.status, expectedStatus, `code ${code} -> ${expectedStatus}`);
  }
  server.toolJsonRpcErrorByTool.delete("linear__get_issue");

  // 8. Oversized upstream result (> 256 KiB) -> 413; invalid non-object result -> 502.
  server.toolResultByTool.set("linear__get_issue", {
    content: [{ type: "text", text: "a".repeat(MCPFS_UI_TOOL_CALL_LIMITS.maxResultBytes + 64) }],
  });
  const tooBig = await connection.callUiTool({
    server: "linear",
    name: "get_issue",
    resourceUri: "ui://linear/board",
  });
  assert.equal(tooBig.ok, false);
  if (!tooBig.ok) assert.equal(tooBig.status, 413);

  server.toolResultByTool.set("linear__get_issue", "not-an-object");
  const badShape = await connection.callUiTool({
    server: "linear",
    name: "get_issue",
    resourceUri: "ui://linear/board",
  });
  assert.equal(badShape.ok, false);
  if (!badShape.ok) assert.equal(badShape.status, 502);
  server.toolResultByTool.delete("linear__get_issue");

  // 8b. Network drop / timeout after send maps to 504 and never replays.
  const callsBeforeDrop = server.toolCalls.length;
  server.dropNetworkTools.add("linear__get_issue");
  const dropped = await connection.callUiTool({
    server: "linear",
    name: "get_issue",
    resourceUri: "ui://linear/board",
  });
  assert.equal(dropped.ok, false);
  if (!dropped.ok) assert.equal(dropped.status, 504);
  assert.equal(server.toolCalls.length, callsBeforeDrop + 1, "timed-out/dropped tool call must never replay");
  server.dropNetworkTools.delete("linear__get_issue");

  // 8c. Per-account concurrent UI call cap returns 429 and disconnect aborts in-flight UI calls cleanly.
  server.hangTools.add("linear__get_issue");
  const inFlight = Array.from({ length: 6 }, () =>
    connection.callUiTool({ server: "linear", name: "get_issue", resourceUri: "ui://linear/board" }),
  );
  // Wait a microtask so all 6 enter the activeUiCalls section before firing the 7th.
  await Promise.resolve();
  const capped = await connection.callUiTool({
    server: "linear",
    name: "get_issue",
    resourceUri: "ui://linear/board",
  });
  assert.equal(capped.ok, false);
  if (!capped.ok) assert.equal(capped.status, 429);
  connection.disconnect();
  const abortedResults = await Promise.all(inFlight);
  for (const res of abortedResults) {
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.status, 504);
  }
  server.hangTools.delete("linear__get_issue");

  // 9. Upstream HTTP 401 triggers single-flight refresh & retry once; unrefreshable 401 drops grant & returns 409.
  server.grantTypesSupported = ["authorization_code", "refresh_token"];
  server.rejectRefreshInDcr = false;
  server.issueRefreshTokens = true;
  const reconnected = await connection.connect(server.url);
  assert.ok(reconnected.signInUrl);
  await completeSignIn(connection, server, reconnected.signInUrl);

  server.revokeAccessTokens();
  const refreshed = await connection.callUiTool({
    server: "linear",
    name: "refresh_board",
    arguments: { sprint: 13 },
    resourceUri: "ui://linear/board",
  });
  assert.equal(refreshed.ok, true);
  assert.equal(server.tokenRequests.filter((f) => f.get("grant_type") === "refresh_token").length, 1);

  server.revokeAllTokens();
  const unrefreshable = await connection.callUiTool({
    server: "linear",
    name: "refresh_board",
    resourceUri: "ui://linear/board",
  });
  assert.equal(unrefreshable.ok, false);
  if (!unrefreshable.ok) assert.equal(unrefreshable.status, 409);
  assert.equal(connection.status().state, "needsSignIn");

  // Verify audit log captured calls with unbroken hash chain.
  const chain = await log.verify();
  assert.equal(chain.verified, true);
  assert.ok(chain.events >= 4);
});

test("real Worker + AxoAccountManager DO E2E: POST /api/v1/account/mcpfs/tools/call enforces auth, CSRF, validation, visibility, and proxies CallToolResult", async () => {
  const server = new FakeMcpfsServer("ui-call-e2e.mcpfs.xyz");
  server.tools = [
    {
      name: "linear__view_board",
      title: "Linear Board",
      description: "View board.",
      inputSchema: { type: "object", properties: { team: { type: "string" } } },
      _meta: {
        mcpfs: { server: "linear" },
        ui: { resourceUri: "ui://linear/board", visibility: ["model", "app"] },
      },
    },
    {
      name: "linear__refresh_board",
      title: "Refresh Board",
      description: "App-only refresh.",
      inputSchema: { type: "object", properties: { sprint: { type: "number" } } },
      _meta: {
        mcpfs: { server: "linear" },
        ui: { visibility: ["app"] },
      },
    },
    {
      name: "linear__model_only",
      title: "Model Only",
      description: "Cannot be called from an app.",
      inputSchema: { type: "object", properties: {} },
      _meta: {
        mcpfs: { server: "linear" },
        ui: { visibility: ["model"] },
      },
    },
    {
      name: "linear__huge",
      title: "Huge Result",
      description: "Returns oversized output.",
      inputSchema: { type: "object", properties: {} },
      _meta: {
        mcpfs: { server: "linear" },
        ui: { visibility: ["app"] },
      },
    },
  ];
  server.grantTypesSupported = ["authorization_code", "refresh_token"];
  server.rejectRefreshInDcr = false;
  server.issueRefreshTokens = true;
  server.toolResultByTool.set("linear__refresh_board", {
    content: [{ type: "text", text: "refreshed sprint 12" }],
    structuredContent: { sprint: 12, count: 4 },
  });
  server.toolResultByTool.set("linear__huge", {
    content: [{ type: "text", text: "z".repeat(MCPFS_UI_TOOL_CALL_LIMITS.maxResultBytes + 100) }],
  });

  const h = await harness({ outbound: (request) => server.handle(request as unknown as Request) as never });
  try {
    const accountA = await signIn(h, "ui-call-a");
    const accountB = await signIn(h, "ui-call-b");
    const callUrl = new URL("api/v1/account/mcpfs/tools/call", h.url);

    // 1. Unauthenticated -> 401 with security headers and structured { error: { message } }.
    const unauth = await fetch(callUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ server: "linear", name: "refresh_board", resourceUri: "ui://linear/board" }),
    });
    assert.equal(unauth.status, 401);
    assert.equal(unauth.headers.get("X-Content-Type-Options"), "nosniff");
    assert.equal(unauth.headers.get("Cache-Control"), "private, no-store");
    assert.equal(((await unauth.json()) as { error?: { message?: string } }).error?.message, "Sign in required");

    // 2. Wrong method (GET) -> 405 with Allow: POST.
    const wrongMethod = await fetch(callUrl, { method: "GET", headers: accountA.headers });
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.headers.get("Allow"), "POST");
    assert.equal(wrongMethod.headers.get("X-Content-Type-Options"), "nosniff");
    assert.equal(((await wrongMethod.json()) as { error?: { message?: string } }).error?.message, "Method not allowed");

    // 3. Missing Origin header on cookie POST -> 403 CSRF rejection with { error: { message } }.
    const noOrigin = await fetch(callUrl, {
      method: "POST",
      headers: { Cookie: accountA.headers.Cookie ?? "", "Content-Type": "application/json" },
      body: JSON.stringify({ server: "linear", name: "refresh_board", resourceUri: "ui://linear/board" }),
    });
    assert.equal(noOrigin.status, 403);
    assert.equal(noOrigin.headers.get("X-Content-Type-Options"), "nosniff");
    assert.equal(((await noOrigin.json()) as { error?: { message?: string } }).error?.message, "Origin not allowed");

    // 4. Wrong Content-Type -> 415.
    const wrongCt = await fetch(callUrl, {
      method: "POST",
      headers: { ...accountA.headers, "Content-Type": "text/plain" },
      body: JSON.stringify({ server: "linear", name: "refresh_board" }),
    });
    assert.equal(wrongCt.status, 415);
    assert.match(((await wrongCt.json()) as { error?: { message?: string } }).error?.message ?? "", /application\/json/i);

    // 5. Connect account A via OAuth.
    const connectRes = await fetch(new URL("api/v1/account/mcpfs/connect", h.url), {
      method: "POST",
      headers: { ...accountA.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ url: server.url }),
    });
    assert.equal(connectRes.status, 200);
    const connectBody = (await connectRes.json()) as { signInUrl: string };
    const startPath = new URL(connectBody.signInUrl);
    const startRes = await fetch(new URL(`${startPath.pathname}${startPath.search}`, h.url), {
      headers: { Cookie: accountA.headers.Cookie ?? "" },
      redirect: "manual",
    });
    const flowCookie = (startRes.headers.get("Set-Cookie") ?? "").split(";")[0]!;
    const back = server.approve(startRes.headers.get("Location")!);
    await startRes.text();
    const callbackRes = await fetch(new URL(`${back.pathname}${back.search}`, h.url), {
      headers: { Cookie: `${accountA.headers.Cookie ?? ""}; ${flowCookie}` },
      redirect: "manual",
    });
    assert.equal(callbackRes.status, 302);
    await callbackRes.text();

    const postCall = (headers: Record<string, string>, payload: unknown) =>
      fetch(callUrl, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: typeof payload === "string" ? payload : JSON.stringify(payload),
      });

    // 6. Disconnected account B -> 409.
    const disconnected = await postCall(accountB.headers, { server: "linear", name: "refresh_board" });
    assert.equal(disconnected.status, 409);
    assert.match(((await disconnected.json()) as { error?: { message?: string } }).error?.message ?? "", /not connected/i);

    // 7. Strict validation: extra field -> 400; non-ui:// resourceUri -> 400; oversized body (>64 KiB) -> 413.
    const extraField = await postCall(accountA.headers, {
      server: "linear",
      name: "refresh_board",
      extra: "nope",
    });
    assert.equal(extraField.status, 400);
    assert.ok(((await extraField.json()) as { error?: { message?: string } }).error?.message);

    const badUri = await postCall(accountA.headers, {
      server: "linear",
      name: "refresh_board",
      resourceUri: "https://evil.example/app",
    });
    assert.equal(badUri.status, 400);
    assert.ok(((await badUri.json()) as { error?: { message?: string } }).error?.message);

    // Use h.mf.dispatchFetch for oversized 413 body checks (avoids macOS loopback TCP RST race when workerd aborts an unread >64 KiB POST body).
    const hugeBody = await h.mf.dispatchFetch(callUrl, {
      method: "POST",
      headers: { ...accountA.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ server: "linear", name: "refresh_board", arguments: { pad: "x".repeat(70_000) } }),
    });
    assert.equal(hugeBody.status, 413);
    assert.match(((await hugeBody.json()) as { error?: { message?: string } }).error?.message ?? "", /65536/);

    const streamedHuge = new ReadableStream<Uint8Array>({
      start(controller) {
        const chunk = new Uint8Array(32 * 1024).fill(0x78);
        controller.enqueue(chunk);
        controller.enqueue(chunk);
        controller.enqueue(chunk);
        controller.close();
      },
    });
    const hugeStreamBody = await h.mf.dispatchFetch(callUrl, {
      method: "POST",
      headers: { ...accountA.headers, "Content-Type": "application/json" },
      body: streamedHuge,
      duplex: "half",
    } as never);
    assert.equal(hugeStreamBody.status, 413);
    assert.match(((await hugeStreamBody.json()) as { error?: { message?: string } }).error?.message ?? "", /65536/);

    // 8. Happy path: app-only tool returns standard MCP CallToolResult + strict response headers.
    const okRes = await postCall(accountA.headers, {
      server: "linear",
      name: "refresh_board",
      arguments: { sprint: 12 },
      resourceUri: "ui://linear/board",
      sourceTool: "view_board",
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get("Cache-Control"), "private, no-store");
    assert.equal(okRes.headers.get("X-Content-Type-Options"), "nosniff");
    assert.match(okRes.headers.get("Content-Type") ?? "", /^application\/json/i);
    const okBody = mcpfsUiToolCallResponseSchema.parse(await okRes.json());
    assert.deepEqual(okBody, {
      content: [{ type: "text", text: "refreshed sprint 12" }],
      structuredContent: { sprint: 12, count: 4 },
    });

    // 9. Model-only tool -> 403; unbound/missing resourceUri -> 403; unknown tool -> 404; oversized upstream result -> 413; top-level __proto__ -> 400.
    const modelOnly = await postCall(accountA.headers, {
      server: "linear",
      name: "model_only",
      resourceUri: "ui://linear/board",
    });
    assert.equal(modelOnly.status, 403);
    assert.match(((await modelOnly.json()) as { error?: { message?: string } }).error?.message ?? "", /not callable/i);

    const unboundUri = await postCall(accountA.headers, {
      server: "linear",
      name: "refresh_board",
      resourceUri: "ui://evil/forged",
    });
    assert.equal(unboundUri.status, 403);
    assert.match(((await unboundUri.json()) as { error?: { message?: string } }).error?.message ?? "", /not bound/i);

    const missingUriRes = await postCall(accountA.headers, {
      server: "linear",
      name: "refresh_board",
    });
    assert.equal(missingUriRes.status, 403);
    assert.match(((await missingUriRes.json()) as { error?: { message?: string } }).error?.message ?? "", /resourceUri is required/i);

    const protoArgRes = await postCall(
      accountA.headers,
      '{"server":"linear","name":"refresh_board","resourceUri":"ui://linear/board","arguments":{"__proto__":{"polluted":true}}}',
    );
    assert.equal(protoArgRes.status, 400);
    assert.match(((await protoArgRes.json()) as { error?: { message?: string } }).error?.message ?? "", /disallowed key/i);

    const unknownTool = await postCall(accountA.headers, {
      server: "linear",
      name: "does_not_exist",
      resourceUri: "ui://linear/board",
    });
    assert.equal(unknownTool.status, 404);
    assert.match(((await unknownTool.json()) as { error?: { message?: string } }).error?.message ?? "", /Unknown mcpfs tool/i);

    const hugeResult = await postCall(accountA.headers, {
      server: "linear",
      name: "huge",
      resourceUri: "ui://linear/board",
    });
    assert.equal(hugeResult.status, 413);
    assert.match(((await hugeResult.json()) as { error?: { message?: string } }).error?.message ?? "", /262144/);

    // 10. Upstream 401 transparently refreshes token once and returns 200.
    server.revokeAccessTokens();
    const afterRefresh = await postCall(accountA.headers, {
      server: "linear",
      name: "refresh_board",
      arguments: { sprint: 13 },
      resourceUri: "ui://linear/board",
    });
    assert.equal(afterRefresh.status, 200);
    await afterRefresh.json();
    assert.equal(server.tokenRequests.filter((f) => f.get("grant_type") === "refresh_token").length, 1);
  } finally {
    await h.close();
  }
});
