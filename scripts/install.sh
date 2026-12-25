#!/bin/sh
set -eu

# GoodVibes v4 remote release installer (curl -fsSL ... | sh)
# POSIX sh compatible (dash/ash/bash/zsh). Supports Linux and macOS (x64 / arm64)
# with mandatory SHA-256 checksum verification, archive member-type validation,
# and staged atomic binary swap. Over an installed version it keeps that one to go back to,
# and has the running service start again with the new one.
# Isolates v4 runtime state under ~/.goodvibes/v4/ and never mutates v3 ~/.goodvibes/.

# Called at the very end: a script that was only half downloaded does nothing. The programs it starts get no
# input, because the script itself may be what comes in there.
main() {
  REPO="${GOODVIBES_RELEASE_REPO:-mgd34msu/goodvibes}"
  VERSION="${GOODVIBES_VERSION:-latest}"
  BIN_DIR="${GOODVIBES_BIN_DIR:-$HOME/.local/bin}"
  INSTALL_DIR="${GOODVIBES_INSTALL_DIR:-$HOME/.goodvibes/v4/runtime}"
  FROM_DIR=""
  YES=0

  while [ "$#" -gt 0 ]; do
    case "$1" in
      --version)
        VERSION="${2:?--version requires a value}"
        shift 2
        ;;
      --bin-dir|--dir)
        BIN_DIR="${2:?--bin-dir requires a value}"
        shift 2
        ;;
      --install-dir)
        INSTALL_DIR="${2:?--install-dir requires a value}"
        shift 2
        ;;
      --from-dir)
        FROM_DIR="${2:?--from-dir requires a value}"
        shift 2
        ;;
      --yes|-y)
        YES=1
        shift
        ;;
      --help|-h)
        cat <<EOF
