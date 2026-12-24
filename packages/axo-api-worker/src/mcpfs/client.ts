import {
  extractMcpAppResourceMeta,
  isMcpAppHtmlMimeType,
  MCP_APP_UPSTREAM_LIMITS,
  MCP_APPS_EXTENSION_ID,
  MCP_APPS_MIME_TYPE,
  mcpAppUiUriSchema,
  normalizeMcpAppHtmlMimeType,
  sanitizeMcpAppToolMeta,
  sanitizeMcpToolResultMeta,
  type McpAppInlineUiResource,
  type McpAppToolMeta,
} from "@axo/protocol";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ErrorCode, McpError as SdkMcpError } from "@modelcontextprotocol/sdk/types.js";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/cfworker-provider.js";
import { z } from "zod";

/**
 * Streamable HTTP MCP client dedicated to the account's `mcpfs` endpoint (RFD0104).
 *
 * Key guarantees:
 * - Per-call timeout budget up to 120s (`MCPFS_CALL_MAX_TIMEOUT_MS`) for long-running remote tools.
 * - `redirect: "manual"` on every outbound request (bearer tokens are never forwarded across redirects).
 * - `MAX_RESPONSE_BYTES = 4 MiB` response cap.
 * - HTTP 401 from `mcpfs` throws `McpfsAuthRequired`; JSON-RPC `200 OK` with `isError: true` is
 *   returned as a tool error and NEVER triggers `McpfsAuthRequired`.
 * - Post-send network failures/timeouts throw `McpfsOutcomeUnknown` so callers never blindly replay.
 */

export const MCPFS_INIT_TIMEOUT_MS = 15_000;
export const MCPFS_SYNC_TIMEOUT_MS = 15_000;
export const MCPFS_CALL_DEFAULT_TIMEOUT_MS = 120_000;
export const MCPFS_CALL_MAX_TIMEOUT_MS = 120_000;
export const MCPFS_MAX_RESPONSE_BYTES = 4 * 1_048_576;
export const MCP_EVENTS_EXTENSION_ID = "io.modelcontextprotocol/events";
const MAX_TOOL_PAGES = 20;
const MAX_RESOURCE_PAGES = 20;
const MAX_EVENT_LIST_PAGES = 20;
const REQUEST_META_KEY = "dev.leostera.axo.mcpfs.request";

export const MCP_EVENTS_ERROR_CODES = {
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  UNKNOWN_EVENT: -32023,
  SUBSCRIPTION_NOT_FOUND: -32024,
  DELIVERY_FAILED: -32025,
  CURSOR_EXPIRED: -32026,
  LIMIT_EXCEEDED: -32027,
} as const;

export type McpfsEventType = {
  name: string;
  title?: string;
  description?: string;
  argumentsSchema?: Record<string, unknown>;
  payloadSchema?: Record<string, unknown>;
  deliveryModes?: string[];
};

export type McpfsEventOccurrence = {
  eventId: string;
  name: string;
  timestamp: string;
  data?: unknown;
  cursor?: string | null;
  _meta?: Record<string, unknown>;
};

export type McpfsEventsSubscribeResult = {
  resultType: "complete";
  id: string;
  refreshBefore: string | null;
  cursor: string | null;
  truncated: boolean;
  deliveryStatus?: unknown;
};

export type McpfsEventsPollResult = {
  resultType: "complete";
  events: McpfsEventOccurrence[];
  cursor: string | null;
  hasMore: boolean;
  truncated: boolean;
};

export type McpfsUpstreamTool = {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
};

export type McpfsUpstreamResource = {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
  size?: number;
  _meta?: Record<string, unknown>;
};

export type McpfsUpstreamResourceContent = {
  uri: string;
  mimeType?: string;
  text?: string;
  blob?: string;
  _meta?: Record<string, unknown>;
};

export class McpfsAuthRequired extends Error {
  constructor(readonly wwwAuthenticate: string | null) {
    super("mcpfs requires sign-in");
  }
}

