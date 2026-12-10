import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
    };
    assert.ok(asm.authorization_endpoint.endsWith("/api/auth/cloudflare/start"));
    assert.ok(asm.token_endpoint.endsWith("/api/auth/token"));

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
    assert.equal(getRes.headers.get("allow"), "POST");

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
