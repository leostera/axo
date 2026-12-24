import { z } from "zod";
import {
  MCP_APPS_MIME_TYPE,
  mcpAppResourceMetaSchema,
  mcpAppToolMetaSchema,
  mcpAppUiUriSchema,
  type McpAppResourceMeta,
  type McpAppToolMeta,
} from "./mcp-apps.ts";

/**
 * Shared contracts and sanitizers for third-party upstream MCP Apps (`io.modelcontextprotocol/ui`)
 * proxied through the account's `mcpfs` connection.
 *
 * Kept separate from `./mcp-apps.ts` and `./webview.ts` so Web, iOS, and Worker share one
 * compact, strictly validated wire contract for upstream `ui://` resources and tool metadata.
 */

export const MCP_APP_UPSTREAM_DETAILS_VERSION = 1 as const;
export const MCPFS_UI_TOOLS_PATH = "/api/v1/account/mcpfs/tools/ui" as const;
export const MCPFS_UI_TOOL_CALL_PATH = "/api/v1/account/mcpfs/tools/call" as const;
export const MCPFS_UI_RESOURCES_PATH = "/api/v1/account/mcpfs/resources" as const;
export const MCPFS_UI_RESOURCE_READ_PATH = "/api/v1/account/mcpfs/resources/read" as const;

export const MCPFS_UI_TOOL_CALL_LIMITS = {
  /** Max raw UTF-8 JSON request body size accepted by `POST /api/v1/account/mcpfs/tools/call`. */
  maxRequestBytes: 64 * 1024,
  /** Max serialized UTF-8 byte size of `arguments` forwarded to upstream `tools/call`. */
  maxArgumentsBytes: 32 * 1024,
  /** Max nesting depth allowed for `arguments` and returned `CallToolResult` JSON structures. */
  maxJsonDepth: 16,
  /** Max MCP content blocks retained in a returned `CallToolResult`. */
  maxContentBlocks: 64,
  /** Max total serialized UTF-8 JSON bytes returned by `POST /api/v1/account/mcpfs/tools/call`. */
  maxResultBytes: 256 * 1024,
} as const;

export const MCP_APP_UPSTREAM_LIMITS = {
  /** Max decoded HTML bytes returned by `GET /api/v1/account/mcpfs/resources/read`. */
  maxHtmlBytes: 2 * 1024 * 1024,
  /** Max inline HTML bytes retained directly inside a `pi/3` transcript `toolResult.details`. */
  maxInlineHtmlBytes: 64 * 1024,
  /** Max `ui://` resources preserved from a single `tools/call` result. */
  maxResourcesPerResult: 4,
  /** Max serialized bytes retained for sanitized `_meta` on `tools/call` results. */
  maxMetaBytes: 16 * 1024,
  maxServerNameChars: 128,
  maxToolNameChars: 256,
  maxTitleChars: 256,
  maxDescriptionChars: 512,
  maxMimeTypeChars: 128,
  maxPermissions: 8,
  /** Covers worst-case percent-encoding of a 512-character UTF-8 `ui://` URI plus route prefix. */
  maxReadPathChars: 5120,
} as const;

/** Safe server identifier (no control characters or leading/trailing whitespace). */
export const mcpfsServerNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(MCP_APP_UPSTREAM_LIMITS.maxServerNameChars)
  .refine((value) => !/[\u0000-\u001f\u007f]/.test(value), "Server name cannot contain control characters");

/** Safe tool identifier (no control characters or leading/trailing whitespace). */
export const mcpfsToolNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(MCP_APP_UPSTREAM_LIMITS.maxToolNameChars)
  .refine((value) => !/[\u0000-\u001f\u007f]/.test(value), "Tool name cannot contain control characters");

/** Request body for `POST /api/v1/account/mcpfs/tools/call` (interactive MCP App tool call proxy). */
export const mcpfsUiToolCallRequestSchema = z.object({
  server: mcpfsServerNameSchema,
  name: mcpfsToolNameSchema,
  arguments: z.custom<Record<string, unknown>>(
    (value) => isPlainRecord(value),
    "arguments must be a JSON object",
  ).optional(),
  resourceUri: mcpAppUiUriSchema.optional(),
  sourceTool: mcpfsToolNameSchema.optional(),
}).strict();
export type McpfsUiToolCallRequest = z.infer<typeof mcpfsUiToolCallRequestSchema>;

