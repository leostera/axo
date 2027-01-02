# `@axo/app`

Browser-safe client helpers for Axo's account-scoped host/session API and host relay. HTTP requests use browser-managed credentials (`credentials: include`) and do not carry tokens from application code. WebSocket connections negotiate protocol 2 (one account socket to the ClientDO) or protocol 3 (per-host HostDO sockets with fallback to 2), validate event envelopes and host-generation fences, and acknowledge relay frames to maintain bounded delivery credits. The v1 event/session schemas remain shared with older clients.

The package deliberately has no terminal transcript or command persistence. Terminal bytes are dispatched to the caller only as live `terminal.output` events; controls are sent directly over the authorized host relay.

## Development

```sh
pnpm install
pnpm --dir packages/axo-app test
```

`RemoteAxoApi` accepts an API origin, with optional fetch and WebSocket factories for isolated tests. The canonical public origin is `https://axo.leostera.dev`. The client uses the same-origin account-scoped host and relay endpoints at `/api/v1/account/hosts`; browser-managed Axo session cookies authorize host discovery, session metadata, and relay apps. The retired app/API subdomains and the legacy global `private-fleet` host routes are not used by this product client.
