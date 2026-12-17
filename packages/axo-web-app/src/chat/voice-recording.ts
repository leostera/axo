import { dictationSampleRate, maxDictationSamples } from "./parakeet-assets.ts";

/** Keep native and browser capture on the same format, mono 16 kHz signed PCM16. */
export function encodeVoiceRecording(samples: Float32Array): Blob {
  if (samples.length === 0 || samples.length > maxDictationSamples) throw new Error("Invalid recording length.");
  const bytes = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(bytes.buffer);
  bytes.set(new TextEncoder().encode("RIFF"));
  view.setUint32(4, bytes.length - 8, true);
  bytes.set(new TextEncoder().encode("WAVEfmt "), 8);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, dictationSampleRate, true);
  view.setUint32(28, dictationSampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  bytes.set(new TextEncoder().encode("data"), 36);
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const sample = Math.min(1, Math.max(-1, samples[i]!));
    view.setInt16(44 + i * 2, Math.round(sample * (sample < 0 ? 32768 : 32767)), true);
  }
  return new Blob([bytes], { type: "audio/wav" });
}

export const voiceRecordingLimit = 44 + maxDictationSamples * 2;

/** Reject malformed or unexpectedly large WebKit arguments before an account upload. */
export function decodeVoiceRecording(wav: string): Blob | null {
  if (typeof wav !== "string" || wav.length > Math.ceil(voiceRecordingLimit / 3) * 4) return null;
  let raw: string;
  try { raw = atob(wav); } catch { return null; }
  const data = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) data[i] = raw.charCodeAt(i);
  return voiceRecordingFromBytes(data);
}

export function voiceRecordingFromBytes(data: Uint8Array<ArrayBuffer>): Blob | null {
  if (data.length <= 44 || data.length % 2 || data.length > voiceRecordingLimit) return null;
  const header = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (header.getUint32(0) !== 0x52494646 || header.getUint32(8) !== 0x57415645 ||
      header.getUint32(12) !== 0x666d7420 || header.getUint32(36) !== 0x64617461) return null;
  if (header.getUint32(4, true) !== data.length - 8 || header.getUint32(16, true) !== 16 ||
    header.getUint16(20, true) !== 1 || header.getUint16(22, true) !== 1 ||
    header.getUint32(24, true) !== dictationSampleRate || header.getUint32(28, true) !== dictationSampleRate * 2 ||
    header.getUint16(32, true) !== 2 || header.getUint16(34, true) !== 16 ||
    header.getUint32(40, true) !== data.length - 44) return null;
  return new Blob([data], { type: "audio/wav" });
}
