import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { test } from "node:test";
import { harness, signIn, signInNative } from "./harness";
import { listHosts, localCall, terminate, waitFor } from "./axod-support";
import { HttpTransport, McpClient } from "../../../mcp/managed-agents/conformance/client.ts";
import { runConformance } from "../../../mcp/managed-agents/conformance/suite.ts";

function resolveRunfile(envName: string): string {
  const raw = process.env[envName];
  assert.ok(raw, `missing env var ${envName}`);
  if (isAbsolute(raw) && existsSync(raw)) return raw;
  const roots = [
    process.cwd(),
    process.env.RUNFILES_DIR,
    process.env.TEST_SRCDIR,
    process.env.TEST_SRCDIR ? join(process.env.TEST_SRCDIR, "_main") : undefined,
    process.env.RUNFILES_DIR ? join(process.env.RUNFILES_DIR, "_main") : undefined,
  ].filter((p): p is string => Boolean(p));
  for (const root of roots) {
    const candidate = resolve(root, raw);
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`runfile ${envName}=${raw} not found under ${roots.join(", ")}`);
}

test("remote Streamable HTTP MCP endpoint passes the managed-agents conformance suite over the relay", async () => {
  const axodBinary = resolveRunfile("AXOD_BINARY");
  const fakePiBinary = resolveRunfile("AXO_TEST_FAKE_PI");

  const api = await harness();

  // Keep paths short under /tmp so macOS Unix socket paths stay < 104 bytes.
  const tag = randomBytes(4).toString("hex");
  const root = `/tmp/axm-r-${tag}`;
  const home = join(root, "home");
  const serverDirectory = join(root, "srv");
  const releaseDir = join(root, "rel");
  const piExtPath = join(root, "pi-ext.js");
  const socketPath = join(root, "axod.sock");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(serverDirectory, { recursive: true, mode: 0o700 });
  mkdirSync(releaseDir, { recursive: true, mode: 0o700 });
  writeFileSync(piExtPath, "// test fixture\n");

  let daemon: ChildProcess | undefined;
  let daemonStderr = "";
  let primaryClient: McpClient | undefined;
  let otherClient: McpClient | undefined;
  try {
    // 1. OAuth 2.0 discovery metadata (RFC 9728 + RFC 8414).
    const prmRes = await fetch(new URL(".well-known/oauth-protected-resource", api.url));
    assert.equal(prmRes.status, 200);
    const prm = (await prmRes.json()) as {
      authorization_servers: string[];
      bearer_methods_supported: string[];
    };
    assert.ok(prm.authorization_servers.length >= 1);
    assert.ok(prm.bearer_methods_supported.includes("header"));

    const asmRes = await fetch(new URL(".well-known/oauth-authorization-server", api.url));
    assert.equal(asmRes.status, 200);
    const asm = (await asmRes.json()) as {
      authorization_endpoint: string;
      token_endpoint: string;
      registration_endpoint: string;
    };
    assert.ok(asm.authorization_endpoint.endsWith("/oauth/authorize"));
    assert.ok(asm.token_endpoint.endsWith("/oauth/token"));
    assert.ok(asm.registration_endpoint.endsWith("/oauth/register"));

    const mcpPrmRes = await fetch(new URL(".well-known/oauth-protected-resource/mcp", api.url));
    assert.equal(mcpPrmRes.status, 200);
    const mcpPrm = (await mcpPrmRes.json()) as { resource: string; authorization_servers: string[] };
    assert.ok(mcpPrm.resource.endsWith("/mcp"));

    // 2. Boot an isolated axod backed by fake_pi and pair it to the owner's account.
    daemon = spawn(
      axodBinary,
      [
        "--server-dir",
        serverDirectory,
        "--socket",
        socketPath,
        "--relay-url",
        api.url,
        "--host-credentials",
        "files",
      ],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          HOME: home,
          AXO_PI_EXECUTABLE: fakePiBinary,
          AXO_PI_EXTENSION_PATH: piExtPath,
          AXO_FAKE_PI_STARTUP_MS: "50",
          AXO_FAKE_PI_TEST_COMMANDS: "1",
          AXO_FAKE_PI_RELEASE_DIR: releaseDir,
          AXO_FAKE_PI_LOG: join(root, "pi.log"),
          AXO_NO_LIFELINE: "1",
          AXOD: axodBinary,
        },
      },
    );
    daemon.stderr?.on("data", (d) => {
      daemonStderr += d.toString("utf8");
    });
    await new Promise<void>((resolveSpawn, rejectSpawn) => {
      daemon!.once("spawn", () => resolveSpawn());
      daemon!.once("error", rejectSpawn);
    });
    await waitFor(
      "the axod socket",
      15_000,
      async () => (existsSync(socketPath) ? true : undefined),
      daemon,
    );

    const ownerSubject = `owner-${tag}`;
    const webSession = await signIn(api, ownerSubject);
    const pairingRes = await fetch(new URL("api/v1/account/host-pairings", api.url), {
      method: "POST",
      headers: webSession.headers,
    });
    assert.equal(pairingRes.status, 200);
    const { code } = (await pairingRes.json()) as { code: string };
    const linked = (await localCall(socketPath, "axo.relay.link", { code })) as {
      linked: boolean;
    };
    assert.equal(linked.linked, true);

    const registered = await waitFor(
      "axod host registration",
      20_000,
      async () => (await listHosts(api.url, webSession)).find((host) => host.status === "online"),
      daemon,
    );
    const { hostId } = registered;
    const mcpUrl = new URL(`api/v1/account/hosts/${hostId}/mcp`, api.url).toString();

    // 3. Auth & method enforcement on the per-host Streamable HTTP MCP endpoint.
    const getRes = await fetch(mcpUrl, { method: "GET" });
    assert.equal(getRes.status, 405);
    assert.equal(getRes.headers.get("allow"), "POST, DELETE, OPTIONS");

    const unauthRes = await fetch(mcpUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    assert.equal(unauthRes.status, 401);
    assert.match(unauthRes.headers.get("www-authenticate") ?? "", /^Bearer resource_metadata=/);

    // Another account cannot address this host at all (404).
    const stranger = await signInNative(api, `stranger-${tag}`);
    const strangerRes = await fetch(mcpUrl, {
      method: "POST",
      headers: { "content-type": "application/json", ...stranger.headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    assert.equal(strangerRes.status, 404);

    // 4. Two distinct OAuth bearer tokens on the SAME account -> distinct Principal::Remote clients!
    const primary = await signInNative(api, ownerSubject);
    const other = await signInNative(api, ownerSubject);
    assert.equal(primary.accountId, other.accountId);
    assert.notEqual(primary.token, other.token);

    // A hand-started local Session on the Mac is invisible to remote OAuth clients (§10.1).
    const localCreated = (await localCall(socketPath, "axo.session.create", {})) as {
      id: string;
    };
    const localSessionId = localCreated.id;

    primaryClient = new McpClient(new HttpTransport(mcpUrl, primary.headers));
    await primaryClient.discover();
    const hiddenErr = await primaryClient.callToolErr("agents_get", {
      agentId: localSessionId,
    });
    assert.equal(hiddenErr.code, "unknownAgent");
    await primaryClient.close();

    // 5. Run the transport-agnostic dev.leostera.mcp/managed-agents conformance suite over HTTP!
    primaryClient = new McpClient(new HttpTransport(mcpUrl, primary.headers));
    otherClient = new McpClient(new HttpTransport(mcpUrl, other.headers));

    const suite = await runConformance(primaryClient, {
      holdPromptText: "[hold]",
      releaseTurn: async (agentId: string) => {
        writeFileSync(join(releaseDir, `${agentId}.release`), "1");
      },
      toolPromptText: "[tool] inspect remote build",
      otherPrincipalClient: otherClient,
    });

    const failures = suite.results.filter((r) => r.status === "failed");
    assert.deepEqual(
      failures,
      [],
      `Remote HTTP MCP conformance failures:\n${JSON.stringify(failures, null, 2)}\naxod stderr:\n${daemonStderr}\npi log:\n${existsSync(join(root, "pi.log")) ? readFileSync(join(root, "pi.log"), "utf8") : ""}`,
    );

    // All 13/13 scenarios (including principal-visibility and mcp-tasks-extension) MUST pass with 0 skips!
    assert.equal(
      suite.skipped,
      0,
      `unexpected skips: ${JSON.stringify(suite.results.filter((r) => r.status === "skipped"), null, 2)}`,
    );
    assert.ok(suite.passed >= 13, `expected >= 13 passed scenarios, got ${suite.passed}`);

    // 6. When the host goes offline, MCP returns structured agentUnavailable (retry: "safe").
    await terminate(daemon);
    daemon = undefined;
    const offlineErr = await waitFor(
      "host offline response over MCP",
      10_000,
      async () => {
        try {
          return await primaryClient!.callToolErr("agents_list", {});
        } catch {
          return undefined;
        }
      },
    );
    assert.equal(offlineErr.code, "agentUnavailable");
    assert.equal(offlineErr.retry, "safe");
  } finally {
    await otherClient?.close().catch(() => {});
    await primaryClient?.close().catch(() => {});
    if (daemon) await terminate(daemon);
    await api.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("account-wide POST /mcp + OAuth 2.1 PKCE passes managed-agents conformance across the fleet", async () => {
  const axodBinary = resolveRunfile("AXOD_BINARY");
  const fakePiBinary = resolveRunfile("AXO_TEST_FAKE_PI");

  const api = await harness();
  const tag = randomBytes(4).toString("hex");
  const root = `/tmp/axm-f-${tag}`;
  const home = join(root, "home");
  const serverDirectory = join(root, "srv");
  const releaseDir = join(root, "rel");
  const piExtPath = join(root, "pi-ext.js");
  const socketPath = join(root, "axod.sock");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(serverDirectory, { recursive: true, mode: 0o700 });
  mkdirSync(releaseDir, { recursive: true, mode: 0o700 });
  writeFileSync(piExtPath, "// test fixture\n");

  let daemon: ChildProcess | undefined;
  let fleetPrimary: McpClient | undefined;
  let fleetOther: McpClient | undefined;
  try {
    daemon = spawn(
      axodBinary,
      [
        "--server-dir",
        serverDirectory,
        "--socket",
        socketPath,
        "--relay-url",
        api.url,
        "--host-credentials",
        "files",
      ],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          HOME: home,
          AXO_PI_EXECUTABLE: fakePiBinary,
          AXO_PI_EXTENSION_PATH: piExtPath,
          AXO_FAKE_PI_STARTUP_MS: "50",
          AXO_FAKE_PI_TEST_COMMANDS: "1",
          AXO_FAKE_PI_RELEASE_DIR: releaseDir,
          AXO_FAKE_PI_LOG: join(root, "pi.log"),
          AXO_NO_LIFELINE: "1",
          AXOD: axodBinary,
        },
      },
    );
    await new Promise<void>((resolveSpawn, rejectSpawn) => {
      daemon!.once("spawn", () => resolveSpawn());
      daemon!.once("error", rejectSpawn);
    });
    await waitFor(
      "the axod socket",
      15_000,
      async () => (existsSync(socketPath) ? true : undefined),
      daemon,
    );

    const ownerSubject = `fleet-owner-${tag}`;
    const webSession = await signIn(api, ownerSubject);
    const pairingRes = await fetch(new URL("api/v1/account/host-pairings", api.url), {
      method: "POST",
      headers: webSession.headers,
    });
    assert.equal(pairingRes.status, 200);
    const { code } = (await pairingRes.json()) as { code: string };
    const linked = (await localCall(socketPath, "axo.relay.link", { code })) as {
      linked: boolean;
    };
    assert.equal(linked.linked, true);

    const registered = await waitFor(
      "axod host registration",
      20_000,
      async () => (await listHosts(api.url, webSession)).find((host) => host.status === "online"),
      daemon,
    );
    const { hostId } = registered;

    const accountMcpUrl = new URL("mcp", api.url).toString();
    const unauthAccountRes = await fetch(accountMcpUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    assert.equal(unauthAccountRes.status, 401);
    assert.match(
      unauthAccountRes.headers.get("www-authenticate") ?? "",
      /resource_metadata="[^"]+\/\.well-known\/oauth-protected-resource\/mcp"/,
    );

    const mintOAuthToken = async (clientName: string): Promise<string> => {
      const redirectUri = "http://127.0.0.1:41999/callback";
      const regRes = await fetch(new URL("oauth/register", api.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_name: clientName, redirect_uris: [redirectUri] }),
      });
      assert.equal(regRes.status, 201);
      const reg = (await regRes.json()) as { client_id: string };
      assert.ok(reg.client_id.length > 0);

      const verifier = randomBytes(32).toString("base64url");
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      const state = `st-${randomBytes(8).toString("hex")}`;
      const authorizeUrl = new URL("oauth/authorize", api.url);
      authorizeUrl.searchParams.set("response_type", "code");
      authorizeUrl.searchParams.set("client_id", reg.client_id);
      authorizeUrl.searchParams.set("redirect_uri", redirectUri);
      authorizeUrl.searchParams.set("code_challenge", challenge);
      authorizeUrl.searchParams.set("code_challenge_method", "S256");
      authorizeUrl.searchParams.set("state", state);

      const unauthGet = await fetch(authorizeUrl, { redirect: "manual" });
      assert.equal(unauthGet.status, 200);
      assert.match(await unauthGet.text(), /href="\/api\/auth\/cloudflare\/start"/);
      assert.match(unauthGet.headers.get("set-cookie") ?? "", /^__Host-axo_oauth_next=/);

      const authGet = await fetch(authorizeUrl, {
        headers: { Cookie: webSession.headers.Cookie },
        redirect: "manual",
      });
      assert.equal(authGet.status, 200);
      const html = await authGet.text();
      const consentMatch = /name="consent"\s+value="([^"]+)"/.exec(html);
      assert.ok(consentMatch?.[1], "expected consent token in HTML");
      const csrfCookie = (authGet.headers.get("set-cookie") ?? "").split(";")[0]!;
      assert.ok(csrfCookie.startsWith("__Host-axo_oauth_csrf="));

      const approveRes = await fetch(new URL("oauth/authorize", api.url), {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          Cookie: `${webSession.headers.Cookie}; ${csrfCookie}`,
        },
        body: new URLSearchParams({ consent: consentMatch[1]!, decision: "approve" }).toString(),
        redirect: "manual",
      });
      assert.equal(approveRes.status, 302);
      const callbackUrl = new URL(approveRes.headers.get("location")!);
      assert.equal(callbackUrl.searchParams.get("state"), state);
      const authCode = callbackUrl.searchParams.get("code");
      assert.ok(authCode);

      const tokenRes = await fetch(new URL("oauth/token", api.url), {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: authCode!,
          redirect_uri: redirectUri,
          client_id: reg.client_id,
          code_verifier: verifier,
        }).toString(),
      });
      assert.equal(tokenRes.status, 200);
      const tok = (await tokenRes.json()) as { access_token: string; token_type: string };
      assert.equal(tok.token_type, "Bearer");
      assert.ok(tok.access_token.startsWith("axo1."));

      const replayRes = await fetch(new URL("oauth/token", api.url), {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: authCode!,
          redirect_uri: redirectUri,
          client_id: reg.client_id,
          code_verifier: verifier,
        }).toString(),
      });
      assert.equal(replayRes.status, 400);
      return tok.access_token;
    };

    const oauthPrimaryToken = await mintOAuthToken("mcpfs-primary");
    const oauthOtherToken = await mintOAuthToken("mcpfs-other");

    fleetPrimary = new McpClient(
      new HttpTransport(accountMcpUrl, { authorization: `Bearer ${oauthPrimaryToken}` }),
    );
    fleetOther = new McpClient(
      new HttpTransport(accountMcpUrl, { authorization: `Bearer ${oauthOtherToken}` }),
    );

    await fleetPrimary.discover();
    const hostsCallRes = await fetch(accountMcpUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${oauthPrimaryToken}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 9001,
        method: "tools/call",
        params: { name: "hosts_list", arguments: {} },
      }),
    });
    assert.equal(hostsCallRes.status, 200);
    const hostsJson = (await hostsCallRes.json()) as {
      result: {
        structuredContent: {
          hosts: Array<{ name: string; hostId: string; online: boolean; workspacePrefix: string }>;
        };
      };
    };
    const onlineHost = hostsJson.result.structuredContent.hosts.find((h) => h.hostId === hostId);
    assert.ok(onlineHost && onlineHost.online);
    assert.equal(onlineHost.workspacePrefix, `file://${onlineHost.name}/`);

    // Create via `file://<host>:/<path>` AND `file://<host>/<path>` workspace URI!
    const wsDir = join(root, "ws-uri");
    mkdirSync(wsDir, { recursive: true });
    const wsReal = realpathSync(wsDir);
    const createdColon = (await fleetPrimary.callToolOk("agents_create", {
      idempotencyKey: `uri-colon-${tag}`,
      harness: "pi",
      workspace: `file://${onlineHost.name}:${wsDir}`,
    })) as { agent: { id: string; workspace?: string } };
    assert.ok(createdColon.agent.id.startsWith(`${onlineHost.name}:`));
    assert.equal(createdColon.agent.workspace, `file://${onlineHost.name}${wsReal}`);

    const createdSlash = (await fleetPrimary.callToolOk("agents_create", {
      idempotencyKey: `uri-slash-${tag}`,
      harness: "pi",
      workspace: `file://${onlineHost.name}${wsDir}`,
    })) as { agent: { id: string; workspace?: string } };
    assert.ok(createdSlash.agent.id.startsWith(`${onlineHost.name}:`));
    assert.equal(createdSlash.agent.workspace, `file://${onlineHost.name}${wsReal}`);

    await fleetPrimary.callToolOk("agents_delete", { agentId: createdColon.agent.id, mode: "archive" });
    await fleetPrimary.callToolOk("agents_delete", { agentId: createdSlash.agent.id, mode: "archive" });

    // Run the ENTIRE 13-scenario dev.leostera.mcp/managed-agents conformance suite against `POST /mcp`!
    const fleetSuite = await runConformance(fleetPrimary, {
      holdPromptText: "[hold]",
      releaseTurn: async (agentId: string) => {
        const rawId = agentId.includes(":") ? agentId.slice(agentId.indexOf(":") + 1) : agentId;
        writeFileSync(join(releaseDir, `${rawId}.release`), "1");
      },
      toolPromptText: "[tool] inspect fleet build",
      otherPrincipalClient: fleetOther,
    });
    const fleetFailures = fleetSuite.results.filter((r) => r.status === "failed");
    assert.deepEqual(
      fleetFailures,
      [],
      `Account-wide /mcp conformance failures:\n${JSON.stringify(fleetFailures, null, 2)}`,
    );
    assert.equal(fleetSuite.skipped, 0);
    assert.ok(fleetSuite.passed >= 13, `expected >= 13 passed fleet scenarios, got ${fleetSuite.passed}`);
  } finally {
    await fleetOther?.close().catch(() => {});
    await fleetPrimary?.close().catch(() => {});
    if (daemon) await terminate(daemon);
    await api.close();
    rmSync(root, { recursive: true, force: true });
  }
});
