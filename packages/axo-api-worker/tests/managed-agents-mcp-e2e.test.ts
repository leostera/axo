import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { harness, signIn, signInNative } from "./harness";
import { listHosts, localCall, terminate, waitFor } from "./axod-support";
import { HttpTransport, McpClient } from "../../../mcp/managed-agents/conformance/client.ts";
import { runConformance } from "../../../mcp/managed-agents/conformance/suite.ts";
import {
  decodeFleetCursor,
  mergeFleetAgentsPage,
  type FleetHostPage,
} from "../src/mcp/fleet-pagination";

async function mintOAuthToken(
  apiUrl: string,
  webCookie: string,
  clientName: string,
  scope?: string,
): Promise<{ accessToken: string; scope: string }> {
  const redirectUri = "http://127.0.0.1:41999/callback";
  const regRes = await fetch(new URL("oauth/register", apiUrl), {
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
  const authorizeUrl = new URL("oauth/authorize", apiUrl);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", reg.client_id);
  authorizeUrl.searchParams.set("redirect_uri", redirectUri);
  authorizeUrl.searchParams.set("code_challenge", challenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  authorizeUrl.searchParams.set("state", state);
  if (scope) authorizeUrl.searchParams.set("scope", scope);

  const unauthGet = await fetch(authorizeUrl, { redirect: "manual" });
  assert.equal(unauthGet.status, 200);
  assert.match(await unauthGet.text(), /href="\/api\/auth\/cloudflare\/start"/);
  assert.match(unauthGet.headers.get("set-cookie") ?? "", /^__Host-axo_oauth_next=/);

  const authGet = await fetch(authorizeUrl, {
    headers: { Cookie: webCookie },
    redirect: "manual",
  });
  assert.equal(authGet.status, 200);
  const html = await authGet.text();
  const consentMatch = /name="consent"\s+value="([^"]+)"/.exec(html);
  assert.ok(consentMatch?.[1], "expected consent token in HTML");
  const csrfCookie = (authGet.headers.get("set-cookie") ?? "").split(";")[0]!;
  assert.ok(csrfCookie.startsWith("__Host-axo_oauth_csrf="));

  const approveRes = await fetch(new URL("oauth/authorize", apiUrl), {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      Cookie: `${webCookie}; ${csrfCookie}`,
    },
    body: new URLSearchParams({ consent: consentMatch[1]!, decision: "approve" }).toString(),
    redirect: "manual",
  });
  assert.equal(approveRes.status, 302);
  const callbackUrl = new URL(approveRes.headers.get("location")!);
  assert.equal(callbackUrl.searchParams.get("state"), state);
  const authCode = callbackUrl.searchParams.get("code");
  assert.ok(authCode);

  const tokenRes = await fetch(new URL("oauth/token", apiUrl), {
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
  const tok = (await tokenRes.json()) as { access_token: string; token_type: string; scope: string };
  assert.equal(tok.token_type, "Bearer");
  assert.ok(tok.access_token.startsWith("axo1."));

  const replayRes = await fetch(new URL("oauth/token", apiUrl), {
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
  return { accessToken: tok.access_token, scope: tok.scope };
}

test("fleet K-way distributed keyset pagination scales across 10,000 agents on 5 hosts without duplicates or gaps", () => {
  type SimAgent = { id: string; sortTs: number; wire: Record<string, unknown> };
  const hosts = [
    { hostId: "h1", hostName: "mac_studio", count: 5500 },
    { hostId: "h2", hostName: "cloudflare_macbook_pro", count: 3200 },
    { hostId: "h3", hostName: "old_macbook_pro", count: 1299 },
    { hostId: "h4", hostName: "starbase_2", count: 1 },
    { hostId: "h5", hostName: "starbase_3", count: 0 },
  ];

  const baseEpoch = 1_796_000_000;
  const hostData = new Map<string, SimAgent[]>();
  const expectedAll: Array<{ fleetId: string; sortTs: number; rawId: string; hostName: string }> = [];

  let seq = 0;
  for (const h of hosts) {
    const list: SimAgent[] = [];
    for (let i = 0; i < h.count; i++) {
      seq++;
      // Deliberately create timestamp collisions across AND within hosts; give h4's lone agent
      // a recent timestamp so it is emitted on page 1 and immediately marked "done".
      const sortTs =
        h.hostId === "h4"
          ? baseEpoch + 2499
          : baseEpoch + ((i * 7919 + seq * 17) % 2500);
      const rawId = `agt-${String(seq).padStart(5, "0")}`;
      const iso = new Date(sortTs * 1000).toISOString().replace(".000Z", "Z");
      list.push({
        id: rawId,
        sortTs,
        wire: {
          id: rawId,
          name: `Agent ${seq}`,
          harness: "pi",
          status: "idle",
          createdAt: iso,
          updatedAt: iso,
          lastActivityAt: iso,
        },
      });
      expectedAll.push({ fleetId: `${h.hostName}:${rawId}`, sortTs, rawId, hostName: h.hostName });
    }
    // Mirror axod's exact ordering: sortTs DESC, id DESC (codepoint).
    list.sort((a, b) => (b.sortTs !== a.sortTs ? b.sortTs - a.sortTs : b.id > a.id ? 1 : -1));
    hostData.set(h.hostId, list);
  }

  expectedAll.sort((a, b) => {
    if (b.sortTs !== a.sortTs) return b.sortTs - a.sortTs;
    if (b.rawId !== a.rawId) return b.rawId > a.rawId ? 1 : -1;
    return a.hostName > b.hostName ? 1 : a.hostName < b.hostName ? -1 : 0;
  });
  assert.equal(expectedAll.length, 10_000);

  const queryCounts = new Map<string, number>();
  const seen: string[] = [];
  let cursor: string | undefined;
  let pages = 0;
  const limit = 50;

  while (true) {
    const frontier = cursor ? decodeFleetCursor(cursor) : {};
    assert.ok(frontier !== null, `cursor should decode on page ${pages}`);
    const hostPages: FleetHostPage[] = [];

    for (const h of hosts) {
      if (frontier[h.hostId] === "done") continue;
      queryCounts.set(h.hostId, (queryCounts.get(h.hostId) ?? 0) + 1);
      const allForHost = hostData.get(h.hostId)!;
      const hostCursor = frontier[h.hostId];
      let filtered = allForHost;
      if (hostCursor) {
        const parts = hostCursor.split(":");
        const cTs = Number(parts[1]);
        const cId = parts.slice(2).join(":");
        filtered = allForHost.filter((a) => a.sortTs < cTs || (a.sortTs === cTs && a.id < cId));
      }
      const slice = filtered.slice(0, limit);
      const hasMore = filtered.length > limit;
      const last = slice[slice.length - 1];
      hostPages.push({
        hostId: h.hostId,
        hostName: h.hostName,
        agents: slice.map((s) => s.wire),
        ...(hasMore && last ? { nextCursor: `l1:${last.sortTs}:${last.id}` } : {}),
      });
    }

    const page = mergeFleetAgentsPage(limit, frontier, hostPages, (hostName, agent) => ({
      ...agent,
      id: `${hostName}:${String(agent.id)}`,
    }));
    pages++;
    assert.ok(page.agents.length <= limit);
    for (const agent of page.agents) {
      seen.push(String(agent.id));
    }
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
    assert.ok(pages <= 205, "pagination did not terminate in expected page count");
  }

  assert.equal(pages, 200);
  assert.equal(seen.length, 10_000);
  assert.equal(new Set(seen).size, 10_000, "zero duplicates across 10,000 agents");
  assert.deepEqual(
    seen,
    expectedAll.map((e) => e.fleetId),
    "exact global newest-first ordering across all 200 pages",
  );
  // Empty host h5 is queried once and marked "done" — never queried on pages 2..200!
  assert.equal(queryCounts.get("h5"), 1);
  // Single-agent host h4 is marked "done" as soon as its 1 item is emitted.
  assert.ok((queryCounts.get("h4") ?? 0) < 200);

  // Invalid cursors are rejected cleanly.
  assert.equal(decodeFleetCursor("not-a-cursor"), null);
  assert.equal(decodeFleetCursor("f1:!!!"), null);
});

function resolveRunfile(envName: string): string {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const defaults: Record<string, string> = {
    AXOD_BINARY: join(repoRoot, "target/debug/axod"),
    AXO_TEST_FAKE_PI: join(repoRoot, "target/debug/fake_pi"),
  };
  const raw = process.env[envName] || defaults[envName];
  assert.ok(raw, `missing env var ${envName}`);
  if (isAbsolute(raw) && existsSync(raw)) return raw;
  const candidate = resolve(process.cwd(), raw);
  if (existsSync(candidate)) return candidate;
  throw new Error(`binary ${envName}=${raw} not found (build with: cargo build -p axod --bin axod --bin fake_pi)`);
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

    // 4. Account-owner bearer token sees hand-started UI sessions, while `scope=agents:own`
    //    tokens stay strictly isolated to agents they created (§10.1).
    const ownerToken = await signInNative(api, ownerSubject);
    const scopedPrimary = await mintOAuthToken(api.url, webSession.headers.Cookie, "scoped-primary", "agents:own");
    const scopedOther = await mintOAuthToken(api.url, webSession.headers.Cookie, "scoped-other", "agents:own");
    assert.equal(scopedPrimary.scope, "agents:own");
    assert.equal(scopedOther.scope, "agents:own");
    assert.notEqual(scopedPrimary.accessToken, scopedOther.accessToken);

    // A hand-started local Session on the Mac:
    // - visible to the account owner (Principal::RemoteOwner)
    // - invisible to scoped `agents:own` OAuth clients (Principal::Remote -> unknownAgent)
    const localCreated = (await localCall(socketPath, "axo.session.create", {})) as {
      id: string;
    };
    const localSessionId = localCreated.id;

    const ownerClient = new McpClient(new HttpTransport(mcpUrl, ownerToken.headers));
    try {
      await ownerClient.discover();
      const gotLocal = (await ownerClient.callToolOk("agents_get", {
        agentId: localSessionId,
      })) as { agent: { id: string } };
      assert.equal(gotLocal.agent.id, localSessionId);
      const listed = (await ownerClient.callToolOk("agents_list", { limit: 10 })) as {
        agents: Array<{ id: string }>;
      };
      assert.ok(
        listed.agents.some((a) => a.id === localSessionId),
        "account-owner agents_list should include hand-started local sessions",
      );
    } finally {
      await ownerClient.close();
    }

    primaryClient = new McpClient(
      new HttpTransport(mcpUrl, { authorization: `Bearer ${scopedPrimary.accessToken}` }),
    );
    await primaryClient.discover();
    const hiddenErr = await primaryClient.callToolErr("agents_get", {
      agentId: localSessionId,
    });
    assert.equal(hiddenErr.code, "unknownAgent");
    await primaryClient.close();

    // 5. Run the transport-agnostic dev.leostera.mcp/managed-agents conformance suite over HTTP!
    primaryClient = new McpClient(
      new HttpTransport(mcpUrl, { authorization: `Bearer ${scopedPrimary.accessToken}` }),
    );
    otherClient = new McpClient(
      new HttpTransport(mcpUrl, { authorization: `Bearer ${scopedOther.accessToken}` }),
    );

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

    // Default OAuth scope (`agents:manage`) grants account-owner visibility across ALL sessions
    // (including hand-started UI sessions) with keyset pagination!
    const localUi1 = (await localCall(socketPath, "axo.session.create", {})) as { id: string };
    const localUi2 = (await localCall(socketPath, "axo.session.create", {})) as { id: string };
    const localUi3 = (await localCall(socketPath, "axo.session.create", {})) as { id: string };

    const ownerOAuth = await mintOAuthToken(api.url, webSession.headers.Cookie, "mcpfs-owner");
    assert.equal(ownerOAuth.scope, "agents:manage");
    const ownerFleetClient = new McpClient(
      new HttpTransport(accountMcpUrl, { authorization: `Bearer ${ownerOAuth.accessToken}` }),
    );
    try {
      await ownerFleetClient.discover();
      const seenOwnerIds: string[] = [];
      let nextCursor: string | undefined;
      for (let pageNum = 0; pageNum < 10; pageNum++) {
        const res = (await ownerFleetClient.callToolOk("agents_list", {
          limit: 2,
          ...(nextCursor ? { cursor: nextCursor } : {}),
        })) as { agents: Array<{ id: string }>; nextCursor?: string };
        assert.ok(res.agents.length <= 2);
        for (const a of res.agents) seenOwnerIds.push(a.id);
        nextCursor = res.nextCursor;
        if (!nextCursor) break;
      }
      assert.equal(new Set(seenOwnerIds).size, seenOwnerIds.length, "no duplicate IDs across fleet pages");
      for (const localId of [localUi1.id, localUi2.id, localUi3.id]) {
        assert.ok(
          seenOwnerIds.some((id) => id.endsWith(`:${localId}`)),
          `owner agents_list should paginate and include UI session ${localId}`,
        );
      }
    } finally {
      await ownerFleetClient.close();
    }

    // Scoped `agents:own` OAuth clients remain isolated to agents they created and pass all 13/13
    // dev.leostera.mcp/managed-agents conformance scenarios (including Scenario 13 isolation).
    const oauthPrimary = await mintOAuthToken(api.url, webSession.headers.Cookie, "mcpfs-primary", "agents:own");
    const oauthOther = await mintOAuthToken(api.url, webSession.headers.Cookie, "mcpfs-other", "agents:own");
    const oauthPrimaryToken = oauthPrimary.accessToken;
    const oauthOtherToken = oauthOther.accessToken;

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
    const otherScoped = await mintOAuthToken(api.url, webSession.headers.Cookie, "ks-scoped-other", "agents:own");
    const accountMcpUrl = new URL("mcp", api.url).toString();
    primaryClient = new McpClient(new HttpTransport(accountMcpUrl, primary.headers));
    otherClient = new McpClient(
      new HttpTransport(accountMcpUrl, { authorization: `Bearer ${otherScoped.accessToken}` }),
    );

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

    // 5. Full `dev.leostera.mcp/sessions` fleet flow on `/mcp`:
    //    sessions_create -> sessions_append -> sessions_read -> sessions_list -> sessions_fork
    //    -> sessions_redact -> sessions_translate -> sessions_search -> sessions_share -> sessions_unshare -> sessions_delete.
    const callSessionOk = async (name: string, args: Record<string, unknown>) => {
      const raw = await primaryClient!.callToolRaw(name, args);
      assert.notEqual(raw.isError, true, `${name} failed: ${JSON.stringify(raw.structuredContent)}`);
      return raw.structuredContent as Record<string, unknown>;
    };
    const fleetHost = agentId.split(":")[0]!;
    const sCreated = (await callSessionOk("sessions_create", {
      idempotencyKey: `fleet-sess-create-${tag}`,
      name: "Fleet session test",
      workspace: `file://${fleetHost}/tmp`,
      labels: { env: "test" },
      entries: [
        { kind: "user", text: "Hello fleet secret=SUPER_SECRET_XYZ" },
        { kind: "assistant", text: "Roger that from fleet." },
      ],
    })) as { session: { id: string; head: number; workspace?: string } };
    assert.ok(sCreated.session.id.startsWith(`${fleetHost}:`));
    assert.equal(sCreated.session.head, 2);
    assert.ok(sCreated.session.workspace?.startsWith(`file://${fleetHost}/`));

    const sAppended = (await callSessionOk("sessions_append", {
      sessionId: sCreated.session.id,
      requestId: `fleet-sess-append-${tag}`,
      expectedHead: 2,
      entries: [{ kind: "notice", text: "Checkpoint alpha_beta_gamma" }],
    })) as { session: { head: number }; appended: Array<{ seq: number }> };
    assert.equal(sAppended.session.head, 3);
    assert.equal(sAppended.appended[0]?.seq, 3);

    const sListed = (await callSessionOk("sessions_list", {
      label: { key: "env", value: "test" },
    })) as { sessions: Array<{ id: string }> };
    assert.ok(sListed.sessions.some((s) => s.id === sCreated.session.id));

    const sForked = (await callSessionOk("sessions_fork", {
      idempotencyKey: `fleet-sess-fork-${tag}`,
      sourceSessionId: sCreated.session.id,
      atSeq: 2,
      name: "Fleet fork",
    })) as { session: { id: string; head: number; parent?: { sessionId: string; relation: string } } };
    assert.equal(sForked.session.head, 2);
    assert.equal(sForked.session.parent?.sessionId, sCreated.session.id);
    assert.equal(sForked.session.parent?.relation, "fork");

    const sRedacted = (await callSessionOk("sessions_redact", {
      idempotencyKey: `fleet-sess-redact-${tag}`,
      sourceSessionId: sCreated.session.id,
      rules: { stripPatterns: ["SUPER_SECRET_XYZ"] },
    })) as { session: { id: string }; redactedCount: number };
    assert.equal(sRedacted.redactedCount, 1);

    const sTranslated = (await callSessionOk("sessions_translate", {
      sessionId: sCreated.session.id,
      targetFormat: "markdown",
    })) as { format: string; lossy: boolean; content: string };
    assert.equal(sTranslated.format, "markdown");
    assert.equal(sTranslated.lossy, true);
    assert.ok(sTranslated.content.includes("alpha_beta_gamma"));

    const sSearch = (await callSessionOk("sessions_search", {
      query: "alpha_beta_gamma",
    })) as { matches: Array<{ sessionId: string; seq: number }> };
    assert.ok(sSearch.matches.some((m) => m.sessionId === sCreated.session.id && m.seq === 3));

    const sShared = (await callSessionOk("sessions_share", {
      idempotencyKey: `fleet-sess-share-${tag}`,
      sessionId: sCreated.session.id,
      atSeq: 3,
      mode: "redacted",
      redactionRules: { stripPatterns: ["SUPER_SECRET_XYZ"] },
    })) as { share: { id: string; url: string; mode: string; atSeq: number } };
    assert.equal(sShared.share.mode, "redacted");
    assert.equal(sShared.share.atSeq, 3);
    assert.ok(sShared.share.url.includes(`/s/${sShared.share.id}/`));

    const sUnshared = (await callSessionOk("sessions_unshare", {
      shareId: sShared.share.id,
    })) as { share: { id: string; revokedAt?: string } };
    assert.equal(sUnshared.share.id, sShared.share.id);
    assert.ok(sUnshared.share.revokedAt);

    const sDeleted = (await callSessionOk("sessions_delete", {
      sessionId: sForked.session.id,
      mode: "erase",
    })) as { deleted: boolean };
    assert.equal(sDeleted.deleted, true);

    // ─── MCP Apps (io.modelcontextprotocol/ui) + Resources + Out-of-Band File Uploads ───
    const mcpRpc = async (method: string, params: Record<string, unknown> = {}) => {
      const resp = await fetch(accountMcpUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...primary.headers,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: `mcp-${Math.random()}`, method, params }),
      });
      assert.equal(resp.status, 200);
      return (await resp.json()) as { result?: Record<string, unknown>; error?: { code: number; message: string } };
    };

    const initResp = await mcpRpc("initialize", { protocolVersion: "2026-07-28", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    const caps = (initResp.result as { capabilities?: { resources?: unknown; extensions?: Record<string, unknown> } }).capabilities;
    assert.ok(caps?.resources);
    assert.deepEqual(caps?.extensions?.["io.modelcontextprotocol/ui"], {
      mimeTypes: ["text/html;profile=mcp-app"],
    });
    assert.equal((caps?.extensions?.["dev.leostera.mcp/file-uploads"] as { hashAlgorithm?: string } | undefined)?.hashAlgorithm, "sha256");

    const widgetHtml = "<!doctype html><main>Hello MCP App</main>";
    const widgetBytes = new TextEncoder().encode(widgetHtml);
    const widgetHashBuf = await crypto.subtle.digest("SHA-256", widgetBytes);
    const widgetSha = Array.from(new Uint8Array(widgetHashBuf), (b) => b.toString(16).padStart(2, "0")).join("");

    // 1. Prepare upload via files_upload_prepare.
    const prep = (await callSessionOk("files_upload_prepare", {
      sha256: widgetSha,
      size: widgetBytes.byteLength,
      mimeType: "text/html",
      name: "demo-widget.html",
    })) as {
      status: string;
      uri: string;
      uiUri: string;
      upload: { method: string; url: string; requiredHeaders: Record<string, string> };
    };
    assert.equal(prep.status, "ready");
    assert.equal(prep.uri, `axo://assets/${widgetSha}`);
    assert.equal(prep.uiUri, `ui://axo/widget/${widgetSha}`);
    assert.equal(prep.upload.method, "PUT");

    // 2. Upload bytes out-of-band directly to R2-backed asset endpoint using the same Bearer token.
    const putResp = await fetch(prep.upload.url, {
      method: "PUT",
      headers: {
        ...prep.upload.requiredHeaders,
        ...primary.headers,
      },
      body: widgetBytes,
    });
    assert.equal(putResp.status, 201);
    const uploadedAsset = (await putResp.json()) as { version: number; asset: string };
    assert.equal(uploadedAsset.asset, `sha256:${widgetSha}`);

    // 3. Re-calling files_upload_prepare deduplicates with status='exists'.
    const prepAgain = (await callSessionOk("files_upload_prepare", {
      sha256: widgetSha,
      size: widgetBytes.byteLength,
      mimeType: "text/html",
      name: "demo-widget.html",
    })) as { status: string; uiUri: string };
    assert.equal(prepAgain.status, "exists");
    assert.equal(prepAgain.uiUri, `ui://axo/widget/${widgetSha}`);

    // 4. resources/templates/list, resources/list, and resources/read serve the MCP App resource.
    const templates = (await mcpRpc("resources/templates/list")).result as {
      resourceTemplates: Array<{ uriTemplate: string }>;
    };
    assert.ok(templates.resourceTemplates.some((t) => t.uriTemplate === "ui://axo/widget/{sha256}"));
    assert.ok(templates.resourceTemplates.some((t) => t.uriTemplate === "axo://assets/{sha256}"));

    const listedResources = (await mcpRpc("resources/list")).result as {
      resources: Array<{ uri: string; mimeType: string }>;
    };
    assert.ok(
      listedResources.resources.some(
        (r) => r.uri === `ui://axo/widget/${widgetSha}` && r.mimeType === "text/html;profile=mcp-app",
      ),
    );

    const readUi = (await mcpRpc("resources/read", { uri: `ui://axo/widget/${widgetSha}` })).result as {
      contents: Array<{ uri: string; mimeType: string; text: string; _meta?: { ui?: unknown } }>;
    };
    assert.equal(readUi.contents[0]?.mimeType, "text/html;profile=mcp-app");
    assert.equal(readUi.contents[0]?.text, widgetHtml);
    assert.ok(readUi.contents[0]?._meta?.ui);

    const readRaw = (await mcpRpc("resources/read", { uri: `axo://assets/${widgetSha}` })).result as {
      contents: Array<{ uri: string; mimeType: string; text: string }>;
    };
    assert.equal(readRaw.contents[0]?.mimeType, "text/html");
    assert.equal(readRaw.contents[0]?.text, widgetHtml);

    // 5. files_list and files_delete work cleanly.
    const listedFiles = (await callSessionOk("files_list", {})) as {
      files: Array<{ sha256: string; uiUri?: string }>;
    };
    assert.ok(listedFiles.files.some((f) => f.sha256 === widgetSha && f.uiUri === `ui://axo/widget/${widgetSha}`));

    const deletedFile = (await callSessionOk("files_delete", {
      sha256: widgetSha,
      version: uploadedAsset.version,
    })) as { deleted: boolean };
    assert.equal(deletedFile.deleted, true);

    // ─── MCP Server Protocols: Timers, Terminals, and Computer Use on /mcp ───
    assert.ok(caps?.extensions?.["dev.leostera.mcp/timers"]);
    assert.ok(caps?.extensions?.["dev.leostera.mcp/terminals"]);
    assert.ok(caps?.extensions?.["dev.leostera.mcp/computer-use"]);
    assert.ok(templates.resourceTemplates.some((t) => t.uriTemplate === "terminal://{terminalId}/screen"));

    const allToolsResp = (await mcpRpc("tools/list")).result as { tools: Array<{ name: string }> };
    const toolNames = new Set(allToolsResp.tools.map((t) => t.name));
    for (const expected of [
      "timers_create_after",
      "timers_create_interval",
      "timers_list",
      "timers_get",
      "timers_cancel",
      "terminals_list",
      "terminals_create",
      "terminals_write",
      "terminals_read",
      "terminals_resize",
      "terminals_signal",
      "terminals_close",
      "computer_capabilities",
      "computer_list_apps",
      "computer_list_windows",
      "computer_get_window_state",
      "computer_screenshot",
      "computer_act",
      "computer_run_steps",
      "computer_request_input",
      "elicitation_create",
      "agents_update",
      "agents_wake",
      "agents_models",
      "agents_configure",
    ]) {
      assert.ok(toolNames.has(expected), `expected ${expected} in /mcp tools/list`);
    }

    // Focused profile endpoint /mcp/elicitations exposes only hosts_list + elicitation_create.
    const elicitProfileResp = await fetch(`${accountMcpUrl}/elicitations`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...primary.headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: "profile-elicit", method: "tools/list", params: {} }),
    });
    assert.equal(elicitProfileResp.status, 200);
    const elicitProfileJson = (await elicitProfileResp.json()) as {
      result: { tools: Array<{ name: string }> };
    };
    assert.deepEqual(
      elicitProfileJson.result.tools.map((t) => t.name).sort(),
      ["elicitation_create", "hosts_list"],
    );

    // Focused profile endpoint /mcp/timers exposes only hosts_list + timers_* tools.
    const timersProfileResp = await fetch(`${accountMcpUrl}/timers`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...primary.headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: "profile-timers", method: "tools/list", params: {} }),
    });
    assert.equal(timersProfileResp.status, 200);
    const timersProfileJson = (await timersProfileResp.json()) as {
      result: { tools: Array<{ name: string }> };
    };
    const timersProfileNames = timersProfileJson.result.tools.map((t) => t.name).sort();
    assert.deepEqual(timersProfileNames, [
      "hosts_list",
      "timers_cancel",
      "timers_create_after",
      "timers_create_interval",
      "timers_get",
      "timers_list",
    ]);

    // Create a live agent on the connected host so timers & terminals have an open target session.
    const protoAgent = (await callSessionOk("agents_create", {
      idempotencyKey: `proto-agent-${Date.now()}`,
      name: "proto-target",
      harness: "pi",
      workspace: `file://${fleetHost}/tmp`,
    })) as { agent: { id: string } };
    const targetSessionId = protoAgent.agent.id;

    // 1. Timers end-to-end: create_after -> list (no payload text leaked) -> get -> cancel.
    const createdTimer = (await callSessionOk("timers_create_after", {
      target: targetSessionId,
      text: "secret timer payload must not appear in list/get",
      delayMs: 60_000,
      delivery: "followUp",
      idempotencyKey: `tmr-key-${Date.now()}`,
    })) as { timer: { id: string; kind: string; target: string; text?: string } };
    assert.equal(createdTimer.timer.kind, "after");
    assert.equal(createdTimer.timer.target, targetSessionId);
    assert.ok(createdTimer.timer.id.startsWith(`${fleetHost}:`));
    assert.equal(createdTimer.timer.text, undefined);

    const listedTimers = (await callSessionOk("timers_list", { host: fleetHost })) as {
      timers: Array<{ id: string; text?: string }>;
    };
    const foundTimer = listedTimers.timers.find((t) => t.id === createdTimer.timer.id);
    assert.ok(foundTimer);
    assert.equal(foundTimer?.text, undefined);

    const fetchedTimer = (await callSessionOk("timers_get", {
      timerId: createdTimer.timer.id,
    })) as { timer: { id: string } };
    assert.equal(fetchedTimer.timer.id, createdTimer.timer.id);

    const cancelledTimer = (await callSessionOk("timers_cancel", {
      timerId: createdTimer.timer.id,
    })) as { timerId: string; cancelled: boolean };
    assert.equal(cancelledTimer.timerId, createdTimer.timer.id);
    assert.equal(cancelledTimer.cancelled, true);

    // 2. Terminals end-to-end: create -> list -> write -> read + resource read -> resize -> signal -> close.
    const createdTerm = (await callSessionOk("terminals_create", {
      scope: targetSessionId,
      cols: 100,
      rows: 30,
    })) as { terminal: { id: string; scope: string; writable: boolean } };
    assert.ok(createdTerm.terminal.id.startsWith(`${fleetHost}:`));
    assert.equal(createdTerm.terminal.scope, targetSessionId);
    assert.equal(createdTerm.terminal.writable, true);

    const listedTerms = (await callSessionOk("terminals_list", { scope: targetSessionId })) as {
      terminals: Array<{ id: string }>;
    };
    assert.ok(listedTerms.terminals.some((t) => t.id === createdTerm.terminal.id));

    const wrote = (await callSessionOk("terminals_write", {
      terminalId: createdTerm.terminal.id,
      data: "echo MCP_TERM_OK\r",
    })) as { terminalId: string; bytesWritten: number };
    assert.equal(wrote.terminalId, createdTerm.terminal.id);
    assert.equal(wrote.bytesWritten, 17);

    const readTerm = (await callSessionOk("terminals_read", {
      terminalId: createdTerm.terminal.id,
      lines: 50,
    })) as { terminalId: string; screen: string; status: string };
    assert.equal(readTerm.terminalId, createdTerm.terminal.id);
    assert.equal(typeof readTerm.screen, "string");

    const readTermRes = (await mcpRpc("resources/read", {
      uri: `terminal://${encodeURIComponent(createdTerm.terminal.id)}/screen`,
    })).result as { contents: Array<{ mimeType: string; text: string }> };
    assert.equal(readTermRes.contents[0]?.mimeType, "text/plain");
    assert.equal(typeof readTermRes.contents[0]?.text, "string");

    const resized = (await callSessionOk("terminals_resize", {
      terminalId: createdTerm.terminal.id,
      cols: 120,
      rows: 40,
    })) as { terminal: { cols: number; rows: number } };
    assert.equal(resized.terminal.cols, 120);
    assert.equal(resized.terminal.rows, 40);

    const signaled = (await callSessionOk("terminals_signal", {
      terminalId: createdTerm.terminal.id,
      signal: "SIGINT",
    })) as { terminalId: string; signaled: boolean };
    assert.equal(signaled.signaled, true);

    const closedTerm = (await callSessionOk("terminals_close", {
      terminalId: createdTerm.terminal.id,
    })) as { terminalId: string; closed: boolean };
    assert.equal(closedTerm.closed, true);

    // 3. Computer Use end-to-end: capabilities succeeds & illegal gate-bypass field is rejected.
    const compCaps = (await callSessionOk("computer_capabilities", { host: fleetHost })) as {
      capabilities: { platform: string; supportedActions: string[] };
      permissions: { accessibility: string; screenCapture: string };
    };
    assert.ok(["macos", "linux", "windows"].includes(compCaps.capabilities.platform));
    assert.ok(compCaps.capabilities.supportedActions.includes("click"));
    assert.ok(compCaps.permissions.accessibility);

    const bypassResp = await mcpRpc("tools/call", {
      name: "computer_act",
      arguments: {
        host: fleetHost,
        action: { kind: "click", target: { x: 1, y: 1 } },
        approved: true,
      },
    });
    const bypassResult = bypassResp.result as { isError?: boolean; structuredContent?: { error?: { code?: string } } };
    assert.equal(bypassResult.isError, true);
    assert.equal(bypassResult.structuredContent?.error?.code, "invalid_argument");

    // 4. Managed Agents v2: sessionId composition, agents_update, agents_wake, agents_models, agents_configure, elicitation_create.
    const logSession = (await callSessionOk("sessions_create", {
      idempotencyKey: `compose-sess-${Date.now()}`,
      name: "Composed session",
      workspace: `file://${fleetHost}/tmp`,
      entries: [{ kind: "user", text: "Pre-seeded log entry" }],
    })) as { session: { id: string } };

    const attachedAgent = (await callSessionOk("agents_create", {
      idempotencyKey: `compose-attach-${Date.now()}`,
      harness: "pi",
      sessionId: logSession.session.id,
      emoji: "🧪",
    })) as { agent: { id: string; sessionId: string; emoji?: string } };
    assert.equal(attachedAgent.agent.id, logSession.session.id);
    assert.equal(attachedAgent.agent.sessionId, logSession.session.id);
    assert.equal(attachedAgent.agent.emoji, "🧪");

    const updatedAgent = (await callSessionOk("agents_update", {
      agentId: attachedAgent.agent.id,
      name: "Composed & Renamed",
      emoji: "🚀",
    })) as { agent: { id: string; sessionId: string; name: string; emoji?: string } };
    assert.equal(updatedAgent.agent.name, "Composed & Renamed");
    assert.equal(updatedAgent.agent.emoji, "🚀");
    assert.equal(updatedAgent.agent.sessionId, attachedAgent.agent.id);

    const wokenAgent = (await callSessionOk("agents_wake", {
      agentId: attachedAgent.agent.id,
    })) as { agent: { id: string }; wakeRequested: boolean };
    assert.equal(wokenAgent.agent.id, attachedAgent.agent.id);
    assert.equal(typeof wokenAgent.wakeRequested, "boolean");

    const listedModels = (await callSessionOk("agents_models", {
      agentId: attachedAgent.agent.id,
    })) as { harness: string; models: unknown[] };
    assert.equal(listedModels.harness, "pi");
    assert.ok(Array.isArray(listedModels.models));

    const badCfgResp = await mcpRpc("tools/call", {
      name: "agents_configure",
      arguments: { agentId: attachedAgent.agent.id, thinkingLevel: "invalid-level" },
    });
    assert.equal((badCfgResp.result as { isError?: boolean }).isError, true);

    const badElicitResp = await mcpRpc("tools/call", {
      name: "elicitation_create",
      arguments: {
        sessionId: attachedAgent.agent.id,
        message: "Open insecure link",
        mode: "url",
        url: "http://insecure.example",
      },
    });
    assert.equal((badElicitResp.result as { isError?: boolean }).isError, true);

    await callSessionOk("agents_delete", { agentId: attachedAgent.agent.id, mode: "archive" });
    await callSessionOk("agents_delete", { agentId: targetSessionId, mode: "archive" });
  } finally {
    await otherClient?.close().catch(() => {});
    await primaryClient?.close().catch(() => {});
    if (daemon) await terminate(daemon);
    await api.close();
    rmSync(root, { recursive: true, force: true });
  }
});
