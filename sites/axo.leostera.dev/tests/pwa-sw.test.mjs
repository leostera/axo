import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import vm from "node:vm";

const ORIGIN = "https://axo.example";
const PRECACHE = [
  "/",
  "/app",
  "/manifest.webmanifest",
  "/offline.html",
  "/favicon-192.png",
  "/assets/index-abc.js",
];
const VERSION = "1000-test";

function loadServiceWorker() {
  const template = readFileSync(resolve(import.meta.dirname, "../src/service-worker.js"), "utf8");
  const source = template
    .replace("__AXO_SW_VERSION__", JSON.stringify(VERSION))
    .replace("__AXO_SW_PRECACHE__", JSON.stringify(PRECACHE));

  const listeners = new Map();
  const fetchCalls = [];
  let skipWaitingCalls = 0;
  let claimCalls = 0;
  let failFetch = false;

  const responseFor = (url, body = `<html>${url}</html>`, contentType = "text/html; charset=utf-8") => {
    const headers = new Headers({ "content-type": contentType });
    return {
      ok: true,
      status: 200,
      type: "basic",
      headers,
      body,
      clone() {
        return responseFor(url, body, contentType);
      },
    };
  };

  const stores = new Map();
  const keyOf = (request) => typeof request === "string" ? new URL(request, ORIGIN).href : request.url;
  const cacheFor = (name) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const entries = stores.get(name);
    return {
      async match(request) {
        return entries.get(keyOf(request));
      },
      async put(request, response) {
        entries.set(keyOf(request), response);
      },
      async addAll(urls) {
        for (const url of urls) {
          const absolute = new URL(url, ORIGIN).href;
          const response = await fetchImpl(absolute);
          entries.set(absolute, response);
        }
      },
    };
  };
  const caches = {
    async open(name) {
      return cacheFor(name);
    },
    async keys() {
      return [...stores.keys()];
    },
    async delete(name) {
      return stores.delete(name);
    },
    async match(request) {
      const key = keyOf(request);
      for (const entries of stores.values()) {
        if (entries.has(key)) return entries.get(key);
      }
      return undefined;
    },
  };
  const fetchImpl = async (input) => {
    const url = typeof input === "string" ? input : input.url;
    fetchCalls.push(url);
    if (failFetch) throw new TypeError("offline");
    if (url.endsWith(".js")) return responseFor(url, "console.log(1)", "text/javascript; charset=utf-8");
    if (url.endsWith(".webmanifest")) return responseFor(url, "{}", "application/manifest+json");
    if (url.endsWith(".png")) return responseFor(url, "png", "image/png");
    if (url.endsWith("/offline.html")) return responseFor(url, "<h1>You’re offline</h1>", "text/html; charset=utf-8");
    return responseFor(url);
  };

  const self = {
    location: { origin: ORIGIN },
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(listener);
    },
    async skipWaiting() {
      skipWaitingCalls += 1;
    },
    clients: {
      async claim() {
        claimCalls += 1;
      },
    },
  };

  const context = vm.createContext({
    self,
    caches,
    fetch: fetchImpl,
    URL,
    Headers,
    Set,
    Map,
    Promise,
    Response: class FakeResponse {
      constructor(body, init = {}) {
        this.body = body;
        this.status = init.status ?? 200;
        this.headers = new Headers(init.headers ?? {});
        this.ok = this.status >= 200 && this.status < 300;
        this.type = "basic";
      }
      clone() {
        return new FakeResponse(this.body, { status: this.status, headers: Object.fromEntries(this.headers.entries()) });
      }
    },
  });
  vm.runInContext(source, context, { filename: "sw.js" });

  const dispatchLifecycle = async (type) => {
    const waits = [];
    for (const listener of listeners.get(type) ?? []) {
      listener({ waitUntil(promise) { waits.push(promise); } });
    }
    await Promise.all(waits);
  };

  const dispatchMessage = (data) => {
    for (const listener of listeners.get("message") ?? []) listener({ data });
  };

  const request = (url, { method = "GET", mode = "cors", headers = {} } = {}) => ({
    url: new URL(url, ORIGIN).href,
    method,
    mode,
    headers: new Headers(headers),
  });

  const dispatchFetch = async (req) => {
    let responded = null;
    for (const listener of listeners.get("fetch") ?? []) {
      listener({
        request: req,
        respondWith(promise) {
          responded = promise;
        },
      });
    }
    return responded ? await responded : null;
  };

  return {
    dispatchLifecycle,
    dispatchMessage,
    dispatchFetch,
    request,
    stores,
    fetchCalls,
    skipWaitingCalls: () => skipWaitingCalls,
    claimCalls: () => claimCalls,
    setOffline(value) { failFetch = value; },
    put: async (cacheName, url, response) => {
      const cache = await caches.open(cacheName);
      await cache.put(url, response);
    },
    responseFor,
  };
}

