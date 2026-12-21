/**
 * Runs the transport-agnostic `dev.leostera.mcp/managed-agents` conformance suite against
 * the independent Cloudflare Worker / Web-Standards Streamable HTTP reference server
 * (`reference-worker/server.ts`), including draft metadata creation, updates, and clears.
 */
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { test } from "node:test";
import { HttpTransport, McpClient } from "../conformance/client.ts";
import { runConformance } from "../conformance/suite.ts";
import { createWorkerServer } from "../reference-worker/server.ts";

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

test("independent Worker-hosted reference server passes all draft conformance scenarios over HTTP", async () => {
  const worker = createWorkerServer();

  const httpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const body = req.method === "POST" ? await readBody(req) : undefined;
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (Array.isArray(v)) headers.set(k, v.join(", "));
      else if (v !== undefined) headers.set(k, v);
    }
    const url = `http://127.0.0.1${req.url ?? "/mcp"}`;
    const webReq = new Request(url, {
      method: req.method ?? "POST",
      headers,
      body,
    });
    const webRes = await worker.fetch(webReq);
    res.statusCode = webRes.status;
    webRes.headers.forEach((value, key) => res.setHeader(key, value));
    const text = await webRes.text();
    res.end(text);
  });

  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
  const address = httpServer.address();
  assert.ok(address && typeof address === "object");
  const mcpUrl = `http://127.0.0.1:${address.port}/mcp`;

  const primary = new McpClient(
    new HttpTransport(mcpUrl, { Authorization: "Bearer worker-principal-a" }),
  );
  const other = new McpClient(
    new HttpTransport(mcpUrl, { Authorization: "Bearer worker-principal-b" }),
  );
  const restricted = new McpClient(
    new HttpTransport(mcpUrl, {
      Authorization: "Bearer worker-principal-child",
      "X-Principal-Workspace": "/workspace/child",
      "X-Principal-Harnesses": "pi",
    }),
  );

  try {
    const result = await runConformance(primary, {
      holdPromptText: "[hold] pause turn",
      releaseTurn: async (agentId) => {
        worker.server.releaseTurn(agentId);
      },
      toolPromptText: "[tool] check build",
      otherPrincipalClient: other,
      restrictedAgentClient: {
        client: restricted,
        allowedWorkspace: "/workspace/child/sub",
        forbiddenWorkspace: "/workspace/other",
        forbiddenHarness: "claude-code",
      },
    });

    const failures = result.results.filter((r) => r.status === "failed");
    assert.deepEqual(failures, [], `Worker server failures:\n${JSON.stringify(failures, null, 2)}`);
    assert.equal(
      result.skipped,
      0,
      `unexpected skips:\n${JSON.stringify(result.results.filter((r) => r.status === "skipped"), null, 2)}`,
    );
    assert.ok(result.passed >= 15, `expected >= 15 passed scenarios, got ${result.passed}`);
    assert.equal(result.results.find((r) => r.name === "agents-sessions-links-and-validation")?.status, "passed");
    assert.equal(result.results.find((r) => r.name === "agents-metadata-create-update-and-clear")?.status, "passed");

    // Also verify claude-code delivery enforcement on this second server.
    const created = (await primary.callToolOk("agents_create", {
      idempotencyKey: "worker-claude-create-1",
      harness: "claude-code",
    })) as { agent: { id: string; harness: string } };
    assert.equal(created.agent.harness, "claude-code");
    const err = await primary.callToolErr("agents_prompt", {
      agentId: created.agent.id,
      requestId: "worker-claude-steer-1",
      text: "steer me",
      delivery: "steer",
    });
    assert.equal(err.code, "unsupported");
  } finally {
    await primary.close().catch(() => {});
    await other.close().catch(() => {});
    await restricted.close().catch(() => {});
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }
});
