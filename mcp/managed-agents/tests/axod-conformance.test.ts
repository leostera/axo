/**
 * Runs the transport-agnostic `dev.leostera.mcp/managed-agents` conformance suite against
 * a real `axod` daemon + `axod mcp` over stdio (backed by `fake_pi`).
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { isAbsolute, join, resolve } from "node:path";
import { test } from "node:test";
import {
  McpClient,
  RpcCallError,
  StdioTransport,
  type JsonRpcResponse,
  type McpTransport,
} from "../conformance/client.ts";
import { runConformance } from "../conformance/suite.ts";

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

async function rpcCall(socketPath: string, method: string, params: unknown): Promise<unknown> {
  return await new Promise((resolvePromise, reject) => {
    const sock = createConnection(socketPath);
    let buf = "";
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`RPC ${method} timed out`));
    }, 15_000);
    sock.on("connect", () => {
      sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })}\n`);
    });
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      clearTimeout(timer);
      const line = buf.slice(0, nl);
      sock.end();
      const parsed = JSON.parse(line) as { result?: unknown; error?: { message: string } };
      if (parsed.error) reject(new Error(parsed.error.message));
      else resolvePromise(parsed.result);
    });
    sock.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function waitForFile(path: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${path}`);
}

/**
 * Connects directly to a fake_pi Session's `.mcp.sock` so the conformance suite can exercise
 * a Session-scoped principal (`Principal::Session`) alongside the primary `LocalUser` principal.
 */
class UnixSocketMcpTransport implements McpTransport {
  private readonly socket;
  private buffer = "";
  private readonly pending = new Map<
    number,
    { resolve: (r: JsonRpcResponse) => void; reject: (e: Error) => void }
  >();
  private nextId = 1;

  constructor(socketPath: string) {
    this.socket = createConnection(socketPath);
    this.socket.on("data", (chunk) => {
      this.buffer += chunk.toString("utf8");
      let nl = this.buffer.indexOf("\n");
      while (nl >= 0) {
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (line.length > 0) {
          const msg = JSON.parse(line) as JsonRpcResponse & { fakePiMcpExit?: unknown };
          if (msg.id !== undefined) {
            const entry = this.pending.get(Number(msg.id));
            if (entry) {
              this.pending.delete(Number(msg.id));
              entry.resolve(msg);
            }
          }
        }
        nl = this.buffer.indexOf("\n");
      }
    });
    this.socket.on("error", (err) => {
      for (const [, p] of this.pending) p.reject(err);
      this.pending.clear();
    });
  }

