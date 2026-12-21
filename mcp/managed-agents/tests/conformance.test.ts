import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { HttpTransport, McpClient, StdioTransport } from "../conformance/client.ts";
import { FakeManagedAgentsServer, startHttpServer } from "../conformance/fake-server.ts";
import { runConformance } from "../conformance/suite.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FAKE_SERVER_SCRIPT = join(ROOT, "conformance/fake-server.ts");

test("conformance suite passes against fake server over stdio", async () => {
  const transport = new StdioTransport(
    process.execPath,
    ["--import", "tsx", FAKE_SERVER_SCRIPT],
    {
      PRINCIPAL_ID: "person-1",
      PRINCIPAL_KIND: "person",
    },
  );
  const client = new McpClient(transport);
  try {
    const result = await runConformance(client, {
      holdPromptText: "[hold]",
      releaseTurn: async (agentId) => {
        await client.transport.request("_test/completeTurn", { agentId });
      },
      toolPromptText: "[tool] inspect builds",
      askPersonPromptText: "[ask] approve deploy",
      answerAsPerson: async (agentId) => {
        await client.transport.request("_test/answerPerson", { agentId });
      },
    });
    const failures = result.results.filter((r) => r.status === "failed");
    assert.deepEqual(failures, [], `conformance failures: ${JSON.stringify(failures, null, 2)}`);
    assert.equal(result.skipped, 0, `unexpected skips: ${JSON.stringify(result.results)}`);
    assert.ok(result.passed >= 15);
    assert.equal(result.results.find((r) => r.name === "agents-sessions-links-and-validation")?.status, "passed");
    assert.equal(result.results.find((r) => r.name === "agents-metadata-create-update-and-clear")?.status, "passed");
  } finally {
    await client.close();
  }
});

test("conformance suite passes against fake server over HTTP (including ownership & attenuation)", async () => {
  const server = new FakeManagedAgentsServer();
  const http = await startHttpServer(server);
  const primary = new McpClient(
    new HttpTransport(http.url, {
      "x-principal-id": "agent-owner",
      "x-principal-kind": "agent",
    }),
  );
  const person = new McpClient(
    new HttpTransport(http.url, {
      "x-principal-id": "the-person",
      "x-principal-kind": "person",
    }),
  );
  const other = new McpClient(
    new HttpTransport(http.url, {
      "x-principal-id": "agent-stranger",
      "x-principal-kind": "agent",
    }),
  );
  const restricted = new McpClient(
    new HttpTransport(http.url, {
      "x-principal-id": "agent-parent",
      "x-principal-kind": "agent",
      "x-principal-workspace": "/workspace/project",
      "x-principal-harnesses": "pi",
    }),
  );

  try {
    const result = await runConformance(primary, {
      holdPromptText: "[hold]",
      releaseTurn: async (agentId) => {
        await primary.transport.request("_test/completeTurn", { agentId });
      },
      toolPromptText: "[tool] inspect builds",
      askPersonPromptText: "[ask] approve deploy",
      answerAsPerson: async (agentId) => {
        // Must be called as the person; calling as controller would be refused.
        const refused = (await primary.transport.request("_test/answerPerson", { agentId })) as {
          ok: boolean;
        };
        assert.equal(refused.ok, false, "non-person principal must not answer person questions");
        const ok = (await person.transport.request("_test/answerPerson", { agentId })) as {
          ok: boolean;
        };
        assert.equal(ok.ok, true);
      },
      otherPrincipalClient: other,
      restrictedAgentClient: {
        client: restricted,
        allowedWorkspace: "/workspace/project/subdir",
        forbiddenWorkspace: "/etc",
        forbiddenHarness: "codex",
      },
    });
    const failures = result.results.filter((r) => r.status === "failed");
    assert.deepEqual(failures, [], `conformance failures: ${JSON.stringify(failures, null, 2)}`);
    assert.equal(result.skipped, 0, `unexpected skips: ${JSON.stringify(result.results)}`);
    assert.ok(result.passed >= 15);
    assert.equal(result.results.find((r) => r.name === "agents-sessions-links-and-validation")?.status, "passed");
    assert.equal(result.results.find((r) => r.name === "agents-metadata-create-update-and-clear")?.status, "passed");
  } finally {
    await primary.close();
    await person.close();
    await other.close();
    await restricted.close();
    await http.close();
  }
});
