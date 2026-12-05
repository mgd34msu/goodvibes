#!/bin/sh
set -eu

DIR="$1"
KEEP="$2"

i=0
for f in $(ls -r $DIR/*.bak); do
  i=$((i + 1))
  if [ "$i" -ge "$KEEP" ]; then
    rm $f
  fi
done
