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

  written mkdir -p "$INSTALL_DIR" "$BIN_DIR"
  # The commands are links to the programs, which only work from everywhere with a full path.
  INSTALL_DIR="$(CDPATH='' cd "$INSTALL_DIR" && pwd)"
  BIN_DIR="$(CDPATH='' cd "$BIN_DIR" && pwd)"
  # Beside the programs, on their disk: from there they only have to be renamed. The name is the one the built-in
  # update uses: should a power cut leave it there, the next update removes it.
  WORK_DIR="${INSTALL_DIR}/.goodvibes-update-stage.$$.$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n')"
  written mkdir -m 0700 "$WORK_DIR"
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
    written cp "${FROM_DIR}/${ASSET}" "$ARCHIVE"
    written cp "${FROM_DIR}/SHA256SUMS.txt" "${WORK_DIR}/SHA256SUMS.txt"
  else
    fetch SHA256SUMS.txt
    # Said before all of it is loaded. A server that doesn't tell the sizes leaves it to the check below.
    ARCHIVE_SIZE="$(size_on_server "$ASSET")"
    if [ -n "$ARCHIVE_SIZE" ]; then
      expect_room "$(((ARCHIVE_SIZE + $(unpacked_on_server "$ASSET" "$ARCHIVE_SIZE")) / 1024 + 1))"
    fi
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
    echo "${ASSET} does not match its SHA-256 checksum. Nothing was changed." >&2
    echo "  expected: ${EXPECTED_SHA}" >&2
    echo "  actual:   ${ACTUAL_SHA}" >&2
    if [ -z "$FROM_DIR" ]; then
      echo "It arrived damaged, or the files of the release are being replaced right now. Try again in a few minutes." >&2
    fi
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

  expect_room "$(gzip -l "$ARCHIVE" | awk 'NR == 2 { printf "%d", $2 / 1024 + 1 }')"

  STAGE_DIR="${WORK_DIR}/stage"
  written mkdir "$STAGE_DIR"
  # For root, tar would otherwise hand the files to the user of the computer that packed them.
  written tar -xzof "$ARCHIVE" -C "$STAGE_DIR"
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
  # The programs up to 4.4.0 run what a `bunfig.toml` names in the folder they are started in, which may be a project's.
  cd /
  if ! NEW_VERSION="$("${STAGE_DIR}/goodvibes" --version </dev/null | version_in)" || [ -z "$NEW_VERSION" ]; then
    echo "The new GoodVibes does not run on this computer. Nothing was changed." >&2
    exit 1
  fi
  # The version that is there now is kept to go back to. Installing the same one again leaves the one before it there.
  OLD_VERSION=""
  if [ -f "${INSTALL_DIR}/goodvibes" ]; then
    OLD_VERSION="$("${INSTALL_DIR}/goodvibes" --version </dev/null 2>/dev/null | version_in || true)"
  fi
  expect_readable_data "$OLD_VERSION"
  # An installation or update that was cut off, and was not finished by a start of the service since: what it has kept is
  # the version it came from.
  NOTE="${INSTALL_DIR}/.goodvibes-update.json"
  UNFINISHED="$(noted from)"
  if [ "$UNFINISHED" = "$(noted to)" ]; then
    UNFINISHED=""
  fi
  LEFT_BEHIND="$(noted work | grep '^\.goodvibes-update-stage\.' || true)"
  OLD_VERSION="${UNFINISHED:-$OLD_VERSION}"
  if [ "$OLD_VERSION" = "$NEW_VERSION" ]; then
    OLD_VERSION=""
  fi

  # Whatever takes room is written before anything changes, as the disk can be full: a second name for each program that
  # stays to go back to, and which version it is.
  written mkdir "${WORK_DIR}/kept"
  if [ -n "$OLD_VERSION" ]; then
    for name in goodvibes-daemon goodvibes goodvibes-agent; do
      live="${INSTALL_DIR}/${name}"
      if [ ! -e "$live" ]; then
        continue
      fi
      if ! ln "$live" "${WORK_DIR}/kept/${name}" 2>/dev/null; then
        written cp -p "$live" "${WORK_DIR}/kept/${name}"
      fi
    done
    printf '%s\n' "$OLD_VERSION" | written tee "${WORK_DIR}/kept/goodvibes-daemon.version" "${WORK_DIR}/kept/goodvibes.version" "${WORK_DIR}/kept/goodvibes-agent.version"
    chmod 0600 "${WORK_DIR}/kept/goodvibes-daemon.version" "${WORK_DIR}/kept/goodvibes.version" "${WORK_DIR}/kept/goodvibes-agent.version"
  fi
  if [ -n "$OLD_VERSION" ] && [ -z "$UNFINISHED" ]; then
    written mkdir "${WORK_DIR}/before"
  fi
  printf '{"from":"%s","to":"%s","at":%s000,"work":"%s","by":"installer"}\n' "${OLD_VERSION:-$NEW_VERSION}" "$NEW_VERSION" "$(date +%s)" "${WORK_DIR##*/}" |
    written tee "${WORK_DIR}/note"

  # From here on things only get other names, which takes a moment. The note says what is to be done: after a power cut the
  # next start of the service finishes it, and one meanwhile waits for this script (apps/daemon/src/release-folders.ts).
  trap '' HUP INT TERM
  trap 'put_kept_back; rm -rf "$WORK_DIR"' EXIT
  if [ -n "$OLD_VERSION" ] && [ -z "$UNFINISHED" ]; then
    for name in goodvibes-daemon goodvibes goodvibes-agent web-dist sdk; do
      for kept in "${name}.previous" "${name}.previous.version"; do
        if [ -e "${INSTALL_DIR}/${kept}" ] || [ -L "${INSTALL_DIR}/${kept}" ]; then
          mv "${INSTALL_DIR}/${kept}" "${WORK_DIR}/before/${kept}"
        fi
      done
    done
  fi
  # What was unpacked has to be on the disk before it is used.
  sync
  mv -f "${WORK_DIR}/note" "$NOTE"
  trap 'echo "GoodVibes ${NEW_VERSION} is only partly installed. Run the installer again." >&2' EXIT
  if [ -n "$UNFINISHED" ] && [ -d "${INSTALL_DIR}/${LEFT_BEHIND}/before" ]; then
    mv "${INSTALL_DIR}/${LEFT_BEHIND}/before" "${WORK_DIR}/before"
  fi
  # The program of the service first: if the power is cut now, it is the one that goes on.
  for name in goodvibes-daemon goodvibes goodvibes-agent web-dist sdk; do
    live="${INSTALL_DIR}/${name}"
    if [ ! -e "${STAGE_DIR}/${name}" ]; then
      continue
    fi
    if [ -n "$OLD_VERSION" ] && [ ! -e "${live}.previous" ] && [ -e "${WORK_DIR}/kept/${name}" ]; then
      # Its second name goes there, so that the program itself is never missing.
      mv "${WORK_DIR}/kept/${name}" "${live}.previous"
    elif [ -d "$live" ] || [ -L "$live" ]; then
      if [ -n "$OLD_VERSION" ] && [ ! -e "${live}.previous" ]; then
        mv "$live" "${live}.previous"
      else
        mv "$live" "${WORK_DIR}/${name}"
      fi
    fi
    mv -f "${STAGE_DIR}/${name}" "$live"
  done
  if [ -n "$OLD_VERSION" ]; then
    for name in goodvibes-daemon goodvibes goodvibes-agent; do
      if [ -f "${INSTALL_DIR}/${name}.previous" ]; then
        mv -f "${WORK_DIR}/kept/${name}.version" "${INSTALL_DIR}/${name}.previous.version"
      fi
    done
  elif [ -n "$UNFINISHED" ]; then
    # Back at the version that the cut-off update came from: the one before that is kept again.
    for name in goodvibes-daemon goodvibes goodvibes-agent web-dist sdk; do
      rm -rf "${INSTALL_DIR:?}/${name}.previous" "${INSTALL_DIR:?}/${name}.previous.version"
    done
    put_kept_back
  fi
  sync
  rm -f "$NOTE"
  if [ -n "$LEFT_BEHIND" ]; then
    rm -rf "${INSTALL_DIR:?}/${LEFT_BEHIND}"
  fi
  trap 'rm -rf "$WORK_DIR"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM HUP

  # In one folder the programs are the commands already.
  SAME_FOLDER=0
  if [ "$(CDPATH='' cd "$INSTALL_DIR" && pwd -P)" = "$(CDPATH='' cd "$BIN_DIR" && pwd -P)" ]; then
    SAME_FOLDER=1
  fi
  for bin_name in goodvibes goodvibes-agent goodvibes-daemon; do
    tmp_link="${BIN_DIR}/${bin_name}.link.$$"
    if [ "$SAME_FOLDER" -eq 1 ]; then
      :
    elif ! ln -sf "${INSTALL_DIR}/${bin_name}" "$tmp_link" || ! mv -f "$tmp_link" "${BIN_DIR}/${bin_name}"; then
      echo "GoodVibes ${NEW_VERSION} is installed in ${INSTALL_DIR}, but its commands could not be put into ${BIN_DIR}, for the reason above. Once that is put right, run the installer again." >&2
      exit 1
    fi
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
  { said="$("${INSTALL_DIR}/goodvibes" service refresh </dev/null 2>&1 >&3)" || refreshed="$?"; } 3>&1
  if [ "$refreshed" -eq 2 ]; then
    echo "If GoodVibes runs, restart it to use ${NEW_VERSION}."
  elif [ "$refreshed" -ne 0 ]; then
    printf '%s\n' "$said" >&2
    exit "$refreshed"
  fi
}

