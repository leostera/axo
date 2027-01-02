import api, { liveSnapshot } from "@axo/api-worker";
import { installScriptResponse, linuxInstallScriptResponse, macAppManifestResponse, macAppResponse, latestReleaseResponse, releaseArtifactResponse } from "./install.ts";
import { checksumsResponse, downloadsResponse } from "./downloads.ts";
import { readStoredSnapshot, servableShare, sharePageHtml, shareRoute, transcriptResponse, type ShareRoute } from "./share-page.ts";
import { SERVICE_WORKER_TEMPLATE } from "./service-worker.ts";

export {
  AxoAccountDirectory,
  AxoAssetCache,
  AxoAssetsDO,
  AxoClientDO,
  AxoHostDO,
  AxoIdentityIndex,
  AxoPairingIndex,
  AxoPairingRateLimit,
  AxoPushRegistry,
  AxoSessionDO,
} from "@axo/api-worker";

type WorkerEnvironment = Env & {
  ASSETS: Fetcher | undefined;
};

const SHARE_ID = /^[A-Za-z0-9_-]{22}$/;
const SHARE_CACHE_CONTROL = "no-store";

async function publicSessionSnapshot(request: Request, env: WorkerEnvironment): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  const match = /^\/api\/public-sessions\/([^/]+)$/.exec(pathname);
  if (!match) return null;
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
  }
  const id = match[1];
  if (!SHARE_ID.test(id)) return new Response("Not found", { status: 404 });

  const snapshot = await liveSnapshot(env.PUBLIC_SESSIONS, id);
  if (!snapshot || !servableShare(snapshot)) return new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": SHARE_CACHE_CONTROL,
    "X-Content-Type-Options": "nosniff",
    "Access-Control-Allow-Origin": "*",
  });
  return new Response(request.method === "HEAD" ? null : snapshot.body, { headers });
}

/**
 * A share's page, with its snapshot inlined, or its ATXF transcript. A share that is missing (or
 * that this version can't read) gets the app's page with a 404, which says so.
 */
async function sharePage(request: Request, env: WorkerEnvironment, route: ShareRoute): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
  }
  const snapshot = await readStoredSnapshot(await liveSnapshot(env.PUBLIC_SESSIONS, route.shareId));
  if (route.kind === "transcript") {
    return snapshot
      ? transcriptResponse(route.shareId, snapshot, request.method)
      : new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });
  }
  const url = new URL(request.url);
  // Under `cf dev` Vite serves the page itself and there is no ASSETS binding to ask.
  const index = env.ASSETS ? await env.ASSETS.fetch(new Request(new URL("/", url))) : await fetch(new URL("/", url));
  if (!snapshot) {
    return new Response(index.body, { status: 404, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
  }
  if (!index.ok) return new Response("The page is unavailable", { status: 502, headers: { "Cache-Control": "no-store" } });
  const html = sharePageHtml(await index.text(), url.origin, route.shareId, snapshot);
  return new Response(request.method === "HEAD" ? null : html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": SHARE_CACHE_CONTROL,
      "X-Content-Type-Options": "nosniff",
      "Link": `<${url.origin}${url.pathname.replace(/\/$/, "")}.jsonl>; rel="alternate"; type="application/jsonl"`,
    },
  });
}

const AUTH_PATH = "/api/auth";
const DEV_SW_PRECACHE = [
  "/",
  "/app",
  "/manifest.webmanifest",
  "/offline.html",
  "/favicon-32.png",
  "/favicon-192.png",
  "/apple-touch-icon.png",
  "/icon-512.png",
  "/icon-maskable-192.png",
  "/icon-maskable-512.png",
];

