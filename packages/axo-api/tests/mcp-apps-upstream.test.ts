import assert from "node:assert/strict";
import test from "node:test";
import {
  extractMcpAppResourceMeta,
  isMcpAppHtmlMimeType,
  MCP_APP_UPSTREAM_DETAILS_VERSION,
  MCP_APP_UPSTREAM_LIMITS,
  MCP_APPS_MIME_TYPE,
  mcpAppUpstreamDetailsSchema,
  mcpfsResourceReadPath,
  mcpfsUiResourceResponseSchema,
  mcpfsUiResourcesResponseSchema,
  mcpfsUiToolsResponseSchema,
  normalizeMcpAppHtmlMimeType,
  sanitizeMcpAppCspDomain,
  sanitizeMcpAppResourceMeta,
  sanitizeMcpAppToolMeta,
  sanitizeMcpAppToolVisibility,
  sanitizeMcpToolResultMeta,
} from "../src/index.ts";

test("sanitizeMcpAppToolMeta validates ui:// URIs, normalizes legacy ui/resourceUri, and drops unsafe inputs", () => {
  assert.deepEqual(
    sanitizeMcpAppToolMeta({ ui: { resourceUri: "ui://linear/issue-card", visibility: ["model", "app"] } }),
    { resourceUri: "ui://linear/issue-card", visibility: ["model", "app"] },
  );
  assert.deepEqual(
    sanitizeMcpAppToolMeta({ "ui/resourceUri": "ui://legacy/widget" }),
    { resourceUri: "ui://legacy/widget" },
  );
  assert.deepEqual(
    sanitizeMcpAppToolMeta({ ui: { visibility: ["app"] }, "ui/resourceUri": "ui://legacy/with-vis" }),
    { resourceUri: "ui://legacy/with-vis", visibility: ["app"] },
  );
  assert.deepEqual(
    sanitizeMcpAppToolVisibility({ ui: { visibility: ["app"] } }),
    ["app"],
  );
  assert.deepEqual(
    sanitizeMcpAppToolMeta({ ui: { resourceUri: "ui://linear/app-only", visibility: ["app", "unknown", "app"] } }),
    { resourceUri: "ui://linear/app-only", visibility: ["app"] },
  );
  assert.equal(sanitizeMcpAppToolMeta({ ui: { resourceUri: "https://evil.example/app" } }), undefined);
  assert.equal(sanitizeMcpAppToolMeta({ ui: { resourceUri: "javascript:alert(1)" } }), undefined);
  assert.equal(sanitizeMcpAppToolMeta({ ui: { resourceUri: "ui://has space" } }), undefined);
  assert.equal(sanitizeMcpAppToolMeta({ "ui/resourceUri": "ui://ctrl\nchar" }), undefined);
  assert.equal(sanitizeMcpAppToolMeta(null), undefined);
});

test("sanitizeMcpAppCspDomain allows public https/wss origins and blocks CSP injection, private hosts, and Axo origin", () => {
  assert.equal(sanitizeMcpAppCspDomain("https://cdn.jsdelivr.net"), "https://cdn.jsdelivr.net");
  assert.equal(sanitizeMcpAppCspDomain("https://API.Linear.App:8443"), "https://api.linear.app:8443");
  assert.equal(sanitizeMcpAppCspDomain("https://*.linear.app"), "https://*.linear.app");
  assert.equal(sanitizeMcpAppCspDomain("wss://realtime.example.com", { allowWss: true }), "wss://realtime.example.com");
  assert.equal(sanitizeMcpAppCspDomain("wss://realtime.example.com", { allowWss: false }), null);

  for (const dangerous of [
    "",
    "*",
    "'unsafe-eval'",
    "http://cdn.example.com",
    "javascript:alert(1)",
    "data:text/html",
    "https://cdn.example.com; script-src 'unsafe-eval'",
    "https://cdn.example.com\nX-Injected: 1",
    "https://cdn.example.com/path",
    "https://cdn.example.com?q=1",
    "https://user:pass@cdn.example.com",
    "https://axo.leostera.dev",
    "https://sub.axo.leostera.dev",
    "https://*.axo.leostera.dev",
    "https://*.leostera.dev",
    "https://example.com:0",
    "https://localhost",
    "https://foo.localhost",
    "https://app.internal",
    "https://printer.local",
    "https://127.0.0.1",
    "https://169.254.169.254",
    "https://10.0.0.1",
    "https://[::1]",
    "https://0x7f.0.0.1",
    "https://*.com",
    "https://*.*.example.com",
  ]) {
    assert.equal(sanitizeMcpAppCspDomain(dangerous, { allowWss: true }), null, `expected reject: ${dangerous}`);
  }
});

