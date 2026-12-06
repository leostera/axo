import { SHARE_LIMITS, type SharedImage, type SharedVideo, type SharedSnapshot } from "@axo/protocol";

import { isVideo } from "./video-signatures";

export type Media = { mimeType: SharedImage["mimeType"] | SharedVideo["mimeType"] | "text/html"; size: number };
/** One charge and one immutable copy per hash. A hash cannot claim two types or sizes. */
export function mediaOf(snapshot: SharedSnapshot): Map<string, Media> | null {
  const media = new Map<string, Media>();
  let bytes = 0;
  for (const message of snapshot.messages) {
    const page = message.tool?.page;
    const items: (Media & { asset: string })[] = [...message.images, ...(message.videos ?? [])];
    if (page) items.push({ asset: page.asset, mimeType: "text/html", size: page.size });
    for (const item of items) {
      const hash = item.asset.slice("sha256:".length);
      const prior = media.get(hash);
      if (prior && (prior.size !== item.size || prior.mimeType !== item.mimeType)) return null;
      if (!prior && !isVideo(item.mimeType)) bytes += item.size;
      media.set(hash, item);
      if (media.size > SHARE_LIMITS.mediaCount || bytes > SHARE_LIMITS.mediaBytes) return null;
    }
  }
  return media;
}
