import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  AgentSchema,
  AgentSessionRoleSchema,
  AgentSessionLinkSchema,
  AgentsSessionsInputSchema,
  AgentsSessionsOutputSchema,
  SESSION_TOOL_NAMES,
  AgentsCreateInputSchema,
  AgentsPromptInputSchema,
  AgentsUpdateInputSchema,
  AgentsUpdateOutputSchema,
  PromptSenderSchema,
  buildJsonSchema,
  CORE_TOOL_NAMES,
  LIMITS,
  ErrorResultSchema,
  ExtensionSettingsSchema,
  EXTENSION_ID,
  TOOL_NAMES,
  TOOLS,
} from "../schema/draft/schema.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

test("committed managed-agents.schema.json is in sync with schema.ts", () => {
  const disk = readFileSync(join(ROOT, "schema/draft/managed-agents.schema.json"), "utf8");
  const expected = `${JSON.stringify(buildJsonSchema(), null, 2)}\n`;
  assert.equal(disk, expected, "run schema/draft/generate.ts to update managed-agents.schema.json");
});

test("JSON Schema bundle defines every reserved tool input and output", () => {
  const bundle = buildJsonSchema() as {
    $schema: string;
    $id: string;
    $defs: Record<string, unknown>;
  };
  assert.equal(bundle.$schema, "https://json-schema.org/draft/2020-12/schema");
  for (const name of TOOL_NAMES) {
    assert.ok(bundle.$defs[`${name}.input`], `missing $defs["${name}.input"]`);
    assert.ok(bundle.$defs[`${name}.output`], `missing $defs["${name}.output"]`);
  }
  for (const core of [
    "ExtensionSettings",
    "Agent",
    "AgentSessionRole",
    "AgentSessionLink",
    "PromptSender",
    "Submission",
    "HistoryItem",
    "SupervisionEvent",
    "SupervisionDelivery",
    "Supervision",
    "ToolError",
    "ErrorResult",
  ]) {
    assert.ok(bundle.$defs[core], `missing $defs["${core}"]`);
  }
});

const AGENT = {
  id: "agent-1",
  name: "Builder",
  harness: "pi",
  status: "idle",
  createdAt: "2026-12-21T00:00:00Z",
  updatedAt: "2026-12-21T00:00:00Z",
};
const CREATE = { idempotencyKey: "create-metadata-1", harness: "pi" };

for (const field of ["purpose", "statusText"] as const) {
  test(`${field} is optional, trimmed, nonempty, and bounded on agents, creates, and updates`, () => {
    assert.equal(LIMITS[`${field}MinLength`], 1);
    assert.equal(LIMITS[`${field}MaxLength`], 200);
    for (const [schema, base] of [
      [AgentSchema, AGENT],
      [AgentsCreateInputSchema, CREATE],
      [AgentsUpdateInputSchema, { agentId: "agent-1", name: "Builder" }],
    ] as const) {
      assert.ok(schema.safeParse(base).success);
      for (const value of ["x", "x".repeat(200), " \n\t  Keep building  \t", `  ${"x".repeat(200)}  `]) {
        const parsed = schema.parse({ ...base, [field]: value }) as Record<string, unknown>;
        assert.equal(parsed[field], value.trim());
      }
      for (const value of ["", "  \n\t\r ", "x".repeat(201), 1, true, {}, []]) {
        assert.equal(schema.safeParse({ ...base, [field]: value }).success, false, `${field}: ${JSON.stringify(value)}`);
      }
    }
    assert.equal(AgentSchema.safeParse({ ...AGENT, [field]: null }).success, false);
    assert.equal(AgentsCreateInputSchema.safeParse({ ...CREATE, [field]: null }).success, false);
    assert.deepEqual(AgentsUpdateInputSchema.parse({ agentId: "agent-1", [field]: null }), {
      agentId: "agent-1", [field]: null,
    });
    assert.equal(AgentsUpdateInputSchema.safeParse({ agentId: "agent-1", [field]: undefined }).success, false);
  });
}

