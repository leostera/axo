import { uuid } from "@axo/protocol";

/** Shared identity only: importing it must not load the HostDO runtime. */
export function hostDOName(accountId: string, hostId: string): string {
  return `${uuid.parse(accountId)}:${uuid.parse(hostId)}`;
}
