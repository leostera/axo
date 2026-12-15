/**
 * Shared factory helpers for building MCP TypeScript SDK (v2.5+) ServerExtension
 * and ClientExtension modules from executable Zod tool contracts.
 */
import type { Client, ClientExtension } from "@modelcontextprotocol/client";
import type {
  JSONObject,
  ServerContext,
  ServerExtension,
  ServerExtensionContext,
  ToolAnnotations,
} from "@modelcontextprotocol/server";
import type { z } from "zod";

export type ErrorRetry = string;

export interface StructuredToolError<
  Code extends string = string,
  Retry extends string = string,
> {
  code: Code;
  message: string;
  retry: Retry;
  details?: Record<string, unknown>;
}

/**
 * Typed error thrown by extension backend handlers and automatically serialized
 * into a spec-compliant `{ isError: true, structuredContent: { error } }` MCP
 * tool result (and reconstructed on the client side).
 */
export class McpExtensionError<
  Code extends string = string,
  Retry extends string = string,
> extends Error {
  readonly code: Code;
  readonly retry: Retry;
  readonly details?: Record<string, unknown>;

  constructor(error: StructuredToolError<Code, Retry>) {
    super(error.message);
    this.name = "McpExtensionError";
    this.code = error.code;
    this.retry = error.retry;
    this.details = error.details;
  }

  toWire(): StructuredToolError<Code, Retry> {
    return this.details === undefined
      ? { code: this.code, message: this.message, retry: this.retry }
      : { code: this.code, message: this.message, retry: this.retry, details: this.details };
  }
}

export interface ToolSpec<
  Input extends z.ZodType = z.ZodType,
  Output extends z.ZodType = z.ZodType,
> {
  readonly input: Input;
  readonly output: Output;
  readonly description: string;
  readonly annotations?: ToolAnnotations;
  readonly optional?: boolean;
}

export type ToolSpecMap = Record<string, ToolSpec>;

type RequiredToolKeys<T extends ToolSpecMap> = {
  [K in keyof T]: T[K]["optional"] extends true ? never : K;
}[keyof T];

type OptionalToolKeys<T extends ToolSpecMap> = {
  [K in keyof T]: T[K]["optional"] extends true ? K : never;
}[keyof T];

export type ToolHandler<S extends ToolSpec> = (
  input: z.infer<S["input"]>,
  ctx: ServerContext,
) => Promise<z.infer<S["output"]>> | z.infer<S["output"]>;

export type ExtensionBackend<T extends ToolSpecMap> = {
  [K in RequiredToolKeys<T>]: ToolHandler<T[K]>;
} & {
  [K in OptionalToolKeys<T>]?: ToolHandler<T[K]>;
};

export interface CreateToolServerExtensionConfig<
  Id extends `${string}/${string}`,
  SettingsSchema extends z.ZodType,
  Tools extends ToolSpecMap,
> {
  readonly id: Id;
  readonly settingsSchema: SettingsSchema;
  readonly tools: Tools;
  readonly capabilities: z.input<SettingsSchema>;
  readonly backend: ExtensionBackend<Tools>;
  readonly require?: readonly `${string}/${string}`[];
  readonly extraSetup?: (
    ctx: ServerExtensionContext,
    capabilities: z.infer<SettingsSchema>,
  ) => void | Promise<void>;
}

/**
 * Builds an MCP TypeScript SDK v2.5+ `ServerExtension` from a capability schema,
 * a map of Zod tool specs, and a typed backend implementation.
 */
export function createToolServerExtension<
  Id extends `${string}/${string}`,
  SettingsSchema extends z.ZodType,
  Tools extends ToolSpecMap,
>(config: CreateToolServerExtensionConfig<Id, SettingsSchema, Tools>): ServerExtension {
  const { id, settingsSchema, tools, capabilities, backend, require: deps, extraSetup } = config;
  return {
    id,
    setup(ctx: ServerExtensionContext) {
      const parsedCapabilities = settingsSchema.parse(capabilities);
      ctx.capability(parsedCapabilities as JSONObject);

      if (deps) {
        for (const dep of deps) {
          ctx.require(dep);
        }
      }

      const backendMap = backend as Record<string, ToolHandler<ToolSpec> | undefined>;
      for (const [name, spec] of Object.entries(tools)) {
        const handler = backendMap[name];
        if (!handler) {
          if (spec.optional) continue;
          throw new Error(`Extension "${id}" requires backend handler for tool "${name}"`);
        }

        ctx.mcp.registerTool(
          name,
          {
            description: spec.description,
            inputSchema: spec.input,
            outputSchema: spec.output,
            annotations: spec.annotations,
          },
          async (args: unknown, serverCtx: ServerContext) => {
            try {
              const parsedInput = spec.input.parse(args ?? {});
              const rawOutput = await handler(parsedInput, serverCtx);
              const validatedOutput = spec.output.parse(rawOutput) as Record<string, unknown>;
              return {
                structuredContent: validatedOutput,
                content: [{ type: "text" as const, text: JSON.stringify(validatedOutput) }],
              };
            } catch (err) {
              if (err instanceof McpExtensionError) {
                const payload = { error: err.toWire() };
                return {
                  isError: true,
                  structuredContent: payload,
                  content: [{ type: "text" as const, text: JSON.stringify(payload) }],
                };
              }
              throw err;
            }
          },
        );
      }

      if (extraSetup) {
        return extraSetup(ctx, parsedCapabilities);
      }
    },
  };
}