test("install precaches the app shell and skips waiting; activate keeps one previous cache and claims clients", async () => {
  const sw = loadServiceWorker();
  await sw.dispatchLifecycle("install");
  const cache = sw.stores.get(`axo-shell-${VERSION}`);
  assert.ok(cache);
  for (const url of PRECACHE) {
    assert.ok(cache.has(new URL(url, ORIGIN).href), `precached ${url}`);
  }
  assert.equal(sw.skipWaitingCalls(), 1);

  sw.stores.set("axo-shell-0900-old", new Map());
  sw.stores.set("axo-shell-0950-previous", new Map());
  sw.stores.set("axo-shell-dev", new Map());
  await sw.dispatchLifecycle("activate");
  assert.deepEqual([...sw.stores.keys()].sort(), ["axo-shell-0950-previous", `axo-shell-${VERSION}`]);
  assert.equal(sw.claimCalls(), 1);

  sw.dispatchMessage({ type: "SKIP_WAITING" });
  assert.equal(sw.skipWaitingCalls(), 2);
});

test("fetch never intercepts APIs, inference, auth/streaming, shares, CDN, non-GET, or cross-origin requests", async () => {
  const sw = loadServiceWorker();
  const bypassed = [
    sw.request("/api/health"),
    sw.request("/api/v1/account/hosts"),
    sw.request("/api/auth/me"),
    sw.request("/inference/v1/models"),
    sw.request("/inference/providers/openai/v1/chat/completions"),
    sw.request("/mcp"),
    sw.request("/oauth/authorize"),
    sw.request("/.well-known/oauth-protected-resource"),
    sw.request("/cdn/axo-0.133.zip"),
    sw.request("/install?code=ABCD-EFGH"),
    sw.request("/s/AAAAAAAAAAAAAAAAAAAAAA/chat"),
    sw.request("/w/abc123"),
    sw.request("/app", { method: "POST" }),
    sw.request("https://other.example/app"),
    sw.request("/assets/index-abc.js", { headers: { range: "bytes=0-10" } }),
    sw.request("/app", { headers: { accept: "text/event-stream" } }),
  ];
  for (const req of bypassed) {
    const response = await sw.dispatchFetch(req);
    assert.equal(response, null, `${req.method} ${req.url}`);
  }
  assert.equal(sw.fetchCalls.length, 0);
});

test("hashed assets and precached static files are cache-first, with previous-generation fallback", async () => {
  const sw = loadServiceWorker();
  const first = await sw.dispatchFetch(sw.request("/assets/index-abc.js"));
  assert.equal(first.status, 200);
  assert.equal(sw.fetchCalls.filter((url) => url.endsWith("/assets/index-abc.js")).length, 1);
  const second = await sw.dispatchFetch(sw.request("/assets/index-abc.js"));
  assert.equal(second.status, 200);
  assert.equal(sw.fetchCalls.filter((url) => url.endsWith("/assets/index-abc.js")).length, 1, "served from cache");

  // A tab from the previous build can still load its old hashed chunk from the previous cache.
  await sw.put("axo-shell-0950-previous", "/assets/old-chunk.js", sw.responseFor("/assets/old-chunk.js", "old", "text/javascript"));
  const old = await sw.dispatchFetch(sw.request("/assets/old-chunk.js"));
  assert.equal(old.status, 200);
  assert.equal(sw.fetchCalls.some((url) => url.endsWith("/assets/old-chunk.js")), false);

  await sw.put(`axo-shell-${VERSION}`, "/manifest.webmanifest", sw.responseFor("/manifest.webmanifest", "{}", "application/manifest+json"));
  const manifest = await sw.dispatchFetch(sw.request("/manifest.webmanifest"));
  assert.equal(manifest.status, 200);
  assert.equal(sw.fetchCalls.some((url) => url.endsWith("/manifest.webmanifest")), false, "precached manifest is cache-first");
});

test("navigation is network-first and falls back to the cached shell, offline page, or inline page", async () => {
  const sw = loadServiceWorker();
  const online = await sw.dispatchFetch(sw.request("/app", { mode: "navigate" }));
  assert.equal(online.status, 200);
  assert.match(online.body, /\/app/);
  assert.ok(sw.stores.get(`axo-shell-${VERSION}`).has(new URL("/app", ORIGIN).href), "network HTML refreshes the shell cache");

  sw.setOffline(true);
  const offlineShell = await sw.dispatchFetch(sw.request("/app/assistant", { mode: "navigate" }));
  assert.equal(offlineShell.status, 200);
  assert.match(offlineShell.body, /\/app/);

  // With only the offline page cached, navigation falls back to it.
  const sw2 = loadServiceWorker();
  await sw2.put(`axo-shell-${VERSION}`, "/offline.html", sw2.responseFor("/offline.html", "<h1>You’re offline</h1>"));
  sw2.setOffline(true);
  const offlinePage = await sw2.dispatchFetch(sw2.request("/app", { mode: "navigate" }));
  assert.match(offlinePage.body, /You’re offline/);

  // With nothing cached, the worker returns its own inline offline response.
  const sw3 = loadServiceWorker();
  sw3.setOffline(true);
  const inline = await sw3.dispatchFetch(sw3.request("/app", { mode: "navigate" }));
  assert.equal(inline.status, 503);
  assert.match(inline.body, /You’re offline/);
});
