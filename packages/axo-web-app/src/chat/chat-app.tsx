import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { RemoteAxoApi } from "@axo/app";
import { hostPairingCreateResultSchema } from "@axo/protocol/v1";
import { AxoMascot } from "../axo-mascot.tsx";
import { attachBrowserBuildListeners, BuildUpdateMonitor } from "../build-version.ts";
import { Conversation } from "./conversation.tsx";
import { ComposerFocusProvider } from "./composer-focus.tsx";
import { BrowserDictation } from "./browser-dictation.ts";
import { installAssistantVoice } from "./assistant-voice.ts";
import { DraftDictation } from "./draft-dictation.ts";
import { ActivitySettings } from "./activity.tsx";
import { chatList, ChatList, ChatListSettings, MarkAllRead, SessionMarker, useChatListStore, useClock, type ChatRowAction } from "./chat-list.tsx";
import { sessionActivity, sessionStatusNames } from "./sidebar.ts";
import { HideSidebar, SidebarContext, useSidebar } from "./sidebar-toggle.tsx";
import { AgentLogo, BrandIcon } from "./brand-icon.tsx";
import { hostIcon } from "./host-model.ts";
import { Icon } from "./icons.tsx";
import { Alert } from "./alert.tsx";
import { sessionAgentId, sessionInfoContext, sessionInfoModel } from "./session-info.ts";
import { relativeTime } from "./message-views.tsx";
import { SessionInstructions } from "./session-instructions.tsx";
import { ProjectLink, ProjectsProvider, projectRef, useProjects } from "./projects.tsx";
import { projectSearch } from "./project-search.ts";
import { ProjectWorkspace } from "./project-workspace.tsx";
import { ProjectsPage } from "./projects-page.tsx";
import { SessionsPage } from "./sessions-page.tsx";
import { assistantPath, followInApp, isSessionsPath, parseDirectory, projectPath, sessionsPath, parseRoute, parseSettingsRoute, routePath, settingsPath, type ChatRoute, type ProjectView, type SettingsRoute } from "./route.ts";
import {
  agentLabel, chatKey, chatTitle, ChatWorkbench, isChat, sessionDuration,
  type ChatBackend, type ChatMenuEntry, type Host,
} from "./workbench.ts";
import { assetUploader } from "./assets.ts";
import { ChatCache } from "./cache.ts";
import { ElicitationInbox } from "./elicitation-inbox.tsx";
import { NotificationSettings } from "./notification-settings.tsx";
import { InstallAppSettings } from "./install-app.tsx";
import { activateWaitingServiceWorker, pwaStore } from "../pwa.ts";
import { ProvidersSettings } from "./providers-settings.tsx";
import { IntegrationsSettings, mcpfsNotice } from "./integrations.tsx";
import { ProjectDefaultsSettings } from "./project-defaults-settings.tsx";

const DEFAULT_API_URL = "https://axo.leostera.dev";
const apiBaseUrl = import.meta.env.VITE_AXO_API_BASE_URL || DEFAULT_API_URL;
/** While a pairing code is up, how often to look for the Mac that redeems it. */
const PAIRING_POLL_MS = 3_000;
/** From here up the layers sit side by side; below, they stack as on the phone. */
const WIDE_QUERY = "(min-width: 900px)";

export type AccountProfile = { email: string | null; name: string | null };

/** The phone's layers, left to right. The conversation is home. */
type Layer = "chats" | "conversation" | "info";

type Appearance = "system" | "light" | "dark";
const APPEARANCE_KEY = "axo.appearance";

function useWide(): boolean {
  return useSyncExternalStore(
    listener => {
      const query = window.matchMedia(WIDE_QUERY);
      query.addEventListener("change", listener);
      return () => query.removeEventListener("change", listener);
    },
    () => window.matchMedia(WIDE_QUERY).matches,
  );
}

function useAppearance(): [Appearance, (value: Appearance) => void] {
  const [appearance, setAppearance] = useState<Appearance>(() => {
    try {
      const stored = localStorage.getItem(APPEARANCE_KEY);
      return stored === "light" || stored === "dark" ? stored : "system";
    } catch { return "system"; }
  });
  useLayoutEffect(() => {
    if (appearance === "system") delete document.documentElement.dataset.appearance;
    else document.documentElement.dataset.appearance = appearance;
  }, [appearance]);
  const chooseAppearance = (value: Appearance) => {
    setAppearance(value);
    try {
      if (value === "system") localStorage.removeItem(APPEARANCE_KEY);
      else localStorage.setItem(APPEARANCE_KEY, value);
    } catch { /* The theme still applies while storage is unavailable. */ }
  };
  return [appearance, chooseAppearance];
}

/**
 * Keeps the open chat in the URL: a reload or a link opens it again once the Macs are listed, and
 * Back and Forward move between the chats opened. The sessions directory and settings pages
 * own the URL while open.
 */
function useChatRoute(workbench: ChatWorkbench, basePath: string, pageOpen: boolean) {
  const initial = useRef<ChatRoute | null>(parseRoute(basePath, window.location.pathname));
  const initialNavigation = useRef(workbench.navigationRevision);

  const follow = useCallback((route: ChatRoute) => {
    if (route.kind === "assistant") return workbench.openAssistant();
    const host = route.kind === "chat" ? workbench.hosts.find(candidate => candidate.hostId === route.hostId) : undefined;
    if (route.kind === "chat" && host) {
      const split = /^#at-(\d{1,10})$/.exec(window.location.hash);
      if (split || workbench.openHostId !== host.hostId || workbench.selection?.kind !== "chat"
        || workbench.selection.sessionId !== route.sessionId) workbench.selectChat(host.hostId, route.sessionId, split ? { cursor: Number(split[1]) } : undefined);
    } else workbench.newChat(null, route.kind === "new" ? route.projectId : null);
  }, [workbench]);

  // What is on screen, in the URL. The first listing of the Macs opens the chat the URL names, if
  // it is still there; until then the URL waits to be read.
  const cursor = workbench.selection?.kind === "chat" ? workbench.branchFocus?.cursor : undefined;
  const path = workbench.isAssistant ? assistantPath(basePath)
    : workbench.newProjectId ? projectPath(basePath, workbench.newProjectId) + "new"
    : routePath(basePath, workbench.openHostId, workbench.selection) + (typeof cursor === "number" ? "#at-" + cursor : "");
  // Resolve the destination before paint, so live readiness cannot expose Send on an old route.
  useLayoutEffect(() => {
    // A directory owns its URL, even on reload. A path like /projects/<id> under
    // the app base can otherwise look like a pending chat on a host called “projects”.
    if (pageOpen || workbench.navigationRevision !== initialNavigation.current) initial.current = null;
    if (!["loaded", "cached"].includes(workbench.hostsPhase) || pageOpen) return;
    const route = initial.current;
    if (route?.kind === "assistant" || (route?.kind === "new" && route.projectId)) {
      initial.current = null;
      follow(route);
      return;
    }
    if (workbench.hostsPhase === "cached") {
      // A deep link not in the bounded cache must wait for the authoritative listing.
      if (route?.kind === "chat" && workbench.hosts.some(host => host.hostId === route.hostId
        && host.sessions.some(session => session.sessionId === route.sessionId))) {
        initial.current = null;
        follow(route);
      } else if (route?.kind !== "chat") {
        initial.current = null;
        if (window.location.pathname !== path) {
          if (route) window.history.replaceState(null, "", path);
          else window.history.pushState(null, "", path);
        }
      }
      return;
    }
    initial.current = null;
    if (route?.kind === "chat") {
      if (workbench.hosts.some(host => host.hostId === route.hostId
        && host.sessions.some(session => session.sessionId === route.sessionId))) follow(route);
      else {
        // An invalid deep link must not silently open an unrelated cached conversation.
        workbench.newChat();
        window.history.replaceState(null, "", basePath);
      }
      return;
    }
    if (window.location.pathname + window.location.hash === path) return;
    if (route) window.history.replaceState(null, "", path);
    else window.history.pushState(null, "", path);
  }, [path, workbench.hostsPhase, workbench.navigationRevision, pageOpen]);

  return follow;
}

