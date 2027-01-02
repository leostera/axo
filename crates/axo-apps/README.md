# axo-apps

The apps extension of axod (RFD0016, RFD0034): `axo.apps.*` on `axod.sock`. A Session's calls to
the account's script host (list, search, run, log, and legacy add/remove/sign-in) go up the relay unchanged, and
the account's answer or error comes back as is. Legacy built-in external Axo Apps were retired in
RFD0104 Phase 3; external integrations now live in `mcpfs`, and `add`/`remove` return retirement guidance. A call is sent once; a dropped relay or a late
answer fails it as may-have-run. A caller that gives up stops the wait; the account's call runs on.

It holds no state and knows nothing of Sessions beyond checking that `sessionId` names one.

Tests: `cargo test -p axo-apps`; the Mac's half end to end in
`cargo test -p axod --test conformance_relay`, and through the real Worker in
`pnpm --dir packages/axo-api-worker run test:relay`.
