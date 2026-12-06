import { z } from "zod";
import { assetRefSchema } from "./assets.ts";

/**
 * An agent's interactive page (RFD0059, phase 1). Clients render from this result, never from the
 * tool's arguments. The HTML itself is an account asset and is never served as a document on
 * Axo's origin.
 */
export const WEBVIEW_LIMITS = {
  titleChars: 120,
  altChars: 2_000,
  /** CSS pixels reserved before the page reports its own height. */
  defaultHeight: 320,
  minReservedHeight: 80,
  maxReservedHeight: 2_000,
  minShownHeight: 40,
  maxShownHeight: 4_000,
  /** Bytes passed as `html`. A file may be larger. */
  inlineBytes: 1024 * 1024,
  fileBytes: 8 * 1024 * 1024,
} as const;

export const webviewDetailsSchema = z.object({
  webview: z.literal(1),
  asset: assetRefSchema,
  title: z.string().trim().min(1).max(WEBVIEW_LIMITS.titleChars),
  alt: z.string().trim().min(1).max(WEBVIEW_LIMITS.altChars),
  height: z.number().int().min(WEBVIEW_LIMITS.minReservedHeight).max(WEBVIEW_LIMITS.maxReservedHeight),
  size: z.number().int().min(1).max(WEBVIEW_LIMITS.fileBytes),
}).strict();
export type WebviewDetails = z.infer<typeof webviewDetailsSchema>;

/** The page's own policy. It is not the app's, and it grants no Axo origin. */
export const WEBVIEW_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' https://cdn.jsdelivr.net",
  "style-src 'unsafe-inline' https://cdn.jsdelivr.net",
  "img-src data: blob: https://cdn.jsdelivr.net",
  "font-src data: https://cdn.jsdelivr.net",
  "media-src data: blob:",
  "connect-src https://cdn.jsdelivr.net",
  "worker-src blob:",
  "form-action 'none'",
  "base-uri 'none'",
].join("; ");

export interface WebviewTheme {
  scheme: "light" | "dark";
  vars: Record<string, string>;
}

/** A page's reported height, or the reserved one when the report is not a usable number. */
export function clampWebviewHeight(reported: unknown, reserved: number): number {
  const value = typeof reported === "number" && Number.isFinite(reported) ? Math.round(reported) : reserved;
  return Math.min(WEBVIEW_LIMITS.maxShownHeight, Math.max(WEBVIEW_LIMITS.minShownHeight, value));
}

/** An https URL a page may ask the client to open; anything else is ignored. */
export function webviewOpenUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 2_000) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

/** The signed-in app route that shows one stored page. It is not a raw HTML response. */
export function webviewRoute(asset: string): string | null {
  const parsed = webviewDetailsSchema.shape.asset.safeParse(asset);
  return parsed.success ? `/w/${encodeURIComponent(parsed.data)}` : null;
}

export function parseWebviewRoute(pathname: string): string | null {
  const segment = /^\/w\/([^/]+)\/?$/.exec(pathname)?.[1];
  if (!segment) return null;
  try {
    const parsed = assetRefSchema.safeParse(decodeURIComponent(segment));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const THEME_KEYS = ["--fg", "--bg", "--muted", "--accent", "--border", "--font", "--mono", "--radius"];

/** Theme values a page may apply. Anything else is dropped. */
export function webviewTheme(value: unknown): WebviewTheme | null {
  if (typeof value !== "object" || value === null) return null;
  const scheme = (value as { scheme?: unknown }).scheme;
  if (scheme !== "light" && scheme !== "dark") return null;
  const raw = (value as { vars?: unknown }).vars;
  const vars: Record<string, string> = {};
  if (typeof raw === "object" && raw !== null) {
    for (const key of THEME_KEYS) {
      const item = (raw as Record<string, unknown>)[key];
      if (typeof item === "string" && item.length > 0 && item.length <= 200 && !/[\r\n;{}]/.test(item)) vars[key] = item;
    }
  }
  vars["--bg"] ??= "transparent";
  return { scheme, vars };
}

/** Script that matches the app's colours, reports height, and asks the client to open links. */
export function webviewBootstrap(theme: WebviewTheme): string {
  const encoded = JSON.stringify(theme).replaceAll("<", "\\u003c");
  return `<script>(function(){const theme=${encoded};const root=document.documentElement;function apply(next){if(!next||(next.scheme!=="light"&&next.scheme!=="dark"))return;root.style.colorScheme=next.scheme;const vars=next.vars||{};for(const key of Object.keys(vars)){if(key.startsWith("--")&&typeof vars[key]==="string")root.style.setProperty(key,vars[key]);}}apply(theme);addEventListener("message",function(event){const data=event.data;if(!data||data.axo!=="theme")return;apply(data);});function report(){parent.postMessage({axo:"size",height:Math.ceil(root.getBoundingClientRect().height)},"*");}if(window.ResizeObserver)new ResizeObserver(report).observe(root);addEventListener("load",report);report();document.addEventListener("click",function(event){const link=event.target&&event.target.closest&&event.target.closest("a");if(!link)return;event.preventDefault();let url;try{url=new URL(link.href);}catch(error){return;}if(url.protocol==="https:")parent.postMessage({axo:"open",url:url.toString()},"*");},true);const style=document.createElement("style");style.textContent="html,body{margin:0;background:transparent;color:var(--fg,#111);font:16px/1.45 var(--font,system-ui)}img,svg,canvas{max-width:100%}";(document.head||root).prepend(style);})();</script>`;
}

/** The asset's HTML plus the client's bootstrap and policy. The page can change the script; clients still treat its messages as untrusted. */
export function webviewDocument(html: string, theme: WebviewTheme): string {
  const head = `<meta http-equiv="Content-Security-Policy" content="${WEBVIEW_CSP}">${webviewBootstrap(theme)}`;
  if (/<head[\s>]/i.test(html)) return html.replace(/<head[^>]*>/i, (match) => `${match}${head}`);
  if (/<html[\s>]/i.test(html)) return html.replace(/<html[^>]*>/i, (match) => `${match}<head>${head}</head>`);
  return `<!doctype html><html><head>${head}</head><body>${html}</body></html>`;
}
