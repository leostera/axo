#!/bin/sh
# Install, upgrade, pair, unpair or remove the Axo Linux host.
#
#   curl -fsSL https://axo.leostera.dev/install/linux | sh
#   curl -fsSL https://axo.leostera.dev/install/linux | sh -s -- --pair ABCD-EFGH
#   curl -fsSL https://axo.leostera.dev/install/linux | sh -s -- --unpair
#   curl -fsSL https://axo.leostera.dev/install/linux | sh -s -- --uninstall
#   curl -fsSL https://axo.leostera.dev/install/linux | sh -s -- --version
#
# Default is a per-user install under ~/.local with a systemd user unit.
# --system (as root) installs under /opt/axo with a shared user unit and never
# starts a daemon as root. AXO_ORIGIN overrides https://axo.leostera.dev.
set -eu

AXO_DEFAULT_ORIGIN='https://axo.leostera.dev'
AXO_ORIGIN="${AXO_ORIGIN:-$AXO_DEFAULT_ORIGIN}"
AXO_PAIRING_CODE="${AXO_PAIRING_CODE:-}"

action=install
pair_code=''
prefix_arg=''
want_system=0
want_user=0
no_start=0
scope=''
prefix=''
runtime_root=''
bin_dir=''
unit_path=''
tmp_dir=''
stage_dir=''
runtime_created=0
target_name=''
target_dir=''
target_created=0
old_current=''
had_old_unit=0
backup_created=0
unit_legacy=0
cli_legacy=0
legacy_cli_target=''
systemd_available=0
state_changed=0
service_stopped=0
install_committed=0

say() { printf '\033[1m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[33mwarning:\033[0m %s\n' "$*" >&2; }
fail() {
  if [ "${state_changed:-0}" = 1 ]; then
    state_changed=0
    rollback_install
  fi
  printf '\033[31maxo install:\033[0m %s\n' "$*" >&2
  exit 1
}
usage_fail() { printf '\033[31maxo install:\033[0m %s\n' "$*" >&2; exit 2; }

usage() {
  cat <<'EOF'
usage: install.sh [options]
  --pair CODE     install/upgrade if needed, then pair this host with a pairing code
  --unpair        forget the saved pairing on the running host
  --uninstall     stop/remove installer-managed programs and unit; keep ~/.axo state
  --version       print the installed Axo version
  --user          per-user install in ~/.local (default for non-root)
  --system        system-wide install in /opt/axo (run as root; never starts a daemon)
  --prefix DIR    per-user install prefix (default ~/.local; absolute path)
  --no-start      install files and unit without starting/restarting the user service
  -h, --help      show this help
EOF
}

cleanup() {
  if [ -n "${stage_dir:-}" ] && [ -d "$stage_dir" ]; then
    rm -rf -- "$stage_dir"
  fi
  if [ -n "${tmp_dir:-}" ] && [ -d "$tmp_dir" ]; then
    rm -rf -- "$tmp_dir"
  fi
  if [ "${install_committed:-0}" = 0 ] && [ "${target_created:-0}" = 1 ] \
      && [ -n "${target_dir:-}" ] && [ -e "$target_dir" ]; then
    rm -rf -- "$target_dir"
  fi
  if [ "${runtime_created:-0}" = 1 ] && [ -n "${runtime_root:-}" ] && [ -d "$runtime_root" ]; then
    if [ -z "$(ls -A "$runtime_root" 2>/dev/null)" ]; then
      rmdir "$runtime_root" 2>/dev/null || true
    fi
  fi
}
trap cleanup 0
trap 'exit 130' INT TERM HUP

owner_uid() { stat -c %u "$1"; }
current_uid() { id -u; }
file_size() { stat -c %s "$1"; }
sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | cut -d' ' -f1
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$1" | sed 's/^.*= //'
  else
    fail "need sha256sum, shasum or openssl to verify the download"
  fi
}

normalize_code() {
  pair_code=$(printf '%s' "$1" | tr '[:lower:]' '[:upper:]' | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')
  case "$pair_code" in
    *[!0-9A-HJKMNP-TVZ-]*|'') fail "the pairing code should look like ABCD-EFGH" ;;
  esac
  printf '%s' "$pair_code" | grep -Eq '^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$' \
    || fail "the pairing code should look like ABCD-EFGH"
}

sd_escape() {
  printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g; s/%/%%/g'
}
sd_exec_escape() {
  printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g; s/%/%%/g; s/\$/$$/g'
}

