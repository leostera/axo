/* Axo web service worker template. Generated at build time by sites/axo.leostera.dev/vite.config.ts. */
export const SERVICE_WORKER_TEMPLATE = `/* Axo web service worker. Generated at build time from sites/axo.leostera.dev/src/service-worker.ts. */
const SW_VERSION = __AXO_SW_VERSION__;
const CACHE_PREFIX = "axo-shell-";
const CACHE_NAME = \`\${CACHE_PREFIX}\${SW_VERSION}\`;
const PRECACHE_URLS = __AXO_SW_PRECACHE__;
const OFFLINE_URL = "/offline.html";
const PRECACHE_PATHS = new Set(PRECACHE_URLS.map((url) => new URL(url, self.location.origin).pathname));

/** Private, dynamic, streaming, or large artifact requests never enter the cache. */
function bypass(pathname, request) {
  if (pathname === "/api" || pathname.startsWith("/api/")) return true;
  if (pathname === "/inference" || pathname.startsWith("/inference/")) return true;
  if (pathname === "/mcp" || pathname.startsWith("/mcp/")) return true;
  if (pathname.startsWith("/oauth/")) return true;
  if (pathname.startsWith("/.well-known/")) return true;
  if (pathname.startsWith("/cdn/")) return true;
  if (pathname === "/install" || pathname.startsWith("/install/")) return true;
  if (pathname.startsWith("/s/")) return true;
  if (pathname.startsWith("/w/")) return true;
  if (request.headers.get("range")) return true;
  const accept = request.headers.get("accept") || "";
  if (accept.includes("text/event-stream")) return true;
  return false;
}

async function cacheFirst(request, cache) {
  const hit = await cache.match(request);
  if (hit) return hit;
  // Fall back to older caches so a tab still running a previous build can fetch its hashed chunks.
  const older = await caches.match(request);
  if (older) return older;
  const response = await fetch(request);
  if (response && response.ok && response.type === "basic") {
    cache.put(request, response.clone()).catch(() => {});
  }
  return response;
}

async function handleNavigation(request) {
  try {
    const response = await fetch(request);
    if (response && response.ok && /text\\/html/i.test(response.headers.get("content-type") || "")) {
      const url = new URL(request.url);
      const shell = url.pathname === "/" ? "/" : "/app";
      const cache = await caches.open(CACHE_NAME);
      cache.put(shell, response.clone()).catch(() => {});
    }
    return response;
  } catch {
    const cache = await caches.open(CACHE_NAME);
    const shell = await cache.match("/app") || await cache.match("/");
    if (shell) return shell;
    const offline = await cache.match(OFFLINE_URL);
    if (offline) return offline;
    return new Response(
      "<!doctype html><meta charset=\\"utf-8\\"><title>Axo — Offline</title><body style=\\"font:16px system-ui;padding:3rem;text-align:center\\"><h1>You’re offline</h1><p>Reconnect to reach Axo.</p><button onclick=\\"location.reload()\\">Try again</button></body>",
      { status: 503, headers: { "Content-Type": "text/html; charset=utf-8" } },
    );
  }
}

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await cache.addAll(PRECACHE_URLS);
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keys = (await caches.keys()).filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME);
    // Keep one previous generation so open tabs from the previous build can still load their
    // hashed chunks; remove every older generation on activation. Generation names start with a
    // numeric build timestamp; non-numeric (dev) caches are never preferred as the previous build.
    const generation = (key) => {
      const match = /^axo-shell-(\\d+)-/.exec(key);
      return match ? Number(match[1]) : -1;
    };
    const previous = keys
      .filter((key) => generation(key) >= 0)
      .sort((a, b) => generation(a) - generation(b))
      .at(-1);
    for (const key of keys) {
      if (key !== previous) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

self.addEventListener("message", (event) => {
  if (event.data?.type === "SKIP_WAITING") void self.skipWaiting();
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (bypass(url.pathname, request)) return;
  if (request.mode === "navigate") {
    event.respondWith(handleNavigation(request));
    return;
  }
  if (url.pathname.startsWith("/assets/")) {
    event.respondWith(caches.open(CACHE_NAME).then((cache) => cacheFirst(request, cache)));
    return;
  }
  if (PRECACHE_PATHS.has(url.pathname)) {
    event.respondWith(caches.open(CACHE_NAME).then((cache) => cacheFirst(request, cache)));
  }
});
`;
