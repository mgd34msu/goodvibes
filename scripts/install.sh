#!/bin/sh
set -eu

# GoodVibes v4 remote release installer (curl -fsSL ... | sh)
# POSIX sh compatible (dash/ash/bash/zsh). Supports Linux and macOS (x64 / arm64)
# with mandatory SHA-256 checksum verification, archive member-type validation,
# and staged atomic binary swap.
# Isolates v4 runtime state under ~/.goodvibes/v4/ and never mutates v3 ~/.goodvibes/.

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

TMP_DIR="$(mktemp -d)"
WEB_DIST_NEW=""
cleanup() {
  rm -rf "$TMP_DIR"
  if [ -n "$WEB_DIST_NEW" ]; then
    rm -rf "$WEB_DIST_NEW"
  fi
}
trap cleanup EXIT

echo "Installing GoodVibes v4 (${OS}/${ARCH}, version=${VERSION})..."
if [ -n "$FROM_DIR" ]; then
  if [ ! -f "${FROM_DIR}/${ASSET}" ] || [ ! -f "${FROM_DIR}/SHA256SUMS.txt" ]; then
    echo "Expected ${ASSET} and SHA256SUMS.txt in ${FROM_DIR}" >&2
    exit 1
  fi
  cp "${FROM_DIR}/${ASSET}" "${TMP_DIR}/${ASSET}"
  cp "${FROM_DIR}/SHA256SUMS.txt" "${TMP_DIR}/SHA256SUMS.txt"
else
  curl --proto '=https' --proto-redir '=https' -fsSL "${BASE_URL}/${ASSET}" -o "${TMP_DIR}/${ASSET}"
  curl --proto '=https' --proto-redir '=https' -fsSL "${BASE_URL}/SHA256SUMS.txt" -o "${TMP_DIR}/SHA256SUMS.txt"
fi

EXPECTED_SHA="$(awk -v file="$ASSET" '$2 == file || $2 == "*"file { print $1; exit }' "${TMP_DIR}/SHA256SUMS.txt" | tr '[:upper:]' '[:lower:]')"
if [ -z "$EXPECTED_SHA" ] || ! printf '%s\n' "$EXPECTED_SHA" | grep -Eq '^[0-9a-f]{64}$'; then
  echo "Invalid or missing SHA-256 checksum entry for ${ASSET} in SHA256SUMS.txt" >&2
  exit 1
fi

if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL_SHA="$(sha256sum "${TMP_DIR}/${ASSET}" | awk '{ print $1 }' | tr '[:upper:]' '[:lower:]')"
elif command -v shasum >/dev/null 2>&1; then
  ACTUAL_SHA="$(shasum -a 256 "${TMP_DIR}/${ASSET}" | awk '{ print $1 }' | tr '[:upper:]' '[:lower:]')"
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
if ! tar -tzf "${TMP_DIR}/${ASSET}" | awk '/^\// || /(^|\/)\.\.(\/|$)/ || /\\/ { exit 1 }'; then
  echo "Refused unsafe archive entry path in ${ASSET}" >&2
  exit 1
fi
if ! tar -tvzf "${TMP_DIR}/${ASSET}" | awk 'substr($1, 1, 1) !~ /^[-d]$/ || / -> / || / link to / { exit 1 }'; then
  echo "Refused unsafe archive entry type (symlink, hardlink, or special file) in ${ASSET}" >&2
  exit 1
fi

STAGE_DIR="${TMP_DIR}/stage"
mkdir -p "$STAGE_DIR" "$INSTALL_DIR" "$BIN_DIR"
tar -xzf "${TMP_DIR}/${ASSET}" -C "$STAGE_DIR"

# Post-extraction defense-in-depth: refuse any symlink inside the staged tree
if [ -n "$(find "$STAGE_DIR" -type l -print -quit 2>/dev/null)" ]; then
  echo "Refused extracted symlink inside ${ASSET}" >&2
  exit 1
fi

INSTALLED_COUNT=0
for bin_name in goodvibes goodvibes-agent goodvibes-daemon; do
  if [ -f "${STAGE_DIR}/${bin_name}" ] && [ ! -L "${STAGE_DIR}/${bin_name}" ] && [ -x "${STAGE_DIR}/${bin_name}" ]; then
    tmp_bin="${INSTALL_DIR}/${bin_name}.new.$$"
    tmp_link="${BIN_DIR}/${bin_name}.link.$$"
    rm -f "$tmp_bin" "$tmp_link"
    cp -p "${STAGE_DIR}/${bin_name}" "$tmp_bin"
    chmod 0755 "$tmp_bin"
    mv -f "$tmp_bin" "${INSTALL_DIR}/${bin_name}"
    ln -sf "${INSTALL_DIR}/${bin_name}" "$tmp_link"
    mv -f "$tmp_link" "${BIN_DIR}/${bin_name}"
    if [ ! -e "${BIN_DIR}/${bin_name}" ] || [ ! -x "${BIN_DIR}/${bin_name}" ]; then
      echo "Installed symlink ${BIN_DIR}/${bin_name} is broken or not executable." >&2
      exit 1
    fi
    INSTALLED_COUNT=$((INSTALLED_COUNT + 1))
  fi
