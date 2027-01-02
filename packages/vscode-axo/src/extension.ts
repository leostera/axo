import * as vscode from "vscode";
import {
  AXO_CLOUD_AUTOMODEL_ID,
  AXO_CLOUD_PROVIDER_NAME,
  AXO_CLOUD_VENDOR,
  DEFAULT_AXO_CLOUD_BASE_URL,
  TOKEN_SECRET_KEY,
} from "./constants.ts";
import { maskToken } from "./config.ts";
import { AxoCloudHttpError } from "./errors.ts";
import { AxoLanguageModelChatProvider, type AxoCloudSettings } from "./provider.ts";
import { UsageTracker } from "./status.ts";

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel(AXO_CLOUD_PROVIDER_NAME);
  const logger = (message: string): void => {
    output.appendLine(`[${new Date().toISOString()}] ${message}`);
  };
  const usage = new UsageTracker();

  const getSettings = (): AxoCloudSettings => {
    const config = vscode.workspace.getConfiguration("axoCloud");
    return {
      baseUrl: config.get<string>("baseUrl", DEFAULT_AXO_CLOUD_BASE_URL),
      defaultModel: config.get<string>("defaultModel", AXO_CLOUD_AUTOMODEL_ID),
    };
  };

  const provider = new AxoLanguageModelChatProvider({
    secrets: context.secrets,
    getSettings,
    logger,
    usage,
  });

  context.subscriptions.push(
    output,
    provider,
    vscode.lm.registerLanguageModelChatProvider(AXO_CLOUD_VENDOR, provider),
  );

  const setModelToken = vscode.commands.registerCommand("axoCloud.setModelToken", async () => {
    const value = await vscode.window.showInputBox({
      title: "Axo Cloud Model Token",
      prompt: "Paste an axo_mp_… model token. It is stored in VS Code SecretStorage.",
      placeHolder: "axo_mp_…",
      password: true,
      ignoreFocusOut: true,
      validateInput: input => (input.trim().length === 0 ? "Token must not be empty" : undefined),
    });
    if (value === undefined) return;
    const token = value.trim();
    await context.secrets.store(TOKEN_SECRET_KEY, token);
    provider.resetPrompts();
    logger(`Stored Axo Cloud model token in SecretStorage (${maskToken(token)})`);
    const result = await provider.refreshModels();
    if (result.error) {
      logger(`Model refresh after setting token failed: ${result.error.message}`);
      vscode.window.showWarningMessage(`Axo Cloud model token saved, but model refresh failed: ${result.error.message}`);
      return;
    }
    vscode.window.showInformationMessage(
      `Axo Cloud model token saved. ${result.count} model${result.count === 1 ? "" : "s"} available.`,
    );
  });

  const clearModelToken = vscode.commands.registerCommand("axoCloud.clearModelToken", async () => {
    await context.secrets.delete(TOKEN_SECRET_KEY);
    provider.resetPrompts();
    provider.notifyModelsChanged();
    logger("Cleared Axo Cloud model token from SecretStorage");
    vscode.window.showInformationMessage("Axo Cloud model token cleared from VS Code SecretStorage.");
  });

  const refreshModels = vscode.commands.registerCommand("axoCloud.refreshModels", async () => {
    const result = await provider.refreshModels();
    if (result.token.token === null) {
      logger("Model refresh skipped: no model token configured");
      const choice = await vscode.window.showWarningMessage(
        "Axo Cloud model token is not configured. Set AXO_CLOUD_MODEL_TOKEN, run `axo models token create --name <host>`, or store one in VS Code.",
        "Set Model Token",
      );
      if (choice === "Set Model Token") await vscode.commands.executeCommand("axoCloud.setModelToken");
      return;
    }
    if (result.error) {
      logger(`Model refresh failed: ${result.error.message}`);
      if (result.error instanceof AxoCloudHttpError && result.error.isAuthError) {
        const choice = await vscode.window.showWarningMessage(
          `Axo Cloud model refresh failed: ${result.error.message}`,
          "Set Model Token",
        );
        if (choice === "Set Model Token") await vscode.commands.executeCommand("axoCloud.setModelToken");
      } else {
        vscode.window.showWarningMessage(`Axo Cloud model refresh failed: ${result.error.message}`);
      }
      return;
    }
    logger(`Refreshed Axo Cloud catalog: ${result.count} models (token source: ${result.token.source})`);
    vscode.window.showInformationMessage(
      `Refreshed Axo Cloud catalog: ${result.count} model${result.count === 1 ? "" : "s"} available.`,
    );
  });

  const showStatus = vscode.commands.registerCommand("axoCloud.showStatus", async () => {
    const status = await provider.getStatus();
    const tokenLine = status.token.token
      ? `${status.token.source} (${maskToken(status.token.token)})`
      : "not configured";
    const lines = [
      `Axo Cloud status`,
      `Base URL: ${status.baseUrl}${status.baseUrlError ? ` (invalid setting: ${status.baseUrlError.message})` : ""}`,
      `Default model: ${status.settings.defaultModel}`,
      `Token: ${tokenLine}`,
      `Cached models: ${status.cachedModels === null ? "not loaded" : status.cachedModels}`,
      `Requests: ${status.usage.requests} (errors: ${status.usage.errors})`,
      `Tokens: prompt=${status.usage.promptTokens} completion=${status.usage.completionTokens} total=${status.usage.totalTokens}`,
      `Last model: ${status.usage.lastModel ?? "none"}`,
      `Last error: ${status.usage.lastError ?? "none"}`,
    ];
    for (const line of lines) logger(line);
    output.show(true);
    vscode.window.showInformationMessage(
      `Axo Cloud: ${tokenLine} · ${status.baseUrl} · ${status.cachedModels === null ? "catalog not loaded" : `${status.cachedModels} cached models`} · ${status.usage.requests} requests, ${status.usage.totalTokens} tokens`,
    );
  });

  const configListener = vscode.workspace.onDidChangeConfiguration(event => {
    if (!event.affectsConfiguration("axoCloud")) return;
    logger("Axo Cloud settings changed; refreshing model list");
    provider.resetPrompts();
    provider.notifyModelsChanged();
  });

  const secretListener = context.secrets.onDidChange(event => {
    if (event.key !== TOKEN_SECRET_KEY) return;
    logger("Axo Cloud model token changed in SecretStorage");
    provider.resetPrompts();
    provider.notifyModelsChanged();
  });

  context.subscriptions.push(setModelToken, clearModelToken, refreshModels, showStatus, configListener, secretListener);
}

export function deactivate(): void {
  // Subscriptions registered on the extension context are disposed by VS Code.
}
