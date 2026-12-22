import assert from "node:assert/strict";
import { test } from "node:test";
import type { OpenAIGrant } from "@axo/apps";
import { CallLog } from "../src/audit/call-log";
import { Keyring } from "../src/auth/keys";
import { LEGACY_APP_TABLES, retireLegacyAppTables } from "../src/auth/retire-legacy-apps";
import { CloudProviders } from "../src/cloud-providers";
import { sqlStorage } from "./sql-storage";

test("CallLog maintains a tamper-evident hash chain across start/finish and detects edits or deletions", async () => {
  const sql = sqlStorage();
  const keys = Keyring.legacy("test-call-log-secret-at-least-thirty-two-bytes");
  const accountId = crypto.randomUUID();
  const log = new CallLog(sql, keys, accountId);

  const now = Date.now();
  await log.start({ callId: "c1", sessionId: "s1", hostId: "h1", service: "mcpfs:linear", tool: "list_issues", targetHostId: null, input: { team: "ENG" } }, now);
  await log.finish("c1", "ok", null, now + 40);
  await log.start({ callId: "c2", sessionId: "s1", hostId: "h1", service: "assets", tool: "list", targetHostId: null, input: {} }, now + 100);
  await log.finish("c2", "error", "boom", now + 120);

  const clean = await log.verify();
  assert.equal(clean.verified, true, clean.reason ?? "");
  assert.equal(clean.events, 4);
  assert.match(clean.head!, /^[0-9a-f]{64}$/);

  const records = await log.read(10);
  assert.equal(records.length, 2);
  assert.equal(records[0]!.callId, "c2");
  assert.equal(records[1]!.callId, "c1");

  // Tampering with connection_calls outcome breaks verification.
  sql.exec("UPDATE connection_calls SET outcome = 'ok', error = NULL WHERE call_id = 'c2'");
  const badOutcome = await log.verify();
  assert.equal(badOutcome.verified, false);
  assert.match(badOutcome.reason ?? "", /outcome was changed/);

  // Restoring it verifies again.
  sql.exec("UPDATE connection_calls SET outcome = 'error', error = 'boom' WHERE call_id = 'c2'");
  assert.equal((await log.verify()).verified, true);

  // Tampering with a chain event body breaks hash verification.
  sql.exec("UPDATE call_chain SET body = replace(body, 'list_issues', 'delete_issue') WHERE seq = 1");
  const badBody = await log.verify();
  assert.equal(badBody.verified, false);
  assert.equal(badBody.reason, "its contents were changed");

  // Deleting an event breaks sequence verification.
  sql.exec("DELETE FROM call_chain WHERE seq = 2");
  const missing = await log.verify();
  assert.equal(missing.verified, false);
});

test("CallLog pruning past 30 days keeps an anchor hash so the remaining chain still verifies", async () => {
  const sql = sqlStorage();
  const keys = Keyring.legacy("test-call-log-anchor-secret-at-least-thirty-two");
  const accountId = crypto.randomUUID();
  const log = new CallLog(sql, keys, accountId);

  const day = 24 * 60 * 60 * 1000;
  const oldAt = Date.now() - 31 * day;
  await log.start({ callId: "old-1", sessionId: "s1", hostId: "h1", service: "mcpfs", tool: "ping", targetHostId: null, input: {} }, oldAt);
  await log.finish("old-1", "ok", null, oldAt + 10);

  const freshAt = Date.now();
  await log.start({ callId: "new-1", sessionId: "s1", hostId: "h1", service: "mcpfs", tool: "ping", targetHostId: null, input: {} }, freshAt);
  await log.finish("new-1", "ok", null, freshAt + 10);

  const check = await log.verify();
  assert.equal(check.verified, true, check.reason ?? "");
  assert.equal(check.events, 2);
  const anchor = sql.exec<{ seq: number; hash: string }>("SELECT seq, hash FROM call_chain_anchor WHERE id = 1").toArray();
  assert.equal(anchor.length, 1);
});

