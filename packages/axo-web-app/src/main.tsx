import React from "react";
import { createRoot } from "react-dom/client";
import { parseWebviewRoute } from "@axo/protocol";
import { CloudflareSignInApp } from "./cloudflare-sign-in-app";
import { LandingPage } from "./landing-page";
import { DownloadsPage } from "./downloads-page";
import { initPwa } from "./pwa";
import { isSessionsPath, projectPath } from "./chat/route";
import { SharedSession } from "./chat/shared-session";
import { WidgetRoute } from "./chat/widget-frame";
import "./styles.css";

const ChatApp = React.lazy(() =>
  import("./chat/chat-app.tsx").then(({ ChatApp }) => ({ default: ChatApp })),
);

const path = window.location.pathname;
// The app's chats are under /app: /app/<hostId>/<sessionId> is one of them.
const isAppPath = path === "/app" || path.startsWith("/app/") || isSessionsPath("/app", path)
  || path === "/projects" || path.startsWith(projectPath("/app"));
// The signed-in app without signing in, for the browser tests against a fake API.
const chatTestPath = "/__tests__/chat";
const isChatTestPath = import.meta.env.DEV && (path === chatTestPath || path.startsWith(`${chatTestPath}/`));
const isDownloadsPath = path === "/download" || path === "/downloads";
const sharedSessionId = /^\/s\/([A-Za-z0-9_-]{22})(?:\/[^/]+)?\/?$/.exec(path)?.[1];
const agentPage = parseWebviewRoute(path) ?? undefined;

// A shared session scrolls as a document; set before the first paint so nothing moves.
if (sharedSessionId) document.documentElement.classList.add("share-document");

initPwa();

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    {agentPage ? <WidgetRoute asset={agentPage} /> : isDownloadsPath
      ? <DownloadsPage />
      : isAppPath
      ? <CloudflareSignInApp />
      : sharedSessionId
        ? <SharedSession shareId={sharedSessionId} />
        : isChatTestPath
        ? <React.Suspense fallback={null}><ChatApp accountId="fixture-browser-account" onSignOut={() => {}} profile={{ name: "Fixture", email: "fixture@example.test" }} pairingUrl="/api/v1/account/host-pairings" activityUrl="/api/v1/account/activity" mcpfsUrl="/api/v1/account/mcpfs" providersUrl="/api/v1/account/providers" projectDefaultsUrl="/api/v1/account/project-defaults" basePath={chatTestPath} /></React.Suspense>
        : <LandingPage />}
  </React.StrictMode>,
);
