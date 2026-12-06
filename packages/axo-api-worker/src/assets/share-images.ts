import { SHARE_LIMITS, assetHexSchema, shareIdSchema, sharedSnapshotSchema, type Asset, type SharedImage } from "@axo/protocol";
import { assetKey } from "./keys";
import { liveSnapshot, shareImagePrefix } from "./widgets";

const MAX_FTYP_BYTES = 256;

function heicHeader(bytes: Uint8Array): boolean {
  if (bytes.length < 16) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const size = view.getUint32(0);
  if (size < 16 || size > MAX_FTYP_BYTES || size > bytes.length || size % 4 !== 0) return false;
  const brand = (i: number) => String.fromCharCode(...bytes.subarray(i, i + 4));
  const heic = (s: string) => s === "heic" || s === "heix" || s === "hevc" || s === "hevx";
  if (brand(4) !== "ftyp") return false;
  const major = brand(8);
  if (heic(major)) return true;
  if (major !== "mif1" && major !== "msf1") return false;
  // Offset 12 is the minor version, not a compatible brand.
  for (let i = 16; i < size; i += 4) if (heic(brand(i))) return true;
  return false;
}

/** Verify signatures, not just attacker-supplied upload MIME. No SVG or generic image types. */
function rasterHeader(bytes: Uint8Array, mime: SharedImage["mimeType"]): boolean {
  const at = (i: number, text: string) => [...text].every((ch, j) => bytes[i + j] === ch.charCodeAt(0));
  switch (mime) {
    case "image/png": return at(0, "\x89PNG\r\n\x1a\n");
    case "image/jpeg": return at(0, "\xff\xd8\xff");
    case "image/gif": return at(0, "GIF87a") || at(0, "GIF89a");
    case "image/webp": return at(0, "RIFF") && at(8, "WEBP");
    case "image/heic": return heicHeader(bytes);
  }
}

export async function hasImageHeader(bucket: R2Bucket, accountId: string, hash: string, mime: SharedImage["mimeType"], size: number) {
  const key = assetKey(accountId, hash);
  const prefix = await bucket.get(key, { range: { offset: 0, length: Math.min(mime === "image/heic" ? MAX_FTYP_BYTES : 12, size) } });
  return prefix?.size === size && rasterHeader(new Uint8Array(await prefix.arrayBuffer()), mime);
}

export async function ownedImage(bucket: R2Bucket, accountId: string, hash: string, asset: Asset | null, mime: SharedImage["mimeType"], size: number) {
  if (!asset || asset.mimeType !== mime || asset.size !== size || size < 1 || size > SHARE_LIMITS.mediaBytes) return null;
  // R2 also verifies the full hash at copy time, so the signature preflight cannot be raced.
  const object = await bucket.get(assetKey(accountId, hash));
  return object?.size === size ? object : null;
}

export async function readShareImage(request: Request, bucket: R2Bucket, id: string, rawHash: string) {
  const missing = () => new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });
  if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
  const hash = assetHexSchema.safeParse(rawHash);
  if (!shareIdSchema.safeParse(id).success || !hash.success) return missing();
  const manifest = await liveSnapshot(bucket, id);
  if (!manifest || manifest.size > SHARE_LIMITS.snapshotBytes) return missing();
  const snapshot = sharedSnapshotSchema.safeParse(await manifest.json().catch(() => null));
  if (!snapshot.success) return missing();
  const image = snapshot.data.messages.flatMap(m => m.images).find(i => i.asset === `sha256:${hash.data}`);
  if (!image) return missing();
  const object = await bucket.get(shareImagePrefix(id) + hash.data);
  if (!object || object.size !== image.size) return missing();
  return new Response(request.method === "HEAD" ? null : object.body, { headers: {
    "Content-Type": image.mimeType,
    "Content-Disposition": `${image.mimeType === "image/heic" ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(image.name).replace(/['()*]/g, c => "%" + c.charCodeAt(0).toString(16))}`,
    "Content-Security-Policy": "default-src 'none'; sandbox; frame-ancestors 'none'",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
    "Content-Length": String(image.size),
  } });
}
