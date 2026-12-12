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

test("KeystoneDB 0.4.0 durable offline inbox, qlen cap, cancel-before-pickup, and deliveredAt read receipts", async () => {
  const axodBinary = resolveRunfile("AXOD_BINARY");
  const fakePiBinary = resolveRunfile("AXO_TEST_FAKE_PI");

  const api = await harness({ keystone: true });
  const tag = randomBytes(4).toString("hex");
  const root = `/tmp/axm-k-${tag}`;
  const home = join(root, "home");
  const serverDirectory = join(root, "srv");
  const releaseDir = join(root, "rel");
  const piExtPath = join(root, "pi-ext.js");
  const socketPath = join(root, "axod.sock");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(serverDirectory, { recursive: true, mode: 0o700 });
  mkdirSync(releaseDir, { recursive: true, mode: 0o700 });
  writeFileSync(piExtPath, "// test fixture\n");

  const spawnDaemon = async (): Promise<ChildProcess> => {
    const proc = spawn(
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
      proc.once("spawn", () => resolveSpawn());
      proc.once("error", rejectSpawn);
    });
    await waitFor(
      "the axod socket",
      15_000,
      async () => (existsSync(socketPath) ? true : undefined),
      proc,
    );
    return proc;
  };

  let daemon: ChildProcess | undefined;
  let primaryClient: McpClient | undefined;
  let otherClient: McpClient | undefined;
  try {
    daemon = await spawnDaemon();
    const ownerSubject = `keystone-owner-${tag}`;
    const webSession = await signIn(api, ownerSubject);
    const pairingRes = await fetch(new URL("api/v1/account/host-pairings", api.url), {
      method: "POST",
      headers: webSession.headers,
    });
    assert.equal(pairingRes.status, 200);
    const { code } = (await pairingRes.json()) as { code: string };
    const linked = (await localCall(socketPath, "axo.relay.link", { code })) as { linked: boolean };
    assert.equal(linked.linked, true);

    await waitFor(
      "axod host online",
      20_000,
      async () => (await listHosts(api.url, webSession)).find((host) => host.status === "online"),
      daemon,
    );

    const primary = await signInNative(api, ownerSubject);
    const other = await signInNative(api, ownerSubject);
    const accountMcpUrl = new URL("mcp", api.url).toString();
    primaryClient = new McpClient(new HttpTransport(accountMcpUrl, primary.headers));
    otherClient = new McpClient(new HttpTransport(accountMcpUrl, other.headers));

    const discovered = await primaryClient.discover();
    assert.equal(discovered.settings.offlineQueue, true, "expected offlineQueue: true capability");

    // 1. Create an agent while online and verify online `agents_prompt` stamps `deliveredAt` read receipt!
    const created = (await primaryClient.callToolOk("agents_create", {
      idempotencyKey: `ks-create-${tag}`,
      harness: "pi",
      name: "keystone-inbox-agent",
    })) as { agent: { id: string } };
    const agentId = created.agent.id;

    const onlinePrompt = (await primaryClient.callToolOk("agents_prompt", {
      agentId,
      requestId: `ks-online-${tag}`,
      delivery: "turn",
      text: "online hello",
    })) as { submission: { id: string; deliveredAt?: string; state: string } };
    assert.ok(onlinePrompt.submission.deliveredAt, "online prompt must carry deliveredAt read receipt");

    const onlineDone = (await primaryClient.callToolOk("agents_submission", {
      agentId,
      submissionId: onlinePrompt.submission.id,
      waitMs: 10_000,
    })) as { submission: { state: string; deliveredAt?: string; reply?: { text: string } } };
    assert.equal(onlineDone.submission.state, "completed");
    assert.equal(onlineDone.submission.deliveredAt, onlinePrompt.submission.deliveredAt);

    // 2. Take the Mac OFFLINE!
    await terminate(daemon);
    daemon = undefined;
    await waitFor(
      "axod host offline",
      15_000,
      async () => (await listHosts(api.url, webSession)).find((host) => host.status === "offline"),
    );

    // 2a. Principal isolation while offline (§10.1): other client gets unknownAgent and queues nothing.
    const otherErr = await otherClient.callToolErr("agents_prompt", {
      agentId,
      requestId: `ks-stranger-${tag}`,
      text: "should be refused",
    });
    assert.equal(otherErr.code, "unknownAgent");

    // 2b. Queue a prompt while offline -> `state: "queued"`, NO `deliveredAt` read receipt!
    const queuedCancel = (await primaryClient.callToolOk("agents_prompt", {
      agentId,
      requestId: `ks-cancel-${tag}`,
      delivery: "followUp",
      text: "MUST_NEVER_BE_DELIVERED",
    })) as { submission: { id: string; state: string; deliveredAt?: string } };
    assert.equal(queuedCancel.submission.state, "queued");
    assert.equal(queuedCancel.submission.deliveredAt, undefined);

    // 2c. Idempotent replay & conflict while offline!
    const replay = (await primaryClient.callToolOk("agents_prompt", {
      agentId,
      requestId: `ks-cancel-${tag}`,
      delivery: "followUp",
      text: "MUST_NEVER_BE_DELIVERED",
    })) as { submission: { id: string; state: string }; duplicate?: true };
    assert.equal(replay.duplicate, true);
    assert.equal(replay.submission.id, queuedCancel.submission.id);

    const conflict = await primaryClient.callToolErr("agents_prompt", {
      agentId,
      requestId: `ks-cancel-${tag}`,
      delivery: "followUp",
      text: "DIFFERENT_PAYLOAD",
    });
    assert.equal(conflict.code, "idempotencyConflict");

    // 2d. Cancel the queued prompt BEFORE pickup -> `state: "cancelled"`, NO `deliveredAt`!
    const cancelled = (await primaryClient.callToolOk("agents_cancel", {
      agentId,
      submissionId: queuedCancel.submission.id,
    })) as { submission: { id: string; state: string; deliveredAt?: string } };
    assert.equal(cancelled.submission.state, "cancelled");
    assert.equal(cancelled.submission.deliveredAt, undefined);

    // 2e. Verify per-agent colocated `qlen` 32-item cap + decrement on cancel!
    const capSubIds: string[] = [];
    for (let i = 0; i < 32; i++) {
      const q = (await primaryClient.callToolOk("agents_prompt", {
        agentId,
        requestId: `ks-cap-${tag}-${String(i).padStart(2, "0")}`,
        delivery: "followUp",
        text: `cap item ${i}`,
      })) as { submission: { id: string; state: string } };
      assert.equal(q.submission.state, "queued");
      capSubIds.push(q.submission.id);
    }
    const overCap = await primaryClient.callToolErr("agents_prompt", {
      agentId,
      requestId: `ks-cap-overflow-${tag}`,
      delivery: "followUp",
      text: "33rd item should be busy",
    });
    assert.equal(overCap.code, "busy");
    // Cancel all 32 cap items -> qlen returns to 0!
    for (const sid of capSubIds) {
      const c = (await primaryClient.callToolOk("agents_cancel", {
        agentId,
        submissionId: sid,
      })) as { submission: { state: string } };
      assert.equal(c.submission.state, "cancelled");
    }

    // 3. Queue a durable prompt while offline, start zero-poll `agents_submission({ waitMs })`,
    //    then WAKE the Mac (restart axod) -> watch wakes, stamps `deliveredAt` read receipt, and completes!
    const queuedWake = (await primaryClient.callToolOk("agents_prompt", {
      agentId,
      requestId: `ks-wake-${tag}`,
      delivery: "followUp",
      text: "durable wake hello",
    })) as { submission: { id: string; state: string; deliveredAt?: string } };
    assert.equal(queuedWake.submission.state, "queued");
    assert.equal(queuedWake.submission.deliveredAt, undefined);

    const waitPromise = primaryClient.callToolOk("agents_submission", {
      agentId,
      submissionId: queuedWake.submission.id,
      waitMs: 20_000,
    }) as Promise<{
      submission: { id: string; state: string; deliveredAt?: string; reply?: { text: string } };
    }>;

    // Wake the Mac!
    daemon = await spawnDaemon();
    const wakeResult = await waitPromise;
    assert.equal(wakeResult.submission.id, queuedWake.submission.id);
    assert.ok(wakeResult.submission.deliveredAt, "drained submission must carry deliveredAt read receipt");
    assert.equal(wakeResult.submission.state, "completed");
    assert.ok(wakeResult.submission.reply?.text, "expected assistant reply after offline drain");

    // 4. Verify the cancelled offline prompt was NEVER delivered to axod!
    const history = (await primaryClient.callToolOk("agents_history", {
      agentId,
      limit: 50,
    })) as { items: Array<{ text?: string }> };
    assert.ok(
      !history.items.some((item) => item.text?.includes("MUST_NEVER_BE_DELIVERED")),
      "cancelled offline prompt must never be delivered after wake",
    );
    assert.ok(
      history.items.some((item) => item.text?.includes("durable wake hello")),
      "drained offline prompt must appear in agent history",
    );
  } finally {
    await otherClient?.close().catch(() => {});
    await primaryClient?.close().catch(() => {});
    if (daemon) await terminate(daemon);
    await api.close();
    rmSync(root, { recursive: true, force: true });
  }
});
