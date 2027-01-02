# Axo Cloud model provider

Axo Cloud exposes every provider/model configured on Axo Cloud (OpenAI, Anthropic, Grok/xAI,
Google Gemini, Cloudflare AI Gateway, and the `axo-auto/automodel` fallback policy) through one
OpenAI-compatible gateway. Pi and axod can use it as the host's model provider.

## Gateway contract

| Purpose | Base URL / endpoint |
|---|---|
| Aggregate gateway (all Cloud providers) | `https://axo.leostera.dev/inference/v1` |
| Aggregate models | `GET /inference/v1/models` (OpenAI list; ids `provider/model`, or `provider:accountId/model` for multi-account providers, plus `axo-auto/automodel`) |
| Aggregate chat | `POST /inference/v1/chat/completions` (streaming SSE, tools, `reasoning_content`, `stream_options.include_usage`) |
| Provider-pinned gateway | `https://axo.leostera.dev/inference/providers/:provider/v1` |
| Provider-pinned models | `GET /inference/providers/:provider/v1/models` (bare ids) |
| Provider-pinned chat | `POST /inference/providers/:provider/v1/chat/completions` (bare id or `provider/model`) |
| Account model tokens | `GET/POST /api/v1/account/model-tokens`, `DELETE /api/v1/account/model-tokens/:id` |

Both gateways authenticate with `Authorization: Bearer axo_mp_…` (a model token). Account token
management authenticates with the existing Axo account session (`Authorization: Bearer axo1.…`).
Model tokens are shown once at creation; list/revoke never return the secret.

## Limits

The Axo Cloud gateway imposes **no rate or concurrency limit** of its own on model inference or
catalog requests (`/inference/v1/*` and `/inference/providers/:provider/v1/*`). There are no
per-token or per-account gateway caps, no gateway-side concurrency leases, and no gateway 429
codes (`rate_limit_exceeded` / `concurrency_limit_exceeded`). Token auth still validates the
`axo_mp_…` bearer token, and every request is still audit-logged under service `model_gateway`:
chat requests record the token id, requested/resolved model, HTTP status, outcome, and usage when
available; catalog requests record the token id and status.

Upstream provider capacity (Cloudflare AI Gateway, Workers AI, direct providers, or the
`axo-auto/automodel` fallback chain) still applies independently. When an upstream provider
returns HTTP 429, the gateway surfaces it as an OpenAI error with HTTP 429, `type: "rate_limit_error"`,
and `code: "upstream_rate_limited"` (recorded as `upstream_rate_limited` in
the account activity audit log), clearly distinct from a gateway limit. The gateway does not
retry the same provider target in a loop: `axo-auto/automodel` advances once through the
configured fallback chain, and provider-pinned endpoints return the upstream 429 directly.

## Model policies (allowed / forbidden models)

Each connected Cloud provider account can restrict which models Axo Cloud may use. Policies are
stored per provider account and are included in the provider settings snapshot as
`account.modelPolicy: { allowed: string[], forbidden: string[] }`.

- **Matching semantics:** each entry is an exact model id or a glob pattern. `*` matches zero or
  more characters (including `/` and `:`), `?` matches exactly one character; matching is anchored
  to the whole model id and case-sensitive. There is no regex or negation syntax. Patterns are
  trimmed and deduplicated; up to 32 patterns per list and 128 characters per pattern.
- **Precedence:** `forbidden` always wins. If `allowed` is non-empty, a model must match an allowed
  pattern (and not match any forbidden pattern). If both lists are empty, the account is
  unrestricted; existing accounts default to empty lists.
- **API:** `POST /api/v1/account/providers` with
  `{ "op": "setModelPolicy", "provider": "cloudflare", "accountId": "<uuid>", "allowed": [...], "forbidden": [...] }`.
  `accountId` may be omitted when the provider has exactly one connected account. `allowedModels` /
  `forbiddenModels` and a nested `modelPolicy` object are accepted as aliases; sending empty arrays
  clears the restriction. The response is the updated provider settings snapshot.
- **UI:** Settings → Providers → select a provider → account → **Model policy** (one pattern per line
  or comma-separated; empty means no restriction).
- **Catalog:** `GET /inference/v1/models` and `GET /inference/providers/:provider/v1/models` omit
  forbidden models and, when an allowlist is set, list only allowed models. `axo-auto/automodel`
  remains the virtual auto entry; its candidate and fallback chain is filtered by each account's
  policy at request time.
- **Requests:** `POST .../chat/completions` rejects a forbidden or non-allowed model of a pinned
  provider or explicit aggregate model before contacting the upstream provider with HTTP 403
  `{ "error": { "type": "permission_error", "code": "model_not_allowed", "message": "Model \"…\" is forbidden by the <provider> model policy." } }`
  (or `is not in the allowed models for provider <provider>`). The rejection is recorded in the
  account activity audit log as `model_not_allowed`.
