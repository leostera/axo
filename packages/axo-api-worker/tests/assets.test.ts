import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { assetListSchema, assetSchema, MCP_APPS_MIME_TYPE, mcpAppToolMetaSchema, WEBVIEW_LIMITS, webviewDetailsSchema } from "@axo/protocol";
import { harness, signIn, signInNative, type AccountSession, type Harness } from "./harness";
import { objectRows } from "./storage";
import { pairHost } from "./account-support";

/** Assets (RFD0030, specs/assets/assets.spock, specs/assets/asset-quota.spock) over the Worker's HTTPS routes. */

const hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const bytesOf = (text: string) => new TextEncoder().encode(text);

function put(h: Harness, headers: Record<string, string>, bytes: Uint8Array, options: { hash?: string; name?: string; type?: string } = {}) {
  return fetch(new URL(`api/v1/account/assets/${options.hash ?? hex(bytes)}`, h.url), {
    method: "PUT",
    headers: {
      ...headers,
      "Content-Type": options.type ?? "image/png",
      "X-Axo-Asset-Name": encodeURIComponent(options.name ?? "whiteboard.png"),
    },
    body: bytes as BodyInit,
  });
}

const get = (h: Harness, headers: Record<string, string>, hash: string, method = "GET") =>
  fetch(new URL(`api/v1/account/assets/${hash}`, h.url), { method, headers });

const remove = (h: Harness, session: AccountSession, hash: string, version: number) =>
  fetch(new URL(`api/v1/account/assets/${hash}/delete`, h.url), {
    method: "POST",
    headers: { ...session.headers, "Content-Type": "application/json" },
    body: JSON.stringify({ version }),
  });

test("an upload is readable by its account, with the bytes and type it was stored with", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const person = await signIn(h);
  const bytes = bytesOf("not really a png, but bytes all the same");
  const uploaded = await put(h, person.headers, bytes);
  assert.equal(uploaded.status, 201, await uploaded.clone().text());
  const asset = assetSchema.parse(await uploaded.json());
  assert.equal(asset.asset, `sha256:${hex(bytes)}`);
  assert.equal(asset.mimeType, "image/png");
  assert.equal(asset.version, 1);

  const read = await get(h, person.headers, hex(bytes));
  assert.equal(read.status, 200);
  assert.equal(read.headers.get("content-type"), "image/png");
  assert.equal(read.headers.get("cache-control"), "private, max-age=31536000, immutable");
  assert.equal(read.headers.get("etag"), `"${hex(bytes)}"`);
  assert.match(read.headers.get("content-disposition")!, /^inline; filename\*=UTF-8''whiteboard\.png$/);
  assert.deepEqual(new Uint8Array(await read.arrayBuffer()), bytes);
  assert.equal((await get(h, person.headers, hex(bytes), "HEAD")).status, 200);
});

test("html is stored but never served as a page on Axo's origin", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const person = await signIn(h);
  const bytes = bytesOf("<!doctype html><script>fetch('/api/auth/me',{credentials:'include'})</script>");
  const uploaded = await put(h, person.headers, bytes, { name: "graph.html", type: "text/html" });
  assert.equal(uploaded.status, 201, await uploaded.clone().text());
  const read = await get(h, person.headers, hex(bytes));
  assert.equal(read.headers.get("content-type"), "text/html");
  assert.match(read.headers.get("content-disposition") ?? "", /^attachment;/);
  assert.match(read.headers.get("content-security-policy") ?? "", /sandbox/);
  assert.match(read.headers.get("content-security-policy") ?? "", /default-src 'none'/);
});

