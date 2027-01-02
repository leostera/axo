import { register } from "tsx/esm/api";
register();
const { Keyring } = await import("../../packages/axo-api-worker/src/auth/keys.ts");
const { ModelTokenStore, createModelTokenTables, newModelToken, formatModelToken, parseModelToken, modelTokenDigest, modelTokenDigests } = await import("../../packages/axo-api-worker/src/auth/model-tokens.ts");
const { sqlStorage } = await import("../../packages/axo-api-worker/tests/sql-storage.ts");

const ACCOUNT = "0b8f4e2a-7c1d-4e6b-9a3f-5d2c8e1b7a49";
const SECRET = "model-tokens-dst-secret-at-least-thirty-two-bytes";
const ROTATED_SECRET = "model-tokens-dst-rotated-secret-at-least-thirty-two-bytes";

function makeStorage() {
  const sql = sqlStorage();
  return { sql, transactionSync: (fn) => fn() };
}

export async function run(ctx) {
  const keys = Keyring.parse({ SESSION_SECRET: SECRET });
  const rotated = Keyring.parse({
    SESSION_SECRET: SECRET,
    SECRET_KEYS: JSON.stringify({ current: { id: 1, secret: ROTATED_SECRET }, previous: { id: 0 } }),
  });
  const storage = makeStorage();
  createModelTokenTables(storage.sql);
  const store = new ModelTokenStore(storage);
  const tokens = new Map();
  const activeIds = [];
  const revokedIds = [];
  let now = 1_000;

  const observe = async () => {
    const listed = store.list();
    const rawText = JSON.stringify(listed);
    const listLeaked = [...tokens.values()].some((raw) => rawText.includes(raw));
    let rotatedValid = true;
    const probe = newModelToken(ACCOUNT);
    if (activeIds.length > 0) {
      const parsed = parseModelToken(tokens.get(activeIds[0]));
      const digests = await modelTokenDigests(rotated, parsed);
      rotatedValid = store.verify(digests).status === "ok";
    } else {
      const digests = await modelTokenDigests(rotated, probe);
      const oldDigest = await modelTokenDigest(keys, probe);
      rotatedValid = digests.length === 2 && digests.includes(oldDigest);
    }
    const formatted = formatModelToken(probe);
    const reparsed = parseModelToken(formatted);
    const formatValid = formatted.startsWith(probe.prefix) && reparsed?.accountId === ACCOUNT && reparsed?.prefix === probe.prefix;
    return {
      active: activeIds.length,
      revoked: revokedIds.length,
      lastOutcome: "None",
      parseRoundTrip: reparsed?.secret === probe.secret,
      listLeaked,
      formatValid,
      rotatedValid,
    };
  };

  let state = await observe();
  ctx.init(state);

  const actions = ["create", "verify", "revoke", "verify_revoked", "parse_invalid", "list"];
  let stepIndex = 0;
  for (let i = 0; i < ctx.steps; i++) {
    let action = actions[stepIndex % actions.length];
    stepIndex++;
    if (action === "create" && (activeIds.length >= 2 || revokedIds.length >= 2)) action = "list";
    if (action === "verify" && activeIds.length === 0) action = "parse_invalid";
    if (action === "revoke" && (activeIds.length === 0 || revokedIds.length >= 2)) action = "parse_invalid";
    if (action === "verify_revoked" && revokedIds.length === 0) action = "list";

    let lastOutcome = "None";
    if (action === "create") {
      now += 1;
      const token = newModelToken(ACCOUNT);
      const digest = await modelTokenDigest(keys, token);
      const outcome = store.create({ name: `token-${activeIds.length}`, prefix: token.prefix, digest, now });
      if (outcome.status === "created") {
        tokens.set(outcome.token.id, formatModelToken(token));
        activeIds.push(outcome.token.id);
        lastOutcome = "Ok";
      } else {
        lastOutcome = "Invalid";
      }
    } else if (action === "revoke") {
      now += 1;
      const id = activeIds.pop();
      const ok = store.revoke(id, now);
      if (ok) {
        revokedIds.push(id);
        lastOutcome = "Ok";
      } else {
        lastOutcome = "Invalid";
      }
    } else if (action === "verify") {
      const parsed = parseModelToken(tokens.get(activeIds[0]));
      const digests = await modelTokenDigests(keys, parsed);
      lastOutcome = store.verify(digests).status === "ok" ? "Ok" : "Unauthorized";
    } else if (action === "verify_revoked") {
      const parsed = parseModelToken(tokens.get(revokedIds[0]));
      const digests = await modelTokenDigests(keys, parsed);
      lastOutcome = store.verify(digests).status === "ok" ? "Ok" : "Unauthorized";
    } else if (action === "parse_invalid") {
      lastOutcome = parseModelToken("axo_mp_not-a-token") === null ? "Invalid" : "Ok";
    } else if (action === "list") {
      lastOutcome = "None";
    }
    state = await observe();
    state.lastOutcome = lastOutcome;
    ctx.step(action, state);
  }
}