write_unit_file() {
  unit_parent=${unit_path%/*}
  mkdir -p "$unit_parent" || fail "could not create $unit_parent"
  unit_tmp=$(mktemp "$unit_path.XXXXXX") || fail "could not create temporary unit file"
  exec_path=$(sd_exec_escape "$runtime_root/current/axod")
  runtime_env=$(sd_escape "$runtime_root/current")
  if ! printf '%s\n' \
    '# Managed by Axo installer (linux/packaging/install.sh)' \
    '[Unit]' \
    'Description=Axo personal host daemon' \
    'StartLimitIntervalSec=60' \
    'StartLimitBurst=3' \
    'After=network.target' \
    '' \
    '[Service]' \
    "Type=simple" \
    "ExecStart=\"$exec_path\" --server-dir %h/.axo/server --socket %h/.axo/server/axod.sock --host-credentials files" \
    'WorkingDirectory=%h' \
    "Environment=\"PATH=%h/.local/bin:/usr/local/bin:/usr/bin:/bin:$runtime_env\"" \
    'UMask=0077' \
    'Restart=on-failure' \
    'RestartSec=2' \
    'TimeoutStopSec=20' \
    'KillMode=control-group' \
    'SendSIGKILL=no' \
    'LimitNOFILE=10240' \
    '' \
    '[Install]' \
    'WantedBy=default.target' > "$unit_tmp"; then
    rm -f -- "$unit_tmp"
    fail "could not write $unit_path"
  fi
  chmod 644 "$unit_tmp" || { rm -f -- "$unit_tmp"; fail "could not set unit permissions"; }
  mv -f -- "$unit_tmp" "$unit_path" || { rm -f -- "$unit_tmp"; fail "could not install $unit_path"; }
}

check_commands() {
  command -v curl >/dev/null 2>&1 || fail "curl is required"
  command -v tar >/dev/null 2>&1 || fail "tar is required"
  command -v mktemp >/dev/null 2>&1 || fail "mktemp is required"
}

preflight_install() {
  uid=$(current_uid)
  if [ -L "$runtime_root" ]; then
    fail "refusing symlinked runtime directory: $runtime_root"
  fi
  if [ -e "$runtime_root" ]; then
    [ -d "$runtime_root" ] || fail "runtime path is not a directory: $runtime_root"
    [ "$(owner_uid "$runtime_root")" = "$uid" ] || fail "runtime directory is not owned by you: $runtime_root"
  fi
  if [ -L "$runtime_root/current" ]; then
    cur=$(readlink "$runtime_root/current")
    case "$cur" in
      */*) case "$cur" in "$runtime_root"/*) ;; *) fail "refusing foreign current symlink: $runtime_root/current" ;; esac ;;
      *) [ -d "$runtime_root/$cur" ] || fail "refusing foreign current symlink: $runtime_root/current" ;;
    esac
  elif [ -e "$runtime_root/current" ]; then
    fail "refusing non-symlink $runtime_root/current"
  fi
  if [ -L "$bin_dir/axo" ]; then
    target=$(readlink "$bin_dir/axo")
    home_check=${HOME:-/nonexistent}
    case "$target" in
      "$runtime_root"/*) ;;
      "$home_check"/.local/lib/axo-linux-runtimes/*) cli_legacy=1; legacy_cli_target=$target ;;
      *) fail "refusing to replace existing $bin_dir/axo (points to $target); move it aside and rerun" ;;
    esac
  elif [ -e "$bin_dir/axo" ]; then
    fail "refusing to replace existing $bin_dir/axo; move it aside and rerun"
  fi
  if [ -e "$unit_path" ] || [ -L "$unit_path" ]; then
    if [ -L "$unit_path" ] || [ ! -f "$unit_path" ]; then
      fail "refusing to replace non-regular systemd unit $unit_path"
    fi
    if grep -q '^# Managed by Axo installer' "$unit_path"; then
      :
    elif grep -q 'axo-linux-runtimes' "$unit_path"; then
      unit_legacy=1
    else
      fail "refusing to replace existing systemd unit $unit_path; move it aside and rerun"
    fi
  fi
}

validate_archive() {
  archive=$1
  list=$2
  verbose=$3
  tar -tzf "$archive" > "$list" 2>/dev/null || fail "the download is not a readable tar.gz archive"
  tar -tvzf "$archive" > "$verbose" 2>/dev/null || fail "the download is not a readable tar.gz archive"
  [ -s "$list" ] || fail "the download is an empty archive"
  if [ -n "$(sort "$list" | uniq -d)" ]; then
    fail "the download contains duplicate archive members"
  fi
  while IFS= read -r line; do
    kind=$(printf '%s' "$line" | cut -c1)
    case "$kind" in
      -|d) ;;
      *) fail "the download contains a non-file archive member" ;;
    esac
  done < "$verbose"
  seen_axo=0
  seen_axod=0
  seen_askpass=0
  seen_pi=0
  while IFS= read -r name; do
    case "$name" in
      axo) seen_axo=1 ;;
      axod) seen_axod=1 ;;
      axo-askpass) seen_askpass=1 ;;
      AxoPi/) ;;
      AxoPi/*)
        file=${name#AxoPi/}
        case "$file" in
          ''|*/*|*[!A-Za-z0-9._-]*) fail "unexpected archive member: $name" ;;
        esac
        case "$file" in
          *.js|*.mjs|*.json) ;;
          *) fail "unexpected archive member: $name" ;;
        esac
        [ "$file" = "index.js" ] && seen_pi=1
        ;;
      *) fail "unexpected archive member: $name" ;;
    esac
  done < "$list"
  [ "$seen_axo" = 1 ] && [ "$seen_axod" = 1 ] && [ "$seen_askpass" = 1 ] && [ "$seen_pi" = 1 ] \
    || fail "incomplete Linux runtime archive"
}

