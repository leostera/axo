import { z } from "zod";
import { MODEL_TOKEN_LIMITS, MODEL_TOKEN_PREFIX, type ModelTokenMetadata } from "@axo/protocol";
import { fromBase64Url, randomToken } from "./crypto";
import type { Keyring } from "./keys";

const SECRET_BYTES = 32;
const PUBLIC_TAG_BYTES = 4;
const PUBLIC_TAG_RE = /^[0-9a-f]{8}$/;
const ACCOUNT_HEX_RE = /^[0-9a-f]{32}$/;

/**
 * A scoped Axo Cloud model gateway token:
 * `axo_mp_<publicTag8>.<accountIdHex32>.<secret43>`
 *
 * - `prefix` (`axo_mp_<publicTag8>`) identifies the token in UI/logs without revealing any bits
 *   of the 256-bit secret.
 * - `accountIdHex32` routes directly to the owning Account DO without a global lookup table.
 * - Only a keyed HMAC hash (`Keyring` purpose `"model-token"`) is stored in SQLite.
 */
export type ParsedModelToken = {
  readonly accountId: string;
  readonly publicTag: string;
  readonly prefix: string;
  readonly secret: string;
};

export type ModelTokenAuditUsage = {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
};

export type ModelGatewayAuditEntry = {
  requestId: string;
  operation: "chat_completions" | "models_list";
  tokenId: string;
  tokenPrefix: string;
  requestedModel?: string;
  resolvedProvider?: string;
  resolvedModel?: string;
  stream?: boolean;
  httpStatus: number;
  outcome: "ok" | "error";
  error: string | null;
  startedAt: number;
  finishedAt: number;
  usage?: ModelTokenAuditUsage;
};

export type ModelTokenCreateOutcome =
  | { status: "created"; token: ModelTokenMetadata }
  | { status: "limited" };

export type ModelTokenVerifyOutcome =
  | { status: "ok"; tokenId: string; prefix: string; name: string }
  | { status: "unauthorized" };

