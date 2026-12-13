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
  TOOL_NAMES,
  TOOLS,
} from "../schema/draft/schema.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

test("committed computer-use.schema.json is in sync with schema.ts", () => {
  const disk = readFileSync(join(ROOT, "schema/draft/computer-use.schema.json"), "utf8");
  const expected = `${JSON.stringify(buildJsonSchema(), null, 2)}\n`;
  assert.equal(disk, expected, "run schema/draft/generate.ts to update computer-use.schema.json");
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
    "Platform",
    "PermissionStatus",
    "ActionKind",
    "ProtocolCapabilities",
    "Rect",
    "Point",
    "AppInfo",
    "WindowInfo",
    "Element",
    "ComputerAction",
    "GateDecision",
    "InputTarget",
    "ErrorResult",
  ]) {
    assert.ok(bundle.$defs[core], `missing $defs["${core}"]`);
  }
});

test("JSON examples in specification/draft/computer-use.md validate against schema.ts", () => {
  const spec = readFileSync(join(ROOT, "specification/draft/computer-use.md"), "utf8");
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

  TOOLS.computer_get_window_state.input.parse(messages[0].params.arguments);
  TOOLS.computer_get_window_state.output.parse(messages[1].result.structuredContent);
  TOOLS.computer_request_input.input.parse(messages[2].params.arguments);
  TOOLS.computer_request_input.output.parse(messages[3].result.structuredContent);
  TOOLS.computer_act.input.parse(messages[4].params.arguments);
  TOOLS.computer_act.output.parse(messages[5].result.structuredContent);
});

test("safety invariants: no gate bypass field, no secret values in receipt, sudo requires absolute argv[0]", () => {
  assert.throws(() =>
    TOOLS.computer_act.input.parse({
      action: { kind: "click", target: { x: 10, y: 20 } },
      approved: true,
    }),
  );
  assert.throws(() =>
    TOOLS.computer_request_input.output.parse({
      filled: true,
      values: { password: "leaked" },
    }),
  );
  assert.throws(() =>
    TOOLS.computer_request_input.input.parse({
      target: { kind: "sudo", argv: ["systemctl", "restart", "nginx"] },
    }),
  );
  // Absolute path succeeds
  TOOLS.computer_request_input.input.parse({
    target: { kind: "sudo", argv: ["/usr/bin/systemctl", "restart", "nginx"] },
  });
});
