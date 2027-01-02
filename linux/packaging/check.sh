#!/bin/sh
# Offline checks for Linux packaging and the one-line installer.
set -eu
cd "$(dirname "$0")/../.."
sh -n linux/packaging/install.sh
if command -v shellcheck >/dev/null 2>&1; then
  shellcheck -s sh linux/packaging/install.sh
fi
python3 -m unittest linux/packaging/build_packages_test.py -v
python3 -m unittest linux/packaging/install_test.py -v