function randomHex(byteLength: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function uuidToHex32(accountId: string): string {
  return accountId.toLowerCase().replaceAll("-", "");
}

function hex32ToUuid(hex: string): string {
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function newModelToken(accountId: string): ParsedModelToken {
  const normalizedAccountId = z.uuid().parse(accountId).toLowerCase();
  const publicTag = randomHex(PUBLIC_TAG_BYTES);
  return {
    accountId: normalizedAccountId,
    publicTag,
    prefix: `${MODEL_TOKEN_PREFIX}${publicTag}`,
    secret: randomToken(SECRET_BYTES),
  };
}

export function formatModelToken(token: ParsedModelToken): string {
  return `${token.prefix}.${uuidToHex32(token.accountId)}.${token.secret}`;
}

export function parseModelToken(text: string): ParsedModelToken | null {
  if (!text.startsWith(MODEL_TOKEN_PREFIX)) return null;
  const parts = text.split(".");
  if (parts.length !== 3) return null;
  const [prefix, accountHex, secret] = parts;
  if (!prefix || !accountHex || !secret) return null;
  const publicTag = prefix.slice(MODEL_TOKEN_PREFIX.length);
  if (!PUBLIC_TAG_RE.test(publicTag) || !ACCOUNT_HEX_RE.test(accountHex)) return null;
  const accountId = hex32ToUuid(accountHex);
  if (!z.uuid().safeParse(accountId).success) return null;
  try {
    if (fromBase64Url(secret).byteLength !== SECRET_BYTES) return null;
  } catch {
    return null;
  }
  return { accountId, publicTag, prefix, secret };
}

export function modelTokenDigest(keys: Keyring, token: ParsedModelToken): Promise<string> {
  return keys.hash("model-token", `${token.accountId}\0${token.publicTag}\0${token.secret}`);
}

export function modelTokenDigests(keys: Keyring, token: ParsedModelToken): Promise<string[]> {
  return keys.hashes("model-token", `${token.accountId}\0${token.publicTag}\0${token.secret}`);
}

type ModelTokenRow = {
  id: string;
  name: string;
  prefix: string;
  digest: string;
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
};

type ModelTokenListRow = Omit<ModelTokenRow, "digest" | "revoked_at">;

export function createModelTokenTables(sql: SqlStorage): void {
  sql.exec(`CREATE TABLE IF NOT EXISTS model_tokens (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    prefix TEXT NOT NULL,
    digest TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER,
    revoked_at INTEGER
  )`);
  sql.exec("CREATE INDEX IF NOT EXISTS model_tokens_active ON model_tokens (revoked_at, created_at)");
  // Legacy limiter tables retained (empty and unused) so a rollback to the previous Worker
  // version does not fail on a newly created Account DO. The gateway normal path never reads
  // or writes them.
  sql.exec(`CREATE TABLE IF NOT EXISTS model_token_rate_hits (
    token_id TEXT NOT NULL,
    hit_at INTEGER NOT NULL
  )`);
  sql.exec("CREATE INDEX IF NOT EXISTS model_token_rate_hits_lookup ON model_token_rate_hits (token_id, hit_at)");
  sql.exec(`CREATE TABLE IF NOT EXISTS model_token_leases (
    request_id TEXT PRIMARY KEY,
    token_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  )`);
  sql.exec("CREATE INDEX IF NOT EXISTS model_token_leases_token ON model_token_leases (token_id, expires_at)");
}

export class ModelTokenStore {
  constructor(private readonly storage: DurableObjectStorage) {}

  private get sql(): SqlStorage {
    return this.storage.sql;
  }

  create(input: { name: string; prefix: string; digest: string; now: number }): ModelTokenCreateOutcome {
    return this.storage.transactionSync(() => {
      const active = this.sql.exec<{ count: number }>(
        "SELECT COUNT(*) AS count FROM model_tokens WHERE revoked_at IS NULL",
      ).one().count;
      if (active >= MODEL_TOKEN_LIMITS.maxActivePerAccount) {
        return { status: "limited" } as const;
      }
      const id = crypto.randomUUID();
      this.sql.exec(
        `INSERT INTO model_tokens (id, name, prefix, digest, created_at, last_used_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, NULL, NULL)`,
        id,
        input.name,
        input.prefix,
        input.digest,
        input.now,
      );
      return {
        status: "created",
        token: {
          id,
          name: input.name,
          prefix: input.prefix,
          createdAt: new Date(input.now).toISOString(),
          lastUsedAt: null,
        },
      } as const;
    });
  }

  list(): ModelTokenMetadata[] {
    const rows = this.sql.exec<ModelTokenListRow>(
      "SELECT id, name, prefix, created_at, last_used_at FROM model_tokens WHERE revoked_at IS NULL ORDER BY created_at DESC, id ASC",
    ).toArray();
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      prefix: row.prefix,
      createdAt: new Date(row.created_at).toISOString(),
      lastUsedAt: row.last_used_at === null ? null : new Date(row.last_used_at).toISOString(),
    }));
  }

  revoke(id: string, now: number): boolean {
    return this.storage.transactionSync(() => {
      const changed = this.sql.exec(
        "UPDATE model_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
        now,
        id,
      ).rowsWritten;
      return changed > 0;
    });
  }

  /** Read-only token authentication: no rate/concurrency counters are touched. */
  verify(digests: string[]): ModelTokenVerifyOutcome {
    const row = this.lookupActive(digests);
    if (!row) return { status: "unauthorized" };
    return { status: "ok", tokenId: row.id, prefix: row.prefix, name: row.name };
  }

  touchLastUsed(id: string, now: number): void {
    this.sql.exec("UPDATE model_tokens SET last_used_at = ? WHERE id = ? AND revoked_at IS NULL", now, id);
  }

  private lookupActive(digests: string[]): ModelTokenRow | undefined {
    for (const digest of digests.slice(0, 2)) {
      const row = this.sql.exec<ModelTokenRow>(
        "SELECT id, name, prefix, digest, created_at, last_used_at, revoked_at FROM model_tokens WHERE digest = ? AND revoked_at IS NULL",
        digest,
      ).toArray()[0];
      if (row) return row;
    }
    return undefined;
  }
}