/** The signed-in app: chats with Axo on your Macs, as on the phone. */
export function ChatApp({ accountId, profile, backend, onSignOut, pairingUrl, activityUrl, mcpfsUrl, providersUrl, projectDefaultsUrl, healthUrl, onReload, basePath = "/app" }: {
  /** Supplied only after authentication. Never infer cache ownership from a profile or URL. */
  accountId?: string;
  profile?: AccountProfile;
  /** Tests give their own; otherwise the account's API. */
  backend?: ChatBackend;
  onSignOut?: () => void;
  /** Where pairing codes are made; no pairing without it. */
  pairingUrl?: string;
  /** The account's 30-day call audit log API (`/api/v1/account/activity`). */
  activityUrl?: string;
  /** First-class account mcpfs integration API (RFD0104). */
  mcpfsUrl?: string;
  /** Account-owned Cloud Ask Axo credentials and defaults, separate from host models. */
  providersUrl?: string;
  /** Account-level Global Project Defaults REST API (`/api/v1/account/project-defaults`). */
  projectDefaultsUrl?: string;
  /** Health endpoint polled for SPA build-mismatch detection (defaults to same-origin `/api/health`). */
  healthUrl?: string;
  /** Reload handler for tests; defaults to `window.location.reload()`. */
  onReload?: () => void;
  /** The app's own path: chats are at `<basePath>/<hostId>/<sessionId>`. */
  basePath?: string;
}) {
  const workbench = useMemo(() => new ChatWorkbench(backend ?? new RemoteAxoApi(apiBaseUrl), undefined, undefined, undefined, undefined, assetUploader(apiBaseUrl), accountId ? new ChatCache(accountId) : null), [backend, accountId]);
  useSyncExternalStore(workbench.subscribe, workbench.getVersion);
  const resolvedHealthUrl = healthUrl ?? (backend ? "" : "/api/health");
  const buildMonitor = useMemo(() => new BuildUpdateMonitor({ healthUrl: resolvedHealthUrl }), [resolvedHealthUrl]);
  const buildUpdate = useSyncExternalStore(buildMonitor.subscribe, buildMonitor.getSnapshot);
  useEffect(() => {
    if (!resolvedHealthUrl) return;
    const stopMonitor = buildMonitor.start();
    const detachListeners = attachBrowserBuildListeners(buildMonitor);
    return () => {
      detachListeners();
      stopMonitor();
    };
  }, [buildMonitor, resolvedHealthUrl]);
  useEffect(() => {
    if (workbench.reconnectCount > 0) void buildMonitor.check("reconnect");
  }, [workbench.reconnectCount, buildMonitor]);
  useEffect(() => {
    workbench.onBranchReplaced = (from, to) => chatList.replacePin(from, to);
    return () => { workbench.onBranchReplaced = undefined; };
  }, [workbench]);
  const dictation = useMemo(() => BrowserDictation.supported ? new DraftDictation(workbench, new BrowserDictation()) : null, [workbench]);
  useEffect(() => dictation?.connect(), [dictation]);
  const subscribeDictation = useCallback((listener: () => void) => dictation?.voice.subscribe(listener) ?? (() => {}), [dictation]);
  const dictationBusy = useSyncExternalStore(subscribeDictation, () => Boolean(dictation?.voice.isBusy));
  const reloadBlockedReason = workbench.hasUploadsInFlight
    ? "Wait for uploads to finish before reloading"
    : workbench.hasSendsInFlight
      ? "Wait for messages to finish sending before reloading"
      : dictationBusy
        ? "Finish dictation before reloading"
        : null;
  const pwa = useSyncExternalStore(pwaStore.subscribe, pwaStore.getSnapshot, pwaStore.getSnapshot);
  const reloadForUpdate = useCallback(() => {
    if (workbench.hasUploadsInFlight || workbench.hasSendsInFlight || dictation?.voice.isBusy) return;
    void activateWaitingServiceWorker();
    workbench.flushCache();
    if (onReload) onReload();
    else window.location.reload();
  }, [workbench, dictation, onReload]);
  const wide = useWide();
  const sidebar = useSidebar(wide);
  const [appearance, setAppearance] = useAppearance();
  const [layer, setLayer] = useState<Layer>("conversation");
  const [directory, setDirectory] = useState(() => parseDirectory(basePath, window.location.pathname));
  const [infoOpen, setInfoOpen] = useState(false);
  const [action, setAction] = useState<ChatRowAction | null>(null);
  const [sheet, setSheet] = useState<SettingsSection | "pair" | "search" | null>(null);
  const providersEscapeRef = useRef<(() => boolean) | null>(null);
  // Settings pages own their URL. Legacy /settings/apps* and /apps routes redirect cleanly to Integrations.
  const [settings, setSettings] = useState<SettingsRoute | null>(() => {
    const route = parseSettingsRoute(basePath, window.location.pathname);
    if (!route) return null;
    if (route.kind === "providers" ? !providersUrl : route.kind === "integrations" ? !mcpfsUrl : !activityUrl) return null;
    return route;
  });
  const [settingsNotice] = useState(() => (settings?.kind === "integrations" ? mcpfsNotice(window.location.search) : null));
  useEffect(() => {
    if (settings) window.history.replaceState(null, "", settingsPath(basePath, settings));
    else if (parseSettingsRoute(basePath, window.location.pathname)) window.history.replaceState(null, "", basePath);
  }, []);
  const followChat = useChatRoute(workbench, basePath, settings !== null || directory !== null);
  const voiceBlocked = useRef(true);
  useLayoutEffect(() => {
    voiceBlocked.current = !!(directory || sheet || settings || action || (!wide && layer !== "conversation"));
  });
  const assistantOpen = workbench.isAssistant;
  const assistantModelScope = workbench.selection?.kind === "chat" ? workbench.selection.sessionId : workbench.draftCatalogScope;
  useEffect(() => {
    if (!assistantOpen || settings || workbench.link !== "connected" || !workbench.assistantReady) return;
    if (workbench.selection?.kind === "chat") void workbench.loadModels(workbench.selection.sessionId);
    else void workbench.loadDraftModels();
  }, [workbench, assistantOpen, assistantModelScope, settings, workbench.link, workbench.assistantReady]);
  useEffect(() => {
    if (assistantOpen) return installAssistantVoice(workbench, basePath,
      () => voiceBlocked.current || !!dictation?.voice.isBusy);
  }, [workbench, basePath, assistantOpen, dictation]);
  useEffect(() => {
    const onPopState = () => {
      const { pathname } = window.location;
      const route = parseSettingsRoute(basePath, pathname);
      const settings = route && (route.kind === "providers" ? providersUrl : route.kind === "integrations" ? mcpfsUrl : activityUrl) ? route : null;
      const directory = parseDirectory(basePath, pathname);
      // Restore the destination before closing a directory can write the previous chat into its URL.
      if (!settings && !directory) followChat(parseRoute(basePath, pathname));
      setSettings(settings);
      setDirectory(directory);
      setLayer("conversation");
      setSheet(null);
      setAction(null);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [basePath, activityUrl, mcpfsUrl, providersUrl, followChat]);
  const openSettings = useCallback((route: SettingsRoute) => {
    window.history.pushState(null, "", settingsPath(basePath, route));
    setDirectory(null);
    setSettings(route);
  }, [basePath]);
  const openIntegrations = useCallback(() => openSettings({ kind: "integrations" }), [openSettings]);
  // Closing settings goes back to the chat that was open: the chats put it in the URL.
  const closeSettings = () => setSettings(null);
  const openSessions = useCallback(() => {
    if (!isSessionsPath(basePath, window.location.pathname)) window.history.pushState({ fromChat: true }, "", sessionsPath(basePath));
    setDirectory({ kind: "sessions" });
    setLayer("conversation");
  }, [basePath]);
  const openProject = useCallback((id: string | null, view?: ProjectView) => {
    const path = projectPath(basePath, id) + (view ? "?view=" + view : "");
    if (window.location.pathname + window.location.search !== path) {
      window.history.pushState({ fromChat: true, projectView: view }, "", path);
    }
    setInfoOpen(false);
    setDirectory({ kind: "projects", id });
    setLayer("conversation");
  }, [basePath]);
  const startProject = useCallback(({ id }: { id: string }) => {
    setDirectory(null);
    workbench.newChat(null, id);
    setLayer("conversation");
  }, [workbench]);
  const closeSessions = () => {
    if (window.history.state?.fromChat) window.history.back();
    else {
      if (workbench.selection?.kind === "new" && workbench.selection.coordinator) workbench.newChat();
      setDirectory(null);
    }
  };
  useEffect(() => { if (directory) dictation?.composerHidden(); }, [directory, dictation]);

  useEffect(() => {
    workbench.start();
    const flush = () => workbench.flushCache();
    window.addEventListener("pagehide", flush);
    return () => {
      window.removeEventListener("pagehide", flush);
      workbench.dispose();
    };
  }, [workbench]);

  // A hidden tab lets no reply out a word at a time: what arrives shows as it is (RFD0040).
  useEffect(() => {
    const update = () => {
      const visible = document.visibilityState !== "hidden";
      workbench.setVisible(visible);
      if (!visible) workbench.flushCache();
    };
    update();
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, [workbench]);

  // ⌘K toggles Search chats; ⌘N starts a new chat.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.repeat || event.isComposing) return;
      const key = event.key.toLowerCase();
      if (key === "k") {
        if (settings) return;
        event.preventDefault();
        setSheet(current => current === "search" ? null : "search");
        return;
      }
      if (key === "n") {
        if (settings || sheet || action) return;
        event.preventDefault();
        setDirectory(null);
        workbench.newChat();
        setLayer("conversation");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [workbench, settings, sheet, action]);

  // Side by side, the chats and the conversation are both on screen: showing either is home.
  const show = useCallback((next: Layer) => setLayer(wide && next === "chats" ? "conversation" : next), [wide]);
  const toggleInfo = useCallback(() => {
    if (wide) setInfoOpen(open => !open);
    else setLayer(current => current === "info" ? "conversation" : "info");
  }, [wide]);
  const handleSelectChat = useCallback((hostId: string, sessionId: string) => {
    setDirectory(null);
    workbench.selectChat(hostId, sessionId);
    show("conversation");
  }, [workbench, show]);
  const handleAction = useCallback((next: ChatRowAction) => {
    const { host, session } = next.entry;
    if (next.kind === "fork" && !workbench.chatActionError(host, session.sessionId)) {
      handleSelectChat(host.hostId, session.sessionId);
    }
    setAction(next);
  }, [workbench, handleSelectChat]);
  const handleNewChat = useCallback(() => {
    setDirectory(null);
    workbench.newChat();
    show("conversation");
  }, [workbench, show]);
  const handleAssistant = useCallback(() => {
    setDirectory(null);
    workbench.openAssistant();
    show("conversation");
  }, [workbench, show]);
  const openMac = (hostId: string) => {
    setSheet(null);
    setDirectory(null);
    workbench.newChat(hostId);
    show("conversation");
  };
  const pairMac = pairingUrl ? () => setSheet("pair") : undefined;
  const handleOpenMachines = useCallback(() => setSheet("Machines"), []);
  const handleOpenSearch = useCallback(() => setSheet("search"), []);
  const handleOpenSettings = useCallback(() => setSheet("General"), []);

  // No swipes: the panes open and close by the bars' buttons alone, so selecting a message's text
  // (a drag, or a long press on a phone) is never taken for a swipe.
  const infoAvailable = !directory || (directory.kind === "projects" && directory.id && !window.location.search);
  const infoVisible = !!infoAvailable && (wide ? infoOpen : layer === "info");
  const stackClass = wide
    ? `stack wide${sidebar?.collapsed ? " sidebar-collapsed" : ""}${infoVisible ? " info-open" : ""}`
    : `stack narrow at-${layer}`;
  const questions = workbench.questions();
  const askingKey = questions.map(question => question.elicitation.sessionId).join(",");
  const asking = useMemo(() => new Set(askingKey ? askingKey.split(",") : []), [askingKey]);
  const workingKey = workbench.workingSessionIds.join(",");
  const working = useMemo(() => new Set(workingKey ? workingKey.split(",") : []), [workingKey]);
  const selectedSessionId = workbench.selection?.kind === "chat" ? workbench.selection.sessionId : null;
  const assistant = useMemo(() => {
    const ref = workbench.assistantSession;
    if (!ref) return null;
    const host = workbench.hosts.find(h => h.hostId === ref.hostId);
    const session = host?.sessions.find(s => s.sessionId === ref.sessionId);
    return host && session && isChat(session) ? { host, session } : null;
  }, [workbench.hosts, workbench.assistantSession]);

  const pageProps = {
    workbench, basePath, asking, working, wide, onSelect: handleSelectChat, onAction: handleAction,
    onClose: closeSessions, onShowChats: () => show("chats"),
  };
  const chatProps = {
    workbench, basePath, dictation, wide, visible: !settings && !sheet && (wide || layer === "conversation"),
    focusBlocked: !!action || infoVisible,
    onShowChats: pageProps.onShowChats, onToggleInfo: toggleInfo, onApps: mcpfsUrl ? openIntegrations : undefined,
  };
  const activeSettingsSection: SettingsSection | null = settings?.kind === "providers" && providersUrl
    ? "Providers"
    : sheet && sheet !== "search" && sheet !== "pair"
      ? sheet
      : null;
  const selectSettingsSection = (next: SettingsSection) => {
    if (next === "Providers" && providersUrl) {
      setSheet(null);
      openSettings({ kind: "providers" });
    } else {
      if (settings?.kind === "providers") setSettings(null);
      setSheet(next);
    }
  };
  const closeSettingsSheet = () => {
    setSheet(null);
    if (settings?.kind === "providers") closeSettings();
  };

  return (
    <ComposerFocusProvider>
    <ProjectsProvider workbench={workbench} basePath={basePath} activeId={directory?.kind === "projects" ? directory.id : null}
      open={openProject} start={startProject}>
    <SidebarContext.Provider value={sidebar}>
    <main className="chat-app">
      <span className="visually-hidden" role="status" aria-live="polite" aria-atomic="true">
        {buildUpdate.promptVisible ? "New version available." : ""}
      </span>
      {!pwa.online ? (
        <div className="update-banner offline-banner" role="status">You’re offline. Reconnect to send messages and sync chats.</div>
      ) : null}
      {buildUpdate.promptVisible ? (
        <BuildUpdateBanner
          blockedReason={reloadBlockedReason}
          hasAttachments={workbench.hasDraftAttachments}
          onReload={reloadForUpdate}
          onDismiss={buildMonitor.dismiss}
        />
      ) : null}
      <div className={stackClass} inert={settings !== null}>
        <div id="chat-sidebar" className="layer layer-chats" inert={sidebar?.collapsed ?? (layer !== "chats")}>
          <ChatsPanel
            assistant={assistant} assistantOpen={!directory && workbench.isAssistant}
            assistantHref={assistantPath(basePath)} onAssistant={handleAssistant}
            sessionsOpen={directory?.kind === "sessions"} projectsOpen={directory?.kind === "projects"}
            sessionsHref={sessionsPath(basePath)}
            onShowAll={openSessions}
            navigationEnabled={!sidebar?.collapsed && (!directory || (directory.kind === "projects" && directory.id !== null)) && !settings && !sheet && !action}
            workbench={workbench}
            entries={workbench.recentChats}
            hostsCount={workbench.hosts.length}
            hostsPhase={workbench.hostsPhase}
            failure={workbench.hostsPhase === "failed" ? workbench.failure : null}
            openHostId={workbench.openHostId}
            selectedSessionId={directory ? null : selectedSessionId}
            asking={asking}
            working={working}
            onSelect={handleSelectChat}
            onAction={handleAction}
            onNewChat={handleNewChat}
            profile={profile}
            onMachines={handleOpenMachines}
            onIntegrations={mcpfsUrl ? openIntegrations : undefined}
            onSearch={handleOpenSearch}
            onSettings={handleOpenSettings}
          />
        </div>
        <div className="layer layer-conversation" inert={!wide && layer !== "conversation"} style={{ display: "flex", flexDirection: "column" }}>
          {!directory && workbench.assistantNeedsProvider ? (
            <div className="chat-failure" role="status" aria-label="Connect a provider" style={{ margin: "8px 10px", flexShrink: 0 }}>
              <span>Connect a provider to chat with Axo. No computer needs to be online.</span>
              <a className="link" href={settingsPath(basePath, { kind: "providers" })}
                onClick={event => {
                  if (!providersUrl || !followInApp(event.nativeEvent)) return;
                  event.preventDefault(); openSettings({ kind: "providers" });
                }}>Settings → Providers</a>
            </div>
          ) : null}
          <div style={{ flex: 1, minHeight: 0 }}>
          {directory?.kind === "projects" ? (
            <ProjectsPage {...pageProps} key={directory.id} route={directory}
              conversation={<Conversation {...chatProps} coordinator />}
              onLeaveCoordinator={() => setDirectory(null)} />
          ) : directory ? (
            <SessionsPage {...pageProps} />
          ) : (
            <ProjectWorkspace {...pageProps}>
              <Conversation {...chatProps} />
            </ProjectWorkspace>
          )}
          </div>
        </div>
        {!wide && layer === "chats" ? (
          // The strip of the next layer is a way back to it, as on the phone.
          <button className="layer-edge" onClick={() => show("conversation")} aria-label="Conversation" />
        ) : null}
        <div className="layer layer-info" inert={!infoVisible}>
          {infoVisible ? <InfoPanel workbench={workbench} asking={asking} working={working} onClose={toggleInfo} /> : null}
        </div>
        {!wide && layer === "info" ? (
          <button className="layer-edge info-edge" onClick={() => show("conversation")} aria-label="Conversation" />
        ) : null}
      </div>
      {action ? <ChatActionDialog workbench={workbench} action={action} onClose={() => setAction(null)} /> : null}
      {sheet === "search" ? (
        <SearchSheet workbench={workbench} asking={asking} working={working} onClose={() => setSheet(null)} onChoose={(hostId, sessionId) => {
          setSheet(null);
          handleSelectChat(hostId, sessionId);
        }} />
      ) : null}
      {activeSettingsSection ? (
        <SettingsSheet section={activeSettingsSection} onSection={selectSettingsSection} profile={profile} appearance={appearance} onAppearance={setAppearance}
          onClose={closeSettingsSheet}
          onEscape={activeSettingsSection === "Providers" ? () => providersEscapeRef.current?.() ?? false : undefined}
          onSignOut={onSignOut ? () => { workbench.forgetCache(); onSignOut(); } : undefined}
          onIntegrations={mcpfsUrl ? () => { closeSettingsSheet(); openIntegrations(); } : undefined}
          hasProviders={!!providersUrl}
          providersPanel={providersUrl ? <ProvidersSettings url={providersUrl} escapeRef={providersEscapeRef} /> : null}
          projectsPanel={<ProjectDefaultsSettings workbench={workbench} url={projectDefaultsUrl} />}
          updateAvailable={buildUpdate.availableBuild !== null}
          reloadBlockedReason={reloadBlockedReason}
          hasAttachments={workbench.hasDraftAttachments}
          onReload={reloadForUpdate}>
          <MachineSettings workbench={workbench} onOpen={openMac} onPair={pairMac} />
        </SettingsSheet>
      ) : null}
      {sheet === "pair" && pairingUrl ? <PairMacSheet workbench={workbench} pairingUrl={pairingUrl} onClose={handleOpenMachines} /> : null}
      {settings?.kind === "integrations" && mcpfsUrl ? (
        <IntegrationsSettings
          mcpfsUrl={mcpfsUrl}
          initialNotice={settingsNotice}
          onOpenActivity={activityUrl ? () => openSettings({ kind: "activity" }) : undefined}
          onClose={closeSettings}
        />
      ) : null}
      {settings?.kind === "activity" && activityUrl ? (
        <ActivitySettings activityUrl={activityUrl} onBack={mcpfsUrl ? openIntegrations : closeSettings} onClose={closeSettings} />
      ) : null}
    </main>
    </SidebarContext.Provider>
    </ProjectsProvider>
    </ComposerFocusProvider>
  );
}

// MARK: - Chats

const ChatsPanel = memo(function ChatsPanel({
  assistant, assistantOpen, assistantHref, onAssistant,
  workbench, entries, hostsCount, hostsPhase, failure, openHostId, selectedSessionId, asking, working, navigationEnabled,
  onSelect, onAction, onNewChat, profile, onMachines, onIntegrations, onSearch, onSettings, sessionsOpen, projectsOpen, sessionsHref, onShowAll,
}: {
  assistant: ChatMenuEntry | null;
  assistantOpen: boolean;
  assistantHref: string;
  onAssistant: () => void;
  navigationEnabled: boolean;
  sessionsOpen: boolean;
  projectsOpen: boolean;
  sessionsHref: string;
  onShowAll: () => void;
  workbench: ChatWorkbench;
  entries: readonly ChatMenuEntry[];
  hostsCount: number;
  hostsPhase: ChatWorkbench["hostsPhase"];
  failure: string | null;
  openHostId: string | null;
  selectedSessionId: string | null;
  asking: ReadonlySet<string>;
  working: ReadonlySet<string>;
  onSelect: (hostId: string, sessionId: string) => void;
  onAction: (action: ChatRowAction) => void;
  onNewChat: () => void;
  profile?: AccountProfile;
  onMachines: () => void;
  onIntegrations?: () => void;
  onSearch: () => void;
  onSettings: () => void;
}) {
  const projects = useProjects();
  const openChat = useMemo(
    () => selectedSessionId ? entries.find(entry => entry.host.hostId === openHostId && entry.session.sessionId === selectedSessionId) ?? null : null,
    [entries, openHostId, selectedSessionId],
  );
  const isSelected = useCallback(
    (hostId: string, sessionId: string) => hostId === openHostId && selectedSessionId === sessionId,
    [openHostId, selectedSessionId],
  );
  const pageVisible = usePageVisible();
  const store = useChatListStore();
  const withAssistant = useMemo(() => assistant ? [assistant, ...entries] : entries, [assistant, entries]);
  useEffect(() => {
    if (assistant && assistantOpen && pageVisible) store.markSeen(assistant, Date.now());
  }, [assistant, assistantOpen, pageVisible, store]);
  const email = profile?.email?.trim();
  const accountName = profile?.name?.trim() || email;
  return (
    <nav className="panel chats-panel" aria-label="Chats">
      <header className="layer-bar top panel-header">
        <a className="assistant-link" href={assistantHref} aria-label="Ask Axo" title="Ask Axo"
          aria-current={assistantOpen ? "page" : undefined}
          onClick={event => {
            if (event.defaultPrevented || !followInApp(event.nativeEvent)) return;
            event.preventDefault();
            onAssistant();
          }}>
          <AxoMascot className="header-mascot" loading={hostsPhase === "loading"} />
          <span className="wordmark" aria-hidden="true">Axo</span>
        </a>
        {assistant && <span className="assistant-marker">
          <SessionMarker activity={sessionActivity(assistant, asking, working)} unread={store.seen.isUnseen(assistant)} />
        </span>}
        <span className="spacer" />
        <MarkAllRead entries={withAssistant} />
        <HideSidebar />
      </header>
      <div className="chat-actions">
        <button onClick={onNewChat} aria-label="New chat"><Icon name="compose" /> New chat</button>
        <button onClick={onSearch} aria-label="Search chats" aria-keyshortcuts="Meta+k Control+k">
          <Icon name="search" /> Search
          <kbd className="wide-only" aria-hidden="true">{/Mac/.test(navigator.platform) ? "⌘K" : "Ctrl K"}</kbd>
        </button>
        <a href={projects.href()} aria-current={projectsOpen ? "page" : undefined}
          onClick={event => {
            if (!followInApp(event.nativeEvent)) return;
            event.preventDefault();
            projects.open(null);
          }}>
          <Icon name="folder" /> Projects
        </a>
        <a href={sessionsHref} aria-current={sessionsOpen ? "page" : undefined}
          onClick={event => {
            if (!followInApp(event.nativeEvent)) return;
            event.preventDefault();
            onShowAll();
          }}>
          <Icon name="sessions" /> Sessions
        </a>
        <ElicitationInbox workbench={workbench} />
        {onIntegrations ? <button onClick={onIntegrations}><Icon name="plug" /> Integrations</button> : null}
      </div>
      <div className="panel-scroll">
        {failure ? <p className="panel-warning">{failure}</p> : null}
        {entries.length > 0 || projects.projects.some(p => p.pinned && !p.archived) ? (
          <ChatList navigationEnabled={navigationEnabled} sessionsHref={sessionsHref} onShowAll={onShowAll}
            entries={entries}
            assistantOpen={assistantOpen}
            asking={asking}
            working={working}
            openChat={openChat}
            pageVisible={pageVisible}
            isSelected={isSelected}
            onSelect={onSelect}
            onAssistant={onAssistant}
            onAction={onAction}
          />
        ) : (
          hostsPhase === "loaded" && hostsCount === 0 ? (
            <div className="panel-empty">
              <Icon name="laptop" size={28} />
              <strong>No machines yet</strong>
              <p>On your host, open Axo → Settings → Remote Access and link it with a pairing code.</p>
              <button className="pill-button" onClick={onMachines}>Manage machines</button>
            </div>
          ) : <p className="panel-note">{hostsPhase === "loading" ? "Loading chats…" : "Your chats will appear here."}</p>
        )}
      </div>
      <footer className="layer-bar bottom panel-footer">
        <button className="account-button" onClick={onMachines} aria-label={`Machines for ${accountName || "Account"}`} aria-haspopup="dialog"
          title={accountName ? `Manage machines · ${email || accountName}` : "Manage machines"}>
          {accountName ? <span className="avatar" aria-hidden="true">{initials(accountName)}</span> : <Icon name="person" />}
          <span className="account-identity">
            <span className="account-name">{accountName || "Account"}</span>
            {email && email !== accountName ? <small>{email}</small> : null}
          </span>
          <Icon name="desktop" size={16} />
        </button>
        <button className="circle-button" onClick={onSettings} aria-label="Settings" title="Settings"><Icon name="gear" /></button>
      </footer>
    </nav>
  );
});

// MARK: - Machines and identity

function hostSummary(host: Host): string {
  const chats = host.sessions.filter(isChat).length;
  const count = chats === 1 ? "1 chat" : `${chats} chats`;
  if (host.status === "online") return count;
  const seen = Date.parse(host.lastSeenAt);
  return Number.isNaN(seen) ? count : `${count} · last seen ${relativeTime(seen)}`;
}

function MachineRow({ host, selected, onOpen, onRename }: {
  host: Host;
  selected: boolean;
  onOpen: () => void;
  onRename: (name: string) => Promise<boolean>;
}) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(host.label);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const start = () => { setName(host.label); setFailed(false); setEditing(true); };
  const save = async () => {
    if (saving) return;
    if (name.trim() === host.label) return setEditing(false);
    setSaving(true);
    setFailed(false);
    const saved = await onRename(name);
    setSaving(false);
    if (saved) setEditing(false);
    else setFailed(true);
  };
  if (editing) {
    return (
      <form onSubmit={event => { event.preventDefault(); void save(); }}>
        <div className="mac-row editing">
          <Icon name={hostIcon(host)} size={21} />
          <input className="mac-name-input" value={name} maxLength={64} autoFocus disabled={saving}
            aria-label={`Name for ${host.label}`} placeholder="Use original name"
            onChange={event => setName(event.target.value)}
            onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setEditing(false); } }} />
          <button type="button" className="plain-icon-button" aria-label="Cancel rename" disabled={saving} onClick={() => setEditing(false)}>
            <Icon name="close" size={16} />
          </button>
          <button type="submit" className="plain-icon-button" aria-label="Save the name" disabled={saving}><Icon name="check" size={17} /></button>
        </div>
        {failed ? <p className="panel-warning" role="alert">Couldn’t save the name. Try again.</p> : null}
      </form>
    );
  }
  return (
    <div className={selected ? "mac-row-wrap selected" : "mac-row-wrap"}>
      <button className="mac-row" aria-current={selected ? "true" : undefined} onClick={onOpen} disabled={host.status !== "online"}
        title={host.status === "online" ? `Start a new chat on ${host.label}` : `${host.label} is offline`}>
        <span className="mac-icon" data-icon={hostIcon(host)} title={host.model?.name}><Icon name={hostIcon(host)} size={21} /></span>
        <span className="mac-copy">
          <strong>{host.label}</strong>
          <small>
            <span className={`mac-dot ${host.status}`} aria-hidden="true" />
            {host.status === "online" ? "Online" : "Offline"} · {hostSummary(host)}
          </small>
        </span>
        {selected ? <Icon name="check" size={16} /> : null}
      </button>
      <button className="plain-icon-button" onClick={start} aria-label={`Rename ${host.label}`} title="Rename machine">
        <Icon name="pencil" size={15} />
      </button>
    </div>
  );
}