- **Auto and fallback:** `axo-auto/automodel` never routes to or falls back onto a disallowed model,
  including after an upstream 429 (`upstream_rate_limited`). If no configured target is allowed,
  the gateway returns HTTP 403 `model_not_allowed` rather than bypassing policy; if no auto route is
  configured at all, it keeps returning HTTP 503 `no_routes_configured`.

## 1. Mint a model token

On a host with an Axo account session (macOS Keychain item `dev.leostera.axo.access` /
`dev.leostera.axo.phone.access`, account `session-token`), or with `AXO_SESSION_TOKEN` set:

```sh
axo models token create --name my-laptop
```

This mints the token, stores it in Pi's `auth.json` (mode `0600`) under provider `axo-cloud`
(and any `--provider <slug>` entries), writes the `axo-cloud` entry in `models.json`, and prints
the token once together with the fresh-host `export` lines:

```sh
export AXO_CLOUD_BASE_URL=https://axo.leostera.dev/inference/v1
export AXO_CLOUD_MODEL_TOKEN=axo_mp_…
```

If the host has no account session, pass one explicitly (or export `AXO_SESSION_TOKEN`):

```sh
axo models token create --name my-laptop --session-token "axo1.<account>.<secret>"
```

List tokens without secrets and revoke by id:

```sh
axo models token list
axo models token revoke --id <token-id>
```

## 2. Enable Axo Cloud on a host

Single command:

```sh
axo provider use axo-cloud
```

It:

1. Resolves the token from `--token-file`, `AXO_CLOUD_MODEL_TOKEN`, or the local Pi `auth.json`.
2. Verifies the token against `GET <gateway>/models` when the gateway is reachable.
3. Stores the token in Pi `auth.json`, writes the `axo-cloud` provider in `models.json`
   (`api: "openai-completions"`, baseline `axo-auto/automodel` model), and sets
   `defaultProvider: "axo-cloud"` / `defaultModel: "axo-auto/automodel"` in Pi `settings.json`.
4. Sets the axod daemon setting `model.provider=axo-cloud` over the local socket so new Sessions
   launch Pi with `--provider axo-cloud --model axo-auto/automodel` (existing Sessions keep their
   recorded model). Use `--no-daemon` to configure Pi files only.

On a fresh host, copy the token from `axo models token create` and run:

```sh
export AXO_CLOUD_MODEL_TOKEN=axo_mp_…
export AXO_CLOUD_BASE_URL=https://axo.leostera.dev/inference/v1
axo provider use axo-cloud
```

To stop selecting Axo Cloud on that host (the stored token remains available):

```sh
axo provider use default
axo provider status
```

## 3. Verify with a smoke prompt

```sh
pi --provider axo-cloud --model axo-auto/automodel -p "Reply with OK"
```

Or start a new Session from Axo; it opens on Axo Cloud / `axo-auto/automodel`. Inside Pi,
`/axo-models-refresh` forces a fresh `GET /models` catalog without upgrading the harness;
otherwise the catalog is cached for 5 minutes and restored offline from Pi's model store.

## Provider-pinned entries (optional)

The aggregate provider is recommended because it exposes every Cloud provider and the automodel
fallback under one entry. If a harness needs bare upstream model ids, set:

```sh
export AXO_CLOUD_PINNED_PROVIDERS=anthropic,cloudflare-ai-gateway
```

pi-axo then also registers `axo-cloud-anthropic`, `axo-cloud-cloudflare-ai-gateway`, etc., each
pointing at `/inference/providers/:provider/v1` with bare model ids. Slugs are case-insensitive;
multi-account providers also accept `<provider>--<uuid>` or `<provider>:<uuid>` (matching the
gateway's `parsePinnedProviderSlug`). Store the token for those entries with
`axo models token create --name <host> --provider anthropic --provider cloudflare-ai-gateway`
(or set the same `AXO_CLOUD_MODEL_TOKEN` for all entries).

## Configuration reference

| Variable / file | Purpose |
|---|---|
| `AXO_CLOUD_MODEL_TOKEN` | `axo_mp_…` bearer token for the gateway |
| `AXO_CLOUD_BASE_URL` | Gateway base URL override (default `https://axo.leostera.dev/inference/v1`; loopback `http://` allowed) |
| `AXO_CLOUD_PINNED_PROVIDERS` | Comma-separated provider slugs to register pinned providers |
| `AXO_RELAY_URL` | Axo origin for account API calls; `<origin>/inference/v1` is the gateway fallback when `AXO_CLOUD_BASE_URL` is unset |
| `AXO_SESSION_TOKEN` | `axo1.…` account session token for `axo models token` commands (otherwise macOS Keychain) |
| `PI_CODING_AGENT_DIR` | Pi agent directory (default `~/.pi/agent`) |
| `<agent-dir>/auth.json` | Stored `axo-cloud` model token (`type: "api_key"`, mode `0600`) |
| `<agent-dir>/models.json` | `providers["axo-cloud"]` gateway URL and baseline model |
| `<agent-dir>/settings.json` | `defaultProvider` / `defaultModel` set by `axo provider use axo-cloud` |
| axod `model.provider` | `default` or `axo-cloud`; set by `axo provider use` |
