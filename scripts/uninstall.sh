#!/usr/bin/env bash
set -euo pipefail

# Remove GoodVibes v4 CLI shims, installed runtime binaries and the background service that starts them, without
# deleting ~/.goodvibes/v3 or ~/.goodvibes/v4 user data unless --purge-state is explicitly passed.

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

Stops GoodVibes and removes its v4 CLI shims, the programs in ~/.goodvibes/v4/runtime (or where they were
installed) and the background service.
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

# Where install.sh put the programs, when it was told another folder than the usual one.
OTHER_RUNTIME="$(readlink "${BIN_DIR}/goodvibes" 2>/dev/null || true)"
case "${OTHER_RUNTIME}" in
  "${HOME:-/nonexistent}/.goodvibes/v4/runtime/goodvibes") OTHER_RUNTIME="" ;;
  /*/goodvibes) OTHER_RUNTIME="${OTHER_RUNTIME%/goodvibes}" ;;
  *) OTHER_RUNTIME="" ;;
esac

rm -f -- "${BIN_DIR}/goodvibes" "${BIN_DIR}/goodvibes-agent" "${BIN_DIR}/goodvibes-daemon"
echo "Removed GoodVibes v4 shims from ${BIN_DIR}."

if [ -n "${OTHER_RUNTIME}" ] && [ -f "${OTHER_RUNTIME}/goodvibes-daemon" ] && [ ! -L "${OTHER_RUNTIME}/goodvibes-daemon" ]; then
  for name in goodvibes goodvibes-agent goodvibes-daemon; do
    rm -f -- "${OTHER_RUNTIME}/${name}" "${OTHER_RUNTIME}/${name}.previous" "${OTHER_RUNTIME}/${name}.previous.version"
  done
  for folder in web-dist sdk; do
    rm -rf -- "${OTHER_RUNTIME:?}/${folder}" "${OTHER_RUNTIME:?}/${folder}.previous"
  done
  # What an update that was cut off has left there.
  rm -rf -- "${OTHER_RUNTIME:?}/.goodvibes-update.json" "${OTHER_RUNTIME:?}"/.goodvibes-update-stage.*
  rmdir -- "${OTHER_RUNTIME}" 2>/dev/null || true
  echo "Removed GoodVibes v4 runtime binaries from ${OTHER_RUNTIME}."
fi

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

# The program that a background service starts.
program_of() {
  sed -n \
    -e 's|^ExecStart="\{0,1\}\(/.*goodvibes[a-z-]*\).*|\1|p' \
    -e 's|.*<string>\(/.*goodvibes[a-z-]*\)</string>.*|\1|p' \
    "$1" | head -n 1
}

# A service whose program is still there belongs to another installation, and stays.
remove_service() {
  local file="$1" program
  if [ ! -f "${file}" ] || [ -L "${file}" ]; then return 0; fi
  program="$(program_of "${file}")"
  if [ -z "${program}" ] || [ -e "${program}" ]; then return 0; fi
  case "${file}" in
    *.service)
      if command -v systemctl >/dev/null 2>&1; then
        systemctl --user disable --now "${file##*/}" || echo "The background service could not be stopped. It is gone after you sign out." >&2
      fi
      rm -f -- "${file}"
      if command -v systemctl >/dev/null 2>&1; then systemctl --user daemon-reload || true; fi
      ;;
    *)
      if command -v launchctl >/dev/null 2>&1; then
        launchctl unload "${file}" || echo "The background service could not be stopped. It is gone after you sign out." >&2
      fi
      rm -f -- "${file}"
      ;;
  esac
  echo "Removed the background service (${file})."
}

# Whether the program with this process id is a GoodVibes whose files are gone, or one that runs from a git checkout.
is_left_over() {
  local program
  case "$(ps -ww -o args= -p "$1" 2>/dev/null || true)" in
    */apps/daemon/src/index.ts*|*/apps/cli/src/index.ts*|*/apps/cli/src/agent-alias.ts*) return 0 ;;
    *goodvibes*) ;;
    *) return 1 ;;
  esac
  if program="$(readlink "/proc/$1/exe" 2>/dev/null)"; then
    program="${program% (deleted)}"
  else
    program="$(ps -o comm= -p "$1" 2>/dev/null || true)"
  fi
  [ -n "${program}" ] && [ ! -e "${program}" ]
}

if [ -n "${HOME:-}" ]; then
  remove_service "${HOME}/.config/systemd/user/goodvibes-daemon.service"
  remove_service "${HOME}/Library/LaunchAgents/dev.goodvibes.daemon.plist"
fi

# GoodVibes also runs without a background service, once the terminal app has started it.
if [ -n "${GOODVIBES_HOME:-}${HOME:-}" ]; then
  RUNNING_PID="$(sed -n 's/^ *"pid": *\([0-9][0-9]*\),\{0,1\}$/\1/p' "${GOODVIBES_HOME:-${HOME:-}/.goodvibes/v4}/daemon.json" 2>/dev/null | head -n 1 || true)"
  if [ -n "${RUNNING_PID}" ] && kill -0 "${RUNNING_PID}" 2>/dev/null && is_left_over "${RUNNING_PID}"; then
    echo "Stopping GoodVibes..."
    kill -TERM "${RUNNING_PID}" 2>/dev/null || true
    while kill -0 "${RUNNING_PID}" 2>/dev/null; do sleep 0.2; done
  fi
fi

if [ "${PURGE}" -eq 1 ]; then
  rm -rf -- "${STATE_DIR}"
  echo "Purged isolated v4 state directory: ${STATE_DIR}"
fi