function initials(name: string): string {
  return name.split(/[ @.]/).filter(Boolean).slice(0, 2).map(word => word[0]!.toUpperCase()).join("") || "?";
}

function Profile({ profile }: { profile?: AccountProfile }) {
  const email = profile?.email?.trim();
  const name = profile?.name?.trim() || email || "Signed in";
  return (
    <div className="profile">
      <span className="avatar" aria-hidden="true">{initials(name)}</span>
      <span className="profile-copy">
        <strong>{name}</strong>
        {email && name !== email ? <span>{email}</span> : null}
        <small>Signed in with Cloudflare</small>
      </span>
    </div>
  );
}

function MachineSettings({ workbench, onOpen, onPair }: {
  workbench: ChatWorkbench;
  onOpen: (hostId: string) => void;
  onPair?: () => void;
}) {
  return (
    <>
      <div className="preferences-machines">
        <h3>Machines</h3>
        {onPair ? <button className="pill-button" onClick={onPair}><Icon name="pair" size={16} /> Pair a host</button> : null}
      </div>
      {workbench.hostsPhase === "failed" ? <p className="panel-warning" role="alert">{workbench.failure}</p> : null}
      {workbench.hosts.length > 0 ? (
        <>
          <p className="sheet-note">Choose an online machine to start a new chat.</p>
          <div className="machine-list">
            {workbench.hosts.map(host => (
              <MachineRow key={host.hostId} host={host} selected={host.hostId === workbench.openHostId}
                onOpen={() => onOpen(host.hostId)} onRename={name => workbench.renameHost(host.hostId, name)} />
            ))}
          </div>
        </>
      ) : workbench.hostsPhase === "loaded" ? (
        <p className="sheet-note">No machines yet.{onPair ? " Pair a host to start chatting." : ""}</p>
      ) : workbench.hostsPhase === "loading" ? <p className="sheet-note" role="status">Loading machines…</p> : null}
    </>
  );
}

