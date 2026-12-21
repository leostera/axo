/**
 * Transport-agnostic conformance suite for `dev.leostera.mcp/managed-agents` (draft).
 *
 * Runs §3, §5–§10, and §12 scenarios against any MCP server over stdio or HTTP.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  CORE_TOOL_NAMES,
  isTerminalSubmissionState,
  SUPERVISION_TOOL_NAMES,
  SESSION_TOOL_NAMES,
  TOOLS,
  type Delivery,
  type HarnessCapability,
  type HistoryItem,
  type Submission,
} from "../schema/draft/schema.ts";
import { RpcCallError, type DiscoveredServer, type McpClient } from "./client.ts";

export interface ScenarioResult {
  name: string;
  status: "passed" | "failed" | "skipped";
  reason?: string;
  durationMs: number;
}

export interface SuiteResult {
  passed: number;
  failed: number;
  skipped: number;
  results: ScenarioResult[];
}

export interface ConformanceHooks {
  /** Prompt text that keeps a turn running until `releaseTurn` is called (or cancelled). */
  holdPromptText?: string;
  /** Release a held turn on `agentId`, if the server exposes deterministic test controls. */
  releaseTurn?: (agentId: string) => Promise<void>;
  /** Prompt text that emits a tool_call + tool_result pair. */
  toolPromptText?: string;
  /** Prompt text that pauses in `input_required` waiting for the person. */
  askPersonPromptText?: string;
  /** Resolve `input_required` as the authenticated person. */
  answerAsPerson?: (agentId: string) => Promise<void>;
  /** Secondary isolated principal (e.g., another agent) that MUST NOT see primary's agents. */
  otherPrincipalClient?: McpClient;
  /** An agent principal with restricted workspace/harnesses for §10.2 attenuation checks. */
  restrictedAgentClient?: {
    client: McpClient;
    allowedWorkspace: string;
    forbiddenWorkspace: string;
    forbiddenHarness?: string;
  };
}

function key(prefix: string): string {
  // 16 random bytes = 128 bits (>= 96 bits required by §5.3/§5.4), URL-safe hex.
  return `${prefix}_${randomBytes(16).toString("hex")}`;
}

async function waitForTerminal(
  client: McpClient,
  agentId: string,
  submission: Submission,
): Promise<Submission> {
  let current = submission;
  for (let i = 0; i < 20 && !isTerminalSubmissionState(current.state); i++) {
    const res = await client.callToolOk("agents_submission", {
      agentId,
      submissionId: current.id,
      waitMs: 5_000,
    });
    current = res.submission;
  }
  assert.ok(
    isTerminalSubmissionState(current.state),
    `submission ${current.id} stayed non-terminal (${current.state})`,
  );
  return current;
}

function pickHarness(discovered: DiscoveredServer, need?: Delivery[]): HarnessCapability | undefined {
  if (!need || need.length === 0) return discovered.settings.harnesses[0];
  return discovered.settings.harnesses.find((h) => need.every((d) => h.deliveries.includes(d)));
}

