# Public Axo site deployment shim

This site is the intended single production deployment for `axo.leostera.dev`: Workers Static Assets serves the React app from `@axo/web-app`, while one Worker entrypoint imports API/auth implementation from `@axo/api-worker`. The product code remains in `packages/*`; this directory contains only Vite/Cloudflare configuration, the HTML shell, and the Worker entrypoint.

`/` and `/app` are served from the SPA asset collection. `/api/*` is routed to the Worker first. `/api/auth/me` and the account-scoped pairing, host metadata, revocation, relay, and Pi event-history routes under `/api/v1/*` are enabled. `/api/v1/account/hosts/:hostId/sessions/:sessionId/events` reads durable full-fidelity Pi event content from a Session-specific Durable Object; in this developer-only phase content is not redacted and has no automatic expiry. Reads require the owning account (a signed-in session), and cross-account sharing is not implemented. Terminal bytes are not stored. The legacy `/v1/*` API remains fail-closed at this public origin; its global `private-fleet` directory is not account-authorized.

The unified site is deployed at `axo.leostera.dev`. `deployment.ts` names each deployment and the buckets it binds: no deployment has a workers.dev URL or preview URLs, and the preview (`axo-public-app-preview`) binds `*-preview` buckets of its own. The preview has no domain, so it is unreachable until one is added behind a Cloudflare Access application. The legacy `api.axo.leostera.dev` and `app.axo.leostera.dev` Workers and their Access applications have been removed, and the site-shim code is deleted. No legacy host records have been migrated, and no Durable Object namespace tombstones were issued.

## Installing the Mac app

`curl -fsSL https://axo.leostera.dev/install | sh` installs and starts Axo on a Mac; `/install?code=ABCD-EFGH` also opens the pairing code in Axo's Remote Access settings. The Worker writes the script (`src/install.ts`) with the request's origin. It reads `/cdn/latest.json`, selects its target triplet (or a universal Mac artifact), and pins that immutable `/cdn/axo-<version>-<12-character-sha>-<triplet>.zip` URL. The archive comes from `releases/<filename>` in the `axo-cdn` R2 binding, then checks the signature and team, installs into `/Applications` (or `~/Applications`, or `$AXO_INSTALL_DIR`), quits a running Axo, and opens the new one, which registers axod. Downloading with curl leaves no quarantine attribute, so macOS does not translocate the app; a translocated copy cannot register its LaunchAgent ("the bundled axod LaunchAgent definition is missing"). The app is signed for development and not notarized, so a copy downloaded in a browser would hit Gatekeeper.

`./tools/release/publish.sh` (or `pnpm run publish:mac`) derives the target from the built executable, uploads its immutable `releases/axo-<version>-<sha>-<triplet>.zip`, and writes `latest.json` last. The pointer has `{version,build,axodBuild,commit,artifacts:{[triplet]:filename}}`; commit is the full SHA and filenames use its first 12 characters. Only platforms actually built are advertised. Publication remains single-writer and versions/builds must increase; a partial retry may reuse matching signed content but cannot overwrite an immutable artifact with different content. The bucket is `publish.bucket` in `config.json`.

## Host downloads (Mac, Linux, Windows)

The public download directory is `GET /api/downloads` (JSON, no-store): it reads `latest.json` and returns `version`, `build`, `axodBuild`, `commit`, and one entry per advertised artifact with `platform` (`macos`/`linux`/`windows`), `arch`, `target`, `filename`, immutable `url`, `format` (`zip`/`tar.gz`/`pkg`/`dmg`/`exe`), `sha256`, and `size`. Optional signed installers live under `latest.json`'s `installers.<target>.<format>` object: macOS `pkg`/`dmg` and Windows `exe`. They are published only by `tools/release/publish_installers.sh` after the verifier confirms macOS signatures/staples/team or a valid Windows Authenticode signature; unsigned installers are never advertised. The `/download` page renders these entries with checksums and sizes; `/install` remains the Mac app shell installer.

`GET /cdn/SHA256SUMS.txt` derives the canonical checksum list from the same pointer in spock's `SHA256SUMS.txt` layout (`<sha256>  <filename>` sorted by filename); `/download` links it. `node tools/release/checksums.mjs --verify --out SHA256SUMS.txt` verifies every advertised CDN artifact's public bytes against `latest.json` and writes that same list for GitHub Release attachment.

After the Mac release creates `latest.json`, add Linux/Windows host archives to the same release with `tools/release/publish_host.sh` (it preserves the Mac entry and every other target). Signed `.pkg`/`.dmg` macOS installers and Authenticode-signed Windows `.exe` installers merge with `tools/release/publish_installers.sh`; all preserve other entries:

