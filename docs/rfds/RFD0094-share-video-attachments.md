# RFD0094 - Axo: video attachments in shared conversations

- Feature Name: `share-video-attachments`
- Status: Implemented
- Author: leostera
- Start Date: 2026-12-06
- Document Type: Implementation design
- Amends: [RFD0093](RFD0093-share-recorded-reasoning-and-images.md), [RFD0030](RFD0030-assets.md)

## Summary

Confirmed Session shares retain video attachments as immutable, share-owned files,
with native playback controls and original-file downloads. MP4, WebM and QuickTime
MOV containers are supported; actual codec playback depends on the browser. No
transcoding, frame extraction or fictitious audiovisual redaction takes place.
Video uses the existing combined media budget and ownership/publication boundary.

## Motivation and guide

A demo or screen recording should survive sharing its conversation, just as a
picture does. Converting it into a still image loses the interaction being shown.
A private account URL is not a public attachment and cannot safely stand in for
one. The recipient should play and seek the clip without signing in, or download
its original bytes if their browser cannot decode its codec.

Attach a video through the existing Files attachment flow, or return a stored file
from an account app script. `/axo-share` and `/axo-share --no-redact` retain that
recorded video with its message or tool result. Before publication, the person is
warned that frames, audio and embedded metadata remain unchanged in both modes.
Default text redaction includes filenames but does not scrub pixels, speech,
captions or location metadata in media bytes. A failed, unavailable, unsupported
or over-limit selected video fails visibly rather than becoming a silent omission.

The public viewer shows playback controls, does not autoplay, supports inline
playback, and always provides a named download link. This is a linked, revocable
share, not an offline media archive. Already downloaded copies cannot be recalled.

## Reference contract

### Persisted media and compatibility

Version 1 messages gain optional `videos`, an array of validated attachment
metadata `{asset, name, mimeType, size}`. Video MIME types are `video/mp4`,
`video/webm` and `video/quicktime`. `images` remains image-only. Any nonempty media
requires the snapshot's explicit redaction mode. URLs and filesystem paths are
not attachment identities: only canonical SHA-256 references are accepted.

Absent `videos` stays absent during parsing, with no default injection. This
preserves old snapshot interpretation and the serialized body used by existing
publication IDs. Existing image/widget shares remain readable. Images, videos
and widgets together remain limited to 32 distinct assets and 32 MiB, with
conflicting type/size claims for a hash rejected. Snapshot and local IPC limits
remain 2 MiB and 8 MiB respectively. Videos are not silently shortened or encoded
to fit; larger shares fail explicitly.

Private video uploads remain `application/octet-stream`: extending that closed
private attachment allowlist would break older installed daemons. The public
video domain is refined separately. A canonical recorded file marker naming a
supported movie extension identifies a candidate. The daemon still returns the
original owned metadata; neither the filename nor the marker grants public
access. The publisher independently verifies the owned, ready object's container
signature, complete hash and exact size before allowing the declared public video
type. Deduplication may preserve an earlier private name without a movie suffix;
that name does not override the recorded candidate or verified bytes. Only this
narrow public video interpretation accepts an octet-stream source. It does not
change private metadata, publish arbitrary binary files, or reclassify images.

### Recorded sources and approval

Native markers in user and tool-result text identify a persisted entry, content
block and hash. Successful account-script file returns emit the same canonical
marker, including the actual fetched asset's identity. Fetch failures remain
truthful failures, not invented successful attachment locators. Ordinary assistant
prose, arbitrary JSON objects and arbitrary local paths do not grant attachment
access. The existing Session-bound media operation retains its historical
`axo.session.share.images.store` wire name and `images` locator/result keys for
rolling installed clients; its internal media handling includes video markers.

The daemon checks calling-Session authority and scans a pinned, complete transcript,
including duplicate IDs, malformed tails and Session header binding. There is no
aggregate history cutoff. Already stored markers use read-only authenticated
metadata before confirmation; no video bytes cross local JSON-RPC. Inline image
staging remains approval-bound and `--dry-run` creates no blobs. Video preparation
is not publication, and prior releases' approvals authorize neither this release's
installation nor any new synthetic or real conversation share.

