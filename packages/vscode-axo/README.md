# vscode-axo

VS Code language model provider for **Axo Cloud**, so VS Code's built-in Chat and Agent model picker can use the Axo Cloud gateway (`https://axo.leostera.dev/inference/v1`).

## Requirements

- VS Code 1.106 or newer (uses the stable `LanguageModelChatProvider` API and `LanguageModelDataPart` image input).
- An Axo Cloud model token (`axo_mp_…`). Mint one with `axo models token create --name <host>` or in Axo Cloud account settings.

## Install (local VSIX)

```sh
pnpm --filter vscode-axo test
pnpm --filter vscode-axo run package
code --install-extension packages/vscode-axo/dist/vscode-axo.vsix --force
```

The extension is not published to the VS Code Marketplace or Open VSX; publishing is a human approval/credential gate.

## Use

1. Open VS Code Chat / Agent and pick a model under **Axo Cloud**. `axo-auto/automodel` is listed first; the full gateway catalog (`/models`) is fetched and cached for 5 minutes.
2. Set a token in any of these ways (first match wins):
   - Command **Axo: Set Model Token** (stored in VS Code SecretStorage).
   - Environment variable `AXO_CLOUD_MODEL_TOKEN`.
   - Pi's `~/.pi/agent/auth.json` `axo-cloud` entry (what `axo models token create` writes; `PI_CODING_AGENT_DIR` overrides the directory).
3. Run **Axo: Refresh Models** to force a fresh `GET /models` catalog.
4. Run **Axo: Show Status** for the base URL, token source, cached model count, and request/token usage. Logs go to the **Axo Cloud** output channel.

## Settings

| Setting | Default | Description |
|---|---|---|
| `axoCloud.baseUrl` | `https://axo.leostera.dev/inference/v1` | Application-scoped gateway base URL (workspace settings cannot override it, so a repo cannot redirect the bearer token). Leave at default to honor `AXO_CLOUD_BASE_URL`, `AXO_RELAY_URL`, and `~/.pi/agent/models.json`. Non-default values require HTTPS (loopback `http://` allowed). |
| `axoCloud.defaultModel` | `axo-auto/automodel` | Application-scoped model shown first in the picker and used as the fallback when the catalog is unavailable. |

## Commands

- **Axo: Set Model Token** (`axoCloud.setModelToken`)
- **Axo: Clear Model Token** (`axoCloud.clearModelToken`)
- **Axo: Refresh Models** (`axoCloud.refreshModels`)
- **Axo: Show Status** (`axoCloud.showStatus`)

## How it integrates with VS Code's built-in agent

The extension contributes a `languageModelChatProviders` entry (`vendor: "axo-cloud"`, display name `Axo Cloud`) and registers an `AxoLanguageModelChatProvider` with `vscode.lm.registerLanguageModelChatProvider("axo-cloud", provider)` during activation (`onLanguageModelChatProvider:axo-cloud`). VS Code then lists the models from `provideLanguageModelChatInformation` in the built-in Chat/Agent model picker and routes requests to `provideLanguageModelChatResponse`.

Requests are sent to `POST /chat/completions` with `stream: true`, `stream_options.include_usage: true`, tools, `tool_choice`, and `max_tokens`. The provider:

- Streams SSE text deltas as `LanguageModelTextPart`.
- Accumulates streamed `tool_calls` by index and emits `LanguageModelToolCallPart` with parsed JSON arguments; tool results round-trip as OpenAI `role: "tool"` messages.
- Converts VS Code system messages (role 3) to OpenAI `system` messages and prior assistant thinking parts back into `reasoning_content` (never leaking them into visible text).
- Converts VS Code images (`LanguageModelDataPart`) to base64 `data:` image URLs (the gateway only accepts base64 data URIs); `image/jpg` is normalized to `image/jpeg`.
- Emits `reasoning_content` deltas as `LanguageModelThinkingPart` when the running VS Code build exposes it; otherwise reasoning is omitted from the chat UI.
- Honors cancellation tokens, bounds chat requests with response-header (120s) and idle-stream (120s) timeouts, rejects truncated streams missing `finish_reason`/`[DONE]`, backs off failed catalog fetches for 30s, surfaces `401/403` with a **Set Model Token** prompt (non-silent resolution only), and reports `429 upstream_rate_limited` (including `Retry-After`) distinctly.
- Approximates token counts in `provideTokenCount` (about 4 characters per token, 85 tokens per image) and logs gateway-reported usage. Because the gateway `/models` list currently returns only `id`/`object`/`created`/`owned_by` (matching pi-axo), every model advertises image input and tool calling and defaults to a 200k context / 16k output window until the gateway exposes per-model metadata.

## Development

```sh
pnpm --filter vscode-axo run typecheck
pnpm --filter vscode-axo run build
pnpm --filter vscode-axo test
pnpm --filter vscode-axo run package
```

`scripts/build.mjs` bundles `src/extension.ts` with esbuild to `dist/extension.cjs` (CommonJS, `vscode` external). `pnpm run package` produces `dist/vscode-axo.vsix`.
