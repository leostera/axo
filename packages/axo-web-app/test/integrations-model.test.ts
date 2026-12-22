import assert from "node:assert/strict";
import { test } from "node:test";
import { mcpfsConnectResponseSchema, mcpfsStatusSchema } from "@axo/protocol";
import { mcpfsOAuthStart, parseSettingsRoute, settingsPath } from "../src/chat/route.ts";
import { mcpfsNotice } from "../src/chat/integrations-model.ts";

test("Settings → Integrations route parses, formats, and redirects legacy /settings/apps* cleanly", () => {
  for (const base of ["/app", "/__tests__/chat"]) {
    const path = settingsPath(base, { kind: "integrations" });
    assert.equal(path, `${base}/settings/integrations`);
    assert.deepEqual(parseSettingsRoute(base, path), { kind: "integrations" });
    assert.deepEqual(parseSettingsRoute(base, `${path}/`), { kind: "integrations" });
    assert.deepEqual(parseSettingsRoute(base, `${base}/settings/integrations/activity`), { kind: "activity" });
    assert.deepEqual(parseSettingsRoute(base, `${base}/settings/apps/activity`), { kind: "activity" });
    assert.equal(settingsPath(base, { kind: "activity" }), `${base}/settings/integrations/activity`);
    for (const legacy of [`${base}/settings/apps`, `${base}/apps`, `${base}/settings`, `${base}/settings/apps/gmail`, `${base}/settings/apps/mcp`]) {
      assert.deepEqual(parseSettingsRoute(base, legacy), { kind: "integrations" }, legacy);
    }
    assert.equal(parseSettingsRoute(base, `${path}/extra`), null);
  }
});

test("mcpfsOAuthStart accepts only Axo's dedicated /api/v1/account/mcpfs/oauth/start URL", () => {
  const here = "https://axo.leostera.dev/app/settings/integrations";
  assert.equal(
    mcpfsOAuthStart("https://axo.leostera.dev/api/v1/account/mcpfs/oauth/start?flow=123", here)?.pathname,
    "/api/v1/account/mcpfs/oauth/start",
  );
  assert.equal(mcpfsOAuthStart("/api/v1/account/mcpfs/oauth/start?flow=abc", here)?.pathname, "/api/v1/account/mcpfs/oauth/start");
  assert.equal(mcpfsOAuthStart("https://evil.example/api/v1/account/mcpfs/oauth/start?flow=123", here), null);
  assert.equal(mcpfsOAuthStart("https://axo.leostera.dev/api/v1/connections/oauth/start?flow=123", here), null);
  assert.equal(mcpfsOAuthStart("javascript:alert(1)", here), null);
});

test("mcpfsNotice parses connected and error return parameters safely", () => {
  assert.deepEqual(mcpfsNotice("?mcpfs=connected"), { kind: "ok", text: "Connected to mcpfs." });
  assert.deepEqual(mcpfsNotice("?error=Sign-in%20cancelled"), { kind: "error", text: "Sign-in cancelled" });
  assert.equal(mcpfsNotice(""), null);
});

test("mcpfsStatusSchema and mcpfsConnectResponseSchema validate payloads", () => {
  const status = mcpfsStatusSchema.parse({
    connected: true,
    endpointUrl: "https://leostera.mcpfs.xyz/mcp",
    dashboardUrl: "https://leostera.mcpfs.xyz/mcp_servers",
    state: "ready",
    servers: [
      { name: "linear", state: "ready", toolCount: 14 },
      { name: "axo", state: "ready", toolCount: 62, nativeInAxoCloud: true },
    ],
    toolCount: 76,
    syncedAt: new Date().toISOString(),
    lastError: null,
  });
  assert.equal(status.servers.length, 2);
  const connectRes = mcpfsConnectResponseSchema.parse({
    status: { ...status, connected: false, state: "needsSignIn" },
    signInUrl: "https://axo.leostera.dev/api/v1/account/mcpfs/oauth/start?flow=00000000-0000-4000-8000-000000000001",
  });
  assert.ok(connectRes.signInUrl);
});
