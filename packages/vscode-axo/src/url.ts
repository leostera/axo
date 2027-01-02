export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "localhost" || normalized === "127.0.0.1" || normalized === "::1";
}

/**
 * Validates and normalizes an Axo Cloud gateway base URL (e.g. `https://axo.leostera.dev/inference/v1`
 * or `https://axo.leostera.dev/inference/providers/anthropic/v1`).
 * Requires HTTPS for non-loopback hosts and rejects embedded credentials, query strings, and fragments.
 */
export function parseAxoCloudBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error("Axo Cloud base URL must not be empty");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Axo Cloud base URL is invalid");
  }
  if (parsed.username !== "" || parsed.password !== "" || parsed.search !== "" || parsed.hash !== "") {
    throw new Error("Axo Cloud base URL must not include credentials, query parameters, or fragments");
  }
  if (parsed.protocol === "https:") {
    // Allowed for all hosts.
  } else if (parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname)) {
    // Allowed for loopback dev/test servers only.
  } else {
    throw new Error("Axo Cloud base URL must use https (http is allowed only for loopback hosts)");
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${normalizedPath}`;
}

/** Derives the aggregate `/inference/v1` base URL from an Axo origin (e.g. `AXO_RELAY_URL`). */
export function aggregateBaseUrlFromOrigin(originUrl: string): string {
  const normalized = parseAxoCloudBaseUrl(originUrl);
  const parsed = new URL(normalized);
  if (parsed.pathname !== "" && parsed.pathname !== "/") {
    throw new Error("Axo origin URL must not include a path");
  }
  return `${parsed.origin}/inference/v1`;
}