# Carries out a command that writes the new version beside the programs, and ends here when it can't.
written() {
  if said="$(LC_ALL=C "$@" 2>&1)"; then
    return
  fi
  case "$said" in
    *"No space left on device"*) disk_is_full GoodVibes ;;
    *)
      printf '%s\n' "$said" >&2
      echo "GoodVibes could not be written into ${INSTALL_DIR}, for the reason above. Nothing was changed." >&2
      ;;
  esac
  exit 1
}

# Says why "$1" can't be written. A disk can show free space and take no more files all the same.
disk_is_full() {
  free="$(free_kb)"
  if [ "${free:-0}" -gt 1024 ]; then
    echo "$1 could not be written into ${INSTALL_DIR}: the disk takes no more files, although $((free / 1024)) MB are free, as its list of files is full. Deleting files makes room. Nothing was changed." >&2
  else
    echo "Not enough space on the disk: $1 does not fit into ${INSTALL_DIR}. Nothing was changed." >&2
  fi
}

# A file of the release.
fetch() {
  fetched=0
  curl --proto '=https' --proto-redir '=https' -fsSL "${BASE_URL}/$1" -o "${WORK_DIR}/$1" || fetched="$?"
  # It could not write what it had received.
  if [ "$fetched" -eq 23 ]; then
    disk_is_full "$1"
  elif [ "$fetched" -ne 0 ]; then
    echo "$1 could not be downloaded, for the reason above. Nothing was changed. If the release is being replaced right now, it works again in a few minutes." >&2
  fi
  return "$fetched"
}

