import { serviceSchema, type CallRecord } from "@axo/protocol";
import type { ChainCheck } from "../audit/call-log";
import { json, requireAccount, type AuthExports } from "../auth/account-access";
import type { AuthEnvironment } from "../auth/config";

/**
 * Account audit activity over HTTPS (RFD0104): 30-day tool call history and tamper-evident
 * hash chain verification (`/api/v1/account/activity` & `/api/v1/account/activity/integrity`,
 * plus legacy `/api/v1/account/apps/log*` aliases), along with a graceful `410 Gone` handler
 * for retired `/api/v1/account/apps` routes so un-updated iOS 108 clients render a clear message.
 */

export const RETIRED_APPS_MESSAGE = "Axo Apps was replaced by mcpfs. Open Settings → Integrations.";

type ActivityStub = {
  appsLog(limit?: number, before?: string, service?: string): Promise<{ records: CallRecord[] }>;
  appsLogIntegrity(): Promise<ChainCheck>;
};

export type ActivityRoute = "log" | "integrity";

function account(ctx: ExecutionContext, accountId: string): ActivityStub {
  return ctx.exports.AxoAccountDirectory.getByName(accountId) as unknown as ActivityStub;
}

export async function serveActivity(
  request: Request,
  env: AuthEnvironment,
  exports: AuthExports,
  ctx: ExecutionContext,
  route: ActivityRoute,
): Promise<Response> {
  if (request.method !== "GET") {
    return json({ error: "Method not allowed" }, 405, { Allow: "GET" });
  }
  const caller = await requireAccount(request, env, exports, "read");
  if (caller instanceof Response) return caller;
  const stub = account(ctx, caller.accountId);
  try {
    if (route === "integrity") {
      return json(plain(await stub.appsLogIntegrity()));
    }
    const url = new URL(request.url);
    const limit = Number(url.searchParams.get("limit") ?? "") || undefined;
    const service = url.searchParams.get("service");
    if (service !== null && !serviceSchema.safeParse(service).success) {
      return json({ error: "Invalid service" }, 400);
    }
    return json(plain(await stub.appsLog(limit, url.searchParams.get("before") ?? undefined, service ?? undefined)));
  } catch (error) {
    return json({ error: error instanceof Error ? error.message.slice(0, 256) : "Activity log is unavailable" }, 503);
  }
}

/** Graceful 410 Gone for retired legacy `/api/v1/account/apps` endpoints (e.g. un-updated iOS 108). */
export async function serveRetiredApps(
  request: Request,
  env: AuthEnvironment,
  exports: AuthExports,
): Promise<Response> {
  const mode = request.method === "GET" || request.method === "HEAD" ? "read" : "change";
  const caller = await requireAccount(request, env, exports, mode);
  if (caller instanceof Response) return caller;
  return json({ error: RETIRED_APPS_MESSAGE }, 410);
}

/** RPC results arrive as proxies that hold resources; this keeps the plain value and lets them go. */
function plain<T>(value: T): T {
  const copy = JSON.parse(JSON.stringify(value)) as T;
  (value as Partial<Disposable>)?.[Symbol.dispose]?.();
  return copy;
}
