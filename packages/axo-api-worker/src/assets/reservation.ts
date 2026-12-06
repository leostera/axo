import type { Asset, AssetType } from "@axo/protocol";

export type Reservation =
  | { answer: "reserved"; version: number }
  | { answer: "exists"; asset: Asset }
  | { answer: "busy" }
  | { answer: "quota" };

export type Commit = { ok: true; asset: Asset } | { ok: false };
export type Removal = "deleted" | "notFound" | "conflict" | "busy";

export type ReserveInput = { hash: string; size: number; type: AssetType; name: string; createdBy: string };
