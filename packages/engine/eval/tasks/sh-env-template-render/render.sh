#!/bin/sh
set -eu

TEMPLATE="$1"
CONTENT="$(cat "$TEMPLATE")"
for var in HOST URL TOKEN; do
  val="$(eval "printf '%s' \"\${$var:-}\"")"
  CONTENT="$(printf '%s\n' "$CONTENT" | sed "s/{{$var}}/$val/g")"
done
printf '%s\n' "$CONTENT"
