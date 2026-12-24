import {
  MCP_APPS_MIME_TYPE,
  mcpAppResourceCspSchema,
  mcpAppResourceMetaSchema,
  mcpAppUiUriSchema,
  mcpAppUpstreamDetailsSchema,
  mcpfsResourceReadPath,
  parseAxoWidgetUri,
  sanitizeMcpAppResourceUrl,
  WEBVIEW_LIMITS,
  webviewDetailsSchema,
  type McpAppResourceDescriptor,
  type McpAppResourceMeta,
  type McpAppToolResultPayload,
  type WebviewDetails,
} from "@axo/protocol";

export interface McpAppWidget extends McpAppResourceDescriptor {
  readonly toolName?: string;
  readonly callId?: string;
  readonly toolInput?: Record<string, unknown>;
  readonly toolResult?: McpAppToolResultPayload;
  readonly uploadPending?: boolean;
}

export interface ExtractedToolUi {
  readonly page: WebviewDetails | null;
  readonly mcpApp: McpAppWidget | null;
}

const HTML_MIME_RE = /^text\/html(?:;|$)/i;
const MAX_ASSISTANT_WIDGETS = 8;

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNonEmptyString(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLen) : undefined;
}

function safeResourceProxyUrl(value: unknown): string | undefined {
  return sanitizeMcpAppResourceUrl(value) ?? undefined;
}

function clampReservedHeight(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return WEBVIEW_LIMITS.defaultHeight;
  return Math.min(WEBVIEW_LIMITS.maxReservedHeight, Math.max(WEBVIEW_LIMITS.minReservedHeight, Math.round(value)));
}

function parseAllowedTools(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (out.length >= 64) break;
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 256 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out.length ? out : undefined;
}

function parseResourceMeta(raw: unknown): McpAppResourceMeta | undefined {
  const obj = asObject(raw);
  if (!obj) return undefined;
  const direct = mcpAppResourceMetaSchema.safeParse(obj);
  if (direct.success) return direct.data;
  // Tolerate extra non-standard keys on `_meta.ui` by picking known MCP Apps resource metadata keys.
  const candidate: Record<string, unknown> = {};
  if (obj.csp !== undefined) {
    const parsedCsp = mcpAppResourceCspSchema.safeParse(obj.csp);
    if (parsedCsp.success) candidate.csp = parsedCsp.data;
  }
  if (typeof obj.prefersBorder === "boolean") candidate.prefersBorder = obj.prefersBorder;
  if (typeof obj.domain === "string" && obj.domain.trim()) candidate.domain = obj.domain.trim().slice(0, 255);
  if (asObject(obj.permissions)) {
    const parsed = mcpAppResourceMetaSchema.shape.permissions.safeParse(obj.permissions);
    if (parsed.success && parsed.data) candidate.permissions = parsed.data;
  }
  return Object.keys(candidate).length ? (candidate as McpAppResourceMeta) : undefined;
}

