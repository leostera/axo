import { z } from "zod";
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

export const mcpAppResourceMetaSchema = z.object({
  csp: mcpAppResourceCspSchema.optional(),
  permissions: z.record(z.string(), z.object({}).strict()).optional(),
  domain: z.string().min(1).max(255).optional(),
  prefersBorder: z.boolean().optional(),
}).strict();
export type McpAppResourceMeta = z.infer<typeof mcpAppResourceMetaSchema>;

export interface McpAppHostContext {
  theme: "light" | "dark";
  displayMode: "inline" | "fullscreen";
  availableDisplayModes: Array<"inline" | "fullscreen">;
  platform: "web" | "desktop" | "mobile";
  styles: {
    variables: Record<string, string>;
  };
  containerDimensions?: {
    maxHeight?: number;
    maxWidth?: number;
  };
}

/** Maps Axo's validated theme tokens into standard MCP Apps `hostContext`. */
export function mcpAppHostContext(
  theme: WebviewTheme,
  options?: {
    displayMode?: "inline" | "fullscreen";
    platform?: "web" | "desktop" | "mobile";
    maxHeight?: number;
    maxWidth?: number;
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
    availableDisplayModes: ["inline"],
    platform: options?.platform ?? "web",
    styles: { variables: vars },
    containerDimensions: {
      maxHeight: options?.maxHeight ?? WEBVIEW_LIMITS.maxShownHeight,
      ...(options?.maxWidth !== undefined ? { maxWidth: options.maxWidth } : {}),
    },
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

export interface McpAppHostHandlers {
  reservedHeight: number;
  getTheme(): WebviewTheme;
  displayMode?: "inline" | "fullscreen";
  platform?: "web" | "desktop" | "mobile";
  hostVersion?: string;
  onResize?: (height: number) => void;
  onOpenLink?: (url: string) => boolean;
  onInitialized?: () => void;
  onToolCall?: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  postMessage: (payload: unknown) => void;
}

type JsonRpcIncoming = {
  jsonrpc?: unknown;
  id?: string | number;
  method?: unknown;
  params?: Record<string, unknown>;
};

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

  switch (msg.method) {
    case "ui/initialize": {
      const hostContext = mcpAppHostContext(handlers.getTheme(), {
        displayMode: handlers.displayMode,
        platform: handlers.platform,
      });
      replyResult({
        protocolVersion: MCP_APPS_PROTOCOL_VERSION,
        hostInfo: { name: "Axo", version: handlers.hostVersion ?? "1" },
        hostCapabilities: {
          openLinks: handlers.onOpenLink ? {} : undefined,
          serverTools: handlers.onToolCall ? {} : undefined,
        },
        hostContext,
      });
      return true;
    }

    case "ui/notifications/initialized": {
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

    case "tools/call": {
      if (!handlers.onToolCall) {
        replyError(-32601, "Server tool calls are not enabled for this sandboxed app");
        return true;
      }
      const name = msg.params?.name;
      const args = msg.params?.arguments;
      if (typeof name !== "string" || !name) {
        replyError(-32602, "tools/call requires a non-empty tool name");
        return true;
      }
      const argObj = typeof args === "object" && args !== null && !Array.isArray(args)
        ? (args as Record<string, unknown>)
        : {};
      void handlers.onToolCall(name, argObj).then(
        (result) => replyResult(result),
        (err) => replyError(-32603, err instanceof Error ? err.message : String(err)),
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