/** Bounded MCP `CallToolResult` JSON returned by `POST /api/v1/account/mcpfs/tools/call`. */
export const mcpfsUiToolCallResponseSchema = z.object({
  content: z.array(z.record(z.string(), z.unknown())).max(MCPFS_UI_TOOL_CALL_LIMITS.maxContentBlocks),
  structuredContent: z.record(z.string(), z.unknown()).optional(),
  isError: z.boolean().optional(),
  _meta: z.record(z.string(), z.unknown()).optional(),
}).strict();
export type McpfsUiToolCallResponse = z.infer<typeof mcpfsUiToolCallResponseSchema>;

/** Compact `ui://` resource reference (optionally carrying small inline HTML from `tools/call`). */
export const mcpAppInlineUiResourceSchema = z.object({
  uri: mcpAppUiUriSchema,
  mimeType: z.string().min(1).max(MCP_APP_UPSTREAM_LIMITS.maxMimeTypeChars).optional(),
  /** Present only when `tools/call` returned small inline HTML directly (<= 64 KiB). */
  html: z.string().max(MCP_APP_UPSTREAM_LIMITS.maxInlineHtmlBytes).optional(),
  /** Set to `true` when inline HTML in `tools/call` exceeded `maxInlineHtmlBytes` and was omitted. */
  htmlOmitted: z.boolean().optional(),
  ui: mcpAppResourceMetaSchema.optional(),
}).strict();
export type McpAppInlineUiResource = z.infer<typeof mcpAppInlineUiResourceSchema>;

/**
 * Compact `toolResult.details` descriptor recorded on a transcript `toolResult` when an upstream
 * `mcpfs` tool declares `_meta.ui.resourceUri` (in `tools/list` or `tools/call` `_meta`) and/or
 * returns `ui://` resource blocks in its `tools/call` content.
 *
 * Clients should render an inline HTML block from `resources` only when an entry matches
 * `resourceUri` and carries `html`; otherwise fetch the upstream HTML + sanitized CSP metadata
 * from `readPath`.
 */
export const mcpAppUpstreamDetailsSchema = z.object({
  mcpApp: z.literal(MCP_APP_UPSTREAM_DETAILS_VERSION),
  source: z.literal("mcpfs"),
  server: mcpfsServerNameSchema,
  tool: z.string().min(1).max(MCP_APP_UPSTREAM_LIMITS.maxToolNameChars),
  resourceUri: mcpAppUiUriSchema,
  visibility: z.array(z.enum(["model", "app"])).min(1).max(2).optional(),
  title: z.string().trim().min(1).max(MCP_APP_UPSTREAM_LIMITS.maxTitleChars).optional(),
  resources: z.array(mcpAppInlineUiResourceSchema).min(1).max(MCP_APP_UPSTREAM_LIMITS.maxResourcesPerResult).optional(),
  readPath: z.string().min(1).max(MCP_APP_UPSTREAM_LIMITS.maxReadPathChars),
}).strict();
export type McpAppUpstreamDetails = z.infer<typeof mcpAppUpstreamDetailsSchema>;

/** One cached `mcpfs` tool that declares `_meta.ui` (`GET /api/v1/account/mcpfs/tools/ui`). */
export const mcpfsUiToolSummarySchema = z.object({
  server: mcpfsServerNameSchema,
  tool: z.string().min(1).max(MCP_APP_UPSTREAM_LIMITS.maxToolNameChars),
  title: z.string().min(1).max(MCP_APP_UPSTREAM_LIMITS.maxTitleChars),
  ui: mcpAppToolMetaSchema,
  readPath: z.string().min(1).max(MCP_APP_UPSTREAM_LIMITS.maxReadPathChars),
}).strict();
export type McpfsUiToolSummary = z.infer<typeof mcpfsUiToolSummarySchema>;

/** Response body for `GET /api/v1/account/mcpfs/tools/ui`. */
export const mcpfsUiToolsResponseSchema = z.object({
  connected: z.boolean(),
  tools: z.array(mcpfsUiToolSummarySchema),
  syncedAt: z.string().nullable(),
}).strict();
export type McpfsUiToolsResponse = z.infer<typeof mcpfsUiToolsResponseSchema>;

