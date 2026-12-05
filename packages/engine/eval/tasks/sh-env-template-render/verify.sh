#!/usr/bin/env bash
set -euo pipefail

TMP_BASE="$(mktemp -d "${TMPDIR:-/tmp}/gv-eval-render-XXXXXX")"
trap 'rm -rf "$TMP_BASE"' EXIT

TPL="$TMP_BASE/app.conf.tpl"
cat <<'EOF' > "$TPL"
endpoint={{API_URL}}
label={{LABEL}}
literal=$HOME
pair={{A}}={{B}}
EOF

OUT="$(API_URL='https://example.test/v1?a=1&b=2' LABEL='cost $5 \1 & /ok/' A='x' B='y' sh ./render.sh "$TPL")"
EXPECTED=$'endpoint=https://example.test/v1?a=1&b=2\nlabel=cost $5 \\1 & /ok/\nliteral=$HOME\npair=x=y'
if [ "$OUT" != "$EXPECTED" ]; then
  echo "Rendered output mismatch:" >&2
  echo "GOT:" >&2
  printf '%s\n' "$OUT" >&2
  echo "EXPECTED:" >&2
  printf '%s\n' "$EXPECTED" >&2
  exit 1
fi

# Missing required env var must exit non-zero
if API_URL='https://example.test' LABEL='ok' A='x' sh ./render.sh "$TPL" >/dev/null 2>&1; then
  echo "expected unset placeholder B to fail" >&2
  exit 1
fi
