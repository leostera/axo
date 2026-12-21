import type { PiRuntime } from "@axo/protocol";
import { runtimeLabel } from "./pi-controls.ts";
import { cloudProviderName } from "./providers.ts";
import type { Host, Session } from "./workbench.ts";

/** Unlike navigation previews, the info card keeps every character. */
export function sessionInfoContext(session: Pick<Session, "purpose" | "statusText">) {
  return [
    { label: "Purpose", text: session.purpose?.trim() },
    { label: "Current status", text: session.statusText?.trim() },
  ].filter((row): row is { label: string; text: string } => Boolean(row.text));
}

export function sessionInfoModel(host: Pick<Host, "hostKind">, pi: PiRuntime | undefined): string | null {
  const label = runtimeLabel(pi);
  const actual = host.hostKind === "cloud" ? pi?.actualModel : undefined;
  if (!actual) return label;
  return [label, cloudProviderName(actual.provider), actual.accountLabel ?? actual.accountId, actual.id].filter(Boolean).join(" · ");
}

/** Mirror the fleet directory's serviceName + collision ordering (host_id, reserving self). */
export function sessionAgentId(host: Pick<Host, "hostId">, sessionId: string, hosts: readonly Pick<Host, "hostId" | "label">[]): string {
  const taken = new Set(["self"]);
  const directory = [...hosts].sort((a, b) => a.hostId < b.hostId ? -1 : a.hostId > b.hostId ? 1 : 0);
  for (const entry of directory) {
    const slug = entry.label.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 48) || "mac";
    const base = /^[0-9]/.test(slug) ? `mac_${slug}` : slug;
    let name = base;
    for (let n = 2; taken.has(name); n++) name = `${base}_${n}`;
    taken.add(name);
    if (entry.hostId === host.hostId) return `${name}:${sessionId}`;
  }
  // Host UUIDs are also accepted fleet qualifiers; never guess a missing host's label.
  return `${host.hostId}:${sessionId}`;
}
