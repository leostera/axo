import { uuid } from "@axo/protocol";

export const CLOUD_HOST_LABEL = "Axo Cloud";
export const CLOUD_HOST_KIND = "cloud";
export const CLOUD_PROVIDER_REQUIRED = -32010;
export const CLOUD_PROVIDER_SETUP = "Connect a cloud provider in Settings → Providers to use Axo Cloud.";

/** Account-scoped UUIDv8: a domain-separated SHA-256 identity, never a credential. */
export async function cloudHostId(accountId: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256",
    new TextEncoder().encode(`axo/cloud-host/v1\0${uuid.parse(accountId)}`)));
  digest[6] = (digest[6]! & 0x0f) | 0x80;
  digest[8] = (digest[8]! & 0x3f) | 0x80;
  const hex = [...digest.slice(0, 16)].map(byte => byte.toString(16).padStart(2, "0")).join("");
  return uuid.parse(`${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`);
}
