import { useEffect, useRef, useState } from "react";
import {
  clampWebviewHeight, webviewDocument, webviewOpenUrl, webviewTheme, type WebviewDetails, type WebviewTheme,
} from "@axo/protocol";

const confirmedHosts = new Set<string>();

/** The app's colours, as the page may use them. `--bg` stays transparent so the page sits on the message. */
export function currentWebviewTheme(): WebviewTheme {
  const style = getComputedStyle(document.documentElement);
  const pick = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback;
  return webviewTheme({
    scheme: document.documentElement.dataset.appearance === "dark" || (document.documentElement.dataset.appearance !== "light" && matchMedia("(prefers-color-scheme: dark)").matches) ? "dark" : "light",
    vars: {
      "--fg": pick("--text", "#111"),
      "--bg": "transparent",
      "--muted": pick("--secondary", "#666"),
      "--accent": pick("--blue", "#007aff"),
      "--border": pick("--separator", "#ddd"),
      "--font": pick("--font", "system-ui"),
      "--mono": "ui-monospace, SFMono-Regular, Menlo, monospace",
      "--radius": "12px",
    },
  }) ?? { scheme: "light", vars: { "--bg": "transparent" } };
}

/**
 * One agent page, drawn by the app around a sandboxed frame. The frame has no Axo cookies, and
 * the app never navigates its own origin to the page.
 */
export function WebviewFrame({ page, openHref }: { page: WebviewDetails; openHref?: string }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(page.height);
  const [failed, setFailed] = useState(false);
  const [near, setNear] = useState(false);
  const box = useRef<HTMLElement>(null);

  useEffect(() => {
    const node = box.current;
    if (!node) return;
    const observer = new IntersectionObserver(([entry]) => setNear(entry?.isIntersecting === true), { rootMargin: "300% 0px" });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const node = frame.current;
    if (!node || !near) return;
    const controller = new AbortController();
    const theme = currentWebviewTheme();
    void fetch(`/api/v1/account/assets/${page.asset.slice("sha256:".length)}`, { credentials: "include", signal: controller.signal })
      .then(async (response) => {
        if (!response.ok || !response.headers.get("content-disposition")?.startsWith("attachment")) throw new Error("unavailable");
        const html = await response.text();
        const size = new TextEncoder().encode(html).byteLength;
        if (page.size > 0 && size !== page.size) throw new Error("size");
        if (size > 8 * 1024 * 1024) throw new Error("size");
        if (!controller.signal.aborted) node.srcdoc = webviewDocument(html, theme);
      })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    const onMessage = (event: MessageEvent) => {
      if (event.source !== node.contentWindow) return;
      const data = event.data as { axo?: unknown; height?: unknown; url?: unknown; scheme?: unknown; vars?: unknown };
      if (data?.axo === "size") setHeight(clampWebviewHeight(data.height, page.height));
      if (data?.axo === "theme") return;
      if (data?.axo === "open") {
        const url = webviewOpenUrl(data.url);
        if (url && confirmHost(url)) window.open(url, "_blank", "noopener,noreferrer");
      }
    };
    window.addEventListener("message", onMessage);
    return () => { controller.abort(); window.removeEventListener("message", onMessage); };
  }, [near, page.asset, page.height, page.size]);

  useEffect(() => {
    const node = frame.current?.contentWindow;
    if (!node) return;
    const theme = currentWebviewTheme();
    node.postMessage({ axo: "theme", ...theme }, "*");
  });

  return (
    <figure ref={box} className="agent-page" data-testid="agent-page">
      <figcaption>Page by the agent · {page.title}</figcaption>
      {openHref ? <a className="agent-page-open" href={openHref}>Open</a> : null}
      {failed ? <p className="agent-page-fallback">This page could not be loaded. {page.alt}</p> : near ? (
        <iframe
          ref={frame}
          title={page.alt}
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          loading="lazy"
          style={{ height, colorScheme: currentWebviewTheme().scheme }}
        />
      ) : <div className="agent-page-fallback" style={{ height }}>{page.alt}</div>}
    </figure>
  );
}

/** A signed-in page opened on its own, from Pi's link. The transcript's title is not in the URL. */
export function AgentPageRoute({ asset }: { asset: string }) {
  return (
    <main className="agent-page-route">
      <a href="/app">Back to Axo</a>
      <WebviewFrame page={{ webview: 1, asset, title: "Interactive page", alt: "Interactive page by the agent", height: 320, size: 0 }} />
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