/**
 * Builds an MCP TypeScript SDK v2.5+ `ClientExtension` that advertises client
 * support for `id` (and optional settings) under `capabilities.extensions[id]`.
 */
export function createToolClientExtension<Id extends `${string}/${string}`>(
  id: Id,
  settings?: JSONObject,
): ClientExtension {
  return {
    id,
    setup(ctx) {
      if (settings !== undefined) {
        ctx.capability(settings);
      }
    },
  };
}

export type TypedToolCaller<Tools extends ToolSpecMap> = {
  call<K extends keyof Tools & string>(
    tool: K,
    input: z.input<Tools[K]["input"]>,
  ): Promise<z.infer<Tools[K]["output"]>>;
};

export interface ExtensionClient<
  Settings,
  Tools extends ToolSpecMap,
> extends TypedToolCaller<Tools> {
  readonly id: string;
  isSupported(): boolean;
  serverCapabilities(): Settings | undefined;
}

function parseErrorFromToolResult(result: Record<string, unknown>): StructuredToolError | null {
  const sc = result.structuredContent as Record<string, unknown> | undefined;
  if (sc && typeof sc === "object" && sc.error && typeof sc.error === "object") {
    const e = sc.error as Record<string, unknown>;
    if (typeof e.code === "string" && typeof e.message === "string" && typeof e.retry === "string") {
      return {
        code: e.code,
        message: e.message,
        retry: e.retry as ErrorRetry,
        ...(e.details && typeof e.details === "object"
          ? { details: e.details as Record<string, unknown> }
          : {}),
      };
    }
  }
  const content = result.content;
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block && typeof block === "object" && (block as Record<string, unknown>).type === "text") {
        const text = (block as Record<string, unknown>).text;
        if (typeof text === "string") {
          try {
            const parsed = JSON.parse(text) as Record<string, unknown>;
            if (parsed?.error && typeof parsed.error === "object") {
              const e = parsed.error as Record<string, unknown>;
              if (
                typeof e.code === "string" &&
                typeof e.message === "string" &&
                typeof e.retry === "string"
              ) {
                return {
                  code: e.code,
                  message: e.message,
                  retry: e.retry as ErrorRetry,
                  ...(e.details && typeof e.details === "object"
                    ? { details: e.details as Record<string, unknown> }
                    : {}),
                };
              }
            }
          } catch {
            // plain text error, handled by fallback below
          }
        }
      }
    }
  }
  return null;
}

/**
 * Wraps an MCP TypeScript SDK v2.5+ `Client` with typed tool methods,
 * capability discovery, and structured `McpExtensionError` reconstruction.
 */
export function createToolClient<
  Id extends `${string}/${string}`,
  SettingsSchema extends z.ZodType,
  Tools extends ToolSpecMap,
>(
  client: Client,
  id: Id,
  settingsSchema: SettingsSchema,
  tools: Tools,
): ExtensionClient<z.infer<SettingsSchema>, Tools> {
  return {
    id,
    isSupported(): boolean {
      const caps = client.getServerCapabilities();
      const exts = caps?.extensions as Record<string, unknown> | undefined;
      return Boolean(exts && id in exts);
    },
    serverCapabilities(): z.infer<SettingsSchema> | undefined {
      const caps = client.getServerCapabilities();
      const exts = caps?.extensions as Record<string, unknown> | undefined;
      if (!exts || !(id in exts)) return undefined;
      return settingsSchema.parse(exts[id]);
    },
    async call<K extends keyof Tools & string>(
      tool: K,
      input: z.input<Tools[K]["input"]>,
    ): Promise<z.infer<Tools[K]["output"]>> {
      const spec = tools[tool];
      const parsedInput = spec.input.parse(input ?? {}) as Record<string, unknown>;
      const raw = (await client.callTool({
        name: tool,
        arguments: parsedInput,
      })) as Record<string, unknown>;

      if (raw.isError === true) {
        const structured = parseErrorFromToolResult(raw);
        if (structured) {
          throw new McpExtensionError(structured);
        }
        const firstText = Array.isArray(raw.content)
          ? (raw.content.find(
              (b) => b && typeof b === "object" && (b as Record<string, unknown>).type === "text",
            ) as { text?: string } | undefined)?.text
          : undefined;
        throw new McpExtensionError({
          code: "internal_error",
          message: firstText ?? `Tool "${tool}" returned an error`,
          retry: "unknown",
        });
      }

      if (raw.structuredContent !== undefined) {
        return spec.output.parse(raw.structuredContent) as z.infer<Tools[K]["output"]>;
      }

      const firstText = Array.isArray(raw.content)
        ? (raw.content.find(
            (b) => b && typeof b === "object" && (b as Record<string, unknown>).type === "text",
          ) as { text?: string } | undefined)?.text
        : undefined;
      if (firstText !== undefined) {
        return spec.output.parse(JSON.parse(firstText)) as z.infer<Tools[K]["output"]>;
      }
      return spec.output.parse({}) as z.infer<Tools[K]["output"]>;
    },
  };
}