// MARK: - Info

function InfoPanel({ workbench, asking, working, onClose }: {
  workbench: ChatWorkbench; asking: ReadonlySet<string>; working: ReadonlySet<string>; onClose: () => void;
}) {
  const host = workbench.openHost;
  const session = workbench.selectedSession;
  const chat = session ? workbench.peekChat(session.sessionId) : null;
  const subtitle = [session?.folderName, host?.label].filter(Boolean).join(" · ") || "No host";
  const messages = chat?.transcript
    ? `${chat.transcript.messages.length}${chat.history.kind === "loadingOlder" || (chat.history.kind === "loaded" && chat.history.hasOlder) ? "+" : ""}`
    : "Not loaded";
  const now = useClock(30_000);
  const [confirmingRestart, setConfirmingRestart] = useState(false);
  const restarting = Boolean(chat?.restarting);
  const activity = host && session ? sessionActivity({ host, session }, asking, working) : null;
  const duration = session && activity ? sessionDuration(session, activity, now) : null;
  const runs = host ? sessionInfoModel(host, session?.pi) : null;
  const agentId = host && session ? sessionAgentId(host, session.sessionId, workbench.hosts) : null;
  const projects = useProjects();
  const target = session && host ? { hostId: host.hostId, sessionId: session.sessionId } : null;
  const project = target && projects.of(target);
  return (
    <aside className="panel info-panel" aria-label="Chat info">
      <header className="layer-bar top panel-header">
        <h2 className="panel-title">Chat info</h2>
        <span className="spacer" />
        <button className="circle-button" onClick={onClose} aria-label="Close chat info"><Icon name="close" size={16} /></button>
      </header>
      <div className="panel-scroll">
        <AxoMascot className="info-mascot" loading={Boolean(activity?.working && !restarting)} />
        <h2 className="info-title">{workbench.isAssistant ? "Axo assistant" : [session?.emoji, chatTitle(session)].filter(Boolean).join(" ")}</h2>
        <p className="info-subtitle">{subtitle}</p>
        <SessionInstructions key={workbench.selectedDraftKey} workbench={workbench} />
        {session && host && activity ? (
          <dl className="facts">
            {sessionInfoContext(session).map(row => <div className="info-summary" key={row.label}>
              <dt>{row.label}</dt><dd>{row.text}</dd>
            </div>)}
            {target && !workbench.isAssistant && <div><dt>Project</dt><dd className="info-project">
              {project && <ProjectLink project={project} />}
              <button className="plain-icon-button" onClick={() => projects.move([target])} aria-label="Move to project" title="Move to project">
                {project ? <Icon name="pencil" size={14} /> : "Add to project"}
              </button>
            </dd></div>}
            <div><dt>Status</dt><dd className="info-status">
              {restarting ? "Restarting…" : <><SessionMarker activity={activity} />{sessionStatusNames[activity.status]}</>}
            </dd></div>
            {session.agent ? <div><dt>Agent</dt><dd className="info-agent">
              <BrandIcon name={session.agent} />{agentLabel(session.agent)}
            </dd></div> : null}
            {runs ? <div><dt>Model</dt><dd>{runs}</dd></div> : null}
            <div><dt>Host</dt><dd>{host.label}, {host.status === "online" ? "online" : "offline"}</dd></div>
            {session.folderName ? <div><dt>Folder</dt><dd>{session.folderName}</dd></div> : null}
            <div><dt>Messages</dt><dd>{messages}</dd></div>
            {duration && duration.since > 0 ? (
              <div>
                <dt>{duration.kind === "working" ? "Working for" : "Idle for"}</dt>
                <dd title={duration.title}>{duration.label === "now" ? "<1m" : duration.label}</dd>
              </div>
            ) : null}
            {agentId && <AgentId key={agentId} value={agentId} />}
          </dl>
        ) : (
          <p className="panel-note centered">Nothing here yet. Send a message and this chat starts on your host.</p>
        )}
        {session && host && !workbench.readOnly ? (
          <div className="grouped info-actions">
            <button className="grouped-row nav-row" disabled={restarting || host.status !== "online"} onClick={() => setConfirmingRestart(true)}>
              {restarting ? <span className="spinner" aria-hidden="true" /> : <Icon name="restart" size={18} />}
              <span className="grouped-label">{restarting ? "Restarting Pi…" : "Restart Pi"}</span>
            </button>
          </div>
        ) : null}
      </div>
      {confirmingRestart && session ? (
        <Alert
          title="Restart Pi?"
          message={activity?.working
            ? "The reply it is writing stops. The conversation and the messages waiting for it are kept."
            : "Pi starts again on the same conversation. Messages waiting for it are kept."}
          confirm="Restart"
          cancel="Cancel"
          destructive={Boolean(activity?.working)}
          onConfirm={() => {
            setConfirmingRestart(false);
            void workbench.restart(session.sessionId);
          }}
          onCancel={() => setConfirmingRestart(false)}
        />
      ) : null}
    </aside>
  );
}

