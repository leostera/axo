import { createContext, useContext, useEffect, useRef, useState } from "react";
import {
  clampWebviewHeight,
  handleMcpAppMessage,
  mcpAppDefaultResourceUrl,
  mcpAppHostContextNotification,
  mcpAppResourceCspSchema,
  mcpAppResourceMetaSchema,
  mcpfsUiResourceResponseSchema,
  sanitizeMcpAppResourceUrl,
  WEBVIEW_LIMITS,
  webviewDocument,
  webviewOpenUrl,
  type McpAppDisplayMode,
  type McpAppModelContextUpdate,
  type McpAppResourceMeta,
  type McpAppToolAllowlist,
  type McpAppUserMessage,
  type WebviewDetails,
  type WebviewTheme,
} from "@axo/protocol";
import type { McpAppWidget } from "./mcp-apps.ts";

const confirmedHosts = new Set<string>();
const darkQuery = "(prefers-color-scheme: dark)";
const motionQuery = "(prefers-reduced-motion: reduce)";
const HTML_MIME_RE = /^text\/html(?:;|$)/i;
const JSON_MIME_RE = /^application\/(?:[a-z0-9.+-]+\+)?json(?:;|$)/i;

export interface McpAppToolCallRequest {
  readonly name: string;
  readonly arguments: Record<string, unknown>;
  readonly uri: string;
  readonly server?: string;
  readonly toolName?: string;
}

export interface McpAppHostBridge {
  readonly callTool?: (request: McpAppToolCallRequest) => Promise<unknown>;
  readonly sendMessage?: (text: string) => Promise<boolean> | boolean;
  readonly updateModelContext?: (update: McpAppModelContextUpdate & { uri: string }) => Promise<void> | void;
}

/** Conversation-level bridge providing authenticated tool calls and message forwarding for MCP Apps. */
export const McpAppHostBridgeContext = createContext<McpAppHostBridge | null>(null);

function currentTheme(): WebviewTheme {
  const root = document.documentElement;
  const style = getComputedStyle(root);
  const dark = root.dataset.appearance === "dark" || (root.dataset.appearance !== "light" && matchMedia(darkQuery).matches);
  return {
    scheme: dark ? "dark" : "light",
    reducedMotion: matchMedia(motionQuery).matches,
    vars: {
      "--fg": style.getPropertyValue("--text").trim(),
      "--bg": "transparent",
      "--muted": dark ? "#b0b0ba" : "#595962",
      "--accent": dark ? "#77b9ff" : "#005abb",
      "--border": style.getPropertyValue("--separator").trim(),
      "--font": style.fontFamily,
      "--mono": "ui-monospace, SFMono-Regular, Menlo, monospace",
      "--radius": "12px",
    },
  };
}

type Source = "account" | "standalone" | { shareId: string };

