import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MODEL_TOKEN_PREFIX,
  createModelTokenRequestSchema,
  createModelTokenResponseSchema,
  listModelTokensResponseSchema,
  modelTokenPrefixSchema,
  revokeModelTokenResponseSchema,
} from "../src/index.ts";

test("model token schemas validate valid payloads and reject unsafe inputs", () => {
  assert.equal(MODEL_TOKEN_PREFIX, "axo_mp_");
  assert.deepEqual(createModelTokenRequestSchema.parse({ name: "  Pi on MacBook  " }), { name: "Pi on MacBook" });
  assert.equal(createModelTokenRequestSchema.safeParse({ name: "" }).success, false);
  assert.equal(createModelTokenRequestSchema.safeParse({ name: "bad\nname" }).success, false);
  assert.equal(createModelTokenRequestSchema.safeParse({ name: "ok", extra: true }).success, false);

  assert.equal(modelTokenPrefixSchema.safeParse("axo_mp_0123abcd").success, true);
  assert.equal(modelTokenPrefixSchema.safeParse("axo_mp_XYZ").success, false);
  assert.equal(modelTokenPrefixSchema.safeParse("sk_live_0123abcd").success, false);

  const id = "0b8f4e2a-7c1d-4e6b-9a3f-5d2c8e1b7a49";
  const createdAt = "2026-12-25T12:00:00.000Z";
  assert.equal(
    createModelTokenResponseSchema.safeParse({
      id,
      name: "Pi CLI",
      token: "axo_mp_0123abcd.0b8f4e2a7c1d4e6b9a3f5d2c8e1b7a49.secret",
      prefix: "axo_mp_0123abcd",
      createdAt,
    }).success,
    true,
  );
  assert.equal(
    listModelTokensResponseSchema.safeParse({
      tokens: [{ id, name: "Pi CLI", prefix: "axo_mp_0123abcd", createdAt, lastUsedAt: null }],
    }).success,
    true,
  );
  // Metadata list never accepts raw token or digest fields.
  assert.equal(
    listModelTokensResponseSchema.safeParse({
      tokens: [{ id, name: "Pi CLI", prefix: "axo_mp_0123abcd", createdAt, lastUsedAt: null, token: "secret" }],
    }).success,
    false,
  );
  assert.equal(revokeModelTokenResponseSchema.safeParse({ ok: true, id }).success, true);
});