function AgentId({ value }: { value: string }) {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopyState("copied");
    } catch { setCopyState("failed"); }
  }
  return <div className="info-summary info-agent-id">
    <dt>Agent ID<button className="plain-icon-button" onClick={() => void copy()} aria-label="Copy Agent ID" title="Copy Agent ID">
      <Icon name={copyState === "copied" ? "check" : "copy"} size={14} />
    </button></dt>
    <dd className="mono">{value}</dd>
    {copyState !== "idle" && <dd role="status">{copyState === "copied" ? "Copied" : "Copy unavailable. Select the ID to copy it."}</dd>}
  </div>;
}

// MARK: - Sheets

function Sheet({ title, onClose, onBack, children }: { title: string; onClose: () => void; onBack?: () => void; children: ReactNode }) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);
  return (
    <div className="sheet-backdrop" onClick={onClose}>
      <section className="sheet" role="dialog" aria-modal="true" aria-label={title} onClick={event => event.stopPropagation()}>
        <header className="sheet-header">
          {onBack
            ? <button className="circle-button" onClick={onBack} aria-label="Back"><Icon name="chevronLeft" size={16} /></button>
            : <span className="circle-placeholder" />}
          <h2>{title}</h2>
          <button className="circle-button" onClick={onClose} aria-label={`Close ${title}`}><Icon name="close" size={16} /></button>
        </header>
        {children}
      </section>
    </div>
  );
}

