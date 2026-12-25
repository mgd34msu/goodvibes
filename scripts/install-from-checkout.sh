#!/usr/bin/env bash
set -euo pipefail

# Install GoodVibes v4 local CLI & daemon shims from the current git checkout.
# Stores isolated v4 state under ~/.goodvibes/v4 (never mutates ~/.goodvibes v3 state).

if [ -z "${HOME:-}" ] && [ -z "${GOODVIBES_BIN_DIR:-}" ]; then
  echo "Error: HOME is unset and GOODVIBES_BIN_DIR was not provided." >&2
  exit 2
fi

REPO_DIR="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
BIN_DIR="${GOODVIBES_BIN_DIR:-${HOME}/.local/bin}"

if ! command -v bun >/dev/null 2>&1; then
  echo "Error: bun (>= 1.3.14) is required. Install from https://bun.sh" >&2
  exit 1
fi

mkdir -p -- "${BIN_DIR}"

install_shim() {
  local name="$1"
  local target="$2"
  local shim="${BIN_DIR}/${name}"
  local tmp_shim="${BIN_DIR}/.${name}.new.$$"
  local quoted_target
  printf -v quoted_target '%q' "${REPO_DIR}/${target}"
  rm -f -- "${tmp_shim}"
  printf '#!/usr/bin/env bash\nexec bun --no-env-file %s "$@"\n' "${quoted_target}" > "${tmp_shim}"
  chmod 0755 -- "${tmp_shim}"
  mv -f -- "${tmp_shim}" "${shim}"
}

install_shim "goodvibes" "apps/cli/src/index.ts"
install_shim "goodvibes-agent" "apps/cli/src/agent-alias.ts"
install_shim "goodvibes-daemon" "apps/daemon/src/index.ts"

echo "Installed goodvibes, goodvibes-agent, and goodvibes-daemon into ${BIN_DIR}"
echo "State directory: ${GOODVIBES_HOME:-${HOME:-~}/.goodvibes/v4}"
