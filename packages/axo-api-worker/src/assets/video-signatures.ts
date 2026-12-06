import type { SharedVideo } from "@axo/protocol";

export type VideoMime = SharedVideo["mimeType"];
export const isVideo = (mime: string): mime is VideoMime =>
  mime === "video/mp4" || mime === "video/webm" || mime === "video/quicktime";

export const VIDEO_HEADER_BYTES = 4096;
const fourCC = (bytes: Uint8Array, i: number) => String.fromCharCode(...bytes.subarray(i, i + 4));
const movieBrands = new Set(["isom", "iso2", "iso3", "iso4", "iso5", "iso6", "mp41", "mp42", "M4V ", "avc1", "hvc1", "hev1", "av01", "dash"]);

/** Only known movie brands, including compatible brands. Ignore the minor version, and
 * never hunt for ftyp or brands in the payload; mixed image/video claims fail closed. */
function movieHeader(bytes: Uint8Array, mime: VideoMime) {
  if (bytes.length < 16 || fourCC(bytes, 4) !== "ftyp") return false;
  const size = new DataView(bytes.buffer, bytes.byteOffset).getUint32(0);
  if (size < 16 || size > 256 || size > bytes.length || size % 4 !== 0) return false;
  const major = fourCC(bytes, 8);
  if (mime === "video/quicktime" ? major !== "qt  " : !movieBrands.has(major)) return false;
  for (let i = 16; i < size; i += 4) {
    const brand = fourCC(bytes, i);
    if (brand !== major && !movieBrands.has(brand)) return false;
  }
  return true;
}

/** EBML uses a leading marker bit to encode width. Keep it on element IDs; discard
 * it on sizes. Unbounded sizes cannot delimit a header or a DocType. */
function vint(bytes: Uint8Array, offset: number, id: boolean) {
  const first = bytes[offset] ?? 0;
  const width = Math.clz32(first) - 23;
  if (width > (id ? 4 : 8) || offset + width > bytes.length) return null;
  const marker = 1 << (8 - width);
  let value = id ? first : first - marker;
  let unknownSize = !id && value === marker - 1;
  for (const byte of bytes.subarray(offset + 1, offset + width)) {
    value = value * 256 + byte;
    unknownSize &&= byte === 255;
  }
  return unknownSize || !Number.isSafeInteger(value) ? null : { value, next: offset + width };
}

function webmHeader(bytes: Uint8Array) {
  if (fourCC(bytes, 0) !== "\x1a\x45\xdf\xa3") return false;
  const header = vint(bytes, 4, false);
  if (!header || header.next + header.value > bytes.length) return false;
  const end = header.next + header.value;
  let found = false;
  for (let i = header.next; i < end;) {
    const id = vint(bytes, i, true);
    const size = id && vint(bytes, id.next, false);
    if (!id || !size || size.next + size.value > end) return false;
    if (id.value === 0x4282) {
      if (found || size.value !== 4 || fourCC(bytes, size.next) !== "webm") return false;
      found = true;
    }
    i = size.next + size.value;
  }
  return found;
}

export function videoHeader(prefix: Uint8Array, mime: VideoMime): boolean {
  return mime === "video/webm" ? webmHeader(prefix.subarray(0, VIDEO_HEADER_BYTES)) : movieHeader(prefix, mime);
}
