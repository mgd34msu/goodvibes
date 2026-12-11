#!/bin/sh
set -eu

# GoodVibes v4 remote release installer (curl -fsSL ... | sh)
# POSIX sh compatible (dash/ash/bash/zsh). Supports Linux and macOS (x64 / arm64)
# with mandatory SHA-256 checksum verification and staged atomic binary swap.
# Isolates v4 runtime state under ~/.goodvibes/next/ and never mutates v3 ~/.goodvibes/.

REPO="${GOODVIBES_RELEASE_REPO:-mgd34msu/goodvibes}"
VERSION="${GOODVIBES_VERSION:-latest}"
BIN_DIR="${GOODVIBES_BIN_DIR:-$HOME/.local/bin}"
INSTALL_DIR="${GOODVIBES_INSTALL_DIR:-$HOME/.goodvibes/next/runtime}"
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
Usage: install.sh [--version <tag|latest>] [--bin-dir <path>] [--from-dir <local-release-dir>] [--yes]
EOF
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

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
cleanup() { rm -rf "$TMP_DIR"; }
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

EXPECTED_SHA="$(awk -v file="$ASSET" '$2 == file || $2 == "*"file { print $1; exit }' "${TMP_DIR}/SHA256SUMS.txt")"
if [ -z "$EXPECTED_SHA" ]; then
  echo "Checksum entry for ${ASSET} not found in SHA256SUMS.txt" >&2
  exit 1
fi

if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL_SHA="$(sha256sum "${TMP_DIR}/${ASSET}" | awk '{ print $1 }')"
elif command -v shasum >/dev/null 2>&1; then
  ACTUAL_SHA="$(shasum -a 256 "${TMP_DIR}/${ASSET}" | awk '{ print $1 }')"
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

STAGE_DIR="${TMP_DIR}/stage"
mkdir -p "$STAGE_DIR" "$INSTALL_DIR" "$BIN_DIR"
tar -xzf "${TMP_DIR}/${ASSET}" -C "$STAGE_DIR"

INSTALLED_COUNT=0
for bin_name in goodvibes goodvibes-agent goodvibes-daemon; do
  if [ -f "${STAGE_DIR}/${bin_name}" ] && [ -x "${STAGE_DIR}/${bin_name}" ]; then
    mv -f "${STAGE_DIR}/${bin_name}" "${INSTALL_DIR}/${bin_name}.new"
    mv -f "${INSTALL_DIR}/${bin_name}.new" "${INSTALL_DIR}/${bin_name}"
    ln -sf "${INSTALL_DIR}/${bin_name}" "${BIN_DIR}/${bin_name}"
    INSTALLED_COUNT=$((INSTALLED_COUNT + 1))
  fi
done

if [ "$INSTALLED_COUNT" -eq 0 ]; then
  echo "Release archive ${ASSET} did not contain any expected executables (goodvibes, goodvibes-agent, goodvibes-daemon)." >&2
  exit 1
fi

SHORT_SHA="$(printf '%.16s' "$ACTUAL_SHA")"
echo "Installed ${INSTALLED_COUNT} GoodVibes v4 executable(s) into ${BIN_DIR} (verified SHA-256: ${SHORT_SHA}...)."
case ":${PATH}:" in
  *":${BIN_DIR}:"*) ;;
  *)
    if [ "$YES" -eq 0 ]; then
      echo "Add ${BIN_DIR} to your PATH: export PATH=\"${BIN_DIR}:\$PATH\""
    fi
    ;;
esac
