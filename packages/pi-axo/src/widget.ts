import { readFile } from "node:fs/promises";
import { isAbsolute, relative } from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { callAxod } from "./axod-client.js";

const INLINE_BYTES = 1024 * 1024;
const FILE_BYTES = 8 * 1024 * 1024;
const STORE_TIMEOUT_MS = 60_000;

const parameters = Type.Object({
  title: Type.String({ minLength: 1, maxLength: 120, description: "The caption people see above the page." }),
  alt: Type.String({ minLength: 1, maxLength: 2000, description: "What the page shows, for someone who cannot see it." }),
  html: Type.Optional(Type.String({ description: "A self-contained HTML page, at most 1 MiB. Use path for a larger file." })),
  path: Type.Optional(Type.String({ description: "An absolute path to an HTML file inside this Session's folder, at most 8 MiB." })),
  height: Type.Optional(Type.Integer({ minimum: 80, maximum: 2000, description: "Pixels to reserve before the page reports its height. Defaults to 320." })),
});

export interface WidgetStore {
  (request: { sessionId: string; name: string; public: true; html?: string; path?: string }): Promise<unknown>;
}

/** Stores a page and returns the tool result clients render. No Axo credentials leave this process. */
export async function showWidget(store: WidgetStore, sessionId: string, cwd: string, input: {
  title?: unknown; alt?: unknown; html?: unknown; path?: unknown; height?: unknown;
}): Promise<{ content: [{ type: "text"; text: string }]; details: Record<string, unknown> }> {
  const title = text(input.title, 120, "title");
  const alt = text(input.alt, 2000, "alt");
  const height = input.height === undefined ? 320 : integer(input.height);
  const html = input.html === undefined ? undefined : requiredText(input.html, "html");
  const path = input.path === undefined ? undefined : requiredText(input.path, "path");
  if ((html === undefined) === (path === undefined)) throw new Error("Provide html or path, not both.");
  if (html !== undefined && Buffer.byteLength(html) > INLINE_BYTES) throw new Error("html is larger than 1 MiB. Write it to a file and pass path.");
  if (path !== undefined) {
    if (!isAbsolute(path) || relative(cwd, path).startsWith("..")) throw new Error("path must be an absolute file inside this Session's folder.");
    const bytes = await readFile(path);
    if (bytes.byteLength === 0 || bytes.byteLength > FILE_BYTES) throw new Error("path must be a file of at most 8 MiB.");
  }
  const stored = await store({ sessionId, public: true, name: fileName(title), ...(html !== undefined ? { html } : { path }) });
  const attachment = asAttachment(stored);
  const details = {
    webview: 1,
    asset: attachment.asset,
    title,
    alt,
    height,
    size: attachment.size,
  };
  return {
    content: [{ type: "text", text: `Shown "${title}" (${formatSize(attachment.size)}): https://axo.leostera.dev/w/${attachment.asset.slice(7)}` }],
    details,
  };
}

export const WIDGET_GUIDANCE = [
  "Show a public interactive HTML widget. Anyone with its link can read it; never include private information.",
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
    promptSnippet: "Show a public, responsive and accessible diagram, chart or sketch as an HTML widget.",
    parameters,
    async execute(_id, params, _signal, _onUpdate, context) {
      return showWidget(
        (request) => callAxod(socket, "axo.session.webview.store", request, STORE_TIMEOUT_MS),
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
