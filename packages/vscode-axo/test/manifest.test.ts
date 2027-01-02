import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { maskToken } from "../src/config.ts";
import { parseAxoCloudErrorBody } from "../src/errors.ts";

test("extension manifest wires the Axo Cloud language model provider safely", async () => {
  const manifestPath = fileURLToPath(new URL("../package.json", import.meta.url));
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
    engines?: { vscode?: string };
    activationEvents?: string[];
    contributes?: {
      languageModelChatProviders?: Array<{ vendor?: string; displayName?: string }>;
      configuration?: { properties?: Record<string, { scope?: string; default?: unknown }> };
      commands?: Array<{ command?: string; title?: string }>;
    };
  };

  assert.match(manifest.engines?.vscode ?? "", /\^1\.106\.0/);
  assert.ok(manifest.activationEvents?.includes("onLanguageModelChatProvider:axo-cloud"));
  assert.deepEqual(manifest.contributes?.languageModelChatProviders, [
    { vendor: "axo-cloud", displayName: "Axo Cloud" },
  ]);
  assert.equal(manifest.contributes?.configuration?.properties?.["axoCloud.baseUrl"]?.scope, "application");
  assert.equal(
    manifest.contributes?.configuration?.properties?.["axoCloud.baseUrl"]?.default,
    "https://axo.leostera.dev/inference/v1",
  );
  assert.equal(
    manifest.contributes?.configuration?.properties?.["axoCloud.defaultModel"]?.default,
    "axo-auto/automodel",
  );
  assert.deepEqual(
    (manifest.contributes?.commands ?? []).map(command => command.command).sort(),
    [
      "axoCloud.clearModelToken",
      "axoCloud.refreshModels",
      "axoCloud.setModelToken",
      "axoCloud.showStatus",
    ],
  );
});

test("maskToken never reveals short tokens", () => {
  assert.equal(maskToken("short"), "…");
  assert.equal(maskToken("12345678901"), "…");
  assert.equal(maskToken("1234567890123456"), "…");
  assert.equal(maskToken("axo_mp_1234567890abcdef"), "axo_mp_…cdef");
});

test("parseAxoCloudErrorBody handles string error envelopes", () => {
  assert.deepEqual(parseAxoCloudErrorBody(JSON.stringify({ error: "plain failure", code: "bad" }), "fallback"), {
    message: "plain failure",
    code: "bad",
    type: undefined,
  });
  assert.deepEqual(parseAxoCloudErrorBody("not json", "fallback"), { message: "not json" });
});
