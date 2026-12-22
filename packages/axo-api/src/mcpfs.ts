import { z } from "zod";

/** State of one upstream MCP server exposed inside the account's mcpfs instance. */
export const mcpfsServerStateSchema = z.enum(["ready", "needsSignIn", "error", "unknown"]);
export type McpfsServerState = z.infer<typeof mcpfsServerStateSchema>;

/** Lightweight summary of one server inside mcpfs (no secrets or full tool schemas). */
export const mcpfsServerSummarySchema = z.object({
  name: z.string().min(1).max(128),
  url: z.string().max(2048).nullable().optional(),
  state: mcpfsServerStateSchema,
  toolCount: z.number().int().min(0),
  description: z.string().max(512).nullable().optional(),
  authUrl: z.string().max(2048).nullable().optional(),
  lastError: z.string().max(512).nullable().optional(),
  nativeInAxoCloud: z.boolean().optional(),
}).strict();
export type McpfsServerSummary = z.infer<typeof mcpfsServerSummarySchema>;

/** Connection state of the account's single first-class mcpfs connection (RFD0104). */
export const mcpfsStateSchema = z.enum(["disconnected", "ready", "needsSignIn", "error"]);
export type McpfsState = z.infer<typeof mcpfsStateSchema>;

/** Account-level mcpfs status returned by `GET /api/v1/account/mcpfs`. */
export const mcpfsStatusSchema = z.object({
  connected: z.boolean(),
  endpointUrl: z.string().nullable(),
  dashboardUrl: z.string().nullable(),
  state: mcpfsStateSchema,
  servers: z.array(mcpfsServerSummarySchema),
  toolCount: z.number().int().min(0),
  syncedAt: z.string().nullable(),
  lastError: z.string().nullable(),
}).strict();
export type McpfsStatus = z.infer<typeof mcpfsStatusSchema>;

/** Request body for `POST /api/v1/account/mcpfs/connect`. */
export const mcpfsConnectRequestSchema = z.object({
  url: z.string().trim().min(1).max(2048),
}).strict();
export type McpfsConnectRequest = z.infer<typeof mcpfsConnectRequestSchema>;

/** Response body for `POST /api/v1/account/mcpfs/connect`. */
export const mcpfsConnectResponseSchema = z.object({
  status: mcpfsStatusSchema,
  signInUrl: z.string().nullable(),
}).strict();
export type McpfsConnectResponse = z.infer<typeof mcpfsConnectResponseSchema>;

/** Response body for `POST /api/v1/account/mcpfs/reconnect`. */
export const mcpfsReconnectResponseSchema = z.object({
  status: mcpfsStatusSchema,
  signInUrl: z.string(),
}).strict();
export type McpfsReconnectResponse = z.infer<typeof mcpfsReconnectResponseSchema>;

/** Response body for `GET /api/v1/account/mcpfs/servers` and Cloud `mcpfs_servers`. */
export const mcpfsServersResponseSchema = z.object({
  connected: z.boolean(),
  endpointUrl: z.string().nullable(),
  dashboardUrl: z.string().nullable(),
  state: mcpfsStateSchema,
  servers: z.array(mcpfsServerSummarySchema),
  syncedAt: z.string().nullable(),
  lastError: z.string().nullable(),
}).strict();
export type McpfsServersResponse = z.infer<typeof mcpfsServersResponseSchema>;

/** Kind of a legacy Axo Apps entry still connected during RFD0104 Phase 2 migration. */
export const mcpfsLegacyItemKindSchema = z.enum(["app", "thirdParty"]);
export type McpfsLegacyItemKind = z.infer<typeof mcpfsLegacyItemKindSchema>;

/** One read-only item in the Legacy Apps Migration Checklist (no secrets). */
export const mcpfsLegacyItemSchema = z.object({
  kind: mcpfsLegacyItemKindSchema,
  service: z.string().min(1).max(128),
  title: z.string().min(1).max(256),
  account: z.string().max(320).nullable(),
  url: z.string().max(2048).nullable(),
  state: z.enum(["ready", "needsSignIn", "error"]),
  lastError: z.string().max(512).nullable(),
}).strict();
export type McpfsLegacyItem = z.infer<typeof mcpfsLegacyItemSchema>;

/** Response body for `GET /api/v1/account/mcpfs/legacy`. */
export const mcpfsLegacyChecklistSchema = z.object({
  items: z.array(mcpfsLegacyItemSchema),
  dashboardUrl: z.string().nullable(),
}).strict();
export type McpfsLegacyChecklist = z.infer<typeof mcpfsLegacyChecklistSchema>;
