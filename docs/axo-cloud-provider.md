# Axo Cloud model provider

Axo Cloud exposes every provider/model configured on Axo Cloud (Cloudflare AI Gateway, direct
provider connections, and the `axo-auto/automodel` fallback policy) through one OpenAI-compatible
gateway. Pi and axod can use it as the host's model provider.

## Gateway contract

| Purpose | Base URL / endpoint |
|---|---|
| Aggregate gateway (all Cloud providers) | `https://axo.leostera.dev/inference/v1` |
| Aggregate models | `GET /inference/v1/models` (OpenAI list, ids `provider/model` + `axo-auto/automodel`) |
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
`axo_mp_…` bearer token and every request is still audit-logged with its token id, model, status,
and usage.

Upstream provider capacity (Cloudflare AI Gateway, Workers AI, direct providers, or the
`axo-auto/automodel` fallback chain) still applies independently. When an upstream provider
returns HTTP 429, the gateway surfaces it as an OpenAI error with HTTP 429, `type: "rate_limit_error"`,
and `code: "upstream_rate_limited"` (recorded as `upstream_rate_limited` in
the account activity audit log), clearly distinct from a gateway limit. The gateway does not
retry the same provider target in a loop: `axo-auto/automodel` advances once through the
configured fallback chain, and provider-pinned endpoints return the upstream 429 directly.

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

1. Resolves the token from `AXO_CLOUD_MODEL_TOKEN`, `--token-file`, or the local Pi `auth.json`.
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
| `AXO_RELAY_URL` | Axo origin; `<origin>/inference/v1` is used when `AXO_CLOUD_BASE_URL` is unset |
| `PI_CODING_AGENT_DIR` | Pi agent directory (default `~/.pi/agent`) |
| `<agent-dir>/auth.json` | Stored `axo-cloud` model token (`type: "api_key"`, mode `0600`) |
| `<agent-dir>/models.json` | `providers["axo-cloud"]` gateway URL and baseline model |
| `<agent-dir>/settings.json` | `defaultProvider` / `defaultModel` set by `axo provider use axo-cloud` |
| axod `model.provider` | `default` or `axo-cloud`; set by `axo provider use` |
