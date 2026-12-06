/**
 * A shared conversation as an ATXF v0.1 transcript (https://atxf.leostera.dev), so a share can be
 * downloaded and read by any tool that speaks the format.
 *
 * The snapshot is a redacted, linear view of one Pi branch, and the transcript says no more than
 * that: its fidelity declares a linear topology with no instructions or tool definitions,
 * recorded reasoning text when present, and synthetic ids. No unavailable reasoning, opaque
 * signatures or native replay data is invented. Media link to this share's immutable copies.
 *
 * One Pi assistant entry became several snapshot messages, `<entry>#0`, `<entry>#1`, … (text and
 * tool calls in order; see packages/pi-axo/src/share.ts). They are joined back into one assistant
 * message, and each call's result follows it as a `tool` message, as ATXF requires.
 */
import type { SharedSnapshot } from "./share.ts";

type Message = SharedSnapshot["messages"][number];
type SharedTool = NonNullable<Message["tool"]>;
type Json = Record<string, unknown>;

/** The suggested extension (ATXF §2), and the media type the download is served with. */
export const ATXF_EXTENSION = ".atxf.jsonl";
export const ATXF_MEDIA_TYPE = "application/jsonl; charset=utf-8";

const iso = (milliseconds: number | null, fallback: string) =>
  milliseconds === null ? fallback : new Date(milliseconds).toISOString();

/** The Pi entry a snapshot message came from: everything before `#<piece>`. */
const entryOf = (id: string) => {
  const at = id.lastIndexOf("#");
  return at > 0 ? id.slice(0, at) : id;
};

/** What the call was given, as far as the snapshot kept it. */
function callArguments(tool: SharedTool): Json {
  if (tool.command !== null) return { command: tool.command };
  if (tool.subtitle !== null) return { summary: tool.subtitle };
  return {};
}

/** Public, share-scoped references, never private account URLs or local filesystem paths. */
function imageContent(shareId: string, message: Message): Json[] {
  return message.images.map(image => ({
    type: "image",
    mediaType: image.mimeType,
    uri: `https://axo.leostera.dev/api/public-sessions/${encodeURIComponent(shareId)}/images/${image.asset.slice(7)}`,
  }));
}

/** ATXF 0.1 accepts resources in user/tool content, but not in assistant content. */
function videoContent(shareId: string, message: Message): Json[] {
  return (message.videos ?? []).map(video => ({
    type: "resource",
    name: video.name,
    mediaType: video.mimeType,
    uri: `https://axo.leostera.dev/api/public-sessions/${encodeURIComponent(shareId)}/videos/${video.asset.slice(7)}`,
  }));
}

function messageContent(shareId: string, message: Message, text = message.text): string | Json[] {
  const media = [...imageContent(shareId, message), ...videoContent(shareId, message)];
  if (media.length === 0) return text;
  return [...(text ? [{ type: "text", text }] : []), ...media];
}

/** Returns the transcript's records, the header first. */
export function shareToAtxfRecords(shareId: string, snapshot: SharedSnapshot): Json[] {
  const header: Json = {
    type: "transcript",
    atxf: "0.1",
    id: shareId,
    time: snapshot.publishedAt,
    title: snapshot.title,
    source: { agent: "pi" },
    fidelity: {
      topology: "linear", instructions: "none", tools: "none",
      reasoning: snapshot.messages.some(message => message.role === "thinking") ? "raw" : "none",
      usage: "none", native: "none", ids: "synthetic",
    },
    ext: { axo: { share: shareId, redaction: snapshot.redaction ?? "redacted", ...(snapshot.emoji ? { emoji: snapshot.emoji } : {}) } },
  };
  const records: Json[] = [header];
  const used = new Set<string>();
  const unique = (wanted: string) => {
    let id = wanted;
    for (let n = 2; used.has(id); n += 1) id = `${wanted}~${n}`;
    used.add(id);
    return id;
  };
  let parentId: string | null = null;
  const append = (record: Json) => {
    records.push({ ...record, parentId });
    parentId = record.id as string;
  };

  if (snapshot.model) {
    append({
      type: "settings",
      id: unique("settings"),
      time: snapshot.publishedAt,
      model: { provider: snapshot.model.provider, id: snapshot.model.id },
    });
  }

  const messages = snapshot.messages;
  for (let index = 0; index < messages.length;) {
    const message = messages[index]!;
    const time = iso(message.timestamp, snapshot.publishedAt);
    if (message.role === "user") {
      append({ type: "message", id: unique(message.id), time, role: "user", content: messageContent(shareId, message) });
      index += 1;
      continue;
    }

    // One assistant entry: its consecutive recorded reasoning, text, images and calls.
    const entry = entryOf(message.id);
    const pieces: Message[] = [];
    while (index < messages.length && messages[index]!.role !== "user" && entryOf(messages[index]!.id) === entry) {
      pieces.push(messages[index]!);
      index += 1;
    }
    const calls: { id: string; tool: SharedTool; message: Message; time: string }[] = [];
    const content = pieces.flatMap((piece, at): Json[] => {
      if (!piece.tool) {
        const text = piece.text || (!piece.images.length && !piece.videos?.length)
          ? [{ type: piece.role === "thinking" ? "reasoning" : "text", text: piece.text }]
          : [];
        // Keep valid ATXF 0.1: ordinary readers get a labeled link; extension-aware
        // readers also get the exact resource metadata on the assistant record.
        const videoLinks = videoContent(shareId, piece).map(video => ({
          type: "text", text: `Video attachment: ${video.name}\n${video.uri}`,
        }));
        return [...text, ...imageContent(shareId, piece), ...videoLinks];
      }
      const id = unique(piece.tool.callId ?? `${entry}-call-${at}`);
      calls.push({ id, tool: piece.tool, message: piece, time: iso(piece.timestamp, snapshot.publishedAt) });
      return [{ type: "tool_call", id, name: piece.tool.name, kind: "function", arguments: callArguments(piece.tool) }];
    });
    append({
      type: "message",
      id: unique(entry),
      time,
      role: "assistant",
      content,
      ...(pieces.some(piece => !piece.tool && piece.videos?.length) ? {
        ext: { axo: { videos: pieces.filter(piece => !piece.tool).flatMap(piece => videoContent(shareId, piece)) } },
      } : {}),
      ...(snapshot.model ? { model: { provider: snapshot.model.provider, id: snapshot.model.id } } : {}),
      ...(calls.length ? { stop: "tool_use" } : {}),
    });
    for (const call of calls) {
      // A call still running when the share was made has no result yet.
      if (call.tool.status === "running") continue;
      append({
        type: "message",
        id: unique(`${call.id}:result`),
        time: call.time,
        role: "tool",
        toolCallId: call.id,
        toolName: call.tool.name,
        content: messageContent(shareId, call.message, call.tool.output),
        ...(call.tool.status === "failed" ? { isError: true } : {}),
        ...(call.tool.outputTruncated ? { ext: { axo: { outputTruncated: true } } } : {}),
      });
    }
  }
  return records;
}

/** The transcript as ATXF JSON Lines, one record a line. */
export function shareToAtxf(shareId: string, snapshot: SharedSnapshot): string {
  return shareToAtxfRecords(shareId, snapshot).map(record => JSON.stringify(record)).join("\n") + "\n";
}
