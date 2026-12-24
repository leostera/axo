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

export interface WebviewCspPolicy {
  connectDomains?: readonly string[];
  resourceDomains?: readonly string[];
  frameDomains?: readonly string[];
  baseUriDomains?: readonly string[];
}

export interface WebviewDocumentOptions {
  csp?: WebviewCspPolicy | null;
}

const CSP_MAX_DOMAINS = 32;
const CSP_FORBIDDEN_CHARS = /[\s\u0000-\u001f\u007f;,'"`<>\\?#@]/;
const CSP_SAFE_PATH = /^\/[A-Za-z0-9._~/-]*$/;
const IPV4_LITERAL = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const DOMAIN_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function isDisallowedCspHost(host: string): boolean {
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    return true;
  }
  if (host.startsWith("[") || host.includes(":")) return true;
  if (IPV4_LITERAL.test(host)) return true;
  const labels = host.split(".");
  if (labels.length < 2) return true;
  // Reject all-numeric final labels (catches octal/hex/shorthand IPv4 such as 127.1 or 0177.0.0.1).
  if (/^\d+$/.test(labels.at(-1) ?? "")) return true;
  return false;
}

/**
 * Validates one MCP Apps `_meta.ui.csp` domain entry into a safe CSP source expression.
 * Allows only public DNS `https://` origins (or `wss://` when `allowWss` is true), with optional
 * single-level wildcard subdomain (`https://*.example.com`), port, and normalized path prefix.
 * Drops anything that could inject CSP directives, schemes, keywords, raw IP literals, or local hosts.
 */
export function sanitizeWebviewCspDomain(
  value: unknown,
  options?: { allowWss?: boolean },
): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 256 || CSP_FORBIDDEN_CHARS.test(trimmed)) return null;
  const schemeMatch = /^(https|wss):\/\/(.+)$/i.exec(trimmed);
  if (!schemeMatch) return null;
  const scheme = schemeMatch[1]!.toLowerCase();
  if (scheme === "wss" && !options?.allowWss) return null;
  const rest = schemeMatch[2]!;
  const slashIndex = rest.indexOf("/");
  const authority = slashIndex >= 0 ? rest.slice(0, slashIndex) : rest;
  const path = slashIndex >= 0 ? rest.slice(slashIndex) : "";
  if (!authority) return null;
  if (path && (!CSP_SAFE_PATH.test(path) || path.includes("..") || path.includes("//"))) return null;

  let hostPort = authority;
  let port = "";
  const colonIndex = authority.lastIndexOf(":");
  if (colonIndex >= 0) {
    const candidatePort = authority.slice(colonIndex + 1);
    if (!/^\d{1,5}$/.test(candidatePort)) return null;
    const portNum = Number(candidatePort);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
    port = `:${portNum}`;
    hostPort = authority.slice(0, colonIndex);
  }
  const lowerHost = hostPort.toLowerCase();
  let wildcard = false;
  let bareHost = lowerHost;
  if (lowerHost.startsWith("*.")) {
    wildcard = true;
    bareHost = lowerHost.slice(2);
  }
  if (!bareHost || bareHost.includes("*")) return null;

  // Canonicalize via WHATWG URL parser so octal/hex/shorthand numeric hosts cannot sneak past validation.
  let canonicalHost: string;
  try {
    const parsed = new URL(`https://${bareHost}${port}`);
    canonicalHost = parsed.hostname.toLowerCase();
  } catch {
    return null;
  }
  if (!canonicalHost || isDisallowedCspHost(canonicalHost)) return null;
  const labels = canonicalHost.split(".");
  if (labels.length < 2 || !labels.every((label) => DOMAIN_LABEL.test(label))) return null;

  return `${scheme}://${wildcard ? "*." : ""}${canonicalHost}${port}${path === "/" ? "" : path}`;
}