/** One upstream `ui://` MCP App resource listed via `GET /api/v1/account/mcpfs/resources`. */
export const mcpfsUiResourceSummarySchema = z.object({
  uri: mcpAppUiUriSchema,
  name: z.string().min(1).max(MCP_APP_UPSTREAM_LIMITS.maxToolNameChars),
  title: z.string().min(1).max(MCP_APP_UPSTREAM_LIMITS.maxTitleChars).optional(),
  description: z.string().min(1).max(MCP_APP_UPSTREAM_LIMITS.maxDescriptionChars).optional(),
  mimeType: z.string().min(1).max(MCP_APP_UPSTREAM_LIMITS.maxMimeTypeChars).optional(),
  server: mcpfsServerNameSchema.optional(),
  ui: mcpAppResourceMetaSchema.optional(),
  readPath: z.string().min(1).max(MCP_APP_UPSTREAM_LIMITS.maxReadPathChars),
}).strict();
export type McpfsUiResourceSummary = z.infer<typeof mcpfsUiResourceSummarySchema>;

/** Response body for `GET /api/v1/account/mcpfs/resources`. */
export const mcpfsUiResourcesResponseSchema = z.object({
  connected: z.boolean(),
  supported: z.boolean(),
  resources: z.array(mcpfsUiResourceSummarySchema),
  truncated: z.boolean().optional(),
}).strict();
export type McpfsUiResourcesResponse = z.infer<typeof mcpfsUiResourcesResponseSchema>;

/** Response body for `GET /api/v1/account/mcpfs/resources/read?uri=ui://...`. */
export const mcpfsUiResourceResponseSchema = z.object({
  uri: mcpAppUiUriSchema,
  /** Server provenance derived strictly from upstream resource metadata (never echoed from untrusted query params). */
  server: mcpfsServerNameSchema.optional(),
  mimeType: z.string().min(1).max(MCP_APP_UPSTREAM_LIMITS.maxMimeTypeChars),
  html: z.string().max(MCP_APP_UPSTREAM_LIMITS.maxHtmlBytes),
  ui: mcpAppResourceMetaSchema.optional(),
}).strict();
export type McpfsUiResourceResponse = z.infer<typeof mcpfsUiResourceResponseSchema>;

/** Builds the authenticated Axo API path to read an upstream `mcpfs` `ui://` MCP App resource. */
export function mcpfsResourceReadPath(uri: string): string {
  const params = new URLSearchParams();
  params.set("uri", uri);
  return `${MCPFS_UI_RESOURCE_READ_PATH}?${params.toString()}`;
}

/** Whether a MIME type represents an HTML MCP App document (`text/html;profile=mcp-app` or `text/html`). */
export function isMcpAppHtmlMimeType(mimeType: unknown): boolean {
  if (typeof mimeType !== "string") return false;
  const trimmed = mimeType.trim().toLowerCase();
  if (!trimmed) return false;
  if (trimmed === MCP_APPS_MIME_TYPE) return true;
  const mediaType = trimmed.split(";", 1)[0]?.trim();
  return mediaType === "text/html";
}

/** Normalizes a valid MCP App HTML MIME type, defaulting to `text/html;profile=mcp-app`. */
export function normalizeMcpAppHtmlMimeType(mimeType: unknown): string {
  if (typeof mimeType !== "string") return MCP_APPS_MIME_TYPE;
  const trimmed = mimeType.trim();
  if (!trimmed || !isMcpAppHtmlMimeType(trimmed)) return MCP_APPS_MIME_TYPE;
  if (trimmed.toLowerCase().includes("profile=mcp-app")) return MCP_APPS_MIME_TYPE;
  return "text/html";
}

const AXO_OWN_HOST = "axo.leostera.dev";
const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const PERMISSION_KEY_RE = /^[a-z][a-zA-Z0-9_-]{0,31}$/;
const IPV4_LITERAL_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const NUMERIC_HOST_RE = /^(?:0x[0-9a-f]+|0[0-7]+|\d+)$/i;

function isDisallowedHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (!host || host.length > 253) return true;
  if (host.endsWith(".") || host.startsWith(".") || host.includes("..")) return true;
  if (!/^[a-z0-9.-]+$/.test(host)) return true;
  if (host === AXO_OWN_HOST || host.endsWith(`.${AXO_OWN_HOST}`)) return true;
  if (
    host === "localhost"
    || host.endsWith(".localhost")
    || host.endsWith(".local")
    || host.endsWith(".internal")
    || host.endsWith(".home.arpa")
  ) {
    return true;
  }
  if (!host.includes(".")) return true;
  if (IPV4_LITERAL_RE.test(host) || NUMERIC_HOST_RE.test(host)) return true;
  // Reject IPv4 octets in non-decimal forms like 0x7f.0.0.1
  if (host.split(".").every((label) => NUMERIC_HOST_RE.test(label))) return true;
  return false;
}

/**
 * Strictly validates and normalizes one upstream MCP App CSP domain origin.
 *
 * Accepts only bare `https://host[:port]` (or `wss://host[:port]` when `allowWss` is true) and
 * single leading subdomain wildcards `https://*.example.com[:port]`. Rejects CSP separators,
 * paths, credentials, TLD wildcards, IP literals, private/local hosts, and `axo.leostera.dev`.
 */
export function sanitizeMcpAppCspDomain(
  raw: unknown,
  options?: { allowWss?: boolean },
): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 255) return null;
  if (/[\s\u0000-\u001f\u007f;,'"`\\@]/.test(raw)) return null;

  const lower = raw.toLowerCase();
  let scheme: "https:" | "wss:";
  let rest: string;
  if (lower.startsWith("https://")) {
    scheme = "https:";
    rest = raw.slice("https://".length);
  } else if (options?.allowWss && lower.startsWith("wss://")) {
    scheme = "wss:";
    rest = raw.slice("wss://".length);
  } else {
    return null;
  }

  let wildcard = false;
  if (rest.startsWith("*.")) {
    wildcard = true;
    rest = rest.slice(2);
  }
  if (!rest || rest.includes("*") || rest.includes("[") || rest.includes("]")) return null;

  let parsed: URL;
  try {
    parsed = new URL(`${scheme}//${rest}`);
  } catch {
    return null;
  }
  if (parsed.protocol !== scheme) return null;
  if (parsed.username || parsed.password) return null;
  if ((parsed.pathname !== "/" && parsed.pathname !== "") || parsed.search || parsed.hash) return null;
  // Reject trailing slash if raw had an explicit path beyond bare origin.
  const withoutTrailingSlash = raw.endsWith("/") ? raw.slice(0, -1) : raw;
  const expectedPrefix = `${scheme}//${wildcard ? "*." : ""}`;
  if (withoutTrailingSlash.slice(expectedPrefix.length).includes("/")) return null;

  const hostname = parsed.hostname.toLowerCase();
  if (isDisallowedHost(hostname)) return null;
  // Wildcards require at least two labels after `*.` (e.g. `*.example.com`, never `*.com`)
  // and must never match Axo's own host (e.g. `https://*.leostera.dev` matches `axo.leostera.dev`).
  if (wildcard) {
    if (hostname.split(".").length < 2) return null;
    if (AXO_OWN_HOST === hostname || AXO_OWN_HOST.endsWith(`.${hostname}`)) return null;
  }

  if (parsed.port === "0") return null;
  const port = parsed.port ? `:${parsed.port}` : "";
  return `${scheme}//${wildcard ? "*." : ""}${hostname}${port}`;
}

function sanitizeCspList(raw: unknown, max: number, allowWss = false): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (out.length >= max) break;
    const cleaned = sanitizeMcpAppCspDomain(item, { allowWss });
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out.length > 0 ? out : undefined;
}

