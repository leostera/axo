# RFD0095 - Axo: large media and agent attachments

- Feature Name: `large-media-and-agent-attachments`
- Status: Implemented
- Author: leostera
- Start Date: 2026-12-06
- Document Type: Implementation design
- Amends: [RFD0030](RFD0030-assets.md), [RFD0093](RFD0093-share-recorded-reasoning-and-images.md), [RFD0094](RFD0094-share-video-attachments.md)

## Summary

Phone videos are hundreds of megabytes to a few gigabytes. Axo's assets stop at
100 MiB a file and 10 GiB an account, and a share stops at 32 MiB of media, so
ordinary recordings can be attached or shared only when tiny. Agents cannot attach
a file they made at all. This RFD raises one file to **5 GiB** through resumable
chunked uploads, removes the per-account byte caps on assets and shares, shares
videos by **pinning** the account's immutable content-addressed object instead of
copying it, and gives Pi an `attach` tool for files in its Session folder.

## Guide

A person picks a 1.2 GB recording on the iPhone, or drags it into the web composer.
The client uploads it in 32 MiB parts; a dropped connection resumes, and the cloud
checks the SHA-256 of the whole file before it becomes an asset. The prompt carries
the usual attachment marker. `/axo-share` includes the video, the person approves
the specific publication, and the share page streams it with seeking. Unpublishing
the share stops public reads at once.

An agent renders `demo.mp4` with ffmpeg in its working folder and calls
`attach({ path: "demo.mp4" })`. Axo stores the file privately and the tool result
records the canonical marker
`[Attached file: demo.mp4 (application/octet-stream, 12.3 MB) at /path axo-asset:sha256:…]`.
The file is now part of the conversation: visible to the person's clients, and
included by `/axo-share` like any recorded video. Attaching publishes nothing.

## Reference contract

### Limits (`packages/axo-api/src/assets.ts`, `share.ts`; Rust; Swift)

| Limit | Before | After |
|---|---|---|
| One asset | 100 MiB | **5 GiB** (`ASSET_LIMITS.assetBytes`, `MAX_ASSET_BYTES`, `Attachment.maxBytes`) |
| One single-request `PUT` | 100 MiB | 100 MiB, unchanged (`ASSET_LIMITS.singlePutBytes`) |
| Upload part | — | exactly **32 MiB** except the last (`ASSET_LIMITS.uploadPartBytes`) |
| Account asset bytes | 10 GiB | **no byte cap**; 10,000 assets remain |
| Account share bytes | 256 MiB | **no byte cap**; 1,000 shares and 30/hour remain |
| Copied share media (images + widgets) | 32 MiB / 32 distinct | 32 MiB of copies; **32 distinct media** including videos |
| Shared video | ≤ 32 MiB, copied | ≤ 5 GiB each, **pinned**, not copied |
| Snapshot JSON / local JSON-RPC | 2 MiB / 8 MiB | unchanged; no bytes cross local IPC |

Removing byte caps is a deliberate cost/abuse tradeoff for this product: anyone
who signs up can store data. Count caps and the hourly share limit remain;
per-account byte caps can return as a configurable policy without a wire change.

### Chunked uploads (Worker)

Both asset bases accept them: the person's `/api/v1/account/assets/<hex>` and a
host's `/api/v1/accounts/<a>/hosts/<h>/assets/<hex>`, with the same credentials.

- `POST <base>/<hex>/uploads` with `Content-Type` (stored type, as for `PUT`),
  `X-Axo-Asset-Name` and JSON `{ "size": n }`. `1 ≤ n ≤ assetBytes`. Answers `200`
  with the asset when it already exists (content addressing), else `201
  { uploadId, partBytes, parts }`. Same reservation semantics as `PUT`; `409 busy`
  when another upload of that hash is in flight; `413 tooLarge|quota`.
- `PUT <base>/<hex>/uploads/<uploadId>/parts/<n>` for `1 ≤ n ≤ parts`. The body is
  exactly `partBytes`, or the remainder for the last part. Re-sending a part is
  allowed and replaces it. Each part renews the reservation's expiry.
