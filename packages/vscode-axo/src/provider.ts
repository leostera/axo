import * as vscode from "vscode";
import {
  AXO_CLOUD_VENDOR,
  DEFAULT_AXO_CLOUD_BASE_URL,
  TOKEN_SECRET_KEY,
} from "./constants.ts";
import { redactToken, resolveBaseUrl, resolveToken, type ResolvedToken } from "./config.ts";
import { AxoCloudError, AxoCloudHttpError } from "./errors.ts";
import {
  convertMessages,
  convertTools,
  type ChatMessageLike,
  type ChatToolLike,
} from "./messages.ts";
import {
  ModelCatalog,
  baselineModels,
  mapModelToChatInformation,
  orderModels,
} from "./models.ts";
import { UsageTracker } from "./status.ts";
import { buildChatRequestBody, streamChatCompletion } from "./stream.ts";
import { countMessageTokens, estimateTextTokens } from "./tokens.ts";

export interface AxoCloudSettings {
  baseUrl: string;
  defaultModel: string;
}

export interface AxoProviderDeps {
  secrets: vscode.SecretStorage;
  getSettings: () => AxoCloudSettings;
  logger: (message: string) => void;
  usage: UsageTracker;
  fetchImpl?: typeof fetch;
  now?: () => number;
  cacheTtlMs?: number;
  timeoutMs?: number;
}

export interface AxoCloudStatus {
  settings: AxoCloudSettings;
  baseUrl: string;
  baseUrlError?: Error;
  token: ResolvedToken;
  cachedModels: number | null;
  usage: ReturnType<UsageTracker["get"]>;
}

type ThinkingPartConstructor = new (value: string, id?: string, metadata?: unknown) => unknown;

let cachedThinkingPartCtor: ThinkingPartConstructor | null | undefined;

function getThinkingPartCtor(): ThinkingPartConstructor | null {
  if (cachedThinkingPartCtor !== undefined) return cachedThinkingPartCtor;
  try {
    const candidate = (vscode as unknown as { LanguageModelThinkingPart?: unknown }).LanguageModelThinkingPart;
    cachedThinkingPartCtor = typeof candidate === "function" ? (candidate as ThinkingPartConstructor) : null;
  } catch {
    cachedThinkingPartCtor = null;
  }
  return cachedThinkingPartCtor;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.message === "Request was aborted");
}