test("only an explicit publication by a paired host makes its account's ready HTML public", async t => {
  const h = await harness();
  t.after(() => h.close());
  const owner = await signIn(h);
  const other = await signIn(h);
  const ownHost = await pairHost(h, owner);
  const otherHost = await pairHost(h, other);
  const html = bytesOf("<p>new widget</p>");
  const hash = hex(html);
  const raw = () => fetch(new URL(`api/public-widgets/${hash}`, h.url));
  const publish = (accountId: string, host: typeof ownHost, digest: string) => fetch(
    new URL(`api/v1/accounts/${accountId}/hosts/${host.hostId}/assets/${digest}/publish-widget`, h.url), {
      method: "POST", headers: { Authorization: `Bearer ${host.credential}`, "X-Axo-Credential-Id": host.credentialId },
    });
  assert.equal((await put(h, owner.headers, html, { type: "text/html", name: "page.html" })).status, 201);
  assert.equal((await raw()).status, 404, "an HTML upload is not a public widget");
  assert.equal((await publish(other.accountId, otherHost, hash)).status, 404, "never copy from another account");
  assert.equal((await publish(owner.accountId, otherHost, hash)).status, 401);
  const image = bytesOf("an image");
  assert.equal((await put(h, owner.headers, image)).status, 201);
  assert.equal((await publish(owner.accountId, ownHost, hex(image))).status, 404);
  assert.equal((await raw()).status, 404);
  assert.equal((await publish(owner.accountId, ownHost, hash)).status, 204);
  const response = await raw();
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-disposition")!, /^attachment;/);
  assert.match(response.headers.get("content-security-policy")!, /default-src 'none'; sandbox/);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), html);
});

test("another account can't read, list or delete an account's asset, even knowing its hash", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const owner = await signIn(h);
  const other = await signIn(h);
  const bytes = bytesOf("private photo");
  assert.equal((await put(h, owner.headers, bytes)).status, 201);
  assert.equal((await get(h, other.headers, hex(bytes))).status, 404);
  assert.equal((await get(h, other.headers, hex(bytes), "HEAD")).status, 404);
  const list = assetListSchema.parse(await (await fetch(new URL("api/v1/account/assets", h.url), { headers: other.headers })).json());
  assert.equal(list.assets.length, 0);
  assert.equal((await remove(h, other, hex(bytes), 1)).status, 404);
  assert.equal((await get(h, owner.headers, hex(bytes))).status, 200, "the owner still has it");
});

test("the same file uploaded by a second account is stored apart: one delete leaves the other", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const first = await signIn(h);
  const second = await signIn(h);
  const bytes = bytesOf("same file, two accounts");
  assert.equal((await put(h, first.headers, bytes)).status, 201);
  assert.equal((await put(h, second.headers, bytes)).status, 201, "a second account uploads, not 'exists'");
  assert.equal((await remove(h, first, hex(bytes), 1)).status, 200);
  assert.equal((await get(h, second.headers, hex(bytes))).status, 200);
  const bucket = await h.mf.getR2Bucket("AXO_ASSETS") as unknown as R2Bucket;
  assert.equal(await bucket.head(`accounts/${first.accountId}/${hex(bytes)}`), null);
  assert.notEqual(await bucket.head(`accounts/${second.accountId}/${hex(bytes)}`), null);
});

test("bytes that don't match the name are refused and nothing is kept", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const person = await signIn(h);
  const claimed = hex(bytesOf("what the name says"));
  const response = await put(h, person.headers, bytesOf("what was sent"), { hash: claimed });
  assert.equal(response.status, 400);
  assert.equal(((await response.json()) as { code: string }).code, "mismatch");
  assert.equal((await get(h, person.headers, claimed, "HEAD")).status, 404);
  // The reservation was released: the right bytes upload afterwards.
  assert.equal((await put(h, person.headers, bytesOf("what the name says"))).status, 201);
});

test("uploading what is already there answers 200 and raises the version, so an older delete is refused", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const person = await signIn(h);
  const bytes = bytesOf("attached twice");
  const first = assetSchema.parse(await (await put(h, person.headers, bytes)).json());
  const again = await put(h, person.headers, bytes);
  assert.equal(again.status, 200);
  const second = assetSchema.parse(await again.json());
  assert.equal(second.version, first.version + 1);
  const stale = await remove(h, person, hex(bytes), first.version);
  assert.equal(stale.status, 409);
  assert.equal(((await stale.json()) as { code: string }).code, "conflict");
  assert.equal((await get(h, person.headers, hex(bytes))).status, 200, "the file attached again is kept");
  assert.equal((await remove(h, person, hex(bytes), second.version)).status, 200);
  assert.equal((await get(h, person.headers, hex(bytes))).status, 404);
});