test("agents_update requires a change, rejects unknown fields, and returns an Agent", () => {
  assert.ok(CORE_TOOL_NAMES.includes("agents_update"));
  assert.equal(TOOLS.agents_update.readOnly, false);
  assert.equal(TOOLS.agents_update.destructive, false);
  for (const input of [{}, { agentId: "agent-1" }, { agentId: "" }, { agentId: "bad/id", name: "Builder" }]) {
    assert.equal(AgentsUpdateInputSchema.safeParse(input).success, false);
  }
  for (const name of [null, "", "x".repeat(81), 1]) {
    assert.equal(AgentsUpdateInputSchema.safeParse({ agentId: "agent-1", name }).success, false);
  }
  for (const name of ["x", "x".repeat(80)]) {
    assert.equal(AgentsUpdateInputSchema.parse({ agentId: "agent-1", name }).name, name);
  }
  for (const field of ["status", "harness", "model", "workspace", "instructions", "projectId", "emoji", "_meta", "typo"]) {
    assert.equal(AgentsUpdateInputSchema.safeParse({ agentId: "agent-1", purpose: null, [field]: "no" }).success, false);
  }
  assert.deepEqual(AgentsUpdateInputSchema.parse({ agentId: "agent-1", name: "New", purpose: null, statusText: "  Testing  " }), {
    agentId: "agent-1", name: "New", purpose: null, statusText: "Testing",
  });
  AgentsUpdateOutputSchema.parse({ agent: AGENT });
  assert.equal(AgentsUpdateOutputSchema.safeParse({}).success, false);
  assert.equal(AgentsUpdateOutputSchema.safeParse({ agent: { ...AGENT, statusText: null } }).success, false);
});

test("generated update JSON Schema preserves strictness, change requirement, nullable clears, and text bounds", () => {
  const { $defs: defs } = buildJsonSchema() as { $defs: Record<string, any> };
  const update = defs["agents_update.input"];
  assert.equal(update.additionalProperties, false);
  assert.deepEqual(update.required, ["agentId"]);
  assert.deepEqual(update.anyOf, [{ required: ["name"] }, { required: ["purpose"] }, { required: ["statusText"] }]);
  for (const field of ["purpose", "statusText"]) {
    const text = { type: "string", minLength: 1, maxLength: 200, pattern: "\\S" };
    assert.deepEqual(update.properties[field], { anyOf: [text, { type: "null" }] });
    assert.deepEqual(defs.Agent.properties[field], text);
    assert.deepEqual(defs["agents_create.input"].properties[field], text);
    assert.ok(!defs.Agent.required.includes(field));
    assert.ok(!defs["agents_create.input"].required.includes(field));
  }
});

test("session identity fields are optional opaque ids, not agent addresses or paths", () => {
  for (const [schema, base] of [[AgentSchema, AGENT], [AgentsCreateInputSchema, CREATE]] as const) {
    assert.ok(schema.safeParse(base).success);
    for (const sessionId of ["session-1", "host:opaque.record_v1", "x".repeat(128)]) {
      assert.equal(schema.parse({ ...base, sessionId }).sessionId, sessionId);
    }
    for (const sessionId of ["", null, 1, "x".repeat(129), "with spaces", "file:///session", "a/b", "a?b"]) {
      assert.equal(schema.safeParse({ ...base, sessionId }).success, false);
    }
  }
  assert.equal(AgentsUpdateInputSchema.safeParse({ agentId: "agent-1", name: "No", sessionId: "session-2" }).success, false);
});