export class AxoLanguageModelChatProvider
  implements vscode.LanguageModelChatProvider<vscode.LanguageModelChatInformation>, vscode.Disposable
{
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeLanguageModelChatInformation = this.emitter.event;

  private readonly catalog: ModelCatalog;
  private authPromptShown = false;
  private tokenPromptShown = false;
  private thinkingUnavailableLogged = false;
  private lastRateLimitPromptAt = 0;

  constructor(private readonly deps: AxoProviderDeps) {
    this.catalog = new ModelCatalog({
      fetchImpl: deps.fetchImpl,
      now: deps.now,
      cacheTtlMs: deps.cacheTtlMs,
      timeoutMs: deps.timeoutMs,
      defaultModelId: () => deps.getSettings().defaultModel,
    });
  }

  dispose(): void {
    this.emitter.dispose();
  }

  resetPrompts(): void {
    this.authPromptShown = false;
    this.tokenPromptShown = false;
  }

  notifyModelsChanged(): void {
    this.catalog.clear();
    this.emitter.fire();
  }

  private resolveBaseUrl(settings: AxoCloudSettings): { baseUrl: string; error?: Error } {
    try {
      return { baseUrl: resolveBaseUrl({ settingBaseUrl: settings.baseUrl, environment: process.env }) };
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      this.deps.logger(`Invalid Axo Cloud base URL: ${failure.message}`);
      return { baseUrl: DEFAULT_AXO_CLOUD_BASE_URL, error: failure };
    }
  }

  private async resolveCurrentToken(): Promise<ResolvedToken> {
    let secret: string | undefined;
    try {
      secret = await this.deps.secrets.get(TOKEN_SECRET_KEY);
    } catch (error) {
      this.deps.logger(`Unable to read VS Code SecretStorage token: ${error instanceof Error ? error.message : String(error)}`);
    }
    return resolveToken({ secretToken: secret, environment: process.env });
  }

  private async promptMissingToken(): Promise<void> {
    if (this.tokenPromptShown) return;
    this.tokenPromptShown = true;
    const choice = await vscode.window.showWarningMessage(
      "Axo Cloud needs a model token. Create one with `axo models token create --name <host>`, or set AXO_CLOUD_MODEL_TOKEN, then configure it in VS Code.",
      "Set Model Token",
    );
    if (choice === "Set Model Token") {
      await vscode.commands.executeCommand("axoCloud.setModelToken");
    }
  }

  private async promptAuthError(): Promise<void> {
    if (this.authPromptShown) return;
    this.authPromptShown = true;
    const choice = await vscode.window.showWarningMessage(
      "Axo Cloud rejected the model token. Set a valid model token to use Axo Cloud models.",
      "Set Model Token",
    );
    if (choice === "Set Model Token") {
      await vscode.commands.executeCommand("axoCloud.setModelToken");
    }
  }

  private async promptRateLimit(error: AxoCloudError): Promise<void> {
    const now = Date.now();
    if (now - this.lastRateLimitPromptAt < 30_000) return;
    this.lastRateLimitPromptAt = now;
    await vscode.window.showWarningMessage(error.message);
  }

  async provideLanguageModelChatInformation(
    options: vscode.PrepareLanguageModelChatModelOptions,
    token: vscode.CancellationToken,
  ): Promise<vscode.LanguageModelChatInformation[]> {
    const settings = this.deps.getSettings();
    const { baseUrl, error: baseUrlError } = this.resolveBaseUrl(settings);
    if (baseUrlError) {
      return baselineModels(settings.defaultModel).map(model =>
        mapModelToChatInformation(model, {
          detail: "Axo Cloud (invalid base URL)",
          tooltipSuffix: `Fix setting axoCloud.baseUrl: ${baseUrlError.message}`,
        }),
      );
    }

    const resolved = await this.resolveCurrentToken();
    const controller = new AbortController();
    if (token.isCancellationRequested) controller.abort();
    const subscription = token.onCancellationRequested(() => controller.abort());
    let result;
    try {
      result = await this.catalog.load({
        baseUrl,
        token: resolved.token,
        signal: controller.signal,
      });
    } finally {
      subscription.dispose();
    }
    if (token.isCancellationRequested) return [];

    if (result.error) {
      this.deps.logger(`Model catalog fallback (${result.source}): ${redactToken(result.error.message, resolved.token)}`);
      if (result.error instanceof AxoCloudHttpError && result.error.isAuthError && !options.silent) {
        void this.promptAuthError();
      }
    }
    if (!resolved.token && !options.silent) {
      void this.promptMissingToken();
    }

    const models = orderModels(result.models, settings.defaultModel);
    const authError = result.error instanceof AxoCloudHttpError && result.error.isAuthError;
    const detail = !resolved.token
      ? "Axo Cloud (token required)"
      : authError
        ? "Axo Cloud (auth error)"
        : "Axo Cloud";
    const tooltipSuffix = !resolved.token
      ? "Run 'Axo: Set Model Token'"
      : authError
        ? "Token rejected; run 'Axo: Set Model Token'"
        : undefined;
    return models.map(model => mapModelToChatInformation(model, { detail, tooltipSuffix }));
  }

  async provideLanguageModelChatResponse(
    model: vscode.LanguageModelChatInformation,
    messages: readonly vscode.LanguageModelChatRequestMessage[],
    options: vscode.ProvideLanguageModelChatResponseOptions,
    progress: vscode.Progress<vscode.LanguageModelResponsePart>,
    token: vscode.CancellationToken,
  ): Promise<void> {
    const settings = this.deps.getSettings();
    const { baseUrl, error: baseUrlError } = this.resolveBaseUrl(settings);
    if (baseUrlError) throw baseUrlError;

    const resolved = await this.resolveCurrentToken();
    if (!resolved.token) {
      void this.promptMissingToken();
      throw new Error(
        "Axo Cloud model token is not configured. Run 'Axo: Set Model Token', set AXO_CLOUD_MODEL_TOKEN, or run `axo models token create --name <host>`.",
      );
    }

    if (token.isCancellationRequested) throw new vscode.CancellationError();
    const controller = new AbortController();
    const subscription = token.onCancellationRequested(() => controller.abort());

    try {
      const openAiMessages = convertMessages(messages as readonly ChatMessageLike[]);
      const tools = convertTools(options.tools as readonly ChatToolLike[] | undefined);
      const body = buildChatRequestBody({
        model: model.id,
        messages: openAiMessages,
        tools,
        toolMode: options.toolMode,
        maxTokens: model.maxOutputTokens,
      });

      const result = await streamChatCompletion({
        baseUrl,
        token: resolved.token,
        body,
        fetchImpl: this.deps.fetchImpl,
        signal: controller.signal,
        onText: text => {
          progress.report(new vscode.LanguageModelTextPart(text));
        },
        onThinking: text => {
          const ThinkingPart = getThinkingPartCtor();
          if (ThinkingPart) {
            try {
              progress.report(new ThinkingPart(text) as unknown as vscode.LanguageModelResponsePart);
              return;
            } catch (error) {
              this.deps.logger(`Unable to emit thinking part: ${error instanceof Error ? error.message : String(error)}`);
            }
          }
          if (!this.thinkingUnavailableLogged) {
            this.thinkingUnavailableLogged = true;
            this.deps.logger("This VS Code build does not expose LanguageModelThinkingPart; reasoning_content is omitted from the chat UI.");
          }
        },
        onToolCall: call => {
          progress.report(new vscode.LanguageModelToolCallPart(call.id, call.name, call.input));
        },
        onUsage: usage => {
          this.deps.logger(`usage ${model.id}: prompt=${usage.promptTokens} completion=${usage.completionTokens} total=${usage.totalTokens}`);
        },
        logger: message => this.deps.logger(message),
      });
      this.deps.usage.recordRequest(model.id, result.usage);
      this.deps.logger(
        `chat ${model.id}: finish=${result.finishReason ?? "unknown"}${result.responseModel ? ` upstream=${result.responseModel}` : ""}`,
      );
    } catch (error) {
      if (token.isCancellationRequested || isAbortError(error)) {
        throw new vscode.CancellationError();
      }
      const failure = error instanceof Error ? error : new Error(String(error));
      const safeMessage = redactToken(failure.message, resolved.token);
      const safeFailure = safeMessage === failure.message
        ? failure
        : Object.assign(new Error(safeMessage), { name: failure.name });
      this.deps.usage.recordError(model.id, safeFailure);
      this.deps.logger(`chat ${model.id} failed: ${safeMessage}`);
      if (failure instanceof AxoCloudHttpError && failure.isAuthError) {
        void this.promptAuthError();
      } else if (
        (failure instanceof AxoCloudHttpError && failure.isRateLimited) ||
        (failure instanceof AxoCloudError && failure.code === "upstream_rate_limited")
      ) {
        void this.promptRateLimit(failure);
      }
      throw safeFailure;
    } finally {
      subscription.dispose();
    }
  }

  provideTokenCount(
    model: vscode.LanguageModelChatInformation,
    text: string | vscode.LanguageModelChatRequestMessage,
    token: vscode.CancellationToken,
  ): Promise<number> {
    void model;
    if (token.isCancellationRequested) return Promise.reject(new vscode.CancellationError());
    if (typeof text === "string") return Promise.resolve(estimateTextTokens(text));
    return Promise.resolve(countMessageTokens(text as unknown as ChatMessageLike));
  }

  async refreshModels(): Promise<{ count: number; token: ResolvedToken; error?: Error }> {
    const settings = this.deps.getSettings();
    const { baseUrl, error: baseUrlError } = this.resolveBaseUrl(settings);
    const resolved = await this.resolveCurrentToken();
    if (baseUrlError) return { count: 0, token: resolved, error: baseUrlError };
    const result = await this.catalog.load({ baseUrl, token: resolved.token, force: true });
    this.emitter.fire();
    return { count: result.models.length, token: resolved, error: result.error };
  }

  async getStatus(): Promise<AxoCloudStatus> {
    const settings = this.deps.getSettings();
    const { baseUrl, error: baseUrlError } = this.resolveBaseUrl(settings);
    const token = await this.resolveCurrentToken();
    return {
      settings,
      baseUrl,
      baseUrlError,
      token,
      cachedModels: this.catalog.peek()?.length ?? null,
      usage: this.deps.usage.get(),
    };
  }

  vendorId(): string {
    return AXO_CLOUD_VENDOR;
  }
}
