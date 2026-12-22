import type { McpfsServerSummary, McpfsState } from "@axo/protocol";

export type IntegrationsNotice = { kind: "ok" | "error"; text: string } | null;

/** Parses the OAuth return query (`?mcpfs=connected` or `?error=...`) into a banner notice. */
export function mcpfsNotice(search: string): IntegrationsNotice {
  const query = new URLSearchParams(search);
  if (query.get("mcpfs") === "connected") return { kind: "ok", text: "Connected to mcpfs." };
  const error = query.get("error");
  return error ? { kind: "error", text: error.slice(0, 300) } : null;
}

export function mcpfsStateLabel(state: McpfsState): string {
  switch (state) {
    case "ready": return "Connected";
    case "needsSignIn": return "Needs sign-in";
    case "error": return "Error";
    case "disconnected": return "Not connected";
  }
}

export function mcpfsServerStateLabel(state: McpfsServerSummary["state"]): string {
  switch (state) {
    case "ready": return "Ready";
    case "needsSignIn": return "Needs sign-in in mcpfs";
    case "error": return "Error";
    case "unknown": return "Unknown";
  }
}
