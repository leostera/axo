import assert from "node:assert/strict";
import { test } from "node:test";
import { piModelSchema, piRuntimeSchema } from "../src/pi.ts";
import { hostV1Methods, remoteModelsResultSchema } from "../src/v1.ts";

const accountId = "20000000-0000-4000-8000-000000000001";
const model = { provider: `openai:${accountId}`, id: "m".repeat(256), name: "Work model", providerLabel: "OpenAI · Work", thinkingLevels: ["off", "high"] };
const request = { target: { hostId: crypto.randomUUID(), hostGeneration: crypto.randomUUID() }, sessionId: crypto.randomUUID(), model: { provider: model.provider, id: model.id } };

test("account-qualified and Auto models are readable and selectable through the public remote contract", () => {
  assert.equal(piModelSchema.parse(model).id.length, 256);
  const models = remoteModelsResultSchema.parse({ models: [
    { provider: "axo-auto", id: "automodel", name: "Auto", providerLabel: "Auto · Fallback Policy", thinkingLevels: ["off", "high"] }, model,
  ] });
  assert.equal(models.models[1].providerLabel, "OpenAI · Work");
  assert.equal(hostV1Methods["axo.remote.session.model.set"].parse(request).model?.id, model.id);
  assert.equal(hostV1Methods["axo.remote.session.model.set"].safeParse({ ...request, model: { ...request.model, id: "m".repeat(257) } }).success, false);
  assert.equal(remoteModelsResultSchema.safeParse({ models: Array.from({ length: 301 }, () => model) }).success, false);
});

test("physical metadata preserves the virtual selection and rejects secrets or invalid accounts", () => {
  const pi = { model: { provider: "axo-auto", id: "automodel", name: "Auto" }, thinkingLevel: "high",
    actualModel: { provider: "openai", accountId, id: "gpt-test", accountLabel: "Work", thinking: "high" } };
  const parsed = piRuntimeSchema.parse(pi);
  assert.equal(parsed.model?.provider, "axo-auto");
  assert.equal(parsed.actualModel?.accountId, accountId);
  for (const extra of [{ apiKey: "secret" }, { sealed: "secret" }, { refreshToken: "secret" }, { provider: "axo-auto" }, { accountId: "invalid" }]) {
    assert.equal(piRuntimeSchema.safeParse({ ...pi, actualModel: { ...pi.actualModel, ...extra } }).success, false);
  }
});