/** The request may have reached mcpfs, so callers must not blindly retry. */
export class McpfsOutcomeUnknown extends Error {}

export class McpfsTransportError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly httpStatus?: number,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

type RequestBudget = {
  signal?: AbortSignal;
  timeoutMs: number;
};

export type McpfsSession = {
  url: string;
  token: string | null;
  client: Client;
  budgets: Map<string, RequestBudget>;
  eventsCapability: Record<string, unknown> | null;
  uiCapability: Record<string, unknown> | null;
};

export type ParsedMcpfsToolResult =
  | {
      isError: false;
      output: unknown;
      _meta?: Record<string, unknown>;
      ui?: McpAppToolMeta;
      uiResources?: McpAppInlineUiResource[];
    }
  | {
      isError: true;
      errorText: string;
      output: unknown;
      _meta?: Record<string, unknown>;
      ui?: McpAppToolMeta;
      uiResources?: McpAppInlineUiResource[];
    };

const anyResult = z.looseObject({});

const mcpEventsSubscribeResultSchema = z.object({
  resultType: z.literal("complete").optional(),
  id: z.string().min(1).max(256),
  refreshBefore: z.string().min(1).max(128).nullable().optional(),
  cursor: z.string().min(1).max(512).nullable().optional(),
  truncated: z.boolean().optional(),
  deliveryStatus: z.unknown().optional(),
});

const mcpEventOccurrenceWireSchema = z.object({
  eventId: z.string().min(1).max(256),
  name: z.string().min(1).max(256),
  timestamp: z.string().min(1).max(128),
  data: z.unknown().optional(),
  cursor: z.string().min(1).max(512).nullable().optional(),
  _meta: z.record(z.string(), z.unknown()).optional(),
});

const mcpEventsPollResultSchema = z.object({
  resultType: z.literal("complete").optional(),
  events: z.array(mcpEventOccurrenceWireSchema).default([]),
  cursor: z.string().min(1).max(512).nullable().optional(),
  nextCursor: z.string().min(1).max(512).nullable().optional(),
  hasMore: z.boolean().optional(),
  truncated: z.boolean().optional(),
});

export async function initializeMcpfs(
  url: string,
  token: string | null,
  fetcher: typeof fetch = fetch,
  timeoutMs = MCPFS_INIT_TIMEOUT_MS,
): Promise<McpfsSession> {
  const uiCapabilityReq = { mimeTypes: [MCP_APPS_MIME_TYPE] };
  const client = new Client(
    { name: "Axo", version: "1" },
    {
      capabilities: {
        extensions: {
          [MCP_EVENTS_EXTENSION_ID]: {},
          [MCP_APPS_EXTENSION_ID]: uiCapabilityReq,
        },
        experimental: {
          [MCP_APPS_EXTENSION_ID]: uiCapabilityReq,
        },
      } as never,
      jsonSchemaValidator: new CfWorkerJsonSchemaValidator(),
    },
  );
  const budgets = new Map<string, RequestBudget>();
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    fetch: guardedFetch(token, fetcher, budgets, timeoutMs),
  });
  await runSdk("initialize", () => client.connect(transport, { timeout: timeoutMs }));
  const serverCaps = client.getServerCapabilities();
  const rawEventsCap = serverCaps?.extensions?.[MCP_EVENTS_EXTENSION_ID];
  const eventsCapability =
    typeof rawEventsCap === "object" && rawEventsCap !== null && !Array.isArray(rawEventsCap)
      ? (rawEventsCap as Record<string, unknown>)
      : null;
  const rawUiCap =
    serverCaps?.extensions?.[MCP_APPS_EXTENSION_ID]
    ?? (serverCaps?.experimental as Record<string, unknown> | undefined)?.[MCP_APPS_EXTENSION_ID];
  const uiCapability =
    typeof rawUiCap === "object" && rawUiCap !== null && !Array.isArray(rawUiCap)
      ? (rawUiCap as Record<string, unknown>)
      : null;
  return { url, token, client, budgets, eventsCapability, uiCapability };
}