test("a deleted asset is gone from reads, the list and R2, and can be uploaded again", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const person = await signIn(h);
  const bytes = bytesOf("short-lived");
  assert.equal((await put(h, person.headers, bytes)).status, 201);
  assert.equal((await get(h, person.headers, hex(bytes))).status, 200);
  assert.equal((await remove(h, person, hex(bytes), 1)).status, 200);
  const read = await get(h, person.headers, hex(bytes));
  assert.equal(read.status, 404);
  assert.equal(read.headers.get("cache-control"), "private, no-store");
  const list = assetListSchema.parse(await (await fetch(new URL("api/v1/account/assets", h.url), { headers: person.headers })).json());
  assert.deepEqual(list.assets, []);
  assert.deepEqual(list.usage, { bytes: 0, assets: 0 });
  const uploaded = assetSchema.parse(await (await put(h, person.headers, bytes)).json());
  assert.equal(uploaded.version, 2, "versions only grow, across deletes");
});

test("the list is newest first, with the account's usage", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const person = await signIn(h);
  const a = bytesOf("first");
  const b = bytesOf("second, longer");
  await put(h, person.headers, a, { name: "a.txt", type: "text/plain" });
  await new Promise((resolve) => setTimeout(resolve, 5));
  await put(h, person.headers, b, { name: "b.json", type: "application/json; charset=utf-8" });
  const list = assetListSchema.parse(await (await fetch(new URL("api/v1/account/assets", h.url), { headers: person.headers })).json());
  assert.deepEqual(list.assets.map((asset) => asset.name), ["b.json", "a.txt"]);
  assert.equal(list.assets[0]!.mimeType, "application/json");
  assert.deepEqual(list.usage, { bytes: a.byteLength + b.byteLength, assets: 2 });
  assert.equal(list.next, null);
});

test("types that could run script are stored as octet-stream and served as downloads", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const person = await signIn(h);
  const bytes = bytesOf("<svg onload=alert(1)></svg>");
  const asset = assetSchema.parse(await (await put(h, person.headers, bytes, { type: "image/svg+xml", name: "x.svg" })).json());
  assert.equal(asset.mimeType, "application/octet-stream");
  const read = await get(h, person.headers, hex(bytes));
  assert.equal(read.headers.get("content-type"), "application/octet-stream");
  assert.match(read.headers.get("content-disposition")!, /^attachment;/);
  assert.equal(read.headers.get("x-content-type-options"), "nosniff");
});

test("names with slashes, oversized assets, a missing length and bad hashes are refused", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const person = await signIn(h);
  assert.equal((await put(h, person.headers, bytesOf("x"), { name: "../../etc/passwd" })).status, 400);
  assert.equal((await put(h, person.headers, bytesOf("x"), { hash: "ABC" })).status, 400);
  const huge = await fetch(new URL(`api/v1/account/assets/${"0".repeat(64)}`, h.url), {
    method: "PUT",
    headers: { ...person.headers, "Content-Length": String(100 * 1024 * 1024 + 1), "X-Axo-Asset-Name": "big.bin" },
    body: new ReadableStream({ start(controller) { controller.close(); } }),
    duplex: "half",
  } as RequestInit).catch(() => null);
  // Either the Worker refuses the declared size, or the client refuses to send a lying length.
  if (huge) assert.notEqual(huge.status, 201);
});

test("a cookie upload needs the app's Origin; a bearer token doesn't; no credentials, no access", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const person = await signIn(h);
  const phone = await signInNative(h);
  const bytes = bytesOf("from the phone");
  const { Origin: _origin, ...cookieOnly } = person.headers;
  assert.equal((await put(h, cookieOnly, bytes)).status, 403);
  assert.equal((await put(h, phone.headers, bytes)).status, 201);
  assert.equal((await get(h, phone.headers, hex(bytes))).status, 200);
  assert.equal((await get(h, {}, hex(bytes))).status, 401);
});