/** PWA metadata and the service worker need explicit content types and revalidation headers. */
async function pwaAsset(request: Request, env: WorkerEnvironment, pathname: string): Promise<Response> {
  const response = await env.ASSETS!.fetch(request);
  const headers = new Headers(response.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Cache-Control", "no-cache");
  if (pathname === "/manifest.webmanifest") {
    headers.set("Content-Type", "application/manifest+json; charset=utf-8");
    return new Response(request.method === "HEAD" ? null : response.body, { status: response.status, headers });
  }
  headers.set("Content-Type", "text/javascript; charset=utf-8");
  headers.set("Service-Worker-Allowed", "/");
  if (!response.ok || /^text\/html/i.test(response.headers.get("content-type") ?? "")) {
    // Under `cf dev` the build plugin has not emitted sw.js; serve the template with the static shell.
    // In production a missing sw.js is a build regression: fail loudly rather than serving a stale worker.
    const dev = (import.meta as ImportMeta & { env?: { DEV?: boolean } }).env?.DEV === true;
    if (!dev) {
      return new Response(request.method === "HEAD" ? null : "Not found", {
        status: 404,
        headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
      });
    }
    const source = SERVICE_WORKER_TEMPLATE
      .replace("__AXO_SW_VERSION__", JSON.stringify("dev"))
      .replace("__AXO_SW_PRECACHE__", JSON.stringify(DEV_SW_PRECACHE));
    return new Response(request.method === "HEAD" ? null : source, { status: 200, headers });
  }
  return new Response(request.method === "HEAD" ? null : response.body, { status: response.status, headers });
}

function apiNotFound(): Response {
  return new Response(JSON.stringify({ error: "Not found" }), {
    status: 404,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export default {
  async fetch(request: Request, env: WorkerEnvironment, executionContext: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/install") return installScriptResponse(request);
    if (pathname === "/install/linux") return linuxInstallScriptResponse(request);
    if (pathname === "/sw.js" || pathname === "/manifest.webmanifest") return await pwaAsset(request, env, pathname);
    if (pathname === "/api/downloads") return await downloadsResponse(request, env.CDN);
    if (pathname === "/cdn/SHA256SUMS.txt") return await checksumsResponse(request, env.CDN);
    if (pathname === "/cdn/Axo.app" || pathname === "/cdn/Axo.app.zip")
      return await macAppResponse(request, env.CDN);
    if (pathname === "/cdn/Axo.app.json") return await macAppManifestResponse(request, env.CDN);
    if (pathname === "/cdn/latest.json") return await latestReleaseResponse(request, env.CDN);
    if (pathname.startsWith("/cdn/")) return await releaseArtifactResponse(request, env.CDN, pathname.slice("/cdn/".length));
    const share = shareRoute(pathname);
    if (share) return await sharePage(request, env, share);
    if (pathname.startsWith("/api/public-widgets/") || /^\/api\/public-sessions\/[^/]+\/(?:widgets|images|videos)\//.test(pathname))
      return await api.fetch(request, env, executionContext);
    if (pathname.startsWith("/api/public-sessions/")) {
      return await publicSessionSnapshot(request, env) ?? apiNotFound();
    }
    if (pathname === "/api/health" || pathname === AUTH_PATH || pathname.startsWith(`${AUTH_PATH}/`) ||
        pathname.startsWith("/api/v1/account/") ||
        pathname.startsWith("/api/v1/accounts/") ||
        // Signed inbound MCP Events webhooks from mcpfs (RFD0105).
        pathname.startsWith("/api/v1/webhooks/mcpfs/") ||
        // OpenAI-compatible Cloud inference gateway (/inference/v1/* & /inference/providers/:provider/v1/*).
        pathname === "/inference" ||
        pathname.startsWith("/inference/") ||
        // Account-wide MCP mount point + profile endpoints + OAuth 2.1 discovery (RFD0101).
        pathname === "/mcp" ||
        pathname.startsWith("/mcp/") ||
        pathname.startsWith("/oauth/") ||
        pathname === "/.well-known/oauth-protected-resource" ||
        pathname.startsWith("/.well-known/oauth-protected-resource/") ||
        pathname === "/.well-known/oauth-authorization-server" ||
        pathname === "/.well-known/mcp-webhook-receiver.json" ||
        pathname === "/api/v1/host-pairings/redeem")
      return await api.fetch(request, env, executionContext);
    if (pathname === "/api" || pathname.startsWith("/api/"))
      return apiNotFound();
    return await env.ASSETS!.fetch(request);
  },
};
