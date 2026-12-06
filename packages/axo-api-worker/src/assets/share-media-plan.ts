import { SHARE_LIMITS, type SharedImage, type SharedSnapshot } from "@axo/protocol";

type Media = { mimeType: SharedImage["mimeType"] | "text/html"; size: number };
/** One charge and one immutable copy per hash. A hash cannot claim two types or sizes. */
export function mediaOf(snapshot: SharedSnapshot): Map<string, Media> | null {
  const media = new Map<string, Media>();
  let bytes = 0;
  for (const message of snapshot.messages) {
    const page = message.tool?.page;
    const items = page ? [...message.images, { asset: page.asset, mimeType: "text/html" as const, size: page.size }] : message.images;
    for (const item of items) {
      const hash = item.asset.slice("sha256:".length);
      const prior = media.get(hash);
      if (prior && (prior.size !== item.size || prior.mimeType !== item.mimeType)) return null;
      if (!prior) bytes += item.size;
      media.set(hash, item);
      if (media.size > SHARE_LIMITS.mediaCount || bytes > SHARE_LIMITS.mediaBytes) return null;
    }
  }
  return media;
}
