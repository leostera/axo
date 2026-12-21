import assert from "node:assert/strict";
import { test } from "node:test";
import { cloudProvidersSnapshotSchema, type CloudProviderTarget } from "@axo/protocol";
import { harness, signIn } from "./harness";

test("owner HTTP preserves sibling provider accounts, authenticated catalogs and account-qualified routing", async t => {
  const h = await harness({ outbound: request => {
    if (request.url === "https://api.openai.com/v1/models") {
      const personal = request.headers.get("authorization") === "Bearer personal-private-key-1234";
      return Response.json({ data: [{ id: personal ? "personal-model" : "work-model" }] });
    }
    return undefined;
  } });
  t.after(() => h.close());
  const owner = await signIn(h, "provider-accounts-owner");
  const other = await signIn(h, "provider-accounts-other");
  const url = new URL("api/v1/account/providers", h.url);
  const post = async (body: unknown, status = 200, headers = owner.headers) => {
    const response = await fetch(url, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    assert.equal(response.status, status);
    assert.match(response.headers.get("cache-control") ?? "", /no-store/);
    return response.json();
  };
  const snapshot = async (body: unknown) => cloudProvidersSnapshotSchema.parse(await post(body));
  await snapshot({ op: "connectApiKey", provider: "openai", label: "Personal", apiKey: "personal-private-key-1234" });
  const added = await snapshot({ op: "connectApiKey", provider: "openai", label: "Work", apiKey: "work-private-key-5678" });
  const accounts = added.providers.find(p => p.id === "openai")!.accounts;
  assert.equal(accounts.length, 2);
  const personal = accounts.find(a => a.label === "Personal")!;
  const work = accounts.find(a => a.label === "Work")!;
  assert.notEqual(personal.accountId, work.accountId);
  assert.deepEqual(personal.models.map(m => m.id), ["personal-model"]);
  assert.deepEqual(work.models.map(m => m.id), ["work-model"]);
  assert.equal(added.fallbackPolicy.enabled, true);
  assert.equal(JSON.stringify(added).includes("private-key"), false);

  await snapshot({ op: "setAccountDefault", provider: "openai", accountId: work.accountId, model: "work-model", thinking: "high" });
  const renamed = await snapshot({ op: "rename", provider: "openai", accountId: work.accountId, label: "Office" });
  const changed = renamed.providers.find(p => p.id === "openai")!.accounts;
  assert.deepEqual(changed.find(a => a.accountId === work.accountId)!.defaultModel, { model: "work-model", thinking: "high" });
  assert.equal(changed.find(a => a.accountId === personal.accountId)!.defaultModel, null);
  assert.deepEqual(await post({ op: "test", provider: "openai", accountId: work.accountId }), { ok: true });

  const primary: CloudProviderTarget = { provider: "openai", accountId: personal.accountId, model: "personal-model" };
  const fallback: CloudProviderTarget = { provider: "openai", accountId: work.accountId, model: "work-model", thinking: "high" };
  await snapshot({ op: "setFallbackPolicy", fallbackPolicy: { enabled: true, primary, fallbacks: [fallback], thinking: "medium" } });
  const routed = await snapshot({ op: "setDefaultSelection", defaultSelection: { mode: "auto" } });
  assert.deepEqual(routed.defaultSelection, { mode: "auto" });
  assert.deepEqual(routed.fallbackPolicy.fallbacks, [fallback]);
  await post({ op: "setFallbackPolicy", fallbackPolicy: { enabled: true, primary, fallbacks: [{ ...primary, thinking: "low" }] } }, 400);
  await post({ op: "test", provider: "anthropic", accountId: work.accountId }, 400);
  await post({ op: "disconnect", provider: "openai", accountId: work.accountId }, 400, other.headers);
  await post({ op: "rename", provider: "openai", accountId: personal.accountId, label: "Stolen" }, 400, other.headers);
  const isolated = cloudProvidersSnapshotSchema.parse(await post({ op: "get" }, 200, other.headers));
  assert.ok(isolated.providers.every(p => p.accounts.length === 0));

  const removed = await snapshot({ op: "disconnect", provider: "openai", accountId: work.accountId });
  const remaining = removed.providers.find(p => p.id === "openai")!.accounts;
  assert.equal(remaining.filter(a => a.connected).length, 1);
  assert.equal(remaining.find(a => a.connected)!.accountId, personal.accountId);
  const cleared = await snapshot({ op: "clearCooldowns" });
  assert.deepEqual(cleared.cooldowns, []);
});
