# RFD0107 - Linux host packages and one-line installer

- Feature Name: `linux-host-packages-and-installer`
- Status: Draft (implementation landed; CI, site route and publication wiring require coordinator)
- Author: leostera
- Start Date: 2027-01-02
- Document Type: Implementation design
- Related: [RFD0090](RFD0090-linux-native-debian-installer.md), [RFD0074](RFD0074-retired-host-credentials-and-the-local-asset-cache.md), [RFD0087](RFD0087-verified-macos-downloads.md)

## Summary

Extend the candidate Debian installer into a supportable Linux host installation
surface: `.deb` and `.rpm` built from the same validated runtime archive, plus a
self-contained one-line installer that verifies the immutable release tarball
against `latest.json`, installs per-user (default) or system-wide (`--system`),
manages a systemd user unit, and supports `--pair`, `--unpair`, `--uninstall`
and `--version`. No signing keys, repository credentials or root daemon are
introduced.

## Guide-level explanation

```sh
curl -fsSL https://axo.leostera.dev/install/linux | sh
curl -fsSL https://axo.leostera.dev/install/linux | sh -s -- --pair ABCD-EFGH
```

The installer follows the Mac script's verified-download discipline: select
the target from `latest.json`, require the exact filename/version/commit,
check size and SHA-256, validate archive members before extraction, and run
the downloaded `--version` checks before replacing anything. Per-user files
live in `~/.local/lib/axo/<version>.0-<axodBuild>-<commit12>` with an atomic
`current` symlink, `~/.local/bin/axo` and `~/.config/systemd/user/axod.service`.
It enables/starts the user unit when a user systemd manager is available,
rolls back the previous unit/current on start failure, and preserves `~/.axo`.
`--system` installs under `/opt/axo` with `/usr/lib/systemd/user/axod.service`
and never starts a root daemon. `--uninstall` removes installer-owned programs
and unit while preserving state; `--unpair` uses `axo --yes relay unlink`.

Packages install the runtime under `/usr/lib/axo` (Debian) or `/usr/libexec/axo`
(Fedora/RHEL), CLI/daemon symlinks under `/usr/bin`, and the same user unit
under `/usr/lib/systemd/user`. They contain no maintainer scripts, start no
services, and keep `release.json` provenance + binary hashes in
`/usr/share/doc/axo`. ABI dependencies come from `dpkg-shlibdeps` (plus
`ca-certificates`) or `rpmbuild`'s ELF requires generator. RPM disables
stripping/debuginfo so packaged binaries match the release bytes.

## Reference contract

- `linux/packaging/build_packages.py` reuses `linux/build_deb.py`'s runtime
  allowlist/unpack and release guards. Release mode requires clean primary
  main matching freshly fetched origin/main; `--candidate` marks filenames and
  JSON provenance non-release-eligible without bypassing retention checks.
- `linux/packaging/install.sh` is POSIX sh, calls `main` last so a truncated
  pipe executes nothing, validates the Crockford pairing code without logging
  or persisting it, refuses foreign files/symlinks/units, and migrates the
  legacy manual `~/.local/lib/axo-linux-runtimes` link/unit with backups that
  `--uninstall` restores.
- Package contents are allowlisted by the shared runtime validation; no
  credentials, transcripts, model caches or user state are embedded.

## Tests and rollout

Offline unit tests cover package tree/control/spec/file lists, permissions,
naming, ELF architecture checks, installer SHA/size/archive rejection,
unmanaged conflicts, legacy migration/restore, service activation, upgrade,
pair/unpair/version/uninstall, and `--no-start`. Real Debian validation uses
the existing private `dpkg` sysroot smoke; RPM validation runs in a Fedora
container with real `dnf` install/upgrade/remove and an isolated daemon smoke.
Live starbase2 validation uses private HOME/prefix/state and never touches the
running paired daemon or `~/.axo`.

## Limits and alternatives

Direct-download unsigned packages are used instead of an APT/DNF repository:
no keys or credentials exist, and adding signing/repository publication needs
human approval. The tarball remains the only `latest.json` artifact, so the
installer works immediately; publishing `.deb`/`.rpm` through `/cdn` or the
downloads page needs coordinator schema/CI/site wiring. Keeping versioned
runtimes simplifies rollback but is not automatic pruning. No maintainer
scripts means package upgrades require an explicit daemon stop/start, avoiding
root guessing of user session state. No root system daemon is installed because
agents and `~/.axo` credentials belong to the login user.
