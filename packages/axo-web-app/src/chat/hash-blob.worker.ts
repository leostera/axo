import { hashBlob } from "./hash-blob.ts";

export type HashReply = { percent: number } | { hash: string } | { error: string };
const reply = (message: HashReply) => self.postMessage(message);

self.onmessage = async (event: MessageEvent<Blob>) => {
  try {
    reply({ hash: await hashBlob(event.data, percent => reply({ percent })) });
  } catch {
    reply({ error: "Could not read this file. Choose it again." });
  }
};
