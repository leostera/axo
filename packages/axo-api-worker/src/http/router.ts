import { Hono, type Context } from "hono";
import { registerPush, notificationRequest, notificationHistory } from "./push";
import { uuid } from "@axo/protocol";
import { BUILD } from "../build";
import { authExports } from "../auth/account-access";
import { completeLogin, currentAccount, exchangeLoginCode, logout, startLogin } from "../auth/login";
import { createHostPairing, redeemHostPairing } from "../auth/pairing";
import { revokeAccountHost, serveAccountHosts, serveAccountHTTPClient, upgradeAccountClient, upgradeHostClient, upgradeHostDaemon, upgradeHostPeers, upgradePeerHostClient } from "./account-hosts";
import { deleteAccountShare, serveAccountShares } from "./shares";
import { readShareVideo } from "../assets/share-videos";
import { readShareImage } from "../assets/share-images";
import { readWidget } from "../assets/widgets";
import { serveAccountAssets, serveHostAssets, type AssetRoute } from "./assets";
import { revokeHostCredential } from "./host-credential";
import { serveActivity, serveRetiredApps, type ActivityRoute } from "./activity";
import { completeMcpfsSignIn, serveMcpfs, startMcpfsSignIn, type McpfsRoute } from "./mcpfs";
import { receiveMcpfsWebhook, serveMcpWebhookReceiverWellKnown } from "../mcpfs/webhook";
import { serveCloudProviders } from "./cloud-providers";
import { serveProjectDefaults } from "./project-defaults";
import {
  exchangeOAuthToken,
  registerOAuthClient,
  serveOAuthAuthorize,
  serveOAuthAuthorizationServer,
  serveOAuthProtectedResource,
} from "../auth/mcp-oauth";
import {
  serveAccountManagedAgentsMcp,
  serveHostManagedAgentsMcp,
} from "./managed-agents-mcp";
import { revokeModelToken, serveModelTokens } from "./model-tokens";
import { createInferenceApp } from "./model-gateway";

type Api = { Bindings: Env };
const app = new Hono<Api>();
const inferenceApp = createInferenceApp();
const APP_ORIGIN = "https://axo.leostera.dev";
const CORS_METHODS = "GET, POST, PUT, DELETE, OPTIONS";
const CORS_HEADERS = "Content-Type, Authorization";
const HOST_MCP_PATH = /^\/api\/v1\/account\/hosts\/[^/]+\/mcp$/;

const corsMiddleware = async (context: Context<Api>, next: () => Promise<void>) => {
  // Per-host MCP uses OAuth/third-party CORS headers handled by serveHostManagedAgentsMcp.
  if (HOST_MCP_PATH.test(context.req.path)) {
    await next();
    return;
  }
  const origin = context.req.header("Origin");
  if (context.req.method === "OPTIONS") {
    if (origin !== APP_ORIGIN) return new Response(null, { status: 403 });
    const requestedMethod = context.req.header("Access-Control-Request-Method");
    if (!requestedMethod || !CORS_METHODS.split(", ").includes(requestedMethod))
      return new Response(null, { status: 405 });
    const requestedHeaders = context.req.header("Access-Control-Request-Headers");
    if (requestedHeaders && requestedHeaders.split(",").some((header) =>
      !CORS_HEADERS.toLowerCase().split(", ").includes(header.trim().toLowerCase()),
    )) return new Response(null, { status: 403 });
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": APP_ORIGIN,
        "Access-Control-Allow-Credentials": "true",
        "Access-Control-Allow-Methods": CORS_METHODS,
        "Access-Control-Allow-Headers": CORS_HEADERS,
        "Access-Control-Max-Age": "600",
        "Vary": "Origin, Access-Control-Request-Method, Access-Control-Request-Headers",
      },
    });
  }

  await next();
  if (origin !== APP_ORIGIN || context.res.status === 101) return;
  const response = context.res;
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", APP_ORIGIN);
  headers.set("Access-Control-Allow-Credentials", "true");
  const vary = new Set((headers.get("Vary") ?? "").split(",").map((value) => value.trim()).filter(Boolean));
  vary.add("Origin");
  headers.set("Vary", [...vary].join(", "));
  context.res = new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
};

