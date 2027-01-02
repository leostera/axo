export const CHAT_ROLE_USER = 1;
export const CHAT_ROLE_ASSISTANT = 2;
export const CHAT_ROLE_SYSTEM = 3;
export const TOOL_MODE_AUTO = 1;
export const TOOL_MODE_REQUIRED = 2;

const ALLOWED_IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

export interface ChatMessageLike {
  role: number;
  content: readonly unknown[] | string;
  name?: string;
}

export interface ChatToolLike {
  name: string;
  description?: string;
  inputSchema?: object;
}

export interface OpenAiTextPart {
  type: "text";
  text: string;
}

export interface OpenAiImagePart {
  type: "image_url";
  image_url: { url: string };
}

export type OpenAiContentPart = OpenAiTextPart | OpenAiImagePart;

export interface OpenAiToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export interface OpenAiMessage {
  role: "system" | "user" | "assistant" | "tool";
  content?: string | OpenAiContentPart[] | null;
  tool_calls?: OpenAiToolCall[];
  tool_call_id?: string;
  name?: string;
  reasoning_content?: string;
}

export interface OpenAiToolDefinition {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters: object;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isThinkingPart(part: unknown): part is { value: string; id?: unknown; metadata?: unknown } {
  return isRecord(part) && typeof part.value === "string" && !("callId" in part) && !("mimeType" in part) &&
    ("id" in part || "metadata" in part);
}

function isTextPart(part: unknown): part is { value: string } {
  return isRecord(part) && typeof part.value === "string" && !("callId" in part) && !("mimeType" in part) &&
    !isThinkingPart(part);
}

function isToolCallPart(part: unknown): part is { callId: string; name: string; input: unknown } {
  return isRecord(part) && typeof part.callId === "string" && typeof part.name === "string" && "input" in part;
}

function isToolResultPart(part: unknown): part is { callId: string; content: readonly unknown[] } {
  return isRecord(part) && typeof part.callId === "string" && Array.isArray(part.content);
}

function isDataPart(part: unknown): part is { mimeType: string; data: Uint8Array } {
  return isRecord(part) && typeof part.mimeType === "string" && part.data instanceof Uint8Array;
}

function bytesToBase64(data: Uint8Array): string {
  return Buffer.from(data).toString("base64");
}

function normalizeImageMime(mime: string): string {
  return mime === "image/jpg" ? "image/jpeg" : mime;
}

function imageDataPart(part: { mimeType: string; data: Uint8Array }): OpenAiImagePart | null {
  const mime = normalizeImageMime(part.mimeType.toLowerCase());
  if (!mime.startsWith("image/")) return null;
  if (!ALLOWED_IMAGE_MIME_TYPES.has(mime)) return null;
  return {
    type: "image_url",
    image_url: { url: `data:${mime};base64,${bytesToBase64(part.data)}` },
  };
}

function decodeTextData(part: { mimeType: string; data: Uint8Array }): string {
  try {
    return new TextDecoder().decode(part.data);
  } catch {
    return "";
  }
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "null";
  } catch {
    return "null";
  }
}

function unknownPartText(part: unknown): string {
  if (typeof part === "string") return part;
  if (!isRecord(part)) return "";
  if (typeof part.value === "string") return part.value;
  if (part.value !== undefined) return safeJsonStringify(part.value);
  return "";
}

interface ExtractedToolResult {
  callId: string;
  text: string;
  images: OpenAiImagePart[];
}

function extractToolResult(part: { callId: string; content: readonly unknown[] }): ExtractedToolResult {
  const textChunks: string[] = [];
  const images: OpenAiImagePart[] = [];
  for (const item of part.content) {
    if (isThinkingPart(item)) {
      continue;
    }
    if (isTextPart(item)) {
      textChunks.push(item.value);
    } else if (isDataPart(item)) {
      const image = imageDataPart(item);
      if (image) {
        images.push(image);
      } else if (item.mimeType.startsWith("text/")) {
        textChunks.push(decodeTextData(item));
      } else {
        textChunks.push(`[${item.mimeType} data: ${item.data.byteLength} bytes]`);
      }
    } else {
      const text = unknownPartText(item);
      if (text.length > 0) textChunks.push(text);
    }
  }
  return { callId: part.callId, text: textChunks.join(""), images };
}

function contentToStringOrParts(parts: OpenAiContentPart[]): string | OpenAiContentPart[] | null {
  if (parts.length === 0) return null;
  if (parts.every((part): part is OpenAiTextPart => part.type === "text")) {
    return parts.map(part => part.text).join("");
  }
  return parts;
}