function sanitizeDomainField(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 255) return undefined;
  if (/[\s\u0000-\u001f\u007f;,'"`\\/@:]/.test(raw)) return undefined;
  const host = raw.toLowerCase();
  if (isDisallowedHost(host)) return undefined;
  return host;
}

/**
 * Extracts and validates `_meta.ui.visibility` independently of `resourceUri`, so app-only tools
 * (`visibility: ["app"]`) remain hidden from the model even if `resourceUri` is absent or invalid.
 */
export function sanitizeMcpAppToolVisibility(rawMeta: unknown): Array<"model" | "app"> | undefined {
  if (!isPlainRecord(rawMeta)) return undefined;
  const rawUi = isPlainRecord(rawMeta.ui) ? rawMeta.ui : null;
  if (!rawUi || !Array.isArray(rawUi.visibility)) return undefined;
  const valid: Array<"model" | "app"> = [];
  for (const entry of rawUi.visibility) {
    if ((entry === "model" || entry === "app") && !valid.includes(entry)) {
      valid.push(entry);
    }
  }
  return valid.length > 0 ? valid : undefined;
}

/**
 * Extracts and validates `_meta.ui` (or legacy flat `_meta["ui/resourceUri"]`) from an upstream
 * tool definition or `tools/call` `_meta` object. Drops invalid URIs or unknown fields safely.
 */
export function sanitizeMcpAppToolMeta(rawMeta: unknown): McpAppToolMeta | undefined {
  if (!isPlainRecord(rawMeta)) return undefined;
  const rawUi = isPlainRecord(rawMeta.ui) ? rawMeta.ui : null;
  const rawUri = rawUi?.resourceUri !== undefined ? rawUi.resourceUri : rawMeta["ui/resourceUri"];
  const parsedUri = mcpAppUiUriSchema.safeParse(rawUri);
  if (!parsedUri.success) return undefined;

  const visibility = sanitizeMcpAppToolVisibility(rawMeta);
  return {
    resourceUri: parsedUri.data,
    ...(visibility ? { visibility } : {}),
  };
}

/** Sanitizes an upstream resource's `_meta.ui` object (CSP domains, permissions, domain, prefersBorder). */
export function sanitizeMcpAppResourceMeta(rawUi: unknown): McpAppResourceMeta | undefined {
  if (!isPlainRecord(rawUi)) return undefined;
  const out: McpAppResourceMeta = {};

  if (isPlainRecord(rawUi.csp)) {
    const connectDomains = sanitizeCspList(rawUi.csp.connectDomains, 32, true);
    const resourceDomains = sanitizeCspList(rawUi.csp.resourceDomains, 32, false);
    const frameDomains = sanitizeCspList(rawUi.csp.frameDomains, 16, false);
    const baseUriDomains = sanitizeCspList(rawUi.csp.baseUriDomains, 8, false);
    if (connectDomains || resourceDomains || frameDomains || baseUriDomains) {
      out.csp = {
        ...(connectDomains ? { connectDomains } : {}),
        ...(resourceDomains ? { resourceDomains } : {}),
        ...(frameDomains ? { frameDomains } : {}),
        ...(baseUriDomains ? { baseUriDomains } : {}),
      };
    }
  }

  if (isPlainRecord(rawUi.permissions)) {
    const permissions: Record<string, Record<string, never>> = {};
    let count = 0;
    for (const [key, value] of Object.entries(rawUi.permissions)) {
      if (count >= MCP_APP_UPSTREAM_LIMITS.maxPermissions) break;
      if (FORBIDDEN_OBJECT_KEYS.has(key) || !PERMISSION_KEY_RE.test(key)) continue;
      if (!isPlainRecord(value)) continue;
      permissions[key] = {};
      count += 1;
    }
    if (count > 0) out.permissions = permissions;
  }

  const domain = sanitizeDomainField(rawUi.domain);
  if (domain) out.domain = domain;

  if (typeof rawUi.prefersBorder === "boolean") {
    out.prefersBorder = rawUi.prefersBorder;
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

/** Extracts and sanitizes `_meta.ui` from an upstream resource's `_meta` record. */
export function extractMcpAppResourceMeta(rawMeta: unknown): McpAppResourceMeta | undefined {
  if (!isPlainRecord(rawMeta)) return undefined;
  return sanitizeMcpAppResourceMeta(rawMeta.ui);
}

/**
 * Sanitizes an arbitrary upstream `_meta` record from a `tools/call` result:
 * - Strips prototype-polluting keys (`__proto__`, `constructor`, `prototype`).
 * - Normalizes `ui` / `"ui/resourceUri"` via `sanitizeMcpAppToolMeta`.
 * - Bounds depth, collection sizes, string lengths, and total serialized byte size.
 */
export function sanitizeMcpToolResultMeta(rawMeta: unknown): Record<string, unknown> | undefined {
  if (!isPlainRecord(rawMeta)) return undefined;
  const cleaned: Record<string, unknown> = {};
  const normalizedUi = sanitizeMcpAppToolMeta(rawMeta);
  if (normalizedUi) {
    cleaned.ui = normalizedUi;
  }

  let keysAdded = normalizedUi ? 1 : 0;
  for (const [key, value] of Object.entries(rawMeta)) {
    if (keysAdded >= 32) break;
    if (FORBIDDEN_OBJECT_KEYS.has(key)) continue;
    if (key === "ui" || key === "ui/resourceUri") continue;
    const safeValue = sanitizeJsonValue(value, 0);
    if (safeValue !== undefined) {
      cleaned[key] = safeValue;
      keysAdded += 1;
    }
  }

  if (Object.keys(cleaned).length === 0) return undefined;
  const encoded = new TextEncoder().encode(JSON.stringify(cleaned));
  if (encoded.byteLength <= MCP_APP_UPSTREAM_LIMITS.maxMetaBytes) {
    return cleaned;
  }
  // If oversized due to non-UI metadata, still preserve sanitized `ui` alone.
  return normalizedUi ? { ui: normalizedUi } : undefined;
}

function sanitizeJsonValue(value: unknown, depth: number): unknown {
  if (depth > 6) return undefined;
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string") return value.length <= 4096 ? value : value.slice(0, 4096);
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      if (out.length >= 64) break;
      const safe = sanitizeJsonValue(item, depth + 1);
      if (safe !== undefined) out.push(safe);
    }
    return out;
  }
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [k, v] of Object.entries(value)) {
      if (count >= 32) break;
      if (FORBIDDEN_OBJECT_KEYS.has(k)) continue;
      const safe = sanitizeJsonValue(v, depth + 1);
      if (safe !== undefined) {
        out[k] = safe;
        count += 1;
      }
    }
    return out;
  }
  return undefined;
}