test("a paired Mac reads its account's assets with its host credential, and no other's", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const person = await signIn(h);
  const other = await signIn(h);
  const host = await pairHost(h, person);
  const bytes = bytesOf("for the Mac");
  assert.equal((await put(h, person.headers, bytes)).status, 201);
  const credential = { Authorization: `Bearer ${host.credential}`, "X-Axo-Credential-Id": host.credentialId };
  const read = await fetch(new URL(`api/v1/accounts/${person.accountId}/hosts/${host.hostId}/assets/${hex(bytes)}`, h.url), { headers: credential });
  assert.equal(read.status, 200);
  assert.deepEqual(new Uint8Array(await read.arrayBuffer()), bytes);
  const elsewhere = await fetch(new URL(`api/v1/accounts/${other.accountId}/hosts/${host.hostId}/assets/${hex(bytes)}`, h.url), { headers: credential });
  assert.equal(elsewhere.status, 401, "the credential is the account's, not any account's");
  const wrong = await fetch(new URL(`api/v1/accounts/${person.accountId}/hosts/${host.hostId}/assets/${hex(bytes)}`, h.url), {
    headers: { ...credential, Authorization: `Bearer ${"A".repeat(43)}` },
  });
  assert.equal(wrong.status, 401);
});

test("parallel uploads can't overshoot the quota: reservations count from the start", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const person = await signIn(h);
  assert.equal((await put(h, person.headers, bytesOf("first"))).status, 201);
  // Model 9,998 other valid reservations, together far beyond the former byte quota.
  await h.restart(() => { objectRows(h, "AxoAssetsDO", `
    WITH RECURSIVE filler(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM filler WHERE n < 9998)
    INSERT INTO assets SELECT printf('%064x',n), 5368709120, 'application/octet-stream',
      'large.bin', 1, 'test', 'reserved', 1, 9007199254740991 FROM filler`, true); });
  const results = await Promise.all([put(h, person.headers, bytesOf("one")), put(h, person.headers, bytesOf("two"))]);
  assert.deepEqual(results.map((response) => response.status).sort(), [201, 413]);
});