app.use("/api/v1/*", corsMiddleware);

// What is live, for continuous delivery's check after a deploy (tools/cd). No account, no storage.
app.get("/api/health", () => Response.json({ ok: true, build: BUILD }, { headers: { "Cache-Control": "no-store" } }));

// OAuth 2.0 discovery & OAuth 2.1 endpoints for MCP clients (RFC 9728, RFC 8414, RFC 7591, PKCE).
app.all("/.well-known/oauth-protected-resource", context => serveOAuthProtectedResource(context.req.raw));
app.all("/.well-known/oauth-protected-resource/*", context => serveOAuthProtectedResource(context.req.raw));
app.all("/.well-known/oauth-authorization-server", context => serveOAuthAuthorizationServer(context.req.raw));
// SEP-3415 MCP Events webhook receiver discovery document (RFD0105).
app.all("/.well-known/mcp-webhook-receiver.json", context => serveMcpWebhookReceiverWellKnown(context.req.raw));
app.all("/oauth/register", context =>
  registerOAuthClient(
    context.req.raw,
    context.env,
    authExports((context.executionCtx as ExecutionContext).exports),
  ),
);
app.all("/oauth/authorize", context =>
  serveOAuthAuthorize(
    context.req.raw,
    context.env,
    authExports((context.executionCtx as ExecutionContext).exports),
  ),
);
app.all("/oauth/token", context =>
  exchangeOAuthToken(
    context.req.raw,
    context.env,
    authExports((context.executionCtx as ExecutionContext).exports),
  ),
);

// Account-wide Streamable HTTP MCP endpoint for the entire Axo fleet (managed-agents, sessions,
// resources/uploads, timers, terminals, and computer-use), plus optional focused profile endpoints.
app.all("/mcp", context =>
  serveAccountManagedAgentsMcp(
    context.req.raw,
    context.env,
    authExports((context.executionCtx as ExecutionContext).exports),
    context.executionCtx as ExecutionContext,
    "all",
  ),
);
app.all("/mcp/managed-agents", context =>
  serveAccountManagedAgentsMcp(
    context.req.raw,
    context.env,
    authExports((context.executionCtx as ExecutionContext).exports),
    context.executionCtx as ExecutionContext,
    "managed-agents",
  ),
);
app.all("/mcp/timers", context =>
  serveAccountManagedAgentsMcp(
    context.req.raw,
    context.env,
    authExports((context.executionCtx as ExecutionContext).exports),
    context.executionCtx as ExecutionContext,
    "timers",
  ),
);
app.all("/mcp/terminals", context =>
  serveAccountManagedAgentsMcp(
    context.req.raw,
    context.env,
    authExports((context.executionCtx as ExecutionContext).exports),
    context.executionCtx as ExecutionContext,
    "terminals",
  ),
);
app.all("/mcp/computer-use", context =>
  serveAccountManagedAgentsMcp(
    context.req.raw,
    context.env,
    authExports((context.executionCtx as ExecutionContext).exports),
    context.executionCtx as ExecutionContext,
    "computer-use",
  ),
);
app.all("/mcp/elicitations", context =>
  serveAccountManagedAgentsMcp(
    context.req.raw,
    context.env,
    authExports((context.executionCtx as ExecutionContext).exports),
    context.executionCtx as ExecutionContext,
    "elicitations",
  ),
);
app.all("/mcp/projects", context =>
  serveAccountManagedAgentsMcp(
    context.req.raw,
    context.env,
    authExports((context.executionCtx as ExecutionContext).exports),
    context.executionCtx as ExecutionContext,
    "projects",
  ),
);

