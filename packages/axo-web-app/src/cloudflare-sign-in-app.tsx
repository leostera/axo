import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { MascotSignIn } from "./mascot-sign-in";
import { parseAuthenticatedSession, type AuthenticatedSession } from "./auth-session.ts";
import { assistantPath } from "./chat/route.ts";

const ChatApp = lazy(async () => {
  const module = await import("./chat/chat-app.tsx");
  return { default: module.ChatApp };
});

const authBaseUrl = import.meta.env.VITE_AXO_AUTH_API_BASE_URL || window.location.origin;

// Cloudflare returns signed-in browsers to /app. Remember only this tab's assistant
// entry point for one trip, without accepting a redirect URL from storage.
const ASSISTANT_RETURN = "axo.assistantReturn";
function rememberAssistant() {
  try {
    if (window.location.pathname.replace(/\/$/, "") !== assistantPath("/app")) {
      sessionStorage.removeItem(ASSISTANT_RETURN);
      return;
    }
    const bubble = new URLSearchParams(window.location.search).get("surface") === "bubble";
    sessionStorage.setItem(ASSISTANT_RETURN, `${Date.now()}:${bubble ? "bubble" : "web"}`);
  } catch { /* Sign-in still works when tab storage is unavailable. */ }
}

function restoreAssistant() {
  try {
    const saved = sessionStorage.getItem(ASSISTANT_RETURN);
    if (!saved) return;
    sessionStorage.removeItem(ASSISTANT_RETURN);
    const [time, surface] = saved.split(":");
    const age = Date.now() - Number(time);
    if (window.location.pathname === "/app" && !window.location.search && age >= 0 && age < 10 * 60_000) {
      window.history.replaceState(null, "", assistantPath("/app") + (surface === "bubble" ? "?surface=bubble" : ""));
    }
  } catch { /* The sidebar remains available. */ }
}

export function CloudflareSignInApp() {
  const [session, setSession] = useState<AuthenticatedSession | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // The Worker sends the person to Cloudflare, then back here with a session cookie.
  const signInUrl = useMemo(() => new URL("/api/auth/cloudflare/start", authBaseUrl).href, []);
  const meUrl = useMemo(() => new URL("/api/auth/me", authBaseUrl).href, []);
  const logoutUrl = useMemo(() => new URL("/api/auth/logout", authBaseUrl).href, []);
  const pairingUrl = useMemo(() => new URL("/api/v1/account/host-pairings", authBaseUrl).href, []);
  const activityUrl = useMemo(() => new URL("/api/v1/account/activity", authBaseUrl).href, []);
  const mcpfsUrl = useMemo(() => new URL("/api/v1/account/mcpfs", authBaseUrl).href, []);
  const providersUrl = useMemo(() => new URL("/api/v1/account/providers", authBaseUrl).href, []);
  const projectDefaultsUrl = useMemo(() => new URL("/api/v1/account/project-defaults", authBaseUrl).href, []);

  const refreshSession = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    try {
      const response = await fetch(meUrl, {
        credentials: "include",
        cache: "no-store",
        headers: { Accept: "application/json" },
        signal,
      });
      if (!response.ok) {
        // Release the unread error body so the request completes.
        await response.body?.cancel();
        if (response.status !== 401) throw new Error(`Sign-in status unavailable (${response.status})`);
        setSession(null);
        setError(null);
        return;
      }
      const authenticated = parseAuthenticatedSession(await response.json());
      if (signal?.aborted) return;
      restoreAssistant();
      setSession(authenticated);
      setError(null);
    } catch (cause) {
      if (signal?.aborted) return;
      setSession(null);
      const offline = typeof navigator !== "undefined" && navigator.onLine === false;
      setError(offline
        ? "You’re offline. Reconnect to sign in."
        : cause instanceof Error ? cause.message : "Could not check Axo sign-in status");
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [meUrl]);

  useEffect(() => {
    const controller = new AbortController();
    void refreshSession(controller.signal);
    return () => controller.abort();
  }, [refreshSession]);

  useEffect(() => {
    const onOnline = () => { void refreshSession(); };
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, [refreshSession]);

  // Ends this browser's sign-in only; the server forgets it, and the cookie is cleared.
  const signOut = useCallback(async () => {
    try {
      await fetch(logoutUrl, { method: "POST", credentials: "include", cache: "no-store" });
    } finally {
      setSession(null);
    }
  }, [logoutUrl]);

  if (!loading && session) {
    return (
      <Suspense fallback={<main className="app-loading" role="status">Opening your chats…</main>}>
        <ChatApp key={session.accountId} accountId={session.accountId} profile={session.profile} pairingUrl={pairingUrl} activityUrl={activityUrl} mcpfsUrl={mcpfsUrl} providersUrl={providersUrl} projectDefaultsUrl={projectDefaultsUrl} onSignOut={() => void signOut()} />
      </Suspense>
    );
  }

  return (
    <MascotSignIn
      signInUrl={signInUrl}
      onSignIn={rememberAssistant}
      status={loading ? "Checking sign-in status…" : undefined}
      error={error}
    />
  );
}
