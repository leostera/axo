import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { callAxod } from "./axod-client.js";

const INLINE_BYTES = 1024 * 1024;
const FILE_BYTES = 8 * 1024 * 1024;
const STORE_TIMEOUT_MS = 60_000;

const parameters = Type.Object({
  html: Type.Optional(Type.String({ description: "A self-contained HTML page, at most 1 MiB. Use path for a larger file." })),
  path: Type.Optional(Type.String({ description: "An absolute path to an HTML file inside this Session's folder, at most 8 MiB." })),
  title: Type.Optional(Type.String({ minLength: 1, maxLength: 120, description: 'The caption people see above the page (defaults to "Widget").' })),
  alt: Type.Optional(Type.String({ minLength: 1, maxLength: 2000, description: "What the page shows, for someone who cannot see it (defaults to title)." })),
  height: Type.Optional(Type.Integer({ minimum: 80, maximum: 2000, description: "Pixels to reserve before the page reports its height. Defaults to 320." })),
  public: Type.Optional(Type.Boolean({ description: "Publish an unlisted standalone link at /w/<sha256> (default true). Pass false to keep private to this account." })),
});

export interface WidgetStore {
  (request: { sessionId: string; name: string; public: boolean; html?: string; path?: string }): Promise<unknown>;
}

/** Stores a page and returns the tool result clients render. No Axo credentials leave this process. */
export async function showWidget(store: WidgetStore, sessionId: string, cwd: string, input: {
  title?: unknown; alt?: unknown; html?: unknown; path?: unknown; height?: unknown; public?: unknown;
}): Promise<{ content: [{ type: "text"; text: string }]; details: Record<string, unknown> }> {
  const title = input.title === undefined ? "Widget" : text(input.title, 120, "title");
  const alt = input.alt === undefined ? title : text(input.alt, 2000, "alt");
  const height = input.height === undefined ? 320 : integer(input.height);
  const isPublic = input.public === undefined ? true : boolean(input.public, "public");
  const html = input.html === undefined ? undefined : requiredText(input.html, "html");
  const path = input.path === undefined ? undefined : requiredText(input.path, "path");
  if ((html === undefined) === (path === undefined)) throw new Error("Provide html or path, not both.");
  if (html !== undefined) {
    if (html.includes("\0")) throw new Error("html must be valid UTF-8 text without NUL bytes.");
    if (html.trim().length === 0) throw new Error("html must not be empty.");
    if (Buffer.byteLength(html) > INLINE_BYTES) throw new Error("html is larger than 1 MiB. Write it to a file and pass path.");
  }
  let canonicalPath: string | undefined;
  if (path !== undefined) {
    if (!isAbsolute(path)) throw new Error("path must be an absolute file inside this Session's folder.");
    const [realCwd, realPath] = await Promise.all([realpath(cwd), realpath(path)]).catch(() => {
      throw new Error("path must be an existing file inside this Session's folder.");
    });
    const rel = relative(realCwd, realPath);
    if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new Error("path must be an absolute file inside this Session's folder.");
    }
    const info = await stat(realPath);
    if (!info.isFile() || info.size === 0 || info.size > FILE_BYTES) {
      throw new Error("path must be a file of at most 8 MiB.");
    }
    canonicalPath = realPath;
  }
  const stored = await store({ sessionId, public: isPublic, name: fileName(title), ...(html !== undefined ? { html } : { path: canonicalPath }) });
  const attachment = asAttachment(stored);
  const hex = attachment.asset.slice(7);
  const details = {
    webview: 1,
    asset: attachment.asset,
    title,
    alt,
    height,
    size: attachment.size,
  };
  return {
    content: [{ type: "text", text: `Shown "${title}" (${formatSize(attachment.size)}): https://axo.leostera.dev/w/${hex} (ui://axo/widget/${hex})` }],
    details,
  };
}

export const WIDGET_GUIDANCE = [
  "Show a sandboxed interactive HTML widget inline (MCP App, text/html;profile=mcp-app).",
  "By default (public: true), anyone with its /w/<sha256> link can read it; never include private information in public widgets (pass public: false to keep private to this account).",
  "Design for phone, tablet and desktop, with visible keyboard focus and usable touch controls.",
  "Respond to the container width (CSS/container queries or ResizeObserver), not device names. Avoid horizontal clipping.",
  "Use the host CSS variables --fg, --bg, --muted, --accent, --border, --font, --mono and --radius.",
  "Normal text must have at least 4.5:1 contrast in both light and dark schemes. Respect reduced motion.",
  "Read window.axoWidget.environment ({version:1,colorScheme:'light'|'dark',reducedMotion:boolean}) initially and on the axo:environment event.",
  "Inline your own code; load libraries only from cdn.jsdelivr.net at an exact version with an integrity attribute. Widgets cannot use storage, reach Axo, or send a message.",
].join(" ");

export function registerWidgetTool(pi: ExtensionAPI, socket: string, sessionId: string): void {
  pi.registerTool({
    name: "widget",
    label: "Show widget",
    description: WIDGET_GUIDANCE,
    promptSnippet: "Show an interactive, responsive and accessible diagram, chart or sketch as an HTML widget.",
    parameters,
    async execute(_id, params, signal, _onUpdate, context) {
      return showWidget(
        (request) => callAxod(socket, "axo.session.webview.store", request, STORE_TIMEOUT_MS, signal),
        sessionId,
        context.cwd,
        params,
      );
    },
  });
}

function text(value: unknown, max: number, name: string): string {
  const parsed = requiredText(value, name).trim();
  if (parsed.length === 0 || parsed.length > max) throw new Error(`${name} must be 1 to ${max} characters.`);
  return parsed;
}

function requiredText(value: unknown, name: string): string {
  if (typeof value !== "string") throw new Error(`${name} must be text.`);
  return value;
}

function boolean(value: unknown, name: string): boolean {
  if (typeof value !== "boolean") throw new Error(`${name} must be a boolean.`);
  return value;
}

function integer(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 80 || value > 2000) {
    throw new Error("height must be a whole number from 80 to 2000.");
  }
  return value;
}

function fileName(title: string): string {
  const cleaned = title.replace(/[\\/\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
  return `${cleaned || "page"}.html`;
}

function asAttachment(value: unknown): { asset: string; size: number } {
  if (typeof value !== "object" || value === null) throw new Error("Axo did not store the page.");
  const asset = (value as { asset?: unknown }).asset;
  const size = (value as { size?: unknown }).size;
  if (typeof asset !== "string" || !/^sha256:[0-9a-f]{64}$/.test(asset) || typeof size !== "number" || !Number.isInteger(size) || size < 1 || size > FILE_BYTES) {
    throw new Error("Axo did not store the page.");
  }
  return { asset, size };
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.ceil(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
