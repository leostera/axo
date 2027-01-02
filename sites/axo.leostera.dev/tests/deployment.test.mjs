import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { once } from "node:events";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { test } from "node:test";

const siteRoot = resolve(import.meta.dirname, "..");
// `cf dev` runs `npx vite`; this runs the site's Vite itself, however node_modules is laid out
// (pnpm's, or Bazel's), so no npx goes looking for one.
const vite = resolve(dirname(createRequire(import.meta.url).resolve("vite/package.json")), "bin/vite.js");

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  await new Promise((resolveClose, rejectClose) =>
    server.close((error) => error ? rejectClose(error) : resolveClose()),
  );
  return address.port;
}

async function waitForWorker(url, child, output) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`vite exited early (${child.exitCode})\n${output()}`);
    try {
      // Any Worker answer means it is up; unconfigured sign-in answers 503 with JSON.
      const response = await fetch(`${url}/api/auth/me`);
      if (response.headers.get("Content-Type")?.startsWith("application/json")) return;
    } catch {
      // The Worker runtime is still starting.
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 250));
  }
  throw new Error(`Timed out waiting for vite\n${output()}`);
}

async function stop(child) {
  if (child.exitCode !== null) return;
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    child.kill("SIGTERM");
  }
  await Promise.race([
    once(child, "exit"),
    new Promise((resolveDelay) => setTimeout(resolveDelay, 5_000)),
  ]);
}

