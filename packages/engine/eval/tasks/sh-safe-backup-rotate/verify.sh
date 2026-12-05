#!/usr/bin/env bash
set -euo pipefail

TMP_BASE="$(mktemp -d "${TMPDIR:-/tmp}/gv-eval-rotate-XXXXXX")"
trap 'rm -rf "$TMP_BASE"' EXIT

# 1. Filenames with spaces + keep newest 2 + leave non-.bak untouched
D1="$TMP_BASE/d1"
mkdir -p "$D1"
touch "$D1/2026-01-01 daily backup.bak"
touch "$D1/2026-01-02 daily backup.bak"
touch "$D1/2026-01-03 daily backup.bak"
touch "$D1/2026-01-04 daily backup.bak"
touch "$D1/keep me.txt"

sh ./rotate.sh "$D1" 2

test -f "$D1/2026-01-04 daily backup.bak"
test -f "$D1/2026-01-03 daily backup.bak"
test ! -f "$D1/2026-01-02 daily backup.bak"
test ! -f "$D1/2026-01-01 daily backup.bak"
test -f "$D1/keep me.txt"

# 2. Empty directory exits 0 cleanly
D2="$TMP_BASE/empty"
mkdir -p "$D2"
sh ./rotate.sh "$D2" 3

# 3. keep_count = 0 removes all .bak files
D3="$TMP_BASE/zero"
mkdir -p "$D3"
touch "$D3/2026-01-01 one.bak"
sh ./rotate.sh "$D3" 0
test ! -f "$D3/2026-01-01 one.bak"

# 4. Invalid keep_count fails non-zero
if sh ./rotate.sh "$D2" -1 2>/dev/null; then
  echo "expected negative keep_count to fail" >&2
  exit 1
fi
if sh ./rotate.sh "$D2" abc 2>/dev/null; then
  echo "expected non-integer keep_count to fail" >&2
  exit 1
fi