interface LoadedResource {
  html: string;
  meta?: McpAppResourceMeta;
  /** True only when the resource was verified against an authoritative `mcpfs` server binding. */
  verifiedMcpfsServer: boolean;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseMetaObject(raw: unknown): McpAppResourceMeta | undefined {
  const obj = asObject(raw);
  if (!obj) return undefined;
  const strict = mcpAppResourceMetaSchema.safeParse(obj);
  if (strict.success) return strict.data;
  const picked: Record<string, unknown> = {};
  if (obj.csp !== undefined) {
    const csp = mcpAppResourceCspSchema.safeParse(obj.csp);
    if (csp.success) picked.csp = csp.data;
  }
  if (typeof obj.prefersBorder === "boolean") picked.prefersBorder = obj.prefersBorder;
  if (typeof obj.domain === "string" && obj.domain.trim()) picked.domain = obj.domain.trim().slice(0, 255);
  return Object.keys(picked).length ? (picked as McpAppResourceMeta) : undefined;
}

function decodeBase64Html(blob: string): string {
  const cleaned = blob.replace(/\s+/g, "");
  if (!cleaned || cleaned.length > Math.ceil((WEBVIEW_LIMITS.fileBytes * 4) / 3) + 16) {
    throw new Error("size");
  }
  const binary = atob(cleaned);
  if (binary.length > WEBVIEW_LIMITS.fileBytes) throw new Error("size");
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

async function fetchAssetHtml(
  asset: string,
  expectedSize: number | undefined,
  source: Source,
  signal: AbortSignal,
): Promise<string> {
  const hex = asset.slice(7);
  const get = (path: string, credentials: RequestCredentials) =>
    fetch(path, { credentials, redirect: "error", signal });
  const account = () => get(`/api/v1/account/assets/${hex}`, "include");
  let response = source === "account"
    ? await account()
    : source === "standalone"
      ? await get(`/api/public-widgets/${hex}`, "omit")
      : await get(`/api/public-sessions/${encodeURIComponent(source.shareId)}/widgets/${hex}`, "omit");
  // Old standalone links may name a private account asset. Never fall back from a share.
  if (source === "standalone" && response.status === 404) response = await account();
  const contentType = response.headers.get("content-type")?.trim() ?? "";
  if (
    !response.ok ||
    !/^attachment(?:;|$)/i.test(response.headers.get("content-disposition") ?? "") ||
    !HTML_MIME_RE.test(contentType)
  ) {
    throw new Error("unavailable");
  }
  const bytes = await response.arrayBuffer();
  if ((expectedSize && bytes.byteLength !== expectedSize) || bytes.byteLength > WEBVIEW_LIMITS.fileBytes) {
    throw new Error("size");
  }
  return new TextDecoder().decode(bytes);
}

function serversMatch(expected: string | undefined, actual: string | undefined): boolean {
  if (!expected || !actual) return false;
  return expected.trim().toLowerCase() === actual.trim().toLowerCase();
}

async function fetchProxyResource(
  app: McpAppWidget,
  signal: AbortSignal,
): Promise<LoadedResource> {
  const rawUrl = app.resourceUrl ?? mcpAppDefaultResourceUrl(app.uri, app.server);
  const url = sanitizeMcpAppResourceUrl(rawUrl);
  if (!url) {
    throw new Error("invalid-resource-url");
  }
  const response = await fetch(url, { credentials: "same-origin", redirect: "error", signal });
  if (!response.ok) throw new Error("unavailable");
  const contentType = response.headers.get("content-type")?.trim() ?? "";

  if (JSON_MIME_RE.test(contentType)) {
    const json = asObject(await response.json());
    if (!json) throw new Error("invalid-resource");
    // 1. Official Axo Worker mcpfs UI resource proxy response: { uri, server?, mimeType, html, ui? }
    const directUi = mcpfsUiResourceResponseSchema.safeParse(json);
    if (directUi.success) {
      if (directUi.data.uri !== app.uri) throw new Error("server-mismatch");
      if (app.server || app.upstreamSource === "mcpfs") {
        if (!serversMatch(app.server, directUi.data.server)) {
          throw new Error("server-mismatch");
        }
      }
      if (!HTML_MIME_RE.test(directUi.data.mimeType.trim())) throw new Error("unsupported-mime");
      if (new TextEncoder().encode(directUi.data.html).byteLength > WEBVIEW_LIMITS.fileBytes) throw new Error("size");
      const resourceMeta = directUi.data.ui;
      const mergedMeta: McpAppResourceMeta | undefined = resourceMeta || app.meta
        ? { ...app.meta, ...resourceMeta, ...(resourceMeta?.csp ?? app.meta?.csp ? { csp: resourceMeta?.csp ?? app.meta?.csp } : {}) }
        : undefined;
      return {
        html: directUi.data.html,
        meta: mergedMeta,
        verifiedMcpfsServer: app.upstreamSource === "mcpfs" && serversMatch(app.server, directUi.data.server),
      };
    }
    // Validated mcpfs widgets must receive the official gateway-stamped resource envelope.
    if (app.upstreamSource === "mcpfs") throw new Error("server-mismatch");
    // 2. Standard MCP ReadResourceResult: { contents: [{ uri, mimeType, text|blob, _meta: { ui } }] }
    const contents = Array.isArray(json.contents) ? json.contents : null;
    const entry = contents ? asObject(contents[0]) : json;
    if (!entry) throw new Error("empty-resource");
    const mimeType = typeof entry.mimeType === "string" ? entry.mimeType.trim() : "";
    if (mimeType && !HTML_MIME_RE.test(mimeType)) throw new Error("unsupported-mime");
    let html: string;
    if (typeof entry.text === "string") {
      html = entry.text;
    } else if (typeof entry.html === "string") {
      html = entry.html;
    } else if (typeof entry.blob === "string") {
      html = decodeBase64Html(entry.blob);
    } else {
      throw new Error("missing-html");
    }
    if (new TextEncoder().encode(html).byteLength > WEBVIEW_LIMITS.fileBytes) throw new Error("size");
    const rawMetaObj = asObject(entry._meta);
    const uiMeta = asObject(rawMetaObj?.ui)
      ?? asObject(rawMetaObj?.["io.modelcontextprotocol/ui"])
      ?? asObject(entry.ui)
      ?? asObject(entry.meta);
    const resourceMeta = parseMetaObject(uiMeta ?? (entry.csp !== undefined ? { csp: entry.csp, prefersBorder: entry.prefersBorder } : undefined));
    const mergedMeta: McpAppResourceMeta | undefined = resourceMeta || app.meta
      ? { ...app.meta, ...resourceMeta, ...(resourceMeta?.csp ?? app.meta?.csp ? { csp: resourceMeta?.csp ?? app.meta?.csp } : {}) }
      : undefined;
    return { html, meta: mergedMeta, verifiedMcpfsServer: false };
  }

  if (app.upstreamSource === "mcpfs") throw new Error("server-mismatch");

  if (
    HTML_MIME_RE.test(contentType) &&
    /^attachment(?:;|$)/i.test(response.headers.get("content-disposition") ?? "")
  ) {
    const bytes = await response.arrayBuffer();
    if (bytes.byteLength > WEBVIEW_LIMITS.fileBytes) throw new Error("size");
    return { html: new TextDecoder().decode(bytes), meta: app.meta, verifiedMcpfsServer: false };
  }

  throw new Error("unsupported-content-type");
}

async function loadResource(
  target: { page?: WebviewDetails; app?: McpAppWidget },
  source: Source,
  signal: AbortSignal,
): Promise<LoadedResource> {
  if (target.page) {
    const html = await fetchAssetHtml(target.page.asset, target.page.size, source, signal);
    return { html, verifiedMcpfsServer: false };
  }
  const app = target.app;
  if (!app) throw new Error("missing-target");
  if (app.inlineHtml !== undefined) {
    return {
      html: app.inlineHtml,
      meta: app.meta,
      verifiedMcpfsServer: app.upstreamSource === "mcpfs" && Boolean(app.server && app.uri),
    };
  }
  if (app.asset && app.upstreamSource !== "mcpfs") {
    const html = await fetchAssetHtml(app.asset, app.size, source, signal);
    return { html, meta: app.meta, verifiedMcpfsServer: false };
  }
  if (source !== "account") throw new Error("unavailable");
  return fetchProxyResource(app, signal);
}

interface WidgetSurfaceProps {
  page?: WebviewDetails;
  app?: McpAppWidget;
  source: Source;
  near?: boolean;
  displayMode?: McpAppDisplayMode;
  onDisplayModeChange?: (mode: "inline" | "fullscreen") => void;
  onMeta?: (meta: McpAppResourceMeta | undefined) => void;
  onToolCall?: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  allowedTools?: McpAppToolAllowlist;
  onMessage?: (message: McpAppUserMessage) => boolean | void | Promise<boolean | void>;
  onUpdateModelContext?: (context: McpAppModelContextUpdate) => void | Promise<void>;
}

/** Loads attachment/resource bytes, never an authenticated URL, into a unique opaque origin. */
function WidgetSurface({
  page,
  app,
  source,
  near = true,
  displayMode: controlledDisplayMode,
  onDisplayModeChange,
  onMeta,
  onToolCall,
  allowedTools,
  onMessage,
  onUpdateModelContext,
}: WidgetSurfaceProps) {
  const bridge = useContext(McpAppHostBridgeContext);
  const frame = useRef<HTMLIFrameElement>(null);
  const reservedHeight = page?.height ?? app?.height ?? WEBVIEW_LIMITS.defaultHeight;
  const alt = page?.alt ?? app?.alt ?? "Interactive widget";
  const standalone = source === "standalone";
  const shareId = typeof source === "object" ? source.shareId : null;
  const effectiveDisplayMode: McpAppDisplayMode = standalone ? "fullscreen" : (controlledDisplayMode ?? "inline");
  const availableDisplayModes: McpAppDisplayMode[] = standalone ? ["fullscreen"] : ["inline", "fullscreen"];

  const [height, setHeight] = useState(reservedHeight);
  const [attempt, setAttempt] = useState(0);

  const displayModeRef = useRef<McpAppDisplayMode>(effectiveDisplayMode);
  displayModeRef.current = effectiveDisplayMode;
  const mcpAppProtocolRef = useRef(false);
  const toolBridgeVerifiedRef = useRef(false);
  const callbacksRef = useRef({
    bridge,
    app,
    onDisplayModeChange,
    onMeta,
    onToolCall,
    allowedTools,
    onMessage,
    onUpdateModelContext,
  });
  callbacksRef.current = {
    bridge,
    app,
    onDisplayModeChange,
    onMeta,
    onToolCall,
    allowedTools,
    onMessage,
    onUpdateModelContext,
  };

  // Push displayMode changes to the running iframe without reloading srcdoc.
  useEffect(() => {
    const node = frame.current;
    if (!node?.contentWindow) return;
    node.contentWindow.postMessage(
      mcpAppHostContextNotification(currentTheme(), {
        displayMode: effectiveDisplayMode,
        availableDisplayModes,
      }),
      "*",
    );
  }, [effectiveDisplayMode, standalone]);

  const identityKey = page?.asset ?? `${app?.upstreamSource ?? ""}:${app?.server ?? ""}:${app?.uri ?? ""}:${app?.asset ?? ""}:${app?.resourceUrl ?? ""}:${app?.inlineHtml ? "inline" : ""}`;
  const expectedSize = page?.size ?? app?.size ?? 0;
  const [failure, setFailure] = useState<{ key: string; kind: "load" | "verification" } | null>(null);
  const failed = failure?.key === identityKey ? failure.kind : null;

  useEffect(() => {
    if (failed) return;
    const node = frame.current;
    if (!node || !near) return;
    mcpAppProtocolRef.current = false;
    toolBridgeVerifiedRef.current = false;
    const controller = new AbortController();

    const update = () => {
      const theme = currentTheme();
      node.style.colorScheme = theme.scheme;
      node.contentWindow?.postMessage({ axo: "theme", ...theme }, "*");
      node.contentWindow?.postMessage(
        mcpAppHostContextNotification(theme, {
          displayMode: displayModeRef.current,
          availableDisplayModes,
        }),
        "*",
      );
    };
    node.addEventListener("load", update);
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-appearance"] });
    const queries = [matchMedia(darkQuery), matchMedia(motionQuery)];
    queries.forEach(q => q.addEventListener("change", update));

    void loadResource({ page, app: callbacksRef.current.app }, source, controller.signal)
      .then(({ html, meta, verifiedMcpfsServer }) => {
        if (controller.signal.aborted) return;
        toolBridgeVerifiedRef.current = verifiedMcpfsServer;
        callbacksRef.current.onMeta?.(meta);
        node.srcdoc = webviewDocument(html, currentTheme(), { csp: meta?.csp });
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        toolBridgeVerifiedRef.current = false;
        setFailure({
          key: identityKey,
          kind: error instanceof Error && error.message === "server-mismatch" ? "verification" : "load",
        });
      });

    const onWindowMessage = (event: MessageEvent) => {
      if (event.source !== node.contentWindow) return;
      const data = event.data;
      const current = callbacksRef.current;
      const currentApp = current.app;

      // Never wire server tool calls or chat message sending on public/shared views.
      // For conversation-hosted apps, enable bridge.callTool ONLY for widgets constructed from
      // validated `mcpAppUpstreamDetailsSchema` details (`mcpApp: 1, source: "mcpfs"` with a server)
      // whose loaded resource server binding was verified. Static/legacy/fallback widgets keep
      // `tools/call` denied (-32601) and omit `serverTools` from `hostCapabilities`.
      const isAccount = source === "account";
      const hasToolBridge = isAccount && Boolean(
        current.onToolCall ||
        (current.bridge?.callTool &&
          currentApp?.upstreamSource === "mcpfs" &&
          Boolean(currentApp.server) &&
          Boolean(currentApp.uri) &&
          toolBridgeVerifiedRef.current),
      );
      const effectiveToolCall = hasToolBridge
        ? async (name: string, args: Record<string, unknown>) => {
          if (current.onToolCall) return current.onToolCall(name, args);
          return current.bridge!.callTool!({
            name,
            arguments: args,
            uri: currentApp?.uri ?? "",
            server: currentApp?.server,
            toolName: currentApp?.toolName,
          });
        }
        : undefined;

      const effectiveAllowedTools: McpAppToolAllowlist | undefined =
        current.allowedTools ?? currentApp?.allowedTools;

      const hasMessageBridge = isAccount && Boolean(current.onMessage || current.bridge?.sendMessage);
      const effectiveMessage = hasMessageBridge
        ? async (msg: McpAppUserMessage) => {
          if (current.onMessage) return current.onMessage(msg);
          const preview = msg.text.length > 200 ? `${msg.text.slice(0, 200)}…` : msg.text;
          if (!window.confirm(`Send message from widget to chat?\n\n${preview}`)) return false;
          return current.bridge!.sendMessage!(msg.text);
        }
        : undefined;

      const effectiveModelContext = isAccount && (current.onUpdateModelContext || current.bridge?.updateModelContext)
        ? (ctx: McpAppModelContextUpdate) => {
          if (current.onUpdateModelContext) return current.onUpdateModelContext(ctx);
          return current.bridge?.updateModelContext?.({ ...ctx, uri: currentApp?.uri ?? "" });
        }
        : undefined;

      if (handleMcpAppMessage(data, {
        reservedHeight,
        getTheme: currentTheme,
        getDisplayMode: () => displayModeRef.current,
        availableDisplayModes,
        toolInfo: currentApp?.toolName
          ? { ...(currentApp.callId ? { id: currentApp.callId } : {}), tool: { name: currentApp.toolName } }
          : undefined,
        getToolInput: () => currentApp?.toolInput ?? (currentApp?.toolName ? {} : undefined),
        getToolResult: () => currentApp?.toolResult,
        allowedTools: effectiveAllowedTools,
        onInitialized: () => {
          mcpAppProtocolRef.current = true;
        },
        onResize: standalone ? undefined : (h) => {
          mcpAppProtocolRef.current = true;
          if (displayModeRef.current !== "fullscreen") setHeight(h);
        },
        onOpenLink: (url) => {
          if (!confirmHost(url)) return false;
          window.open(url, "_blank", "noopener,noreferrer");
          return true;
        },
        onRequestDisplayMode: (requested) => {
          if (standalone) return "fullscreen";
          if (requested === "inline" || requested === "fullscreen") {
            current.onDisplayModeChange?.(requested);
            return requested;
          }
          return displayModeRef.current;
        },
        onToolCall: effectiveToolCall,
        onMessage: effectiveMessage,
        onUpdateModelContext: effectiveModelContext,
        postMessage: (payload) => node.contentWindow?.postMessage(payload, "*"),
      })) {
        return;
      }

      if (!standalone && displayModeRef.current !== "fullscreen" && !mcpAppProtocolRef.current && data?.axo === "size") {
        setHeight(clampWebviewHeight(data.height, reservedHeight));
      }
      if (data?.axo === "open") {
        const url = webviewOpenUrl(data.url);
        if (url && confirmHost(url)) window.open(url, "_blank", "noopener,noreferrer");
      }
      if (!standalone && data?.axo === "escape" && displayModeRef.current === "fullscreen") {
        current.onDisplayModeChange?.("inline");
      }
    };
    window.addEventListener("message", onWindowMessage);
    return () => {
      toolBridgeVerifiedRef.current = false;
      controller.abort();
      observer.disconnect();
      queries.forEach(q => q.removeEventListener("change", update));
      node.removeEventListener("load", update);
      window.removeEventListener("message", onWindowMessage);
    };
  }, [identityKey, reservedHeight, expectedSize, standalone, shareId, near, attempt, failed]);

  if (!near) return <div className="agent-page-fallback" style={{ height }}>{alt}</div>;
  if (failed) {
    const failureText = failed === "verification"
      ? "This widget could not be verified for its MCP server and was not loaded."
      : app?.uploadPending
        ? "This widget is still uploading or could not be loaded."
        : "This widget could not be loaded.";
    return (
      <div className="agent-page-fallback">
        <p>{failureText} {alt}</p>
        <button type="button" className="agent-page-retry" onClick={() => { setFailure(null); setAttempt(n => n + 1); }}>Retry</button>
      </div>
    );
  }
  const fillViewport = standalone || effectiveDisplayMode === "fullscreen";
  return (
    <iframe
      ref={frame}
      title={alt}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      style={fillViewport ? undefined : { height }}
    />
  );
}

export interface WidgetFrameProps {
  page?: WebviewDetails;
  app?: McpAppWidget;
  openHref?: string;
  shareId?: string;
  rowId?: string;
  onToolCall?: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  allowedTools?: McpAppToolAllowlist;
  onMessage?: (message: McpAppUserMessage) => boolean | void | Promise<boolean | void>;
  onUpdateModelContext?: (context: McpAppModelContextUpdate) => void | Promise<void>;
}

export function WidgetFrame({
  page,
  app,
  openHref,
  shareId,
  rowId,
  onToolCall,
  allowedTools,
  onMessage,
  onUpdateModelContext,
}: WidgetFrameProps) {
  const box = useRef<HTMLElement>(null);
  const [near, setNear] = useState(false);
  const [displayMode, setDisplayMode] = useState<"inline" | "fullscreen">("inline");
  const [prefersBorder, setPrefersBorder] = useState(Boolean(app?.meta?.prefersBorder));

  useEffect(() => {
    setPrefersBorder(Boolean(app?.meta?.prefersBorder));
  }, [app?.uri, app?.meta?.prefersBorder]);

  useEffect(() => {
    const observer = new IntersectionObserver(
      ([entry]) => setNear(entry?.isIntersecting === true),
      { rootMargin: "300% 0px" },
    );
    if (box.current) observer.observe(box.current);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (displayMode !== "fullscreen") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setDisplayMode("inline");
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [displayMode]);

  const title = page?.title ?? app?.title ?? "Widget";
  const caption = page
    ? `Widget by agent · ${title}`
    : app?.upstreamSource === "mcpfs" && app.server
      ? `${app.server} · ${title}`
      : `Widget by agent · ${title}`;
  const surfaceKey = page?.asset ?? app?.uri ?? "widget";
  const className = [
    "agent-page",
    displayMode === "fullscreen" ? "agent-page-fullscreen" : "",
    prefersBorder ? "agent-page-bordered" : "",
  ].filter(Boolean).join(" ");

  return (
    <figure ref={box} className={className} data-testid="agent-page" data-row-id={rowId}>
      <div className="agent-page-header">
        <figcaption>{caption}</figcaption>
        <div className="agent-page-actions">
          <button
            type="button"
            className="agent-page-action"
            onClick={() => setDisplayMode(mode => mode === "fullscreen" ? "inline" : "fullscreen")}
            aria-label={displayMode === "fullscreen" ? "Exit fullscreen" : "Fullscreen"}
          >
            {displayMode === "fullscreen" ? "Exit fullscreen" : "Fullscreen"}
          </button>
          {openHref ? <a className="agent-page-open" href={openHref}>Open</a> : null}
        </div>
      </div>
      <WidgetSurface
        key={surfaceKey}
        page={page}
        app={app}
        near={near || displayMode === "fullscreen"}
        source={shareId ? { shareId } : "account"}
        displayMode={displayMode}
        onDisplayModeChange={setDisplayMode}
        onMeta={(meta) => {
          if (typeof meta?.prefersBorder === "boolean") setPrefersBorder(meta.prefersBorder);
        }}
        onToolCall={onToolCall}
        allowedTools={allowedTools}
        onMessage={onMessage}
        onUpdateModelContext={onUpdateModelContext}
      />
    </figure>
  );
}

export function WidgetRoute({ asset }: { asset: string }) {
  return (
    <main className="agent-page-route">
      <WidgetSurface
        source="standalone"
        page={{ webview: 1, asset, title: "Widget", alt: "Interactive widget", height: 320, size: 0 }}
      />
      <a className="widget-credit" href="/">Built with Axo</a>
    </main>
  );
}

function confirmHost(url: string): boolean {
  const host = new URL(url).host;
  if (confirmedHosts.has(host)) return true;
  const accepted = window.confirm(`Open ${host}?`);
  if (accepted) confirmedHosts.add(host);
  return accepted;
}
