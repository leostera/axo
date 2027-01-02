import type { ResolvedCloudProvider } from "../../cloud-contracts/types";

export type CloudToolDefinition = { name: string; description: string; inputSchema: Record<string, unknown> };
export type CloudToolChoice =
  | "auto"
  | "none"
  | "required"
  | { type: "function"; name: string };
export type CloudContent =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string; thinkingSignature?: string }
  | { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> };
export type CloudAssistantMessage = {
  role: "assistant";
  content: CloudContent[];
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number };
  stopReason: "stop" | "toolUse" | "length" | "aborted" | "error";
  errorMessage?: string;
  /** Safe machine status only; upstream bodies and credentials must never be retained. */
  statusCode?: number;
  /** Safe machine Retry-After delay in milliseconds, when the upstream sent one. */
  retryAfterMs?: number;
  accountId?: string;
  provider: string;
  model: string;
  timestamp: number;
};
export type CloudUserPart =
  | { type: "text"; text: string }
  | { type: "image"; mimeType: string; data: string }
  | { type: "file"; mimeType: string; data: string; name: string };
export type CloudUserContent = string | CloudUserPart[];
export type CloudMessage =
  | { role: "user"; content: CloudUserContent }
  | CloudAssistantMessage
  | { role: "toolResult"; toolCallId: string; toolName: string; content: string; isError?: boolean };
export type CloudCompletionInput = {
  resolved: ResolvedCloudProvider;
  model: string;
  thinking: string;
  messages: CloudMessage[];
  tools: CloudToolDefinition[];
  toolChoice?: CloudToolChoice;
  maxTokens?: number;
  temperature?: number;
  stop?: string[];
  system: string;
  signal: AbortSignal;
  fetcher?: typeof fetch;
  onDelta: (message: CloudAssistantMessage) => void | Promise<void>;
};

export type SSEEvent = { event: string; data: string };
export type Wire = Record<string, unknown>;
export type Adapter = {
  url: string; headers: Record<string, string>; body: Wire;
  event(event: SSEEvent): boolean;
  finish(): void;
};