function ThemePreview({ theme }: { theme: Appearance }) {
  const preview = (
    <svg viewBox="0 0 176 92" preserveAspectRatio="none" fill="currentColor">
      <rect width="49" height="92" opacity=".06" />
      <rect x="6" y="23" width="37" height="11" rx="3" opacity=".12" />
      <path d="M11 14h21m-21 15h26m-26 13h15m-15 12h22M64 41h77M64 51h52"
        fill="none" stroke="currentColor" strokeWidth="4" strokeLinecap="round" opacity=".28" />
      <rect x="101" y="12" width="61" height="16" rx="6" fill="#548efa" opacity=".23" />
      <rect x="63" y="67" width="99" height="15" rx="6" opacity=".09" />
    </svg>
  );
  return (
    <span className={`theme-preview ${theme}`} aria-hidden="true">
      {preview}
      {theme === "system" ? preview : null}
    </span>
  );
}

const settingsSections = [
  { title: "General", icon: "gear" },
  { title: "Chats", icon: "chat" },
  { title: "Projects", icon: "folder" },
  { title: "Machines", icon: "desktop" },
] as const;
type SettingsSection = typeof settingsSections[number]["title"] | "Providers";

function useModalDialog() {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  return dialog;
}

function ChatActionDialog({ workbench, action, onClose }: {
  workbench: ChatWorkbench;
  action: ChatRowAction;
  onClose: () => void;
}) {
  const dialog = useModalDialog();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { kind, entry } = action;
  const { host, session } = entry;
  const id = session.sessionId;
  const chat = workbench.peekChat(id);
  const problem = workbench.chatActionError(host, id);
  const label = { fork: "Fork", restart: "Restart", archive: "Archive" }[kind];
  const destinations = workbench.hosts.filter(candidate => candidate.hostId !== host.hostId);
  const ready = workbench.openHostId === host.hostId && workbench.forkHistory?.sessionId === id;
  const dismiss = () => { if (!busy) onClose(); };

  async function confirm() {
    if (busy || problem) return;
    setBusy(true);
    setError(null);
    const ok = kind === "archive" ? await workbench.archive(entry) : await workbench.restart(id, host);
    if (ok) onClose();
    else {
      setBusy(false);
      setError(workbench.failure ?? "Could not reach this chat.");
    }
  }

  return (
    <dialog ref={dialog} className="alert chat-action" aria-labelledby="chat-action-title"
      onKeyDown={event => event.stopPropagation()} onCancel={event => { event.preventDefault(); dismiss(); }}>
      <div className="alert-copy">
        <h2 id="chat-action-title">{label} “{chatTitle(session)}”?</h2>
        {kind === "fork" ? (
          <>
            <p>Copy the conversation from {host.label} to another computer. Project files stay on the original computer.</p>
            {problem ? null : !destinations.some(candidate => candidate.status === "online") ? (
              <p role="status">Bring another computer online to fork this chat.</p>
            ) : !ready ? (
              <p role="status">{chat?.history.kind === "failed" ? chat.history.message : "Loading the latest conversation…"}</p>
            ) : null}
            {destinations.map(candidate => (
              <button key={candidate.hostId} className="host-menu-item" disabled={!!problem || !ready || candidate.status !== "online"}
                onClick={() => { onClose(); workbench.chooseHost(candidate.hostId); }}>
                <Icon name={hostIcon(candidate)} size={16} />
                <span className="host-picker-label">{candidate.label}</span>
                <small>{candidate.status === "online" ? "Online" : "Offline"}</small>
              </button>
            ))}
          </>
        ) : (
          <p>{kind === "archive"
            ? `This closes the chat on ${host.label} and stops its running processes. The conversation stays in the archive.`
            : `This stops any current reply and restarts the agent on ${host.label}. The conversation and queued messages are kept.`}</p>
        )}
        {!busy && (problem || error) ? <p role="alert">{problem || error}</p> : null}
      </div>
      <div className="alert-buttons">
        <button disabled={busy} onClick={dismiss}>Cancel</button>
        {kind !== "fork" ? (
          <button className="destructive" disabled={busy || !!problem} onClick={confirm}>
            {busy ? (kind === "archive" ? "Archiving…" : "Restarting…") : label}
          </button>
        ) : null}
      </div>
    </dialog>
  );
}

