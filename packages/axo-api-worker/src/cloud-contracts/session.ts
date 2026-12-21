import type { ClientRecord } from "@axo/protocol";
import type { ForkHarnessUnavailable } from "@axo/protocol/v1";

export type HostCommandOutcome = { result: unknown } | { error: { code: number; message: string; data?: ForkHarnessUnavailable } };
export type SessionBinding = { accountId: string; hostId: string; sessionId: string };
export type SessionHead = { epoch: number; count: number; chain: string; heads: string[]; stored?: number };
export type ReadResult =
  | { kind: "records"; epoch: number | null; count: number; records: ClientRecord[]; older: number | null; header: string | null }
  | { kind: "reset"; epoch: number; keep: number };