compare_tree() {
  left=$1
  right=$2
  for name in axo axod axo-askpass AxoPi/index.js; do
    [ -f "$right/$name" ] && [ ! -L "$right/$name" ] || return 1
    cmp -s "$left/$name" "$right/$name" || return 1
  done
  for file in "$left"/AxoPi/*; do
    base=${file##*/}
    [ -f "$right/AxoPi/$base" ] && [ ! -L "$right/AxoPi/$base" ] || return 1
    cmp -s "$file" "$right/AxoPi/$base" || return 1
  done
  for file in "$right"/AxoPi/*; do
    base=${file##*/}
    [ -f "$left/AxoPi/$base" ] || return 1
  done
  for entry in "$right"/*; do
    case "${entry##*/}" in
      axo|axod|axo-askpass|AxoPi) ;;
      *) return 1 ;;
    esac
  done
  return 0
}

wait_ready() {
  tries=0
  while [ "$tries" -lt 50 ]; do
    if "$runtime_root/current/axo" --json --timeout-ms 2000 daemon status 2>/dev/null \
        | grep -q '"ready"[[:space:]]*:[[:space:]]*true'; then
      return 0
    fi
    tries=$((tries + 1))
    sleep 0.2
  done
  return 1
}

rollback_install() {
  if [ "${service_stopped:-0}" = 1 ] && [ "${had_old_unit:-0}" = 0 ]; then
    systemctl --user disable --now axod.service >/dev/null 2>&1 \
      || systemctl --user stop axod.service >/dev/null 2>&1 || true
  fi
  restore_ok=1
  if [ -n "${old_current:-}" ]; then
    if ln -s "$old_current" "$runtime_root/.current.rollback.$$" 2>/dev/null \
        && mv -fT -- "$runtime_root/.current.rollback.$$" "$runtime_root/current" 2>/dev/null; then
      :
    else
      rm -f -- "$runtime_root/.current.rollback.$$"
      restore_ok=0
    fi
  else
    rm -f -- "$runtime_root/current" || restore_ok=0
  fi
  if [ "${had_old_unit:-0}" = 1 ] && [ -n "${tmp_dir:-}" ] && [ -f "$tmp_dir/old.unit" ]; then
    cp -p "$tmp_dir/old.unit" "$unit_path" 2>/dev/null || restore_ok=0
    if [ "${backup_created:-0}" = 1 ]; then rm -f -- "$unit_path.pre-installer"; fi
  else
    rm -f -- "$unit_path" || restore_ok=0
  fi
  if [ "${service_stopped:-0}" = 1 ]; then
    systemctl --user daemon-reload >/dev/null 2>&1 || true
    if [ "${had_old_unit:-0}" = 1 ]; then
      systemctl --user restart axod.service >/dev/null 2>&1 || true
    fi
  fi
  if [ "${target_created:-0}" = 1 ] && [ -n "${target_dir:-}" ]; then
    if [ "$restore_ok" = 1 ]; then
      rm -rf -- "$target_dir"
      target_created=0
    else
      warn "rollback could not fully restore the previous install; keeping $target_dir"
      install_committed=1
    fi
  fi
}