function BuildUpdateBanner({ blockedReason, hasAttachments, onReload, onDismiss }: {
  blockedReason: string | null;
  hasAttachments: boolean;
  onReload: () => void;
  onDismiss: () => void;
}) {
  const detail = blockedReason
    ? ` · ${blockedReason}`
    : hasAttachments
      ? " · Reloading clears attached files"
      : "";
  return (
    <div className="update-banner" role="region" aria-label="New version available">
      <span className="update-banner-copy">New version available{detail}</span>
      <button
        type="button"
        className="update-banner-reload"
        disabled={Boolean(blockedReason)}
        title={blockedReason ?? undefined}
        onClick={onReload}
      >
        Reload
      </button>
      <button
        type="button"
        className="plain-icon-button update-banner-dismiss"
        onClick={onDismiss}
        aria-label="Dismiss update notice"
        title="Dismiss"
      >
        <Icon name="close" size={14} />
      </button>
    </div>
  );
}

function SettingsSheet({ section, onSection, profile, appearance, onAppearance, onClose, onEscape, onSignOut, onIntegrations, hasProviders, providersPanel, projectsPanel, updateAvailable, reloadBlockedReason, hasAttachments, onReload, children }: {
  section: SettingsSection;
  onSection: (section: SettingsSection) => void;
  profile?: AccountProfile;
  appearance: Appearance;
  onAppearance: (value: Appearance) => void;
  onClose: () => void;
  onEscape?: () => boolean;
  onSignOut?: () => void;
  onIntegrations?: () => void;
  hasProviders?: boolean;
  providersPanel?: ReactNode;
  projectsPanel: ReactNode;
  updateAvailable?: boolean;
  reloadBlockedReason?: string | null;
  hasAttachments?: boolean;
  onReload?: () => void;
  children: ReactNode;
}) {
  const dialog = useModalDialog();
  return (
    <dialog className="preferences" ref={dialog} aria-labelledby="settings-title"
      onCancel={event => {
        if (onEscape?.()) { event.preventDefault(); return; }
        onClose();
      }}
      onKeyDown={event => event.stopPropagation()} onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="preferences-layout">
        <header className="preferences-header">
          <h2 id="settings-title">Settings</h2>
          <button className="circle-button" onClick={onClose} aria-label="Close Settings"><Icon name="close" size={18} /></button>
        </header>
        <nav aria-label="Settings sections">
          {settingsSections.map(({ title, icon }) => (
            <button key={title} aria-current={section === title ? "page" : undefined} onClick={() => onSection(title)}>
              <Icon name={icon} size={17} />{title}
            </button>
          ))}
          {hasProviders ? (
            <button aria-current={section === "Providers" ? "page" : undefined} onClick={() => onSection("Providers")}>
              <Icon name="cloud" size={17} />Providers
            </button>
          ) : null}
          {onIntegrations ? (
            <button onClick={onIntegrations}><Icon name="plug" size={17} />Integrations<span className="spacer" /><Icon name="chevronRight" size={14} /></button>
          ) : null}
        </nav>
        <span className="preferences-build">
          Axo Web · {__AXO_WEB_BUILD__}
          {updateAvailable && onReload ? (
            <> · <button type="button" className="link" disabled={Boolean(reloadBlockedReason)} onClick={onReload}>
              {reloadBlockedReason
                ? "Update ready (finish active work)"
                : hasAttachments
                  ? "Reload for update (clears attached files)"
                  : "Reload for update"}
            </button></>
          ) : null}
        </span>
        <section className="preferences-content" key={section} aria-label={section}>
          {section === "General" ? (
            <>
              <h3>General</h3>
              <div className="preferences-account">
                <Profile profile={profile} />
                {onSignOut ? <button className="pill-button" onClick={onSignOut}><Icon name="signOut" size={16} /> Sign out</button> : null}
              </div>
              {onSignOut ? <p className="sheet-note">Signing out ends this browser's session. Your hosts and conversations stay on your account.</p> : null}
              <h4 id="appearance">Appearance</h4>
              <div className="preferences-themes" role="radiogroup" aria-labelledby="appearance">
                {(["system", "light", "dark"] as const).map(theme => (
                  <label key={theme}>
                    <input type="radio" name="appearance" value={theme} checked={theme === appearance} onChange={() => onAppearance(theme)} />
                    <ThemePreview theme={theme} />
                    {theme}
                  </label>
                ))}
              </div>
              <NotificationSettings />
              <InstallAppSettings />
            </>
          ) : section === "Chats" ? <ChatListSettings /> : section === "Projects" ? projectsPanel : section === "Providers" ? providersPanel : children}
        </section>
      </div>
    </dialog>
  );
}

/** Find a chat by its title or folder across computers. */
function SearchSheet({ workbench, asking, working, onClose, onChoose }: {
  asking: ReadonlySet<string>;
  working: ReadonlySet<string>;
  workbench: ChatWorkbench;
  onClose: () => void;
  onChoose: (hostId: string, sessionId: string) => void;
}) {
  const dialog = useModalDialog();
  const input = useRef<HTMLInputElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const words = query.trim().toLowerCase();
  const { seen } = useChatListStore();
  const chats = workbench.recentChats;
  const { of } = useProjects();
  const matches = useMemo(() => {
    if (!words) return chats.slice(0, 8);
    const filter = projectSearch(words);
    return chats.filter(entry => {
      const project = of(projectRef(entry));
      if (!filter.matches(project)) return false;
      const text = [chatTitle(entry.session), entry.session.folderName, entry.host.label, project?.name].join(" ").toLowerCase();
      return filter.terms.every(term => text.includes(term));
    });
  }, [chats, words, of]);
  // Keep the selected chat through incoming updates that change the order.
  const index = selected ? Math.max(0, matches.findIndex(entry => chatKey(entry) === selected)) : 0;
  const current = matches[index];
  const now = useClock(30_000);

  function changeQuery(value: string) {
    setQuery(value);
    setSelected(null);
    if (results.current) results.current.scrollTop = 0;
  }

  return (
    <dialog className="chat-search" ref={dialog} aria-label="Search" onCancel={onClose}
      onKeyDown={event => {
        if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey
          && !event.repeat && !event.nativeEvent.isComposing && event.key.toLowerCase() === "k") {
          event.preventDefault();
          event.stopPropagation();
          onClose();
          return;
        }
        event.stopPropagation();
      }} onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="search-layout">
        <header className="search-bar">
          <Icon name="search" size={20} />
          <input ref={input} autoFocus value={query} onChange={event => changeQuery(event.target.value)}
            placeholder="Search chats or filter by project:spock" aria-label="Search chats" autoCapitalize="off" autoCorrect="off"
            spellCheck={false} aria-controls="chat-results" aria-activedescendant={current ? `chat-match-${index}` : undefined}
            onKeyDown={event => {
              if (!current || event.nativeEvent.isComposing) return;
              if (event.key === "Enter") onChoose(current.host.hostId, current.session.sessionId);
              if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
              event.preventDefault();
              const next = Math.max(0, Math.min(matches.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)));
              setSelected(chatKey(matches[next]!));
              results.current?.children[next]?.scrollIntoView({ block: "nearest" });
            }} />
          {query ? (
            <button className="plain-icon-button" onClick={() => { changeQuery(""); input.current?.focus(); }} aria-label="Clear search">
              <Icon name="closeCircle" size={17} />
            </button>
          ) : null}
          <button className="plain-icon-button search-close" onClick={onClose} aria-label="Close Search">
            <kbd>Esc</kbd><Icon name="close" size={18} />
          </button>
        </header>
        <div className="search-results" id="chat-results" role="group" aria-label={words ? "Search results" : "Recent chats"} ref={results}>
          {matches.map((entry, position) => {
            const { host, session } = entry;
            const title = chatTitle(session);
            const detail = [of(projectRef(entry))?.name, session.folderName, host.label].filter(Boolean).join(" · ");
            const activity = sessionActivity(entry, asking, working);
            const duration = sessionDuration(session, activity, now);
            return (
              <button key={chatKey(entry)} id={`chat-match-${position}`} className="search-result" title={`${title} — ${detail}`}
                aria-current={position === index ? "true" : undefined} onClick={() => onChoose(host.hostId, session.sessionId)}>
                <span className="search-result-copy">
                  <span>{title}</span>
                  <small>{detail}</small>
                </span>
                {session.agent ? <AgentLogo agent={session.agent} /> : null}
                <span className="search-age" title={duration.title || undefined}>{duration.label}</span>
                <span className="search-marker">
                  <SessionMarker activity={activity} unread={seen.isUnseen(entry)} durationTitle={duration.title} />
                </span>
              </button>
            );
          })}
          {!current ? (
            <div className="search-empty">
              <strong>{words ? "No matching chats" : "No recent chats"}</strong>
              <span>{words ? "Try a different chat or folder name." : "Your chats will appear here."}</span>
            </div>
          ) : null}
        </div>
        <footer className="search-footer">
          <span role="status">{words ? `${matches.length} ${matches.length === 1 ? "result" : "results"}` : "Recent chats"}</span>
          {current ? <span aria-hidden="true"><kbd>↑</kbd><kbd>↓</kbd> Navigate <kbd>↵</kbd> Open</span> : null}
        </footer>
      </div>
    </dialog>
  );
}

