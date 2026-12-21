import assert from "node:assert/strict";
import test from "node:test";
import type { OpenAIGrant } from "@axo/apps";
import { BuiltinApps } from "../src/apps/builtin";
import { Keyring } from "../src/auth/keys";
import { FakeOpenAI } from "./fake-openai";
import { sqlStorage } from "./sql-storage";

const ACCOUNT = "ada@example.com";
const TIMEOUT = { timeout: 5000 };
type Row = { grant_sealed: string | null; grant_generation: number; last_error: string | null };

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}

function fixture() {
  const sql = sqlStorage();
  const keys = Keyring.legacy("test-cloud-reuse-secret-at-least-thirty-two-bytes");
  const accountId = crypto.randomUUID();
  const originalUnseal = keys.unseal.bind(keys);
  const openai = new FakeOpenAI();
  let now = Date.now();
  let refreshes = 0;
  let onRefresh: ((request: Request) => Promise<Response | undefined>) | undefined;
  const background: Promise<unknown>[] = [];
  const fetcher = (async (input, init) => {
    const request = new Request(input, init);
    if (new URL(request.url).pathname === "/oauth/token") {
      const form = new URLSearchParams(await request.clone().text());
      if (form.get("grant_type") === "refresh_token") {
        refreshes++;
        const intercepted = await onRefresh?.(request);
        if (intercepted) return intercepted;
      }
    }
    const answer = await openai.handle(request);
    assert.ok(answer, `Unexpected test endpoint ${request.url}`);
    return answer;
  }) as typeof fetch;
  const apps = new BuiltinApps({
    sql, keys, accountId, fetcher, now: () => now,
    waitUntil: (promise) => { background.push(promise); },
  });
  const row = () => sql.exec<Row>("SELECT grant_sealed, grant_generation, last_error FROM app_accounts WHERE app = 'chatgpt' AND account = ?", ACCOUNT).one();
  const seal = () => {
    const value = row().grant_sealed;
    assert.ok(value, "the account has a persisted grant");
    return value;
  };
  const persisted = async () => originalUnseal(`apps-grant\0${accountId}`, seal()) as Promise<OpenAIGrant>;
  const login = async (identity = "acct-original") => {
    const flow = await apps.startDevice("chatgpt");
    openai.approve(flow.userCode, ACCOUNT, identity);
    now += 5000;
    assert.deepEqual(await apps.pollDevice("chatgpt", flow.flow), { state: "done", account: ACCOUNT });
    return persisted();
  };
  const reconnect = async () => {
    assert.equal(await apps.disconnect("chatgpt", ACCOUNT), true);
    return login("acct-replacement");
  };
  return {
    sql, keys, apps, openai, row, seal, persisted, login, reconnect, background,
    tick: (ms: number) => { now += ms; },
    refreshes: () => refreshes,
    onRefresh: (handler: typeof onRefresh) => { onRefresh = handler; },
  };
}

/** Pause an actual unseal result, not the database; the other request can make progress. */
function holdUnseal(f: ReturnType<typeof fixture>, seal: string, occurrence = 1) {
  const entered = gate();
  const release = gate();
  const original = f.keys.unseal.bind(f.keys);
  let reads = 0;
  f.keys.unseal = async (...args) => {
    const value = await original(...args);
    if (args[1] === seal && ++reads === occurrence) {
      entered.open();
      await release.promise;
    }
    return value;
  };
  return { entered: entered.promise, release: release.open };
}

test("ChatGPT reuse reads the current persisted grant, normalizes its account, and handles missing accounts", TIMEOUT, async () => {
  const f = fixture();
  assert.equal(await f.apps.resolveChatGPT(ACCOUNT), null);
  const grant = await f.login();
  assert.deepEqual(await f.apps.resolveChatGPT(ACCOUNT.toUpperCase()), grant);
  assert.equal(f.refreshes(), 0);
});

test("concurrent reuse renews one exact revision once and returns its persisted rotating grant", TIMEOUT, async () => {
  const f = fixture();
  const original = await f.login();
  const oldSeal = f.row().grant_sealed;
  f.tick(3590_000);
  const grants = await Promise.all(Array.from({ length: 12 }, () => f.apps.resolveChatGPT(ACCOUNT)));
  const persisted = await f.persisted();
  assert.equal(f.refreshes(), 1);
  assert.notEqual(persisted.refreshToken, original.refreshToken);
  assert.notEqual(f.row().grant_sealed, oldSeal);
  assert.equal(f.row().grant_generation, 1, "a refresh changes the seal, not the account generation");
  for (const grant of grants) assert.deepEqual(grant, persisted);
});