test("sanitizeMcpAppResourceMeta sanitizes CSP, permissions, domain, and prefersBorder", () => {
  const sanitized = sanitizeMcpAppResourceMeta({
    csp: {
      connectDomains: ["https://api.linear.app", "wss://ws.linear.app", "https://axo.leostera.dev", "https://127.0.0.1", "https://api.linear.app"],
      resourceDomains: ["https://cdn.linear.app", "wss://not-allowed-here.example.com", "https://evil.com; default-src *"],
      frameDomains: ["https://embed.example.com"],
      baseUriDomains: ["https://base.example.com"],
    },
    permissions: JSON.parse('{"clipboardWrite":{"extraIgnored":true},"bad key":{},"__proto__":{},"constructor":{}}'),
    domain: "App.Linear.App",
    prefersBorder: true,
    unknownField: "dropped",
  });

  assert.deepEqual(sanitized, {
    csp: {
      connectDomains: ["https://api.linear.app", "wss://ws.linear.app"],
      resourceDomains: ["https://cdn.linear.app"],
      frameDomains: ["https://embed.example.com"],
      baseUriDomains: ["https://base.example.com"],
    },
    permissions: { clipboardWrite: {} },
    domain: "app.linear.app",
    prefersBorder: true,
  });

  assert.equal(extractMcpAppResourceMeta({ ui: { domain: "axo.leostera.dev", csp: { resourceDomains: ["http://bad.test"] } } }), undefined);
});

test("sanitizeMcpToolResultMeta strips prototype keys, normalizes ui, and bounds oversized payloads", () => {
  const raw = JSON.parse('{"__proto__":{"polluted":true},"ui/resourceUri":"ui://demo/view","traceId":"tr-1"}');
  const clean = sanitizeMcpToolResultMeta(raw);
  assert.deepEqual(clean, { ui: { resourceUri: "ui://demo/view" }, traceId: "tr-1" });
  assert.equal(Object.prototype.hasOwnProperty.call(clean, "__proto__"), false);

  const oversized = sanitizeMcpToolResultMeta({
    ui: { resourceUri: "ui://demo/view" },
    blob: Array.from({ length: 10 }, () => "x".repeat(4000)),
  });
  assert.deepEqual(oversized, { ui: { resourceUri: "ui://demo/view" } });
});

test("upstream MCP App wire schemas and helpers validate canonical shapes", () => {
  assert.equal(isMcpAppHtmlMimeType(MCP_APPS_MIME_TYPE), true);
  assert.equal(isMcpAppHtmlMimeType("text/html; charset=utf-8"), true);
  assert.equal(isMcpAppHtmlMimeType("application/json"), false);
  assert.equal(normalizeMcpAppHtmlMimeType("text/html; profile=mcp-app"), MCP_APPS_MIME_TYPE);
  assert.equal(normalizeMcpAppHtmlMimeType("text/html; charset=utf-8"), "text/html");

  const readPath = mcpfsResourceReadPath("ui://linear/issue-card");
  assert.equal(readPath, "/api/v1/account/mcpfs/resources/read?uri=ui%3A%2F%2Flinear%2Fissue-card");

  // Worst-case 512-char CJK URI stays inside maxReadPathChars after percent-encoding.
  const longCjkUri = `ui://a/${"漢".repeat(505)}`;
  assert.equal(longCjkUri.length, 512);
  const longReadPath = mcpfsResourceReadPath(longCjkUri);
  assert.ok(longReadPath.length <= MCP_APP_UPSTREAM_LIMITS.maxReadPathChars);
  assert.equal(
    mcpAppUpstreamDetailsSchema.parse({
      mcpApp: MCP_APP_UPSTREAM_DETAILS_VERSION,
      source: "mcpfs",
      server: "linear",
      tool: "view_issue",
      resourceUri: longCjkUri,
      readPath: longReadPath,
    }).resourceUri,
    longCjkUri,
  );

  const details = mcpAppUpstreamDetailsSchema.parse({
    mcpApp: MCP_APP_UPSTREAM_DETAILS_VERSION,
    source: "mcpfs",
    server: "linear",
    tool: "view_issue",
    resourceUri: "ui://linear/issue-card",
    visibility: ["model", "app"],
    title: "View Issue",
    readPath,
  });
  assert.equal(details.resourceUri, "ui://linear/issue-card");

  const resourceRes = mcpfsUiResourceResponseSchema.parse({
    uri: "ui://linear/issue-card",
    server: "linear",
    mimeType: MCP_APPS_MIME_TYPE,
    html: "<!doctype html><h1>Issue</h1>",
    ui: { prefersBorder: true },
  });
  assert.equal(resourceRes.mimeType, MCP_APPS_MIME_TYPE);
  assert.equal(MCP_APP_UPSTREAM_LIMITS.maxHtmlBytes, 2 * 1024 * 1024);

  assert.equal(
    mcpfsUiToolsResponseSchema.parse({
      connected: true,
      tools: [{ server: "linear", tool: "view_issue", title: "View Issue", ui: { resourceUri: "ui://linear/issue-card" }, readPath }],
      syncedAt: "2026-12-24T00:00:00.000Z",
    }).tools.length,
    1,
  );
  assert.equal(
    mcpfsUiResourcesResponseSchema.parse({
      connected: true,
      supported: true,
      resources: [{ uri: "ui://linear/issue-card", name: "Issue Card", mimeType: MCP_APPS_MIME_TYPE, readPath }],
    }).resources.length,
    1,
  );
});