test("agents_sessions has strict bounded inputs and typed optional links", () => {
  assert.deepEqual(SESSION_TOOL_NAMES, ["agents_sessions"]);
  assert.ok(!(CORE_TOOL_NAMES as readonly string[]).includes("agents_sessions"));
  assert.equal(TOOLS.agents_sessions.readOnly, true);
  assert.equal(TOOLS.agents_sessions.destructive, false);
  for (const limit of [undefined, 1, 50, 100]) {
    assert.ok(AgentsSessionsInputSchema.safeParse({ agentId: "agent-1", limit }).success);
  }
  assert.deepEqual(AgentsSessionsInputSchema.parse({ agentId: "opaque", cursor: "opaque cursor /?=" }), { agentId: "opaque", cursor: "opaque cursor /?=" });
  for (const input of [{}, { agentId: "" }, { agentId: "a/b" },
    ...[0, 101, -1, 1.5, "1", null, NaN, Infinity].map((limit) => ({ agentId: "a", limit })),
    ...["", null, 1].map((cursor) => ({ agentId: "a", cursor })),
    ...["sessionId", "projectId", "role", "from", "unknown"].map((field) => ({ agentId: "a", [field]: "no" }))]) {
    assert.equal(AgentsSessionsInputSchema.safeParse(input).success, false, JSON.stringify(input));
  }
  for (const role of ["current", "branch", "previous", "archived"]) {
    assert.equal(AgentSessionRoleSchema.parse(role), role);
    const link = { id: "session-1", role, parentSessionId: "session-parent", createdAt: AGENT.createdAt, updatedAt: AGENT.updatedAt };
    assert.deepEqual(AgentSessionLinkSchema.parse(link), link);
    AgentsSessionsOutputSchema.parse({ agentId: "agent-1", currentSessionId: "session-1", sessions: [link], nextCursor: "opaque" });
  }
  assert.deepEqual(AgentsSessionsOutputSchema.parse({ agentId: "a", sessions: [] }), { agentId: "a", sessions: [] });
  assert.deepEqual(AgentSessionLinkSchema.parse({ id: "s", role: "branch" }), { id: "s", role: "branch" });
  for (const patch of [{ id: "" }, { id: null }, { role: "idle" }, { role: null }, { parentSessionId: "a/b" },
    { parentSessionId: null }, { createdAt: "yesterday" }, { updatedAt: null }]) {
    assert.equal(AgentSessionLinkSchema.safeParse({ id: "s", role: "current", ...patch }).success, false);
  }
  for (const patch of [{ agentId: "" }, { sessions: null }, { sessions: [{}] }, { currentSessionId: null },
    { currentSessionId: "a/b" }, { nextCursor: "" }, { nextCursor: null }]) {
    assert.equal(AgentsSessionsOutputSchema.safeParse({ agentId: "a", sessions: [], ...patch }).success, false);
  }
});

test("sessions capability is optional boolean and generated schemas preserve wire constraints", () => {
  const caps = { harnesses: [{ id: "pi", deliveries: ["followUp"] }], isolation: "none", delete: ["archive"], history: ["messages"] };
  for (const sessions of [undefined, false, true]) assert.ok(ExtensionSettingsSchema.safeParse({ ...caps, sessions }).success);
  for (const sessions of [null, "true", 1, {}]) assert.equal(ExtensionSettingsSchema.safeParse({ ...caps, sessions }).success, false);
  const { $defs: defs } = buildJsonSchema() as { $defs: Record<string, any> };
  assert.deepEqual(defs.ExtensionSettings.properties.sessions, { type: "boolean" });
  assert.ok(!defs.ExtensionSettings.required.includes("sessions"));
  for (const name of ["Agent", "agents_create.input"]) {
    assert.deepEqual(defs[name].properties.sessionId, defs.Id);
    assert.ok(!defs[name].required.includes("sessionId"));
  }
  const input = defs["agents_sessions.input"];
  assert.equal(input.additionalProperties, false);
  assert.deepEqual(input.required, ["agentId"]);
  assert.deepEqual(input.properties.limit, { type: "integer", minimum: 1, maximum: 100 });
  assert.deepEqual(input.properties.cursor, { type: "string", minLength: 1 });
  assert.deepEqual(defs.AgentSessionRole.enum, ["current", "branch", "previous", "archived"]);
  assert.deepEqual(defs.AgentSessionLink.required, ["id", "role"]);
  assert.deepEqual(defs["agents_sessions.output"].required, ["agentId", "sessions"]);
});

