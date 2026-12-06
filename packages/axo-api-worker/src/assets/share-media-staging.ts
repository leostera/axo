import type { AxoAssetsDO } from "./assets-do";
import type { AccountAssets } from "./store";
import type { Media } from "./share-media-plan";
import { hasImageHeader, ownedImage } from "./share-images";
import { verifiedVideo } from "./share-videos";
import { isVideo } from "./video-signatures";
import { ownedWidget, shareWidgetPrefix, shareImagePrefix } from "./widgets";

function copyKey(id: string, hash: string, { mimeType }: Media) {
  return (mimeType === "text/html" ? shareWidgetPrefix(id) : shareImagePrefix(id)) + hash;
}

/** Only R2 puts verified against the full digest can be reused by a retry. */
async function alreadyCopied(bucket: R2Bucket, key: string, hash: string, size: number) {
  const staged = await bucket.head(key);
  const checksum = staged?.checksums.sha256;
  return staged?.size === size && checksum !== undefined &&
    Array.from(new Uint8Array(checksum), byte => byte.toString(16).padStart(2, "0")).join("") === hash;
}

export class ShareMediaStaging {
  constructor(private readonly bucket: R2Bucket, private readonly accountId: string, private readonly assets: AccountAssets,
      private readonly pins: Pick<AxoAssetsDO, "pinVideo">) {}

  async available(hash: string, {size, mimeType}: Media) {
    const asset = await this.assets.head(hash);
    if (isVideo(mimeType)) return (await verifiedVideo(this.bucket, this.accountId, hash, asset, mimeType, size)) !== null;
    if (!asset || asset.mimeType !== mimeType || asset.size !== size) return false;
    return mimeType === "text/html" || hasImageHeader(this.bucket, this.accountId, hash, mimeType, size);
  }

  async stage(destination: R2Bucket, id: string, hash: string, media: Media, resume: boolean) {
    const { size, mimeType } = media;
    if (isVideo(mimeType)) return this.pins.pinVideo(this.accountId, id, hash, mimeType, size);
    const key = copyKey(id, hash, media);
    if (resume && await alreadyCopied(destination, key, hash, size)) return true;
    const asset = await this.assets.head(hash);
    const source = mimeType === "text/html" ? await ownedWidget(this.bucket, this.accountId, hash, asset, size)
      : await ownedImage(this.bucket, this.accountId, hash, asset, mimeType, size);
    if (!source) return false;
    await destination.put(key, source.body, { sha256: hash });
    return true;
  }
}
