# Axo Linux host packages and installer

This directory owns the Linux host distribution surface:

- `build_packages.py` builds a `.deb` and/or `.rpm` from one validated runtime
  archive (`axo`, `axod`, `axo-askpass`, `AxoPi/`). It never publishes, signs,
  installs or activates anything.
- `install.sh` is the self-contained one-line installer, also used for
  `--pair`, `--unpair`, `--uninstall` and `--version`.
- `*_test.py` are offline boundary and installer tests.

## One-line installer

The public route is `https://axo.leostera.dev/install/linux` with `text/x-shellscript;
charset=utf-8`; `?code=ABCD-EFGH` injects `AXO_PAIRING_CODE` and the request origin is injected as
`AXO_ORIGIN`. The Worker embeds a synced copy (`sites/axo.leostera.dev/src/linux-install-script.ts`);
run `node tools/release/sync_linux_install.mjs` after editing this file. CI also uploads the script
as `axo-install-linux.sh`.

```sh
curl -fsSL https://axo.leostera.dev/install/linux | sh
curl -fsSL https://axo.leostera.dev/install/linux | sh -s -- --pair ABCD-EFGH
curl -fsSL https://axo.leostera.dev/install/linux | sh -s -- --unpair
curl -fsSL https://axo.leostera.dev/install/linux | sh -s -- --uninstall
curl -fsSL https://axo.leostera.dev/install/linux | sh -s -- --version
```

The script reads the same `/cdn/latest.json` as the Mac installer, detects
`x86_64`/`aarch64`, selects the target's immutable archive, checks the exact
size and SHA-256 from `integrity[target]`, validates the filename against
`version`/`commit`, and only then validates and extracts the archive. It never
extracts unverified bytes. `AXO_ORIGIN` overrides the default
`https://axo.leostera.dev` for tests or a private HTTPS mirror; plain `http://`
is refused except loopback (`127.0.0.1`/`localhost`/`[::1]`) for tests; `AXO_PAIRING_CODE` is
accepted for site-injected `?code=` links (the script does not read query
strings itself). A truncated download runs nothing because all logic sits in
functions and `main` is called last.

Options:

| Option | Behavior |
| --- | --- |
| `--pair CODE` | Install/upgrade if needed, then redeem the pairing code with the running daemon. |
| `--unpair` | Forget the saved pairing with `axo relay unlink`; Sessions and `~/.axo` stay. |
| `--uninstall` | Stop/remove installer-managed programs and unit; preserve `~/.axo`. |
| `--version` | Print the installed CLI version and installer runtime identity. |
| `--user` | Force per-user mode (default for non-root). |
| `--system` | Install under `/opt/axo` + `/usr/local/bin` + `/usr/lib/systemd/user`; run as root; never starts a daemon. |
| `--prefix DIR` | Per-user prefix (default `~/.local`; absolute path; useful for tests). |
| `--no-start` | Install files/unit without calling `systemctl`; useful for images and tests. |

### Per-user layout (default)

```text
~/.local/lib/axo/<version>.0-<axodBuild>-<commit12>/   immutable runtime files
~/.local/lib/axo/current -> <version>                  atomic symlink
~/.local/bin/axo -> ~/.local/lib/axo/current/axo
~/.config/systemd/user/axod.service                    managed unit
~/.axo/                                                preserved user state
```

The installer stops a managed unit before switching `current`, writes the
unit atomically, runs `systemctl --user daemon-reload`, `enable`, `restart`,
and waits for `daemon status` readiness. If start/readiness fails it restores
the previous `current` and unit and restarts the old service. When no systemd
user manager is available it installs the files/unit and prints the enable
commands instead of claiming the daemon is running.

An existing manual Axo install (`~/.local/bin/axo` pointing into
`~/.local/lib/axo-linux-runtimes/` and a unit mentioning that path) is
migrated: the old unit is backed up to `axod.service.pre-installer`, the old
CLI target is recorded, and `--uninstall` restores both while leaving the old
runtime directory and `~/.axo` untouched. Foreign files, symlinks or units are
refused rather than overwritten.

The pairing code is normalized/validated as `XXXX-YYYY` Crockford uppercase
(no ambiguous `I`, `L`, `O`, `U`) and passed only to `axo relay link`; it is
not written to disk or echoed. `--unpair` uses `axo --yes relay unlink`.

### System layout (`--system`)

```text
/opt/axo/<version>.0-<axodBuild>-<commit12>/
/opt/axo/current
/usr/local/bin/axo -> /opt/axo/current/axo
/usr/lib/systemd/user/axod.service
```

No user state or daemon is created as root. Each login user runs
`systemctl --user daemon-reload && systemctl --user enable --now axod.service`.
A `~/.config/systemd/user/axod.service` still overrides the shared unit.

## Packages

