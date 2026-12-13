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

test("committed terminals.schema.json is in sync with schema.ts", () => {
  const disk = readFileSync(join(ROOT, "schema/draft/terminals.schema.json"), "utf8");
  const expected = `${JSON.stringify(buildJsonSchema(), null, 2)}\n`;
  assert.equal(disk, expected, "run schema/draft/generate.ts to update terminals.schema.json");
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
    "TerminalStatus",
    "WriteEncoding",
    "TerminalSignal",
    "CursorPosition",
    "Terminal",
    "ErrorResult",
  ]) {
    assert.ok(bundle.$defs[core], `missing $defs["${core}"]`);
  }
});

test("JSON examples in specification/draft/terminals.md validate against schema.ts", () => {
  const spec = readFileSync(join(ROOT, "specification/draft/terminals.md"), "utf8");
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
  assert.equal(messages.length, 8);

  TOOLS.terminals_create.input.parse(messages[0].params.arguments);
  TOOLS.terminals_create.output.parse(messages[1].result.structuredContent);
  TOOLS.terminals_write.input.parse(messages[2].params.arguments);
  TOOLS.terminals_write.output.parse(messages[3].result.structuredContent);
  TOOLS.terminals_read.input.parse(messages[4].params.arguments);
  TOOLS.terminals_read.output.parse(messages[5].result.structuredContent);
  TOOLS.terminals_close.input.parse(messages[6].params.arguments);
  TOOLS.terminals_close.output.parse(messages[7].result.structuredContent);
});

test("bounds on read lines and resize dimensions are enforced", () => {
  assert.throws(() =>
    TOOLS.terminals_read.input.parse({ terminalId: "term_01", lines: 0 }),
  );
  assert.throws(() =>
    TOOLS.terminals_read.input.parse({ terminalId: "term_01", lines: 20_000 }),
  );
  assert.throws(() =>
    TOOLS.terminals_resize.input.parse({ terminalId: "term_01", cols: 2, rows: 1 }),
  );
});
