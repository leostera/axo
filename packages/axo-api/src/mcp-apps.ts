import { z } from "zod";
import { assetRefSchema } from "./assets.ts";
import { clampWebviewHeight, WEBVIEW_LIMITS, webviewOpenUrl, type WebviewTheme } from "./webview.ts";

/**
 * Official MCP Apps (`io.modelcontextprotocol/ui`, 2026-01-26) protocol types and sandboxed iframe
 * JSON-RPC 2.0 `postMessage` host bridge.
 *
 * Works alongside Axo's legacy `window.axoWidget` bootstrap inside the same strict opaque-origin
 * sandbox (`sandbox="allow-scripts"`, `srcdoc`, strict CSP).
 */

export const MCP_APPS_EXTENSION_ID = "io.modelcontextprotocol/ui" as const;
export const MCP_APPS_MIME_TYPE = "text/html;profile=mcp-app" as const;
export const MCP_APPS_PROTOCOL_VERSION = "2026-01-26" as const;
export const AXO_WIDGET_URI_PREFIX = "ui://axo/widget/" as const;

const AXO_WIDGET_URI_RE = /^ui:\/\/axo\/widget\/([0-9a-f]{64})$/;
const ASSET_HEX_RE = /^(?:sha256:)?([0-9a-f]{64})$/;

export type McpAppDisplayMode = "inline" | "fullscreen" | "pip";

export const mcpAppUiUriSchema = z
  .string()
  .min(6)
  .max(512)
  .refine((u) => u.startsWith("ui://") && !/[\s\u0000-\u001f\u007f]/.test(u), "MCP App URI must start with ui://");

export const mcpAppToolMetaSchema = z.object({
  resourceUri: mcpAppUiUriSchema,
  visibility: z.array(z.enum(["model", "app"])).min(1).max(2).optional(),
}).strict();
export type McpAppToolMeta = z.infer<typeof mcpAppToolMetaSchema>;

export const mcpAppResourceCspSchema = z.object({
  connectDomains: z.array(z.string()).max(32).optional(),
  resourceDomains: z.array(z.string()).max(32).optional(),
  frameDomains: z.array(z.string()).max(16).optional(),
  baseUriDomains: z.array(z.string()).max(8).optional(),
}).strict();
export type McpAppResourceCsp = z.infer<typeof mcpAppResourceCspSchema>;

export const mcpAppResourceMetaSchema = z.object({
  csp: mcpAppResourceCspSchema.optional(),
  permissions: z.record(z.string(), z.object({}).strict()).optional(),
  domain: z.string().min(1).max(255).optional(),
  prefersBorder: z.boolean().optional(),
}).strict();
export type McpAppResourceMeta = z.infer<typeof mcpAppResourceMetaSchema>;

/** Exact allowlisted relative Worker proxy paths for reading upstream MCP App `ui://` resources. */
export const MCP_APP_RESOURCE_PROXY_PATHS = new Set<string>([
  "/api/v1/account/mcpfs/resources/read",
  "/api/v1/account/mcpfs/resource",
  "/api/v1/account/mcp-apps/resource",
]);

/** Fixed authenticated Worker proxy path for MCP App `tools/call` forwarding. */
export const MCP_APP_TOOL_CALL_PROXY_PATH = "/api/v1/account/mcpfs/tools/call" as const;

/** Validates that a candidate proxy URL targets an exact allowlisted relative MCP App resource route. */
export function sanitizeMcpAppResourceUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 5120 || !trimmed.startsWith("/") || trimmed.startsWith("//") || /[\s\u0000-\u001f\u007f\\]/.test(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(trimmed, "https://axo.invalid");
    if (parsed.origin !== "https://axo.invalid" || parsed.hash) return null;
    if (!MCP_APP_RESOURCE_PROXY_PATHS.has(parsed.pathname)) return null;
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return null;
  }
}

const allowedResourceProxyUrlSchema = z
  .string()
  .min(5)
  .max(5120)
  .refine((u) => sanitizeMcpAppResourceUrl(u) !== null, "resourceUrl must target an allowlisted MCP App resource proxy path");

/**
 * Normalized descriptor for an MCP App or Axo interactive widget rendered in a sandboxed frame.
 * Shared across Worker, Web, and native clients.
 */