GoodVibes v4 Installer
Usage: install.sh [--version <tag|latest>] [--bin-dir <path>] [--install-dir <path>] [--from-dir <local-release-dir>] [--yes]
EOF
        exit 0
        ;;
      *)
        echo "Unknown option: $1" >&2
        exit 2
        ;;
    esac
  done

  # Strictly validate REPO and VERSION before interpolating into release URLs
  if ! printf '%s\n' "$REPO" | grep -Eq '^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$' || printf '%s\n' "$REPO" | grep -Fq '..'; then
    echo "Invalid GOODVIBES_RELEASE_REPO: ${REPO}" >&2
    exit 2
  fi
  if ! printf '%s\n' "$VERSION" | grep -Eq '^(latest|v[0-9A-Za-z._+-]+)$' || printf '%s\n' "$VERSION" | grep -Fq '..'; then
    echo "Invalid GOODVIBES_VERSION: ${VERSION}" >&2
    exit 2
  fi

  OS_RAW="$(uname -s)"
  ARCH_RAW="$(uname -m)"
  case "$OS_RAW" in
    Linux)  OS="linux" ;;
    Darwin) OS="darwin" ;;
    *) echo "Unsupported OS: $OS_RAW" >&2; exit 1 ;;
  esac
  case "$ARCH_RAW" in
    x86_64|amd64) ARCH="x64" ;;
    arm64|aarch64) ARCH="arm64" ;;
    *) echo "Unsupported architecture: $ARCH_RAW" >&2; exit 1 ;;
  esac

  ASSET="goodvibes-v4-${OS}-${ARCH}.tar.gz"
  if [ "$VERSION" = "latest" ]; then
    BASE_URL="https://github.com/${REPO}/releases/latest/download"
  else
    BASE_URL="https://github.com/${REPO}/releases/download/${VERSION}"
  fi

  mkdir -p "$INSTALL_DIR" "$BIN_DIR"
  # The commands are links to the programs, which only work from everywhere with a full path.
  INSTALL_DIR="$(CDPATH='' cd "$INSTALL_DIR" && pwd)"
  BIN_DIR="$(CDPATH='' cd "$BIN_DIR" && pwd)"
  # Beside the programs, on their disk: from there they only have to be renamed. The name is the one the built-in
  # update uses: should a power cut leave it there, the next update removes it.
  WORK_DIR="${INSTALL_DIR}/.goodvibes-update-stage.$$.$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n')"
  mkdir -m 0700 "$WORK_DIR"
  trap 'rm -rf "$WORK_DIR"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM HUP

  echo "Installing GoodVibes v4 (${OS}/${ARCH}, version=${VERSION})..."
  ARCHIVE="${WORK_DIR}/${ASSET}"
  if [ -n "$FROM_DIR" ]; then
    if [ ! -f "${FROM_DIR}/${ASSET}" ] || [ ! -f "${FROM_DIR}/SHA256SUMS.txt" ]; then
      echo "Expected ${ASSET} and SHA256SUMS.txt in ${FROM_DIR}" >&2
      exit 1
    fi
    cp "${FROM_DIR}/${ASSET}" "$ARCHIVE"
    cp "${FROM_DIR}/SHA256SUMS.txt" "${WORK_DIR}/SHA256SUMS.txt"
  else
    fetch SHA256SUMS.txt
    fetch "$ASSET"
  fi

  EXPECTED_SHA="$(awk -v file="$ASSET" '$2 == file || $2 == "*"file { print $1; exit }' "${WORK_DIR}/SHA256SUMS.txt" | tr '[:upper:]' '[:lower:]')"
  if [ -z "$EXPECTED_SHA" ] || ! printf '%s\n' "$EXPECTED_SHA" | grep -Eq '^[0-9a-f]{64}$'; then
    echo "Invalid or missing SHA-256 checksum entry for ${ASSET} in SHA256SUMS.txt" >&2
    exit 1
  fi

  if command -v sha256sum >/dev/null 2>&1; then
    ACTUAL_SHA="$(sha256sum "$ARCHIVE" | awk '{ print $1 }' | tr '[:upper:]' '[:lower:]')"
  elif command -v shasum >/dev/null 2>&1; then
    ACTUAL_SHA="$(shasum -a 256 "$ARCHIVE" | awk '{ print $1 }' | tr '[:upper:]' '[:lower:]')"
  else
    echo "Neither sha256sum nor shasum is installed; cannot verify archive integrity." >&2
    exit 1
  fi

  if [ "$EXPECTED_SHA" != "$ACTUAL_SHA" ]; then
    echo "SHA-256 checksum mismatch for ${ASSET}!" >&2
    echo "  expected: ${EXPECTED_SHA}" >&2
    echo "  actual:   ${ACTUAL_SHA}" >&2
    exit 1
  fi

  # Reject path traversal, absolute paths, and non-regular/non-directory archive entries
  # (symlinks 'l', hardlinks 'h', block/char devices 'b'/'c', FIFOs 'p', sockets 's').
  if ! tar -tzf "$ARCHIVE" | awk '/^\// || /(^|\/)\.\.(\/|$)/ || /\\/ { exit 1 }'; then
    echo "Refused unsafe archive entry path in ${ASSET}" >&2
    exit 1
  fi
  if ! tar -tvzf "$ARCHIVE" | awk 'substr($1, 1, 1) !~ /^[-d]$/ || / -> / || / link to / { exit 1 }'; then
    echo "Refused unsafe archive entry type (symlink, hardlink, or special file) in ${ASSET}" >&2
    exit 1
  fi

  NEEDED_KB="$(gzip -l "$ARCHIVE" | awk 'NR == 2 { printf "%d", $2 / 1024 + 1 }')"
  FREE_KB="$(free_kb)"
  # The first start of a new version makes a copy of the database.
  DB="${GOODVIBES_HOME:-$HOME/.goodvibes/v4}/goodvibes.db"
  if [ -f "$DB" ] && [ "$(disk_of "$DB")" = "$(disk_of "$WORK_DIR")" ]; then
    NEEDED_KB=$((NEEDED_KB + $(du -k "$DB" | awk '{ print $1 }')))
  fi
  if [ "$FREE_KB" -lt "$NEEDED_KB" ]; then
    echo "Not enough space on the disk: GoodVibes needs $((NEEDED_KB / 1024)) MB more in ${INSTALL_DIR}, and $((FREE_KB / 1024)) MB are free. Nothing was changed." >&2
    exit 1
  fi

  STAGE_DIR="${WORK_DIR}/stage"
  mkdir "$STAGE_DIR"
  tar -xzf "$ARCHIVE" -C "$STAGE_DIR"
  rm -f "$ARCHIVE"

  # Post-extraction defense-in-depth: refuse any symlink inside the staged tree
  if [ -n "$(find "$STAGE_DIR" -type l -print -quit 2>/dev/null)" ]; then
    echo "Refused extracted symlink inside ${ASSET}" >&2
    exit 1
  fi

  for bin_name in goodvibes goodvibes-agent goodvibes-daemon; do
    if [ ! -f "${STAGE_DIR}/${bin_name}" ] || [ ! -x "${STAGE_DIR}/${bin_name}" ]; then
      echo "Release archive ${ASSET} has no program ${bin_name}. Nothing was changed." >&2
      exit 1
    fi
    chmod 0755 "${STAGE_DIR}/${bin_name}"
  done
  if ! NEW_VERSION="$("${STAGE_DIR}/goodvibes" --version </dev/null | version_in)" || [ -z "$NEW_VERSION" ]; then
    echo "The new GoodVibes does not run on this computer. Nothing was changed." >&2
    exit 1
  fi
  # The version that is there now is kept to go back to. Installing the same one again leaves the one before it there.
  OLD_VERSION=""
  if [ -f "${INSTALL_DIR}/goodvibes" ]; then
    OLD_VERSION="$("${INSTALL_DIR}/goodvibes" --version </dev/null 2>/dev/null | version_in || true)"
  fi
  if [ "$OLD_VERSION" = "$NEW_VERSION" ]; then
    OLD_VERSION=""
  fi

  for bin_name in goodvibes goodvibes-agent goodvibes-daemon; do
    live="${INSTALL_DIR}/${bin_name}"
    if [ -n "$OLD_VERSION" ] && [ -f "$live" ]; then
      # A second name for the same file, so that the program is never missing.
      rm -f "${live}.previous"
      ln "$live" "${live}.previous" 2>/dev/null || cp -p "$live" "${live}.previous"
      printf '%s\n' "$OLD_VERSION" > "${live}.previous.version"
      chmod 0600 "${live}.previous.version"
    fi
  done
  for bin_name in goodvibes goodvibes-agent goodvibes-daemon; do
    mv -f "${STAGE_DIR}/${bin_name}" "${INSTALL_DIR}/${bin_name}"
  done
  for folder in web-dist sdk; do
    if [ -d "${STAGE_DIR}/${folder}" ]; then
      live="${INSTALL_DIR}/${folder}"
      if [ -e "$live" ] || [ -L "$live" ]; then
        if [ -n "$OLD_VERSION" ]; then
          rm -rf "${live}.previous"
          mv "$live" "${live}.previous"
        else
          mv "$live" "${WORK_DIR}/${folder}.old"
        fi
      fi
      mv "${STAGE_DIR}/${folder}" "$live"
    fi
  done

  for bin_name in goodvibes goodvibes-agent goodvibes-daemon; do
    tmp_link="${BIN_DIR}/${bin_name}.link.$$"
    ln -sf "${INSTALL_DIR}/${bin_name}" "$tmp_link"
    mv -f "$tmp_link" "${BIN_DIR}/${bin_name}"
    if [ ! -x "${BIN_DIR}/${bin_name}" ]; then
      echo "Installed symlink ${BIN_DIR}/${bin_name} is broken or not executable." >&2
      exit 1
    fi
  done

  echo "Installed GoodVibes ${NEW_VERSION} into ${INSTALL_DIR}, with its commands in ${BIN_DIR} (verified SHA-256: $(printf '%.16s' "$ACTUAL_SHA")...)."
  if [ -n "$OLD_VERSION" ]; then
    echo "${OLD_VERSION} is kept there. It comes back by itself when ${NEW_VERSION} does not run."
  fi
  case ":${PATH}:" in
    *":${BIN_DIR}:"*) ;;
    *)
      if [ "$YES" -eq 0 ]; then
        echo "Add ${BIN_DIR} to your PATH: export PATH=\"${BIN_DIR}:\$PATH\""
      fi
      ;;
  esac

  # A service that runs still is the version before. An older release that is installed does not know this command.
  refreshed=0
  "${INSTALL_DIR}/goodvibes" service refresh </dev/null 2>"${WORK_DIR}/refresh" || refreshed="$?"
  if [ "$refreshed" -eq 2 ]; then
    echo "If GoodVibes runs, restart it to use ${NEW_VERSION}."
  elif [ "$refreshed" -ne 0 ]; then
    cat "${WORK_DIR}/refresh" >&2
    exit "$refreshed"
  fi
}

# A file of the release.
fetch() {
  fetched=0
  curl --proto '=https' --proto-redir '=https' -fsSL "${BASE_URL}/$1" -o "${WORK_DIR}/$1" || fetched="$?"
  # It could not write what it had received.
  if [ "$fetched" -eq 23 ]; then
    rm -f "${WORK_DIR}/$1"
    echo "Not enough space on the disk: $1 does not fit into the $(($(free_kb) / 1024)) MB that are free in ${INSTALL_DIR}. Nothing was changed." >&2
  fi
  return "$fetched"
}

free_kb() {
  df -Pk "$WORK_DIR" | awk 'NR == 2 { print $4 }'
}

# `goodvibes 4.5.0` and the like.
version_in() {
  awk '$NF ~ /^v?[0-9]+\.[0-9]+\.[0-9]+/ { sub(/^v/, "", $NF); print $NF; exit }'
}

disk_of() {
  df -Pk "$1" | awk 'NR == 2 { print $1 }'
}

main "$@"
