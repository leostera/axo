/** Pi's durable axo_share_status record. No progress or approval is inferred from local clicks. */
const labels = {
  preparing: "Preparing share…", redacting: "Redacting private details…", awaitingApproval: "Waiting for publication approval",
  publishing: "Publishing…", shared: "Shared", failed: "Share failed", cancelled: "Share cancelled",
  uncertain: "Publication could not be confirmed",
} as const;

export interface ShareStatus {
  operationId: string;
  label: string;
  redacted: boolean;
  url: string | null;
  error: string | null;
}

export function parseShareStatus(data: Record<string, unknown> | null): ShareStatus | null {
  if (!data || typeof data.operationId !== "string" || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(data.operationId) ||
      typeof data.stage !== "string" || !Object.hasOwn(labels, data.stage) || typeof data.redacted !== "boolean") return null;
  const error = ["failed", "cancelled", "uncertain"].includes(data.stage) && typeof data.error === "string" ? data.error.slice(0, 240) : null;
  return {
    operationId: data.operationId.toLowerCase(), label: labels[data.stage as keyof typeof labels], redacted: data.redacted, error,
    url: data.stage === "shared" ? publicShareLink(data.url, data.shareId) : null,
  };
}

function publicShareLink(value: unknown, shareId: unknown): string | null {
  if (typeof value !== "string" || value.length > 2000) return null;
  try {
    const url = new URL(value);
    const id = /^\/s\/([\w-]{22})(?:\/[^/]+)?\/?$/.exec(url.pathname)?.[1];
    return url.protocol === "https:" && !url.username && !url.password && id && (shareId === undefined || shareId === id) ? url.href : null;
  } catch { return null; }
}