export const mcpAppResourceDescriptorSchema = z.object({
  uri: mcpAppUiUriSchema,
  title: z.string().trim().min(1).max(WEBVIEW_LIMITS.titleChars),
  alt: z.string().trim().min(1).max(WEBVIEW_LIMITS.altChars),
  height: z.number().int().min(WEBVIEW_LIMITS.minReservedHeight).max(WEBVIEW_LIMITS.maxReservedHeight).default(WEBVIEW_LIMITS.defaultHeight),
  size: z.number().int().min(0).max(WEBVIEW_LIMITS.fileBytes).optional(),
  asset: assetRefSchema.optional(),
  server: z.string().trim().min(1).max(128).optional(),
  resourceUrl: allowedResourceProxyUrlSchema.optional(),
  inlineHtml: z.string().max(WEBVIEW_LIMITS.inlineBytes).optional(),
  meta: mcpAppResourceMetaSchema.optional(),
  allowedTools: z.array(z.string().min(1).max(256)).max(64).optional(),
}).strict();
export type McpAppResourceDescriptor = z.infer<typeof mcpAppResourceDescriptorSchema>;

/** Parses an Axo content-addressed widget URI (`ui://axo/widget/<sha256>`). */
export function parseAxoWidgetUri(uri: unknown): { asset: string; hex: string } | null {
  if (typeof uri !== "string") return null;
  const match = AXO_WIDGET_URI_RE.exec(uri.trim());
  if (!match) return null;
  const hex = match[1]!;
  return { asset: `sha256:${hex}`, hex };
}

/** Formats an Axo `sha256:<hex>` or `<hex>` digest as a `ui://axo/widget/<hex>` URI. */
export function axoWidgetUri(assetOrHex: string): string | null {
  const match = ASSET_HEX_RE.exec(assetOrHex.trim());
  return match ? `${AXO_WIDGET_URI_PREFIX}${match[1]!}` : null;
}

/** Default authenticated Worker proxy path for reading an upstream MCP App `ui://` resource. */
export function mcpAppDefaultResourceUrl(uri: string, _server?: string): string {
  const params = new URLSearchParams();
  params.set("uri", uri);
  return `/api/v1/account/mcpfs/resources/read?${params.toString()}`;
}

export interface McpAppToolInfo {
  id?: string;
  tool: {
    name: string;
    description?: string;
    inputSchema?: Record<string, unknown>;
  };
}

export interface McpAppToolResultPayload {
  content: Array<Record<string, unknown>>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  _meta?: Record<string, unknown>;
}

export interface McpAppHostContext {
  theme: "light" | "dark";
  displayMode: McpAppDisplayMode;
  availableDisplayModes: McpAppDisplayMode[];
  platform: "web" | "desktop" | "mobile";
  styles: {
    variables: Record<string, string>;
  };
  containerDimensions?: {
    maxHeight?: number;
    maxWidth?: number;
  };
  toolInfo?: McpAppToolInfo;
  locale?: string;
  timeZone?: string;
}

function normalizeDisplayModes(
  displayMode: McpAppDisplayMode,
  available?: readonly McpAppDisplayMode[],
): McpAppDisplayMode[] {
  const valid = (available ?? []).filter(
    (mode): mode is McpAppDisplayMode => mode === "inline" || mode === "fullscreen" || mode === "pip",
  );
  const modes = valid.length ? [...new Set(valid)] : [displayMode];
  if (!modes.includes(displayMode)) modes.unshift(displayMode);
  return modes;
}

/** Maps Axo's validated theme tokens into standard MCP Apps `hostContext`. */
export function mcpAppHostContext(
  theme: WebviewTheme,
  options?: {
    displayMode?: McpAppDisplayMode;
    availableDisplayModes?: readonly McpAppDisplayMode[];
    platform?: "web" | "desktop" | "mobile";
    maxHeight?: number;
    maxWidth?: number;
    toolInfo?: McpAppToolInfo;
    locale?: string;
    timeZone?: string;
  },
): McpAppHostContext {
  const vars: Record<string, string> = {
    ...theme.vars,
    "--color-text-primary": theme.vars["--fg"] ?? (theme.scheme === "dark" ? "#f5f5f7" : "#1d1d1f"),
    "--color-text-secondary": theme.vars["--muted"] ?? (theme.scheme === "dark" ? "#b0b0ba" : "#595962"),
    "--color-background-primary": theme.vars["--bg"] ?? "transparent",
    "--color-border-primary": theme.vars["--border"] ?? (theme.scheme === "dark" ? "#38383d" : "#d8d8df"),
    "--color-accent-primary": theme.vars["--accent"] ?? (theme.scheme === "dark" ? "#77b9ff" : "#005abb"),
    "--font-sans": theme.vars["--font"] ?? "system-ui, sans-serif",
    "--font-mono": theme.vars["--mono"] ?? "ui-monospace, SFMono-Regular, Menlo, monospace",
    "--border-radius-md": theme.vars["--radius"] ?? "12px",
  };
  const displayMode = options?.displayMode ?? "inline";
  return {
    theme: theme.scheme,
    displayMode,
    availableDisplayModes: normalizeDisplayModes(displayMode, options?.availableDisplayModes),
    platform: options?.platform ?? "web",
    styles: { variables: vars },
    containerDimensions: {
      maxHeight: options?.maxHeight ?? WEBVIEW_LIMITS.maxShownHeight,
      ...(options?.maxWidth !== undefined ? { maxWidth: options.maxWidth } : {}),
    },
    ...(options?.toolInfo ? { toolInfo: options.toolInfo } : {}),
    ...(options?.locale ? { locale: options.locale } : {}),
    ...(options?.timeZone ? { timeZone: options.timeZone } : {}),
  };
}