- `GET <base>/<hex>/uploads/<uploadId>` answers `{ uploadId, size, partBytes, parts,
  received }`, `received` being the ascending 1-based part numbers stored so far, for
  resume. An unknown, expired or aborted upload answers `404 notFound`; the client
  starts a new one. A part `PUT` answers `{ part: n }`.
- `POST <base>/<hex>/uploads/<uploadId>/complete` completes the R2 multipart upload,
  streams the stored object through SHA-256 (`crypto.DigestStream`) and commits the
  asset only if the digest is `<hex>` and the size is `n`. A mismatch deletes the
  object and answers `400 mismatch`. Repeating `complete` after success returns the
  asset.
- `DELETE <base>/<hex>/uploads/<uploadId>` aborts and answers `204`. Expired reservations abort and
  release their multipart upload.

Clients use a single `PUT` up to `singlePutBytes` and chunked uploads above it
(they may use chunks for anything larger than one part). Clients read files from
disk part by part; none needs a whole video in memory.

### Agent attachments (Pi + axod)

`axo.session.attachment.store { sessionId, path }` stores one regular file as a
private asset and returns its `Attachment`. Authority mirrors the widget store:
the caller acts as that Session, the path resolves (after symlinks) inside the
Session folder, it is a regular file of at most `assetBytes`, and its bytes are
streamed to the chunked upload API, never sent over local JSON-RPC. Videos keep
the generic private type (RFD0094): installed daemons accept no new private MIME.

Pi's `attach` tool takes `{ path }` (relative to the Session folder, or absolute
within it), stores it, and returns the canonical
`[Attached file: NAME (MIME, SIZE) at PATH axo-asset:sha256:HEX]` line, which the
share command already treats as a recorded tool-result attachment. The tool says
attaching is private and never publishes.

### Sharing by pinning

For each shared video the publisher checks, as before, that the asset is the
account's own, ready, of exact size and (by container signature) the declared
video type. Instead of copying, it **pins** the hash to the share in the account's
asset index, before the snapshot becomes readable. Public
`/api/public-sessions/<id>/videos/<hex>` reads (full, ranged, `HEAD`) still require
live, non-revoked snapshot membership, then stream the publishing account's
object. Shares published by 0.104 with copied videos keep reading their copy.

Deleting a private asset that is pinned removes it from the account's list and
count, but keeps its bytes until the last pin is released; re-uploading the same
bytes restores it. Unpublishing a share releases its pins and purges assets that
were deleted meanwhile. Pinning is idempotent per share, so publication retries,
read-only lookups and the permanent revocation marker work unchanged. Images and
widgets keep immutable copies within the 32 MiB copy budget.

## Invariants

- No asset becomes ready unless its full bytes hash to its name and match its size.
- No public video read without a live snapshot that lists it; revocation wins.
- A pinned object outlives private deletion while its share is live, and is purged
  after the last pin and delete. A publication never pins another account's asset.
- No client or daemon buffers a whole large file to upload or share it.
- Attaching (person or agent) is private; publishing still needs that share's
  explicit person approval, and its warning that frames, audio and metadata are
  unchanged.

## Rollout

Deploy web/API first (new routes; old single `PUT` unchanged), then the Mac
(axod/Pi/MCP) and iPhone/iPad. Older daemons reject prompt attachments over
100 MiB and older share commands keep the 32 MiB budget: both fail visibly, not
silently. Validation includes resumable multi-part uploads with a dropped part,
digest mismatch, expiry/abort, pin/unpin/delete/revive, ranged reads after private
deletion and after revocation, a real large video picked on the phone, and an agent
attaching a rendered video that is then shared with person approval.

## Alternatives

Raising the single `PUT` limit fails at Cloudflare's request-body limit and keeps
whole files in memory. Copying multi-gigabyte videos per share doubles storage and
outlasts the relay's publish timeout. Public links to private asset URLs would
expose unrelated assets and break on deletion; pins keep share-scoped reads and
deletion independence. Transcoding and streaming playlists are separate work.