```sh
# Build the Linux runtime on an x86_64 Linux host from the release commit, then package it
# with a target-qualified filename (axod, axo, axo-askpass, AxoPi/).
./linux/build_runtime.sh dist/axo-<version>-<sha12>-x86_64-unknown-linux-gnu.tar.gz

# Build Windows x64 axod.exe on Windows (or cross-build with Rust's x86_64-pc-windows-gnu
# target and mingw-w64) and zip it with README.md and licenses/ as
# axo-<version>-<sha12>-x86_64-pc-windows-gnu.zip.

./tools/release/publish_host.sh --commit <full-sha> \
  --target x86_64-unknown-linux-gnu --file dist/axo-<version>-<sha12>-x86_64-unknown-linux-gnu.tar.gz \
  --target x86_64-pc-windows-gnu --file dist/axo-<version>-<sha12>-x86_64-pc-windows-gnu.zip
```

The host publisher validates archive members (Linux tar.gz requires `axod`, `axo`, `axo-askpass`, and `AxoPi/index.js`; Windows zip requires a PE `axod.exe`), uploads immutable `releases/<filename>` objects first, refuses to overwrite different bytes, merges `artifacts` and `integrity` into the existing pointer, and writes `latest.json` last. Keep all artifacts in one release on the same version, build, and commit; `--commit` is required and must match the published pointer and an integrated commit whose source matches HEAD. Run Mac and host publication serially (single writer); a pointer change during publication aborts before the final write. The publisher helpers work on macOS and Linux (`shasum`/`sha256sum`, BSD/GNU `stat`).

Old `/cdn/Axo.app.json` and `/cdn/Axo.app[.zip]` URLs are derived compatibility views, not separately published mutable copies. Before the first new-format publication, those views and the ARM shell installer can bootstrap from existing `mac/Axo.app.*` objects. Malformed new pointers fail closed. Deploy these Worker routes before the first new-format publication. New native updaters use only `latest.json` and verify captured release metadata and signatures before swapping. See [RFD0048](../../docs/rfds/RFD0048-release-artifacts.md).

## Shared-session viewer prototype

`/s/<22-character-share-id>/<slug>` is a static-asset route that loads the read-only web viewer. Its snapshot request, `GET /api/public-sessions/<share-id>`, is handled by the site Worker and reads `shares/<share-id>.json` from the separate `PUBLIC_SESSIONS` R2 binding; it does not call `@axo/api-worker` or read account/session core data. Snapshots are prepared on the Mac by Pi's `/axo-share` command (default text redaction, or `--no-redact`) and published after person confirmation through axod's relay link: the host relay (`axo.host.share.publish`) validates them, writes them to the same binding with the publishing account and host as object metadata, and picks the share ID (see `packages/pi-axo/README.md`). The JSON is versioned (`version: 1`) and holds `title`, ISO `publishedAt`, and `messages` with user/assistant/tool/recorded-thinking text, validated image and optional video asset references, and optional as-is widget metadata. The viewer parses Markdown itself and derives media URLs only from validated share/hash references. Immutable images, videos and widgets are copied before the snapshot becomes readable; combined media are limited to 32 distinct assets and 32 MiB. Public `/api/public-sessions/<share-id>/images/<hex>`, `/videos/<hex>` and `/widgets/<hex>` reads require live snapshot membership and honor revocation, including video byte ranges. MP4, WebM and MOV videos have playback controls and original-file downloads; codec support depends on the browser. Image pixels, video frames, audio and embedded metadata are unchanged even when text is redacted. Private videos retain generic asset MIME for installed-client compatibility; public video MIME is validated from owned container bytes. See [RFD0094](../../docs/rfds/RFD0094-share-video-attachments.md). The R2 bucket must be provisioned as `axo-public-sessions` before deploying. Each account keeps its shares in its account object and publishes within `SHARE_LIMITS` (`packages/axo-api/src/share.ts`): 2 MiB a snapshot, 1,000 shares or 256 MiB kept, 30 an hour. `GET /api/v1/account/shares` lists them and `POST /api/v1/account/shares/<share-id>/delete` unpublishes one. Sign-in is Cloudflare OAuth at the Worker with sessions of its own, for the web and the phone (see `packages/axo-api-worker/README.md`); before deploying, set `OAUTH_CLIENT_ID`, `OAUTH_CLIENT_SECRET` and `SESSION_SECRET` on the Worker. Account-scoped pairing and host routes are deployed; the app exposes an `axo://pair/<code>` link, and the Mac app/daemon implement code entry, Keychain credential storage, redemption, and account-scoped reconnect. The live pairing flow has not yet been exercised end to end.

## Validate locally

```sh
pnpm --dir sites/axo.leostera.dev run types
pnpm --dir sites/axo.leostera.dev run typecheck
(cd sites/axo.leostera.dev && npx cf build)  # sites/axo.leostera.dev/.cloudflare/output
```

For `cf dev`, install the workspace's packages once with `pnpm install` at the repository root.

Use `cf dev` from this directory for the combined Worker/assets development server. For local testing, copy `.env.example` to `.dev.vars` and replace the placeholders; without a session, account routes answer 401, and `/api/auth/cloudflare/start` redirects to Cloudflare. `.dev.vars` is ignored by Git; never commit real credentials. Production values belong in the Worker’s Variables and Secrets settings.
