import type { Selection } from "./workbench.ts";

/**
 * Where the app is, in its URL, so a reload or a link opens the same chat: `<base>` is a new chat,
 * `<base>/<hostId>/<sessionId>` a chat on a Mac. The host says which Mac to route to.
 */
export type ChatRoute = { kind: "new"; projectId?: string } | { kind: "chat"; hostId: string; sessionId: string } | { kind: "assistant" };

/** A stable entry point shared by the Mac bubble and the web, even before the first message. */
export function assistantPath(base: string): string {
  return `${base}/assistant`;
}

/** The public directory lives at /sessions/, test apps stay within their own base. */
export function sessionsPath(base: string): string {
  return base === "/app" ? "/sessions/" : `${base}/sessions/`;
}

export function isSessionsPath(base: string, pathname: string): boolean {
  return pathname.replace(/\/$/, "") === sessionsPath(base).slice(0, -1);
}

export function projectPath(base: string, id?: string | null): string {
  const root = base === "/app" ? "/projects/" : base + "/projects/";
  return id ? root + encodeURIComponent(id) + "/" : root;
}

export type ProjectView = "sessions" | "settings" | "usage";
export type Directory = { kind: "sessions" } | { kind: "projects"; id: string | null };
const projectRoute = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(\/new)?\/?$/;

export function parseDirectory(base: string, pathname: string): Directory | null {
  if (isSessionsPath(base, pathname)) return { kind: "sessions" };
  const root = projectPath(base);
  if (pathname === root || pathname === root.slice(0, -1)) return { kind: "projects", id: null };
  const match = pathname.startsWith(root) && projectRoute.exec(pathname.slice(root.length));
  return match && !match[2] ? { kind: "projects", id: match[1]! } : null;
}

/** Preserve the browser's open-in-new-tab and modified-click behavior for real links. */
export function followInApp(event: MouseEvent): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

const chatPath = /^\/([A-Za-z0-9-]{1,64})\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?$/;

/** The route `pathname` names under `base`; anything else is a new chat. */
export function parseRoute(base: string, pathname: string): ChatRoute {
  if (pathname.replace(/\/$/, "") === assistantPath(base)) return { kind: "assistant" };
  const root = projectPath(base);
  const scoped = pathname.startsWith(root) && projectRoute.exec(pathname.slice(root.length));
  if (scoped && scoped[2]) return { kind: "new", projectId: scoped[1]! };
  if (!pathname.startsWith(base)) return { kind: "new" };
  const match = chatPath.exec(pathname.slice(base.length));
  if (!match) return { kind: "new" };
  return { kind: "chat", hostId: match[1]!, sessionId: match[2]! };
}

/** The path for what is on screen: the open chat, or `base` for a new one. */
export function routePath(base: string, hostId: string | null, selection: Selection | null): string {
  if (selection?.kind === "new" && selection.assistant) return assistantPath(base);
  return hostId && selection?.kind === "chat" ? `${base}/${encodeURIComponent(hostId)}/${selection.sessionId}` : base;
}

/**
 * Settings pages, over the chats: `<base>/settings/providers` for Cloud Ask Axo providers,
 * `<base>/settings/integrations` for first-class `mcpfs` (RFD0104), and
 * `<base>/settings/integrations/activity` for the 30-day call audit log. Legacy `/settings/apps*`
 * and `/apps` URLs route cleanly to Integrations with the legacy migration checklist expanded.
 */
export type SettingsRoute = { kind: "providers" } | { kind: "integrations"; legacyApps?: boolean } | { kind: "apps" } | { kind: "app"; app: string } | { kind: "servers" } | { kind: "server"; server: string } | { kind: "activity" };

export function parseSettingsRoute(base: string, pathname: string): SettingsRoute | null {
  if (!pathname.startsWith(`${base}/`)) return null;
  const rest = pathname.slice(base.length).replace(/\/+$/, "");
  if (rest === "/settings/providers") return { kind: "providers" };
  if (rest === "/settings/integrations") return { kind: "integrations" };
  if (rest === "/settings/integrations/activity" || rest === "/settings/apps/activity") return { kind: "activity" };
  if (rest === "/settings" || rest === "/settings/apps" || rest === "/apps") return { kind: "integrations", legacyApps: true };
  if (/^\/settings\/apps\/mcp(?:\/[a-z][a-z0-9-]{0,47})?$/.test(rest)) return { kind: "integrations", legacyApps: true };
  if (/^\/settings\/apps\/[a-z][a-z0-9_]{0,31}$/.test(rest)) return { kind: "integrations", legacyApps: true };
  return null;
}

export function settingsPath(base: string, route: SettingsRoute): string {
  switch (route.kind) {
    case "providers": return `${base}/settings/providers`;
    case "integrations": return `${base}/settings/integrations`;
    case "activity": return `${base}/settings/integrations/activity`;
    case "apps":
    case "app":
    case "servers":
    case "server":
      return `${base}/settings/integrations`;
  }
}

/** Where Axo's own pages are: this page's origin, and Axo's, which the cloud names in the links it makes. */
const AXO_ORIGIN = "https://axo.leostera.dev";

/**
 * A sign-in link the cloud handed back, as a URL to go to: only one of Axo's own pages, resolved
 * against `here`. Anything else (another site, `javascript:`, no URL at all) is null, and the page
 * stays where it is.
 */
export function signInTarget(link: string, here: string): URL | null {
  let url: URL;
  try {
    url = new URL(link, here);
  } catch {
    return null;
  }
  return url.origin === new URL(here).origin || url.origin === AXO_ORIGIN ? url : null;
}

/** A sign-in link that starts an OAuth sign-in (rather than asking for a client first), or null. */
export function oauthStart(link: string, here: string): URL | null {
  const url = signInTarget(link, here);
  return url?.pathname === "/api/v1/connections/oauth/start" ? url : null;
}

/** A sign-in link that starts the dedicated account-level mcpfs OAuth flow, or null. */
export function mcpfsOAuthStart(link: string, here: string): URL | null {
  const url = signInTarget(link, here);
  return url?.pathname === "/api/v1/account/mcpfs/oauth/start" ? url : null;
}
