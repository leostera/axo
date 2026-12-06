import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

/** Bound the working set independently of the file size. Runs in the upload's Worker. */
export async function hashBlob(file: Blob, progress: (percent: number) => void): Promise<string> {
  const hash = sha256.create();
  const sliceBytes = 4 * 1024 * 1024;
  let previous = -1;
  for (let offset = 0; offset < file.size; offset += sliceBytes) {
    const chunk = file.slice(offset, offset + sliceBytes);
    hash.update(new Uint8Array(await chunk.arrayBuffer()));
    const percent = Math.floor(100 * (offset + chunk.size) / file.size);
    if (percent !== previous) progress(percent);
    previous = percent;
  }
  return bytesToHex(hash.digest());
}