export async function runConformance(
  client: McpClient,
  hooks: ConformanceHooks = {},
): Promise<SuiteResult> {
  const discovered = await client.discover({ requestTasks: true });
  const results: ScenarioResult[] = [];
  const holdText = hooks.holdPromptText ?? "[hold]";

  async function scenario(
    name: string,
    fn: () => Promise<void | { skip: string }>,
  ): Promise<void> {
    const started = performance.now();
    try {
      const outcome = await fn();
      const durationMs = Math.round(performance.now() - started);
      if (outcome && "skip" in outcome) {
        results.push({ name, status: "skipped", reason: outcome.skip, durationMs });
      } else {
        results.push({ name, status: "passed", durationMs });
      }
    } catch (err) {
      const durationMs = Math.round(performance.now() - started);
      results.push({
        name,
        status: "failed",
        reason: err instanceof Error ? err.message : String(err),
        durationMs,
      });
    }
  }

  // 1. §3 Capability declaration & tools/list
  await scenario("capability-declaration-and-tools", async () => {
    assert.ok(discovered.settings.harnesses.length >= 1, "must declare at least one harness");
    assert.ok(
      discovered.settings.history.includes("messages"),
      'history capabilities must include "messages"',
    );
    const listed = await client.listTools();
    const byName = new Map(listed.map((t) => [t.name, t]));
    const required = [
      ...CORE_TOOL_NAMES,
      ...(discovered.settings.supervision === true ? SUPERVISION_TOOL_NAMES : []),
      ...(discovered.settings.sessions === true ? SESSION_TOOL_NAMES : []),
    ];
    for (const [enabled, names] of [
      [discovered.settings.supervision, SUPERVISION_TOOL_NAMES],
      [discovered.settings.sessions, SESSION_TOOL_NAMES],
    ] as const) {
      if (enabled !== true) {
        for (const name of names) assert.ok(!byName.has(name), `${name} requires an explicit capability`);
      }
    }
    for (const toolName of required) {
      const tool = byName.get(toolName);
      assert.ok(tool, `tools/list missing reserved tool ${toolName}`);
      assert.ok(tool.inputSchema, `tool ${toolName} missing inputSchema`);
    }
  });

  await scenario("agents-sessions-links-and-validation", async () => {
    if (discovered.settings.sessions !== true) return;
    const input = { idempotencyKey: key("sessions"), harness: discovered.settings.harnesses[0]!.id };
    const { agent } = await client.callToolOk("agents_create", input);
    const replay = await client.callToolOk("agents_create", input);
    assert.equal(replay.agent.sessionId, agent.sessionId);
    const links = new Map<string, string>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    let currentSessionId: string | undefined;
    do {
      const page = await client.callToolOk("agents_sessions", { agentId: agent.id, limit: 1, ...(cursor ? { cursor } : {}) });
      assert.equal(page.agentId, agent.id);
      assert.ok(page.sessions.length <= 1, "session page exceeds limit");
      if (cursors.size === 0) currentSessionId = page.currentSessionId;
      else assert.equal(page.currentSessionId, currentSessionId);
      for (const link of page.sessions) {
        assert.ok(!links.has(link.id), "duplicate session across pages");
        links.set(link.id, link.role);
        if (link.role === "current") assert.equal(link.id, currentSessionId);
      }
      cursor = page.nextCursor;
      if (cursor) {
        assert.ok(!cursors.has(cursor), "session cursor loop");
        cursors.add(cursor);
        assert.ok(cursors.size < 1000, "sessions pagination did not terminate");
      }
    } while (cursor);
    if (agent.sessionId !== undefined) assert.equal(currentSessionId, agent.sessionId);
    if (currentSessionId !== undefined) assert.equal(links.get(currentSessionId), "current");

    for (const patch of [{ limit: 0 }, { limit: 101 }, { limit: 1.5 }, { limit: "1" },
      { cursor: "" }, { cursor: null }, { sessionId: "not-a-filter" }, { projectId: "not-a-filter" }]) {
      try {
        const raw = await client.callToolRaw("agents_sessions", { agentId: agent.id, ...patch });
        assert.equal(raw.isError, true, `must reject malformed agents_sessions: ${JSON.stringify(patch)}`);
      } catch (err) {
        if (!(err instanceof RpcCallError) || err.code !== -32602) throw err;
      }
    }
    assert.equal((await client.callToolErr("agents_sessions", { agentId: "agt_missing" })).code, "unknownAgent");
    if (hooks.otherPrincipalClient) {
      assert.equal((await hooks.otherPrincipalClient.callToolErr("agents_sessions", { agentId: agent.id })).code, "unknownAgent");
    }
    const before = await client.callToolOk("agents_sessions", { agentId: agent.id, limit: 100 });
    const updated = await client.callToolOk("agents_update", { agentId: agent.id, purpose: "Metadata only" });
    assert.equal(updated.agent.sessionId, agent.sessionId);
    const after = await client.callToolOk("agents_sessions", { agentId: agent.id, limit: 100 });
    assert.equal(after.currentSessionId, before.currentSessionId);
    assert.deepEqual(after.sessions.map(({ id, role }) => ({ id, role })), before.sessions.map(({ id, role }) => ({ id, role })));

    // Attaching is optional even when inspection is supported. Never silently ignore sessionId.
    const attachInput = { idempotencyKey: key("attach"), harness: agent.harness, sessionId: currentSessionId ?? "ses_existing" };
    const attached = await client.callToolRaw("agents_create", attachInput);
    if (attached.isError) {
      const err = await client.callToolErr("agents_create", attachInput);
      assert.equal(err.code, "unsupported");
      const retry = await client.callToolOk("agents_create", { idempotencyKey: attachInput.idempotencyKey, harness: agent.harness });
      assert.equal(retry.created, true, "unsupported attachment must not consume idempotencyKey");
    } else {
      const result = TOOLS.agents_create.output.parse(attached.structuredContent);
      assert.equal(result.agent.sessionId, attachInput.sessionId, "sessionId must not be ignored");
      const replay = await client.callToolOk("agents_create", attachInput);
      assert.equal(replay.created, false);
      assert.equal(replay.agent.id, result.agent.id);
      assert.equal((await client.callToolErr("agents_create", { ...attachInput, sessionId: "ses_different" })).code, "idempotencyConflict");
    }
    await client.callToolOk("agents_delete", { agentId: agent.id, mode: "archive" });
    assert.equal((await client.callToolOk("agents_sessions", { agentId: agent.id })).agentId, agent.id);
  });

  // 2. §5.3 + §7.1 agents_create idempotency & unsupported rejection
  await scenario("agents-create-idempotency-and-unsupported", async () => {
    const harness = discovered.settings.harnesses[0]!;
    const idem = key("k");
    const first = await client.callToolOk("agents_create", {
      idempotencyKey: idem,
      harness: harness.id,
      name: "conformance-create",
    });
    assert.equal(first.created, true);
    assert.equal(first.agent.harness, harness.id);
    assert.equal(first.agent.name, "conformance-create");

    const replay = await client.callToolOk("agents_create", {
      idempotencyKey: idem,
      harness: harness.id,
      name: "conformance-create",
    });
    assert.equal(replay.created, false);
    assert.equal(replay.agent.id, first.agent.id);

    const conflict = await client.callToolErr("agents_create", {
      idempotencyKey: idem,
      harness: harness.id,
      name: "different-name",
    });
    assert.equal(conflict.code, "idempotencyConflict");

    const badHarness = await client.callToolErr("agents_create", {
      idempotencyKey: key("k"),
      harness: "nonexistent-harness-xyz",
    });
    assert.equal(badHarness.code, "unsupported");

    const noInstrHarness = discovered.settings.harnesses.find((h) => !h.instructions);
    if (noInstrHarness) {
      const err = await client.callToolErr("agents_create", {
        idempotencyKey: key("k"),
        harness: noInstrHarness.id,
        instructions: "should be rejected",
      });
      assert.equal(err.code, "unsupported");
    }

    if (harness.models && harness.models.length > 0) {
      const err = await client.callToolErr("agents_create", {
        idempotencyKey: key("k"),
        harness: harness.id,
        model: "nonexistent/model-000",
      });
      assert.equal(err.code, "unsupported");
    }
  });

  await scenario("agents-metadata-create-update-and-clear", async () => {
    const createInput = {
      idempotencyKey: key("metadata"),
      harness: discovered.settings.harnesses[0]!.id,
      name: "metadata-worker",
      purpose: "  Build a frontend  ",
      statusText: "  Reading code  ",
    };
    const { agent } = await client.callToolOk("agents_create", createInput);
    assert.equal(agent.purpose, "Build a frontend");
    assert.equal(agent.statusText, "Reading code");
    const replay = await client.callToolOk("agents_create", { ...createInput, purpose: "Build a frontend" });
    assert.equal(replay.created, false);
    assert.equal(replay.agent.id, agent.id);
    for (const field of ["purpose", "statusText"] as const) {
      const conflict = await client.callToolErr("agents_create", { ...createInput, [field]: "Different" });
      assert.equal(conflict.code, "idempotencyConflict");
    }

    const updated = (await client.callToolOk("agents_update", {
      agentId: agent.id, name: "renamed-worker", statusText: "  Running tests  ",
    })).agent;
    assert.equal(updated.name, "renamed-worker");
    assert.equal(updated.purpose, agent.purpose);
    assert.equal(updated.statusText, "Running tests");
    assert.equal(updated.status, agent.status);
    assert.equal(updated.harness, agent.harness);
    assert.equal(updated.createdAt, agent.createdAt);
    assert.equal(updated.lastActivityAt, agent.lastActivityAt);
    assert.deepEqual((await client.callToolOk("agents_get", { agentId: agent.id })).agent, updated);
    assert.deepEqual((await client.callToolOk("agents_history", { agentId: agent.id })).items, []);

    async function expectMalformed(name: string, args: Record<string, unknown>) {
      try {
        const raw = await client.callToolRaw(name, args);
        assert.equal(raw.isError, true, `must reject malformed ${name}: ${JSON.stringify(args)}`);
      } catch (err) {
        if (!(err instanceof RpcCallError) || err.code !== -32602) throw err;
      }
    }
    for (const patch of [
      {}, { purpose: "" }, { statusText: " \t\n " }, { purpose: "x".repeat(201) },
      { statusText: false }, { name: null }, { name: "x".repeat(81) },
      { name: "must-not-change", purpose: " " },
      { purpose: null, status: "working" }, { purpose: null, projectId: "not-part-of-this-extension" },
    ]) {
      await expectMalformed("agents_update", { agentId: agent.id, ...patch });
      assert.deepEqual((await client.callToolOk("agents_get", { agentId: agent.id })).agent, updated);
    }
    for (const field of ["purpose", "statusText"] as const) {
      for (const value of [null, "", " \n\t ", "x".repeat(201), 42]) {
        await expectMalformed("agents_create", { ...createInput, idempotencyKey: key("badmeta"), [field]: value });
      }
    }
    assert.equal((await client.callToolErr("agents_update", { agentId: "agt_missing", purpose: null })).code, "unknownAgent");
    if (hooks.otherPrincipalClient) {
      assert.equal((await hooks.otherPrincipalClient.callToolErr("agents_update", { agentId: agent.id, purpose: "stolen" })).code, "unknownAgent");
      assert.deepEqual((await client.callToolOk("agents_get", { agentId: agent.id })).agent, updated);
    }
    const cleared = (await client.callToolOk("agents_update", { agentId: agent.id, purpose: null, statusText: null })).agent;
    assert.equal("purpose" in cleared, false);
    assert.equal("statusText" in cleared, false);
    assert.equal(cleared.name, updated.name);
    assert.equal((await client.callToolOk("agents_update", { agentId: agent.id, purpose: null })).agent.purpose, undefined);
    if (hooks.holdPromptText && hooks.releaseTurn) {
      const { submission } = await client.callToolOk("agents_prompt", {
        agentId: agent.id, requestId: key("metadata-hold"), text: hooks.holdPromptText,
      });
      const busy = (await client.callToolOk("agents_get", { agentId: agent.id })).agent;
      assert.equal(busy.status, "working");
      const history = await client.callToolOk("agents_history", { agentId: agent.id });
      const busyUpdate = (await client.callToolOk("agents_update", { agentId: agent.id, statusText: "Still working" })).agent;
      assert.equal(busyUpdate.status, "working");
      assert.equal(busyUpdate.lastActivityAt, busy.lastActivityAt);
      assert.deepEqual(await client.callToolOk("agents_history", { agentId: agent.id }), history);
      assert.equal((await client.callToolOk("agents_submission", { agentId: agent.id, submissionId: submission.id })).submission.state, "running");
      await hooks.releaseTurn(agent.id);
      await waitForTerminal(client, agent.id, submission);
      assert.equal((await client.callToolOk("agents_get", { agentId: agent.id })).agent.statusText, "Still working");
    }
    const archived = (await client.callToolOk("agents_delete", { agentId: agent.id, mode: "archive" })).agent!;
    const archiveUpdate = (await client.callToolOk("agents_update", { agentId: agent.id, statusText: "Finished" })).agent;
    assert.equal(archiveUpdate.status, archived.status);
    assert.equal(archiveUpdate.status, "archived");
    assert.equal(archiveUpdate.statusText, "Finished");
  });

  // 3. §5.1 + §5.2 agents_list & agents_get
  await scenario("agents-list-and-get", async () => {
    const harness = discovered.settings.harnesses[0]!;
    const a1 = (
      await client.callToolOk("agents_create", {
        idempotencyKey: key("k"),
        harness: harness.id,
        name: "list-one",
      })
    ).agent;
    const a2 = (
      await client.callToolOk("agents_create", {
        idempotencyKey: key("k"),
        harness: harness.id,
        name: "list-two",
      })
    ).agent;

    const got = await client.callToolOk("agents_get", { agentId: a1.id });
    assert.equal(got.agent.id, a1.id);

    const unknown = await client.callToolErr("agents_get", { agentId: "agt_does_not_exist" });
    assert.equal(unknown.code, "unknownAgent");

    const page1 = await client.callToolOk("agents_list", { limit: 1 });
    assert.equal(page1.agents.length, 1);
    assert.ok(page1.nextCursor, "expected nextCursor when >= 2 agents exist");
    const page2 = await client.callToolOk("agents_list", {
      limit: 1,
      cursor: page1.nextCursor,
    });
    assert.equal(page2.agents.length, 1);
    assert.notEqual(page1.agents[0]!.id, page2.agents[0]!.id);

    // Ensure both agents are reachable across pages.
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let i = 0; i < 20; i++) {
      const p = await client.callToolOk("agents_list", { limit: 10, cursor });
      for (const a of p.agents) seen.add(a.id);
      if (!p.nextCursor) break;
      cursor = p.nextCursor;
    }
    assert.ok(seen.has(a1.id) && seen.has(a2.id), "agents_list should include created agents");
  });

  // 4. §5.4 + §5.5 + §7.2 + §9 prompt idempotency, conflict, completion, and history receipt
  await scenario("agents-prompt-idempotency-and-history", async () => {
    const harness = discovered.settings.harnesses[0]!;
    const { agent } = await client.callToolOk("agents_create", {
      idempotencyKey: key("k"),
      harness: harness.id,
      name: "prompt-idempotent",
    });

    const reqId = key("r");
    const delivery = harness.deliveries[0]!;
    const sent = await client.callToolOk("agents_prompt", {
      agentId: agent.id,
      requestId: reqId,
      text: "hello managed agents",
      delivery,
    });
    assert.equal(sent.duplicate, undefined);

    const dup = await client.callToolOk("agents_prompt", {
      agentId: agent.id,
      requestId: reqId,
      text: "hello managed agents",
      delivery,
    });
    assert.equal(dup.duplicate, true);
    assert.equal(dup.submission.id, sent.submission.id);

    const conflict = await client.callToolErr("agents_prompt", {
      agentId: agent.id,
      requestId: reqId,
      text: "mutated text",
      delivery,
    });
    assert.equal(conflict.code, "idempotencyConflict");

    const done = await waitForTerminal(client, agent.id, sent.submission);
    assert.equal(done.state, "completed");
    assert.ok(done.reply && done.reply.text.length > 0, "completed submission should have reply");

    const hist = await client.callToolOk("agents_history", {
      agentId: agent.id,
      from: "start",
      limit: 50,
    });
    const userItems = hist.items.filter(
      (item) => item.kind === "user" && item.submissionId === sent.submission.id,
    );
    assert.equal(userItems.length, 1, "resent requestId must produce exactly one user item");
  });

  // 5. §5.4 + §6 delivery: "turn" refuses busy without recording requestId
  await scenario("delivery-turn-refuses-busy-without-recording", async () => {
    const harness = pickHarness(discovered, ["turn"]);
    if (!harness) return { skip: 'no harness declares "turn"' };
    if (!hooks.releaseTurn) return { skip: "requires deterministic turn hold/release hook" };

    const { agent } = await client.callToolOk("agents_create", {
      idempotencyKey: key("k"),
      harness: harness.id,
      name: "turn-busy",
    });

    const held = await client.callToolOk("agents_prompt", {
      agentId: agent.id,
      requestId: key("r"),
      text: holdText,
      delivery: "turn",
    });
    assert.equal(held.submission.state, "running");

    const turnReqId = key("r");
    const busyErr = await client.callToolErr("agents_prompt", {
      agentId: agent.id,
      requestId: turnReqId,
      text: "second turn",
      delivery: "turn",
    });
    assert.equal(busyErr.code, "busy");
    assert.equal(busyErr.retry, "safe");

    await hooks.releaseTurn(agent.id);
    await waitForTerminal(client, agent.id, held.submission);

    // Resending the exact same requestId after idle MUST succeed (never recorded while busy).
    const retryAfterIdle = await client.callToolOk("agents_prompt", {
      agentId: agent.id,
      requestId: turnReqId,
      text: "second turn",
      delivery: "turn",
    });
    assert.equal(retryAfterIdle.duplicate, undefined);
    const done = await waitForTerminal(client, agent.id, retryAfterIdle.submission);
    assert.equal(done.state, "completed");
  });

  // 6. §6 followUp FIFO ordering
  await scenario("delivery-followup-fifo", async () => {
    const harness = pickHarness(discovered, ["followUp"]);
    if (!harness) return { skip: 'no harness declares "followUp"' };
    if (!hooks.releaseTurn) return { skip: "requires deterministic turn hold/release hook" };

    const { agent } = await client.callToolOk("agents_create", {
      idempotencyKey: key("k"),
      harness: harness.id,
      name: "followup-fifo",
    });

    const s1 = (
      await client.callToolOk("agents_prompt", {
        agentId: agent.id,
        requestId: key("r"),
        text: holdText,
        delivery: "followUp",
      })
    ).submission;
    const s2 = (
      await client.callToolOk("agents_prompt", {
        agentId: agent.id,
        requestId: key("r"),
        text: "queued-first",
        delivery: "followUp",
      })
    ).submission;
    const s3 = (
      await client.callToolOk("agents_prompt", {
        agentId: agent.id,
        requestId: key("r"),
        text: "queued-second",
        delivery: "followUp",
      })
    ).submission;
    assert.equal(s2.state, "queued");
    assert.equal(s3.state, "queued");

    await hooks.releaseTurn(agent.id);
    assert.equal((await waitForTerminal(client, agent.id, s1)).state, "completed");
    assert.equal((await waitForTerminal(client, agent.id, s2)).state, "completed");
    assert.equal((await waitForTerminal(client, agent.id, s3)).state, "completed");

    const hist = await client.callToolOk("agents_history", { agentId: agent.id, from: "start" });
    const order = hist.items
      .filter((i) => i.kind === "user" && i.submissionId)
      .map((i) => i.submissionId);
    assert.deepEqual(order, [s1.id, s2.id, s3.id]);
  });

  // 7. §6 steer joins running turn and ends with it
  await scenario("delivery-steer-joins-turn", async () => {
    const harness = pickHarness(discovered, ["steer", "followUp"]);
    if (!harness) return { skip: 'no harness declares "steer"' };
    if (!hooks.releaseTurn) return { skip: "requires deterministic turn hold/release hook" };

    const { agent } = await client.callToolOk("agents_create", {
      idempotencyKey: key("k"),
      harness: harness.id,
      name: "steer-test",
    });
    const s1 = (
      await client.callToolOk("agents_prompt", {
        agentId: agent.id,
        requestId: key("r"),
        text: holdText,
        delivery: "followUp",
      })
    ).submission;
    const s2 = (
      await client.callToolOk("agents_prompt", {
        agentId: agent.id,
        requestId: key("r"),
        text: "steer mid-turn",
        delivery: "steer",
      })
    ).submission;
    assert.equal(s2.state, "running");

    await hooks.releaseTurn(agent.id);
    const d1 = await waitForTerminal(client, agent.id, s1);
    const d2 = await waitForTerminal(client, agent.id, s2);
    assert.equal(d1.state, "completed");
    assert.equal(d2.state, "completed");
    assert.equal(d1.reply?.text, d2.reply?.text);
  });

  // 8. §6 interrupt cancels running turn and runs ahead of queued followUps
  await scenario("delivery-interrupt-preempts", async () => {
    const harness = pickHarness(discovered, ["followUp", "interrupt"]);
    if (!harness) return { skip: 'no harness declares "followUp" + "interrupt"' };
    if (!hooks.releaseTurn) return { skip: "requires deterministic turn hold/release hook" };

    const { agent } = await client.callToolOk("agents_create", {
      idempotencyKey: key("k"),
      harness: harness.id,
      name: "interrupt-test",
    });
    const s1 = (
      await client.callToolOk("agents_prompt", {
        agentId: agent.id,
        requestId: key("r"),
        text: holdText,
        delivery: "followUp",
      })
    ).submission;
    const q1 = (
      await client.callToolOk("agents_prompt", {
        agentId: agent.id,
        requestId: key("r"),
        text: "queued-behind",
        delivery: "followUp",
      })
    ).submission;
    const intr = (
      await client.callToolOk("agents_prompt", {
        agentId: agent.id,
        requestId: key("r"),
        text: "urgent-interrupt",
        delivery: "interrupt",
      })
    ).submission;

    assert.equal((await waitForTerminal(client, agent.id, s1)).state, "cancelled");
    assert.equal((await waitForTerminal(client, agent.id, intr)).state, "completed");
    assert.equal((await waitForTerminal(client, agent.id, q1)).state, "completed");

    const hist = await client.callToolOk("agents_history", { agentId: agent.id, from: "start" });
    const order = hist.items
      .filter((i) => i.kind === "user" && i.submissionId)
      .map((i) => i.submissionId);
    assert.deepEqual(order, [s1.id, intr.id, q1.id]);
  });

  // 9. §5.7 agents_cancel (queued, running, stale terminal, untargeted)
  await scenario("agents-cancel-semantics", async () => {
    const harness = pickHarness(discovered, ["followUp"]);
    if (!harness) return { skip: 'no harness declares "followUp"' };
    if (!hooks.releaseTurn) return { skip: "requires deterministic turn hold/release hook" };

    const { agent } = await client.callToolOk("agents_create", {
      idempotencyKey: key("k"),
      harness: harness.id,
      name: "cancel-test",
    });

    // Running s1 + queued s2 -> cancelling s2 removes it without stopping s1.
    const s1 = (
      await client.callToolOk("agents_prompt", {
        agentId: agent.id,
        requestId: key("r"),
        text: holdText,
        delivery: "followUp",
      })
    ).submission;
    const s2 = (
      await client.callToolOk("agents_prompt", {
        agentId: agent.id,
        requestId: key("r"),
        text: "cancel-me-while-queued",
        delivery: "followUp",
      })
    ).submission;

    const cancelQueued = await client.callToolOk("agents_cancel", {
      agentId: agent.id,
      submissionId: s2.id,
    });
    assert.equal(cancelQueued.stopped, true);
    assert.equal(cancelQueued.submission?.state, "cancelled");
    const s1Check = await client.callToolOk("agents_submission", {
      agentId: agent.id,
      submissionId: s1.id,
    });
    assert.equal(s1Check.submission.state, "running");

    // Cancel running s1 -> stops s1.
    const cancelRunning = await client.callToolOk("agents_cancel", {
      agentId: agent.id,
      submissionId: s1.id,
    });
    assert.equal(cancelRunning.stopped, true);
    assert.equal(cancelRunning.submission?.state, "cancelled");

    // Start newer turn s3 -> stale cancel naming s1 MUST NOT stop s3!
    const s3 = (
      await client.callToolOk("agents_prompt", {
        agentId: agent.id,
        requestId: key("r"),
        text: holdText,
        delivery: "followUp",
      })
    ).submission;
    const staleCancel = await client.callToolOk("agents_cancel", {
      agentId: agent.id,
      submissionId: s1.id,
    });
    assert.equal(staleCancel.stopped, false);
    assert.equal(
      (await client.callToolOk("agents_submission", { agentId: agent.id, submissionId: s3.id }))
        .submission.state,
      "running",
    );

    // Queue s4 behind s3, then untargeted cancel -> stops s3, leaves s4 to run.
    const s4 = (
      await client.callToolOk("agents_prompt", {
        agentId: agent.id,
        requestId: key("r"),
        text: "survives-untargeted-cancel",
        delivery: "followUp",
      })
    ).submission;
    const untargeted = await client.callToolOk("agents_cancel", { agentId: agent.id });
    assert.equal(untargeted.stopped, true);
    assert.equal((await waitForTerminal(client, agent.id, s3)).state, "cancelled");
    assert.equal((await waitForTerminal(client, agent.id, s4)).state, "completed");
  });

  // 10. §5.6 + §9 agents_history pagination & tool call pairing
  await scenario("agents-history-pagination-and-tools", async () => {
    const harness = discovered.settings.harnesses[0]!;
    const { agent } = await client.callToolOk("agents_create", {
      idempotencyKey: key("k"),
      harness: harness.id,
      name: "history-paging",
    });

    const p1 = await client.callToolOk("agents_prompt", {
      agentId: agent.id,
      requestId: key("r"),
      text: hooks.toolPromptText ?? "[tool] step 1",
    });
    await waitForTerminal(client, agent.id, p1.submission);

    const p2 = await client.callToolOk("agents_prompt", {
      agentId: agent.id,
      requestId: key("r"),
      text: "step 2",
    });
    await waitForTerminal(client, agent.id, p2.submission);

    // Forward pagination
    const forwardIds: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 20; i++) {
      const page = await client.callToolOk("agents_history", {
        agentId: agent.id,
        from: "start",
        limit: 2,
        cursor,
      });
      for (const item of page.items) forwardIds.push(item.id);
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    assert.ok(forwardIds.length >= 4, "expected at least 4 history items");

    // Backward pagination yields same items when reassembled newest-to-oldest pages
    const backwardPages: string[][] = [];
    cursor = undefined;
    for (let i = 0; i < 20; i++) {
      const page: { items: HistoryItem[]; nextCursor?: string } = await client.callToolOk("agents_history", {
        agentId: agent.id,
        from: "end",
        limit: 2,
        cursor,
      });
      backwardPages.unshift(page.items.map((x) => x.id));
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    assert.deepEqual(backwardPages.flat(), forwardIds);

    // Verify tool_call & tool_result pair if emitted
    const all = await client.callToolOk("agents_history", {
      agentId: agent.id,
      from: "start",
      limit: 50,
    });
    const calls = all.items.filter((i) => i.kind === "tool_call");
    const res = all.items.filter((i) => i.kind === "tool_result");
    if (calls.length > 0) {
      assert.equal(calls[0]!.tool?.callId, res[0]?.tool?.callId);
    }
  });

  // 11. §5.8 agents_delete (archive + optional erase)
  await scenario("agents-delete-archive-and-erase", async () => {
    const harness = pickHarness(discovered, ["followUp"]) ?? discovered.settings.harnesses[0]!;
    const createKey = key("k");
    const { agent } = await client.callToolOk("agents_create", {
      idempotencyKey: createKey,
      harness: harness.id,
      name: "delete-me",
    });

    let queuedSub: Submission | undefined;
    if (hooks.releaseTurn && harness.deliveries.includes("followUp")) {
      await client.callToolOk("agents_prompt", {
        agentId: agent.id,
        requestId: key("r"),
        text: holdText,
        delivery: "followUp",
      });
      queuedSub = (
        await client.callToolOk("agents_prompt", {
          agentId: agent.id,
          requestId: key("r"),
          text: "dropped-on-archive",
          delivery: "followUp",
        })
      ).submission;
    } else {
      const s = await client.callToolOk("agents_prompt", {
        agentId: agent.id,
        requestId: key("r"),
        text: "before archive",
      });
      await waitForTerminal(client, agent.id, s.submission);
    }

    const archived = await client.callToolOk("agents_delete", {
      agentId: agent.id,
      mode: "archive",
    });
    assert.equal(archived.agent?.status, "archived");

    // Idempotent repeat archive
    const archivedAgain = await client.callToolOk("agents_delete", {
      agentId: agent.id,
      mode: "archive",
    });
    assert.equal(archivedAgain.agent?.status, "archived");

    // Queued submission dropped
    if (queuedSub) {
      const checked = await client.callToolOk("agents_submission", {
        agentId: agent.id,
        submissionId: queuedSub.id,
      });
      assert.equal(checked.submission.state, "dropped");
    }

    // History still readable
    const hist = await client.callToolOk("agents_history", { agentId: agent.id, from: "start" });
    assert.ok(hist.items.length >= 1);

    // Prompts rejected with archived
    const promptErr = await client.callToolErr("agents_prompt", {
      agentId: agent.id,
      requestId: key("r"),
      text: "too late",
    });
    assert.equal(promptErr.code, "archived");

    // Excluded from default list, included when explicitly requested
    const defaultList = await client.callToolOk("agents_list", { limit: 100 });
    assert.ok(!defaultList.agents.some((a) => a.id === agent.id));
    const archivedList = await client.callToolOk("agents_list", {
      status: ["archived"],
      limit: 100,
    });
    assert.ok(archivedList.agents.some((a) => a.id === agent.id));

    // Create idempotencyKey still remembered while archived (§7.1)
    const replayCreate = await client.callToolOk("agents_create", {
      idempotencyKey: createKey,
      harness: harness.id,
      name: "delete-me",
    });
    assert.equal(replayCreate.created, false);
    assert.equal(replayCreate.agent.id, agent.id);

    if (discovered.settings.delete.includes("erase")) {
      await client.callToolOk("agents_delete", { agentId: agent.id, mode: "erase" });
      await client.callToolOk("agents_delete", { agentId: agent.id, mode: "erase" });
      const gone = await client.callToolErr("agents_get", { agentId: agent.id });
      assert.equal(gone.code, "unknownAgent");
    }
  });

  // 12. §8 MCP Tasks extension
  await scenario("mcp-tasks-extension", async () => {
    if (!discovered.supportsTasks) {
      return { skip: "server did not declare io.modelcontextprotocol/tasks" };
    }
    const harness = discovered.settings.harnesses[0]!;
    const { agent } = await client.callToolOk("agents_create", {
      idempotencyKey: key("k"),
      harness: harness.id,
      name: "tasks-agent",
    });

    const created = await client.callToolRaw(
      "agents_prompt",
      {
        agentId: agent.id,
        requestId: key("r"),
        text: hooks.releaseTurn ? holdText : "task work",
      },
      { task: {} },
    );
    assert.equal(created.resultType, "task");
    assert.ok(created.taskId, "CreateTaskResult must include taskId");

    if (hooks.releaseTurn) {
      const running = await client.getTask(created.taskId);
      assert.equal(running.status, "working");
      const cancelled = await client.cancelTask(created.taskId);
      assert.equal(cancelled.status, "completed");
      const sub = (cancelled.result?.structuredContent as { submission: Submission })?.submission;
      assert.equal(sub.state, "cancelled");
    } else {
      const done = await client.getTask(created.taskId);
      assert.equal(done.status, "completed");
    }
  });

  // 13. §10 Access, attenuation & person-only consent
  await scenario("access-ownership-attenuation-and-consent", async () => {
    const harness = discovered.settings.harnesses[0]!;
    const { agent } = await client.callToolOk("agents_create", {
      idempotencyKey: key("k"),
      harness: harness.id,
      name: "owned-agent",
    });

    if (hooks.otherPrincipalClient) {
      const other = hooks.otherPrincipalClient;
      await other.discover();
      assert.equal(
        (await other.callToolErr("agents_get", { agentId: agent.id })).code,
        "unknownAgent",
      );
      assert.equal(
        (
          await other.callToolErr("agents_prompt", {
            agentId: agent.id,
            requestId: key("r"),
            text: "snooping",
          })
        ).code,
        "unknownAgent",
      );
      assert.equal(
        (await other.callToolErr("agents_history", { agentId: agent.id })).code,
        "unknownAgent",
      );
      const otherList = await other.callToolOk("agents_list", { limit: 100 });
      assert.ok(!otherList.agents.some((a) => a.id === agent.id));
    }

    if (hooks.restrictedAgentClient) {
      const { client: child, allowedWorkspace, forbiddenWorkspace, forbiddenHarness } =
        hooks.restrictedAgentClient;
      await child.discover();
      const okChild = await child.callToolOk("agents_create", {
        idempotencyKey: key("k"),
        harness: harness.id,
        workspace: allowedWorkspace,
      });
      assert.equal(okChild.created, true);

      const escaped = await child.callToolErr("agents_create", {
        idempotencyKey: key("k"),
        harness: harness.id,
        workspace: forbiddenWorkspace,
      });
      assert.ok(
        escaped.code === "forbidden" || escaped.code === "unsupported",
        `expected forbidden/unsupported for escaped workspace, got ${escaped.code}`,
      );

      if (forbiddenHarness) {
        const badH = await child.callToolErr("agents_create", {
          idempotencyKey: key("k"),
          harness: forbiddenHarness,
        });
        assert.ok(badH.code === "forbidden" || badH.code === "unsupported");
      }
    }

    if (hooks.askPersonPromptText && hooks.answerAsPerson) {
      const asking = (
        await client.callToolOk("agents_prompt", {
          agentId: agent.id,
          requestId: key("r"),
          text: hooks.askPersonPromptText,
        })
      ).submission;
      const status = (await client.callToolOk("agents_get", { agentId: agent.id })).agent.status;
      assert.equal(status, "input_required");

      // A controller submission MUST NOT answer the person's question (§10.4).
      await client.callToolOk("agents_prompt", {
        agentId: agent.id,
        requestId: key("r"),
        text: "yes, approved",
        delivery: harness.deliveries.includes("steer") ? "steer" : "followUp",
      });
      const stillWaiting = (await client.callToolOk("agents_get", { agentId: agent.id })).agent
        .status;
      assert.equal(
        stillWaiting,
        "input_required",
        "controller submission must never resolve input_required",
      );

      await hooks.answerAsPerson(agent.id);
      const settled = await waitForTerminal(client, agent.id, asking);
      assert.equal(settled.state, "completed");
    }
  });

  const passed = results.filter((r) => r.status === "passed").length;
  const failed = results.filter((r) => r.status === "failed").length;
  const skipped = results.filter((r) => r.status === "skipped").length;
  return { passed, failed, skipped, results };
}
