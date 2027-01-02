# Axo API Worker package

This package owns the API Worker handler, Durable Object implementations, routing/domain logic, and their tests. The unified public deployment shim and Cloudflare configuration live in `sites/axo.leostera.dev`. Shared request/result schemas live in [`@axo/protocol`](../axo-api/README.md).

Account API routes live under `/api/v1/account/*` and `/api/v1/accounts/*` and require an account session; sign-in lives under `/api/auth/*`; host pairing redemption is `POST /api/v1/host-pairings/redeem`. The Worker also serves `/api/health`, the account-wide MCP endpoints (`/mcp` and focused profiles), MCP OAuth discovery/authorization, the OpenAI-compatible Axo Cloud gateway (`/inference/v1/*` and `/inference/providers/:provider/v1/*`), and signed mcpfs webhooks. Static assets, `/cdn/*`, `/install`, `/s/*`, `/api/downloads` and public share routes are served by the site shim in `sites/axo.leostera.dev`.

Pairing, host records and revocation live in the per-account `AxoAccountManager`; its deployment export keeps the `AxoAccountDirectory` Durable Object name so existing account rows stay in the same SQLite namespace. A sharded pairing-code index is routing-only; it does not own account data. Each paired host has one `AxoHostDO`: its socket (`AxoHostRelay`, the base class: admission, lease, fragments, shares), its Session index, and protocol 3's client sockets (RFD0032).

## Sign-in: Cloudflare OAuth, sessions of our own

Anyone with a Cloudflare account can sign in; there is no allowlist. The Worker runs the OAuth authorization-code flow with PKCE (`src/auth/login.ts`, `oauth-cloudflare.ts`) and then issues its own session, so the same code serves the web app and the phone.

- **Start** (`GET /api/auth/cloudflare/start`): seals the PKCE verifier, a nonce and an expiry into the OAuth `state` (AES-GCM, bound to its purpose) and sets a flow cookie holding the nonce. The callback must present both, so a callback link an attacker started cannot sign anyone else in.
- **Callback** (`GET /api/auth/cloudflare/callback`): exchanges the code, reads the user's profile, maps the provider-qualified subject to a random account ID (`AxoIdentityIndex`; never by email) and answers by client. The web gets a session cookie and a redirect to `/app`. The phone (`?client=native&challenge=<S256 of a secret it keeps>`) gets a one-time code on `axo://auth/callback`; the redirect is fixed, not chosen by the caller.
- **Token** (`POST /api/auth/token`): the app trades `{code, verifier}` for a session token. The code lives 60 seconds in the account's Durable Object, works once, and a wrong verifier burns it.
- **Sessions** (`src/auth/session.ts`): `axo1.<account>.<secret>` with a 256-bit secret; only an HMAC of it is stored, per account (at most 20; the oldest make room). 30 days on the web, 90 on the phone. `POST /api/auth/logout` ends exactly that sign-in, and its open sockets: each holds a five-minute sign-in lease, and past it the account confirms the sign-in again before the socket reads or receives another frame ([RFD0071](../../docs/rfds/RFD0071-socket-sign-in-leases.md)). A revoked Mac's sockets end the same way. `requireAccount` is the one place a request becomes an account: an `Authorization: Bearer` header decides alone (a bad one is refused, not replaced by a cookie), otherwise the `__Host-axo_session` cookie, which may only change state or open a relay from the app's own `Origin`.
- **Limits**: start, callback and token are rate limited per source (an IPv4 address or an IPv6 /64), never globally, so no one can use them up for everyone.

Bindings (declared in `sites/axo.leostera.dev/cloudflare.config.ts`; values are set on the Worker, never in the repo): `OAUTH_CLIENT_ID` and `OAUTH_CLIENT_SECRET` for the Cloudflare OAuth client (callback `https://axo.leostera.dev/api/auth/cloudflare/callback`, scope `user-details.read`), and `SESSION_SECRET` (at least 32 bytes), key 0 of the keys every session hash, login code, sealed state and grant, pairing code and host credential is made with. Without them, sign-in answers 503. `SECRET_KEYS` rotates them ([RFD0076](../../docs/rfds/RFD0076-keyed-secrets-and-rotation.md)): `{"current":{"id":1,"secret":"…"},"previous":{"id":0}}` makes new hashes and seals with key 1 (each derived per purpose) while key 0's still verify; a Mac's credential moves to the current key at its next sign-in.

