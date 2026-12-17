import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { ELICITATION_ERRORS, type Elicitation, type ElicitationResolved } from "@axo/protocol";
import { harness, signInNative } from "./harness";
import { accountApi, agentsDirectory, listHosts, localCall, terminate, waitFor } from "./axod-support";

/**
 * An agent asks its person a yes-or-no question (standard MCP `elicitation_create` over `/mcp`),
 * with nothing faked but the sign-in provider and Pi: `/mcp` forwards through the relay to a real
 * axod; the question reaches the person's phone and browser; the phone's answer comes back the
 * same way, and `/mcp` returns `{ action: "accept" }`. A second answer from another device is
 * refused, `axod.sock` cannot self-approve, and `computer_act` refuses any approval bypass.
 */
test("an agent's question reaches the person's phone, their answer returns to the agent, and it approves no tool", async () => {
  const binary = process.env.AXOD_BINARY;
  assert.ok(binary, "set AXOD_BINARY to the Bazel-built axod binary");
  const axodBinary = resolve(process.cwd(), binary);
  assert.ok(existsSync(axodBinary), `axod binary must exist at ${axodBinary}`);

  const api = await harness();
  const root = await mkdtemp(join(tmpdir(), "axo-elicitations-"));
  const serverDirectory = join(root, "server");
  const socketPath = join(root, "axod.sock");
  const pi = join(dirname(fileURLToPath(import.meta.url)), "fake-pi.mjs");
  await mkdir(serverDirectory, { recursive: true, mode: 0o700 });
  const agents = await agentsDirectory();

  let daemon: ChildProcess | undefined;
  const apps: Array<{ close(): void }> = [];
  try {
    daemon = spawn(axodBinary, [
      "--server-dir", serverDirectory, "--socket", socketPath, "--relay-url", api.url, "--host-credentials", "files",
    ], { stdio: "ignore", env: {
      ...process.env, HOME: root, AXO_PI_EXECUTABLE: pi, AXO_FAKE_PI_STARTUP_MS: "200", AXO_FAKE_PI_AGENTS: agents.path,
      AXO_PI_EXTENSION_PATH: fileURLToPath(new URL("../../../crates/axo-server/testdata/pi-extension.js", import.meta.url)),
    } });
    await waitFor("the axod socket", 15_000, async () => (existsSync(socketPath) ? true : undefined), daemon);

    const person = await signInNative(api);
    const pairing = await fetch(new URL("api/v1/account/host-pairings", api.url), { method: "POST", headers: person.headers });
    const { code } = (await pairing.json()) as { code: string };
    assert.equal(((await localCall(socketPath, "axo.relay.link", { code })) as { linked: boolean }).linked, true);
    const host = await waitFor("the Mac online", 20_000, async () =>
      (await listHosts(api.url, person)).find((candidate) => candidate.status === "online"), daemon);

    // The person has a phone and a browser open.
    const asked: Array<{ device: string; hostId: string; elicitation: Elicitation }> = [];
    const settled: Array<{ device: string; resolved: ElicitationResolved }> = [];
    const open = async (device: string) => {
      const connection = await accountApi(api.url, person).connect(`${device}-${crypto.randomUUID().slice(0, 8)}`, {
        elicitationRequested: (hostId, elicitation) => asked.push({ device, hostId, elicitation }),
        elicitationResolved: (_hostId, resolved) => settled.push({ device, resolved }),
      });
      apps.push(connection);
      return connection;
    };
    const phone = await open("phone");
    const browser = await open("browser");

    const { id: sessionId } = (await localCall(socketPath, "axo.session.create", {})) as { id: string };

    type Answer = {
      result?: {
        structuredContent?: {
          hosts?: Array<{ name: string; hostId: string; online: boolean }>;
          action?: string;
          content?: Record<string, unknown>;
          error?: { code?: string; message?: string };
        };
        content?: Array<{ text?: string }>;
        isError?: boolean;
        tools?: Array<{ name: string }>;
      };
    };
    let nextId = 0;
    const callMcp = async (method: string, params: unknown): Promise<Answer> => {
      const resp = await fetch(new URL("mcp", api.url), {
        method: "POST",
        headers: { "Content-Type": "application/json", ...person.headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++nextId, method, params }),
      });
      assert.equal(resp.status, 200);
      return (await resp.json()) as Answer;
    };

    const listed = await callMcp("tools/list", {});
    assert.ok(listed.result?.tools?.some((tool) => tool.name === "elicitation_create"));

    const hostsListed = await callMcp("tools/call", { name: "hosts_list", arguments: {} });
    const fleetHost = hostsListed.result?.structuredContent?.hosts?.find((h) => h.hostId === host.hostId)?.name;
    assert.ok(fleetHost, `expected host ${host.hostId} in hosts_list`);
    const fleetSessionId = `${fleetHost}:${sessionId}`;

    // The agent asks via `/mcp` `elicitation_create`, always tagged `askedBy: "agent"`.
    const question = callMcp("tools/call", {
      name: "elicitation_create",
      arguments: { sessionId: fleetSessionId, message: "Delete the branch feat/old-ui?" },
    });
    const shown = await waitFor("the question on both devices", 15_000, async () =>
      asked.length >= 2 ? asked : undefined, daemon);
    const elicitation = shown[0]!.elicitation;
    assert.deepEqual(new Set(shown.map((entry) => entry.device)), new Set(["phone", "browser"]));
    assert.equal(shown[0]!.hostId, host.hostId);
    assert.equal(elicitation.sessionId, sessionId);
    assert.equal(elicitation.message, "Delete the branch feat/old-ui?");
    assert.equal(elicitation.expiresAt - elicitation.createdAt, 300_000);
    assert.equal(elicitation.askedBy, "agent");
    assert.deepEqual(((await localCall(socketPath, "axo.elicitation.list")) as { elicitations: Elicitation[] }).elicitations.map((e) => e.id), [elicitation.id]);

    // On axod.sock only Axo.app answers, by code signature: a script cannot.
    await assert.rejects(localCall(socketPath, "axo.elicitation.resolve", { elicitationId: elicitation.id, action: "accept" }), /only the person answers/iu);
    // Nor can a script ask as one of Axo's tools.
    await assert.rejects(localCall(socketPath, "axo.elicitation.request", { sessionId, message: "Pay?", askedBy: "computerUse" }), /only Axo's own tools/iu);

    // The phone says yes; `/mcp` returns standard `{ action: "accept" }`; both devices dismiss the card.
    await phone.resolveElicitation(host.hostId, elicitation.id, "accept");
    const outcome = await question;
    assert.equal(outcome.result?.isError, undefined);
    assert.deepEqual(outcome.result?.structuredContent, { id: elicitation.id, action: "accept" });
    await waitFor("the card dismissed on both devices", 10_000, async () => settled.length >= 2 ? true : undefined, daemon);
    assert.ok(settled.every((entry) => entry.resolved.id === elicitation.id && entry.resolved.action === "accept"));

    // The browser's answer comes too late and changes nothing.
    await assert.rejects(browser.resolveElicitation(host.hostId, elicitation.id, "decline"),
      (error: { code?: number }) => error.code === ELICITATION_ERRORS.notPending);

    // A No is a No.
    const second = callMcp("tools/call", {
      name: "elicitation_create",
      arguments: { sessionId: fleetSessionId, message: "Push to main?" },
    });
    const next = await waitFor("the second question", 15_000, async () =>
      asked.find((entry) => entry.elicitation.message === "Push to main?"), daemon);
    assert.equal(next.elicitation.askedBy, "agent");
    await browser.resolveElicitation(host.hostId, next.elicitation.id, "decline");
    assert.equal((await second).result?.structuredContent?.action, "decline");

    // Standard MCP form-mode elicitation returns structured `content` over Protocol 3 without deadlocking.
    const formCall = callMcp("tools/call", {
      name: "elicitation_create",
      arguments: {
        sessionId: fleetSessionId,
        timeoutMs: 0,
        mode: "form",
        title: "Deploy details",
        message: "Confirm release metadata",
        requestedSchema: {
          type: "object",
          properties: {
            device: { type: "string", title: "Device" },
            ready: { type: "boolean", title: "Ready?" },
            targets: { type: "array", title: "Targets", items: { anyOf: [
              { const: "test", title: "Test" }, { const: "prod", title: "Production" },
            ] } },
          },
          required: ["device"],
        },
      },
    });
    const formShown = await waitFor("the form elicitation", 15_000, async () =>
      asked.find((entry) => entry.elicitation.kind === "form"), daemon);
    assert.equal(formShown.elicitation.title, "Deploy details");
    assert.equal(formShown.elicitation.expiresAt, 253_402_300_799_999);
    const content = { device: "web", ready: true, targets: ["test", "prod"] };
    await browser.resolveElicitation(host.hostId, formShown.elicitation.id, "accept", undefined, undefined, content);
    const formOutcome = await formCall;
    assert.equal(formOutcome.result?.isError, undefined);
    assert.deepEqual(formOutcome.result?.structuredContent, {
      id: formShown.elicitation.id,
      action: "accept",
      content,
    });
    const history = await phone.elicitationHistory({ hostId: host.hostId, sessionId });
    assert.deepEqual(history.entries.map(entry => [entry.question.id, entry.action, entry.content]), [
      [elicitation.id, "accept", undefined],
      [next.elicitation.id, "decline", undefined],
      [formShown.elicitation.id, "accept", content],
    ]);

    // Tools ask; agents cannot approve. The answer to the agent's own question approves nothing:
    // `computer_act` rejects any bypass/approval field before anything runs.
    const bypass = await callMcp("tools/call", {
      name: "computer_act",
      arguments: {
        host: fleetHost,
        action: { kind: "click", target: { role: "AXButton", name: "Pay now" } },
        elicitationId: elicitation.id,
      },
    });
    assert.equal(bypass.result?.isError, true);
    assert.equal(bypass.result?.structuredContent?.error?.code, "invalid_argument");
  } finally {
    for (const connection of apps) connection.close();
    if (daemon) await terminate(daemon);
    await api.close();
    await rm(root, { recursive: true, force: true });
    await agents.remove();
  }
});
