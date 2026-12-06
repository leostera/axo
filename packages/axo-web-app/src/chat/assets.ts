import { ASSET_LIMITS, assetSchema, assetTypeOf, type Attachment } from "@axo/protocol";

import { AssetTransfer, assetSizeError, request } from "./asset-transfer.ts";
import { hashInWorker } from "./hash-in-worker.ts";

export type UploadAsset = (file: Blob, name: string, transfer: AssetTransfer, progress: (label: string) => void) => Promise<Attachment>;

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

/** Uploads one file with the browser's session cookie; what a prompt names it by. */
export function assetUploader(baseUrl: string): UploadAsset {
  return async (file, name, transfer, progress) => {
    if (file.size > ASSET_LIMITS.assetBytes) throw new Error(assetSizeError);
    const signal = transfer.controller.signal;
    const large = file.size > ASSET_LIMITS.singlePutBytes;
    const hash = transfer.hash ??= large
      ? await hashInWorker(file, signal, percent => progress(`Preparing · ${percent}%`))
      : hex(await crypto.subtle.digest("SHA-256", await file.arrayBuffer()));
    const url = new URL(`/api/v1/account/assets/${hash}`, baseUrl).href;
    const headers = { "Content-Type": assetTypeOf(file.type), "X-Axo-Asset-Name": encodeURIComponent(name) };
    progress("Uploading…");
    const response = large
      ? await transfer.multipart(url, file, headers, progress)
      : await request(url, { method: "PUT", headers, body: file, signal });
    const asset = assetSchema.parse(await response.json());
    if (asset.asset !== `sha256:${hash}` || asset.size !== file.size) throw new Error("The uploaded asset does not match this file.");
    return { asset: asset.asset, name: asset.name, mimeType: asset.mimeType, size: asset.size };
  };
}

/** A file name the account takes: no slashes or control characters, at most 255 bytes. */
export function safeFileName(name: string): string {
  const cleaned = name.replace(/[/\\\p{Cc}]/gu, "_").trim();
  const bounded = [...cleaned].reduce((kept, character) =>
    new TextEncoder().encode(kept + character).length <= ASSET_LIMITS.nameBytes ? kept + character : kept, "");
  return bounded === "" || bounded === "." || bounded === ".." ? "file" : bounded;
}