/**
 * Strictly validates and sanitizes `arguments` for `POST /api/v1/account/mcpfs/tools/call`.
 * Rejects non-objects, prototype-polluting keys, non-finite numbers, excessive nesting depth,
 * and payloads exceeding `MCPFS_UI_TOOL_CALL_LIMITS.maxArgumentsBytes`.
 */
export function sanitizeMcpAppToolArguments(
  raw: unknown,
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: {} };
  if (!isPlainRecord(raw)) {
    return { ok: false, error: "arguments must be a JSON object" };
  }
  const budget = { nodes: 0, maxNodes: 4_096 };
  const checked = validateStrictJsonObject(raw, 0, MCPFS_UI_TOOL_CALL_LIMITS.maxJsonDepth, budget);
  if (!checked.ok) return checked;
  const bytes = new TextEncoder().encode(JSON.stringify(checked.value)).byteLength;
  if (bytes > MCPFS_UI_TOOL_CALL_LIMITS.maxArgumentsBytes) {
    return {
      ok: false,
      error: `arguments exceeds ${MCPFS_UI_TOOL_CALL_LIMITS.maxArgumentsBytes} byte limit`,
    };
  }
  return { ok: true, value: checked.value };
}

/**
 * Sanitizes and bounds an upstream MCP `CallToolResult` before returning it to an MCP App.
 *
 * - Requires a plain object response (returns `reason: "invalid"` otherwise).
 * - Strips prototype-polluting keys (`__proto__`, `constructor`, `prototype`) and non-JSON-safe values.
 * - Keeps valid MCP content block objects (capped at `maxContentBlocks`) and object `structuredContent`.
 * - Sanitizes `_meta` via `sanitizeMcpToolResultMeta`.
 * - Enforces total serialized UTF-8 byte cap (`maxResultBytes`); returns `reason: "tooLarge"` if exceeded.
 */