function convertUserMessage(message: ChatMessageLike): OpenAiMessage[] {
  if (typeof message.content === "string") {
    return message.content.length > 0 ? [{ role: "user", content: message.content }] : [];
  }
  const toolMessages: OpenAiMessage[] = [];
  const trailingImages: OpenAiImagePart[] = [];
  const contentParts: OpenAiContentPart[] = [];

  for (const part of message.content) {
    if (isThinkingPart(part)) continue;
    if (isToolResultPart(part)) {
      const extracted = extractToolResult(part);
      toolMessages.push({ role: "tool", tool_call_id: extracted.callId, content: extracted.text });
      trailingImages.push(...extracted.images);
      continue;
    }
    if (isTextPart(part)) {
      if (part.value.length > 0) contentParts.push({ type: "text", text: part.value });
      continue;
    }
    if (isDataPart(part)) {
      const image = imageDataPart(part);
      if (image) {
        contentParts.push(image);
      } else if (part.mimeType.startsWith("text/")) {
        const text = decodeTextData(part);
        if (text.length > 0) contentParts.push({ type: "text", text });
      } else {
        contentParts.push({ type: "text", text: `[${part.mimeType} data: ${part.data.byteLength} bytes]` });
      }
      continue;
    }
    if (typeof part === "string" && part.length > 0) {
      contentParts.push({ type: "text", text: part });
    }
  }

  const result: OpenAiMessage[] = [...toolMessages];
  if (trailingImages.length > 0) {
    const imageParts: OpenAiContentPart[] = [{ type: "text", text: "Image(s) from tool results:" }, ...trailingImages];
    result.push({ role: "user", content: imageParts });
  }
  const userContent = contentToStringOrParts(contentParts);
  if (userContent !== null) {
    result.push({ role: "user", content: userContent });
  }
  return result;
}

function convertAssistantMessage(message: ChatMessageLike): OpenAiMessage[] {
  if (typeof message.content === "string") {
    return [{ role: "assistant", content: message.content }];
  }
  const textChunks: string[] = [];
  const reasoningChunks: string[] = [];
  const toolCalls: OpenAiToolCall[] = [];

  for (const part of message.content) {
    if (isThinkingPart(part)) {
      if (part.value.length > 0) reasoningChunks.push(part.value);
      continue;
    }
    if (isToolCallPart(part)) {
      const callId = part.callId.trim().length > 0 ? part.callId : `call_${toolCalls.length}`;
      const args = isRecord(part.input) ? safeJsonStringify(part.input) : safeJsonStringify(part.input ?? {});
      toolCalls.push({
        id: callId,
        type: "function",
        function: {
          name: part.name,
          arguments: args,
        },
      });
      continue;
    }
    if (isTextPart(part)) {
      textChunks.push(part.value);
      continue;
    }
    if (isDataPart(part) && part.mimeType.startsWith("text/")) {
      textChunks.push(decodeTextData(part));
      continue;
    }
    if (typeof part === "string") {
      textChunks.push(part);
    }
  }

  const text = textChunks.join("");
  const reasoning = reasoningChunks.join("");
  const output: OpenAiMessage = { role: "assistant" };
  if (toolCalls.length > 0) {
    output.content = text.length > 0 ? text : null;
    output.tool_calls = toolCalls;
  } else {
    output.content = text;
  }
  if (reasoning.length > 0) output.reasoning_content = reasoning;
  return [output];
}

function convertSystemMessage(message: ChatMessageLike): OpenAiMessage[] {
  if (typeof message.content === "string") {
    return message.content.length > 0 ? [{ role: "system", content: message.content }] : [];
  }
  const textChunks: string[] = [];
  for (const part of message.content) {
    if (isThinkingPart(part)) continue;
    if (isTextPart(part)) {
      textChunks.push(part.value);
    } else if (isDataPart(part) && part.mimeType.startsWith("text/")) {
      textChunks.push(decodeTextData(part));
    } else if (typeof part === "string") {
      textChunks.push(part);
    }
  }
  const content = textChunks.join("");
  return content.length > 0 ? [{ role: "system", content }] : [];
}

/** Converts VS Code `LanguageModelChatRequestMessage[]` into OpenAI Chat Completions messages. */
export function convertMessages(messages: readonly ChatMessageLike[]): OpenAiMessage[] {
  const converted: OpenAiMessage[] = [];
  for (const message of messages) {
    if (message.role === CHAT_ROLE_SYSTEM) {
      converted.push(...convertSystemMessage(message));
    } else if (message.role === CHAT_ROLE_ASSISTANT) {
      converted.push(...convertAssistantMessage(message));
    } else {
      converted.push(...convertUserMessage(message));
    }
  }
  return converted;
}

/** Converts VS Code tool declarations into OpenAI `tools` definitions. */
export function convertTools(tools: readonly ChatToolLike[] | undefined): OpenAiToolDefinition[] | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.map(tool => {
    const schema = isRecord(tool.inputSchema) ? tool.inputSchema : { type: "object", properties: {} };
    const fn: OpenAiToolDefinition["function"] = {
      name: tool.name,
      parameters: schema,
    };
    if (typeof tool.description === "string" && tool.description.length > 0) {
      fn.description = tool.description;
    }
    return { type: "function" as const, function: fn };
  });
}

export function convertToolChoice(toolMode: number | undefined, hasTools: boolean): "auto" | "required" | undefined {
  if (!hasTools) return undefined;
  return toolMode === TOOL_MODE_REQUIRED ? "required" : "auto";
}
