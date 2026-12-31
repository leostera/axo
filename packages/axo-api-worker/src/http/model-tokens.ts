import { z } from "zod";
import {
  createModelTokenRequestSchema,
  createModelTokenResponseSchema,
  listModelTokensResponseSchema,
  revokeModelTokenResponseSchema,
} from "@axo/protocol";
import { json, requireAccount, type AuthExports } from "../auth/account-access";
import type { AuthEnvironment } from "../auth/config";
import { Keyring, type KeyEnvironment } from "../auth/keys";
import { formatModelToken, modelTokenDigest, newModelToken } from "../auth/model-tokens";

const MAX_MODEL_TOKEN_BODY_BYTES = 4_096;

export async function serveModelTokens(
  request: Request,
  env: AuthEnvironment & KeyEnvironment,
  exports: AuthExports,
  ctx: Pick<ExecutionContext, "exports">,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") {
    return json({ error: "Method not allowed" }, 405, { Allow: "GET, POST" });
  }
  const caller = await requireAccount(request, env, exports, request.method === "GET" ? "read" : "change");
  if (caller instanceof Response) return caller;
  if (caller.agentAccess !== "all") return json({ error: "Account owner access required" }, 403);

  const stub = ctx.exports.AxoAccountDirectory.getByName(caller.accountId);

  if (request.method === "GET") {
    try {
      const result = await stub.listModelTokens();
      try {
        const plain = JSON.parse(JSON.stringify(result)) as unknown;
        return json(listModelTokensResponseSchema.parse({ tokens: plain }));
      } finally {
        (result as Partial<Disposable>)[Symbol.dispose]?.();
      }
    } catch {
      return json({ error: "Model tokens are unavailable" }, 503);
    }
  }

  const keys = Keyring.parse(env);
  if (!keys) return json({ error: "Model tokens are unavailable" }, 503);

  const rawBody = await readBoundedJson(request, MAX_MODEL_TOKEN_BODY_BYTES);
  if (rawBody === "too_large") return json({ error: "Request body too large" }, 413);
  if (rawBody === "invalid") return json({ error: "Invalid request body" }, 400);

  const parsed = createModelTokenRequestSchema.safeParse(rawBody);
  if (!parsed.success) return json({ error: "Invalid token name" }, 400);

  const token = newModelToken(caller.accountId);
  const digest = await modelTokenDigest(keys, token);

  try {
    const outcome = await stub.createModelToken({
      name: parsed.data.name,
      prefix: token.prefix,
      digest,
      now: Date.now(),
    });
    try {
      const plain = JSON.parse(JSON.stringify(outcome)) as
        | { status: "limited" }
        | { status: "created"; token: { id: string; name: string; prefix: string; createdAt: string } };
      if (plain.status === "limited") {
        return json({ error: "Maximum number of active model tokens reached" }, 409);
      }
      return json(
        createModelTokenResponseSchema.parse({
          id: plain.token.id,
          name: plain.token.name,
          token: formatModelToken(token),
          prefix: plain.token.prefix,
          createdAt: plain.token.createdAt,
        }),
        201,
      );
    } finally {
      (outcome as Partial<Disposable>)[Symbol.dispose]?.();
    }
  } catch {
    return json({ error: "Model tokens are unavailable" }, 503);
  }
}

export async function revokeModelToken(
  request: Request,
  env: AuthEnvironment,
  exports: AuthExports,
  ctx: Pick<ExecutionContext, "exports">,
  tokenId: string,
): Promise<Response> {
  if (request.method !== "DELETE") {
    return json({ error: "Method not allowed" }, 405, { Allow: "DELETE" });
  }
  const caller = await requireAccount(request, env, exports, "change");
  if (caller instanceof Response) return caller;
  if (caller.agentAccess !== "all") return json({ error: "Account owner access required" }, 403);

  const parsedId = z.uuid().safeParse(tokenId);
  if (!parsedId.success) return json({ error: "Invalid token id" }, 400);

  const stub = ctx.exports.AxoAccountDirectory.getByName(caller.accountId);
  try {
    const revoked = await stub.revokeModelToken(parsedId.data, Date.now());
    if (!revoked) return json({ error: "Model token not found" }, 404);
    return json(revokeModelTokenResponseSchema.parse({ ok: true, id: parsedId.data }));
  } catch {
    return json({ error: "Model tokens are unavailable" }, 503);
  }
}

async function readBoundedJson(request: Request, maxBytes: number): Promise<unknown | "too_large" | "invalid"> {
  const reader = request.body?.getReader();
  if (!reader) return "invalid";
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        return "too_large";
      }
      chunks.push(next.value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  } catch {
    return "invalid";
  } finally {
    reader.releaseLock();
  }
}
