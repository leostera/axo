#!/bin/bash
# Removes Axo installed by the pkg installer. User data and credentials are preserved
# unless --purge is passed. Safe to run repeatedly; never replaces or deletes foreign paths.
set -euo pipefail
umask 022

ROOT="${AXO_INSTALL_ROOT:-/}"
[ -n "$ROOT" ] || ROOT=/
if [ "$ROOT" != "/" ]; then ROOT="${ROOT%/}"; fi
ROOT_PREFIX=""
if [ "$ROOT" != "/" ]; then ROOT_PREFIX="$ROOT"; fi

PURGE=0
for arg in "$@"; do
  case "$arg" in
    --purge) PURGE=1 ;;
    -h|--help)
      cat <<'EOF'
Usage: axo-uninstall [--purge]

Removes /Applications/Axo.app, the /usr/local/bin/axo, axod and axo-uninstall links,
the installed uninstall helper, and Axo's LaunchAgent jobs. User data in ~/.axo,
preferences and credentials are preserved unless --purge is given.
Run with sudo when removing the system-wide /Applications/Axo.app.
EOF
      exit 0
      ;;
    *)
      echo "axo-uninstall: unknown option: $arg" >&2
      exit 2
      ;;
  esac
done

log() { printf 'axo-uninstall: %s\n' "$*"; }
warn() { printf 'axo-uninstall: warning: %s\n' "$*" >&2; }
FAILED=0

if [ -n "${AXO_UNINSTALL_HOME:-}" ]; then
  HOME_DIR="$AXO_UNINSTALL_HOME"
  TARGET_USER=""
  TARGET_UID=""
elif [ "$ROOT" != "/" ]; then
  HOME_DIR="${AXO_UNINSTALL_HOME:-}"
  TARGET_USER=""
  TARGET_UID=""
else
  TARGET_USER=""
  if [ "${EUID:-$(id -u)}" -eq 0 ]; then
    if [ -n "${SUDO_USER:-}" ] && [ "${SUDO_USER}" != "root" ]; then
      TARGET_USER="$SUDO_USER"
    else
      TARGET_USER=$(/usr/bin/stat -f '%Su' /dev/console 2>/dev/null || true)
      case "$TARGET_USER" in
        ""|root|loginwindow|_mbsetupuser) TARGET_USER="" ;;
      esac
    fi
  else
    TARGET_USER=$(/usr/bin/id -un)
  fi
  TARGET_UID=""
  HOME_DIR="${HOME:-/var/root}"
  if [ -n "$TARGET_USER" ]; then
    TARGET_UID=$(/usr/bin/id -u "$TARGET_USER" 2>/dev/null || true)
    resolved=$(/usr/bin/dscl . -read "/Users/$TARGET_USER" NFSHomeDirectory 2>/dev/null | /usr/bin/awk '{print $2}' || true)
    if [ -n "$resolved" ]; then HOME_DIR="$resolved"; fi
  fi
fi

LIVE=0
if [ "$ROOT" = "/" ] && [ "${AXO_UNINSTALL_SKIP_LAUNCHCTL:-0}" != "1" ]; then
  LIVE=1
fi

if [ "$LIVE" -eq 1 ] && [ -n "$TARGET_UID" ]; then
  /bin/launchctl bootout "gui/$TARGET_UID/dev.leostera.axo.app" >/dev/null 2>&1 || true
  /bin/launchctl bootout "gui/$TARGET_UID/dev.leostera.axo.axod" >/dev/null 2>&1 || true
  for plist in \
    "$HOME_DIR/Library/LaunchAgents/dev.leostera.axo.app.plist" \
    "$HOME_DIR/Library/LaunchAgents/dev.leostera.axo.axod.plist"; do
    if [ -f "$plist" ] || [ -L "$plist" ]; then
      if rm -f "$plist"; then
        log "removed $plist"
      else
        warn "could not remove $plist"
        FAILED=1
      fi
    fi
  done

  pids=$(/bin/ps -axo pid=,command= | /usr/bin/awk '$2 ~ /^\/Applications\/Axo\.app\/Contents\/(MacOS\/Axo|Helpers\/axod)( |$)/ {print $1}')
  if [ -n "$pids" ]; then
    for pid in $pids; do
      /bin/kill -TERM "$pid" 2>/dev/null || true
    done
    for _ in 1 2 3 4 5; do
      /bin/sleep 1
      pids=$(/bin/ps -axo pid=,command= | /usr/bin/awk '$2 ~ /^\/Applications\/Axo\.app\/Contents\/(MacOS\/Axo|Helpers\/axod)( |$)/ {print $1}')
      if [ -z "$pids" ]; then break; fi
    done
    if [ -n "$pids" ]; then
      for pid in $pids; do
        /bin/kill -KILL "$pid" 2>/dev/null || true
      done
      warn "forced remaining Axo processes to stop"
    fi
  fi
fi

