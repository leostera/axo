import { z } from "zod";

/** Account-owned cloud credentials. Public values deliberately contain no secrets. */
export const cloudProviderIdSchema = z.enum(["openai", "anthropic", "xai", "google", "cloudflare"]);
export type CloudProviderId = z.infer<typeof cloudProviderIdSchema>;
export const cloudflareAccountIdSchema = z.string().trim().regex(/^[a-f0-9]{32}$/i).transform(v => v.toLowerCase());
export const cloudflareGatewayIdSchema = z.string().trim().min(1).max(64).regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/);
export const cloudThinkingSchema = z.enum(["off", "minimal", "low", "medium", "high", "xhigh"]);
export const defaultCloudModelSchema = z.object({
  provider: cloudProviderIdSchema,
  model: z.string().trim().min(1).max(256).regex(/^[\w./:@+-]+$/),
  thinking: cloudThinkingSchema.optional(),
}).strict();
export type DefaultCloudModel = z.infer<typeof defaultCloudModelSchema>;

const cloudModelIdSchema = defaultCloudModelSchema.shape.model;
const cloudAccountLabelSchema = z.string().trim().min(1).max(128).regex(/^[^\u0000-\u001f\u007f]+$/);
export const cloudAccountDefaultModelSchema = defaultCloudModelSchema.omit({ provider: true });
export const cloudProviderTargetSchema = defaultCloudModelSchema.extend({ accountId: z.uuid() });
export type CloudProviderTarget = z.infer<typeof cloudProviderTargetSchema>;
export const cloudDefaultSelectionSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("auto") }).strict(),
  cloudProviderTargetSchema.extend({ mode: z.literal("pinned") }),
]);
export type CloudDefaultSelection = z.infer<typeof cloudDefaultSelectionSchema>;
export const cloudFallbackPolicySchema = z.object({
  enabled: z.boolean(),
  thinking: cloudThinkingSchema.optional(),
  primary: cloudProviderTargetSchema.nullable(),
  fallbacks: z.array(cloudProviderTargetSchema).max(64),
  cooldownMs: z.number().int().min(1000).max(86_400_000).optional(),
}).strict().superRefine((policy, context) => {
  const seen = new Set<string>();
  const targets = [...(policy.primary ? [policy.primary] : []), ...policy.fallbacks];
  for (const target of targets) {
    const key = cloudProviderTargetKey(target);
    if (seen.has(key)) context.addIssue({ code: "custom", message: "Fallback targets must be unique", path: ["fallbacks"] });
    seen.add(key);
  }
});
export type CloudFallbackPolicy = z.infer<typeof cloudFallbackPolicySchema>;
export const cloudProviderCooldownSchema = z.object({
  targetKey: z.string().min(1).max(512), reason: z.string().min(1).max(256),
  statusCode: z.number().int().min(100).max(599).optional(),
  failedAt: z.number().nonnegative(), expiresAt: z.number().nonnegative(),
}).strict();
export type CloudProviderCooldown = z.infer<typeof cloudProviderCooldownSchema>;
export const cloudProviderAccountSchema = z.object({
  accountId: z.uuid(), provider: cloudProviderIdSchema, label: cloudAccountLabelSchema,
  connected: z.boolean(), authKind: z.enum(["deviceCode", "oauthCode", "apiKey", "appOAuth"]),
  keyHint: z.string().optional(), baseUrl: z.url().optional(),
  defaultModel: cloudAccountDefaultModelSchema.nullable(),
  generation: z.number().int().nonnegative(), createdAt: z.number().nonnegative(), updatedAt: z.number().nonnegative(),
  models: z.array(z.object({ id: z.string(), label: z.string() }).strict()),
  expiresAt: z.number().optional(),
}).strict();
export type CloudProviderAccount = z.infer<typeof cloudProviderAccountSchema>;

/** Stable persistence key: thinking is a request preference, not a distinct failure domain. */
export function cloudProviderTargetKey(target: CloudProviderTarget): string {
  return `${target.provider}:${target.accountId}:${target.model}`;
}