test("single site serves landing/app assets and keeps account APIs fail-closed", {
  timeout: 45_000,
}, async (t) => {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  let logs = "";
  const child = spawn(process.execPath, [vite], {
    cwd: siteRoot,
    detached: true,
    // A developer's own .env must not decide what this test sees: sign-in starts unconfigured.
    env: { ...process.env, PORT: String(port), OAUTH_CLIENT_ID: "", OAUTH_CLIENT_SECRET: "", SESSION_SECRET: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.setEncoding("utf8").on("data", (chunk) => { logs += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { logs += chunk; });
  t.after(() => stop(child));

  await waitForWorker(url, child, () => logs);
  for (const path of ["/", "/app"]) {
    const response = await fetch(`${url}${path}`);
    assert.equal(response.status, 200, path);
    const html = await response.text();
    assert.match(html, /axo — your agentic experience olotl/);
    assert.match(html, /<link rel="manifest" href="\/manifest\.webmanifest" \/>/);
    assert.match(html, /<meta name="theme-color" content="#ffffff"/);
    assert.match(html, /<meta name="apple-mobile-web-app-capable" content="yes" \/>/);
    assert.match(html, /<meta name="apple-mobile-web-app-status-bar-style" content="default" \/>/);
    assert.match(html, /<link rel="apple-touch-icon" sizes="180x180" href="\/apple-touch-icon\.png" \/>/);
  }

  // PWA manifest: correct content type, revalidation headers, and installable fields.
  const manifestResponse = await fetch(`${url}/manifest.webmanifest`);
  assert.equal(manifestResponse.status, 200);
  assert.match(manifestResponse.headers.get("Content-Type") ?? "", /^application\/manifest\+json/);
  assert.equal(manifestResponse.headers.get("Cache-Control"), "no-cache");
  assert.equal(manifestResponse.headers.get("X-Content-Type-Options"), "nosniff");
  const manifest = await manifestResponse.json();
  assert.equal(manifest.name, "Axo");
  assert.equal(manifest.short_name, "Axo");
  assert.equal(manifest.start_url, "/app");
  assert.equal(manifest.scope, "/");
  assert.equal(manifest.display, "standalone");
  assert.match(manifest.description, /Axo/);
  assert.match(manifest.background_color, /^#[0-9a-f]{6}$/i);
  assert.match(manifest.theme_color, /^#[0-9a-f]{6}$/i);
  for (const size of ["192x192", "512x512"]) {
    for (const purpose of ["any", "maskable"]) {
      assert.ok(manifest.icons.some((icon) => icon.sizes === size && icon.type === "image/png" && (icon.purpose ?? "any").split(/\s+/).includes(purpose)), `${size} ${purpose}`);
    }
  }
  for (const icon of manifest.icons) {
    const response = await fetch(`${url}${icon.src}`);
    assert.equal(response.status, 200, icon.src);
    assert.match(response.headers.get("Content-Type") ?? "", /^image\/png/i, icon.src);
    assert.ok((await response.arrayBuffer()).byteLength > 1000, icon.src);
  }
  for (const path of ["/favicon-32.png", "/favicon-192.png", "/apple-touch-icon.png"]) {
    const response = await fetch(`${url}${path}`);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get("Content-Type") ?? "", /^image\/png/i, path);
    await response.arrayBuffer();
  }

  // Service worker and offline fallback are served at the origin root with explicit headers.
  const swResponse = await fetch(`${url}/sw.js`);
  assert.equal(swResponse.status, 200);
  assert.match(swResponse.headers.get("Content-Type") ?? "", /^(?:text|application)\/javascript/i);
  assert.equal(swResponse.headers.get("Cache-Control"), "no-cache");
  assert.equal(swResponse.headers.get("Service-Worker-Allowed"), "/");
  const sw = await swResponse.text();
  assert.match(sw, /self\.addEventListener\("install"/);
  assert.doesNotMatch(sw, /__AXO_SW_/);
  assert.ok(sw.includes("/manifest.webmanifest"));
  assert.ok(sw.includes("/offline.html"));
  const offline = await fetch(`${url}/offline.html`);
  assert.equal(offline.status, 200);
  assert.match(offline.headers.get("Content-Type") ?? "", /^text\/html/i);
  assert.match(await offline.text(), /You’re offline/);

  const health = await fetch(`${url}/api/health`);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).ok, true);

  // Without an OAuth client and a session secret, sign-in fails closed.
  const session = await fetch(`${url}/api/auth/me`);
  assert.equal(session.status, 503);
  assert.equal(session.headers.get("Cache-Control"), "private, no-store");
  assert.deepEqual(await session.json(), { error: "Sign-in is unavailable" });

  const accountHosts = await fetch(`${url}/api/v1/account/hosts`);
  assert.equal(accountHosts.status, 503);
  assert.deepEqual(await accountHosts.json(), { error: "Sign-in is unavailable" });
  // An mcpfs OAuth start reaches the Worker, which refuses a browser that is not signed in.
  const mcpfsSignIn = await fetch(`${url}/api/v1/account/mcpfs/oauth/start?flow=00000000-0000-4000-8000-000000000000`);
  assert.equal(mcpfsSignIn.status, 401);
  assert.doesNotMatch(await mcpfsSignIn.text(), /not enabled yet/);
  // An inbound mcpfs Events webhook reaches the Worker (anti-oracle 410 or 503 JSON when unconfigured, never the site 503 stub).
  const mcpfsWebhook = await fetch(`${url}/api/v1/webhooks/mcpfs/00000000-0000-4000-8000-000000000000/test_hook_id_1234567890`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(mcpfsWebhook.status, 410);
  assert.doesNotMatch(await mcpfsWebhook.text(), /not enabled yet/);
  // SEP-3415 webhook receiver discovery document reaches the Worker as public cacheable JSON.
  const receiverDiscovery = await fetch(`${url}/.well-known/mcp-webhook-receiver.json`);
  assert.equal(receiverDiscovery.status, 200);
  assert.match(receiverDiscovery.headers.get("Content-Type") ?? "", /^application\/json/i);
  assert.deepEqual(await receiverDiscovery.json(), { receivers: ["/api/v1/webhooks/mcpfs/"] });
  const unknownApi = await fetch(`${url}/api/v1/hosts`);
  assert.equal(unknownApi.status, 404);
  assert.match(unknownApi.headers.get("Content-Type") ?? "", /^application\/json/i);
  assert.deepEqual(await unknownApi.json(), { error: "Not found" });

  // Cloud inference gateway routes reach the Worker and return OpenAI JSON envelopes (never SPA HTML).
  const inferenceModels = await fetch(`${url}/inference/v1/models`);
  assert.equal(inferenceModels.status, 401);
  assert.match(inferenceModels.headers.get("Content-Type") ?? "", /^application\/json/i);
  assert.equal((await inferenceModels.json()).error.code, "invalid_api_key");

  const pinnedModels = await fetch(`${url}/inference/providers/openai/v1/models`);
  assert.equal(pinnedModels.status, 401);
  assert.match(pinnedModels.headers.get("Content-Type") ?? "", /^application\/json/i);
  assert.equal((await pinnedModels.json()).error.code, "invalid_api_key");

  for (const path of ["/inference", "/inference/unknown", "/inference/providers/openai/unknown"]) {
    const missing = await fetch(`${url}${path}`);
    assert.equal(missing.status, 404, path);
    assert.match(missing.headers.get("Content-Type") ?? "", /^application\/json/i);
    assert.equal((await missing.json()).error.code, "not_found");
  }

  // A missing share is still the app's page, which says so, but with a 404; its transcript is just a 404.
  const sharePage = await fetch(`${url}/s/AAAAAAAAAAAAAAAAAAAAAA/shared-chat`);
  assert.equal(sharePage.status, 404);
  assert.match(await sharePage.text(), /axo — your agentic experience olotl/);
  const shareTranscript = await fetch(`${url}/s/AAAAAAAAAAAAAAAAAAAAAA/shared-chat.jsonl`);
  assert.equal(shareTranscript.status, 404);
  await shareTranscript.body?.cancel();

  const missingShare = await fetch(`${url}/api/public-sessions/AAAAAAAAAAAAAAAAAAAAAA`);
  assert.equal(missingShare.status, 404);
  const invalidShare = await fetch(`${url}/api/public-sessions/not-a-share-id`);
  assert.equal(invalidShare.status, 404);
  // Video reads go to the public handler even without a configured account API.
  const clip = `${url}/api/public-sessions/AAAAAAAAAAAAAAAAAAAAAA/videos/${"0".repeat(64)}`;
  for (const method of ["GET", "HEAD"]) {
    const missing = await fetch(clip, { method, headers: { Range: "bytes=0-3" } });
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get("Cache-Control"), "no-store");
    assert.equal(await missing.text(), "");
  }

  // `curl … /install | sh` gets a script that downloads this origin's Mac app.
  const install = await fetch(`${url}/install`);
  assert.equal(install.status, 200);
  assert.match(install.headers.get("Content-Type"), /^text\/x-shellscript/);
  const script = await install.text();
  assert.match(script, /^#!\/bin\/sh\n/);
  assert.ok(script.includes(`AXO_ORIGIN='${url}'`));
  assert.ok(script.includes("AXO_PAIRING_CODE=''"));
  assert.equal(spawnSync("sh", ["-n"], { input: script }).status, 0, "the install script parses");

  const pairing = await fetch(`${url}/install?code=abcd-2345`);
  assert.equal(pairing.status, 200);
  assert.ok((await pairing.text()).includes("AXO_PAIRING_CODE='ABCD-2345'"));
  // Anything else is refused, still as a script, so `| sh` prints why.
  for (const code of ["ABCD-EFGI", "ABCD-EFG", "'; rm -rf ~; '"]) {
    const refused = await fetch(`${url}/install?code=${encodeURIComponent(code)}`);
    assert.equal(refused.status, 400, code);
    assert.match(await refused.text(), /should look like ABCD-EFGH/);
  }

  // The local bucket has no build uploaded.
  for (const path of ["/cdn/Axo.app", "/cdn/Axo.app.zip"]) {
    const app = await fetch(`${url}${path}`);
    assert.equal(app.status, 404, path);
    await app.body?.cancel();
  }
});
