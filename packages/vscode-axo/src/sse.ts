export interface SseEvent {
  event: string;
  data: string;
  id?: string;
  retry?: number;
}

/**
 * Incremental Server-Sent Events parser. Accepts text or byte chunks, handles CRLF/LF/CR
 * line endings (including a `\r` split across chunk boundaries), multiline `data:` fields,
 * comments, and `event`/`id`/`retry` fields.
 */
export async function* parseSseStream(
  chunks: AsyncIterable<string | Uint8Array>,
): AsyncGenerator<SseEvent> {
  const decoder = new TextDecoder();
  let buffer = "";
  let eventName = "";
  let dataLines: string[] = [];
  let id: string | undefined;
  let retry: number | undefined;

  const reset = () => {
    eventName = "";
    dataLines = [];
    id = undefined;
    retry = undefined;
  };

  const dispatch = (): SseEvent | null => {
    if (dataLines.length === 0 && eventName.length === 0) {
      reset();
      return null;
    }
    const event: SseEvent = {
      event: eventName.length > 0 ? eventName : "message",
      data: dataLines.join("\n"),
    };
    if (id !== undefined) event.id = id;
    if (retry !== undefined) event.retry = retry;
    reset();
    return event;
  };

  const processLine = (line: string): SseEvent | null => {
    if (line.length === 0) return dispatch();
    if (line.startsWith(":")) return null;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    switch (field) {
      case "data":
        dataLines.push(value);
        break;
      case "event":
        eventName = value;
        break;
      case "id":
        if (!value.includes("\u0000")) id = value;
        break;
      case "retry": {
        if (/^\d+$/.test(value)) retry = Number(value);
        break;
      }
      default:
        break;
    }
    return null;
  };

  const takeLine = (): string | null => {
    const match = /\r\n|\n|\r/.exec(buffer);
    if (!match) return null;
    // A trailing CR may be the first half of a CRLF split across chunks.
    if (match[0] === "\r" && match.index === buffer.length - 1) return null;
    const line = buffer.slice(0, match.index);
    buffer = buffer.slice(match.index + match[0].length);
    return line;
  };

  const drainLines = function* (): Generator<SseEvent> {
    for (;;) {
      const line = takeLine();
      if (line === null) break;
      const event = processLine(line);
      if (event) yield event;
    }
  };

  for await (const chunk of chunks) {
    buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    yield* drainLines();
  }
  buffer += decoder.decode();
  if (buffer.length > 0) {
    const remaining = buffer;
    buffer = "";
    const event = processLine(remaining);
    if (event) yield event;
  }
  const finalEvent = dispatch();
  if (finalEvent) yield finalEvent;
}

export async function parseSseText(text: string): Promise<SseEvent[]> {
  const events: SseEvent[] = [];
  async function* chunks(): AsyncGenerator<string> {
    yield text;
  }
  for await (const event of parseSseStream(chunks())) events.push(event);
  return events;
}