for (const outcome of ["success", "refused", "unanswered"] as const) {
  test(`an old ${outcome} refresh cannot overwrite or clear a reconnected generation-one account`, TIMEOUT, async () => {
    const f = fixture();
    await f.login();
    f.tick(3590_000);
    const entered = gate();
    const release = gate();
    f.onRefresh(async (request) => {
      entered.open();
      await release.promise;
      if (outcome === "refused") return Response.json({ error: "invalid_grant" }, { status: 401 });
      if (outcome === "unanswered") throw new Error("test provider response lost");
      return f.openai.handle(request);
    });
    const oldResolve = f.apps.resolveChatGPT(ACCOUNT);
    await entered.promise;
    const replacement = await f.reconnect();
    const replacementRow = f.row();
    assert.equal(replacementRow.grant_generation, 1, "disconnect/reconnect reproduces the ABA generation");
    release.open();
    assert.equal(await oldResolve, null);
    assert.deepEqual(f.row(), replacementRow);
    assert.deepEqual(await f.apps.resolveChatGPT(ACCOUNT), replacement);
    assert.equal(f.row().last_error, null);
    await Promise.all(f.background);
  });
}

test("a replacement's due grant never joins the old seal's in-flight renewal", TIMEOUT, async () => {
  const f = fixture();
  await f.login();
  f.tick(3590_000);
  const entered = gate();
  const release = gate();
  f.onRefresh(async (request) => {
    if (f.refreshes() === 1) {
      entered.open();
      await release.promise;
    }
    return f.openai.handle(request);
  });
  const oldResolve = f.apps.resolveChatGPT(ACCOUNT);
  await entered.promise;
  // A newly connected short-lived grant is already within the refresh margin.
  f.openai.tokenLifetime = 30;
  const replacement = await f.reconnect();
  const newResolve = await f.apps.resolveChatGPT(ACCOUNT);
  assert.ok(newResolve);
  assert.equal(newResolve.chatgptAccountId, "acct-replacement");
  assert.notEqual(newResolve.refreshToken, replacement.refreshToken);
  assert.equal(f.refreshes(), 2, "the replacement owns a separate singleflight attempt");
  const replacementRow = f.row();
  release.open();
  assert.equal(await oldResolve, null);
  assert.deepEqual(f.row(), replacementRow);
});

test("a stale non-due unseal cannot return the old grant after reconnect", TIMEOUT, async () => {
  const f = fixture();
  await f.login();
  const held = holdUnseal(f, f.seal());
  const oldResolve = f.apps.resolveChatGPT(ACCOUNT);
  await held.entered;
  const replacement = await f.reconnect();
  held.release();
  assert.equal(await oldResolve, null);
  assert.deepEqual(await f.apps.resolveChatGPT(ACCOUNT), replacement);
  assert.equal(f.refreshes(), 0);
});

test("reuse rechecks the persisted seal after its final provenance unseal", TIMEOUT, async () => {
  const f = fixture();
  await f.login();
  // The first unseal is grant()'s expiry check; the second reads persisted provenance.
  const held = holdUnseal(f, f.seal(), 2);
  const oldResolve = f.apps.resolveChatGPT(ACCOUNT);
  await held.entered;
  const replacement = await f.reconnect();
  held.release();
  assert.equal(await oldResolve, null);
  assert.deepEqual(await f.apps.resolveChatGPT(ACCOUNT), replacement);
});

test("a late old-revision unseal cannot spend a refresh token that another reuse already rotated", TIMEOUT, async () => {
  const f = fixture();
  await f.login();
  f.tick(3590_000);
  const held = holdUnseal(f, f.seal());
  const slowResolve = f.apps.resolveChatGPT(ACCOUNT);
  await held.entered;
  const current = await f.apps.resolveChatGPT(ACCOUNT);
  assert.ok(current);
  const currentRow = f.row();
  held.release();
  assert.equal(await slowResolve, null);
  assert.equal(f.refreshes(), 1);
  assert.deepEqual(f.row(), currentRow);
  assert.deepEqual(await f.apps.resolveChatGPT(ACCOUNT), current);
});

for (const outcome of ["refused", "unanswered"] as const) {
  test(`a still-current ${outcome} rotating-token renewal still requires sign-in`, TIMEOUT, async () => {
    const f = fixture();
    await f.login();
    f.tick(3590_000);
    f.onRefresh(async () => {
      if (outcome === "unanswered") throw new Error("test provider response lost");
      return Response.json({ error: "invalid_grant" }, { status: 401 });
    });
    assert.equal(await f.apps.resolveChatGPT(ACCOUNT), null);
    assert.equal(f.row().grant_sealed, null);
    assert.equal(f.apps.accounts("chatgpt")[0]?.state, "needsSignIn");
    assert.ok(f.row().last_error);
  });
}
