export class AxoCloudError extends Error {
  readonly code?: string;
  readonly type?: string;

  constructor(message: string, options: { code?: string; type?: string; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "AxoCloudError";
    this.code = options.code;
    this.type = options.type;
  }
}

export class AxoCloudHttpError extends AxoCloudError {
  readonly status: number;
  readonly retryAfterSeconds?: number;

  constructor(
    message: string,
    options: { status: number; code?: string; type?: string; retryAfterSeconds?: number; cause?: unknown },
  ) {
    super(message, options);
    this.name = "AxoCloudHttpError";
    this.status = options.status;
    this.retryAfterSeconds = options.retryAfterSeconds;
  }

  get isAuthError(): boolean {
    return this.status === 401 || this.status === 403;
  }

  get isRateLimited(): boolean {
    return this.status === 429;
  }
}

export interface ParsedAxoCloudError {
  message: string;
  code?: string;
  type?: string;
}

/** Parses an OpenAI-compatible error envelope (`{ error: { message, type, code } }`). */
export function parseAxoCloudErrorBody(text: string, fallbackMessage: string): ParsedAxoCloudError {
  const trimmed = text.trim();
  if (trimmed.length === 0) return { message: fallbackMessage };
  try {
    const parsed = JSON.parse(trimmed) as { error?: unknown; message?: unknown; code?: unknown; type?: unknown };
    const error = parsed?.error;
    if (typeof error === "string" && error.trim().length > 0) {
      return {
        message: error.trim(),
        code: typeof parsed.code === "string" ? parsed.code : undefined,
        type: typeof parsed.type === "string" ? parsed.type : undefined,
      };
    }
    if (typeof error === "object" && error !== null) {
      const record = error as { message?: unknown; code?: unknown; type?: unknown };
      const message = typeof record.message === "string" && record.message.trim().length > 0
        ? record.message.trim()
        : fallbackMessage;
      return {
        message,
        code: typeof record.code === "string" ? record.code : undefined,
        type: typeof record.type === "string" ? record.type : undefined,
      };
    }
    if (typeof parsed?.message === "string" && parsed.message.trim().length > 0) {
      return {
        message: parsed.message.trim(),
        code: typeof parsed.code === "string" ? parsed.code : undefined,
        type: typeof parsed.type === "string" ? parsed.type : undefined,
      };
    }
    return { message: fallbackMessage };
  } catch {
    return { message: trimmed.slice(0, 500) };
  }
}

export function parseRetryAfter(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined;
  const seconds = Number(headerValue);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds;
  const date = Date.parse(headerValue);
  if (Number.isFinite(date)) {
    const delta = (date - Date.now()) / 1000;
    if (delta >= 0) return delta;
  }
  return undefined;
}