async function mcpRpc(
  h: Harness,
  headers: Record<string, string>,
  method: string,
  params: Record<string, unknown> = {},
): Promise<{ result?: Record<string, unknown>; error?: { code: number; message: string } }> {
  const response = await fetch(new URL("mcp", h.url), {
    method: "POST",
    headers: {
      ...headers,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()) as { result?: Record<string, unknown>; error?: { code: number; message: string } };
}

test("/mcp widget_create stores, publishes, deduplicates, and serves MCP App widgets", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const person = await signInNative(h);

  const listResp = await mcpRpc(h, person.headers, "tools/list");
  const tools = (listResp.result as { tools: Array<{ name: string; _meta?: { ui?: unknown } }> }).tools;
  const widgetTool = tools.find((tool) => tool.name === "widget_create");
  assert.ok(widgetTool, "widget_create must be exposed on /mcp");
  // Dynamic widget URIs are concrete only after hashing; tools/list must not advertise an unexpanded template.
  assert.equal(widgetTool._meta, undefined);
  const templatesResp = await mcpRpc(h, person.headers, "resources/templates/list");
  const templates = (templatesResp.result as { resourceTemplates: Array<{ uriTemplate: string; mimeType?: string }> }).resourceTemplates;
  assert.ok(templates.some((tpl) => tpl.uriTemplate === "ui://axo/widget/{sha256}" && tpl.mimeType === MCP_APPS_MIME_TYPE));

  const html = "<!doctype html><main><h1>Throughput</h1><p>42 req/s</p></main>";
  const expectedSha = hex(bytesOf(html));
  const createdResp = await mcpRpc(h, person.headers, "tools/call", {
    name: "widget_create",
    arguments: { html, title: "Throughput", alt: "Live throughput summary", height: 420 },
  });
  const created = createdResp.result as {
    isError?: boolean;
    content: Array<Record<string, unknown>>;
    structuredContent: Record<string, unknown>;
    _meta?: { ui?: { resourceUri?: string } };
  };
  assert.notEqual(created.isError, true, JSON.stringify(created));
  assert.deepEqual(created._meta, { ui: { resourceUri: `ui://axo/widget/${expectedSha}` } });
  assert.equal(mcpAppToolMetaSchema.safeParse(created._meta?.ui).success, true);
  assert.equal(created.structuredContent.webview, 1);
  assert.equal(created.structuredContent.asset, `sha256:${expectedSha}`);
  assert.equal(created.structuredContent.sha256, expectedSha);
  assert.equal(created.structuredContent.title, "Throughput");
  assert.equal(created.structuredContent.alt, "Live throughput summary");
  assert.equal(created.structuredContent.height, 420);
  assert.equal(created.structuredContent.size, bytesOf(html).byteLength);
  assert.equal(created.structuredContent.mimeType, MCP_APPS_MIME_TYPE);
  assert.equal(created.structuredContent.uri, `axo://assets/${expectedSha}`);
  assert.equal(created.structuredContent.uiUri, `ui://axo/widget/${expectedSha}`);
  assert.equal(created.structuredContent.public, true);
  assert.ok(String(created.structuredContent.url).endsWith(`/w/${expectedSha}`));
  assert.ok(String(created.structuredContent.fetchUrl).endsWith(`/api/v1/account/assets/${expectedSha}`));
  assert.ok(String(created.structuredContent.publicFetchUrl).endsWith(`/api/public-widgets/${expectedSha}`));
  assert.equal(
    webviewDetailsSchema.safeParse({
      webview: created.structuredContent.webview,
      asset: created.structuredContent.asset,
      title: created.structuredContent.title,
      alt: created.structuredContent.alt,
      height: created.structuredContent.height,
      size: created.structuredContent.size,
    }).success,
    true,
  );
  const resourceLink = created.content.find((block) => block.type === "resource_link");
  assert.deepEqual(resourceLink, {
    type: "resource_link",
    uri: `ui://axo/widget/${expectedSha}`,
    name: "Throughput.html",
    title: "Throughput",
    description: "Live throughput summary",
    mimeType: MCP_APPS_MIME_TYPE,
  });

  // Deduplicates identical HTML to the same SHA-256.
  const dedupResp = await mcpRpc(h, person.headers, "tools/call", {
    name: "widget_create",
    arguments: { html },
  });
  const dedup = dedupResp.result as { isError?: boolean; structuredContent: Record<string, unknown> };
  assert.notEqual(dedup.isError, true);
  assert.equal(dedup.structuredContent.sha256, expectedSha);
  assert.equal(dedup.structuredContent.title, "Widget");
  assert.equal(dedup.structuredContent.alt, "Widget");
  assert.equal(dedup.structuredContent.height, WEBVIEW_LIMITS.defaultHeight);

  // Calling public:false for HTML that is already public must truthfully report public:true.
  const alreadyPubResp = await mcpRpc(h, person.headers, "tools/call", {
    name: "widget_create",
    arguments: { html, public: false },
  });
  const alreadyPub = alreadyPubResp.result as { isError?: boolean; structuredContent: Record<string, unknown>; content: Array<{ text?: string }> };
  assert.notEqual(alreadyPub.isError, true);
  assert.equal(alreadyPub.structuredContent.public, true);
  assert.ok(String(alreadyPub.structuredContent.publicFetchUrl).endsWith(`/api/public-widgets/${expectedSha}`));
  assert.match(alreadyPub.content[0]?.text ?? "", /already published publicly/);

  // Profile gating: widget_create is not exposed on /mcp/managed-agents.
  const scopedResp = await fetch(new URL("mcp/managed-agents", h.url), {
    method: "POST",
    headers: { ...person.headers, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "widget_create", arguments: { html } } }),
  });
  assert.equal(scopedResp.status, 200);
  const scopedJson = (await scopedResp.json()) as { error?: { code: number; message: string } };
  assert.equal(scopedJson.error?.code, -32602);
  assert.match(scopedJson.error?.message ?? "", /not exposed on \/mcp\/managed-agents/);

  // Served through MCP resources/list and resources/read.
  const listed = (await mcpRpc(h, person.headers, "resources/list")).result as {
    resources: Array<{ uri: string; mimeType: string }>;
  };
  assert.ok(listed.resources.some((r) => r.uri === `ui://axo/widget/${expectedSha}` && r.mimeType === MCP_APPS_MIME_TYPE));
  const readUi = (await mcpRpc(h, person.headers, "resources/read", { uri: `ui://axo/widget/${expectedSha}` })).result as {
    contents: Array<{ uri: string; mimeType: string; text: string; _meta?: { ui?: unknown } }>;
  };
  assert.equal(readUi.contents[0]?.mimeType, MCP_APPS_MIME_TYPE);
  assert.equal(readUi.contents[0]?.text, html);
  assert.ok(readUi.contents[0]?._meta?.ui);

  // Fetchable both authenticated (account asset) and unauthenticated (public widget).
  const accountFetch = await get(h, person.headers, expectedSha);
  assert.equal(accountFetch.status, 200);
  assert.equal(await accountFetch.text(), html);
  const publicFetch = await fetch(new URL(`api/public-widgets/${expectedSha}`, h.url));
  assert.equal(publicFetch.status, 200);
  assert.equal(publicFetch.headers.get("content-type"), "text/html; charset=utf-8");
  assert.match(publicFetch.headers.get("content-disposition") ?? "", /^attachment;/);
  assert.equal(await publicFetch.text(), html);
});