install_runtime() {
  umask 022
  check_commands
  origin=${AXO_ORIGIN%/}
  case "$origin" in
    https://*) ;;
    http://127.0.0.1|http://127.0.0.1:*|http://127.0.0.1/*|http://localhost|http://localhost:*|http://localhost/*|http://\[::1\]|http://\[::1\]:*|http://\[::1\]/*) ;;
    http://*) fail "AXO_ORIGIN must use https:// (plain http is only allowed for loopback tests)" ;;
    *) fail "AXO_ORIGIN must start with https:// or a loopback http://" ;;
  esac
  if [ "$action" = pair ]; then
    normalize_code "$pair_code"
  fi

  preflight_install

  tmp_dir=$(mktemp -d "${TMPDIR:-/tmp}/axo-install.XXXXXX") || fail "could not create temporary directory"
  latest="$tmp_dir/latest.json"
  say "Checking the latest Axo release"
  curl -fsSL --connect-timeout 20 --max-time 60 -o "$latest" "$origin/cdn/latest.json" \
    || fail "could not fetch $origin/cdn/latest.json"
  [ -s "$latest" ] || fail "the release manifest is empty"
  [ "$(file_size "$latest")" -le 65536 ] || fail "the release manifest is too large"
  compact="$tmp_dir/latest.compact.json"
  tr -d '\r\n' < "$latest" > "$compact"

  version=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$compact" | head -n 1)
  build=$(sed -n 's/.*"build"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$compact" | head -n 1)
  axod_build=$(sed -n 's/.*"axodBuild"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$compact" | head -n 1)
  commit=$(sed -n 's/.*"commit"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$compact" | head -n 1)
  printf '%s' "$version" | grep -Eq '^[0-9]+\.[0-9]+$' || fail "invalid release version"
  printf '%s' "$build" | grep -Eq '^[1-9][0-9]*$' || fail "invalid release build"
  printf '%s' "$axod_build" | grep -Eq '^[1-9][0-9]*$' || fail "invalid release daemon build"
  printf '%s' "$commit" | grep -Eq '^[a-f0-9]{40}$' || fail "invalid release commit"

  case "$(uname -m)" in
    x86_64) target=x86_64-unknown-linux-gnu ;;
    aarch64|arm64) target=aarch64-unknown-linux-gnu ;;
    *) fail "unsupported Linux architecture: $(uname -m)" ;;
  esac
  artifact=$(sed -n 's/.*"artifacts"[[:space:]]*:{[^}]*"'"$target"'"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$compact" | head -n 1)
  [ -n "$artifact" ] || fail "this release has no Linux artifact for $target"
  integrity_entry=$(sed -n 's/.*"'"$target"'"[[:space:]]*:[[:space:]]*{\([^}]*\)}.*/\1/p' "$compact" | head -n 1)
  [ -n "$integrity_entry" ] || fail "this release has no integrity for $target"
  expected_sha=$(printf '%s' "$integrity_entry" | sed -n 's/.*"sha256"[[:space:]]*:[[:space:]]*"\([a-f0-9]*\)".*/\1/p' | head -n 1)
  expected_size=$(printf '%s' "$integrity_entry" | sed -n 's/.*"size"[[:space:]]*:[[:space:]]*\([0-9]*\).*/\1/p' | head -n 1)
  case "$expected_sha" in *[!a-f0-9]*|'') fail "invalid release digest" ;; esac
  [ "${#expected_sha}" -eq 64 ] || fail "invalid release digest"
  case "$expected_size" in *[!0-9]*|''|0*) fail "invalid release size" ;; esac
  commit12=$(printf '%s' "$commit" | cut -c1-12)
  expected_artifact="axo-$version-$commit12-$target.tar.gz"
  [ "$artifact" = "$expected_artifact" ] || fail "release artifact does not match its release identity"
  case "$artifact" in *[!a-zA-Z0-9._-]*|*..*) fail "invalid release artifact filename" ;; esac

  archive="$tmp_dir/archive.tar.gz"
  say "Downloading $artifact"
  if [ -t 2 ]; then
    curl -fL --progress-bar --connect-timeout 20 --max-filesize "$expected_size" -o "$archive" "$origin/cdn/$artifact" \
      || fail "could not download $artifact"
  else
    curl -fsSL --connect-timeout 20 --max-filesize "$expected_size" -o "$archive" "$origin/cdn/$artifact" \
      || fail "could not download $artifact"
  fi
  [ "$(file_size "$archive")" = "$expected_size" ] || fail "the download is not the size the release names"
  [ "$(sha256_file "$archive")" = "$expected_sha" ] || fail "the download does not match the release's SHA-256"
  validate_archive "$archive" "$tmp_dir/members" "$tmp_dir/verbose"

  if [ ! -d "$runtime_root" ]; then
    mkdir -p "$runtime_root" || fail "could not create $runtime_root"
    runtime_created=1
  fi
  stage_dir=$(mktemp -d "$runtime_root/.staging.XXXXXX") || fail "could not stage the runtime"
  tar -xzf "$archive" -C "$stage_dir" --no-same-owner || fail "could not extract the runtime archive"
  for name in axo axod axo-askpass AxoPi/index.js; do
    [ -f "$stage_dir/$name" ] && [ ! -L "$stage_dir/$name" ] || fail "archive member is not a regular file: $name"
  done
  for file in "$stage_dir"/AxoPi/*; do
    [ -f "$file" ] && [ ! -L "$file" ] || fail "archive member is not a regular file: $file"
  done
  chmod 755 "$stage_dir" "$stage_dir/AxoPi" "$stage_dir/axo" "$stage_dir/axod" "$stage_dir/axo-askpass" || fail "could not set runtime permissions"
  chmod 644 "$stage_dir"/AxoPi/* || fail "could not set runtime permissions"
  got=$(HOME="${HOME:-/nonexistent}" "$stage_dir/axod" --version 2>/dev/null || true)
  [ "$got" = "axod $version.0 (build $axod_build)" ] || fail "the downloaded daemon does not match the release (got: ${got:-no version}); glibc may be too old"
  got=$(HOME="${HOME:-/nonexistent}" "$stage_dir/axo" --version 2>/dev/null || true)
  [ "$got" = "axo $version.0" ] || fail "the downloaded CLI does not match the release (got: ${got:-no version})"

  target_name="$version.0-$axod_build-$commit12"
  target_dir="$runtime_root/$target_name"
  if [ -e "$target_dir" ] || [ -L "$target_dir" ]; then
    [ -d "$target_dir" ] && [ ! -L "$target_dir" ] || fail "refusing non-directory runtime $target_dir"
    compare_tree "$stage_dir" "$target_dir" || fail "a different build already uses $target_dir; refusing to overwrite"
    rm -rf -- "$stage_dir"
    stage_dir=''
  else
    mv "$stage_dir" "$target_dir" || fail "could not install runtime into $target_dir"
    stage_dir=''
    target_created=1
  fi
  chmod 755 "$target_dir" "$target_dir/AxoPi" || fail "could not set runtime directory permissions"

  if [ -L "$runtime_root/current" ]; then
    old_current=$(readlink "$runtime_root/current")
  fi
  if [ -f "$unit_path" ]; then
    had_old_unit=1
    cp -p "$unit_path" "$tmp_dir/old.unit" || fail "could not save the existing systemd unit"
  fi
  state_changed=1
  if [ "$scope" = user ] && [ "$no_start" = 0 ]; then
    if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
      systemd_available=1
      systemctl --user stop axod.service >/dev/null 2>&1 || true
      service_stopped=1
      if [ -S "$HOME/.axo/server/axod.sock" ] && [ -x "$runtime_root/current/axo" ]; then
        if "$runtime_root/current/axo" --socket "$HOME/.axo/server/axod.sock" --json --timeout-ms 1500 daemon status >/dev/null 2>&1; then
          fail "an axod is already running outside the Axo systemd service; stop it and rerun"
        fi
      fi
    fi
  fi

  ln -s "$target_name" "$runtime_root/.current.$$" || fail "could not stage current symlink"
  mv -fT -- "$runtime_root/.current.$$" "$runtime_root/current" || { rm -f -- "$runtime_root/.current.$$"; fail "could not update $runtime_root/current"; }

  if [ "$unit_legacy" = 1 ] && [ ! -e "$unit_path.pre-installer" ]; then
    cp -p "$unit_path" "$unit_path.pre-installer" || fail "could not back up $unit_path"
    backup_created=1
  fi
  write_unit_file

  if [ "$scope" = user ] && [ "$no_start" = 0 ]; then
    if [ "$systemd_available" = 1 ]; then
      if ! systemctl --user daemon-reload >/dev/null 2>&1; then
        fail "systemd user daemon-reload failed"
      fi
      if ! systemctl --user enable axod.service >/dev/null 2>&1; then
        fail "could not enable axod.service"
      fi
      if ! systemctl --user restart axod.service >/dev/null 2>&1; then
        fail "could not start axod.service; inspect: systemctl --user status axod.service"
      fi
      if ! wait_ready; then
        fail "axod.service did not become ready; inspect: systemctl --user status axod.service"
      fi
    else
      warn "the systemd user manager is not available; installed files and unit only"
      warn "start it later with: systemctl --user daemon-reload && systemctl --user enable --now axod.service"
    fi
  elif [ "$scope" = system ]; then
    say "Installed system-wide files and the user unit"
    say "Each user can enable it with: systemctl --user daemon-reload && systemctl --user enable --now axod.service"
    user_unit_path="${XDG_CONFIG_HOME:-${HOME:-/nonexistent}/.config}/systemd/user/axod.service"
    if [ -f "$user_unit_path" ]; then
      warn "an existing per-user unit at $user_unit_path overrides $unit_path"
    fi
  fi

  mkdir -p "$bin_dir" || fail "could not create $bin_dir"
  if [ "$cli_legacy" = 1 ] && [ -n "$legacy_cli_target" ]; then
    legacy_tmp=$(mktemp "$runtime_root/.legacy-cli-target.XXXXXX") || fail "could not record the previous CLI link"
    printf '%s\n' "$legacy_cli_target" > "$legacy_tmp" || { rm -f -- "$legacy_tmp"; fail "could not record the previous CLI link"; }
    chmod 644 "$legacy_tmp" || { rm -f -- "$legacy_tmp"; fail "could not record the previous CLI link"; }
    mv -f -- "$legacy_tmp" "$runtime_root/.legacy-cli-target" || { rm -f -- "$legacy_tmp"; fail "could not record the previous CLI link"; }
  fi
  ln -s "$runtime_root/current/axo" "$bin_dir/.axo.$$" || fail "could not create CLI link"
  mv -fT -- "$bin_dir/.axo.$$" "$bin_dir/axo" || { rm -f -- "$bin_dir/.axo.$$"; fail "could not install $bin_dir/axo"; }
  install_committed=1
  state_changed=0

  if ! command -v pi >/dev/null 2>&1; then
    warn "Pi is not on your PATH. Axo Sessions run it; install it with:"
    warn "  curl -fsSL https://pi.dev/install.sh | sh"
  fi
  say "Installed Axo $version.0 (build $axod_build, $commit12)"
  if [ "$scope" = user ]; then
    say "Runtime: $runtime_root/current"
    say "Command: $bin_dir/axo"
    say "Unit:    $unit_path"
    if [ "$no_start" = 0 ] && [ "$systemd_available" = 1 ]; then
      say "axod is running"
    elif [ "$no_start" = 1 ]; then
      say "Service not started (--no-start)"
    fi
  fi

  if [ "$action" = pair ]; then
    pair_host
  else
    if [ "$scope" = user ]; then
      say "Pair this host with: axo --json relay link ABCD-EFGH (or rerun with --pair CODE)"
    fi
  fi
}

pair_host() {
  if [ -x "$bin_dir/axo" ]; then
    cli_bin="$bin_dir/axo"
  elif command -v axo >/dev/null 2>&1; then
    cli_bin=$(command -v axo)
  else
    fail "Axo is not installed; run this installer first"
  fi
  if ! "$cli_bin" --json --timeout-ms 3000 daemon status >/dev/null 2>&1; then
    fail "axod is not running; start it with: systemctl --user daemon-reload && systemctl --user enable --now axod.service"
  fi
  say "Pairing this host with Axo"
  "$cli_bin" --json --timeout-ms 120000 relay link "$pair_code" >/dev/null \
    || fail "pairing failed; check that the code is current and this host can reach Axo"
  say "Paired this host with Axo"
}

unpair_host() {
  if [ -x "$bin_dir/axo" ]; then
    cli_bin="$bin_dir/axo"
  elif command -v axo >/dev/null 2>&1; then
    cli_bin=$(command -v axo)
  else
    fail "Axo is not installed"
  fi
  if ! "$cli_bin" --json --timeout-ms 3000 daemon status >/dev/null 2>&1; then
    fail "axod is not running; start it before unpairing"
  fi
  say "Unpairing this host from Axo"
  "$cli_bin" --yes --json --timeout-ms 120000 relay unlink >/dev/null \
    || fail "could not unpair; axod may be unreachable"
  say "Unpaired. Local Sessions and ~/.axo data were preserved."
}

uninstall_install() {
  uid=$(current_uid)
  if [ -L "$runtime_root" ]; then
    fail "refusing to remove symlinked runtime path $runtime_root"
  fi
  if [ -e "$runtime_root" ]; then
    [ -d "$runtime_root" ] || fail "runtime path is not a directory: $runtime_root"
    [ "$(owner_uid "$runtime_root")" = "$uid" ] || fail "runtime directory is not owned by you: $runtime_root"
  fi
  unit_is_ours=0
  if [ -f "$unit_path" ] && [ ! -L "$unit_path" ] && grep -q '^# Managed by Axo installer' "$unit_path"; then
    unit_is_ours=1
  fi
  if [ "$unit_is_ours" = 1 ] && [ "$scope" = user ] && command -v systemctl >/dev/null 2>&1 \
      && systemctl --user show-environment >/dev/null 2>&1; then
    systemctl --user disable --now axod.service >/dev/null 2>&1 || true
  fi
  if [ "$unit_is_ours" = 1 ]; then
    if [ -f "$unit_path.pre-installer" ] && [ ! -L "$unit_path.pre-installer" ]; then
      mv -f -- "$unit_path.pre-installer" "$unit_path" || fail "could not restore previous unit"
      warn "restored the previous systemd unit from $unit_path.pre-installer"
    else
      rm -f -- "$unit_path" || fail "could not remove $unit_path"
    fi
    if [ "$scope" = user ] && command -v systemctl >/dev/null 2>&1 \
        && systemctl --user show-environment >/dev/null 2>&1; then
      systemctl --user daemon-reload >/dev/null 2>&1 || true
    fi
  elif [ -e "$unit_path" ] || [ -L "$unit_path" ]; then
    warn "leaving unmanaged unit $unit_path in place"
  fi

  legacy_target=''
  if [ -d "$runtime_root" ] && [ ! -L "$runtime_root" ] \
      && [ -f "$runtime_root/.legacy-cli-target" ] && [ ! -L "$runtime_root/.legacy-cli-target" ]; then
    legacy_target=$(head -n 1 "$runtime_root/.legacy-cli-target")
  fi
  removed_link=0
  if [ -L "$bin_dir/axo" ]; then
    link_target=$(readlink "$bin_dir/axo")
    case "$link_target" in
      "$runtime_root"/*)
        rm -f -- "$bin_dir/axo" || fail "could not remove $bin_dir/axo"
        removed_link=1
        ;;
      *) warn "leaving $bin_dir/axo (not managed by this installer)" ;;
    esac
  elif [ -e "$bin_dir/axo" ]; then
    warn "leaving $bin_dir/axo (not managed by this installer)"
  fi
  if [ -n "$legacy_target" ] && [ ! -e "$bin_dir/axo" ] && [ ! -L "$bin_dir/axo" ]; then
    case "$legacy_target" in
      /*) if [ -e "$legacy_target" ]; then
            mkdir -p "$bin_dir"
            ln -s "$legacy_target" "$bin_dir/axo" || warn "could not restore previous CLI link"
            warn "restored the previous CLI link: $bin_dir/axo"
          fi ;;
    esac
  fi

  removed_runtime=0
  if [ -d "$runtime_root" ]; then
    rm -rf -- "$runtime_root" || fail "could not remove $runtime_root"
    removed_runtime=1
  fi

  if [ "$removed_runtime" = 0 ] && [ "$removed_link" = 0 ] && [ "$unit_is_ours" = 0 ]; then
    if [ "$scope" = user ] && { [ -e /usr/bin/axo ] || [ -e /usr/lib/axo/axod ] || [ -e /usr/libexec/axo/axod ]; }; then
      fail "Axo is installed as a system package; remove it with: sudo apt remove axo (Debian/Ubuntu) or sudo dnf remove axo (Fedora/RHEL)"
    fi
    if [ "$scope" = user ]; then
      say "Axo is not installed in $prefix"
    else
      say "Axo is not installed system-wide"
    fi
    return 0
  fi
  if [ "$scope" = user ]; then
    say "Removed Axo programs from $prefix"
    say "Preserved user state in $HOME/.axo; remove it manually to delete Sessions and credentials."
  else
    say "Removed system-wide Axo files"
    say "Per-user ~/.axo state and running user daemons were not touched; stop user services before removal."
  fi
}

print_version() {
  if [ -x "$bin_dir/axo" ]; then
    "$bin_dir/axo" --version
    if [ -L "$runtime_root/current" ]; then
      target=$(readlink "$runtime_root/current")
      printf 'runtime %s\n' "${target##*/}"
    fi
    return 0
  fi
  if command -v axo >/dev/null 2>&1; then
    axo --version
    return 0
  fi
  fail "Axo is not installed"
}