# The size of a file of the release in bytes, or nothing when the server doesn't say it.
size_on_server() {
  curl --proto '=https' --proto-redir '=https' -fsSLI "${BASE_URL}/$1" 2>/dev/null | tr -d '\r' |
    awk '/^HTTP\// { size = "" } tolower($1) == "content-length:" && $2 ~ /^[0-9]+$/ { size = $2 } END { if (size > 4) print size }'
}

# What is in an archive of the release takes this many bytes, as its last four bytes say it. 0 when the server doesn't
# give them by themselves.
unpacked_on_server() {
  if [ "$(curl --proto '=https' --proto-redir '=https' -fsSL -r "$(($2 - 4))-$(($2 - 1))" --max-filesize 4 -w '%{http_code}' \
    -o "${WORK_DIR}/end" "${BASE_URL}/$1" 2>/dev/null)" != 206 ]; then
    echo 0
    return
  fi
  # The four bytes leave out whole times 4 GiB, and a release never becomes much bigger by being packed.
  od -An -tu1 "${WORK_DIR}/end" | awk -v size="$2" 'NF == 4 {
    bytes = $1 + 256 * $2 + 65536 * $3 + 16777216 * $4
    while (bytes < size * 0.9) bytes += 4294967296
    printf "%.0f", bytes
    found = 1
  } END { if (!found) print 0 }'
}

free_kb() {
  # The folder itself may not be there yet.
  at="$INSTALL_DIR"
  while [ ! -d "$at" ]; do
    at="$(dirname "$at")"
  done
  df -Pk "$at" 2>/dev/null | awk 'NR == 2 { print $4 }'
}

# Ends here when there isn't as much room as this many KB, and as much as the first start needs.
expect_room() {
  needed_kb="$1"
  # The first start of a new version makes a copy of the database.
  db="${GOODVIBES_HOME:-$HOME/.goodvibes/v4}/goodvibes.db"
  if [ -f "$db" ] && [ "$(disk_of "$db")" = "$(disk_of "$WORK_DIR")" ] && ! can_clone "$db"; then
    needed_kb=$((needed_kb + $(find "$db" "${db}-wal" -exec du -k {} + 2>/dev/null | awk '{ sum += $1 } END { print sum + 0 }')))
  fi
  if [ "$(free_kb)" -lt "$needed_kb" ]; then
    echo "Not enough space on the disk: GoodVibes needs $((needed_kb / 1024)) MB more in ${INSTALL_DIR}, and $(($(free_kb) / 1024)) MB are free. Nothing was changed." >&2
    exit 1
  fi
}

