import { ASSET_LIMITS, SHARE_LIMITS, assetHexSchema, shareIdSchema, sharedSnapshotSchema, type Asset } from "@axo/protocol";
import { assetKey } from "./keys";
import { liveSnapshot, shareVideoPrefix } from "./widgets";
import { videoHeader, VIDEO_HEADER_BYTES, type VideoMime } from "./video-signatures";

const extension: Record<VideoMime, string> = {
  "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov",
};

/** Use only the approved snapshot name, never a private asset's filename. The ASCII
 * fallback keeps the verified container's suffix, even for a misleading public name. */
function videoDisposition(name: string, mime: VideoMime) {
  const disposition = `inline; filename="video.${extension[mime]}"`;
  const suffix = name.slice(name.lastIndexOf(".")).toLowerCase();
  const matches = suffix === "." + extension[mime] || (mime === "video/mp4" && suffix === ".m4v");
  if (!matches || name.startsWith(".") || /[\p{Bidi_Control}\p{Cc}\p{Cs}]/u.test(name)) return disposition;
  const utf8 = encodeURIComponent(name).replace(/['()*]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase());
  return disposition + "; filename*=UTF-8''" + utf8;
}

/** Returns the identity of the object actually sniffed. The caller checks ownership via
 * the ready account index, and pins the copy to this version, even when resuming. */
export async function verifiedVideo(bucket: R2Bucket, accountId: string, hash: string, asset: Asset | null, mime: VideoMime, size: number) {
  if (!asset || size < 1 || size > ASSET_LIMITS.assetBytes || asset.size !== size) return null;
  // A deduplicated asset retains the first upload's private name. Its suffix is not
  // evidence for or against the container: sniff the actual bytes under this account.
  // Private video uploads stay generic so existing clients can deserialize them.
  if (asset.mimeType !== "application/octet-stream") return null;
  const prefix = await bucket.get(assetKey(accountId, hash), { range: { offset: 0, length: Math.min(VIDEO_HEADER_BYTES, size) } });
  if (!prefix || prefix.size !== size || !videoHeader(new Uint8Array(await prefix.arrayBuffer()), mime)) return null;
  return prefix.etag;
}

export async function ownedVideo(bucket: R2Bucket, accountId: string, hash: string, asset: Asset | null, mime: VideoMime, size: number) {
  const etag = await verifiedVideo(bucket, accountId, hash, asset, mime, size);
  if (!etag) return null;
  const source = await bucket.get(assetKey(accountId, hash), { onlyIf: { etagMatches: etag } });
  return source && "body" in source && source.size === size ? source : null;
}

type Range = { offset: number; length: number };

/** One byte range only. Ignore unknown units and multipart requests, returning the full
 * representation. Unsupported If-Range dates (no Last-Modified) and weak tags never match. */
function requestedRange(request: Request, size: number, etag: string): Range | "unsatisfiable" | null {
  const value = request.headers.get("Range");
  const condition = request.headers.get("If-Range");
  if (request.method !== "GET" || !value || (condition !== null && condition !== etag)) return null;
  if (!/^bytes=/i.test(value) || value.includes(",")) return null;
  const parts = /^bytes=(\d*)-(\d*)$/i.exec(value);
  if (!parts || (!parts[1] && !parts[2])) return "unsatisfiable";
  if (!parts[1]) {
    const length = Math.min(Number(parts[2]), size);
    return length > 0 ? { offset: size - length, length } : "unsatisfiable";
  }
  const offset = Number(parts[1]);
  const end = parts[2] ? Math.min(Number(parts[2]), size - 1) : size - 1;
  return offset <= end ? { offset, length: end + 1 - offset } : "unsatisfiable";
}

export async function readShareVideo(request: Request, bucket: R2Bucket, id: string, rawHash: string) {
  const missing = () => new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
  if (request.method !== "GET" && request.method !== "HEAD")
    return new Response(null, { status: 405, headers: { Allow: "GET, HEAD", "Cache-Control": "no-store" } });
  const hash = assetHexSchema.safeParse(rawHash);
  if (!shareIdSchema.safeParse(id).success || !hash.success) return missing();
  const manifest = await liveSnapshot(bucket, id);
  if (!manifest || manifest.size > SHARE_LIMITS.snapshotBytes) return missing();
  const snapshot = sharedSnapshotSchema.safeParse(await manifest.json().catch(() => null));
  if (!snapshot.success) return missing();
  const video = snapshot.data.messages.flatMap(m => m.videos ?? []).find(v => v.asset === `sha256:${hash.data}`);
  if (!video) return missing();

  const key = shareVideoPrefix(id) + hash.data;
  const etag = `"${hash.data}"`;
  const range = requestedRange(request, video.size, etag);
  const headers = new Headers({
    "Accept-Ranges": "bytes",
    "Content-Type": video.mimeType,
    "Content-Disposition": videoDisposition(video.name, video.mimeType),
    "Content-Security-Policy": "default-src 'none'; sandbox; frame-ancestors 'none'",
    "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
    "Content-Length": String(video.size), ETag: etag,
  });
  if (request.method === "HEAD" || range === "unsatisfiable") {
    if ((await bucket.head(key))?.size !== video.size) return missing();
    if (range !== "unsatisfiable") return new Response(null, { headers });
    headers.set("Content-Range", `bytes */${video.size}`);
    headers.set("Content-Length", "0");
    return new Response(null, { status: 416, headers });
  }

  const object = await bucket.get(key, range ? { range } : undefined);
  if (!object || object.size !== video.size) return missing();
  if (range) {
    headers.set("Content-Range", `bytes ${range.offset}-${range.offset + range.length - 1}/${video.size}`);
    headers.set("Content-Length", String(range.length));
  }
  return new Response(object.body, { status: range ? 206 : 200, headers });
}