type Pairing =
  | { kind: "creating" }
  | { kind: "waiting"; code: string; expiresAt: number }
  | { kind: "linked"; label: string }
  | { kind: "expired" }
  | { kind: "failed"; message: string };

/** The signed Mac app, zipped; the site serves it (`sites/axo.leostera.dev/src/install.ts`). */
const MAC_APP_DOWNLOAD = "/cdn/Axo.app.zip";

/**
 * Installs Axo on a Mac from this site and opens `code` in it. Preferred over the download: a
 * browser-downloaded app is quarantined, so Gatekeeper asks about it on first open.
 */
function installCommand(code: string): string {
  return `curl -fsSL '${window.location.origin}/install?code=${code}' | sh`;
}

/** A one-time code for a Mac to redeem; says so when a new Mac shows up on the account. */
function PairMacSheet({ workbench, pairingUrl, onClose }: { workbench: ChatWorkbench; pairingUrl: string; onClose: () => void }) {
  const [pairing, setPairing] = useState<Pairing>({ kind: "creating" });
  const [now, setNow] = useState(Date.now());
  const [copied, setCopied] = useState(false);
  const [copiedInstall, setCopiedInstall] = useState(false);
  const known = useRef(new Set(workbench.hosts.map(host => host.hostId)));

  const create = async () => {
    setPairing({ kind: "creating" });
    known.current = new Set(workbench.hosts.map(host => host.hostId));
    try {
      const response = await fetch(pairingUrl, { method: "POST", credentials: "include", cache: "no-store" });
      const result = hostPairingCreateResultSchema.safeParse(await response.json());
      if (!response.ok || !result.success) throw new Error(response.status === 429 ? "Too many codes. Wait a minute and try again." : `Could not make a code (${response.status}).`);
      setPairing({ kind: "waiting", code: result.data.code, expiresAt: Date.parse(result.data.expiresAt) });
    } catch (error) {
      setPairing({ kind: "failed", message: error instanceof Error ? error.message : "Could not make a code." });
    }
  };

  // Once per sheet: a code is a rate-limited request (React's strict mode runs effects twice).
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void create();
  }, []);

  useEffect(() => {
    if (pairing.kind !== "waiting") return;
    const tick = window.setInterval(() => setNow(Date.now()), 1_000);
    const poll = window.setInterval(() => void workbench.refreshHosts(), PAIRING_POLL_MS);
    return () => {
      window.clearInterval(tick);
      window.clearInterval(poll);
    };
  }, [pairing.kind, workbench]);

  useEffect(() => {
    if (pairing.kind !== "waiting") return;
    const fresh = workbench.hosts.find(host => !known.current.has(host.hostId));
    if (fresh) setPairing({ kind: "linked", label: fresh.label });
    else if (now >= pairing.expiresAt) setPairing({ kind: "expired" });
  }, [workbench.version, now, pairing]);

  const remaining = pairing.kind === "waiting" ? Math.max(0, Math.round((pairing.expiresAt - now) / 1000)) : 0;
  const copy = async (code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  const copyInstall = async (command: string) => {
    try {
      await navigator.clipboard.writeText(command);
      setCopiedInstall(true);
    } catch {
      setCopiedInstall(false);
    }
  };

  return (
    <Sheet title="Pair a host" onClose={onClose}>
      <div className="pairing">
        {pairing.kind === "creating" ? (
          <>
            <AxoMascot className="pairing-mascot" loading />
            <p className="pairing-note">Getting a code…</p>
          </>
        ) : null}
        {pairing.kind === "waiting" ? (
          <>
            <p className="pairing-note">On your host, open Axo → Settings → Remote Access, and enter this code.</p>
            <strong className="pairing-code" aria-label="Pairing code">{pairing.code}</strong>
            <p className="pairing-countdown">Expires in {Math.floor(remaining / 60)}:{String(remaining % 60).padStart(2, "0")}</p>
            <div className="pairing-actions">
              <button className="bordered-button" onClick={() => void copy(pairing.code)}><Icon name={copied ? "check" : "copy"} size={17} /> {copied ? "Copied" : "Copy"}</button>
              <a className="bordered-button" href={`axo://pair/${pairing.code}`}><Icon name="laptop" size={17} /> Open in Axo</a>
            </div>
            <p className="pairing-waiting"><span className="spinner" aria-hidden="true" /> Waiting for your host…</p>
            <div className="pairing-install">
              <p className="pairing-note">No Axo on that host yet? The Terminal command installs Axo on macOS, starts it and fills in this code.</p>
              <code className="pairing-command">{installCommand(pairing.code)}</code>
              <div className="pairing-actions">
                <button className="bordered-button" onClick={() => void copyInstall(installCommand(pairing.code))}><Icon name={copiedInstall ? "check" : "terminal"} size={17} /> {copiedInstall ? "Copied" : "Copy command"}</button>
                <a className="bordered-button" href={MAC_APP_DOWNLOAD} download><Icon name="pair" size={17} /> Download Axo</a>
              </div>
            </div>
          </>
        ) : null}
        {pairing.kind === "linked" ? (
          <>
            <AxoMascot className="pairing-mascot" />
            <strong className="pairing-done">{pairing.label} is paired</strong>
            <p className="pairing-note">Its chats are in the menu now.</p>
            <button className="pill-button primary" onClick={onClose}>Done</button>
          </>
        ) : null}
        {pairing.kind === "expired" || pairing.kind === "failed" ? (
          <>
            <strong className="pairing-done">{pairing.kind === "expired" ? "The code expired" : "No code"}</strong>
            <p className="pairing-note">{pairing.kind === "expired" ? "Codes last ten minutes. Get a new one and enter it on your host." : pairing.message}</p>
            <button className="pill-button primary" onClick={() => void create()}>Get a new code</button>
          </>
        ) : null}
      </div>
    </Sheet>
  );
}

/** Whether the page is in front of the person: shown and focused, so what it shows is seen. */
function usePageVisible(): boolean {
  const read = () => document.visibilityState === "visible" && document.hasFocus();
  const [visible, setVisible] = useState(read);
  useEffect(() => {
    const update = () => setVisible(read());
    document.addEventListener("visibilitychange", update);
    window.addEventListener("focus", update);
    window.addEventListener("blur", update);
    return () => {
      document.removeEventListener("visibilitychange", update);
      window.removeEventListener("focus", update);
      window.removeEventListener("blur", update);
    };
  }, []);
  return visible;
}
