import type { Session } from "./workbench.ts";

/** Optional human context, kept separate from the session's name and activity marker. */
export function SessionDetails({ session }: { session?: Pick<Session, "purpose" | "statusText"> | null }) {
  const purpose = session?.purpose?.trim();
  const statusText = session?.statusText?.trim();
  if (!purpose && !statusText) return null;
  return <span className="session-details">
    {purpose && <span className="session-purpose" title={`Purpose: ${purpose}`} aria-label={`Purpose: ${purpose}`}>{purpose}</span>}
    {statusText && <span className="session-status-text" title={`Status: ${statusText}`} aria-label={`Status: ${statusText}`}>{statusText}</span>}
  </span>;
}
