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
const MAX_TOOL_PAGES = 20;
const REQUEST_META_KEY = "dev.leostera.axo.mcpfs.request";

export type McpfsUpstreamTool = {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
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
};

export type ParsedMcpfsToolResult =
  | { isError: false; output: unknown }
  | { isError: true; errorText: string; output: unknown };

const anyResult = z.looseObject({});

export async function initializeMcpfs(
  url: string,
  token: string | null,
  fetcher: typeof fetch = fetch,
  timeoutMs = MCPFS_INIT_TIMEOUT_MS,
): Promise<McpfsSession> {
  const client = new Client(
    { name: "Axo", version: "1" },
    { capabilities: {}, jsonSchemaValidator: new CfWorkerJsonSchemaValidator() },
  );
  const budgets = new Map<string, RequestBudget>();
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    fetch: guardedFetch(token, fetcher, budgets, timeoutMs),
  });
  await runSdk("initialize", () => client.connect(transport, { timeout: timeoutMs }));
  return { url, token, client, budgets };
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

export async function callMcpfsTool(
  session: McpfsSession,
  name: string,
  args: Record<string, unknown>,
  timeoutMs = MCPFS_CALL_DEFAULT_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<ParsedMcpfsToolResult> {
  signal?.throwIfAborted();
  const boundedTimeout = Math.min(MCPFS_CALL_MAX_TIMEOUT_MS, Math.max(1_000, Math.floor(timeoutMs)));
  const raw = await sendRequest(session, "tools/call", { name, arguments: args }, boundedTimeout, signal);
  return parseMcpfsToolResult(raw);
}

/**
 * Parses an MCP `tools/call` result. Preserves `isError: true` as a structured tool error rather
 * than confusing upstream errors with an invalid Axo-to-mcpfs OAuth grant.
 */
export function parseMcpfsToolResult(result: unknown): ParsedMcpfsToolResult {
  const r = (result ?? {}) as {
    isError?: boolean;
    structuredContent?: unknown;
    content?: Array<{ type?: string; text?: string }>;
  };
  const texts = (r.content ?? [])
    .filter((block): block is { type: "text"; text: string } => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text);
  if (r.isError === true) {
    const errorText = texts.join("\n").slice(0, 4096) || "the upstream tool returned an error";
    return {
      isError: true,
      errorText,
      output: r.structuredContent !== undefined ? r.structuredContent : r.content ?? null,
    };
  }
  if (r.structuredContent !== undefined) return { isError: false, output: r.structuredContent };
  if (texts.length === 1 && (r.content ?? []).length === 1) {
    const single = texts[0];
    if (single !== undefined) {
      try {
        return { isError: false, output: JSON.parse(single) };
      } catch {
        // Plain text tool response, not JSON.
        return { isError: false, output: single };
      }
    }
  }
  return { isError: false, output: r.content ?? null };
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
      throw new McpfsTransportError(error.code, error.message.replace(/^MCP error -?\d+: /, ""));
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