  async request(method: string, params?: unknown): Promise<unknown> {
    const id = this.nextId++;
    const response = await new Promise<JsonRpcResponse>((resolvePromise, reject) => {
      this.pending.set(id, { resolve: resolvePromise, reject });
      this.socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
    if (response.error) {
      throw new RpcCallError(response.error);
    }
    return response.result;
  }

  async notify(method: string, params?: unknown): Promise<void> {
    this.socket.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  async close(): Promise<void> {
    this.socket.end();
  }
}

test("dev.leostera.mcp/managed-agents conformance suite passes against real axod over stdio", async () => {
  const axodBin = resolveRunfile("AXOD_BINARY");
  const fakePiBin = resolveRunfile("AXO_TEST_FAKE_PI");

  // Keep paths short under /tmp so macOS Unix socket paths stay < 104 bytes.
  const tag = randomBytes(4).toString("hex");
  const root = `/tmp/axm-${tag}`;
  const home = join(root, "home");
  const subWorkspace = join(home, "sub");
  const serverDir = join(root, "srv");
  const releaseDir = join(root, "rel");
  const agentSockets = join(root, "ag");
  const socketPath = join(root, "axod.sock");
  const piExtPath = join(root, "pi-ext.js");
  mkdirSync(subWorkspace, { recursive: true });
  mkdirSync(serverDir, { recursive: true });
  mkdirSync(releaseDir, { recursive: true });
  mkdirSync(agentSockets, { recursive: true });
  writeFileSync(piExtPath, "// test fixture\n");

  const axod: ChildProcess = spawn(
    axodBin,
    ["--socket", socketPath, "--server-dir", serverDir],
    {
      env: {
        ...process.env,
        HOME: home,
        AXO_PI_EXECUTABLE: fakePiBin,
        AXO_PI_EXTENSION_PATH: piExtPath,
        AXO_RELAY_URL: "http://127.0.0.1:9",
        AXO_FAKE_PI_STARTUP_MS: "50",
        AXO_FAKE_PI_TEST_COMMANDS: "1",
        AXO_FAKE_PI_RELEASE_DIR: releaseDir,
        AXO_FAKE_PI_AGENT_SOCKETS: agentSockets,
        AXO_FAKE_PI_LOG: join(root, "pi.log"),
        AXO_NO_LIFELINE: "1",
        AXOD: axodBin,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let axodStderr = "";
  axod.stderr?.on("data", (d) => {
    axodStderr += d.toString("utf8");
  });

  let primary: McpClient | undefined;
  let sessionOther: McpClient | undefined;
  let sessionRestricted: McpClient | undefined;

  try {
    await waitForFile(socketPath);
    // Wait until axod responds to health RPC.
    for (let i = 0; i < 60; i++) {
      try {
        await rpcCall(socketPath, "axo.daemon.health", {});
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 50));
      }
    }

    // Create two Session principals in `subWorkspace` to verify §10.1 ownership & §10.2 attenuation.
    const sessOther = (await rpcCall(socketPath, "axo.session.create", {
      folder: subWorkspace,
    })) as { id: string };
    const sessRestricted = (await rpcCall(socketPath, "axo.session.create", {
      folder: subWorkspace,
    })) as { id: string };

    const otherMcpSock = join(agentSockets, `${sessOther.id}.mcp.sock`);
    const restrictedMcpSock = join(agentSockets, `${sessRestricted.id}.mcp.sock`);
    await waitForFile(otherMcpSock);
    await waitForFile(restrictedMcpSock);

    // Primary client: unbound `axod mcp` over stdio (`LocalUser` principal).
    const primaryEnv: Record<string, string> = {
      HOME: home,
      AXO_SOCKET: socketPath,
    };
    primary = new McpClient(new StdioTransport(axodBin, ["mcp"], primaryEnv));
    sessionOther = new McpClient(new UnixSocketMcpTransport(otherMcpSock));
    sessionRestricted = new McpClient(new UnixSocketMcpTransport(restrictedMcpSock));

    const result = await runConformance(primary, {
      holdPromptText: "[hold]",
      releaseTurn: async (agentId) => {
        writeFileSync(join(releaseDir, `${agentId}.release`), "1");
      },
      toolPromptText: "[tool] inspect builds",
      otherPrincipalClient: sessionOther,
      restrictedAgentClient: {
        client: sessionRestricted,
        allowedWorkspace: subWorkspace,
        forbiddenWorkspace: home,
        forbiddenHarness: "unknown-harness",
      },
    });

    const failures = result.results.filter((r) => r.status === "failed");
    assert.deepEqual(
      failures,
      [],
      `axod conformance failures:\n${JSON.stringify(failures, null, 2)}\naxod stderr:\n${axodStderr}\npi log:\n${existsSync(join(root, "pi.log")) ? readFileSync(join(root, "pi.log"), "utf8") : ""}`,
    );

    // Phase 3 does not implement MCP Tasks (Phase 4) yet, so only `mcp-tasks-extension` may skip.
    const unexpectedSkips = result.results.filter(
      (r) => r.status === "skipped" && r.name !== "mcp-tasks-extension",
    );
    assert.deepEqual(
      unexpectedSkips,
      [],
      `unexpected skips:\n${JSON.stringify(unexpectedSkips, null, 2)}`,
    );
    assert.ok(result.passed >= 12, `expected >=12 passed scenarios, got ${result.passed}`);
  } finally {
    await primary?.close().catch(() => {});
    await sessionOther?.close().catch(() => {});
    await sessionRestricted?.close().catch(() => {});
    axod.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 150));
    if (axod.exitCode === null) axod.kill("SIGKILL");
    rmSync(root, { recursive: true, force: true });
  }
});