### Publication and anonymous delivery

The publisher checks ready account ownership, exact size, bounded allowlisted
container signatures and full content hash. MP4/QuickTime checks parse complete
initial `ftyp` brands rather than accepting arbitrary ISO files, HEIC/AVIF,
minor-version bytes or later boxes as video evidence. WebM checks the EBML header
and WebM DocType, rather than accepting an arbitrary Matroska file by four magic
bytes. These are container checks, not proof that every codec is playable.

Every video is copied into the share's immutable video namespace before committing
the snapshot. Combined quota accounting, publication-ID body consistency,
read-only uncertain-outcome lookup and permanent revocation markers apply without
change. Partial copies do not make the snapshot or its staged files readable.
Generic asset uploads and unrelated historical assets remain private.

`/api/public-sessions/<shareId>/videos/<hex>` checks live, non-revoked snapshot
membership for every full, partial and HEAD read, then reads only the share-owned
copy. It never falls back to private account objects. The endpoint serves
allowlisted video MIME, safe filenames, `nosniff`, restrictive CSP and `no-store`.
Single byte ranges permit seeking without buffering the entire clip. Responses
use correct 206/Content-Range/Content-Length semantics, including open-ended and
suffix ranges, and 416 for unsatisfiable ranges. HEAD has no body. Unsupported
multi-ranges and nonmatching If-Range are not misrepresented as partial bodies.

### Downloadable ATXF

ATXF 0.1 user and tool-result videos are `resource` blocks with the same
share-scoped URI, name and media type. That format does not permit resources in
assistant content: assistant videos therefore retain an explicitly labeled text
link and resource metadata in `ext.axo.videos`. Do not invent a tool call merely
to carry an assistant video, emit an invalid `video` block, or label videos as
images to bypass the format. Recorded
reasoning and image behavior from RFD0093 is unchanged. Revocation hides linked
media; ATXF is not a self-contained offline archive.

## Validation and rollout

The publication model independently represents video ownership, copy completion
and ranged-read membership, with guard-removal negative controls and conformance
traces. It does not prove binary parsing, cryptography, concrete quotas, HTTP
range arithmetic, browser decoding or person identity. Those require concrete
Worker, Rust, command, ATXF and browser tests.

Exercise real MP4/WebM/MOV bytes, spoofed/truncated containers, foreign/missing
assets, combined quotas, conflicting hashes, partial failure, retries and late
writes after revocation. Verify old body serialization, old shares, dry-run and
approval ordering, both redaction modes, video-only/tool-result turns and exact
ATXF resources. Browser acceptance includes actual moving-frame decoding, playback,
seeking, download/error fallback, narrow/wide light/dark layouts and no private API
requests. Use only a new synthetic recording and obtain that share's own person
approval before live anonymous acceptance.

Deploy web/API before the changed Mac daemon and bundled Pi/MCP code. Test the
exact integrated release commit. Existing mobile clients can attach videos from
Files as generic assets and open public shares in the web viewer; no native
Photos picker or native player change is part of this increment. Do not republish
or restart unchanged mobile clients, or reuse old release restart approvals.

## Drawbacks and alternatives

Videos can disclose speech, faces, screen contents and embedded locations. A
warning and text redaction cannot remove those disclosures. Native playback and
ranged delivery add test and browser-compatibility work, while immutable copies
consume the same deliberately bounded storage budget.

A still thumbnail cannot preserve motion. A raw private asset URL would break
ownership separation and original-deletion independence. Base64 in the snapshot
would exhaust snapshot/IPC limits and disable efficient seeking. Transcoding or
raising quotas is separate work, with additional cost and fidelity tradeoffs;
neither is needed to preserve supported original files. Doing nothing leaves
shared demos incomplete. New standalone public video publishing, audio-only
sharing, automatic audiovisual redaction, native photo-library video selection
and streaming playlists remain out of scope.
