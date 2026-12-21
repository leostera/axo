import { z } from "zod";
import { cloudProviderIdSchema, cloudThinkingSchema, defaultCloudModelSchema } from "./cloud-providers.ts";

/** What a Session's Pi runs and can switch to, as clients see it (RFD0033). */

/** Pi's thinking levels, lowest first. */
export const thinkingLevelSchema = z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
export type ThinkingLevel = z.infer<typeof thinkingLevelSchema>;
const modelNameSchema = z.string().min(1).max(128);
export const piModelRefSchema = z.object({ provider: modelNameSchema, id: z.string().min(1).max(256), name: modelNameSchema }).strict();
/** Physical cloud completion identity; model remains the user selection, including Auto. */
export const piActualModelSchema = z.object({
  provider: cloudProviderIdSchema, accountId: z.uuid(), id: defaultCloudModelSchema.shape.model,
  accountLabel: z.string().min(1).max(128).optional(), thinking: cloudThinkingSchema.optional(),
}).strict();
/** What a Session's Pi runs, once it has said (RFD0033). */
export const piRuntimeSchema = z.object({ model: piModelRefSchema.nullable(), thinkingLevel: thinkingLevelSchema,
  actualModel: piActualModelSchema.optional(),
}).strict();
export type PiRuntime = z.infer<typeof piRuntimeSchema>;
export const piCommandSchema = z.object({
  name: z.string().min(1).max(128),
  description: z.string().max(200),
  source: z.enum(["extension", "prompt", "skill"]),
}).strict();
export type PiCommand = z.infer<typeof piCommandSchema>;
export const piModelSchema = piModelRefSchema.extend({ thinkingLevels: z.array(thinkingLevelSchema).max(7),
  providerLabel: z.string().min(1).max(256).optional(),
}).strict();
export type PiModel = z.infer<typeof piModelSchema>;