test("supervision schemas validate supervise, unsupervise, supervisions, and spawn_monitor", () => {
  const validSup = {
    id: "sup_1234",
    supervisor: "studio:11111111-1111-4111-8111-111111111111",
    worker: "air:22222222-2222-4222-8222-222222222222",
    on: ["completed", "blocked", "failed"],
    delivery: "followUp",
    once: false,
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-20T00:00:00Z",
  };

  TOOLS.agents_supervise.input.parse({
    supervisor: validSup.supervisor,
    worker: validSup.worker,
    on: ["completed", "failed"],
    delivery: "followUp",
    once: true,
  });
  // Self-supervision must be rejected.
  assert.throws(() =>
    TOOLS.agents_supervise.input.parse({
      supervisor: validSup.supervisor,
      worker: validSup.supervisor,
    }),
  );
  TOOLS.agents_supervise.output.parse({ supervision: validSup, created: true });

  TOOLS.agents_unsupervise.input.parse({ supervisionId: validSup.id });
  TOOLS.agents_unsupervise.input.parse({
    supervisor: validSup.supervisor,
    worker: validSup.worker,
  });
  // Worker-only and supervisor-only removal avoid a list-then-filter dance.
  TOOLS.agents_unsupervise.input.parse({ worker: validSup.worker });
  TOOLS.agents_unsupervise.input.parse({ supervisor: validSup.supervisor });
  TOOLS.agents_unsupervise.input.parse({ mine: true, role: "worker", sessionId: "s-1" });
  // Must provide supervisionId, a ref, or mine: true.
  assert.throws(() => TOOLS.agents_unsupervise.input.parse({}));
  TOOLS.agents_unsupervise.output.parse({ removed: true, supervisionId: validSup.id });
  TOOLS.agents_unsupervise.output.parse({
    removed: true,
    supervisionId: validSup.id,
    supervisionIds: [validSup.id],
    removedCount: 1,
  });

  TOOLS.agents_supervisions.input.parse({});
  TOOLS.agents_supervisions.input.parse({ supervisor: validSup.supervisor });
  TOOLS.agents_supervisions.input.parse({ mine: true, role: "both", sessionId: "s-1", limit: 10, cursor: "supc:x" });
  TOOLS.agents_supervisions.output.parse({ supervisions: [validSup] });
  TOOLS.agents_supervisions.output.parse({ supervisions: [validSup], nextCursor: "supc:x" });

  // Self defaults / filters are additive and keep explicit IDs valid.
  TOOLS.agents_supervise.input.parse({ worker: validSup.worker, sessionId: "s-1" });
  TOOLS.agents_get.input.parse({});
  TOOLS.agents_get.input.parse({ mine: true, sessionId: "s-1" });
  TOOLS.agents_get.output.parse({ agent: {
    id: validSup.worker, name: "worker", harness: "pi", status: "idle",
    createdAt: validSup.createdAt, updatedAt: validSup.updatedAt,
  }, supervisions: [{ ...validSup, supervisionId: validSup.id }], supervisionIds: [validSup.id] });
  TOOLS.agents_cancel.input.parse({});
  TOOLS.agents_cancel.input.parse({ mine: true, sessionId: "s-1", submissionId: "sub_1" });
  TOOLS.agents_delete.input.parse({ mode: "archive" });
  TOOLS.agents_delete.input.parse({ mine: true, sessionId: "s-1", mode: "archive" });
  TOOLS.agents_list.input.parse({ mine: true, sessionId: "s-1", supervisor: "self" });

  TOOLS.agents_create.input.parse({
    idempotencyKey: "spawn-monitor-key-1",
    harness: "pi",
    supervisor: validSup.supervisor,
    superviseOn: ["completed", "blocked"],
    superviseDelivery: "followUp",
    superviseOnce: false,
  });
  TOOLS.agents_create.output.parse({
    agent: {
      id: validSup.worker,
      name: "worker",
      harness: "pi",
      status: "starting",
      createdAt: "2026-12-20T00:00:00Z",
      updatedAt: "2026-12-20T00:00:00Z",
    },
    created: true,
    supervision: validSup,
  });
});