test("/mcp widget_create supports public:false and rejects invalid inputs and non-HTML hash conflicts", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const person = await signInNative(h);

  const privateHtml = "<section>Private dashboard</section>";
  const privateSha = hex(bytesOf(privateHtml));
  const privResp = await mcpRpc(h, person.headers, "tools/call", {
    name: "widget_create",
    arguments: { html: privateHtml, title: "Private", public: false },
  });
  const priv = privResp.result as { isError?: boolean; structuredContent: Record<string, unknown> };
  assert.notEqual(priv.isError, true);
  assert.equal(priv.structuredContent.public, false);
  assert.equal(priv.structuredContent.publicFetchUrl, undefined);
  assert.equal((await get(h, person.headers, privateSha)).status, 200);
  assert.equal((await fetch(new URL(`api/public-widgets/${privateSha}`, h.url))).status, 404);

  const cases: Array<{ label: string; args: Record<string, unknown> }> = [
    { label: "empty html", args: { html: "   " } },
    { label: "NUL byte", args: { html: "<p>\0</p>" } },
    { label: "oversized html", args: { html: "a".repeat(WEBVIEW_LIMITS.inlineBytes + 1) } },
    { label: "low height", args: { html: "<p>ok</p>", height: 79 } },
    { label: "high height", args: { html: "<p>ok</p>", height: 2001 } },
    { label: "non-integer height", args: { html: "<p>ok</p>", height: 120.5 } },
    { label: "blank title", args: { html: "<p>ok</p>", title: "  " } },
    { label: "overlong title", args: { html: "<p>ok</p>", title: "t".repeat(WEBVIEW_LIMITS.titleChars + 1) } },
    { label: "blank alt", args: { html: "<p>ok</p>", alt: "" } },
    { label: "non-boolean public", args: { html: "<p>ok</p>", public: "true" } },
    { label: "unknown argument", args: { html: "<p>ok</p>", extra: 1 } },
  ];
  for (const { label, args } of cases) {
    const resp = await mcpRpc(h, person.headers, "tools/call", { name: "widget_create", arguments: args });
    const res = resp.result as { isError?: boolean; structuredContent?: { error?: { code?: string } } };
    assert.equal(res.isError, true, `expected error for ${label}`);
    assert.equal(res.structuredContent?.error?.code, "invalidInput", `expected invalidInput for ${label}`);
  }

  // Non-HTML asset with identical bytes must fail cleanly with conflict rather than returning a broken ui:// URI.
  const collisionText = "<p>uploaded as plain text first</p>";
  const putResp = await put(h, person.headers, bytesOf(collisionText), { name: "note.txt", type: "text/plain" });
  assert.equal(putResp.status, 201);
  const conflictResp = await mcpRpc(h, person.headers, "tools/call", {
    name: "widget_create",
    arguments: { html: collisionText },
  });
  const conflict = conflictResp.result as { isError?: boolean; structuredContent?: { error?: { code?: string } } };
  assert.equal(conflict.isError, true);
  assert.equal(conflict.structuredContent?.error?.code, "conflict");
});
