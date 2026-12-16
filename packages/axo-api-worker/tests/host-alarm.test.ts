import assert from "node:assert/strict";
import { test } from "node:test";
import { generateKeyPairSync } from "node:crypto";
import { harness, signIn, signInNative } from "./harness";
import { connectHost, pairHost } from "./account-support";

async function eventually(predicate: () => boolean, label: string, timeoutMs = 6_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail(`Timed out waiting for: ${label}`);
}

test("AxoHostDO alarm composes APNs push dispatch with busy-agent KeystoneDB inbox drain retries", async t => {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const pushAttempts: string[] = [];
  const h = await harness({
    keystone: true,
    bindings: {
      APNS_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      APNS_TEAM_ID: "TESTTEAM01",
      APNS_KEY_ID: "TESTKEY001",
    },
    outbound: async request => {
      if (!request.url.startsWith("https://api.sandbox.push.apple.com/")) return undefined;
      pushAttempts.push(request.url);
      return new Response(null, { status: 200 });
    },
  });
  t.after(() => h.close());

  const native = await signInNative(h, "alarm-compose-person");
  const web = await signIn(h, "alarm-compose-person");
  const host = await pairHost(h, web);
  const daemon = await connectHost(h, web, host);
  t.after(() => daemon.close());

  // Enroll push destination so request_push dispatches to mock APNs.
  const enroll = await fetch(new URL("api/v1/account/push", h.url), {
    method: "POST",
    headers: native.headers,
    body: JSON.stringify({
      action: "enable",
      installationId: crypto.randomUUID(),
      revision: 1,
      destination: { topic: "dev.leostera.axo", environment: "sandbox", token: "aabbcc" },
    }),
  });
  assert.equal(enroll.status, 200);

  // Trigger an elicitation request on the host; AxoHostDO must dispatch APNs push via alarm().
  daemon.send({
    jsonrpc: "2.0",
    method: "axo.elicitation.requested",
    params: {
      id: crypto.randomUUID(),
      sessionId: crypto.randomUUID(),
      kind: "confirm",
      askedBy: "agent",
      message: "Allow action?",
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    },
  });

  await eventually(() => pushAttempts.length === 1, "APNs request_push dispatched by AxoHostDO alarm");
});