function sanitizeCspList(
  entries: readonly string[] | undefined,
  options?: { allowWss?: boolean },
): string[] {
  if (!entries?.length) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of entries) {
    if (out.length >= CSP_MAX_DOMAINS) break;
    const clean = sanitizeWebviewCspDomain(raw, options);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

/**
 * Builds the sandboxed iframe CSP string. When `csp` is omitted/null (legacy Axo widgets),
 * preserves `WEBVIEW_CSP` verbatim. When `_meta.ui.csp` is supplied, restricts all external
 * origins strictly to the sanitized declared domains.
 */
export function buildWebviewCsp(csp?: WebviewCspPolicy | null): string {
  if (!csp) return WEBVIEW_CSP;
  const resources = sanitizeCspList(csp.resourceDomains);
  const connects = sanitizeCspList(csp.connectDomains, { allowWss: true });
  const frames = sanitizeCspList(csp.frameDomains);
  const baseUris = sanitizeCspList(csp.baseUriDomains);
  const join = (base: string[], extra: string[]) => [...base, ...extra].join(" ");
  return [
    "default-src 'none'",
    `script-src ${join(["'unsafe-inline'"], resources)}`,
    `style-src ${join(["'unsafe-inline'"], resources)}`,
    `img-src ${join(["data:", "blob:"], resources)}`,
    `font-src ${join(["data:"], resources)}`,
    `media-src ${join(["data:", "blob:"], resources)}`,
    `connect-src ${connects.length ? connects.join(" ") : "'none'"}`,
    `frame-src ${frames.length ? frames.join(" ") : "'none'"}`,
    "worker-src blob:",
    "form-action 'none'",
    `base-uri ${baseUris.length ? baseUris.join(" ") : "'none'"}`,
  ].join("; ");
}

export interface WebviewTheme {
  reducedMotion: boolean;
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

/** The standalone sandbox, not a raw HTML response. */
export function webviewRoute(asset: string): string | null {
  const parsed = webviewDetailsSchema.shape.asset.safeParse(asset);
  return parsed.success ? `/w/${parsed.data.slice(7)}` : null;
}

export function parseWebviewRoute(pathname: string): string | null {
  const segment = /^\/w\/([^/]+)\/?$/.exec(pathname)?.[1];
  if (!segment) return null;
  try {
    const decoded = decodeURIComponent(segment);
    const parsed = assetRefSchema.safeParse(decoded.startsWith("sha256:") ? decoded : `sha256:${decoded}`);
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
  return { scheme, vars, reducedMotion: (value as { reducedMotion?: unknown }).reducedMotion === true };
}

/** Script that matches the app's colours, reports height, and asks the client to open links. */
export function webviewBootstrap(theme: WebviewTheme): string {
  const encoded = JSON.stringify(theme).replaceAll("<", "\\u003c");
  return `<script>(() => {
    const root = document.documentElement;
    const widget = window.axoWidget = {};
    function apply(theme) {
      if (!theme || !["light","dark"].includes(theme.scheme)) return;
      root.style.colorScheme = theme.scheme;
      for (const key of ${JSON.stringify(THEME_KEYS)}) {
        if (typeof theme.vars?.[key] === "string") root.style.setProperty(key, theme.vars[key]);
      }
      const previous = widget.environment;
      const next = { version: 1, colorScheme: theme.scheme, reducedMotion: theme.reducedMotion === true };
      if (previous?.colorScheme === next.colorScheme && previous.reducedMotion === next.reducedMotion) return;
      widget.environment = Object.freeze(next);
      window.dispatchEvent(new CustomEvent("axo:environment", { detail: next }));
    }
    apply(${encoded});
    addEventListener("message", event => {
      if (event.source === parent && event.data?.axo === "theme") apply(event.data);
    });
    function report() { parent.postMessage({ axo: "size", height: Math.ceil(root.getBoundingClientRect().height) }, "*"); }
    new ResizeObserver(report).observe(root);
    addEventListener("load", report);
    document.addEventListener("click", event => {
      const link = event.target?.closest?.("a");
      if (!link || event.defaultPrevented) return;
      event.preventDefault();
      if (link.protocol === "https:") parent.postMessage({ axo: "open", url: link.href }, "*");
    });
    document.addEventListener("keydown", event => {
      if (event.key === "Escape" && !event.defaultPrevented) parent.postMessage({ axo: "escape" }, "*");
    });
  })();</script>`;
}

/** Install policy and presentation before *any* supplied markup, including a full document. */
export function webviewDocument(html: string, theme: WebviewTheme, options?: WebviewDocumentOptions): string {
  const csp = buildWebviewCsp(options?.csp);
  const style = "<style>html,body{margin:0;background:var(--bg,transparent);color:var(--fg);font:16px/1.45 var(--font,system-ui)}a{color:var(--accent)}img,svg,canvas{max-width:100%}</style>";
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="${csp}">${style}${webviewBootstrap(theme)}${html}`;
}
