# RFD0103 - Axo: provider accounts and automatic routing

- Feature Name: `providers-multiaccount-fallback`
- Status: Implemented
- Author: leostera
- Start Date: 2026-12-21
- Document Type: Implementation snapshot
- Related: [RFD0102](RFD0102-cloud-ask-axo.md), [RFD0076](RFD0076-keyed-secrets-and-rotation.md)

## Summary

A cloud provider is a catalog of independently named accounts, not a credential slot. Each account has its own sealed credential, authenticated model catalog and default model/thinking. An account-wide routing policy names an explicit ordered primary and fallbacks. Auto keeps the virtual selection while recording the physical account/model that answered. Provider failures cool down only the failed physical target; cancellation never changes routing health.

## Motivation and guide

A person can connect OpenAI Personal through ChatGPT and OpenAI Work through an API key without replacing either credential. Settings → Providers follows Settings → Apps: provider sections contain named accounts, authentication badges, account-specific actions and Add account. Models are labeled `OpenAI · Personal`, not merged into one provider catalog.

For example, Auto routes a new turn to `Anthropic · Work / claude-opus-4-6`. A 429 places that exact target in a five-minute cooldown and advances to `OpenAI · Personal / gpt-5.4`. Tool follow-ups stay on OpenAI for the rest of that turn. The next turn reconsiders the ordered chain and skips the cooling target. Clearing cooldowns makes it eligible immediately. A pinned model starts with its explicit account and falls through configured fallbacks only when the policy is enabled.

## Reference

### Ownership and identities

`AxoAccountManager` owns `cloud_provider_accounts`, routing configuration and `cloud_provider_cooldowns` in its existing SQLite namespace. Provider-account UUIDs are distinct from the Axo account UUID. Every lookup binds provider and provider-account UUID; an ID from a different provider cannot select credentials. Public snapshots contain only labels, hints, capabilities, models, defaults and cooldown metadata. Keys, access/refresh tokens and upstream error bodies never cross the public boundary.

Provider accounts preserve generation checks around every asynchronous credential/catalog operation. A remove or credential replacement invalidates pending work before yielding. Catalog cache identity includes account ID, generation and credential identity: an API key cannot reuse a Codex subscription's catalog. OAuth flows are account-specific, so finishing a new login cannot overwrite or cancel another account's login.

Existing ChatGPT App accounts are linked individually under OpenAI. Provider removal does not revoke or remove the underlying App grant. Direct OpenAI API keys and device-code accounts can coexist with linked App accounts.

### Migration and compatibility

Startup imports each legacy provider row once into a stable UUID account, preserving sealed bytes, generation and timestamps. Opening migrated ciphertext uses its original sealing purpose until rewritten through the established Keyring API. Legacy source markers remain as migration provenance; a tombstone prevents a removed account from being reimported after restart. Explicit removal clears the migrated credential and its original source ciphertext so an older runtime cannot reuse a removed API key. No credential is recovered by guessing or weakening its protection.

The legacy default is translated into a pinned account-qualified selection. A borrowed ChatGPT App default waits durably for its original linked account to be available. An explicit prior App opt-out remains an opt-out. A default that is not currently discoverable is retained rather than replaced with another model. Legacy session selections bind to an unambiguous account before prompt acceptance; they never silently choose the first of several accounts. Legacy public fields remain an adapter for deployed consumers while account-aware web and runtime code use the new representation. Shared protocol updates alone do not require republishing clients that do not consume this settings behavior.

### Policy and dispatch

A physical target is `(provider, accountId, model)` with optional thinking. Duplicate physical targets are rejected even if their thinking levels differ. Auto uses `[primary, ...fallbacks]`; pinned routing uses the pinned target followed by configured nonduplicate fallbacks when enabled. The router never enumerates the full catalog to invent fallback routes. Thinking resolves from the step, then Auto policy/session settings as appropriate.

One turn owns a sticky physical route and a set of failed/attempted targets. A successful tool continuation may reuse its current route; a failed route cannot be attempted again in that turn. Missing/disconnected accounts and active cooldowns are skipped. A stream failure is a provider failure even if its SDK returned a message rather than throwing. User cancellation is checked before recording any cooldown and before choosing another route.

Failover must not duplicate user-visible partial responses or replay completed tool side effects. Provider progress can be buffered until a physical response completes; only the successful response enters the transcript and tool executor. Completed assistant/tool rounds remain in context when a later round fails. The final error includes a safe summary of tried targets. Assistant records identify the actual physical account/model, while the session keeps Auto selected.

Cooldowns persist target key, safe reason, optional HTTP status, failure and expiry timestamps. The default duration is 300,000 ms; 401/403 gets at least 900,000 ms. Explicit clear or a successful account test removes applicable cooldowns. Expired entries do not block a route. There is no budget estimator or local model delegation in this change.

## Invariants and validation

- Migration is idempotent and preserves credentials/defaults; removal never resurrects an imported or refreshing account.
- Account mutations, OAuth refresh and catalog caches cannot affect sibling accounts.
- Ordered failover visits each eligible failing target at most once per turn; successful continuations retain the physical route.
- Cancellation causes neither a cooldown nor another provider dispatch.
- Tool side effects are not automatically replayed after an uncertain outcome.
- Protocol schemas reject duplicate targets and secret-bearing public payloads.

`specs/inference/cloud-routing.spock` models bounded route order, stickiness, cooldown skipping and cancellation with unsafe controls. Protocol, Worker migration/catalog/runtime tests and web model/browser tests exercise the concrete boundaries. All affected typechecks, site build, core suites and a zero-new-semguard comparison gate integration. Cloudflare Workers Builds deploys the exact integrated main commit after coordination; public health/commit and referenced assets are verified. Unchanged native clients are not rebuilt, restarted or reinstalled.

## Drawbacks and alternatives

Buffering physical responses reduces immediate token streaming but avoids exposing abandoned partial answers or duplicated tool calls. Persisted cooldown writes add cross-object work on provider errors, not on every token. Explicit chains require setup but make cost and cross-account routing predictable.

Keeping one slot per provider is simpler but loses independent account identity. A merged model catalog hides authentication differences and can select unavailable models. Automatically trying every connected model is convenient but creates surprising cost and data routing, so only configured targets participate. Volatile cooldowns are simpler but hammer failed providers after eviction. Native client redesign, budget pacing, automatic local delegation and external-action replay remain out of scope.