export function mcpAppHostContextNotification(
  theme: WebviewTheme,
  options?: Parameters<typeof mcpAppHostContext>[1],
): { jsonrpc: "2.0"; method: "ui/notifications/host-context-changed"; params: McpAppHostContext } {
  return {
    jsonrpc: "2.0",
    method: "ui/notifications/host-context-changed",
    params: mcpAppHostContext(theme, options),
  };
}

export function mcpAppToolInputNotification(
  argumentsObj: Record<string, unknown>,
): { jsonrpc: "2.0"; method: "ui/notifications/tool-input"; params: { arguments: Record<string, unknown> } } {
  return {
    jsonrpc: "2.0",
    method: "ui/notifications/tool-input",
    params: { arguments: argumentsObj },
  };
}

export function mcpAppToolResultNotification(
  result: McpAppToolResultPayload,
): { jsonrpc: "2.0"; method: "ui/notifications/tool-result"; params: McpAppToolResultPayload } {
  return {
    jsonrpc: "2.0",
    method: "ui/notifications/tool-result",
    params: result,
  };
}

export function mcpAppToolCancelledNotification(
  reason?: string,
): { jsonrpc: "2.0"; method: "ui/notifications/tool-cancelled"; params: { reason?: string } } {
  return {
    jsonrpc: "2.0",
    method: "ui/notifications/tool-cancelled",
    params: reason ? { reason } : {},
  };
}

export interface McpAppUserMessage {
  role: "user";
  text: string;
  content: Array<Record<string, unknown>>;
}

export interface McpAppModelContextUpdate {
  content?: Array<Record<string, unknown>>;
  structuredContent?: Record<string, unknown>;
}

export type McpAppToolAllowlist =
  | ReadonlySet<string>
  | readonly string[]
  | ((name: string) => boolean);

export interface McpAppHostHandlers {
  reservedHeight: number;
  getTheme(): WebviewTheme;
  displayMode?: McpAppDisplayMode;
  getDisplayMode?: () => McpAppDisplayMode;
  availableDisplayModes?: readonly McpAppDisplayMode[];
  platform?: "web" | "desktop" | "mobile";
  hostVersion?: string;
  toolInfo?: McpAppToolInfo;
  locale?: string;
  timeZone?: string;
  getToolInput?: () => Record<string, unknown> | undefined;
  getToolResult?: () => McpAppToolResultPayload | undefined;
  allowedTools?: McpAppToolAllowlist;
  onResize?: (height: number) => void;
  onOpenLink?: (url: string) => boolean;
  onInitialized?: () => void;
  onToolCall?: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  onRequestDisplayMode?: (mode: McpAppDisplayMode) => McpAppDisplayMode | Promise<McpAppDisplayMode>;
  onMessage?: (message: McpAppUserMessage) => boolean | void | Promise<boolean | void>;
  onUpdateModelContext?: (context: McpAppModelContextUpdate) => void | Promise<void>;
  onLog?: (params: Record<string, unknown>) => void;
  postMessage: (payload: unknown) => void;
}

type JsonRpcIncoming = {
  jsonrpc?: unknown;
  id?: string | number;
  method?: unknown;
  params?: Record<string, unknown>;
};

const MAX_UI_MESSAGE_CHARS = 32_768;
const MAX_MODEL_CONTEXT_CHARS = 65_536;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDisplayMode(value: unknown): value is McpAppDisplayMode {
  return value === "inline" || value === "fullscreen" || value === "pip";
}

