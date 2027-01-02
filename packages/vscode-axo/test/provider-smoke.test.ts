import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import Module from "node:module";
import test from "node:test";

function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
  res.end(body);
}

function writeSse(res: ServerResponse, events: unknown[]): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  for (const event of events) res.write(`data: ${JSON.stringify(event)}\n\n`);
  res.write("data: [DONE]\n\n");
  res.end();
}

test("built extension activates, registers the provider, lists models, and streams a tool call", async t => {
  let seenModelsAuth = "";
  let seenChatAuth = "";
  let seenChatBody: Record<string, unknown> | undefined;
  let unauthorized = false;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/inference/v1/models") {
      seenModelsAuth = req.headers.authorization ?? "";
      if (unauthorized) {
        sendJson(res, 401, { error: { message: "Invalid or revoked API key.", type: "authentication_error", code: "invalid_api_key" } });
        return;
      }
      sendJson(res, 200, {
        object: "list",
        data: [
          { id: "test/vision", name: "Test Vision", context_window: 100_000, max_tokens: 4096, input: ["text", "image"] },
          { id: "axo-auto/automodel", name: "Axo Auto (automodel)" },
        ],
      });
      return;
    }
    if (req.method === "POST" && url.pathname === "/inference/v1/chat/completions") {
      seenChatAuth = req.headers.authorization ?? "";
      seenChatBody = JSON.parse(await readRequestBody(req)) as Record<string, unknown>;
      writeSse(res, [
        { model: "test/vision", choices: [{ index: 0, delta: { reasoning_content: "plan" }, finish_reason: null }] },
        { choices: [{ index: 0, delta: { content: "Hello from Axo" }, finish_reason: null }] },
        {
          choices: [{
            index: 0,
            delta: {
              tool_calls: [
                { index: 0, id: "call_smoke", type: "function", function: { name: "read_file", arguments: "{\"path\":\"README.md\"}" } },
              ],
            },
            finish_reason: null,
          }],
        },
        { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
        { choices: [], usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 } },
      ]);
      return;
    }
    sendJson(res, 404, { error: { message: "not found" } });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}/inference/v1`;

  const outputLines: string[] = [];
  const warnings: string[] = [];
  const commands = new Map<string, (...args: unknown[]) => unknown>();
  const secretStore = new Map<string, string>([["axoCloud.modelToken", "axo_mp_smoke_secret"]]);
  const config: Record<string, unknown> = {
    baseUrl,
    defaultModel: "axo-auto/automodel",
  };
  let registeredVendor = "";
  let registeredProvider: any;

  class FakeEventEmitter {
    private listeners = new Set<(value?: unknown) => void>();
    event = (listener: (value?: unknown) => void) => {
      this.listeners.add(listener);
      return { dispose: () => this.listeners.delete(listener) };
    };
    fire(value?: unknown): void {
      for (const listener of this.listeners) listener(value);
    }
    dispose(): void {
      this.listeners.clear();
    }
  }

  class FakeTextPart {
    constructor(readonly value: string) {}
  }
  class FakeToolCallPart {
    constructor(readonly callId: string, readonly name: string, readonly input: object) {}
  }
  class FakeCancellationError extends Error {
    override name = "CancellationError";
  }

  const fakeVscode = {
    EventEmitter: FakeEventEmitter,
    LanguageModelTextPart: FakeTextPart,
    LanguageModelToolCallPart: FakeToolCallPart,
    CancellationError: FakeCancellationError,
    window: {
      createOutputChannel: () => ({
        appendLine: (line: string) => outputLines.push(line),
        show: () => {},
        dispose: () => {},
      }),
      showInputBox: async () => undefined,
      showWarningMessage: async (message: string) => {
        warnings.push(message);
        return undefined;
      },
      showInformationMessage: async () => undefined,
    },
    workspace: {
      getConfiguration: () => ({
        get: (key: string, defaultValue: unknown) => config[key] ?? defaultValue,
      }),
      onDidChangeConfiguration: () => ({ dispose: () => {} }),
    },
    commands: {
      registerCommand: (name: string, handler: (...args: unknown[]) => unknown) => {
        commands.set(name, handler);
        return { dispose: () => commands.delete(name) };
      },
      executeCommand: async (name: string, ...args: unknown[]) => commands.get(name)?.(...args),
    },
    lm: {
      registerLanguageModelChatProvider: (vendor: string, provider: unknown) => {
        registeredVendor = vendor;
        registeredProvider = provider;
        return { dispose: () => {} };
      },
    },
  };

  const secrets = {
    get: async (key: string) => secretStore.get(key),
    store: async (key: string, value: string) => {
      secretStore.set(key, value);
    },
    delete: async (key: string) => {
      secretStore.delete(key);
    },
    onDidChange: () => ({ dispose: () => {} }),
  };

  const savedEnv = {
    AXO_CLOUD_BASE_URL: process.env.AXO_CLOUD_BASE_URL,
    AXO_CLOUD_MODEL_TOKEN: process.env.AXO_CLOUD_MODEL_TOKEN,
  };
  delete process.env.AXO_CLOUD_BASE_URL;
  delete process.env.AXO_CLOUD_MODEL_TOKEN;
  t.after(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const moduleApi = Module as unknown as { _load: (request: string, parent: unknown, isMain: boolean) => unknown };
  const originalLoad = moduleApi._load;
  moduleApi._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
    if (request === "vscode") return fakeVscode;
    return originalLoad.call(this, request, parent, isMain);
  };
  let extension: { activate: (context: unknown) => void; deactivate: () => void };
  try {
    const require = Module.createRequire(import.meta.url);
    extension = require("../dist/extension.cjs") as typeof extension;
  } finally {
    moduleApi._load = originalLoad;
  }

  const subscriptions: Array<{ dispose?: () => void }> = [];
  extension.activate({ secrets, subscriptions });
  t.after(() => {
    for (const disposable of subscriptions) disposable.dispose?.();
  });

  assert.equal(registeredVendor, "axo-cloud");
  assert.ok(registeredProvider);
  assert.deepEqual([...commands.keys()].sort(), [
    "axoCloud.clearModelToken",
    "axoCloud.refreshModels",
    "axoCloud.setModelToken",
    "axoCloud.showStatus",
  ]);

  const cancellationToken = {
    isCancellationRequested: false,
    onCancellationRequested: () => ({ dispose: () => {} }),
  };
  const models = await registeredProvider.provideLanguageModelChatInformation({ silent: true }, cancellationToken);
  assert.equal(seenModelsAuth, "Bearer axo_mp_smoke_secret");
  assert.deepEqual(models.map((model: { id: string }) => model.id), ["axo-auto/automodel", "test/vision"]);
  const vision = models.find((model: { id: string }) => model.id === "test/vision");
  assert.equal(vision.capabilities.imageInput, true);
  assert.equal(vision.capabilities.toolCalling, true);
  assert.equal(vision.maxOutputTokens, 4096);
  assert.equal(vision.maxInputTokens, 95_904);

  const parts: unknown[] = [];
  await registeredProvider.provideLanguageModelChatResponse(
    vision,
    [{ role: 1, content: [{ value: "Read README.md" }] }],
    {
      tools: [{ name: "read_file", description: "Read a file", inputSchema: { type: "object", properties: { path: { type: "string" } } } }],
      toolMode: 1,
    },
    { report: (part: unknown) => parts.push(part) },
    cancellationToken,
  );

  assert.equal(seenChatAuth, "Bearer axo_mp_smoke_secret");
  assert.equal(seenChatBody?.model, "test/vision");
  assert.equal(seenChatBody?.stream, true);
  assert.deepEqual(seenChatBody?.stream_options, { include_usage: true });
  assert.equal(seenChatBody?.max_tokens, 4096);
  assert.equal((seenChatBody?.tools as unknown[])?.length, 1);
  assert.deepEqual(seenChatBody?.messages, [{ role: "user", content: "Read README.md" }]);

  const text = parts.filter(part => part instanceof FakeTextPart).map(part => (part as FakeTextPart).value).join("");
  assert.equal(text, "Hello from Axo");
  const toolCalls = parts.filter(part => part instanceof FakeToolCallPart) as FakeToolCallPart[];
  assert.deepEqual(toolCalls.map(call => ({ id: call.callId, name: call.name, input: call.input })), [
    { id: "call_smoke", name: "read_file", input: { path: "README.md" } },
  ]);
  assert.ok(outputLines.some(line => line.includes("finish=tool_calls")));
  assert.ok(outputLines.some(line => line.includes("usage test/vision: prompt=12 completion=8 total=20")));
  assert.deepEqual(warnings, []);

  const count = await registeredProvider.provideTokenCount(vision, "hello world", cancellationToken);
  assert.equal(count, 3);

  // Silent model resolution must not pop an auth warning; non-silent resolution should.
  unauthorized = true;
  registeredProvider.notifyModelsChanged();
  const silentModels = await registeredProvider.provideLanguageModelChatInformation({ silent: true }, cancellationToken);
  assert.equal(silentModels[0].detail, "Axo Cloud (auth error)");
  assert.deepEqual(warnings, []);

  await registeredProvider.provideLanguageModelChatInformation({ silent: false }, cancellationToken);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? "", /rejected the model token/);
});
