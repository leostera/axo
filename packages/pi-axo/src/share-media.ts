import { createHash } from "node:crypto";

import { MAX_ASSET_BYTES } from "./attachments.js";

const IMAGES = ["image/png", "image/jpeg", "image/webp", "image/gif", "image/heic"] as const;
const VIDEOS = ["video/mp4", "video/webm", "video/quicktime"] as const;
type ImageType = typeof IMAGES[number];
type VideoType = typeof VIDEOS[number];
const GENERIC = "application/octet-stream";
function isImageType(value: unknown): value is ImageType { return IMAGES.some(type => type === value); }
function isVideoType(value: unknown): value is VideoType { return VIDEOS.some(type => type === value); }
function legacyVideo(name: string): VideoType | undefined {
  if (/\.(?:mp4|m4v)$/i.test(name)) return "video/mp4";
  if (/\.webm$/i.test(name)) return "video/webm";
  if (/\.mov$/i.test(name)) return "video/quicktime";
  // Unambiguous movie suffixes only: e.g. generic .ts files can be TypeScript source.
  if (/\.(?:mkv|avi|ogv|wmv|mpg|mpeg|mpe|m2v|flv|f4v|vob|mts|m2ts|3gp|3g2|rmvb|mxf|divx|qt)$/i.test(name)) unsupportedVideo();
  return undefined;
}
const ASSET = /^sha256:[a-f0-9]{64}$/;
const MAX_BYTES = 32 * 1024 * 1024;
const MAX_COUNT = 32;
interface Attachment<T> { asset: string; name: string; mimeType: T; size: number }
export type SharedImage = Attachment<ImageType>;
export type SharedVideo = Attachment<VideoType>;
type StoredMedia = Attachment<ImageType | VideoType | typeof GENERIC>;
export interface MediaSelector { entryId: string; index: number; asset?: string }
export interface MediaSource {
  selector: MediaSelector;
  asset: string;
  name?: string;
  /** Expected public type; absent only on native attached-image markers. */
  mimeType?: ImageType | VideoType;
  size?: number;
}

/** Only these fixed messages, never a path, model response or bytes, may reach share status. */
export class ShareMediaError extends Error {}
function invalid(): never { throw new ShareMediaError("An image or video is invalid or unavailable. Nothing was published."); }
function unsupportedVideo(): never { throw new ShareMediaError("This video format cannot be shared. Use MP4, WebM or QuickTime. Nothing was published."); }
function tooLarge(): never { throw new ShareMediaError("A share can contain up to 32 distinct images, videos and widgets. Images and widgets together may total 32 MiB; each video may be up to 5 GiB. Nothing was published."); }
function nameOf(name: unknown): string {
  if (typeof name !== "string" || !name || Buffer.byteLength(name) > 255 || /[/\\\p{Cc}]/u.test(name) || name === "." || name === "..") invalid();
  return name;
}
function select(entryId: string | undefined, index: number): MediaSelector {
  if (!entryId || entryId.length > 128) invalid();
  return { entryId, index };
}

/** Verify the local expectation before asking axod to materialize these bytes. No bytes cross IPC. */
export function inlineImage(block: Record<string, unknown>, entryId: string | undefined, index: number): MediaSource {
  if (!isImageType(block.mimeType) || typeof block.data !== "string" || !block.data) invalid();
  if (block.data.length > Math.ceil(MAX_BYTES / 3) * 4) tooLarge();
  const bytes = Buffer.from(block.data, "base64");
  if (bytes.length > MAX_BYTES) tooLarge();
  if (!bytes.length || bytes.toString("base64") !== block.data) invalid();
  const asset = "sha256:" + createHash("sha256").update(bytes).digest("hex");
  return { selector: select(entryId, index), asset, mimeType: block.mimeType, size: bytes.length };
}

const IMAGE_LINE = /^\[Attached image: (.+?) at .+ axo-asset:(sha256:[a-f0-9]{64})\]$/;
const FILE_LINE = /^\[Attached file: (.+?) \(([^,()]+), \d+(?:\.\d+)? (?:B|KB|MB)\) at .+ axo-asset:(sha256:[a-f0-9]{64})\]$/;

