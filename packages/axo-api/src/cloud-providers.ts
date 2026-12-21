import { z } from "zod";

/** Account-owned cloud credentials. Public values deliberately contain no secrets. */
export const cloudProviderIdSchema = z.enum(["openai", "anthropic", "xai", "google"]);
export type CloudProviderId = z.infer<typeof cloudProviderIdSchema>;
export const cloudThinkingSchema = z.enum(["off", "minimal", "low", "medium", "high", "xhigh"]);
export const defaultCloudModelSchema = z.object({
  provider: cloudProviderIdSchema,
  model: z.string().trim().min(1).max(256).regex(/^[\w./:@+-]+$/),
  thinking: cloudThinkingSchema.optional(),
}).strict();
export type DefaultCloudModel = z.infer<typeof defaultCloudModelSchema>;

export const cloudProviderSchema = z.object({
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
  z.object({ status: z.literal("connected") }).strict(),
]);
export type CloudProviderPoll = z.infer<typeof cloudProviderPollSchema>;

/** GET reads the snapshot; POST accepts exactly one of these owner-only operations. */
export const cloudProviderRequestSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("get") }).strict(),
  z.object({ op: z.literal("startLogin"), provider: cloudProviderIdSchema }).strict(),
  z.object({ op: z.literal("pollLogin"), provider: cloudProviderIdSchema, flowId: z.uuid() }).strict(),
  z.object({ op: z.literal("completeLogin"), provider: cloudProviderIdSchema, flowId: z.uuid(), code: z.string().trim().min(1).max(8192) }).strict(),
  z.object({ op: z.literal("connectApiKey"), provider: cloudProviderIdSchema, apiKey: z.string().trim().min(1).max(8192).regex(/^\S+$/) }).strict(),
  z.object({ op: z.literal("disconnect"), provider: cloudProviderIdSchema }).strict(),
  z.object({ op: z.literal("test"), provider: cloudProviderIdSchema }).strict(),
  z.object({ op: z.literal("setDefault"), defaultModel: defaultCloudModelSchema.nullable() }).strict(),
]);
export type CloudProviderRequest = z.infer<typeof cloudProviderRequestSchema>;
export type CloudProviderResult = CloudProvidersSnapshot | CloudProviderLogin | CloudProviderPoll | { ok: true };