function isToolAllowed(name: string, allowlist: McpAppToolAllowlist | undefined): boolean {
  if (!allowlist) return true;
  if (typeof allowlist === "function") return allowlist(name);
  if (Array.isArray(allowlist)) return allowlist.includes(name);
  return (allowlist as ReadonlySet<string>).has(name);
}

function parseUiMessageParams(params: Record<string, unknown> | undefined): McpAppUserMessage | null {
  if (!params) return null;
  const role = params.role;
  if (role !== undefined && role !== "user") return null;
  const rawContent = params.content;
  const items = Array.isArray(rawContent) ? rawContent : isPlainObject(rawContent) ? [rawContent] : null;
  if (!items || !items.length) return null;
  const content: Array<Record<string, unknown>> = [];
  const textParts: string[] = [];
  let totalChars = 0;
  for (const item of items) {
    if (!isPlainObject(item)) return null;
    if (item.type === "text" && typeof item.text === "string") {
      totalChars += item.text.length;
      if (totalChars > MAX_UI_MESSAGE_CHARS) return null;
      textParts.push(item.text);
      content.push({ type: "text", text: item.text });
    }
  }
  const text = textParts.join("\n").trim();
  if (!text) return null;
  return { role: "user", text, content };
}

function parseModelContextParams(params: Record<string, unknown> | undefined): McpAppModelContextUpdate | null {
  if (!params) return {};
  const content = params.content;
  const structuredContent = params.structuredContent;
  if (content !== undefined && (!Array.isArray(content) || !content.every(isPlainObject))) return null;
  if (structuredContent !== undefined && !isPlainObject(structuredContent)) return null;
  try {
    const serialized = JSON.stringify({ content, structuredContent });
    if (serialized.length > MAX_MODEL_CONTEXT_CHARS) return null;
  } catch {
    return null;
  }
  return {
    ...(content ? { content } : {}),
    ...(structuredContent ? { structuredContent } : {}),
  };
}

/**
 * Handles one `postMessage` payload from an MCP App iframe (`io.modelcontextprotocol/ui`).
 * Returns `true` if the payload was a recognized MCP Apps JSON-RPC 2.0 message.
 */