test("JSON examples in specification/draft/managed-agents.md validate against schema.ts", () => {
  const spec = readFileSync(join(ROOT, "specification/draft/managed-agents.md"), "utf8");
  const jsonBlocks = [...spec.matchAll(/```json\n([\s\S]*?)```/g)].map((m) => m[1]!.trim());
  assert.ok(jsonBlocks.length >= 3, "expected capability, error, and example JSON blocks in spec");

  // §3 capability declaration example
  const capBlock = JSON.parse(jsonBlocks[0]!);
  const settings = capBlock.capabilities.extensions[EXTENSION_ID];
  ExtensionSettingsSchema.parse(settings);

  // §12 error example
  const errBlock = JSON.parse(jsonBlocks[1]!);
  ErrorResultSchema.parse(errBlock);

  // §14 end-to-end JSON-RPC example lines
  const lines = jsonBlocks[2]!.split("\n").filter((l) => l.trim().length > 0);
  const messages = lines.map((line) => JSON.parse(line));
  assert.equal(messages.length, 8);

  // 1. agents_create call + result
  TOOLS.agents_create.input.parse(messages[0].params.arguments);
  TOOLS.agents_create.output.parse(messages[1].result.structuredContent);

  // 2. agents_prompt call + task result
  TOOLS.agents_prompt.input.parse(messages[2].params.arguments);
  assert.equal(messages[3].result.resultType, "task");

  // 3. tasks/get complete -> submission output
  TOOLS.agents_submission.output.parse(messages[5].result.result.structuredContent);

  // 4. agents_history call + result
  TOOLS.agents_history.input.parse(messages[6].params.arguments);
  TOOLS.agents_history.output.parse(messages[7].result.structuredContent);
});

test("agents_prompt accepts optional sender with strict plain-text bounds and rejects malformed sender", () => {
  const base = {
    agentId: "agent-1",
    requestId: "req-12345678",
    text: "Please review the latest patch.",
  };
  assert.deepEqual(AgentsPromptInputSchema.parse(base), base);

  assert.deepEqual(
    AgentsPromptInputSchema.parse({
      ...base,
      sender: { id: "host:agent-2", name: "  Ask Axo  ", emoji: " 🦊 " },
    }).sender,
    { id: "host:agent-2", name: "Ask Axo", emoji: "🦊" },
  );
  assert.deepEqual(PromptSenderSchema.parse({ name: "Coordinator" }), { name: "Coordinator" });
  assert.deepEqual(PromptSenderSchema.parse({ id: "agent_2" }), { id: "agent_2" });
  assert.deepEqual(PromptSenderSchema.parse({ id: "agent_2", emoji: "🤖" }), { id: "agent_2", emoji: "🤖" });
  assert.equal(PromptSenderSchema.parse({ name: "x".repeat(120) }).name, "x".repeat(120));

  for (const bad of [
    {},
    { emoji: "🦊" },
    { name: "" },
    { name: "   " },
    { name: "line1\nline2" },
    { name: "bad\rtab" },
    { name: "bad\u0000char" },
    { name: "x".repeat(121) },
    { id: "bad/id" },
    { id: "x".repeat(129) },
    { name: "Ask Axo", emoji: "" },
    { name: "Ask Axo", emoji: "🦊 bot" },
    { name: "Ask Axo", emoji: "🦊\n" },
    { name: "Ask Axo", emoji: "x".repeat(17) },
    { name: "Ask Axo", unknown: "nope" },
    null,
    "Ask Axo",
  ]) {
    assert.equal(
      AgentsPromptInputSchema.safeParse({ ...base, sender: bad }).success,
      false,
      `expected sender to fail: ${JSON.stringify(bad)}`,
    );
  }
});
