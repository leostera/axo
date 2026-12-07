#!/bin/sh
set -eu
exec /usr/bin/python3 -B "$(dirname "$0")/build_bundle_test.py"
