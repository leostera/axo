/**
 * Minimal transport-agnostic MCP client for `dev.leostera.mcp/managed-agents` conformance tests.
 * Supports stdio (newline-delimited JSON-RPC 2.0) and Streamable HTTP (POST JSON-RPC 2.0).
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface, type Interface } from "node:readline";
import {
  ERROR_RETRY_BY_CODE,
  ErrorResultSchema,
  EXTENSION_ID,
  ExtensionSettingsSchema,
  TOOLS,
  type ExtensionSettings,
  type ToolError,
  type ToolName,
} from "../schema/draft/schema.ts";
import type { z } from "zod";

export const TASKS_EXTENSION_ID = "io.modelcontextprotocol/tasks" as const;

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number;
  result?: unknown;
  error?: JsonRpcError;
}

export interface Transport {
  request(method: string, params?: unknown): Promise<unknown>;
  notify(method: string, params?: unknown): Promise<void>;
  close(): Promise<void>;
}

export class RpcCallError extends Error {
  readonly code: number;
  readonly data?: unknown;
  constructor(err: JsonRpcError) {
    super(`JSON-RPC ${err.code}: ${err.message}`);
    this.code = err.code;
    this.data = err.data;
  }
}

export class StdioTransport implements Transport {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly lines: Interface;
  private readonly pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  private readonly stderrChunks: string[] = [];
  private nextId = 1;
  private closed = false;

  constructor(command: string, args: string[], env?: NodeJS.ProcessEnv) {
    this.child = spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: env ? { ...process.env, ...env } : process.env,
    });
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => this.stderrChunks.push(chunk));

    this.lines = createInterface({ input: this.child.stdout });
    this.lines.on("line", (line) => {
      if (!line.trim()) return;
      let msg: JsonRpcResponse;
      try {
        msg = JSON.parse(line) as JsonRpcResponse;
      } catch {
        return;
      }
      if (typeof msg.id !== "number") return;
      const waiter = this.pending.get(msg.id);
      if (!waiter) return;
      this.pending.delete(msg.id);
      if (msg.error) {
        waiter.reject(new RpcCallError(msg.error));
      } else {
        waiter.resolve(msg.result);
      }
    });

    const failAll = (reason: string) => {
      for (const [, waiter] of this.pending) {
        waiter.reject(new Error(`${reason}${this.stderrSummary()}`));
      }
      this.pending.clear();
    };
    this.child.on("error", (err) => failAll(`stdio child error: ${err.message}`));
    this.child.on("exit", (code, signal) => {
      if (!this.closed) {
        failAll(`stdio child exited unexpectedly (code=${code}, signal=${signal})`);
      }
    });
  }

  private stderrSummary(): string {
    const text = this.stderrChunks.join("").trim();
    return text ? `\nstderr:\n${text}` : "";
  }

  async request(method: string, params?: unknown): Promise<unknown> {
    const id = this.nextId++;
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    });
    return await new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(`${payload}\n`, (err) => {
        if (err) {
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  async notify(method: string, params?: unknown): Promise<void> {
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {}),
    });
    await new Promise<void>((resolve, reject) => {
      this.child.stdin.write(`${payload}\n`, (err) => (err ? reject(err) : resolve()));
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.lines.close();
    this.child.stdin.end();
    if (this.child.exitCode === null && !this.child.killed) {
      this.child.kill("SIGTERM");
    }
    await new Promise<void>((resolve) => {
      if (this.child.exitCode !== null) return resolve();
      this.child.once("exit", () => resolve());
    });
  }
}

export class HttpTransport implements Transport {
  private readonly url: string;
  private readonly headers: Record<string, string>;
  private nextId = 1;

  constructor(url: string, headers: Record<string, string> = {}) {
    this.url = url;
    this.headers = headers;
  }

  async request(method: string, params?: unknown): Promise<unknown> {
    const id = this.nextId++;
    const res = await fetch(this.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        ...this.headers,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      }),
    });
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`HTTP ${res.status} from ${this.url}: ${body}`);
    }
    const msg = (await res.json()) as JsonRpcResponse;
    if (msg.error) {
      throw new RpcCallError(msg.error);
    }
    return msg.result;
  }

  async notify(method: string, params?: unknown): Promise<void> {
    await fetch(this.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...this.headers,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        method,
        ...(params !== undefined ? { params } : {}),
      }),
    });
  }

  async close(): Promise<void> {
    // Stateless HTTP requests; nothing to tear down.
  }
}

export interface DiscoveredServer {
  protocolVersion: string;
  settings: ExtensionSettings;
  supportsTasks: boolean;
  rawCapabilities: Record<string, unknown>;
}

export interface ListedTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
}

export interface RawToolCallResult {
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: unknown;
  isError?: boolean;
  // MCP Tasks CreateTaskResult shape (§8, §14)
  resultType?: "task";
  taskId?: string;
  status?: string;
  createdAt?: string;
  lastUpdatedAt?: string;
  ttlMs?: number;
  pollIntervalMs?: number;
}

export interface TaskGetResult {
  resultType?: "task" | "complete";
  taskId: string;
  status: string;
  result?: RawToolCallResult;
  inputRequests?: unknown[];
}

export class McpClient {
  readonly transport: Transport;
  constructor(transport: Transport) {
    this.transport = transport;
  }

  async discover(options: { requestTasks?: boolean } = {}): Promise<DiscoveredServer> {
    const clientCaps: Record<string, unknown> = options.requestTasks
      ? { extensions: { [TASKS_EXTENSION_ID]: {} } }
      : {};

    let raw: Record<string, unknown>;
    try {
      raw = (await this.transport.request("server/discover", {
        protocolVersion: "2026-07-28",
        capabilities: clientCaps,
        clientInfo: { name: "managed-agents-conformance", version: "0.1.0" },
      })) as Record<string, unknown>;
    } catch (err) {
      if (!(err instanceof RpcCallError) || err.code !== -32601) throw err;
      raw = (await this.transport.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: options.requestTasks
          ? { experimental: { [TASKS_EXTENSION_ID]: {} } }
          : {},
        clientInfo: { name: "managed-agents-conformance", version: "0.1.0" },
      })) as Record<string, unknown>;
      await this.transport.notify("notifications/initialized");
    }

    const capabilities = (raw.capabilities ?? {}) as Record<string, unknown>;
    const extensions = (capabilities.extensions ?? capabilities.experimental ?? {}) as Record<
      string,
      unknown
    >;
    const rawSettings = extensions[EXTENSION_ID];
    if (!rawSettings) {
      throw new Error(`server did not declare extension ${EXTENSION_ID}`);
    }
    const settings = ExtensionSettingsSchema.parse(rawSettings);
    const supportsTasks = TASKS_EXTENSION_ID in extensions;
    return {
      protocolVersion: String(raw.protocolVersion ?? "unknown"),
      settings,
      supportsTasks,
      rawCapabilities: capabilities,
    };
  }

  async listTools(): Promise<ListedTool[]> {
    const res = (await this.transport.request("tools/list", {})) as {
      tools?: ListedTool[];
    };
    return res.tools ?? [];
  }

  async callToolRaw(
    name: string,
    args: Record<string, unknown>,
    extraParams?: Record<string, unknown>,
  ): Promise<RawToolCallResult> {
    return (await this.transport.request("tools/call", {
      name,
      arguments: args,
      ...(extraParams ?? {}),
    })) as RawToolCallResult;
  }

  async callToolOk<T extends ToolName>(
    name: T,
    args: z.input<(typeof TOOLS)[T]["input"]>,
  ): Promise<z.output<(typeof TOOLS)[T]["output"]>> {
    const raw = await this.callToolRaw(name, args as Record<string, unknown>);
    if (raw.isError) {
      throw new Error(
        `expected ${name} to succeed, got error: ${JSON.stringify(raw.structuredContent)}`,
      );
    }
    if (raw.resultType === "task") {
      throw new Error(`expected immediate result from ${name}, got task ${raw.taskId}`);
    }
    return TOOLS[name].output.parse(raw.structuredContent) as z.output<
      (typeof TOOLS)[T]["output"]
    >;
  }

  async callToolErr(
    name: ToolName,
    args: Record<string, unknown>,
  ): Promise<ToolError> {
    const raw = await this.callToolRaw(name, args);
    if (!raw.isError) {
      throw new Error(
        `expected ${name} to fail, got ok: ${JSON.stringify(raw.structuredContent)}`,
      );
    }
    const parsed = ErrorResultSchema.parse(raw.structuredContent);
    const expectedRetry = ERROR_RETRY_BY_CODE[parsed.error.code];
    if (parsed.error.retry !== expectedRetry) {
      throw new Error(
        `error ${parsed.error.code} had retry=${parsed.error.retry}, expected ${expectedRetry}`,
      );
    }
    return parsed.error;
  }

  async getTask(taskId: string): Promise<TaskGetResult> {
    return (await this.transport.request("tasks/get", { taskId })) as TaskGetResult;
  }

  async cancelTask(taskId: string): Promise<TaskGetResult> {
    return (await this.transport.request("tasks/cancel", { taskId })) as TaskGetResult;
  }

  async close(): Promise<void> {
    await this.transport.close();
  }
}
