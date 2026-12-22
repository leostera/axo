import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_PROJECT_DEFAULTS } from "@axo/protocol";
import {
  ProjectDefaultsClient,
  ProjectDefaultsError,
  formatInheritedModelHint,
  formatProjectModelSummary,
  projectDefaultsError,
} from "../src/chat/project-defaults-model.ts";

test("ProjectDefaultsClient reads and updates defaults and surfaces server errors cleanly", async () => {
  const calls: Array<{ url: string; method?: string; body?: string }> = [];
  let stored = { ...DEFAULT_PROJECT_DEFAULTS };
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, method: init?.method, body: typeof init?.body === "string" ? init.body : undefined });
    if (init?.method === "PUT") {
      const patch = JSON.parse(String(init.body));
      stored = { ...stored, ...patch };
    }
    return new Response(JSON.stringify(stored), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;

  const client = new ProjectDefaultsClient("/api/v1/account/project-defaults", fetcher);
  assert.deepEqual(await client.get(), DEFAULT_PROJECT_DEFAULTS);

  const saved = await client.update({
    maximizeParallelism: true,
    instructions: "Keep diffs clean.",
    coordinatorModel: { agent: "codex", model: { provider: "openai", id: "o3" }, thinkingLevel: "high" },
  });
  assert.equal(saved.maximizeParallelism, true);
  assert.equal(saved.instructions, "Keep diffs clean.");
  assert.deepEqual(saved.coordinatorModel, { agent: "codex", model: { provider: "openai", id: "o3" }, thinkingLevel: "high" });
  assert.equal(calls.length, 2);
  assert.equal(calls[1]?.method, "PUT");

  const failingClient = new ProjectDefaultsClient("/api/v1/account/project-defaults", (async () =>
    new Response(JSON.stringify({ error: "Account owner access required" }), { status: 403 })) as typeof fetch);
  await assert.rejects(
    () => failingClient.get(),
    (error: unknown) => error instanceof ProjectDefaultsError && error.status === 403 && projectDefaultsError(error) === "Account owner access required",
  );
});

test("formatInheritedModelHint clearly shows Global Project Defaults inheritance", () => {
  assert.equal(formatInheritedModelHint(null), "Global Project Defaults (Host default)");
  assert.equal(formatInheritedModelHint(undefined), "Global Project Defaults (Host default)");
  assert.equal(
    formatInheritedModelHint({ agent: "codex", model: { provider: "openai", id: "o3" }, thinkingLevel: "high" }),
    "Global Project Defaults · Codex · openai/o3 · high",
  );
  assert.equal(
    formatProjectModelSummary({ agent: "pi" }),
    "Pi",
  );
});