app.all("/api/auth/cloudflare/start", context =>
  startLogin(
    context.req.raw,
    context.env,
    authExports((context.executionCtx as ExecutionContext).exports),
  ),
);

app.all("/api/auth/cloudflare/callback", context =>
  completeLogin(
    context.req.raw,
    context.env,
    authExports((context.executionCtx as ExecutionContext).exports),
  ),
);

app.all("/api/auth/token", context =>
  exchangeLoginCode(
    context.req.raw,
    context.env,
    authExports((context.executionCtx as ExecutionContext).exports),
  ),
);

app.all("/api/auth/me", context =>
  currentAccount(
    context.req.raw,
    context.env,
    authExports((context.executionCtx as ExecutionContext).exports),
  ),
);

app.all("/api/auth/logout", context =>
  logout(
    context.req.raw,
    context.env,
    authExports((context.executionCtx as ExecutionContext).exports),
  ),
);

app.all("/api/v1/account/notifications", context =>
  notificationHistory(context.req.raw, context.env, context.executionCtx as ExecutionContext),
);

app.all("/api/v1/account/push/request", context =>
  notificationRequest(context.req.raw, context.env, context.executionCtx as ExecutionContext),
);

app.all("/api/v1/account/push", context =>
  registerPush(context.req.raw, context.env, context.executionCtx as ExecutionContext),
);

app.all("/api/v1/account/host-pairings", context =>
  createHostPairing(
    context.req.raw,
    context.env,
    authExports((context.executionCtx as ExecutionContext).exports),
  ),
);

app.all("/api/v1/host-pairings/redeem", context =>
  redeemHostPairing(
    context.req.raw,
    context.env,
    authExports((context.executionCtx as ExecutionContext).exports),
  ),
);

app.all("/api/v1/account/client/http", context =>
  serveAccountHTTPClient(context.req.raw, context.env, authExports((context.executionCtx as ExecutionContext).exports), context.executionCtx as ExecutionContext),
);

app.all("/api/v1/account/hosts", context =>
  serveAccountHosts(
    context.req.raw,
    context.env,
    authExports((context.executionCtx as ExecutionContext).exports),
  ),
);

app.all("/api/v1/account/hosts/:host/revoke", context =>
  revokeAccountHost(
    context.req.raw,
    context.env,
    authExports((context.executionCtx as ExecutionContext).exports),
    context.req.param("host"),
  ),
);

app.all("/api/v1/account/shares", context =>
  serveAccountShares(context.req.raw, context.env, authExports((context.executionCtx as ExecutionContext).exports)),
);
app.all("/api/v1/account/shares/:share/delete", context =>
  deleteAccountShare(context.req.raw, context.env, authExports((context.executionCtx as ExecutionContext).exports), context.req.param("share")),
);

app.all("/api/v1/account/providers", context =>
  serveCloudProviders(context.req.raw, context.env, authExports(context.executionCtx.exports), { exports: context.executionCtx.exports }),
);

app.all("/api/v1/account/model-tokens", context =>
  serveModelTokens(
    context.req.raw,
    context.env,
    authExports((context.executionCtx as ExecutionContext).exports),
    { exports: (context.executionCtx as ExecutionContext).exports },
  ),
);

app.all("/api/v1/account/model-tokens/:id", context =>
  revokeModelToken(
    context.req.raw,
    context.env,
    authExports((context.executionCtx as ExecutionContext).exports),
    { exports: (context.executionCtx as ExecutionContext).exports },
    context.req.param("id"),
  ),
);

// OpenAI-compatible Cloud inference gateway mounted as an isolated sub-app (no cookie CORS, OpenAI JSON errors).
app.all("/inference", context =>
  inferenceApp.fetch(context.req.raw, context.env, context.executionCtx as ExecutionContext),
);
app.all("/inference/*", context =>
  inferenceApp.fetch(context.req.raw, context.env, context.executionCtx as ExecutionContext),
);

