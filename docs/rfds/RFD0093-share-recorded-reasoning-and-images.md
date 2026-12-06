# RFD0093 - Axo: recorded reasoning and images in shares

- Feature Name: `share-recorded-reasoning-and-images`
- Status: Implemented
- Author: leostera
- Start Date: 2026-12-06
- Document Type: Implementation design
- Amends: [RFD0092](RFD0092-shareable-widgets.md), [RFD0030](RFD0030-assets.md)

## Summary

[RFD0094](RFD0094-share-video-attachments.md) extends this media contract to video
attachments without changing its recorded-reasoning or image guarantees.

Session shares retain reasoning text already recorded in the Session transcript and
image attachments, instead of deliberately dropping both. Images are immutable,
share-owned copies, not authenticated account links or base64 embedded in the
snapshot. Publication remains person-confirmed. Redacted mode checks recorded
reasoning like other text; it does not pretend to redact image pixels. The
confirmation and public viewer state this distinction. No provider-private
reasoning is requested, inferred, reconstructed or invented.

## Motivation and guide

A conversation about a picture is incomplete without the picture. Reasoning that
the person can already read in a Session should not disappear from a deliberately
published view. The existing exporter inserted `[Image omitted]` and unconditionally
skipped recorded `thinking` blocks, even in `--no-redact` mode. A mode called as-is
must not hide these exclusions.

`/axo-share` includes supported image attachments and recorded reasoning. The
person sees a publication request explaining that the image pixels remain
unchanged, including in redacted mode. `/axo-share --no-redact` includes recorded
reasoning without text scrubbing or a redaction-model call. Neither command can
publish until the person accepts its specific request. The shared page shows
images with their message or tool result and offers expandable recorded reasoning.
Image-only messages remain visible. The downloadable ATXF includes recorded
reasoning blocks and public, share-scoped image references too.

If an included image is missing, invalid, unavailable or over an explicit share
limit, sharing fails visibly; it does not silently leave the image out. Publishing
never makes unrelated or historical images public. Existing redacted-mode widget
omission from RFD0092 is unchanged by this amendment.

## Reference contract

### Snapshot and presentation

Version 1 snapshots gain message role `thinking` and a nonempty-capable `images`
array of validated attachment metadata: `{asset, name, mimeType, size}`. Existing
snapshots with empty image arrays remain valid. Recorded text is ordered with
assistant replies and calls; opaque provider signatures and encrypted/replay
payloads are not publishable reasoning text. Long recorded text is split into
bounded consecutive pieces without truncation or splitting Unicode code points;
the viewer rejoins only those continuation pieces. This feature does not fetch any
reasoning absent from the persisted Session transcript.

Image references are content-addressed SHA-256 assets, never arbitrary URLs, local
paths or untrusted data URIs. PNG, JPEG, GIF, WebP and HEIC are supported; a browser
that cannot display HEIC still receives a download link rather than losing the
attachment. SVG and HTML are not shared-image types. The viewer derives image URLs
from its validated share ID and asset hash. It has no authenticated/private asset
fallback. Tool-result images belong to that tool result, not to the preceding
assistant prose. Image-only turns and results must survive conversion.

Textual reasoning is redacted through the existing deterministic and model-assisted
text pipeline when selected. Pixels are not passed through a fictional image
redactor. The person is warned before approval; a redacted page describes text
redaction without implying that its images have been scrubbed. The as-is page does
not claim any redaction. Publication status records remain content-free.

### Private preparation and public copies

Inline Pi image blocks may not yet exist as account assets. The command identifies
them by persisted entry ID and content-block index, not by arbitrary filesystem
paths or multi-megabyte IPC payloads. A Session-bound daemon operation resolves
those references from the authoritative Pi transcript. Before confirmation, native
markers resolve through read-only owned metadata and inline hashes/sizes are computed
locally. Only after acceptance does the command privately store inline image bytes
through the existing account asset upload boundary. `--dry-run` never uploads. Reading
is pinned and streamed, without an aggregate history-size cutoff. Invalid or
ambiguous references fail. The existing 8 MiB local JSON-RPC request limit remains.
Preparation does not grant public access. A failure after acceptance may leave a
deduplicated private asset in the person's account, without publishing any snapshot.