Both packages are built from the same runtime archive and source commit, with
matching `release.json` metadata and binary SHA-256s. Installation has no
maintainer scripts and never starts/stops services, writes pairing, or touches
`~/.axo`. Upgrades are: stop the daemon, install the new package, start it.

| | Debian/Ubuntu `.deb` | Fedora/RHEL `.rpm` |
| --- | --- | --- |
| Filename (release) | `axo_<upstream>-<build>_<deb_arch>.deb` | `axo-<upstream>-<build>.<rpm_arch>.rpm` |
| Filename (candidate) | `axo_<upstream>-<build>_<deb_arch>.candidate.deb` | `axo-<upstream>-<build>.<rpm_arch>.candidate.rpm` |
| Runtime path | `/usr/lib/axo` (Debian private program dir) | `/usr/libexec/axo` (Fedora private executable dir) |
| PATH | `/usr/bin/axo`, `/usr/bin/axod` symlinks | `/usr/bin/axo`, `/usr/bin/axod` symlinks |
| User unit | `/usr/lib/systemd/user/axod.service` | `/usr/lib/systemd/user/axod.service` |
| Docs/provenance | `/usr/share/doc/axo/{README.Debian,release.json}` | `/usr/share/doc/axo/{README.md,release.json}` |

Example version `0.133.0-145`:

```sh
sudo apt install ./axo_0.133.0-145_amd64.deb
# or
sudo dnf install ./axo-0.133.0-145.x86_64.rpm
systemctl --user daemon-reload
systemctl --user enable --now axod.service
```

Debian ABI dependencies come from `dpkg-shlibdeps` plus `ca-certificates`.
RPM dependencies are generated by `rpmbuild`'s ELF requires generator plus
`ca-certificates`. The RPM disables `debug_package` and `__os_install_post` so
the exact release binaries are packaged without stripping or debuginfo
rewriting. Package removal (`apt remove axo` / `dnf remove axo`) deletes only
packaged files; `~/.axo` and any legacy `~/.local` install remain.

### Build

```sh
./linux/build_runtime.sh
python3 linux/packaging/build_packages.py \
  --source . --runtime dist/axo-linux.tar.gz --cli target/release/axo \
  --output /absolute/path/to/artifacts --format all
```

Local development must add `--candidate`; the filename and `release.json`
provenance remain explicitly non-release-eligible. Release mode requires clean
primary `main` matching freshly fetched `origin/main` and the existing
transcript-retention/reopen ancestors and disabled automatic eviction guard
from `linux/build_deb.py`. The builder verifies `axod --version` and
`axo --version` against `config.json`, validates the runtime archive through
the same allowlist as `linux/build_deb.py`, and writes `.sha256` and `.json`
provenance next to each package.

- `.deb` requires Linux `x86_64`/`aarch64` native builder with `dpkg-deb` and
  `dpkg-shlibdeps` (`apt-get install -y dpkg-dev`).
- `.rpm` requires `rpmbuild` with its ELF requires generator. Validated on
  Fedora 42 (`dnf install -y rpm-build`) and Ubuntu 26.04 (`apt-get install -y rpm`,
  which provides `rpmbuild` and `/usr/lib/rpm/find-requires`).
- The build host must be able to execute the runtime binaries so the builder can
  check `axod --version`/`axo --version`: install the runtime shared libraries
  (`libx11-6 libxi6 libxkbcommon0 libssl3t64` on Ubuntu 26.04, or the Fedora
  equivalents) and `ca-certificates`. `dpkg-shlibdeps` resolves system
  libraries, so build in a clean target distro/container: a host with a private
  `/home/linuxbrew` RPATH (like a developer host) may fail to resolve brew libs.
  Package dependencies reflect the build host ABI; the Ubuntu 26.04 build
  declares `libc6 (>= 2.39)` (Ubuntu 24.04+, Debian 13+, Fedora 40+, RHEL 10+).
  For older supported distros, build in that distro's container.
- `linux/build_deb.py` remains the older guarded candidate `.deb` builder used by
  compatibility tests and the existing `.deb` smoke path; CI now uses
  `linux/packaging/build_packages.py` for `.deb` and `.rpm` candidates.

### Signing and repository hook (human approval required)

Packages are unsigned direct-download artifacts, just like the Linux tarball.
No signing key or repository credential is used here.

- To sign packages, the release job can run `dpkg-sig`/`debsigs` for `.deb`
  and `rpmsign --addsign` for `.rpm` with an approved key, and publish the
  detached signatures/keys. This needs human approval for the key and signing
  environment; stop before adding it.
- To publish an APT repository, generate `Packages`/`Release` and a signed
  `InRelease` (or detached `Release.gpg`) with an approved repository key and
  credentials. To publish a DNF repository, generate `repodata` and publish
  the GPG key with approval. Neither repository nor credentials exist yet.
