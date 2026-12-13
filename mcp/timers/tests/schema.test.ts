import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildJsonSchema,
  ErrorResultSchema,
  PROTOCOL_ID,
  ProtocolCapabilitiesSchema,
  TimerSchema,
  TOOL_NAMES,
  TOOLS,
} from "../schema/draft/schema.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

test("committed timers.schema.json is in sync with schema.ts", () => {
  const disk = readFileSync(join(ROOT, "schema/draft/timers.schema.json"), "utf8");
  const expected = `${JSON.stringify(buildJsonSchema(), null, 2)}\n`;
  assert.equal(disk, expected, "run schema/draft/generate.ts to update timers.schema.json");
});

test("JSON Schema bundle defines every tool input/output and core type", () => {
  const bundle = buildJsonSchema() as {
    $schema: string;
    $defs: Record<string, unknown>;
  };
  assert.equal(bundle.$schema, "https://json-schema.org/draft/2020-12/schema");
  for (const name of TOOL_NAMES) {
    assert.ok(bundle.$defs[`${name}.input`], `missing $defs["${name}.input"]`);
    assert.ok(bundle.$defs[`${name}.output`], `missing $defs["${name}.output"]`);
  }
  for (const core of [
    "ProtocolCapabilities",
    "TimerDelivery",
    "TimerKind",
    "TimerStatus",
    "Timer",
    "ErrorResult",
  ]) {
    assert.ok(bundle.$defs[core], `missing $defs["${core}"]`);
  }
});

test("JSON examples in specification/draft/timers.md validate against schema.ts", () => {
  const spec = readFileSync(join(ROOT, "specification/draft/timers.md"), "utf8");
  const jsonBlocks = [...spec.matchAll(/```json\n([\s\S]*?)```/g)].map((m) => m[1]!.trim());
  assert.equal(jsonBlocks.length, 3);

  const capBlock = JSON.parse(jsonBlocks[0]!);
  ProtocolCapabilitiesSchema.parse(capBlock.capabilities.extensions[PROTOCOL_ID]);

  const errBlock = JSON.parse(jsonBlocks[1]!);
  ErrorResultSchema.parse(errBlock);

  const messages = jsonBlocks[2]!
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((line) => JSON.parse(line));
  assert.equal(messages.length, 6);

  TOOLS.timers_create_after.input.parse(messages[0].params.arguments);
  TOOLS.timers_create_after.output.parse(messages[1].result.structuredContent);
  TOOLS.timers_list.input.parse(messages[2].params.arguments);
  TOOLS.timers_list.output.parse(messages[3].result.structuredContent);
  TOOLS.timers_cancel.input.parse(messages[4].params.arguments);
  TOOLS.timers_cancel.output.parse(messages[5].result.structuredContent);
});

test("TimerSchema enforces kind-specific duration fields and forbids message text", () => {
  assert.throws(() =>
    TimerSchema.parse({
      id: "tmr_bad",
      kind: "after",
      status: "scheduled",
      target: "self",
      delivery: "followUp",
      firedCount: 0,
      createdAt: "2026-12-13T22:00:00Z",
      durable: false,
    }),
  );
  assert.throws(() =>
    TimerSchema.parse({
      id: "tmr_leak",
      kind: "after",
      status: "scheduled",
      target: "self",
      delivery: "followUp",
      delayMs: 1000,
      text: "secret payload must not appear",
      firedCount: 0,
      createdAt: "2026-12-13T22:00:00Z",
      durable: false,
    }),
  );
});
