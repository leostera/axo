import type { HashReply } from "./hash-blob.worker.ts";

export function hashInWorker(file: Blob, signal: AbortSignal, progress: (percent: number) => void): Promise<string> {
  signal.throwIfAborted();
  const worker = new Worker(new URL("./hash-blob.worker.ts", import.meta.url), { type: "module" });
  let abort: () => void;
  return new Promise<string>((resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    worker.onerror = () => reject(new Error("Could not prepare this file. Try again."));
    worker.onmessage = ({ data }: MessageEvent<HashReply>) => {
      if ("percent" in data) progress(data.percent);
      else if ("error" in data) reject(new Error(data.error));
      else resolve(data.hash);
    };
    worker.postMessage(file);
  }).finally(() => {
    signal.removeEventListener("abort", abort);
    worker.terminate();
  });
}