export function handleMcpAppMessage(raw: unknown, handlers: McpAppHostHandlers): boolean {
  if (typeof raw !== "object" || raw === null) return false;
  const msg = raw as JsonRpcIncoming;
  if (msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return false;
  const hasId = typeof msg.id === "string" || typeof msg.id === "number";
  const replyResult = (result: unknown) => {
    if (hasId) handlers.postMessage({ jsonrpc: "2.0", id: msg.id, result });
  };
  const replyError = (code: number, message: string) => {
    if (hasId) handlers.postMessage({ jsonrpc: "2.0", id: msg.id, error: { code, message } });
  };
  const currentDisplayMode = (): McpAppDisplayMode =>
    handlers.getDisplayMode?.() ?? handlers.displayMode ?? "inline";

  switch (msg.method) {
    case "ping": {
      replyResult({});
      return true;
    }

    case "ui/initialize": {
      const hostContext = mcpAppHostContext(handlers.getTheme(), {
        displayMode: currentDisplayMode(),
        availableDisplayModes: handlers.availableDisplayModes,
        platform: handlers.platform,
        toolInfo: handlers.toolInfo,
        locale: handlers.locale,
        timeZone: handlers.timeZone,
      });
      const hostCapabilities: Record<string, unknown> = {};
      if (handlers.onOpenLink) hostCapabilities.openLinks = {};
      if (handlers.onToolCall) hostCapabilities.serverTools = {};
      if (handlers.onMessage) hostCapabilities.message = { text: {} };
      if (handlers.onUpdateModelContext) hostCapabilities.updateModelContext = { text: {} };
      if (handlers.onLog) hostCapabilities.logging = {};
      replyResult({
        protocolVersion: MCP_APPS_PROTOCOL_VERSION,
        hostInfo: { name: "Axo", version: handlers.hostVersion ?? "1" },
        hostCapabilities,
        hostContext,
      });
      return true;
    }

    case "ui/notifications/initialized": {
      const toolInput = handlers.getToolInput?.();
      if (toolInput !== undefined) {
        handlers.postMessage(mcpAppToolInputNotification(toolInput));
      }
      const toolResult = handlers.getToolResult?.();
      if (toolResult !== undefined) {
        handlers.postMessage(mcpAppToolResultNotification(toolResult));
      }
      handlers.onInitialized?.();
      return true;
    }

    case "ui/notifications/size-changed": {
      const height = msg.params?.height;
      if (height !== undefined && handlers.onResize) {
        handlers.onResize(clampWebviewHeight(height, handlers.reservedHeight));
      }
      return true;
    }

    case "ui/open-link": {
      const url = webviewOpenUrl(msg.params?.url);
      if (!url) {
        replyResult({ isError: true });
        return true;
      }
      const opened = handlers.onOpenLink ? handlers.onOpenLink(url) : false;
      replyResult(opened ? {} : { isError: true });
      return true;
    }

    case "ui/request-display-mode": {
      const requested = msg.params?.mode;
      if (!isDisplayMode(requested)) {
        replyError(-32602, "ui/request-display-mode requires mode ('inline' | 'fullscreen' | 'pip')");
        return true;
      }
      if (!handlers.onRequestDisplayMode) {
        replyResult({ mode: currentDisplayMode() });
        return true;
      }
      try {
        const outcome = handlers.onRequestDisplayMode(requested);
        if (outcome && typeof (outcome as Promise<McpAppDisplayMode>).then === "function") {
          void (outcome as Promise<McpAppDisplayMode>).then(
            (actual) => replyResult({ mode: isDisplayMode(actual) ? actual : currentDisplayMode() }),
            () => replyResult({ mode: currentDisplayMode() }),
          );
        } else {
          replyResult({ mode: isDisplayMode(outcome) ? outcome : currentDisplayMode() });
        }
      } catch {
        replyResult({ mode: currentDisplayMode() });
      }
      return true;
    }

    case "ui/message": {
      const parsed = parseUiMessageParams(msg.params);
      if (!parsed) {
        replyError(-32602, "ui/message requires role 'user' and non-empty text content");
        return true;
      }
      if (!handlers.onMessage) {
        replyResult({ isError: true });
        return true;
      }
      try {
        const outcome = handlers.onMessage(parsed);
        if (outcome && typeof (outcome as Promise<boolean | void>).then === "function") {
          void (outcome as Promise<boolean | void>).then(
            (accepted) => replyResult(accepted === false ? { isError: true } : {}),
            () => replyResult({ isError: true }),
          );
        } else {
          replyResult(outcome === false ? { isError: true } : {});
        }
      } catch {
        replyResult({ isError: true });
      }
      return true;
    }

    case "ui/update-model-context": {
      const parsed = parseModelContextParams(msg.params);
      if (!parsed) {
        replyError(-32602, "ui/update-model-context requires valid content and/or structuredContent");
        return true;
      }
      if (!handlers.onUpdateModelContext) {
        replyResult({});
        return true;
      }
      try {
        const outcome = handlers.onUpdateModelContext(parsed);
        if (outcome && typeof (outcome as Promise<void>).then === "function") {
          void (outcome as Promise<void>).then(
            () => replyResult({}),
            (err) => replyError(-32603, err instanceof Error ? err.message : String(err)),
          );
        } else {
          replyResult({});
        }
      } catch (err) {
        replyError(-32603, err instanceof Error ? err.message : String(err));
      }
      return true;
    }

    case "notifications/message": {
      handlers.onLog?.(isPlainObject(msg.params) ? msg.params : {});
      return true;
    }

    case "tools/call": {
      if (!handlers.onToolCall) {
        replyError(-32601, "Server tool calls are not enabled for this sandboxed app");
        return true;
      }
      const rawName = msg.params?.name;
      const args = msg.params?.arguments;
      const name = typeof rawName === "string" ? rawName.trim() : "";
      if (!name) {
        replyError(-32602, "tools/call requires a non-empty tool name");
        return true;
      }
      if (args !== undefined && !isPlainObject(args)) {
        replyError(-32602, "tools/call arguments must be a JSON object");
        return true;
      }
      if (!isToolAllowed(name, handlers.allowedTools)) {
        replyError(-32602, `Tool "${name}" is not allowed for this sandboxed app`);
        return true;
      }
      const argObj = isPlainObject(args) ? args : {};
      void handlers.onToolCall(name, argObj).then(
        (result) => replyResult(result),
        (err) => {
          const rawCode = typeof err === "object" && err !== null && "code" in err
            ? (err as { code?: unknown }).code
            : undefined;
          const code = typeof rawCode === "number" && Number.isInteger(rawCode) ? rawCode : -32603;
          replyError(code, err instanceof Error ? err.message : String(err));
        },
      );
      return true;
    }

    default:
      if (msg.method.startsWith("ui/")) {
        if (hasId) replyError(-32601, `Unsupported MCP Apps method: ${msg.method}`);
        return true;
      }
      return false;
  }
}