function decodeBase64Utf8(blob: string): string | undefined {
  if (!blob || blob.length > Math.ceil((WEBVIEW_LIMITS.inlineBytes * 4) / 3) + 16) return undefined;
  try {
    const binary = atob(blob.replace(/\s+/g, ""));
    if (binary.length > WEBVIEW_LIMITS.inlineBytes) return undefined;
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch {
    return undefined;
  }
}

function fallbackTitleFromUri(uri: string, toolName: string | null): string {
  const withoutScheme = uri.slice("ui://".length);
  const segments = withoutScheme.split("/").filter(Boolean);
  const last = segments.at(-1);
  if (last && !/^[0-9a-f]{64}$/.test(last)) return last.slice(0, WEBVIEW_LIMITS.titleChars);
  if (toolName) return toolName.slice(0, WEBVIEW_LIMITS.titleChars);
  return "Interactive widget";
}

function parseJsonText(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  try {
    return asObject(JSON.parse(trimmed));
  } catch {
    return null;
  }
}

interface RawUiCandidate {
  uri: string;
  title?: string;
  alt?: string;
  height?: number;
  size?: number;
  server?: string;
  resourceUrl?: string;
  inlineHtml?: string;
  meta?: McpAppResourceMeta;
  allowedTools?: string[];
  uploadPending?: boolean;
}

function candidateFromResourceBlock(
  block: Record<string, unknown>,
  options: { allowInlineHtml: boolean; requireMcpAppMime?: boolean },
): RawUiCandidate | null {
  if (block.type === "resource") {
    const resource = asObject(block.resource);
    if (!resource) return null;
    const uriParsed = mcpAppUiUriSchema.safeParse(resource.uri);
    if (!uriParsed.success) return null;
    const mimeType = typeof resource.mimeType === "string" ? resource.mimeType.trim() : "";
    if (options.requireMcpAppMime ? mimeType.toLowerCase() !== MCP_APPS_MIME_TYPE : (mimeType && !HTML_MIME_RE.test(mimeType))) {
      return null;
    }
    let inlineHtml: string | undefined;
    if (options.allowInlineHtml) {
      if (typeof resource.text === "string" && resource.text.length <= WEBVIEW_LIMITS.inlineBytes) {
        inlineHtml = resource.text;
      } else if (typeof resource.blob === "string") {
        inlineHtml = decodeBase64Utf8(resource.blob);
      }
    }
    const metaObj = asObject(resource._meta);
    const uiMeta = asObject(metaObj?.ui) ?? asObject(metaObj?.["io.modelcontextprotocol/ui"]);
    return {
      uri: uriParsed.data,
      title: asNonEmptyString(resource.title ?? resource.name ?? uiMeta?.title, WEBVIEW_LIMITS.titleChars),
      alt: asNonEmptyString(resource.description ?? uiMeta?.alt, WEBVIEW_LIMITS.altChars),
      height: typeof uiMeta?.height === "number" ? uiMeta.height : undefined,
      server: asNonEmptyString(uiMeta?.server ?? resource.server, 128),
      resourceUrl: safeResourceProxyUrl(uiMeta?.resourceUrl ?? resource.resourceUrl),
      inlineHtml,
      meta: parseResourceMeta(uiMeta),
      allowedTools: parseAllowedTools(uiMeta?.allowedTools),
    };
  }
  if (block.type === "resource_link") {
    const uriParsed = mcpAppUiUriSchema.safeParse(block.uri);
    if (!uriParsed.success) return null;
    const mimeType = typeof block.mimeType === "string" ? block.mimeType.trim() : "";
    if (mimeType && !HTML_MIME_RE.test(mimeType)) return null;
    const metaObj = asObject(block._meta);
    const uiMeta = asObject(metaObj?.ui) ?? asObject(metaObj?.["io.modelcontextprotocol/ui"]);
    return {
      uri: uriParsed.data,
      title: asNonEmptyString(block.title ?? block.name ?? uiMeta?.title, WEBVIEW_LIMITS.titleChars),
      alt: asNonEmptyString(block.description ?? uiMeta?.alt, WEBVIEW_LIMITS.altChars),
      height: typeof uiMeta?.height === "number" ? uiMeta.height : undefined,
      server: asNonEmptyString(uiMeta?.server ?? block.server, 128),
      resourceUrl: safeResourceProxyUrl(uiMeta?.resourceUrl ?? block.resourceUrl),
      meta: parseResourceMeta(uiMeta),
      allowedTools: parseAllowedTools(uiMeta?.allowedTools),
    };
  }
  return null;
}

function candidateFromUiObject(
  obj: Record<string, unknown>,
  parent?: Record<string, unknown> | null,
  options?: { requireExplicitUiKey?: boolean },
): RawUiCandidate | null {
  const uriRaw = options?.requireExplicitUiKey
    ? (obj.resourceUri ?? obj.uiUri)
    : (obj.resourceUri ?? obj.uiUri ?? obj.uri);
  const uriParsed = mcpAppUiUriSchema.safeParse(uriRaw);
  if (!uriParsed.success) return null;
  const mimeType = typeof obj.mimeType === "string" ? obj.mimeType.trim() : "";
  if (mimeType && !HTML_MIME_RE.test(mimeType)) return null;

  const assetObj = asObject(obj.asset) ?? asObject(parent?.asset);
  const metaObj = asObject(obj._meta);
  const nestedMeta = asObject(metaObj?.ui) ?? asObject(metaObj?.["io.modelcontextprotocol/ui"]) ?? asObject(obj.meta);
  const sizeVal = typeof obj.size === "number" ? obj.size
    : typeof assetObj?.size === "number" ? assetObj.size
      : typeof parent?.size === "number" ? parent.size
        : undefined;
  const status = obj.status ?? parent?.status;

  return {
    uri: uriParsed.data,
    title: asNonEmptyString(
      obj.title ?? obj.name ?? assetObj?.name ?? parent?.title ?? parent?.name,
      WEBVIEW_LIMITS.titleChars,
    ),
    alt: asNonEmptyString(
      obj.alt ?? obj.description ?? parent?.alt ?? parent?.description,
      WEBVIEW_LIMITS.altChars,
    ),
    height: typeof obj.height === "number" ? obj.height : typeof parent?.height === "number" ? parent.height : undefined,
    size: typeof sizeVal === "number" && Number.isInteger(sizeVal) && sizeVal >= 0 && sizeVal <= WEBVIEW_LIMITS.fileBytes
      ? sizeVal
      : undefined,
    server: asNonEmptyString(obj.server ?? parent?.server, 128),
    resourceUrl: safeResourceProxyUrl(obj.resourceUrl ?? parent?.resourceUrl),
    meta: parseResourceMeta(nestedMeta ?? obj),
    allowedTools: parseAllowedTools(obj.allowedTools ?? parent?.allowedTools),
    uploadPending: status === "ready",
  };
}

function mergeCandidateDetails(primary: RawUiCandidate, fallback: RawUiCandidate | null): RawUiCandidate {
  if (!fallback || fallback.uri !== primary.uri) return primary;
  return {
    ...fallback,
    ...primary,
    title: primary.title ?? fallback.title,
    alt: primary.alt ?? fallback.alt,
    height: primary.height ?? fallback.height,
    size: primary.size ?? fallback.size,
    server: primary.server ?? fallback.server,
    resourceUrl: primary.resourceUrl ?? fallback.resourceUrl,
    inlineHtml: primary.inlineHtml ?? fallback.inlineHtml,
    meta: primary.meta ?? fallback.meta,
    allowedTools: primary.allowedTools ?? fallback.allowedTools,
    uploadPending: primary.uploadPending ?? fallback.uploadPending,
  };
}

function candidateFromContainer(
  container: Record<string, unknown>,
  options: { fromParsedTextJson: boolean },
): RawUiCandidate | null {
  const structured = asObject(container.structuredContent);
  let blockCandidate: RawUiCandidate | null = null;
  if (Array.isArray(container.content)) {
    for (const raw of container.content) {
      const block = asObject(raw);
      if (!block) continue;
      // Only allow inlineHtml from structured transcript content blocks (or explicit mcp-app MIME in CallToolResult JSON).
      blockCandidate = candidateFromResourceBlock(block, {
        allowInlineHtml: !options.fromParsedTextJson,
        requireMcpAppMime: options.fromParsedTextJson,
      });
      if (blockCandidate) break;
    }
  }
  const structuredCandidate = structured
    ? candidateFromUiObject(structured, container, { requireExplicitUiKey: true })
    : null;

  const meta = asObject(container._meta);
  const metaUi = asObject(meta?.ui) ?? asObject(meta?.["io.modelcontextprotocol/ui"]);
  if (metaUi) {
    const found = candidateFromUiObject(metaUi, structured ?? container);
    if (found) {
      return mergeCandidateDetails(mergeCandidateDetails(found, structuredCandidate), blockCandidate);
    }
  }
  const nestedKeys = options.fromParsedTextJson
    ? (["mcpApp", "uiResource"] as const)
    : (["mcpApp", "ui", "uiResource", "resource"] as const);
  for (const key of nestedKeys) {
    const nested = asObject(container[key]);
    if (nested) {
      const found = candidateFromUiObject(nested, structured ?? container);
      if (found) {
        return mergeCandidateDetails(mergeCandidateDetails(found, structuredCandidate), blockCandidate);
      }
    }
  }
  if (typeof container.uiUri === "string" || typeof container.resourceUri === "string") {
    const found = candidateFromUiObject(container, structured, { requireExplicitUiKey: true });
    if (found) return mergeCandidateDetails(found, blockCandidate);
  }
  if (structuredCandidate) {
    return mergeCandidateDetails(structuredCandidate, blockCandidate);
  }
  if (blockCandidate) return blockCandidate;
  return null;
}

function buildToolResultPayload(
  message: Record<string, unknown>,
  parsedJson: Record<string, unknown> | null,
): McpAppToolResultPayload {
  const contentBlocks: Array<Record<string, unknown>> = [];
  if (parsedJson && Array.isArray(parsedJson.content)) {
    for (const item of parsedJson.content) {
      const block = asObject(item);
      if (!block) continue;
      if (block.type === "resource") continue;
      contentBlocks.push(block);
    }
  } else if (Array.isArray(message.content)) {
    for (const item of message.content) {
      const block = asObject(item);
      if (!block) continue;
      if (block.type === "resource") continue;
      contentBlocks.push(block);
    }
  } else if (typeof message.content === "string" && message.content.trim()) {
    contentBlocks.push({ type: "text", text: message.content });
  }

  let structuredContent: Record<string, unknown> | undefined;
  if (asObject(message.structuredContent)) {
    structuredContent = asObject(message.structuredContent)!;
  } else if (parsedJson) {
    if (asObject(parsedJson.structuredContent)) {
      structuredContent = asObject(parsedJson.structuredContent)!;
    } else if (!Array.isArray(parsedJson.content)) {
      structuredContent = parsedJson;
    }
  }

  const meta = asObject(parsedJson?._meta) ?? asObject(message._meta) ?? undefined;
  return {
    content: contentBlocks,
    ...(structuredContent ? { structuredContent } : {}),
    ...(message.isError === true ? { isError: true } : {}),
    ...(meta ? { _meta: meta } : {}),
  };
}

/**
 * Extracts either a legacy `WebviewDetails` (`details.webview === 1`) or an MCP App UI resource
 * descriptor from a completed `toolResult` transcript message. Failed tool results never produce
 * executable HTML widgets.
 */
export function extractToolUi(
  message: Record<string, unknown>,
  toolName: string | null,
  callId: string,
  rawArgs?: Record<string, unknown>,
): ExtractedToolUi {
  if (message.isError === true) return { page: null, mcpApp: null };

  // 1. Legacy `details.webview === 1`
  const directPage = webviewDetailsSchema.safeParse(message.details);
  if (directPage.success) return { page: directPage.data, mcpApp: null };

  // Collect text blocks to detect JSON payloads (used by Cloud agent & files_upload_prepare).
  let parsedJson: Record<string, unknown> | null = null;
  if (typeof message.content === "string") {
    parsedJson = parseJsonText(message.content);
  } else if (Array.isArray(message.content)) {
    for (const raw of message.content) {
      const block = asObject(raw);
      if (block?.type === "text" && typeof block.text === "string") {
        parsedJson = parseJsonText(block.text);
        if (parsedJson) break;
      }
    }
  }

  // 1b. Official upstream mcpfs MCP App `toolResult.details` (`mcpApp: 1`, `source: "mcpfs"`)
  const upstreamDetails = mcpAppUpstreamDetailsSchema.safeParse(message.details);
  if (upstreamDetails.success) {
    const data = upstreamDetails.data;
    const matchedResource = data.resources?.find((entry) => entry.uri === data.resourceUri);
    const axo = parseAxoWidgetUri(data.resourceUri);
    const title = (data.title ?? fallbackTitleFromUri(data.resourceUri, data.tool)).slice(0, WEBVIEW_LIMITS.titleChars);
    const readUrl = sanitizeMcpAppResourceUrl(data.readPath) ?? mcpfsResourceReadPath(data.resourceUri);
    const widget: McpAppWidget = {
      uri: data.resourceUri,
      title,
      alt: title,
      height: WEBVIEW_LIMITS.defaultHeight,
      ...(axo ? { asset: axo.asset } : {}),
      server: data.server,
      resourceUrl: readUrl,
      ...(matchedResource?.html !== undefined ? { inlineHtml: matchedResource.html } : {}),
      ...(matchedResource?.ui ? { meta: matchedResource.ui } : {}),
      toolName: data.tool,
      callId,
      ...(rawArgs ? { toolInput: rawArgs } : {}),
      toolResult: buildToolResultPayload(message, parsedJson),
    };
    return { page: null, mcpApp: widget };
  }

  // Legacy `webview: 1` serialized in Cloud JSON text output
  if (parsedJson) {
    const jsonPage = webviewDetailsSchema.safeParse(parsedJson);
    if (jsonPage.success) return { page: jsonPage.data, mcpApp: null };
  }

  // 2. MCP App UI resource from message (_meta, structuredContent, content blocks), details, or parsed JSON text
  let candidate: RawUiCandidate | null = candidateFromContainer(message, { fromParsedTextJson: false });
  if (!candidate && asObject(message.details)) {
    candidate = candidateFromContainer(asObject(message.details)!, { fromParsedTextJson: false });
  }
  if (!candidate && parsedJson) {
    candidate = candidateFromContainer(parsedJson, { fromParsedTextJson: true });
  }
  if (!candidate) return { page: null, mcpApp: null };

  const axo = parseAxoWidgetUri(candidate.uri);
  const title = candidate.title ?? fallbackTitleFromUri(candidate.uri, toolName);
  const alt = candidate.alt ?? title;
  const widget: McpAppWidget = {
    uri: candidate.uri,
    title,
    alt,
    height: clampReservedHeight(candidate.height),
    ...(candidate.size !== undefined ? { size: candidate.size } : {}),
    ...(axo ? { asset: axo.asset } : {}),
    ...(candidate.server ? { server: candidate.server } : {}),
    ...(candidate.resourceUrl ? { resourceUrl: candidate.resourceUrl } : {}),
    ...(candidate.inlineHtml !== undefined ? { inlineHtml: candidate.inlineHtml } : {}),
    ...(candidate.meta ? { meta: candidate.meta } : {}),
    ...(candidate.allowedTools ? { allowedTools: candidate.allowedTools } : {}),
    ...(toolName ? { toolName } : {}),
    callId,
    ...(rawArgs ? { toolInput: rawArgs } : {}),
    toolResult: buildToolResultPayload(message, parsedJson),
    ...(candidate.uploadPending ? { uploadPending: true } : {}),
  };

  return { page: null, mcpApp: widget };
}

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;
const MARKDOWN_WIDGET_LINK_RE = /\[([^\]]{1,120})\]\((ui:\/\/axo\/widget\/([0-9a-f]{64}))\)/g;
const BARE_WIDGET_URI_RE = /ui:\/\/axo\/widget\/([0-9a-f]{64})/g;

