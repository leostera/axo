#!/bin/bash
set -euo pipefail
# Comparison gate for the original tools-ask handoff; Feynman uses Bun.hash.
# $1: the check script to run, beside this one.
readonly bun=/opt/homebrew/bin/bun
[[ -x "$bun" ]] || { echo 'The tools-ask comparison gate requires the installed Bun runtime' >&2; exit 1; }
cd "$TEST_SRCDIR/$TEST_WORKSPACE/specs"
exec "$bun" run "./$1"
