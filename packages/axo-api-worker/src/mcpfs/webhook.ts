import { uuid } from "@axo/protocol";
import {
  MCP_WEBHOOK_RECEIVER_DOCUMENT,
  MCPFS_WEBHOOK_MAX_BYTES,
  mcpfsWebhookHookIdSchema,
  type McpfsWebhookHeaders,
  type McpfsWebhookResult,
} from "./events";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
  "Content-Type": "application/json; charset=utf-8",
};

const WELL_KNOWN_RECEIVER_BODY = JSON.stringify(MCP_WEBHOOK_RECEIVER_DOCUMENT);

type WebhookAccountStub = {
  receiveMcpfsWebhook(input: {
    hookId: string;
    rawBody: string;
    headers: McpfsWebhookHeaders;
  }): Promise<McpfsWebhookResult>;
};

function jsonResponse(body: Record<string, unknown>, status: number, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...NO_STORE_HEADERS, ...extra },
  });
}

/**
 * Public SEP-3415 receiver discovery document: `GET /.well-known/mcp-webhook-receiver.json`.
 * Public, cacheable JSON advertising `{ "receivers": ["/api/v1/webhooks/mcpfs/"] }`.
 */
export function serveMcpWebhookReceiverWellKnown(request: Request): Response {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return jsonResponse({ error: "Method not allowed" }, 405, { Allow: "GET, HEAD" });
  }
  return new Response(request.method === "HEAD" ? null : WELL_KNOWN_RECEIVER_BODY, {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
      "Access-Control-Allow-Origin": "*",
    },
  });
}

/**
 * Public inbound webhook endpoint: `POST /api/v1/webhooks/mcpfs/:accountId/:hookId`.
 *
 * No user session cookie is used; requests are authenticated strictly inside `AxoAccountManager`
 * via the unguessable `hookId` + Standard Webhooks (`webhook-id`, `webhook-timestamp` <= 300s,
 * multi-signature `webhook-signature: v1,<base64>`) + `X-MCP-Subscription-Id` for non-verification envelopes.
 *
 * Non-existent accounts and disconnected/stale hooks both return `410 Gone` so `mcpfs`
 * self-cleans without exposing an account-existence oracle.
 */
export async function receiveMcpfsWebhook(
  request: Request,
  ctx: ExecutionContext,
  accountId: string | undefined,
  hookId: string | undefined,
): Promise<Response> {
  if (request.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405, { Allow: "POST" });
  }

  const parsedAccount = uuid.safeParse(accountId ?? "");
  const parsedHook = mcpfsWebhookHookIdSchema.safeParse(hookId ?? "");
  if (!parsedAccount.success || !parsedHook.success) {
    return jsonResponse({ error: "Invalid webhook target" }, 400);
  }

  const contentLengthHeader = request.headers.get("Content-Length");
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > MCPFS_WEBHOOK_MAX_BYTES) {
      await request.body?.cancel().catch(() => undefined);
      return jsonResponse({ error: `Webhook payload exceeds ${MCPFS_WEBHOOK_MAX_BYTES} bytes` }, 413);
    }
  }

  const rawBody = await readBoundedText(request, MCPFS_WEBHOOK_MAX_BYTES);
  if (rawBody === null) {
    return jsonResponse({ error: `Webhook payload exceeds ${MCPFS_WEBHOOK_MAX_BYTES} bytes` }, 413);
  }

  const headers: McpfsWebhookHeaders = {
    webhookId: request.headers.get("webhook-id"),
    webhookTimestamp: request.headers.get("webhook-timestamp"),
    webhookSignature: request.headers.get("webhook-signature"),
    subscriptionId: request.headers.get("X-MCP-Subscription-Id"),
  };

  const stub = ctx.exports.AxoAccountDirectory.getByName(parsedAccount.data) as unknown as WebhookAccountStub;
  const result = plain(await stub.receiveMcpfsWebhook({
    hookId: parsedHook.data,
    rawBody,
    headers,
  }));
  return jsonResponse(result.body, result.status);
}

async function readBoundedText(request: Request, maxBytes: number): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

function plain<T>(value: T): T {
  const copy = JSON.parse(JSON.stringify(value)) as T;
  (value as Partial<Disposable>)?.[Symbol.dispose]?.();
  return copy;
}
