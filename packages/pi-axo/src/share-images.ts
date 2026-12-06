import { createHash } from "node:crypto";

const TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif", "image/heic"] as const;
type ImageType = typeof TYPES[number];
function isImageType(value: unknown): value is ImageType { return TYPES.some(type => type === value); }
const ASSET = /^sha256:[a-f0-9]{64}$/;
const MAX_BYTES = 32 * 1024 * 1024;
const MAX_COUNT = 32;
export interface SharedImage { asset: string; name: string; mimeType: ImageType; size: number }
export interface ImageSelector { entryId: string; index: number; asset?: string }
export interface ImageSource {
  selector: ImageSelector;
  asset: string;
  name?: string;
  mimeType?: ImageType;
  size?: number;
}

/** Only these fixed messages, never a path, model response or bytes, may reach share status. */
export class ShareImageError extends Error {}
function invalid(): never { throw new ShareImageError("An image is invalid or unavailable. Nothing was published."); }
function tooLarge(): never { throw new ShareImageError("A share can contain up to 32 distinct images and widgets totalling 32 MiB. Nothing was published."); }
function nameOf(name: unknown): string {
  if (typeof name !== "string" || !name || Buffer.byteLength(name) > 255 || /[/\\\p{Cc}]/u.test(name) || name === "." || name === "..") invalid();
  return name;
}
function select(entryId: string | undefined, index: number): ImageSelector {
  if (!entryId || entryId.length > 128) invalid();
  return { entryId, index };
}

/** Verify the local expectation before asking axod to materialize these bytes. No bytes cross IPC. */
export function inlineImage(block: Record<string, unknown>, entryId: string | undefined, index: number): ImageSource {
  if (!isImageType(block.mimeType) || typeof block.data !== "string" || !block.data) invalid();
  if (block.data.length > Math.ceil(MAX_BYTES / 3) * 4) tooLarge();
  const bytes = Buffer.from(block.data, "base64");
  if (bytes.length > MAX_BYTES) tooLarge();
  if (!bytes.length || bytes.toString("base64") !== block.data) invalid();
  const asset = "sha256:" + createHash("sha256").update(bytes).digest("hex");
  return { selector: select(entryId, index), asset, mimeType: block.mimeType, size: bytes.length };
}

/** Native markers name the asset but their size is rounded. Never open the path in a message. */
export function nativeImages(text: string, entryId: string | undefined, index: number, images: ImageSource[]): string {
  return text.split("\n").filter(line => {
    // Marker-like prose is ordinary text. The location in an actual marker is opaque:
    // only the recorded block and asset hash go to axod, never a path to open.
    if (!line.includes(" axo-asset:")) return true;
    const image = /^\[Attached image: (.+?) at .+ axo-asset:(sha256:[a-f0-9]{64})\]$/.exec(line);
    const file = /^\[Attached file: (.+) \((image\/[^,()]+), [^()]+\) at .+ axo-asset:(sha256:[a-f0-9]{64})\]$/.exec(line);
    if (!image && !file) {
      if (line.startsWith("[Attached image:") || /^\[Attached file: .* \(image\//.test(line)) invalid();
      return true;
    }
    const asset = (image?.[2] ?? file?.[3])!;
    const name = nameOf((image ?? file)![1]);
    const source = { selector: { ...select(entryId, index), asset }, asset, name };
    if (file) {
      if (!isImageType(file[2])) invalid();
      images.push({ ...source, mimeType: file[2] });
    } else images.push(source);
    return false;
  }).join("\n");
}

/** The attached-image marker and its matching inline block are one attachment, not two. */
export function pairNativeImages(sources: ImageSource[]): ImageSource[] {
  const inline = new Map<string, ImageSource[]>();
  for (const source of sources) {
    if (source.selector.asset) continue;
    const list = inline.get(source.asset) ?? [];
    list.push(source);
    inline.set(source.asset, list);
  }
  const paired = new Set<ImageSource>();
  const result = sources.map(source => {
    const block = source.selector.asset && inline.get(source.asset)?.pop();
    if (!block) return source;
    if (source.mimeType && source.mimeType !== block.mimeType) invalid();
    paired.add(block);
    return { ...block, name: source.name };
  });
  return result.filter(source => !paired.has(source));
}

export function checkMediaBudget(media: Iterable<{ asset: string; size?: number }>): void {
  const sizes = new Map<string, number>();
  let total = 0;
  for (const { asset, size } of media) {
    const known = sizes.get(asset) ?? 0;
    if (known && size && size !== known) invalid();
    sizes.set(asset, size ?? known);
    total += (size ?? known) - known;
    if (sizes.size > MAX_COUNT || total > MAX_BYTES) tooLarge();
  }
}

export type StoreImages = (images: readonly ImageSelector[]) => Promise<unknown>;

/** Parse axod's all-or-nothing reply, retaining only public Attachment fields. */
export function storedImages(answer: unknown, sources: readonly ImageSource[]): SharedImage[] {
  const list = (answer as { images?: unknown } | null)?.images;
  if (!Array.isArray(list) || list.length !== sources.length) invalid();
  return list.map((item, i) => {
    const source = sources[i]!;
    const { asset, name, mimeType, size } = item ?? {};
    if (typeof asset !== "string" || !ASSET.test(asset) || asset !== source.asset || !isImageType(mimeType)
      || (source.mimeType && source.mimeType !== mimeType) || !Number.isSafeInteger(size) || size < 1
      || (source.size && source.size !== size)) invalid();
    if (size > MAX_BYTES) tooLarge();
    return { asset, name: nameOf(name), mimeType, size };
  });
}

export function localPreviewImage(source: ImageSource): SharedImage {
  if (!source.mimeType || !source.size) invalid();
  return { asset: source.asset, name: source.name ?? `image.${source.mimeType === "image/jpeg" ? "jpg" : source.mimeType.slice(6)}`, mimeType: source.mimeType, size: source.size };
}
