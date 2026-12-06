import assert from "node:assert/strict";
import test from "node:test";
import { parseAxoPiExtensionConfig } from "../src/index.js";

const environment = {
  AXO_SOCKET: "/private/axo/run/axod.sock",
  AXO_PI_BRIDGE_SOCKET: "/private/axo/run/pi.sock",
  AXO_PI_SESSION_FILE: "/private/axo/sessions/pi-session-1.jsonl",
  AXO_SESSION_ID: "82cfd1e8-1cc6-4473-a16d-6f0e77476311",
  AXO_PANE_ID: "9b9e14e0-d1c6-46b8-b289-bab4fda8774f",
  AXO_PI_BRIDGE_TOKEN: "11cfda23-bc7c-4812-9613-4336f44b498e",
};

test("accepts socket paths only within the shared 100-byte limit", () => {
  const exactlyAtLimit = `/${"x".repeat(99)}`;
  const tooLong = `/${"x".repeat(100)}`;
  assert.ok(parseAxoPiExtensionConfig({ ...environment, AXO_PI_BRIDGE_SOCKET: exactlyAtLimit }));
  assert.equal(parseAxoPiExtensionConfig({ ...environment, AXO_PI_BRIDGE_SOCKET: tooLong }), null);
});

test("requires Axod's complete, absolute, session-scoped launch binding", () => {
  assert.deepEqual(parseAxoPiExtensionConfig(environment), {
    bridgeSocketPath: environment.AXO_PI_BRIDGE_SOCKET,
    axodSocketPath: environment.AXO_SOCKET,
    piSessionFile: environment.AXO_PI_SESSION_FILE,
    axoSessionId: environment.AXO_SESSION_ID,
    axoPaneId: environment.AXO_PANE_ID,
    bridgeToken: environment.AXO_PI_BRIDGE_TOKEN,
  });
  assert.equal(parseAxoPiExtensionConfig({ ...environment, AXO_SOCKET: undefined }), null);
  assert.equal(parseAxoPiExtensionConfig({ ...environment, AXO_SOCKET: "relative/axod.sock" }), null);
  assert.equal(parseAxoPiExtensionConfig({ ...environment, AXO_SOCKET: environment.AXO_PI_BRIDGE_SOCKET }), null);
  assert.equal(parseAxoPiExtensionConfig({ ...environment, AXO_PI_SESSION_FILE: "relative/session.jsonl" }), null);
  assert.equal(parseAxoPiExtensionConfig({ ...environment, AXO_SESSION_ID: "not-a-session" }), null);
  assert.equal(parseAxoPiExtensionConfig({ ...environment, AXO_PI_BRIDGE_SOCKET: "/" + "x".repeat(120) }), null);
});
