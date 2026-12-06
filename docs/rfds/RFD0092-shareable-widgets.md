# RFD0092 - Axo: shareable widgets and visible sharing

- Feature Name: `shareable-widgets`
- Status: Implemented
- Author: leostera
- Start Date: 2026-12-06
- Document Type: Implementation design
- Amends: [RFD0059](RFD0059-webviews.md), [RFD0030](RFD0030-assets.md)

## Summary

Call the agent's interactive output a **widget**. Newly created widgets have an
unlisted public `/w/<hex>` link and remain sandboxed. A standalone widget fills
the viewport; its only Axo chrome is a small floating top-left **Built with Axo**
badge. Explicitly confirmed, unredacted Session shares preserve immutable copies
of their widgets. `/axo-share` reports its progress and result in the conversation,
including on web and iOS, rather than only through Pi-local notifications.

This changes the publication policy for new widgets, not generic account assets.
The person explicitly accepted public new-widget links and widget copies within
confirmed Session shares. Existing private assets are not bulk-published. Any
publication confirmation remains the person's decision; the agent cannot answer it.

## Motivation and guide

An interactive diagram should work on a narrow phone, a wide desktop, in a shared
conversation and as a standalone link. A recipient should not need the author's
sign-in, nor see a frame pretending the widget is an Axo application window.
A share command that spends time redacting and uploading without telling the web
or phone user what is happening is an incomplete command, even if Pi prints a toast.

The agent calls `widget({title, alt, html | path, height?})`. Its result names an
immutable HTML asset and a public `/w/<64 lowercase hex>` URL. SHA-256 remains the
content identity; the URL does not repeat the `sha256:` discriminator. The tool
explicitly warns that its new link is public: it is not a place for secrets.

`/axo-share --no-redact` prepares the ordinary share view without scrubbing text or
consulting a classifier/redaction model. It includes referenced successful widgets.
The person sees the mode and widget inclusion in a publication request on any client.
`--dry-run` is orthogonal and never publishes. The existing redacted default remains;
unreviewed widget HTML/JavaScript cannot honestly be described as redacted, so that
mode omits widgets and states the omission before confirmation.

A single status card progresses through Preparing, Redacting when selected, Awaiting
approval, Publishing and Shared. Shared offers Open and Copy link. Cancelled, failed
and uncertain outcomes remain visible. No agent turn or fabricated assistant message
is needed to report a command's result.

## Reference contract

### Widget identity, publication and access

The user-facing tool is `widget`, not two competing tools. Historical `webview`
results must still render. Keep the existing `details.webview = 1` discriminator
and stored `sha256:<hex>` references so installed clients and historical transcripts
continue to understand the wire representation. This is a persisted contract, not
an additional agent-facing alias.

The existing local storage method receives an explicit optional `public: true`
from the new tool. Absence means private, preserving older callers' behavior.
Authorization still binds the calling process to its Session; paths must remain
within that Session after symlink resolution. Uploads retain their content hash,
account ownership, byte bounds and quotas. Only this explicit widget publication
copies the owned HTML into the public-widget keyspace; uploading arbitrary
`text/html` is not publication authority.

`GET /api/public-widgets/<hex>` returns only explicitly published widget bytes.
All HTML asset endpoints, public or private, return **attachment**, `nosniff` and
restrictive sandbox CSP; they never execute a document on Axo's origin. `/w/<hex>`
is the trusted viewer shell which fetches the bytes and places them inside an
opaque-origin `sandbox="allow-scripts"` frame. No cookies, storage, account API,
parent DOM access, popups, or messages to the agent are granted. Old literal and
percent-encoded `sha256:` links remain readable. A historical private widget may
still be opened by its signed-in owner; that fallback does not make it public.

Global widget publication and publishing a widget inside a Session share are
independent decisions. Deleting a Session share hides its copies; it need not
revoke an independently published standalone widget. Deleting a private asset
must not tear a published immutable share.

### Responsive presentation

CSS variables remain the primary interface: `--fg`, `--bg`, `--muted`, `--accent`,
`--border`, `--font`, `--mono`, and `--radius`. JavaScript drawing code can inspect
`window.axoWidget.environment` with `{version: 1, colorScheme, reducedMotion}`.
An `axo:environment` CustomEvent announces changes. Theme changes update the page
without reloading its interaction state. This is presentation context, never an
account credential or a trusted authorization signal; page scripts control their
own realm regardless of how the object is exposed.