remove_app() {
  local app=$1
  if [ ! -e "$app" ] && [ ! -L "$app" ]; then
    return 0
  fi
  if [ -L "$app" ]; then
    warn "not removing $app: it is a symlink"
    return 0
  fi
  local plist="$app/Contents/Info.plist"
  if [ ! -f "$plist" ]; then
    warn "not removing $app: no Info.plist to confirm it is Axo"
    return 0
  fi
  local bundle
  bundle=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$plist" 2>/dev/null || true)
  if [ "$bundle" != "dev.leostera.axo" ]; then
    warn "not removing $app: bundle identifier is '${bundle:-missing}', not dev.leostera.axo"
    return 0
  fi
  if rm -rf "$app"; then
    log "removed $app"
  else
    warn "could not remove $app; run with sudo"
    FAILED=1
  fi
}

remove_link() {
  local dest=$1
  shift
  if [ ! -L "$dest" ]; then
    if [ -e "$dest" ]; then
      warn "not removing $dest: it is not a symlink"
    fi
    return 0
  fi
  local target
  target=$(/usr/bin/readlink "$dest" 2>/dev/null || true)
  local allowed
  for allowed in "$@"; do
    if [ "$target" = "$allowed" ]; then
      if rm -f "$dest"; then
        log "removed $dest"
      else
        warn "could not remove $dest; run with sudo"
        FAILED=1
      fi
      return 0
    fi
  done
  warn "not removing $dest: it points to ${target:-?}"
}

remove_link "$ROOT_PREFIX/usr/local/bin/axo" \
  "/Applications/Axo.app/Contents/Helpers/axo" \
  "../../../Applications/Axo.app/Contents/Helpers/axo" \
  "$HOME_DIR/Applications/Axo.app/Contents/Helpers/axo" \
  "$ROOT_PREFIX/Applications/Axo.app/Contents/Helpers/axo"
remove_link "$ROOT_PREFIX/usr/local/bin/axod" \
  "/Applications/Axo.app/Contents/Helpers/axod" \
  "../../../Applications/Axo.app/Contents/Helpers/axod" \
  "$HOME_DIR/Applications/Axo.app/Contents/Helpers/axod" \
  "$ROOT_PREFIX/Applications/Axo.app/Contents/Helpers/axod"
remove_link "$ROOT_PREFIX/usr/local/bin/axo-uninstall" \
  "/usr/local/share/axo/uninstall.sh" \
  "../share/axo/uninstall.sh" \
  "$ROOT_PREFIX/usr/local/share/axo/uninstall.sh"

remove_app "$ROOT_PREFIX/Applications/Axo.app"
if [ -n "$HOME_DIR" ]; then
  remove_app "$HOME_DIR/Applications/Axo.app"
fi

SHARE_DIR="$ROOT_PREFIX/usr/local/share/axo"
if [ -f "$SHARE_DIR/uninstall.sh" ] || [ -L "$SHARE_DIR/uninstall.sh" ]; then
  if rm -f "$SHARE_DIR/uninstall.sh"; then
    log "removed $SHARE_DIR/uninstall.sh"
  else
    warn "could not remove $SHARE_DIR/uninstall.sh; run with sudo"
    FAILED=1
  fi
fi
rmdir "$SHARE_DIR" 2>/dev/null || true

if [ "$LIVE" -eq 1 ] && [ "${EUID:-$(id -u)}" -eq 0 ]; then
  /usr/sbin/pkgutil --forget dev.leostera.axo.pkg >/dev/null 2>&1 || true
fi

if [ "$PURGE" -eq 1 ]; then
  if [ -z "$HOME_DIR" ]; then
    warn "not removing user data: no home directory selected"
    exit "$FAILED"
  fi
  for path in \
    "$HOME_DIR/.axo" \
    "$HOME_DIR/Library/Application Support/Axo" \
    "$HOME_DIR/Library/Caches/dev.leostera.axo" \
    "$HOME_DIR/Library/Saved Application State/dev.leostera.axo.savedState"; do
    if [ -e "$path" ] || [ -L "$path" ]; then
      if rm -rf "$path"; then
        log "removed $path"
      else
        warn "could not remove $path"
        FAILED=1
      fi
    fi
  done
  prefs="$HOME_DIR/Library/Preferences/dev.leostera.axo.plist"
  if [ -f "$prefs" ] || [ -L "$prefs" ]; then
    if rm -f "$prefs"; then
      log "removed $prefs"
    else
      warn "could not remove $prefs"
      FAILED=1
    fi
  fi
  if [ "$LIVE" -eq 1 ] && [ -n "$TARGET_USER" ]; then
    if [ "${EUID:-$(id -u)}" -eq 0 ] && [ "$TARGET_USER" != "$(/usr/bin/id -un)" ]; then
      /usr/bin/sudo -u "$TARGET_USER" /usr/bin/defaults delete dev.leostera.axo >/dev/null 2>&1 || true
    else
      /usr/bin/defaults delete dev.leostera.axo >/dev/null 2>&1 || true
    fi
    if [ -x /usr/bin/security ]; then
      for service in dev.leostera.axo.host-credential dev.leostera.axo.access dev.leostera.axo.phone.access; do
        /usr/bin/security delete-generic-password -s "$service" >/dev/null 2>&1 || true
      done
    fi
  fi
  log "removed local Axo data and preferences"
else
  if [ -n "$HOME_DIR" ]; then
    log "kept user data in $HOME_DIR/.axo and credentials; pass --purge to remove local data"
  fi
fi

exit "$FAILED"
