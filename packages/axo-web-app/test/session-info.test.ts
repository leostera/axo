import assert from "node:assert/strict";
import { test } from "node:test";
import { sessionAgentId, sessionInfoContext, sessionInfoModel } from "../src/chat/session-info.ts";

test("info context omits absent, cleared and blank fields without truncating either value", () => {
  assert.deepEqual(sessionInfoContext({}), []);
  assert.deepEqual(sessionInfoContext({ purpose: " ", statusText: "\n" }), []);
  const purpose = "p".repeat(200), statusText = "s".repeat(200);
  assert.deepEqual(sessionInfoContext({ purpose: ` ${purpose} `, statusText }), [
    { label: "Purpose", text: purpose }, { label: "Current status", text: statusText },
  ]);
  assert.deepEqual(sessionInfoContext({ statusText }), [{ label: "Current status", text: statusText }]);
});

test("fleet IDs use canonical host names, directory order, collision suffixes and reserved self", () => {
  const hosts = [
    { hostId: "b", label: "Mac Studio" }, { hostId: "a", label: "Mac Studio" },
    { hostId: "c", label: "self" }, { hostId: "d", label: "Axo Cloud" },
    { hostId: "e", label: "123 Linux" }, { hostId: "f", label: "💻" },
    { hostId: "g", label: "Léo's Mac" },
  ];
  assert.equal(sessionAgentId(hosts[0]!, "session", hosts), "mac_studio_2:session");
  assert.equal(sessionAgentId(hosts[1]!, "session", hosts), "mac_studio:session");
  assert.equal(sessionAgentId(hosts[2]!, "session", hosts), "self_2:session");
  assert.equal(sessionAgentId(hosts[3]!, "session", hosts), "axo_cloud:session");
  assert.equal(sessionAgentId(hosts[4]!, "session", hosts), "mac_123_linux:session");
  assert.equal(sessionAgentId(hosts[5]!, "session", hosts), "mac:session");
  assert.equal(sessionAgentId(hosts[6]!, "session", hosts), "le_o_s_mac:session");
  assert.equal(sessionAgentId({ hostId: "missing" }, "session", hosts), "missing:session");
});

test("Cloud info includes Auto's physical provider, account and model; local runtime stays unchanged", () => {
  const pi = { model: { provider: "axo-auto", id: "automodel", name: "Auto" }, thinkingLevel: "high" as const,
    actualModel: { provider: "openai" as const, accountId: "account-id", accountLabel: "Work", id: "gpt-5", thinking: "high" } };
  assert.equal(sessionInfoModel({ hostKind: "cloud" }, pi), "Auto · High · OpenAI · Work · gpt-5");
  assert.equal(sessionInfoModel({ hostKind: "cloud" }, { ...pi, actualModel: { ...pi.actualModel, accountLabel: undefined } }), "Auto · High · OpenAI · account-id · gpt-5");
  assert.equal(sessionInfoModel({ hostKind: "cloud" }, { model: pi.model, thinkingLevel: "off" }), "Auto");
  assert.equal(sessionInfoModel({ hostKind: "macos" }, pi), "Auto · High");
  assert.equal(sessionInfoModel({ hostKind: "cloud" }, undefined), null);
});