Layout follows the actual iframe/container width through CSS/container queries or
`ResizeObserver`, not device names or screen-width sniffing. Tool guidance requires
phone/tablet/desktop layouts, no accidental horizontal clipping, keyboard focus,
usable touch controls, reduced-motion support and text contrast in both themes
(4.5:1 for ordinary text). A full-screen standalone frame follows the viewport,
not an in-chat content-height clamp. Inline widgets retain a small app-drawn
provenance caption outside the sandbox.

### Shared widget snapshots

A shared tool may carry a validated `page` with the established widget metadata.
Only successful stored results count; tool arguments alone never authorize HTML.
The backend validates each reference against the publishing account and checks
HTML type, size and content identity. It copies every included widget into an
immutable share-owned namespace **before** making the share snapshot readable.
Missing or invalid widgets fail the publication, rather than silently disappearing.
Snapshot and widget bytes both count toward explicit account limits; limits are
checked before publishing, not avoided by truncation or uncounted orphan copies.

Public shared-widget reads name both the share ID and asset hash. They must find
a live committed snapshot that actually references that widget. Knowing a private
asset's hash, another account's hash, or a staging-object path grants nothing.
Deleting the share removes public membership even if cleanup of copied bytes has
not finished. Such reads use revocation-aware caching, rather than a permanent
public cache that bypasses the live share check.

Old snapshots remain readable and retain their existing redacted interpretation.
New snapshots record whether their conversation text was redacted. The shared
viewer must not display the old blanket redaction claim on an as-is share. The
ordinary bounded share view is not a promise of a lossless full Pi transcript.
[RFD0093](RFD0093-share-recorded-reasoning-and-images.md) removes the original
reasoning/image exclusions while preserving recorded content rather than inventing
unavailable provider reasoning or native replay metadata.

### Command progress, confirmation and recovery

Each command operation has a UUID. Durable `axo_share_status` custom entries carry
`{operationId, stage, redacted, url?, shareId?, error?}`. Stages are `preparing`,
`redacting`, `awaitingApproval`, `publishing`, `shared`, `failed`, `cancelled` and
`uncertain`. Web and iOS upsert one card by operation ID while replaying records;
they do not add a new visible message for every progress update. Status contains
no private snapshot text, credentials, raw HTML or local file paths.

Publication approval uses Axo's existing person-only elicitation channel, bound to
this operation, with the selected redaction mode and included widget exposure.
A local Pi-only confirm dialog or a progress card is not an approval substitute.
Only acceptance permits dispatch. Reopening the conversation restores status.

The publication ID is stable across a lost response. Backend idempotency is scoped
to account and publication ID, with content consistency checks; retries cannot
create another share under that ID. Read-only `axo.session.share.lookup` reconciles
an interrupted operation, returning the existing share or no confirmed result.
Failure to observe a result is **uncertain**, not proof that nothing was published.
Recovery does not replay an unapproved publication or allocate another ID.

## Invariants and validation

`specs/shares/widgets.spock` models consent, ownership, copying before visibility,
read membership after revocation and duplicate prevention for one publication ID.
Negative controls remove each guard and must produce its intended counterexample.
The model uses symbolic blobs and independent copy/commit steps; it does not prove
cryptographic hashing, concrete quotas, authentication or browser behavior.
Conformance traces exercise response loss, read-only lookup and revocation.

Implementation tests must independently cover account isolation, generic uploads
remaining private, unchanged historical widgets, complete immutable copies, quota
accounting, response-loss/idempotency and deletion. Client tests cover each command
stage/replay, remote approval, a returned link, responsive light/dark layouts, live
environment changes and real clicks inline, logged out and in a public Session
share. Hostile HTML remains unable to act as the signed-in person.

Deploy web/API before updated clients. Ship the bundled Pi extension through the
Mac release and the changed native share-status/widget views through iPhone/iPad
updates, preserving identities and data. Do not restart/update unchanged clients
or directly install the Watch. Validate actual tool calls and anonymous public
reads/interactions after release; fixture success alone is not delivery.

## Drawbacks and alternatives

Public widget bytes can contain private information. The explicit policy decision,
tool wording and per-share confirmation make exposure visible; they cannot retract
copies already downloaded. Copying widgets costs storage but keeps shares stable
and account reads private. Persisted progress adds transcript records, but is much
simpler to recover than runtime-only notifications.

Keeping everything private fails the public-link use case. Making all account
HTML public would expose unrelated assets and historical work without consent.
Embedding raw HTML directly in a public app document breaks the sandbox boundary.
Silently redacting scripts can corrupt widgets while still missing embedded data;
explicit mode and omission are honest. A second hash algorithm or a new content
host is not needed for these requirements. Agent messaging from widget clicks,
widget editing/state persistence, and multi-file sites remain separate work.