done

if [ "$INSTALLED_COUNT" -eq 0 ]; then
  echo "Release archive ${ASSET} did not contain any expected executables (goodvibes, goodvibes-agent, goodvibes-daemon)." >&2
  exit 1
fi

WEB_DIST_INSTALLED=0
if [ -d "${STAGE_DIR}/web-dist" ] && [ ! -L "${STAGE_DIR}/web-dist" ]; then
  WEB_DIST_DEST="${INSTALL_DIR}/web-dist"
  WEB_DIST_NEW="${INSTALL_DIR}/web-dist.new.$$"
  WEB_DIST_OLD="${INSTALL_DIR}/web-dist.old.$$"
  rm -rf "$WEB_DIST_NEW" "$WEB_DIST_OLD"
  cp -R "${STAGE_DIR}/web-dist" "$WEB_DIST_NEW"
  if [ -e "$WEB_DIST_DEST" ] || [ -L "$WEB_DIST_DEST" ]; then
    mv "$WEB_DIST_DEST" "$WEB_DIST_OLD"
  fi
  if mv "$WEB_DIST_NEW" "$WEB_DIST_DEST"; then
    WEB_DIST_NEW=""
    rm -rf "$WEB_DIST_OLD"
    WEB_DIST_INSTALLED=1
  else
    if [ -e "$WEB_DIST_OLD" ] || [ -L "$WEB_DIST_OLD" ]; then
      mv "$WEB_DIST_OLD" "$WEB_DIST_DEST" || true
    fi
    rm -rf "$WEB_DIST_NEW"
    WEB_DIST_NEW=""
    echo "Failed to install web-dist into ${WEB_DIST_DEST}" >&2
    exit 1
  fi
fi

SDK_INSTALLED=0
if [ -d "${STAGE_DIR}/sdk" ] && [ ! -L "${STAGE_DIR}/sdk" ]; then
  SDK_DEST="${INSTALL_DIR}/sdk"
  SDK_NEW="${INSTALL_DIR}/sdk.new.$$"
  SDK_OLD="${INSTALL_DIR}/sdk.old.$$"
  rm -rf "$SDK_NEW" "$SDK_OLD"
  cp -R "${STAGE_DIR}/sdk" "$SDK_NEW"
  if [ -e "$SDK_DEST" ] || [ -L "$SDK_DEST" ]; then
    mv "$SDK_DEST" "$SDK_OLD"
  fi
  if mv "$SDK_NEW" "$SDK_DEST"; then
    SDK_NEW=""
    rm -rf "$SDK_OLD"
    SDK_INSTALLED=1
  else
    if [ -e "$SDK_OLD" ] || [ -L "$SDK_OLD" ]; then
      mv "$SDK_OLD" "$SDK_DEST" || true
    fi
    rm -rf "$SDK_NEW"
    SDK_NEW=""
    echo "Failed to install plugin SDK into ${SDK_DEST}" >&2
    exit 1
  fi
fi

SHORT_SHA="$(printf '%.16s' "$ACTUAL_SHA")"
if [ "$WEB_DIST_INSTALLED" -eq 1 ] && [ "$SDK_INSTALLED" -eq 1 ]; then
  echo "Installed ${INSTALLED_COUNT} GoodVibes v4 executable(s) into ${BIN_DIR}, web-dist into ${INSTALL_DIR}/web-dist, and plugin SDK into ${INSTALL_DIR}/sdk (verified SHA-256: ${SHORT_SHA}...)."
elif [ "$WEB_DIST_INSTALLED" -eq 1 ]; then
  echo "Installed ${INSTALLED_COUNT} GoodVibes v4 executable(s) into ${BIN_DIR} and web-dist into ${INSTALL_DIR}/web-dist (verified SHA-256: ${SHORT_SHA}...)."
else
  echo "Installed ${INSTALLED_COUNT} GoodVibes v4 executable(s) into ${BIN_DIR} (verified SHA-256: ${SHORT_SHA}...)."
fi
case ":${PATH}:" in
  *":${BIN_DIR}:"*) ;;
  *)
    if [ "$YES" -eq 0 ]; then
      echo "Add ${BIN_DIR} to your PATH: export PATH=\"${BIN_DIR}:\$PATH\""
    fi
    ;;
esac
