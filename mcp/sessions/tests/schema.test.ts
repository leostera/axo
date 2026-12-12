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

test("committed sessions.schema.json is in sync with schema.ts", () => {
  const disk = readFileSync(join(ROOT, "schema/draft/sessions.schema.json"), "utf8");
  const expected = `${JSON.stringify(buildJsonSchema(), null, 2)}\n`;
  assert.equal(disk, expected, "run schema/draft/generate.ts to update sessions.schema.json");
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
    "Session",
    "Entry",
    "NewEntry",
    "RedactionRules",
    "Share",
    "SearchMatch",
    "ToolError",
    "ErrorResult",
  ]) {
    assert.ok(bundle.$defs[core], `missing $defs["${core}"]`);
  }
});

test("JSON examples in specification/draft/sessions.md validate against schema.ts", () => {
  const spec = readFileSync(join(ROOT, "specification/draft/sessions.md"), "utf8");
  const jsonBlocks = [...spec.matchAll(/```json\n([\s\S]*?)```/g)].map((m) => m[1]!.trim());
  assert.ok(jsonBlocks.length >= 3, "expected capability, error, and example JSON blocks in spec");

  // §3 capability declaration example
  const capBlock = JSON.parse(jsonBlocks[0]!);
  const settings = capBlock.capabilities.extensions[EXTENSION_ID];
  ExtensionSettingsSchema.parse(settings);

  // §10 error example
  const errBlock = JSON.parse(jsonBlocks[1]!);
  ErrorResultSchema.parse(errBlock);

  // §12 end-to-end JSON-RPC example lines
  const lines = jsonBlocks[2]!.split("\n").filter((l) => l.trim().length > 0);
  const messages = lines.map((line) => JSON.parse(line));
  assert.equal(messages.length, 8);

  // 1. sessions_create call + result
  TOOLS.sessions_create.input.parse(messages[0].params.arguments);
  TOOLS.sessions_create.output.parse(messages[1].result.structuredContent);

  // 2. sessions_append call + result
  TOOLS.sessions_append.input.parse(messages[2].params.arguments);
  TOOLS.sessions_append.output.parse(messages[3].result.structuredContent);

  // 3. sessions_fork call + result
  TOOLS.sessions_fork.input.parse(messages[4].params.arguments);
  TOOLS.sessions_fork.output.parse(messages[5].result.structuredContent);

  // 4. sessions_share call + result
  TOOLS.sessions_share.input.parse(messages[6].params.arguments);
  TOOLS.sessions_share.output.parse(messages[7].result.structuredContent);
});

test("ExtensionSettings rejects missing canonical format or missing share settings when share is enabled", () => {
  assert.throws(() =>
    ExtensionSettingsSchema.parse({
      formats: ["markdown"],
      delete: ["archive"],
    }),
  );
  assert.throws(() =>
    ExtensionSettingsSchema.parse({
      formats: ["canonical"],
      delete: ["archive"],
      operations: { share: true },
    }),
  );
  assert.throws(() =>
    TOOLS.sessions_merge.input.parse({
      requestId: "merge-req-0001",
      targetSessionId: "s1",
      sourceSessionId: "s2",
      strategy: "squash",
    }),
  );
});