/** Lists available SEP-3415 event types via `events/list`. */
export async function listMcpfsEvents(
  session: McpfsSession,
  timeoutMs = MCPFS_SYNC_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<McpfsEventType[]> {
  const events: McpfsEventType[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_EVENT_LIST_PAGES; page++) {
    const result = (await sendRequest(
      session,
      "events/list",
      cursor ? { cursor } : {},
      timeoutMs,
      signal,
    )) as { resultType?: string; events?: McpfsEventType[]; nextCursor?: string };
    for (const item of Array.isArray(result.events) ? result.events : []) {
      if (typeof item?.name === "string" && item.name.trim().length > 0) {
        events.push(item);
      }
    }
    cursor = typeof result.nextCursor === "string" && result.nextCursor ? result.nextCursor : undefined;
    if (!cursor) break;
  }
  return events;
}

/** Subscribes to a SEP-3415 event type in webhook delivery mode via `events/subscribe`. */
export async function subscribeMcpfsEvent(
  session: McpfsSession,
  params: {
    name: string;
    arguments?: Record<string, unknown>;
    callbackUrl: string;
    secret: string;
    cursor?: string | null;
    ttlMs?: number | null;
  },
  timeoutMs = MCPFS_SYNC_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<McpfsEventsSubscribeResult> {
  const payload: Record<string, unknown> = {
    name: params.name,
    arguments: params.arguments ?? {},
    delivery: {
      mode: "webhook",
      url: params.callbackUrl,
      secret: params.secret,
    },
    ttlMs: params.ttlMs ?? null,
  };
  if (params.cursor !== undefined && params.cursor !== null) {
    payload.cursor = params.cursor;
  }
  const raw = await sendRequest(session, "events/subscribe", payload, timeoutMs, signal);
  const parsed = mcpEventsSubscribeResultSchema.safeParse(raw);
  if (!parsed.success) {
    throw new McpfsTransportError(-32603, "events/subscribe: invalid SEP-3415 response payload");
  }
  return {
    resultType: "complete",
    id: parsed.data.id,
    refreshBefore: parsed.data.refreshBefore ?? null,
    cursor: parsed.data.cursor ?? null,
    truncated: parsed.data.truncated ?? false,
    ...(parsed.data.deliveryStatus !== undefined ? { deliveryStatus: parsed.data.deliveryStatus } : {}),
  };
}

/** Unsubscribes a webhook delivery endpoint for a SEP-3415 event type via `events/unsubscribe`. */
export async function unsubscribeMcpfsEvent(
  session: McpfsSession,
  params: {
    name: string;
    arguments?: Record<string, unknown>;
    callbackUrl: string;
  },
  timeoutMs = MCPFS_SYNC_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<void> {
  await sendRequest(
    session,
    "events/unsubscribe",
    {
      name: params.name,
      arguments: params.arguments ?? {},
      delivery: { url: params.callbackUrl },
    },
    timeoutMs,
    signal,
  );
}

/** Polls missed SEP-3415 event occurrences via `events/poll`. */
export async function pollMcpfsEvents(
  session: McpfsSession,
  params: {
    name: string;
    arguments?: Record<string, unknown>;
    cursor: string | null;
    maxEvents?: number;
  },
  timeoutMs = MCPFS_SYNC_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<McpfsEventsPollResult> {
  const raw = await sendRequest(
    session,
    "events/poll",
    {
      name: params.name,
      arguments: params.arguments ?? {},
      cursor: params.cursor,
      maxEvents: params.maxEvents ?? 50,
    },
    timeoutMs,
    signal,
  );
  const parsed = mcpEventsPollResultSchema.safeParse(raw);
  if (!parsed.success) {
    throw new McpfsTransportError(-32603, "events/poll: invalid SEP-3415 response payload");
  }
  return {
    resultType: "complete",
    events: parsed.data.events,
    cursor: parsed.data.cursor ?? parsed.data.nextCursor ?? null,
    hasMore: parsed.data.hasMore ?? false,
    truncated: parsed.data.truncated ?? false,
  };
}

export async function listMcpfsTools(
  session: McpfsSession,
  timeoutMs = MCPFS_SYNC_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<McpfsUpstreamTool[]> {
  const tools: McpfsUpstreamTool[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_TOOL_PAGES; page++) {
    const result = (await sendRequest(
      session,
      "tools/list",
      cursor ? { cursor } : {},
      timeoutMs,
      signal,
    )) as { tools?: McpfsUpstreamTool[]; nextCursor?: string };
    for (const tool of Array.isArray(result.tools) ? result.tools : []) {
      if (typeof tool?.name === "string") tools.push(tool);
    }
    cursor = typeof result.nextCursor === "string" && result.nextCursor ? result.nextCursor : undefined;
    if (!cursor) break;
  }
  return tools;
}

export const MCPFS_MAX_RESOURCES_TOTAL = 500;

export type McpfsListResourcesResult = {
  resources: McpfsUpstreamResource[];
  truncated: boolean;
};

export async function listMcpfsResources(
  session: McpfsSession,
  timeoutMs = MCPFS_SYNC_TIMEOUT_MS,
  signal?: AbortSignal,
  options?: {
    maxItems?: number;
    filter?: (resource: McpfsUpstreamResource) => boolean;
  },
): Promise<McpfsListResourcesResult> {
  const resources: McpfsUpstreamResource[] = [];
  const maxItems = Math.min(MCPFS_MAX_RESOURCES_TOTAL, Math.max(1, options?.maxItems ?? MCPFS_MAX_RESOURCES_TOTAL));
  const deadline = Date.now() + Math.max(1_000, timeoutMs);
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let truncated = false;

  for (let page = 0; page < MAX_RESOURCE_PAGES; page++) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      truncated = true;
      break;
    }
    const result = (await sendRequest(
      session,
      "resources/list",
      cursor ? { cursor } : {},
      Math.max(1_000, remainingMs),
      signal,
    )) as { resources?: McpfsUpstreamResource[]; nextCursor?: string };
    for (const resource of Array.isArray(result.resources) ? result.resources : []) {
      if (typeof resource?.uri !== "string" || typeof resource?.name !== "string") continue;
      if (options?.filter && !options.filter(resource)) continue;
      if (resources.length >= maxItems) {
        truncated = true;
        break;
      }
      resources.push(resource);
    }
    if (truncated) break;
    const nextCursor = typeof result.nextCursor === "string" && result.nextCursor ? result.nextCursor : undefined;
    if (!nextCursor) break;
    if (seenCursors.has(nextCursor) || page === MAX_RESOURCE_PAGES - 1) {
      truncated = true;
      break;
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }
  return { resources, truncated };
}

export async function readMcpfsResource(
  session: McpfsSession,
  uri: string,
  timeoutMs = MCPFS_SYNC_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<McpfsUpstreamResourceContent[]> {
  const result = (await sendRequest(session, "resources/read", { uri }, timeoutMs, signal)) as {
    contents?: McpfsUpstreamResourceContent[];
  };
  return Array.isArray(result.contents) ? result.contents : [];
}

export async function callMcpfsToolRaw(
  session: McpfsSession,
  name: string,
  args: Record<string, unknown>,
  timeoutMs = MCPFS_CALL_DEFAULT_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<unknown> {
  signal?.throwIfAborted();
  const boundedTimeout = Math.min(MCPFS_CALL_MAX_TIMEOUT_MS, Math.max(1_000, Math.floor(timeoutMs)));
  return sendRequest(session, "tools/call", { name, arguments: args }, boundedTimeout, signal);
}

export async function callMcpfsTool(
  session: McpfsSession,
  name: string,
  args: Record<string, unknown>,
  timeoutMs = MCPFS_CALL_DEFAULT_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<ParsedMcpfsToolResult> {
  const raw = await callMcpfsToolRaw(session, name, args, timeoutMs, signal);
  return parseMcpfsToolResult(raw);
}

/** Safely decodes a base64-encoded UTF-8 string up to `maxBytes` without allocating huge buffers. */
export function decodeBoundedUtf8Base64(
  blob: string,
  maxBytes: number,
): { ok: true; text: string; byteLength: number } | { ok: false; reason: "tooLarge" | "invalid" } {
  const compact = blob.replace(/\s+/g, "");
  if (compact.length === 0) return { ok: true, text: "", byteLength: 0 };
  if (compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    return { ok: false, reason: "invalid" };
  }
  const padding = compact.endsWith("==") ? 2 : compact.endsWith("=") ? 1 : 0;
  const expectedBytes = (compact.length / 4) * 3 - padding;
  if (expectedBytes > maxBytes) return { ok: false, reason: "tooLarge" };
  try {
    const binary = atob(compact);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    if (bytes.byteLength > maxBytes) return { ok: false, reason: "tooLarge" };
    return { ok: true, text: new TextDecoder().decode(bytes), byteLength: bytes.byteLength };
  } catch {
    return { ok: false, reason: "invalid" };
  }
}

type RawContentBlock = {
  type?: string;
  text?: string;
  uri?: string;
  mimeType?: string;
  resource?: {
    uri?: string;
    mimeType?: string;
    text?: string;
    blob?: string;
    _meta?: Record<string, unknown>;
  };
  _meta?: Record<string, unknown>;
};

function extractUiResourceBlock(block: RawContentBlock): McpAppInlineUiResource | null {
  if (block?.type === "resource" && block.resource && typeof block.resource === "object") {
    const parsedUri = mcpAppUiUriSchema.safeParse(block.resource.uri);
    if (!parsedUri.success) return null;
    const rawMime = block.resource.mimeType;
    // Only extract HTML (or MIME-less) embedded ui:// resources; leave non-HTML blocks (e.g. JSON) in model output.
    if (rawMime !== undefined && !isMcpAppHtmlMimeType(rawMime)) return null;
    const mimeType = rawMime === undefined ? undefined : normalizeMcpAppHtmlMimeType(rawMime);
    let html: string | undefined;
    let htmlOmitted = false;
    if (typeof block.resource.text === "string") {
      if (new TextEncoder().encode(block.resource.text).byteLength <= MCP_APP_UPSTREAM_LIMITS.maxInlineHtmlBytes) {
        html = block.resource.text;
      } else {
        htmlOmitted = true;
      }
    } else if (typeof block.resource.blob === "string") {
      const decoded = decodeBoundedUtf8Base64(block.resource.blob, MCP_APP_UPSTREAM_LIMITS.maxInlineHtmlBytes);
      if (decoded.ok) html = decoded.text;
      else if (decoded.reason === "tooLarge") htmlOmitted = true;
    }
    const ui = extractMcpAppResourceMeta(block.resource._meta);
    return {
      uri: parsedUri.data,
      ...(mimeType ? { mimeType } : {}),
      ...(html !== undefined ? { html } : {}),
      ...(htmlOmitted ? { htmlOmitted: true } : {}),
      ...(ui ? { ui } : {}),
    };
  }
  if (block?.type === "resource_link") {
    const parsedUri = mcpAppUiUriSchema.safeParse(block.uri);
    if (!parsedUri.success) return null;
    const rawMime = block.mimeType;
    if (rawMime !== undefined && !isMcpAppHtmlMimeType(rawMime)) return null;
    const mimeType = rawMime === undefined ? undefined : normalizeMcpAppHtmlMimeType(rawMime);
    const ui = extractMcpAppResourceMeta(block._meta);
    return {
      uri: parsedUri.data,
      ...(mimeType ? { mimeType } : {}),
      ...(ui ? { ui } : {}),
    };
  }
  return null;
}

/**
 * Parses an MCP `tools/call` result. Preserves `isError: true` as a structured tool error rather
 * than confusing upstream errors with an invalid Axo-to-mcpfs OAuth grant, and preserves sanitized
 * `_meta`, `_meta.ui`, and any `ui://` resource blocks returned in `content`.
 */
export function parseMcpfsToolResult(result: unknown): ParsedMcpfsToolResult {
  const r = (result ?? {}) as {
    isError?: boolean;
    structuredContent?: unknown;
    content?: RawContentBlock[];
    _meta?: Record<string, unknown>;
  };
  const blocks = Array.isArray(r.content) ? r.content : [];
  const uiResources: McpAppInlineUiResource[] = [];
  const nonUiBlocks: RawContentBlock[] = [];
  for (const block of blocks) {
    const uiResource = extractUiResourceBlock(block);
    if (uiResource) {
      if (uiResources.length < MCP_APP_UPSTREAM_LIMITS.maxResourcesPerResult) {
        uiResources.push(uiResource);
      }
    } else {
      nonUiBlocks.push(block);
    }
  }

  const sanitizedMeta = sanitizeMcpToolResultMeta(r._meta);
  const ui = sanitizeMcpAppToolMeta(r._meta);
  const extra = {
    ...(sanitizedMeta ? { _meta: sanitizedMeta } : {}),
    ...(ui ? { ui } : {}),
    ...(uiResources.length > 0 ? { uiResources } : {}),
  };

  const texts = nonUiBlocks
    .filter((block): block is { type: "text"; text: string } => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text);
  if (r.isError === true) {
    const errorText = texts.join("\n").slice(0, 4096) || "the upstream tool returned an error";
    return {
      isError: true,
      errorText,
      output: r.structuredContent !== undefined ? r.structuredContent : nonUiBlocks.length > 0 ? nonUiBlocks : r.content ?? null,
      ...extra,
    };
  }
  if (r.structuredContent !== undefined) return { isError: false, output: r.structuredContent, ...extra };
  if (texts.length === 1 && nonUiBlocks.length === 1) {
    const single = texts[0];
    if (single !== undefined) {
      try {
        return { isError: false, output: JSON.parse(single), ...extra };
      } catch {
        // Plain text tool response, not JSON.
        return { isError: false, output: single, ...extra };
      }
    }
  }
  if (nonUiBlocks.length === 0 && uiResources.length > 0) {
    return {
      isError: false,
      output: {
        uiResources: uiResources.map(({ uri, mimeType }) => ({ uri, ...(mimeType ? { mimeType } : {}) })),
      },
      ...extra,
    };
  }
  return { isError: false, output: nonUiBlocks.length > 0 ? nonUiBlocks : r.content ?? null, ...extra };
}

async function sendRequest(
  session: McpfsSession,
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<unknown> {
  signal?.throwIfAborted();
  const id = crypto.randomUUID();
  session.budgets.set(id, { signal, timeoutMs });
  try {
    return await runSdk(method, () =>
      session.client.request(
        { method, params: { ...params, _meta: { [REQUEST_META_KEY]: id } } } as never,
        anyResult,
        { timeout: timeoutMs, signal },
      ),
    );
  } finally {
    session.budgets.delete(id);
  }
}

async function runSdk<T>(method: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof McpfsAuthRequired || error instanceof McpfsOutcomeUnknown || error instanceof McpfsTransportError) {
      throw error;
    }
    if (error instanceof SdkMcpError) {
      if (error.code === ErrorCode.RequestTimeout) {
        throw new McpfsOutcomeUnknown(`${method}: mcpfs did not respond in time`);
      }
      throw new McpfsTransportError(error.code, error.message.replace(/^MCP error -?\d+: /, ""), undefined, error.data);
    }
    throw new McpfsTransportError(-32603, `${method}: ${error instanceof Error ? error.message : String(error)}`.slice(0, 512));
  }
}

function guardedFetch(
  token: string | null,
  fetcher: typeof fetch,
  budgets: Map<string, RequestBudget>,
  defaultTimeoutMs: number,
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase();
    // Do not hold an idle SSE notification stream open inside the Durable Object.
    if (method === "GET") return new Response(null, { status: 405 });
    const headers = new Headers(init?.headers);
    if (token) headers.set("Authorization", `Bearer ${token}`);
    const message = method === "POST" && typeof init?.body === "string" ? parseWireMessage(init.body) : null;
    const label = message?.method ?? method;
    const expectsReply = message?.id !== undefined;

    const rawBudgetId = message?.params?._meta?.[REQUEST_META_KEY];
    const budget = typeof rawBudgetId === "string" ? budgets.get(rawBudgetId) : undefined;
    if (typeof rawBudgetId === "string" && !budget) {
      throw new McpfsTransportError(-32603, "the call has ended; mcpfs request was not sent");
    }
    budget?.signal?.throwIfAborted();

    let body = init?.body;
    if (typeof rawBudgetId === "string" && message?.params?._meta) {
      delete message.params._meta[REQUEST_META_KEY];
      if (Object.keys(message.params._meta).length === 0) delete message.params._meta;
      body = JSON.stringify(message);
    }

    const timeoutMs = budget?.timeoutMs ?? defaultTimeoutMs;
    const signals: AbortSignal[] = [AbortSignal.timeout(timeoutMs)];
    if (budget?.signal) signals.push(budget.signal);
    if (init?.signal) signals.push(init.signal);

    let response: Response;
    try {
      response = await fetcher(input, {
        ...init,
        body,
        headers,
        redirect: "manual",
        signal: AbortSignal.any(signals),
      });
    } catch (error) {
      if (!expectsReply) {
        throw new McpfsTransportError(-32603, `${label}: ${error instanceof Error ? error.message : "request failed"}`);
      }
      throw new McpfsOutcomeUnknown(`${label}: ${error instanceof Error ? error.message : "request failed"}`);
    }

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      throw new McpfsTransportError(-32603, `${label}: mcpfs redirected (HTTP ${response.status}); update the endpoint URL`, response.status);
    }
    if (response.status === 401) {
      await response.body?.cancel();
      throw new McpfsAuthRequired(response.headers.get("WWW-Authenticate"));
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new McpfsTransportError(-32603, `${label}: HTTP ${response.status}`, response.status);
    }
    if (response.status === 202 || !expectsReply) return response;

    const bytes = await readBounded(response);
    const contentType = response.headers.get("Content-Type") ?? "";
    if (contentType.includes("text/event-stream") && message?.id !== undefined && !sseAnswers(new TextDecoder().decode(bytes), message.id)) {
      throw new McpfsOutcomeUnknown(`${label}: mcpfs closed the stream without an answer`);
    }
    return new Response(bytes, { status: response.status, headers: response.headers });
  }) as typeof fetch;
}

type WireMessage = { id?: number | string; method?: string; params?: { _meta?: Record<string, unknown> } };

function parseWireMessage(body: string): WireMessage | null {
  try {
    const parsed = JSON.parse(body) as WireMessage;
    return typeof parsed === "object" && parsed !== null ? parsed : null;
  } catch {
    // Non-JSON body; handled as opaque request.
    return null;
  }
}

function sseAnswers(text: string, id: number | string): boolean {
  for (const event of text.split(/\r?\n\r?\n/)) {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, ""))
      .join("\n");
    if (!data) continue;
    try {
      const parsed = JSON.parse(data) as { id?: unknown } | Array<{ id?: unknown }>;
      const list = Array.isArray(parsed) ? parsed : [parsed];
      if (list.some((item) => item?.id === id)) return true;
    } catch {
      // Skip malformed SSE event; the response event may follow.
    }
  }
  return false;
}

async function readBounded(response: Response): Promise<Uint8Array<ArrayBuffer>> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MCPFS_MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw new McpfsTransportError(-32603, `mcpfs response exceeded ${MCPFS_MAX_RESPONSE_BYTES} bytes`);
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