export function sanitizeMcpAppCallToolResult(
  raw: unknown,
): { ok: true; result: McpfsUiToolCallResponse } | { ok: false; reason: "invalid" | "tooLarge" } {
  if (!isPlainRecord(raw)) {
    return { ok: false, reason: "invalid" };
  }

  const budget = { nodes: 0, maxNodes: 16_384, exceeded: false };
  const content: Array<Record<string, unknown>> = [];
  if (Array.isArray(raw.content)) {
    for (const item of raw.content) {
      if (content.length >= MCPFS_UI_TOOL_CALL_LIMITS.maxContentBlocks) break;
      if (!isPlainRecord(item)) continue;
      if (typeof item.type !== "string" || !item.type.trim() || item.type.length > 64) continue;
      const sanitizedBlock = sanitizeCallResultValue(item, 0, MCPFS_UI_TOOL_CALL_LIMITS.maxJsonDepth, budget);
      if (budget.exceeded) return { ok: false, reason: "tooLarge" };
      if (isPlainRecord(sanitizedBlock) && typeof sanitizedBlock.type === "string") {
        content.push(sanitizedBlock);
      }
    }
  }

  let structuredContent: Record<string, unknown> | undefined;
  if (isPlainRecord(raw.structuredContent)) {
    const sanitized = sanitizeCallResultValue(raw.structuredContent, 0, MCPFS_UI_TOOL_CALL_LIMITS.maxJsonDepth, budget);
    if (budget.exceeded) return { ok: false, reason: "tooLarge" };
    if (isPlainRecord(sanitized)) {
      structuredContent = sanitized;
    }
  }

  const meta = sanitizeMcpToolResultMeta(raw._meta);
  const result: McpfsUiToolCallResponse = {
    content,
    ...(structuredContent !== undefined ? { structuredContent } : {}),
    ...(raw.isError === true ? { isError: true } : {}),
    ...(meta !== undefined ? { _meta: meta } : {}),
  };

  const byteLength = new TextEncoder().encode(JSON.stringify(result)).byteLength;
  if (byteLength > MCPFS_UI_TOOL_CALL_LIMITS.maxResultBytes) {
    return { ok: false, reason: "tooLarge" };
  }

  return { ok: true, result };
}

function validateStrictJsonObject(
  input: Record<string, unknown>,
  depth: number,
  maxDepth: number,
  budget: { nodes: number; maxNodes: number },
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  if (depth > maxDepth) {
    return { ok: false, error: `arguments exceeds maximum nesting depth of ${maxDepth}` };
  }
  if (++budget.nodes > budget.maxNodes) {
    return { ok: false, error: "arguments exceeds maximum structure size" };
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(input)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) {
      return { ok: false, error: `arguments contains disallowed key "${key}"` };
    }
    const val = input[key];
    if (val === undefined) continue;
    const checked = validateStrictJsonValue(val, depth + 1, maxDepth, budget);
    if (!checked.ok) return checked;
    out[key] = checked.value;
  }
  return { ok: true, value: out };
}

function validateStrictJsonValue(
  value: unknown,
  depth: number,
  maxDepth: number,
  budget: { nodes: number; maxNodes: number },
): { ok: true; value: unknown } | { ok: false; error: string } {
  if (depth > maxDepth) {
    return { ok: false, error: `arguments exceeds maximum nesting depth of ${maxDepth}` };
  }
  if (++budget.nodes > budget.maxNodes) {
    return { ok: false, error: "arguments exceeds maximum structure size" };
  }
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return { ok: true, value };
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      return { ok: false, error: "arguments cannot contain non-finite numbers" };
    }
    return { ok: true, value };
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      const checked = validateStrictJsonValue(item, depth + 1, maxDepth, budget);
      if (!checked.ok) return checked;
      out.push(checked.value);
    }
    return { ok: true, value: out };
  }
  if (isPlainRecord(value)) {
    return validateStrictJsonObject(value, depth, maxDepth, budget);
  }
  return { ok: false, error: "arguments must contain only JSON-safe values" };
}

function sanitizeCallResultValue(
  value: unknown,
  depth: number,
  maxDepth: number,
  budget: { nodes: number; maxNodes: number; exceeded: boolean },
): unknown {
  if (budget.exceeded || depth > maxDepth) return undefined;
  if (++budget.nodes > budget.maxNodes) {
    budget.exceeded = true;
    return undefined;
  }
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      const safe = sanitizeCallResultValue(item, depth + 1, maxDepth, budget);
      if (budget.exceeded) return undefined;
      if (safe !== undefined) out.push(safe);
    }
    return out;
  }
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_OBJECT_KEYS.has(key)) continue;
      const safe = sanitizeCallResultValue(value[key], depth + 1, maxDepth, budget);
      if (budget.exceeded) return undefined;
      if (safe !== undefined) out[key] = safe;
    }
    return out;
  }
  return undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