/** Only canonical attachment lines become locators; their path is opaque and size rounded. */
function marker(line: string, entryId: string | undefined, index: number): MediaSource | undefined {
  const image = IMAGE_LINE.exec(line);
  if (image?.[2]) {
    const asset = image[2];
    return { selector: { ...select(entryId, index), asset }, asset, name: nameOf(image[1]) };
  }
  const file = FILE_LINE.exec(line);
  if (file) {
    const [, name, recorded, asset] = file;
    const mimeType = recorded === GENERIC && name ? legacyVideo(name) : recorded;
    if (asset && (isImageType(mimeType) || isVideoType(mimeType))) {
      return { selector: { ...select(entryId, index), asset }, asset, name: nameOf(name), mimeType };
    }
    if (recorded && /^video\//i.test(recorded)) unsupportedVideo();
    if (recorded && /^image\//i.test(recorded)) invalid();
    return undefined;
  }
  // Preserve ordinary image-like prose (older transcripts), but don't publish a broken video
  // as text, with its private location, instead of including it as an attachment.
  const header = line.split(") at ", 1)[0] ?? line;
  const genericName = /^\[Attached file:\s*(.+?)\s*\(\s*application\/octet-stream/i.exec(header)?.[1];
  if (/^\[Attached file:\s*.*\(\s*video\//i.test(header) || (genericName && legacyVideo(genericName))
    || (line.includes(" axo-asset:") && (line.startsWith("[Attached image:") || /^\[Attached file: .* \(image\//.test(line)))) invalid();
  return undefined;
}

export function nativeMedia(text: string, entryId: string | undefined, index: number, sources: MediaSource[]): string {
  return text.split("\n").filter(line => {
    const source = marker(line, entryId, index);
    if (!source) return true;
    sources.push(source);
    return false;
  }).join("\n");
}

/** The attached-image marker and its matching inline block are one attachment, not two. */
export function pairNativeImages(sources: MediaSource[]): MediaSource[] {
  const inline = new Map<string, MediaSource[]>();
  for (const source of sources) {
    if (source.selector.asset) continue;
    const list = inline.get(source.asset) ?? [];
    list.push(source);
    inline.set(source.asset, list);
  }
  const paired = new Set<MediaSource>();
  const result = sources.map(source => {
    const block = source.selector.asset && inline.get(source.asset)?.pop();
    if (!block) return source;
    if (source.mimeType && source.mimeType !== block.mimeType) invalid();
    paired.add(block);
    return { ...block, name: source.name };
  });
  return result.filter(source => !paired.has(source));
}

export function checkMediaBudget(media: Iterable<{ asset: string; size?: number; mimeType?: string }>): void {
  const sizes = new Map<string, number>();
  const copies = new Set<string>();
  for (const { asset, size, mimeType } of media) {
    const known = sizes.get(asset) ?? 0;
    if (known && size && size !== known) invalid();
    sizes.set(asset, size ?? known);
    if (!isVideoType(mimeType)) copies.add(asset);
    if (sizes.size > MAX_COUNT || (size ?? 0) > MAX_ASSET_BYTES) tooLarge();
  }
  let copiedBytes = 0;
  for (const asset of copies) copiedBytes += sizes.get(asset) ?? 0;
  if (copiedBytes > MAX_BYTES) tooLarge();
}

export type StoreMedia = (selectors: readonly MediaSelector[]) => Promise<unknown>;

/** Parse axod's all-or-nothing reply, retaining only attachment fields. */
export function storedMedia(answer: unknown, sources: readonly MediaSource[]): (SharedImage | SharedVideo)[] {
  const list = answer && typeof answer === "object" && "images" in answer && answer.images;
  if (!Array.isArray(list) || list.length !== sources.length) invalid();
  return sources.map((source, i) => {
    const { asset, name, mimeType, size } = list[i] ?? {};
    if (typeof asset !== "string" || !ASSET.test(asset) || asset !== source.asset
      || (!isImageType(mimeType) && !isVideoType(mimeType) && mimeType !== GENERIC)
      || !Number.isSafeInteger(size) || size < 1) invalid();
    if (size > MAX_ASSET_BYTES) tooLarge();
    return projectMedia(source, { asset, name: nameOf(name), mimeType, size });
  });
}

export function localPreviewImage(source: MediaSource): SharedImage {
  if (!isImageType(source.mimeType) || !source.size) invalid();
  return { asset: source.asset, name: source.name ?? `image.${source.mimeType === "image/jpeg" ? "jpg" : source.mimeType.slice(6)}`, mimeType: source.mimeType, size: source.size };
}

/** Every occurrence of a hash must agree with the verified metadata, even if fetched only once. */
export function projectMedia(source: MediaSource, stored: StoredMedia): SharedImage | SharedVideo {
  if (source.size && stored.size !== source.size) invalid();
  const name = source.name ?? stored.name;
  const expected = source.mimeType;
  // A deduplicated generic asset can retain an unrelated first-upload name. The recorded
  // marker selects the candidate video type; the cloud must verify its bytes before pinning.
  const mimeType = stored.mimeType === GENERIC && isVideoType(expected) ? expected : stored.mimeType;
  if (expected ? expected !== mimeType : !isImageType(mimeType)) invalid();
  if (isVideoType(mimeType)) return { ...stored, name, mimeType };
  if (isImageType(mimeType)) return { ...stored, name, mimeType };
  return invalid();
}

export function isSharedVideo(media: SharedImage | SharedVideo): media is SharedVideo { return isVideoType(media.mimeType); }