Already-stored attachments can retain their asset metadata. The publication
boundary independently requires ready assets owned by the publishing account,
matching type, size and content hash. Every included image and widget is copied
before the snapshot becomes readable. Snapshot JSON remains limited to 2 MiB;
the existing 32 distinct/32 MiB shared-media budget is shared by images and widgets,
not doubled. Account byte accounting includes both, and rejection is explicit.

Public reads use `/api/public-sessions/<shareId>/images/<hex>`. Each read requires a
live, non-revoked snapshot containing that image; staged blobs and unrelated asset
hashes are insufficient. Responses use `nosniff`, restrictive CSP, no-store and
allowlisted image MIME. HEIC is downloadable. Revocation continues to gate all
share resources, including objects arriving after deletion. Deleting the original
private asset does not invalidate an already published immutable image copy.

RFD0092's stable publication ID, body consistency, uncertain-outcome reconciliation,
quota reservations and permanent revocation marker apply unchanged. A missing
receipt is not permission to publish again or allocate another publication ID.

### ATXF download

The exporter emits stored reasoning as ATXF `reasoning` blocks without replay data.
It emits user, assistant and tool-result images as `image` blocks whose public URIs
are scoped to the same share. This is a linked transcript, not an offline image
archive: a revoked share's image links stop working. Fidelity describes recorded
text rather than claiming access to provider-private reasoning or native replay.
Old image-free, reasoning-free shares keep their previous interpretation.

## Invariants and validation

- Only recorded, selected-branch reasoning text and attachments enter the snapshot.
- No image silently disappears, including image-only or tool-result content.
- Image pixels remain unchanged; default-mode text redaction includes reasoning.
- No public image or snapshot is readable before specific person approval and all
  required immutable media copies are complete.
- Every source is owned and ready; every public read has live snapshot membership.
- Images and widgets share the established media budget and byte accounting.
- Revocation wins over late writes; retries do not create another publication.

Extend the publication model and negative controls to cover independently copied
images and image ownership, not only widgets. Concrete tests must separately
exercise binary identity, combined quotas, missing/invalid assets, account
isolation, private preparation authority, malformed source transcripts, partial
copies and late-write revocation. These are not proved by a symbolic model.

Pi tests cover recorded text ordering, image-only input/output, image preparation
failure, default text redaction and as-is bypass. Browser tests cover actual image
decoding, expandable reasoning, safe derived URLs, narrow/wide layouts and old
shares. ATXF tests validate the format and preserve image/reasoning/tool ordering.
Live acceptance uses only a new synthetic fixture, with a real person approving
that publication; no real private conversation becomes a release test.

Deploy web/API before the updated Mac daemon/Pi bundle. No native iOS/Watch view or
protocol behavior changes are required: they already display private Session
reasoning and images, and public shares open the web viewer. Do not republish
or restart unchanged mobile clients solely for this increment.

## Drawbacks and alternatives

Pictures and recorded reasoning can contain private information. Explicit
publication consent and honest mode wording do not retract already downloaded
copies. Private staging costs storage even if the person cancels. Copying media
adds quota and revocation work, but preserves the independence of a public share
from private account state.

Keeping the exclusions is simpler but contradicts the requested share behavior.
Embedding base64 images in JSON would exhaust the snapshot/IPC bounds and duplicate
large blobs. Public account-asset links would expose unrelated private data and
break when the source is removed. Arbitrary local-path upload would broaden daemon
authority unnecessarily. Automatic pixel redaction is separate work, not a claim
this feature makes. A lossless native/provider transcript archive is also separate;
this change preserves the requested recorded reasoning and images in the existing
share view without inventing unavailable data.
