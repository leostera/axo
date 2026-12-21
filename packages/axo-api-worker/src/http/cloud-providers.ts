import { cloudProviderRequestSchema, type CloudProviderRequest, type CloudProviderResult } from "@axo/protocol";
import { json, requireAccount, type AuthExports } from "../auth/account-access";
import type { AuthEnvironment } from "../auth/config";

type ProviderStub = { cloudProviderRequest(request: CloudProviderRequest): Promise<CloudProviderResult> };

/** Owner-only account settings. No credential resolver is reachable from this allowlist. */
export async function serveCloudProviders(request: Request, env: AuthEnvironment, exports: AuthExports, ctx: ExecutionContext): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") return json({ error: "Method not allowed" }, 405, { Allow: "GET, POST" });
  const caller = await requireAccount(request, env, exports, request.method === "GET" ? "read" : "change");
  if (caller instanceof Response) return caller;
  if (caller.agentAccess !== "all") return json({ error: "Account owner access required" }, 403);
  const input = request.method === "GET" ? { op: "get" } : await body(request);
  const parsed = cloudProviderRequestSchema.safeParse(input);
  if (!parsed.success) return json({ error: "Invalid provider request" }, 400);
  const stub = ctx.exports.AxoAccountDirectory.getByName(caller.accountId) as unknown as ProviderStub;
  try {
    const result = await stub.cloudProviderRequest(parsed.data);
    const plain = JSON.parse(JSON.stringify(result)) as CloudProviderResult;
    (result as Partial<Disposable>)[Symbol.dispose]?.();
    return json(plain);
  } catch {
    // Durable Object RPC does not preserve custom error types. Never echo upstream errors or bodies.
    return json({ error: "Could not complete this provider operation. Check the connection or start sign-in again." }, 400);
  }
}

async function body(request: Request): Promise<unknown> {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > 16_384) { await reader.cancel(); return null; }
      chunks.push(next.value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch { return null; }
  finally { reader.releaseLock(); }
}