## Integrations: mcpfs, providers and retired Axo Apps

Legacy built-in external Axo Apps were retired in RFD0104 Phase 3. Their old `/api/v1/account/apps*` routes now answer with retirement guidance, and external integrations live in first-class `mcpfs` instead. Account routes under `/api/v1/account/mcpfs/*` manage status, servers, tool discovery, UI resources, tool calls, connect/reconnect/sync/disconnect and the isolated OAuth flow; signed inbound events arrive at `/api/v1/webhooks/mcpfs/:accountId/:hookId` (RFD0104/RFD0105). `codemode.apps.*` remains the script surface for account primitives (`hosts.list`, `bash.run`, `computer.run`, assets and notifications) and legacy tool calls are rejected with migration guidance.

Axo Cloud provider connections are account-scoped under `/api/v1/account/providers` (RFD0103). Model tokens for the inference gateway are managed under `/api/v1/account/model-tokens`; tokens are shown once at creation and list/revoke never return the secret. See [Axo Cloud model provider](../../docs/axo-cloud-provider.md) for the gateway contract and limits.

Hosts never sign in: they pair. `/api/v1/host-pairings/redeem` and `/api/v1/accounts/:account/hosts/:host/daemon` authenticate with the pairing code and the per-host credential. The public site at `axo.leostera.dev` serves the landing page, web app, downloads and shared sessions from the same origin as `/api/auth/me` and the account APIs. The legacy `app.axo.leostera.dev` and `api.axo.leostera.dev` Workers and Access applications have been removed, and their site-shim code is deleted. No legacy host records have been migrated; this change did not issue Durable Object namespace tombstones.

## Codemode run budgets

`apps_run` accepts optional per-invocation limits:

```js
{ code: "async () => (await codemode.bash.run({host: 'self', command: 'echo hello'})).stdout",
  limits: { timeoutMs: 10000, maxToolCalls: 2, maxConcurrentCalls: 1, maxOutputBytes: 65536 } }
```

Defaults and hard ceilings are five minutes, 100 tool calls, four concurrent calls and 1 MiB of UTF-8 JSON output **including console logs**. All fields are optional positive integers; invalid/unknown/above-ceiling values are rejected, not clamped. A call budget counts tool invocations, not a provider tool's individual HTTP requests. Smaller budgets cannot increase any host/provider limit. There is up to ten seconds of owned cleanup beyond execution time; an outer agent harness still needs its own sufficiently long timeout.

Await every tool call. Returning with unfinished calls is an uncertain error, not a way to launch background jobs. Ending/timing out closes admission, rejects queued calls and cancels supported in-flight work. Target-Mac cancellation requires Axo 0.60; older hosts retain their capped per-operation timeout. Bash cancellation kills/reaps its command group. Already-dispatched external writes or computer actions **may have run**: cancellation is not rollback and uncertain actions are never retried automatically. CPU/memory quotas and durable background jobs are separate features. See [RFD0050](../../docs/rfds/RFD0050-codemode-run-limits.md).

## Local inference

Current Axo ships no local inference runtime: `axod` refuses every `ai.*` request with `this Axo does not run local models; use a cloud model instead`. The Worker still accepts `codemode.ai.*` calls for compatibility, but a current host refuses them; use the Axo Cloud model gateway (`/inference/v1/*`) instead. See [Axo Cloud model provider](../../docs/axo-cloud-provider.md).

## Development and validation

From the repository root:

```sh
pnpm install
pnpm --dir packages/axo-api-worker run typecheck
pnpm --dir sites/axo.leostera.dev run typecheck
pnpm --dir sites/axo.leostera.dev test
pnpm --dir packages/axo-api-worker run test:core
pnpm --dir packages/axo-api-worker run test:relay
```

The site typecheck generates Cloudflare binding types before checking this package. Tests run under Node's test runner with Miniflare/workerd; they do not contact a deployed API or use the production daemon or LaunchAgent. `test:relay` builds a local `axod` and fixture binaries and exercises the real Worker against them.