/**
 * Extracts concrete `ui://axo/widget/<sha256>` widget references from an assistant message,
 * ignoring fenced code blocks so documentation examples stay literal.
 */
export function extractAssistantWidgets(text: string): McpAppWidget[] {
  if (!text.includes("ui://axo/widget/")) return [];
  const seen = new Set<string>();
  const widgets: McpAppWidget[] = [];
  let fenceChar: string | null = null;
  let fenceLen = 0;

  for (const line of text.split("\n")) {
    const fence = FENCE_RE.exec(line);
    if (fence) {
      const marker = fence[1]!;
      if (!fenceChar) {
        fenceChar = marker[0]!;
        fenceLen = marker.length;
        continue;
      }
      if (marker[0] === fenceChar && marker.length >= fenceLen && line.trim().length === marker.length) {
        fenceChar = null;
        fenceLen = 0;
        continue;
      }
    }
    if (fenceChar) continue;

    // 1. Prefer markdown link labels `[Title](ui://axo/widget/<sha256>)`
    for (const match of line.matchAll(MARKDOWN_WIDGET_LINK_RE)) {
      if (widgets.length >= MAX_ASSISTANT_WIDGETS) return widgets;
      const uri = match[2]!;
      const hex = match[3]!;
      if (seen.has(uri)) continue;
      seen.add(uri);
      const title = match[1]!.trim().slice(0, WEBVIEW_LIMITS.titleChars) || "Interactive widget";
      widgets.push({
        uri,
        asset: `sha256:${hex}`,
        title,
        alt: title,
        height: WEBVIEW_LIMITS.defaultHeight,
      });
    }

    // 2. Standalone `ui://axo/widget/<sha256>` URIs on the line
    for (const match of line.matchAll(BARE_WIDGET_URI_RE)) {
      if (widgets.length >= MAX_ASSISTANT_WIDGETS) return widgets;
      const uri = match[0]!;
      const hex = match[1]!;
      if (seen.has(uri)) continue;
      seen.add(uri);
      widgets.push({
        uri,
        asset: `sha256:${hex}`,
        title: "Interactive widget",
        alt: "Interactive widget",
        height: WEBVIEW_LIMITS.defaultHeight,
      });
    }
  }
  return widgets;
}
