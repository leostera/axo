/**
 * Lossless RFD0104 Phase 3 SQLite retirement for legacy Axo Apps tables in `AxoAccountManager`.
 *
 * Guarantees:
 * 1. If `app_accounts` exists on a dormant account waking up for the first time since Phase 2A,
 *    `CloudProviders.migrateChatGPTApps()` runs BEFORE `DROP TABLE IF EXISTS app_accounts` so live
 *    `apps.chatgpt` grants are migrated losslessly into `cloud_provider_accounts`.
 * 2. If unsealing keys are unavailable while `app_accounts` still holds any sealed `chatgpt` grant,
 *    `app_accounts` is kept intact until migration can run.
 * 3. Audit tables (`connection_calls`, `call_chain`, `call_chain_anchor`) are NEVER dropped.
 */

export const LEGACY_APP_TABLES = [
  "app_accounts",
  "app_grants",
  "app_device_flows",
  "app_mac_sign_ins",
  "app_flows",
  "app_clients",
  "app_phone_flows",
  "app_link_flows",
  "app_migrations",
  "third_party_connections",
  "connection_flows",
] as const;

export type LegacyAppTable = (typeof LEGACY_APP_TABLES)[number];

export type LegacyAppsRetirementResult = {
  migrated: boolean;
  dropped: LegacyAppTable[];
  deferredAppAccounts: boolean;
};

const LEGACY_TABLE_SQL_LIST = LEGACY_APP_TABLES.map((name) => `'${name}'`).join(", ");

export async function retireLegacyAppTables(options: {
  sql: SqlStorage;
  migrateChatGPTApps?: (() => Promise<unknown>) | null;
  transaction?: <T>(work: () => T) => T;
}): Promise<LegacyAppsRetirementResult> {
  const { sql, migrateChatGPTApps, transaction } = options;
  const existing = new Set(
    sql.exec<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${LEGACY_TABLE_SQL_LIST})`,
    ).toArray().map((row) => row.name),
  );
  if (existing.size === 0) {
    return { migrated: false, dropped: [], deferredAppAccounts: false };
  }

  let migrated = false;
  let deferredAppAccounts = false;

  if (existing.has("app_accounts")) {
    if (migrateChatGPTApps) {
      await migrateChatGPTApps();
      migrated = true;
    } else {
      const hasChatGPTGrant = sql.exec<{ present: number }>(
        "SELECT 1 AS present FROM app_accounts WHERE app = 'chatgpt' AND grant_sealed IS NOT NULL LIMIT 1",
      ).toArray().length > 0;
      if (hasChatGPTGrant) {
        deferredAppAccounts = true;
      }
    }
  }

  const toDrop = LEGACY_APP_TABLES.filter(
    (table) => existing.has(table) && !(deferredAppAccounts && table === "app_accounts"),
  );
  const runDrops = () => {
    for (const table of toDrop) {
      sql.exec(`DROP TABLE IF EXISTS ${table}`);
    }
  };
  if (transaction) {
    transaction(runDrops);
  } else {
    runDrops();
  }

  return { migrated, dropped: toDrop, deferredAppAccounts };
}