app.all("/api/v1/account/project-defaults", context =>
  serveProjectDefaults(context.req.raw, context.env, authExports((context.executionCtx as ExecutionContext).exports)),
);

// First-class account mcpfs integration (RFD0104): single connection + dedicated OAuth 2.1 flow.
const mcpfsRoute = (route: McpfsRoute) => (context: Context<Api>) =>
  serveMcpfs(
    context.req.raw,
    context.env,
    authExports((context.executionCtx as ExecutionContext).exports),
    context.executionCtx as ExecutionContext,
    route,
  );
app.get("/api/v1/account/mcpfs", mcpfsRoute("status"));
app.get("/api/v1/account/mcpfs/servers", mcpfsRoute("servers"));
app.get("/api/v1/account/mcpfs/tools/ui", mcpfsRoute("uiTools"));
app.all("/api/v1/account/mcpfs/tools/call", mcpfsRoute("toolCall"));
app.get("/api/v1/account/mcpfs/resources", mcpfsRoute("resources"));
app.get("/api/v1/account/mcpfs/resources/read", mcpfsRoute("resourceRead"));
app.post("/api/v1/account/mcpfs/connect", mcpfsRoute("connect"));
app.post("/api/v1/account/mcpfs/reconnect", mcpfsRoute("reconnect"));
app.post("/api/v1/account/mcpfs/sync", mcpfsRoute("sync"));
app.post("/api/v1/account/mcpfs/disconnect", mcpfsRoute("disconnect"));
app.all("/api/v1/account/mcpfs/oauth/start", context =>
  startMcpfsSignIn(
    context.req.raw,
    context.env,
    authExports((context.executionCtx as ExecutionContext).exports),
    context.executionCtx as ExecutionContext,
  ),
);
app.all("/api/v1/account/mcpfs/oauth/callback", context =>
  completeMcpfsSignIn(
    context.req.raw,
    context.env,
    authExports((context.executionCtx as ExecutionContext).exports),
    context.executionCtx as ExecutionContext,
  ),
);

// Public inbound signed webhook endpoint for mcpfs MCP Events (RFD0105).
app.all("/api/v1/webhooks/mcpfs/:accountId/:hookId", context =>
  receiveMcpfsWebhook(
    context.req.raw,
    context.executionCtx as ExecutionContext,
    context.req.param("accountId"),
    context.req.param("hookId"),
  ),
);

// Account call audit log & integrity verification (RFD0104), plus legacy /apps/log* aliases.
const activityRoute = (route: ActivityRoute) => (context: Context<Api>) =>
  serveActivity(
    context.req.raw,
    context.env,
    authExports((context.executionCtx as ExecutionContext).exports),
    context.executionCtx as ExecutionContext,
    route,
  );
app.get("/api/v1/account/activity", activityRoute("log"));
app.get("/api/v1/account/activity/integrity", activityRoute("integrity"));
app.get("/api/v1/account/apps/log", activityRoute("log"));
app.get("/api/v1/account/apps/log/integrity", activityRoute("integrity"));
// Graceful 410 Gone for retired legacy Axo Apps routes (e.g. un-updated iOS 108 clients).
const retiredAppsRoute = (context: Context<Api>) =>
  serveRetiredApps(
    context.req.raw,
    context.env,
    authExports((context.executionCtx as ExecutionContext).exports),
  );
app.all("/api/v1/account/apps", retiredAppsRoute);
app.all("/api/v1/account/apps/*", retiredAppsRoute);
// Assets (RFD0030): a person's, and a Mac's with its host credential.
const assetsRoute = (route: AssetRoute) => (context: Context<Api>) =>
  serveAccountAssets(
    context.req.raw,
    context.env,
    authExports((context.executionCtx as ExecutionContext).exports),
    context.executionCtx as ExecutionContext,
    route,
    context.req.param("hash"),
  );
