#!/usr/bin/env bash
set -euo pipefail

# Remove GoodVibes v4 CLI shims without deleting ~/.goodvibes (v3) or ~/.goodvibes/next user data
# unless --purge-next-state is explicitly passed.

if [ -z "${HOME:-}" ] && [ -z "${GOODVIBES_BIN_DIR:-}" ]; then
  echo "Error: HOME is unset and GOODVIBES_BIN_DIR was not provided." >&2
  exit 2
fi

BIN_DIR="${GOODVIBES_BIN_DIR:-${HOME}/.local/bin}"
PURGE=0

for arg in "$@"; do
  case "${arg}" in
    --purge-next-state) PURGE=1 ;;
    *) echo "Unknown option: ${arg}" >&2; exit 2 ;;
  esac
done

rm -f -- "${BIN_DIR}/goodvibes" "${BIN_DIR}/goodvibes-agent" "${BIN_DIR}/goodvibes-daemon"
echo "Removed GoodVibes v4 shims from ${BIN_DIR}."

canonicalize_path() {
  local raw="$1"
  if realpath -m / >/dev/null 2>&1; then
    realpath -m -- "${raw}"
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c 'import os, sys; print(os.path.realpath(sys.argv[1]))' "${raw}"
  elif command -v bun >/dev/null 2>&1; then
    bun -e 'import { realpathSync } from "node:fs"; import { resolve } from "node:path"; const p = resolve(process.argv[1]!); try { console.log(realpathSync(p)); } catch { console.log(p); }' -- "${raw}"
  else
    return 1
  fi
}

if [ "${PURGE}" -eq 1 ]; then
  if [ -z "${GOODVIBES_HOME:-}" ] && [ -z "${HOME:-}" ]; then
    echo "Refusing to purge: both GOODVIBES_HOME and HOME are unset." >&2
    exit 2
  fi
  RAW_STATE="${GOODVIBES_HOME:-${HOME}/.goodvibes/next}"
  case "${RAW_STATE}" in
    /*) ;;
    *)
      echo "Refusing non-absolute purge target: ${RAW_STATE}" >&2
      exit 2
      ;;
  esac
  if ! STATE_DIR="$(canonicalize_path "${RAW_STATE}")"; then
    echo "Refusing to purge: unable to canonicalize path safely." >&2
    exit 2
  fi
  CANON_HOME="$(canonicalize_path "${HOME:-/nonexistent}" 2>/dev/null || echo "/nonexistent")"
  case "${STATE_DIR}" in
    /*) ;;
    *)
      echo "Refusing non-absolute purge target: ${STATE_DIR}" >&2
      exit 2
      ;;
  esac
  case "${STATE_DIR}" in
    ""|"/"|"/bin"|"/boot"|"/dev"|"/etc"|"/home"|"/lib"|"/lib64"|"/opt"|"/proc"|"/root"|"/run"|"/sbin"|"/sys"|"/tmp"|"/usr"|"/var"|"/Users"|"/System"|"/Applications"|"/Library"|"/private"|"/private/etc"|"/private/tmp"|"/private/var"|"${CANON_HOME}"|"${CANON_HOME}/.goodvibes")
      echo "Refusing unsafe purge target: ${STATE_DIR}" >&2
      exit 2
      ;;
  esac
  rm -rf -- "${STATE_DIR}"
  echo "Purged isolated v4 state directory: ${STATE_DIR}"
fi