main() {
  while [ $# -gt 0 ]; do
    case "$1" in
      --pair)
        [ "$action" = install ] || usage_fail "choose one of --pair, --unpair, --uninstall, --version"
        [ $# -ge 2 ] || usage_fail "--pair requires CODE"
        action=pair
        pair_code=$2
        shift 2
        ;;
      --pair=*)
        [ "$action" = install ] || usage_fail "choose one of --pair, --unpair, --uninstall, --version"
        action=pair
        pair_code=${1#--pair=}
        shift
        ;;
      --unpair)
        [ "$action" = install ] || usage_fail "choose one of --pair, --unpair, --uninstall, --version"
        action=unpair
        shift
        ;;
      --uninstall)
        [ "$action" = install ] || usage_fail "choose one of --pair, --unpair, --uninstall, --version"
        action=uninstall
        shift
        ;;
      --version)
        [ "$action" = install ] || usage_fail "choose one of --pair, --unpair, --uninstall, --version"
        action=version
        shift
        ;;
      --system) want_system=1; shift ;;
      --user) want_user=1; shift ;;
      --prefix)
        [ $# -ge 2 ] || usage_fail "--prefix requires a directory"
        prefix_arg=$2
        shift 2
        ;;
      --prefix=*) prefix_arg=${1#--prefix=}; shift ;;
      --no-start) no_start=1; shift ;;
      -h|--help) usage; exit 0 ;;
      *) usage_fail "unknown option: $1" ;;
    esac
  done
  if [ "$want_system" = 1 ] && [ "$want_user" = 1 ]; then
    usage_fail "--system and --user cannot be combined"
  fi
  if [ "$want_system" = 1 ] && [ -n "$prefix_arg" ]; then
    usage_fail "--prefix is only for per-user installs"
  fi
  uid=$(current_uid)
  if [ "$want_system" = 1 ]; then
    scope=system
  elif [ "$want_user" = 1 ] || [ -n "$prefix_arg" ]; then
    scope=user
  elif [ "$uid" = 0 ]; then
    scope=system
  else
    scope=user
  fi
  if [ "$scope" = system ] && [ "$uid" != 0 ]; then
    fail "--system installs system-wide files; run it with sudo"
  fi
  if [ "$scope" = user ]; then
    [ -n "${HOME:-}" ] || fail "HOME must be set"
    case "$HOME" in /*) ;; *) fail "HOME must be an absolute path" ;; esac
    prefix=${prefix_arg:-"$HOME/.local"}
    case "$prefix" in /*) ;; *) fail "--prefix must be an absolute path" ;; esac
    prefix=${prefix%/}
    [ -n "$prefix" ] || fail "invalid --prefix"
    runtime_root="$prefix/lib/axo"
    bin_dir="$prefix/bin"
    config_home=${XDG_CONFIG_HOME:-"$HOME/.config"}
    case "$config_home" in /*) ;; *) config_home="$HOME/.config" ;; esac
    unit_path="$config_home/systemd/user/axod.service"
  else
    runtime_root=/opt/axo
    bin_dir=/usr/local/bin
    unit_path=/usr/lib/systemd/user/axod.service
  fi
  if [ "$action" = install ] && [ -n "$AXO_PAIRING_CODE" ]; then
    action=pair
    pair_code=$AXO_PAIRING_CODE
  fi
  case "$action" in
    install|pair) install_runtime ;;
    unpair) unpair_host ;;
    uninstall) uninstall_install ;;
    version) print_version ;;
  esac
}

main "$@"