app.all("/api/v1/account/assets", assetsRoute("list"));
app.all("/api/v1/account/assets/:hash", assetsRoute("asset"));
app.all("/api/v1/account/assets/:hash/delete", assetsRoute("delete"));
app.all("/api/v1/account/assets/:hash/uploads", assetsRoute("uploads"));
app.all("/api/v1/account/assets/:hash/uploads/*", assetsRoute("uploads"));
const hostAssetRoute = (route: "asset" | "widget" | "uploads") => (context: Context<Api>) =>
  serveHostAssets(
    context.req.raw,
    context.env,
    context.executionCtx as ExecutionContext,
    context.req.param("account")!,
    context.req.param("host")!,
    context.req.param("hash")!,
    route,
  );
app.all("/api/v1/accounts/:account/hosts/:host/assets/:hash", hostAssetRoute("asset"));
app.all("/api/v1/accounts/:account/hosts/:host/assets/:hash/publish-widget", hostAssetRoute("widget"));
app.all("/api/v1/accounts/:account/hosts/:host/assets/:hash/uploads", hostAssetRoute("uploads"));
app.all("/api/v1/accounts/:account/hosts/:host/assets/:hash/uploads/*", hostAssetRoute("uploads"));
app.all("/api/public-widgets/:hash", c => readWidget(c.req.raw, c.env, c.req.param("hash")));
app.all("/api/public-sessions/:id/videos/:hash", c => readShareVideo(c.req.raw, c.env, c.req.param("id"), c.req.param("hash")));
app.all("/api/public-sessions/:id/images/:hash", c => readShareImage(c.req.raw, c.env.PUBLIC_SESSIONS, c.req.param("id"), c.req.param("hash")));
app.all("/api/public-sessions/:id/widgets/:hash", c => readWidget(c.req.raw, c.env, c.req.param("hash"), c.req.param("id")));
// A Mac revokes a credential it stopped using, with that credential (RFD0074).
app.all("/api/v1/accounts/:account/hosts/:host/credential/revoke", context =>
  revokeHostCredential(
    context.req.raw,
    context.executionCtx as ExecutionContext,
    context.req.param("account"),
    context.req.param("host"),
  ),
);

app.all("/api/v1/account/client", context =>
  upgradeAccountClient(
    context.req.raw,
    context.env,
    authExports((context.executionCtx as ExecutionContext).exports),
    context.executionCtx as ExecutionContext,
  ),
);

app.all("/api/v1/account/hosts/:host/client", context =>
  upgradeHostClient(
    context.req.raw,
    context.env,
    authExports((context.executionCtx as ExecutionContext).exports),
    context.executionCtx as ExecutionContext,
    context.req.param("host"),
  ),
);

app.all("/api/v1/account/hosts/:host/mcp", context =>
  serveHostManagedAgentsMcp(
    context.req.raw,
    context.env,
    authExports((context.executionCtx as ExecutionContext).exports),
    context.executionCtx as ExecutionContext,
    context.req.param("host"),
  ),
);

app.all("/api/v1/accounts/:account/hosts/:host/peers", context =>
  upgradeHostPeers(
    context.req.raw,
    context.executionCtx as ExecutionContext,
    context.req.param("account"),
    context.req.param("host"),
  ),
);

app.all("/api/v1/accounts/:account/hosts/:host/peers/:target/client", context =>
  upgradePeerHostClient(
    context.req.raw,
    context.executionCtx as ExecutionContext,
    context.req.param("account"),
    context.req.param("host"),
    context.req.param("target"),
  ),
);

app.all("/api/v1/accounts/:account/hosts/:host/daemon", context =>
  upgradeHostDaemon(
    context.req.raw,
    context.executionCtx as ExecutionContext,
    context.req.param("account"),
    context.req.param("host"),
  ),
);

app.notFound(context => context.text("Not found", 404));
// Hono's default exception logger is deliberately replaced: no payload-bearing stack traces.
app.onError(() => new Response("Service unavailable", { status: 503, headers: { "Cache-Control": "private, no-store" } }));
export default app;
