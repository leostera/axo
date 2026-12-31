import { z } from "zod";
import { uuid } from "./identity.ts";

/** Public token prefix for scoped Axo Cloud model gateway API keys. */
export const MODEL_TOKEN_PREFIX = "axo_mp_";

export const MODEL_TOKEN_LIMITS = {
  maxActivePerAccount: 64,
  maxNameChars: 128,
} as const;

export const modelTokenNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(MODEL_TOKEN_LIMITS.maxNameChars)
  .regex(/^[^\u0000-\u001f\u007f]+$/);

export const modelTokenPrefixSchema = z
  .string()
  .regex(/^axo_mp_[0-9a-f]{8}$/);

export const createModelTokenRequestSchema = z
  .object({
    name: modelTokenNameSchema,
  })
  .strict();
export type CreateModelTokenRequest = z.infer<typeof createModelTokenRequestSchema>;

export const modelTokenMetadataSchema = z
  .object({
    id: uuid,
    name: modelTokenNameSchema,
    prefix: modelTokenPrefixSchema,
    createdAt: z.iso.datetime(),
    lastUsedAt: z.iso.datetime().nullable(),
  })
  .strict();
export type ModelTokenMetadata = z.infer<typeof modelTokenMetadataSchema>;

export const createModelTokenResponseSchema = z
  .object({
    id: uuid,
    name: modelTokenNameSchema,
    token: z.string().min(1).max(256),
    prefix: modelTokenPrefixSchema,
    createdAt: z.iso.datetime(),
  })
  .strict();
export type CreateModelTokenResponse = z.infer<typeof createModelTokenResponseSchema>;

export const listModelTokensResponseSchema = z
  .object({
    tokens: z.array(modelTokenMetadataSchema),
  })
  .strict();
export type ListModelTokensResponse = z.infer<typeof listModelTokensResponseSchema>;

export const revokeModelTokenResponseSchema = z
  .object({
    ok: z.literal(true),
    id: uuid,
  })
  .strict();
export type RevokeModelTokenResponse = z.infer<typeof revokeModelTokenResponseSchema>;