test("retireLegacyAppTables migrates dormant apps.chatgpt grants BEFORE dropping all 11 legacy tables and preserves CallLog", async () => {
  const sql = sqlStorage();
  const keys = Keyring.legacy("test-phase3-retire-secret-at-least-thirty-two");
  const accountId = crypto.randomUUID();

  // Seed audit log (must NEVER be dropped).
  const log = new CallLog(sql, keys, accountId);
  await log.start({ callId: "audit-1", sessionId: "s1", hostId: "h1", service: "notify", tool: "send", targetHostId: null, input: { idempotencyKey: "k1" } });
  await log.finish("audit-1", "ok", null);

  // Seed all 11 legacy Axo Apps tables (simulating a dormant account that never woke up during Phase 2A).
  sql.exec(`CREATE TABLE app_accounts (
    app TEXT NOT NULL, account TEXT NOT NULL, grant_sealed TEXT, grant_generation INTEGER NOT NULL DEFAULT 1,
    last_error TEXT, created_at REAL NOT NULL, PRIMARY KEY (app, account))`);
  for (const table of LEGACY_APP_TABLES.filter((t) => t !== "app_accounts")) {
    sql.exec(`CREATE TABLE ${table} (id TEXT PRIMARY KEY)`);
  }
  const grant: OpenAIGrant = {
    kind: "openai",
    accessToken: "access-dormant",
    refreshToken: "refresh-dormant",
    expiresAt: Date.now() + 3600_000,
    email: "dormant@example.com",
    chatgptAccountId: "acct-dormant",
    plan: "pro",
  };
  const sealed = await keys.seal(`apps-grant\0${accountId}`, grant);
  sql.exec(
    "INSERT INTO app_accounts (app, account, grant_sealed, grant_generation, last_error, created_at) VALUES ('chatgpt', ?, ?, 1, NULL, ?)",
    "dormant@example.com", sealed, Date.now(),
  );

  // Safety check: if unsealing keys / migration callback are unavailable while a chatgpt grant exists,
  // app_accounts MUST NOT be dropped yet.
  const deferred = await retireLegacyAppTables({ sql, migrateChatGPTApps: null });
  assert.equal(deferred.deferredAppAccounts, true);
  assert.equal(deferred.migrated, false);
  const stillHasAppAccounts = sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'app_accounts'").toArray().length === 1;
  assert.equal(stillHasAppAccounts, true, "app_accounts is preserved when keys are unavailable");

  // Now run with CloudProviders.migrateChatGPTApps() available (normal wakeup).
  const providers = new CloudProviders({
    sql,
    keys,
    accountId,
    fetcher: fetch,
    waitUntil: () => undefined,
  });
  const retired = await retireLegacyAppTables({
    sql,
    migrateChatGPTApps: () => providers.migrateChatGPTApps(),
  });
  assert.equal(retired.migrated, true);
  assert.equal(retired.deferredAppAccounts, false);
  assert.deepEqual(retired.dropped, ["app_accounts"]);

  // All 11 legacy tables are completely gone.
  const remainingLegacy = sql.exec<{ name: string }>(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${LEGACY_APP_TABLES.map((t) => `'${t}'`).join(", ")})`,
  ).toArray();
  assert.deepEqual(remainingLegacy, []);

  // The dormant ChatGPT grant migrated losslessly into cloud_provider_accounts and resolves cleanly!
  const resolved = await providers.resolve("openai");
  assert.ok(resolved);
  assert.equal(resolved.credential.kind, "openai");
  assert.equal(resolved.credential.accessToken, "access-dormant");
  assert.equal(resolved.credential.email, "dormant@example.com");
  assert.equal(resolved.credential.chatgptAccountId, "acct-dormant");

  // CallLog tables (`connection_calls`, `call_chain`, `call_chain_anchor`) are 100% preserved and intact!
  const auditTables = sql.exec<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('connection_calls', 'call_chain', 'call_chain_anchor') ORDER BY name",
  ).toArray().map((r) => r.name);
  assert.deepEqual(auditTables, ["call_chain", "call_chain_anchor", "connection_calls"]);
  assert.equal((await log.verify()).verified, true);
  assert.equal((await log.read(10)).length, 1);

  // Subsequent wakeup is a zero-work no-op.
  let calledAgain = false;
  const second = await retireLegacyAppTables({
    sql,
    migrateChatGPTApps: async () => { calledAgain = true; },
  });
  assert.equal(calledAgain, false);
  assert.deepEqual(second, { migrated: false, dropped: [], deferredAppAccounts: false });
});
