import { useEffect, useRef, useState } from "react";
import { Icon } from "./icons.tsx";
import { voiceRecordingFromBytes, voiceRecordingLimit } from "./voice-recording.ts";
import "./voice-playback.css";

// The account and older daemons carry WAVs as ordinary, downloadable binary assets.
export function isVoiceMessage(file: { name: string; mimeType: string }): boolean {
  return file.name === "voice-message.wav" && file.mimeType === "application/octet-stream";
}

export function RecordingPlayer({ recording, preview = false }: { recording: Blob; preview?: boolean }) {
  const player = useRef<HTMLAudioElement>(null);
  useEffect(() => {
    const audio = player.current!;
    const url = URL.createObjectURL(recording.type === "audio/wav" ? recording : recording.slice(0, recording.size, "audio/wav"));
    audio.src = url;
    // The browser may require another gesture after the fetch. Keep native controls available.
    if (!preview) void audio.play().catch(() => {});
    return () => {
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
      URL.revokeObjectURL(url);
    };
  }, [recording, preview]);
  return <audio ref={player} className="recording-player" controls preload="metadata"
    aria-label={preview ? "Voice message preview" : "Voice message"} />;
}

async function fetchRecording(url: string, signal: AbortSignal): Promise<Blob> {
  const response = await fetch(url, { credentials: "include", cache: "no-store", redirect: "error", signal });
  if (!response.ok || !response.body) throw new Error("Recording unavailable");
  // An attachment line is just transcript text. Ignore the size it advertises and bound
  // the actual stream, including when the server has no Content-Length.
  const reader = response.body.getReader();
  const data = new Uint8Array(voiceRecordingLimit);
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value.byteLength > data.length - length) {
      void reader.cancel().catch(() => {});
      throw new Error("Recording too large");
    }
    data.set(value, length);
    length += value.byteLength;
  }
  const recording = voiceRecordingFromBytes(data.subarray(0, length));
  if (!recording) throw new Error("Invalid voice recording");
  return recording;
}

export function VoiceMessage({ hex, size }: { hex: string; size: string }) {
  const url = new URL("/api/v1/account/assets/" + hex, import.meta.env.VITE_AXO_API_BASE_URL || location.origin).href;
  const [state, setState] = useState<"idle" | "loading" | "failed" | Blob>("idle");
  useEffect(() => {
    if (state !== "loading") return;
    const controller = new AbortController();
    void fetchRecording(url, controller.signal).then(
      recording => { if (!controller.signal.aborted) setState(recording); },
      () => { if (!controller.signal.aborted) setState("failed"); },
    );
    return () => controller.abort();
  }, [state, url]);

  return <div className="voice-message">
    {typeof state !== "string" ? <RecordingPlayer recording={state} /> :
      <button type="button" className="load-recording" disabled={state === "loading"} onClick={() => setState("loading")}>
        {state === "loading" ? <span className="spinner" aria-hidden="true" /> : <Icon name="waveform" size={19} />}
        {state === "failed" ? "Retry voice message" : state === "loading" ? "Loading audio…" : "Play voice message"}
      </button>}
    <a className="plain-icon-button" href={url} download="voice-message.wav"
      aria-label="Download voice message" title={`Download voice-message.wav · ${size}`}><Icon name="arrowDown" size={16} /></a>
  </div>;
}
