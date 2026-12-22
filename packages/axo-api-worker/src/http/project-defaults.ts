import { projectDefaultsPatchSchema } from "@axo/protocol";
import { json, requireAccount, type AuthExports } from "../auth/account-access";
import type { AuthEnvironment } from "../auth/config";

const MAX_BODY_BYTES = 64 * 1024;

/** Owner-only global project defaults (`GET` / `PUT /api/v1/account/project-defaults`). */
export async function serveProjectDefaults(
  request: Request,
  env: AuthEnvironment,
  exports: AuthExports,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "PUT") {
    return json({ error: "Method not allowed" }, 405, { Allow: "GET, PUT" });
  }
  const caller = await requireAccount(request, env, exports, request.method === "GET" ? "read" : "change");
  if (caller instanceof Response) return caller;
  if (caller.agentAccess !== "all") return json({ error: "Account owner access required" }, 403);
  const account = exports.AxoAccountManager?.getByName(caller.accountId);
  if (!account?.projectDefaultsGet || !account?.projectDefaultsUpdate) {
    return json({ error: "Project defaults are unavailable" }, 503);
  }
  if (request.method === "GET") {
    const result = await account.projectDefaultsGet();
    return json(JSON.parse(JSON.stringify(result)));
  }
  const body = await readJsonBody(request);
  const parsed = projectDefaultsPatchSchema.safeParse(body);
  if (!parsed.success) return json({ error: "Invalid project defaults" }, 400);
  const result = await account.projectDefaultsUpdate(parsed.data);
  return json(JSON.parse(JSON.stringify(result)));
}

async function readJsonBody(request: Request): Promise<unknown> {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(next.value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}
