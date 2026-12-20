import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildJsonSchema,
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
  // Must provide either supervisionId or (supervisor, worker).
  assert.throws(() => TOOLS.agents_unsupervise.input.parse({}));
  assert.throws(() => TOOLS.agents_unsupervise.input.parse({ supervisor: validSup.supervisor }));
  TOOLS.agents_unsupervise.output.parse({ removed: true, supervisionId: validSup.id });

  TOOLS.agents_supervisions.input.parse({});
  TOOLS.agents_supervisions.input.parse({ supervisor: validSup.supervisor });
  TOOLS.agents_supervisions.output.parse({ supervisions: [validSup] });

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
