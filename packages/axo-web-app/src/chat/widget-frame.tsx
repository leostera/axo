import { useEffect, useRef, useState } from "react";
import {
  clampWebviewHeight,
  handleMcpAppMessage,
  mcpAppHostContextNotification,
  WEBVIEW_LIMITS,
  webviewDocument,
  webviewOpenUrl,
  type WebviewDetails,
  type WebviewTheme,
} from "@axo/protocol";

const confirmedHosts = new Set<string>();
const darkQuery = "(prefers-color-scheme: dark)";
const motionQuery = "(prefers-reduced-motion: reduce)";

function currentTheme(): WebviewTheme {
  const root = document.documentElement;
  const style = getComputedStyle(root);
  const dark = root.dataset.appearance === "dark" || (root.dataset.appearance !== "light" && matchMedia(darkQuery).matches);
  return {
    scheme: dark ? "dark" : "light", reducedMotion: matchMedia(motionQuery).matches,
    vars: {
      "--fg": style.getPropertyValue("--text").trim(), "--bg": "transparent",
      "--muted": dark ? "#b0b0ba" : "#595962", "--accent": dark ? "#77b9ff" : "#005abb",
      "--border": style.getPropertyValue("--separator").trim(), "--font": style.fontFamily,
      "--mono": "ui-monospace, SFMono-Regular, Menlo, monospace", "--radius": "12px",
    },
  };
}

type Source = "account" | "standalone" | { shareId: string };

async function loadWidget(page: WebviewDetails, source: Source, signal: AbortSignal): Promise<string> {
  const hex = page.asset.slice(7);
  const get = (path: string, credentials: RequestCredentials) => fetch(path, { credentials, redirect: "error", signal });
  const account = () => get(`/api/v1/account/assets/${hex}`, "include");
  let response = source === "account" ? await account() : source === "standalone"
    ? await get(`/api/public-widgets/${hex}`, "omit")
    : await get(`/api/public-sessions/${encodeURIComponent(source.shareId)}/widgets/${hex}`, "omit");
  // Old standalone links may name a private account asset. Never fall back from a share.
  if (source === "standalone" && response.status === 404) response = await account();
  if (!response.ok || !/^attachment(?:;|$)/i.test(response.headers.get("content-disposition") ?? "") ||
      response.headers.get("content-type")?.split(";")[0]?.trim() !== "text/html") throw new Error("unavailable");
  const bytes = await response.arrayBuffer();
  if ((page.size && bytes.byteLength !== page.size) || bytes.byteLength > WEBVIEW_LIMITS.fileBytes) throw new Error("size");
  return new TextDecoder().decode(bytes);
}

/** Loads attachment bytes, never an authenticated URL, into a unique opaque origin. */
function WidgetSurface({ page, source, near = true }: { page: WebviewDetails; source: Source; near?: boolean }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(page.height);
  const [failed, setFailed] = useState(false);
  const standalone = source === "standalone";
  const shareId = typeof source === "object" ? source.shareId : null;
  useEffect(() => {
    const node = frame.current;
    if (!node) return;
    const controller = new AbortController();
    const update = () => {
      const theme = currentTheme();
      node.style.colorScheme = theme.scheme;
      node.contentWindow?.postMessage({ axo: "theme", ...theme }, "*");
      node.contentWindow?.postMessage(
        mcpAppHostContextNotification(theme, { displayMode: standalone ? "fullscreen" : "inline" }),
        "*",
      );
    };
    node.addEventListener("load", update);
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-appearance"] });
    const queries = [matchMedia(darkQuery), matchMedia(motionQuery)];
    queries.forEach(q => q.addEventListener("change", update));
    void loadWidget(page, source, controller.signal).then(html => {
      if (!controller.signal.aborted) node.srcdoc = webviewDocument(html, currentTheme());
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    const onMessage = (event: MessageEvent) => {
      if (event.source !== node.contentWindow) return;
      const data = event.data;
      if (handleMcpAppMessage(data, {
        reservedHeight: page.height,
        getTheme: currentTheme,
        displayMode: standalone ? "fullscreen" : "inline",
        onResize: standalone ? undefined : (h) => setHeight(h),
        onOpenLink: (url) => {
          if (!confirmHost(url)) return false;
          window.open(url, "_blank", "noopener,noreferrer");
          return true;
        },
        postMessage: (payload) => node.contentWindow?.postMessage(payload, "*"),
      })) {
        return;
      }
      if (!standalone && data?.axo === "size") setHeight(clampWebviewHeight(data.height, page.height));
      if (data?.axo === "open") {
        const url = webviewOpenUrl(data.url);
        if (url && confirmHost(url)) window.open(url, "_blank", "noopener,noreferrer");
      }
    };
    window.addEventListener("message", onMessage);
    return () => {
      controller.abort(); observer.disconnect();
      queries.forEach(q => q.removeEventListener("change", update));
      node.removeEventListener("load", update); window.removeEventListener("message", onMessage);
    };
  }, [page.asset, page.height, page.size, standalone, shareId, near]);
  if (!near) return <div className="agent-page-fallback" style={{ height }}>{page.alt}</div>;
  return failed ? <p className="agent-page-fallback">This widget could not be loaded. {page.alt}</p> :
    <iframe ref={frame} title={page.alt} sandbox="allow-scripts" referrerPolicy="no-referrer" style={standalone ? undefined : { height }} />;
}

export function WidgetFrame({ page, openHref, shareId, rowId }: { page: WebviewDetails; openHref?: string; shareId?: string; rowId?: string }) {
  const box = useRef<HTMLElement>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    const observer = new IntersectionObserver(([entry]) => setNear(entry?.isIntersecting === true), { rootMargin: "300% 0px" });
    observer.observe(box.current!);
    return () => observer.disconnect();
  }, []);
  return <figure ref={box} className="agent-page" data-testid="agent-page" data-row-id={rowId}>
    <figcaption>Widget by agent · {page.title}</figcaption>
    {openHref ? <a className="agent-page-open" href={openHref}>Open</a> : null}
    <WidgetSurface key={page.asset} page={page} near={near} source={shareId ? { shareId } : "account"} />
  </figure>;
}

export function WidgetRoute({ asset }: { asset: string }) {
  return <main className="agent-page-route">
    <WidgetSurface source="standalone" page={{ webview: 1, asset, title: "Widget", alt: "Interactive widget", height: 320, size: 0 }} />
    <a className="widget-credit" href="/">Built with Axo</a>
  </main>;
}

function confirmHost(url: string): boolean {
  const host = new URL(url).host;
  if (confirmedHosts.has(host)) return true;
  const accepted = window.confirm(`Open ${host}?`);
  if (accepted) confirmedHosts.add(host);
  return accepted;
}