export const cloudProviderSchema = z.object({
  accounts: z.array(cloudProviderAccountSchema).default([]),
  id: cloudProviderIdSchema,
  label: z.string(),
  connected: z.boolean(),
  authKind: z.enum(["deviceCode", "oauthCode", "apiKey", "appOAuth"]).optional(),
  accountLabel: z.string().optional(),
  keyHint: z.string().optional(),
  expiresAt: z.number().optional(),
  baseUrl: z.url().optional(),
  updatedAt: z.number().optional(),
  supportsDeviceLogin: z.boolean(),
  supportsOAuthCodeLogin: z.boolean(),
  supportsApiKey: z.boolean(),
  models: z.array(z.object({ id: z.string(), label: z.string() }).strict()),
}).strict();
export const cloudProvidersSnapshotSchema = z.object({
  providers: z.array(cloudProviderSchema),
  defaultModel: defaultCloudModelSchema.nullable(),
  defaultSelection: cloudDefaultSelectionSchema.nullable().default(null),
  fallbackPolicy: cloudFallbackPolicySchema.default({ enabled: false, primary: null, fallbacks: [] }),
  cooldowns: z.array(cloudProviderCooldownSchema).default([]),
}).strict();
export type CloudProvider = z.infer<typeof cloudProviderSchema>;
export type CloudProvidersSnapshot = z.infer<typeof cloudProvidersSnapshotSchema>;

export const cloudProviderLoginSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("deviceCode"), flowId: z.uuid(), userCode: z.string(), verificationUrl: z.url({ protocol: /^https$/ }), expiresAt: z.number(), intervalMs: z.number().positive() }).strict(),
  z.object({ kind: z.literal("oauthCode"), flowId: z.uuid(), authorizeUrl: z.url({ protocol: /^https$/ }), expiresAt: z.number() }).strict(),
]);
export type CloudProviderLogin = z.infer<typeof cloudProviderLoginSchema>;
export const cloudProviderPollSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending"), intervalMs: z.number().positive() }).strict(),
  z.object({ status: z.literal("connected"), accountId: z.uuid().optional() }).strict(),
]);
export type CloudProviderPoll = z.infer<typeof cloudProviderPollSchema>;

/** GET reads the snapshot; POST accepts exactly one of these owner-only operations. */
export const cloudProviderRequestSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("get") }).strict(),
  z.object({ op: z.literal("startLogin"), provider: cloudProviderIdSchema, label: cloudAccountLabelSchema.optional() }).strict(),
  z.object({ op: z.literal("pollLogin"), provider: cloudProviderIdSchema, flowId: z.uuid() }).strict(),
  z.object({ op: z.literal("completeLogin"), provider: cloudProviderIdSchema, flowId: z.uuid(), code: z.string().trim().min(1).max(8192) }).strict(),
  z.object({
    op: z.literal("connectApiKey"),
    provider: cloudProviderIdSchema,
    apiKey: z.string().trim().min(1).max(8192).regex(/^\S+$/),
    label: cloudAccountLabelSchema.optional(),
    cloudflareAccountId: cloudflareAccountIdSchema.optional(),
    cloudflareGatewayId: cloudflareGatewayIdSchema.optional(),
  }).strict(),
  // Missing accountId is a temporary adapter for old deployed clients; the store only accepts an unambiguous account.
  z.object({ op: z.literal("disconnect"), provider: cloudProviderIdSchema, accountId: z.uuid().optional() }).strict(),
  z.object({ op: z.literal("test"), provider: cloudProviderIdSchema, accountId: z.uuid().optional() }).strict(),
  z.object({ op: z.literal("rename"), provider: cloudProviderIdSchema, accountId: z.uuid(), label: cloudAccountLabelSchema }).strict(),
  z.object({ op: z.literal("setAccountDefault"), provider: cloudProviderIdSchema, accountId: z.uuid(), model: cloudModelIdSchema.nullable(), thinking: cloudThinkingSchema.optional() }).strict(),
  z.object({ op: z.literal("setDefaultSelection"), defaultSelection: cloudDefaultSelectionSchema.nullable() }).strict(),
  z.object({ op: z.literal("setFallbackPolicy"), fallbackPolicy: cloudFallbackPolicySchema }).strict(),
  z.object({ op: z.literal("clearCooldowns"), target: cloudProviderTargetSchema.optional() }).strict(),
  z.object({ op: z.literal("setDefault"), defaultModel: defaultCloudModelSchema.nullable() }).strict(),
]);
export type CloudProviderRequest = z.infer<typeof cloudProviderRequestSchema>;
export type CloudProviderResult = CloudProvidersSnapshot | CloudProviderLogin | CloudProviderPoll | { ok: true };
