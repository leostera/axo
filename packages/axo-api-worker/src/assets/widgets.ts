import { assetHexSchema, shareIdSchema, SHARE_LIMITS, sharedSnapshotSchema, WEBVIEW_LIMITS, type Asset } from "@axo/protocol";
import { assetKey } from "./keys";

export const publicWidgetKey = (hash: string) => `public-widgets/${hash}`;
export const shareWidgetPrefix = (id: string) => `share-widgets/${id}/`;
export const shareImagePrefix = (id: string) => `share-images/${id}/`;
export const shareVideoPrefix = (id: string) => `share-videos/${id}/`;
export const snapshotKey = (id: string) => `shares/${id}.json`;

export const revokedKey = (id: string) => `revoked-shares/${id}`;

/** Revocation wins over late writes to the manifest, even from a previously crashed worker.
 * Pre-index shares have no marker and remain readable until their publisher deletes them. */
export async function liveSnapshot(bucket: R2Bucket, id: string): Promise<R2ObjectBody | null> {
  const manifest = await bucket.get(snapshotKey(id));
  return manifest && !await bucket.head(revokedKey(id)) ? manifest : null;
}

/** Never fall back to a global hash lookup. Only ready HTML in this account is a source. */
export async function ownedWidget(bucket: R2Bucket, accountId: string, hash: string, asset: Asset | null, expectedSize?: number) {
  if (!asset || asset.mimeType !== "text/html" || asset.size < 1 || asset.size > WEBVIEW_LIMITS.fileBytes ||
      (expectedSize !== undefined && asset.size !== expectedSize)) return null;
  const object = await bucket.get(assetKey(accountId, hash));
  return object?.size === asset.size ? object : null;
}

const missing = () => new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });

/** No account cookies or credentials needed. A staged blob alone is never a publication. */
export async function readWidget(request: Request, env: Pick<Env, "AXO_ASSETS" | "PUBLIC_SESSIONS">, rawHash: string, shareId?: string) {
  if (request.method !== "GET" && request.method !== "HEAD")
    return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
  const hash = assetHexSchema.safeParse(rawHash);
  if (!hash.success) return missing();
  let bucket = env.AXO_ASSETS;
  let key = publicWidgetKey(hash.data);
  if (shareId !== undefined) {
    if (!shareIdSchema.safeParse(shareId).success) return missing();
    bucket = env.PUBLIC_SESSIONS;
    const manifest = await liveSnapshot(bucket, shareId);
    if (!manifest || manifest.size > SHARE_LIMITS.snapshotBytes) return missing();
    const snapshot = sharedSnapshotSchema.safeParse(await manifest.json().catch(() => null));
    if (!snapshot.success || !snapshot.data.messages.some(m => m.tool?.page?.asset === `sha256:${hash.data}`)) return missing();
    key = shareWidgetPrefix(shareId) + hash.data;
  }
  const object = await bucket.get(key);
  if (!object || object.size < 1 || object.size > WEBVIEW_LIMITS.fileBytes) return missing();
  return new Response(request.method === "HEAD" ? null : object.body, { headers: {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Disposition": 'attachment; filename="widget.html"',
    "Content-Security-Policy": "default-src 'none'; sandbox; frame-ancestors 'none'",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": shareId === undefined ? "public, max-age=3600" : "no-store",
    "Content-Length": String(object.size),
  } });
}