- The immutable tarball remains the primary Linux artifact in `latest.json`;
  the installer works without package publication. `latest.json` supports
  optional `installers.<linux-target>.{deb,rpm}` entries with `{filename,
  sha256, size}`, and `/api/downloads`, `/cdn/SHA256SUMS.txt` and `/download`
  expose them when present.
- Publish packages with `tools/release/publish_installers.sh --commit <sha>
  --target <x86_64-unknown-linux-gnu|aarch64-unknown-linux-gnu> --deb <deb>
  --rpm <rpm>`. Because packages are unsigned direct downloads, publication is
  gated by `config.json` `linux.allow_unsigned_packages: true` (default false)
  and `tools/release/verify_linux_packages.sh` checks embedded `release.json`
  provenance (format, version, build, source commit, target, release-eligible).

### CI and site wiring status

- CI (`package-target.sh`) builds candidate `.deb`/`.rpm` packages with
  `linux/packaging/build_packages.py --format all --candidate`, uploads them as
  `axo-x86_64-unknown-linux-gnu.deb`/`.rpm`, and uploads the installer script as
  `axo-install-linux.sh`; `.github/scripts/release/model.mjs` includes all three.
- The site Worker serves `/install/linux` with `text/x-shellscript; charset=utf-8`,
  `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, injected origin
  and optional `AXO_PAIRING_CODE`.
- `/api/downloads`, `/cdn/SHA256SUMS.txt` and `/download` support optional
  `.deb`/`.rpm` entries and offer the one-line installer; unsigned packages are
  clearly labelled and publication stays gated by `linux.allow_unsigned_packages`.
- Release packages remain unsigned direct-download artifacts; signing keys,
  repositories and public package publication remain human approval gates.

## Validation and tests

```sh
sh -n linux/packaging/install.sh
python3 -m unittest linux/packaging/build_packages_test.py
python3 -m unittest linux/packaging/install_test.py
sh linux/packaging/check.sh
```

Installer tests start a loopback HTTP server, serve synthetic immutable
archives/manifests, use a fake `systemctl` and fake `axo`/`axod` binaries, and
cover SHA/size/archive rejection, conflicts, legacy migration/restore,
service activation, upgrade, pair/unpair, version and uninstall without
touching real user state. Unit tests skip installer execution on non-Linux
hosts.

Real package smoke uses the existing private sysroot for `.deb`:

```sh
python3 linux/deb_smoke.py /abs/axo_<...>.deb --old-runtime /abs/prior/runtime \
  --pi-fixture crates/axod/testdata/pi-fixture.sh --output /tmp/axo-deb-smoke.json
```

For real apt/dnf install, upgrade and remove, run `linux/packaging/package_smoke.py`
as root inside a disposable target container with the repo and an older runtime
mounted (remove container docs excludes first if checking `release.json`):

```sh
# Ubuntu 26.04: apt-get install -y python3 dpkg-dev libx11-6 libxi6 libxkbcommon0 libssl3t64
# Fedora 42: dnf install -y python3 rpm-build
python3 linux/packaging/package_smoke.py --manager apt \
  --package /work/axo_0.133.0-145_amd64.candidate.deb \
  --old-runtime /work/old-runtime --pi-fixture crates/axod/testdata/pi-fixture.sh \
  --output /work/deb-real-smoke.json
```

The smoke builds an older fixture package from the real old runtime, seeds
private daemon state, upgrades to the supplied package, verifies host identity,
Session/pane IDs, settings, sentinel, binary hashes, unit/symlinks and bundled
runtime smoke, then removes the package and verifies programs are gone while
user state remains.

## Trade-offs and limits

- `.deb` keeps `/usr/lib/axo` to match existing RFD0090/CI; `.rpm` uses Fedora's
  `/usr/libexec/axo`. Both keep helpers beside the daemon because axod resolves
  `AxoPi/` and `axo-askpass` relative to itself.
- No maintainer scripts means package installation cannot restart every user's
  daemon (root cannot safely guess user session/bus/home) and cannot enable a
  user unit for users who are not logged in. The trade-off is no root code
  execution and predictable ownership; upgrades require the documented stop /
  install / start sequence. The one-line installer does restart the invoking
  user's managed unit because it runs as that user.
- Versioned runtimes are kept across upgrades (matching Cinex's versioned
  `~/.local/lib/<app>/<version>` convention) so rollback is simple; uninstall
  removes the whole `~/.local/lib/axo` tree. No automatic pruning.
- The installer verifies release bytes before running `--version`; if the
  release needs a newer glibc than the host, it fails before replacing an
  existing working install.
- No system daemon as root: agents and `~/.axo` credentials belong to the
  login user. Headless machines still need a user systemd manager or manual
  daemon start (`axod --server-dir ~/.axo/server --socket ~/.axo/server/axod.sock --host-credentials files`).
- No automatic updater, rollback promise for package managers, native
  terminal, APT/DNF repo, or package signing; no secrets are embedded in
  packages or the installer.
