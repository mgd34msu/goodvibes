#!/usr/bin/env bash
set -euo pipefail

# Remove GoodVibes v4 CLI shims and installed runtime binaries without deleting
# ~/.goodvibes/v3 or ~/.goodvibes/v4 user data unless --purge-state is explicitly passed.

if [ -z "${HOME:-}" ] && [ -z "${GOODVIBES_BIN_DIR:-}" ]; then
  echo "Error: HOME is unset and GOODVIBES_BIN_DIR was not provided." >&2
  exit 2
fi

BIN_DIR="${GOODVIBES_BIN_DIR:-${HOME}/.local/bin}"
PURGE=0

for arg in "$@"; do
  case "${arg}" in
    --purge-state) PURGE=1 ;;
    --help|-h)
      cat <<EOF
GoodVibes v4 Uninstaller
Usage: uninstall.sh [--purge-state]

Removes GoodVibes v4 CLI shims and ~/.goodvibes/v4/runtime binaries.
User state (~/.goodvibes/v4) is preserved unless --purge-state is passed.
Legacy v3 state (~/.goodvibes/v3 and ~/.goodvibes) is NEVER modified or deleted.
EOF
      exit 0
      ;;
    *) echo "Unknown option: ${arg}" >&2; exit 2 ;;
  esac
done

canonicalize_existing_or_parent() {
  local raw="$1"
  if realpath -m / >/dev/null 2>&1; then
    realpath -m -- "${raw}"
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c 'import os, sys; print(os.path.realpath(sys.argv[1]))' "${raw}"
  elif command -v bun >/dev/null 2>&1; then
    bun -e '
      import { realpathSync } from "node:fs";
      import { basename, dirname, join, resolve } from "node:path";
      function canon(p: string): string {
        const abs = resolve(p);
        try { return realpathSync(abs); } catch {
          const parent = dirname(abs);
          if (parent === abs) return abs;
          return join(canon(parent), basename(abs));
        }
      }
      console.log(canon(process.argv[1]!));
    ' -- "${raw}"
  else
    return 1
  fi
}

STATE_DIR=""
if [ "${PURGE}" -eq 1 ]; then
  if [ -z "${GOODVIBES_HOME:-}" ] && [ -z "${HOME:-}" ]; then
    echo "Refusing to purge: both GOODVIBES_HOME and HOME are unset." >&2
    exit 2
  fi
  RAW_STATE="${GOODVIBES_HOME:-${HOME}/.goodvibes/v4}"
  case "${RAW_STATE}" in
    /*) ;;
    *)
      echo "Refusing non-absolute purge target: ${RAW_STATE}" >&2
      exit 2
      ;;
  esac
  if [ -L "${RAW_STATE}" ]; then
    echo "Refusing to purge symbolic link: ${RAW_STATE}" >&2
    exit 2
  fi
  if ! STATE_DIR="$(canonicalize_existing_or_parent "${RAW_STATE}")"; then
    echo "Refusing to purge: unable to canonicalize path safely." >&2
    exit 2
  fi
  STATE_DIR="${STATE_DIR%/}"
  if [ -z "${STATE_DIR}" ] || [ -L "${STATE_DIR}" ]; then
    echo "Refusing unsafe purge target: ${RAW_STATE}" >&2
    exit 2
  fi
  case "${STATE_DIR}" in
    /*) ;;
    *)
      echo "Refusing non-absolute purge target: ${STATE_DIR}" >&2
      exit 2
      ;;
  esac

  CANON_HOME="$(canonicalize_existing_or_parent "${HOME:-/nonexistent}" 2>/dev/null || echo "/nonexistent")"
  CANON_HOME="${CANON_HOME%/}"

  # Hard safety invariant: NEVER delete ~/.goodvibes/v3, ~/.goodvibes, $HOME, or any system subtree.
  case "${STATE_DIR}" in
    "${CANON_HOME}/.goodvibes/v3"|"${CANON_HOME}/.goodvibes/v3/"*|"${CANON_HOME}/.goodvibes"|"${CANON_HOME}")
      echo "Refusing protected purge target (legacy v3 or home root): ${STATE_DIR}" >&2
      exit 2
      ;;
    "/"|"/bin"|"/bin/"*|"/boot"|"/boot/"*|"/dev"|"/dev/"*|"/etc"|"/etc/"*|"/home"|"/lib"|"/lib/"*|"/lib64"|"/lib64/"*|"/opt"|"/opt/"*|"/proc"|"/proc/"*|"/root"|"/root/"*|"/run"|"/run/"*|"/sbin"|"/sbin/"*|"/sys"|"/sys/"*|"/tmp"|"/usr"|"/usr/"*|"/var"|"/var/"*|"/Users"|"/System"|"/System/"*|"/Applications"|"/Applications/"*|"/Library"|"/Library/"*|"/private"|"/private/etc"|"/private/etc/"*|"/private/tmp"|"/private/var"|"/private/var/"*)
      echo "Refusing protected system purge target: ${STATE_DIR}" >&2
      exit 2
      ;;
  esac

  # Strict allowlist: only permit ~/.goodvibes/v4, ~/.goodvibes/next, or an explicit custom
  # directory containing an unambiguous GoodVibes v4 state marker.
  ALLOWED=0
  if [ "${STATE_DIR}" = "${CANON_HOME}/.goodvibes/v4" ] || [ "${STATE_DIR}" = "${CANON_HOME}/.goodvibes/next" ]; then
    ALLOWED=1
  elif [ -n "${GOODVIBES_HOME:-}" ] && [ -d "${STATE_DIR}" ]; then
    if [ -f "${STATE_DIR}/goodvibes.db" ] || [ -f "${STATE_DIR}/secrets.enc" ] || [ -f "${STATE_DIR}/decisions.db" ] || [ -x "${STATE_DIR}/runtime/goodvibes" ]; then
      ALLOWED=1
    fi
  fi

  if [ "${ALLOWED}" -ne 1 ]; then
    echo "Refusing purge target outside GoodVibes v4 allowlist: ${STATE_DIR}" >&2
    exit 2
  fi
fi

rm -f -- "${BIN_DIR}/goodvibes" "${BIN_DIR}/goodvibes-agent" "${BIN_DIR}/goodvibes-daemon"
echo "Removed GoodVibes v4 shims from ${BIN_DIR}."

# Clean up installed runtime binaries (~/.goodvibes/v4/runtime) during standard uninstall
# while preserving user databases, encrypted vault, and legacy v3 state.
if [ -n "${HOME:-}" ]; then
  CANON_HOME_STD="$(canonicalize_existing_or_parent "${HOME}" 2>/dev/null || true)"
  if [ -n "${CANON_HOME_STD}" ]; then
    RAW_RUNTIME="${HOME}/.goodvibes/v4/runtime"
    EXPECTED_RUNTIME="${CANON_HOME_STD}/.goodvibes/v4/runtime"
    if [ -d "${RAW_RUNTIME}" ] && [ ! -L "${RAW_RUNTIME}" ]; then
      CANON_RUNTIME="$(canonicalize_existing_or_parent "${RAW_RUNTIME}" 2>/dev/null || true)"
      if [ "${CANON_RUNTIME}" = "${EXPECTED_RUNTIME}" ]; then
        rm -rf -- "${CANON_RUNTIME}"
        echo "Removed GoodVibes v4 runtime binaries from ${CANON_RUNTIME}."
      fi
    fi
  fi
fi

if [ "${PURGE}" -eq 1 ]; then
  rm -rf -- "${STATE_DIR}"
  echo "Purged isolated v4 state directory: ${STATE_DIR}"
fi
