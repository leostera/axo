import type { Asset } from "@axo/protocol";
import type { AccountAssets } from "./store";
import type { Media } from "./share-media-plan";
import { hasImageHeader, ownedImage } from "./share-images";
import { ownedVideo, verifiedVideo } from "./share-videos";
import { isVideo } from "./video-signatures";
import { ownedWidget, shareWidgetPrefix, shareImagePrefix, shareVideoPrefix } from "./widgets";

function copyKey(id: string, hash: string, { mimeType }: Media) {
  if (isVideo(mimeType)) return shareVideoPrefix(id) + hash;
  return (mimeType === "text/html" ? shareWidgetPrefix(id) : shareImagePrefix(id)) + hash;
}

/** Only R2 puts verified against the full digest can be reused by a retry. */
async function alreadyCopied(bucket: R2Bucket, key: string, hash: string, size: number) {
  const staged = await bucket.head(key);
  const checksum = staged?.checksums.sha256;
  return staged?.size === size && checksum !== undefined &&
    Array.from(new Uint8Array(checksum), byte => byte.toString(16).padStart(2, "0")).join("") === hash;
}

export class ShareMediaCopies {
  constructor(private readonly bucket: R2Bucket, private readonly accountId: string, private readonly assets: AccountAssets) {}

  async available(hash: string, {size, mimeType}: Media) {
    const asset = await this.assets.head(hash);
    if (isVideo(mimeType)) return (await verifiedVideo(this.bucket, this.accountId, hash, asset, mimeType, size)) !== null;
    if (!asset || asset.mimeType !== mimeType || asset.size !== size) return false;
    return mimeType === "text/html" || hasImageHeader(this.bucket, this.accountId, hash, mimeType, size);
  }

  private source(hash: string, asset: Asset | null, {size, mimeType}: Media) {
    if (mimeType === "text/html") return ownedWidget(this.bucket, this.accountId, hash, asset, size);
    if (isVideo(mimeType)) return ownedVideo(this.bucket, this.accountId, hash, asset, mimeType, size);
    return ownedImage(this.bucket, this.accountId, hash, asset, mimeType, size);
  }

  async stage(destination: R2Bucket, id: string, hash: string, media: Media, resume: boolean) {
    const key = copyKey(id, hash, media);
    if (resume && await alreadyCopied(destination, key, hash, media.size)) return true;
    const source = await this.source(hash, await this.assets.head(hash), media);
    if (!source) return false;
    await destination.put(key, source.body, { sha256: hash });
    return true;
  }
}