# Ends here when a newer version has used the data, which the one to be installed can't read then. "$1" is the one that is
# installed now.
expect_readable_data() {
  data="${GOODVIBES_HOME:-$HOME/.goodvibes/v4}"
  if [ ! -f "${data}/goodvibes.db" ]; then
    return
  fi
  copy="${data}/goodvibes.db.rollback-backup"
  if is_older "$NEW_VERSION" 4.5.0; then
    # These can't say it themselves. Each minor version has changed how the data is stored.
    used_by="$(said_in "${data}/lifecycle.json" lastStartedVersion)"
    tried="$(said_in "${copy}.json" toVersion)"
    if [ -n "$tried" ] && is_older "${used_by:-0.0.0}" "$tried"; then
      used_by="$tried"
    fi
    if [ -z "$used_by" ] || ! is_older "$(minor_of "$NEW_VERSION")" "$(minor_of "$used_by")"; then
      return
    fi
  else
    used_by="$("${STAGE_DIR}/goodvibes" db check --quick --json </dev/null 2>/dev/null | sed -n 's/.*"usedBy":"\([^"]*\)".*/\1/p')"
    if [ -z "$used_by" ]; then
      return
    fi
  fi
  command="curl -fsSL https://raw.githubusercontent.com/mgd34msu/goodvibes/main/scripts/install.sh | sh"
  case "$used_by" in
    [0-9]*)
      echo "Your data was last used by GoodVibes ${used_by}. ${NEW_VERSION} is older and can't read it. Nothing was changed." >&2
      if [ "$VERSION" = "latest" ]; then
        echo "To install ${used_by}: ${command} -s -- --version v${used_by}" >&2
      else
        echo "To install the newest version: ${command}" >&2
      fi
      ;;
    *)
      echo "Your data was last used by a later version of GoodVibes than ${NEW_VERSION}, which can't read it. Nothing was changed." >&2
      if [ "$VERSION" != "latest" ]; then
        echo "To install the newest version: ${command}" >&2
      fi
      ;;
  esac
  # Only the version that has changed the data can put it back.
  if [ -f "$copy" ] && [ -n "$1" ] && [ "$(said_in "${copy}.json" toVersion)" = "$1" ] && ! is_older "$1" 4.5.0 &&
    ! is_older "$NEW_VERSION" "$(said_in "${copy}.json" fromVersion)"; then
    echo "To go back to the data from before the update to $1: goodvibes service stop, then goodvibes db restore, then this installation again." >&2
  fi
  exit 1
}

# What a file with JSON says for this name.
said_in() {
  if [ -f "$1" ]; then
    sed -n "s/.*\"$2\" *: *\"\([0-9A-Za-z._+-]*\)\".*/\1/p" "$1"
  fi
}

minor_of() {
  printf '%s\n' "$1" | cut -d . -f 1,2
}

# Whether the first version is older than the second one.
is_older() {
  printf '%s %s\n' "$1" "$2" | awk '{
    split($1, one, /[.+-]/); split($2, other, /[.+-]/)
    for (i = 1; i <= 3; i++) if (one[i] + 0 != other[i] + 0) exit !(one[i] + 0 < other[i] + 0)
    exit 1
  }'
}

# Puts back what was kept of the version before the one that is there.
put_kept_back() {
  for name in goodvibes-daemon goodvibes goodvibes-agent web-dist sdk; do
    # The version of a program comes first: the program says whether it is still to be done.
    for kept in "${name}.previous.version" "${name}.previous"; do
      if [ -e "${WORK_DIR}/before/${kept}" ]; then
        mv "${WORK_DIR}/before/${kept}" "${INSTALL_DIR}/${kept}"
      fi
    done
  done
}

# What the note of an installation that was cut off says: a version, or the name of its work folder.
noted() {
  if [ -f "$NOTE" ]; then
    sed -n "s/.*\"$1\":\"\([0-9A-Za-z._+-]*\)\".*/\1/p" "$NOTE"
  fi
}

# `goodvibes 4.5.0` and the like.
version_in() {
  awk '$NF ~ /^v?[0-9]+\.[0-9]+\.[0-9]+/ { sub(/^v/, "", $NF); print $NF; exit }'
}

disk_of() {
  df -Pk "$1" | awk 'NR == 2 { print $1 }'
}

# Whether the disk keeps a second copy of this file without taking more room, as btrfs, xfs and APFS can.
can_clone() {
  if [ "$OS" = darwin ]; then
    # There `cp -c` doesn't say when it had to copy everything.
    mount | grep -F "$(disk_of "$1") on " | grep -q '(apfs'
  elif cp --reflink=always "$1" "${WORK_DIR}/clone" 2>/dev/null; then
    rm "${WORK_DIR}/clone"
  else
    rm -f "${WORK_DIR}/clone"
    return 1
  fi
}

main "$@"
