#!/usr/bin/env bash
set -euo pipefail

# Ends GoodVibes and removes its commands, its programs and its background service. The data stays unless --purge-state
# is passed. ~/.goodvibes and ~/.goodvibes/v3 are never deleted.
# Runs with the bash 3.2 of macOS, too.

NAMES="goodvibes goodvibes-agent goodvibes-daemon"
UNIT="goodvibes-daemon.service"
AGENT="dev.goodvibes.daemon"

# Called at the very end: a script that was only half downloaded does nothing. The programs it starts get no input,
# because the script itself may be what comes in there.
main() {
  if [ -z "${HOME:-}" ] && [ -z "${GOODVIBES_BIN_DIR:-}" ]; then
    echo "Error: HOME is unset and GOODVIBES_BIN_DIR was not provided." >&2
    exit 2
  fi
  BIN_DIR="${GOODVIBES_BIN_DIR:-}"
  INSTALL_DIR="${GOODVIBES_INSTALL_DIR:-}"
  PURGE=0
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --bin-dir|--dir) BIN_DIR="${2:?--bin-dir requires a value}"; shift 2 ;;
      --install-dir) INSTALL_DIR="${2:?--install-dir requires a value}"; shift 2 ;;
      --purge-state) PURGE=1; shift ;;
      --help|-h)
        cat <<EOF
GoodVibes v4 Uninstaller
Usage: uninstall.sh [--bin-dir <path>] [--install-dir <path>] [--purge-state]

Ends GoodVibes and removes its commands, its programs and its background service, also when they were installed
into other folders than the usual ones (~/.local/bin and ~/.goodvibes/v4/runtime).
Your data stays unless --purge-state is passed. It is in the folder that GOODVIBES_HOME names, otherwise in the one
that the background service uses, otherwise in ~/.goodvibes/v4.
~/.goodvibes and ~/.goodvibes/v3 are never deleted.
EOF
        exit 0
        ;;
      *) echo "Unknown option: $1" >&2; exit 2 ;;
    esac
  done

  USUAL_DIR="${HOME:+${HOME}/.goodvibes/v4}"
  STATE_DIR=""

  # What belongs to this installation has to be known before anything is gone.
  find_installation
  if [ "${PURGE}" -eq 1 ]; then find_state; fi
  expect_that_it_works

  for entry in ${ENTRIES[@]+"${ENTRIES[@]}"}; do end_service "${entry}"; done
  end_running
  for entry in ${ENTRIES[@]+"${ENTRIES[@]}"}; do remove_entry "${entry}"; done
  remove_commands
  for folder in ${FOLDERS[@]+"${FOLDERS[@]}"}; do remove_programs "${folder}"; done
  # An open app may have started it once more in between. From now on none can.
  end_running

  if [ "${FOUND}" -eq 0 ]; then echo "GoodVibes is not installed here: no commands in ${BIN_DIR}, no programs and no background service."; fi
  local other
  if [ "${PURGE}" -eq 1 ]; then
    other="$(other_running "${STATE_DIR}")"
    if [ -n "${other}" ]; then
      echo "Your data in ${STATE_DIR} stays, because another GoodVibes has started and uses it: $(name_of "${other}"). $(how_to_end "${other}")" >&2
      exit 1
    fi
    if has_data "${STATE_DIR}"; then
      rm -rf -- "${STATE_DIR}"
      echo "Removed your data in ${STATE_DIR}."
    else
      # Its disk can be away without a link that says so. Where it belongs there may be an empty folder then.
      rmdir -- "${STATE_DIR}" 2>/dev/null || true
      echo "No data was removed: there is none in ${STATE_DIR}."
    fi
    remove_copies
  else
    other="$(other_running ${DATA_DIRS[@]+"${DATA_DIRS[@]}"})"
    if [ -n "${other}" ]; then echo "Another GoodVibes still runs with your data: $(name_of "${other}") (process ${other})."; fi
  fi
  name_what_stays
}

# What can't be listed isn't empty. A deletion says why it can't be done then.
has_data() {
  local names
  [ -d "$1" ] && { ! names="$(ls -A "$1" 2>/dev/null)" || [ -n "${names}" ]; }
}

# Each folder with data that is left. Without the background service no later run knows one that isn't the usual one, so
# the command that deletes it is said too.
name_what_stays() {
  local folder other named=()
  for folder in ${DATA_DIRS[@]+"${DATA_DIRS[@]}"} "${USUAL_DIR}"; do
    if [ -z "${folder}" ] || ! has_data "${folder}"; then continue; fi
    for other in ${named[@]+"${named[@]}"}; do if [ "${folder}" -ef "${other}" ]; then continue 2; fi; done
    named+=("${folder}")
  done
  if [ "${#named[@]}" -eq 1 ] && [ "${named[0]}" = "${USUAL_DIR}" ] && [ "${DATA_DIR}" = "${USUAL_DIR}" ]; then
    echo "Your data is still in ${USUAL_DIR}."
    return
  fi
  for folder in ${named[@]+"${named[@]}"}; do
    if [ -n "$(why_kept "${folder}")" ]; then
      echo "Your data is still in ${folder}. The uninstaller never deletes that folder."
    elif [ -f "${BASH_SOURCE[0]:-}" ]; then
      printf 'Your data is still in %s. To delete it: GOODVIBES_HOME=%q bash %q --purge-state\n' "${folder}" "${folder}" "${BASH_SOURCE[0]}"
    else
      printf 'Your data is still in %s. To delete it: curl -fsSL %s | GOODVIBES_HOME=%q bash -s -- --purge-state\n' \
        "${folder}" https://raw.githubusercontent.com/mgd34msu/goodvibes/main/scripts/uninstall.sh "${folder}"
    fi
  done
}

# ---------------------------------------------------------------------------------------------------------------------
# What there is

# A path without links in it, also of something that isn't there.
canonicalize() {
  local path="$1" rest="" target links=0
  case "${path}" in /*) ;; *) path="${PWD}/${path}" ;; esac
  while [ ! -d "${path}" ]; do
    if [ -L "${path}" ] && [ "${links}" -lt 40 ]; then
      links=$((links + 1))
      target="$(readlink "${path}")"
      case "${target}" in /*) path="${target}" ;; *) path="$(dirname -- "${path}")/${target}" ;; esac
    else
      rest="/$(basename -- "${path}")${rest}"
      path="$(dirname -- "${path}")"
    fi
  done
  path="$(CDPATH='' cd -P -- "${path}" 2>/dev/null && pwd -P)" || return 1
  printf '%s\n' "${path%/}${rest}"
}

# The same for a folder by its full path, in a way that GoodVibes can follow when it checks this script for its agent.
canonical_folder() {
  local folder
  if [ -d "$1" ]; then
    folder="$(CDPATH='' cd -P -- "$1" 2>/dev/null && pwd -P)" || return 1
    printf '%s\n' "${folder%/}"
  else
    folder="$(canonical_folder "$(dirname -- "$1")")" || return 1
    printf '%s\n' "${folder}/$(basename -- "$1")"
  fi
}

has() {
  local wanted="$1" one
  shift
  for one in "$@"; do if [ "${one}" = "${wanted}" ]; then return 0; fi; done
  return 1
}

# A folder that install.sh has put programs into.
add_folder() {
  local folder name
  folder="$(canonicalize "$1")" || return 0
  if [ ! -d "${folder}" ] || has "${folder}" ${FOLDERS[@]+"${FOLDERS[@]}"}; then return 0; fi
  for name in ${NAMES}; do
    if [ -f "${folder}/${name}" ] || [ -f "${folder}/${name}.previous" ]; then
      FOLDERS+=("${folder}")
      return 0
    fi
  done
}

# The checkout that a command of install-from-checkout.sh starts.
checkout_of() {
  if [ -L "$1" ] || [ ! -f "$1" ]; then return 0; fi
  LC_ALL=C sed -n -e '/^exec .*\/src\/[a-z-]*\.ts "\$@"$/{' -e 's/ --[a-z-]*=[^ ]*//g' \
    -e 's|^exec [^/]* \(/.*\)/apps/[a-z]*/src/[a-z-]*\.ts "\$@"$|\1|p' -e '}' "$1" 2>/dev/null | sed 's/\\\(.\)/\1/g' | head -n 1
}

# What a command starts: the folder of a program, or a checkout.
add_target_of() {
  local target checkout
  if [ -L "$1" ]; then
    target="$(canonicalize "$1")" || return 0
    case "${target##*/}" in goodvibes|goodvibes-agent|goodvibes-daemon) add_folder "${target%/*}" ;; esac
    return 0
  fi
  checkout="$(checkout_of "$1")"
  if [ -n "${checkout}" ] && ! has "${checkout}" ${CHECKOUTS[@]+"${CHECKOUTS[@]}"}; then CHECKOUTS+=("${checkout}"); fi
}

is_command() {
  if [ -L "$1" ]; then
    case "$(readlink "$1")" in */goodvibes|*/goodvibes-agent|*/goodvibes-daemon) return 0 ;; esac
    return 1
  fi
  [ -n "$(checkout_of "$1")" ]
}

# Lines of words as systemd reads them, one word a line: some in quotes, `\` before a character, `%%` and `$$`.
words_of() {
  awk '{
    word = ""; quote = ""; some = 0
    for (i = 1; i <= length($0); i++) {
      c = substr($0, i, 1)
      if (c == "\\") { i++; word = word substr($0, i, 1); some = 1 }
      else if (quote == "" ? c == "\"" || c == "\047" : c == quote) { quote = quote == "" ? c : ""; some = 1 }
      else if (quote == "" && (c == " " || c == "\t")) { if (some) print word; word = ""; some = 0 }
      else { if ((c == "%" || c == "$") && substr($0, i + 1, 1) == c) i++; word = word c; some = 1 }
    }
    if (some) print word
  }'
}

plain_xml() {
  sed -e 's/&lt;/</g' -e 's/&gt;/>/g' -e 's/&quot;/"/g' -e "s/&apos;/'/g" -e 's/&amp;/\&/g'
}

# The command of an entry, one word a line.
command_of() {
  case "$1" in
    *.service) sed -n 's/^ExecStart=[-@:+!|]*//p' "$1" | head -n 1 | words_of ;;
    *) sed -n '/<key>ProgramArguments<\/key>/,/<\/array>/s/.*<string>\(.*\)<\/string>.*/\1/p' "$1" | plain_xml ;;
  esac
}

# The data folder that an entry names.
data_of() {
  case "$1" in
    *.service) sed -n 's/^Environment=//p' "$1" | words_of | sed -n 's/^GOODVIBES_HOME=//p' | head -n 1 ;;
    *) sed -n '/<key>GOODVIBES_HOME<\/key>/,/<\/string>/s/.*<string>\(.*\)<\/string>.*/\1/p' "$1" | plain_xml | head -n 1 ;;
  esac
}

# The checkout in a command line with a program of a checkout.
checkout_in() {
  local before="$1"
  case "${before}" in
    */apps/daemon/src/index.ts*) before="${before%%/apps/daemon/src/index.ts*}" ;;
    */apps/cli/src/index.ts*) before="${before%%/apps/cli/src/index.ts*}" ;;
    */apps/cli/src/agent-alias.ts*) before="${before%%/apps/cli/src/agent-alias.ts*}" ;;
    *) return 0 ;;
  esac
  case "${before}" in *" /"*) before="/${before##* /}" ;; esac
  printf '%s\n' "${before}"
}

# Whether a program is one of those that are removed now. One that runs may have lost its file, by an update for example,
# and then its folder says whose it is.
is_own_program() {
  local program="$1" name real
  for name in ${NAMES}; do if [ "${program}" = "${BIN_DIR}/${name}" ]; then return 0; fi; done
  real="$(canonicalize "${program}")" || return 1
  has "${real%/*}" ${FOLDERS[@]+"${FOLDERS[@]}"} ${GONE_FOLDERS[@]+"${GONE_FOLDERS[@]}"}
}

is_own_checkout() {
  has "$1" ${CHECKOUTS[@]+"${CHECKOUTS[@]}"}
}

# An entry that starts what is removed now, or what is gone already.
is_own_entry() {
  local command program checkout
  command="$(command_of "$1")"
  program="${command%%$'\n'*}"
  checkout="$(checkout_in "${command//$'\n'/ }")"
  if [ -z "${checkout}" ]; then
    case "${program}" in /*goodvibes*) ;; *) return 1 ;; esac
    if is_own_program "${program}"; then return 0; fi
    if [ ! -e "${program}" ]; then
      program="$(canonicalize "${program}")" && GONE_FOLDERS+=("${program%/*}")
      return 0
    fi
    checkout="$(checkout_of "${program}")"
    if [ -z "${checkout}" ]; then return 1; fi
  fi
  if is_own_checkout "${checkout}"; then return 0; fi
  if [ -e "${checkout}/apps" ]; then return 1; fi
  CHECKOUTS+=("${checkout}")
}

find_installation() {
  # In the second are no programs any more, only what still runs may have been started from there.
  FOLDERS=() GONE_FOLDERS=() CHECKOUTS=() ENTRIES=() DATA_DIRS=() LINKED="" FOUND=0
  local found=() file folder name self
  if command -v systemctl >/dev/null 2>&1; then
    # Where systemd has it from. The shell may have another XDG_CONFIG_HOME, or none.
    file="$(unit_says FragmentPath)"
    case "${file}" in */systemd/user/"${UNIT}") found+=("${file}") ;; esac
  fi
  if [ -n "${HOME:-}" ]; then
    found+=("${XDG_CONFIG_HOME:-${HOME}/.config}/systemd/user/${UNIT}" "${HOME}/.config/systemd/user/${UNIT}" "${HOME}/Library/LaunchAgents/${AGENT}.plist")
  fi

  # The folder of the commands: the usual one, or where else they are found.
  if [ -z "${BIN_DIR}" ]; then
    BIN_DIR="${HOME}/.local/bin"
    for file in "${BIN_DIR}/goodvibes" "$(type -P goodvibes || true)" "$(first_program ${found[@]+"${found[@]}"})"; do
      if [ -n "${file}" ] && [ -w "$(dirname -- "${file}")" ] && is_command "${file}"; then BIN_DIR="$(dirname -- "${file}")"; break; fi
    done
  fi
  case "${BIN_DIR}" in /*) ;; *) BIN_DIR="${PWD}/${BIN_DIR}" ;; esac
  BIN_DIR="${BIN_DIR%/}"

  if [ -n "${INSTALL_DIR}" ]; then
    add_folder "${INSTALL_DIR}"
    if [ "${#FOLDERS[@]}" -eq 0 ]; then echo "There are no programs of GoodVibes in ${INSTALL_DIR}." >&2; fi
  fi
  if [ -n "${HOME:-}" ]; then
    add_folder "${HOME}/.goodvibes/v4/runtime"
    folder="$(canonicalize "${HOME}/.goodvibes/v4/runtime")" && GONE_FOLDERS+=("${folder}")
  fi
  for name in ${NAMES}; do add_target_of "${BIN_DIR}/${name}"; done
  # The checkout that this file is in.
  self="${BASH_SOURCE[0]:-}"
  if [ -f "${self}" ]; then
    self="$(canonicalize "$(dirname -- "${self}")/..")"
    if [ -f "${self}/apps/daemon/src/index.ts" ] && ! has "${self}" ${CHECKOUTS[@]+"${CHECKOUTS[@]}"}; then CHECKOUTS+=("${self}"); fi
  fi

  # The first is where this installation has its data.
  if [ -n "${GOODVIBES_HOME:-}" ]; then DATA_DIRS+=("${GOODVIBES_HOME}"); fi
  for file in ${found[@]+"${found[@]}"}; do
    if [ ! -f "${file}" ] || [ ! -w "${file%/*}" ] || ! is_own_entry "${file}"; then continue; fi
    for folder in ${ENTRIES[@]+"${ENTRIES[@]}"}; do
      if [ "${folder}" -ef "${file}" ]; then
        # Somebody has linked the entry that GoodVibes wrote to the usual folder, so that systemd finds it.
        if [ -L "${folder}" ] && [ ! -L "${file}" ]; then LINKED="${file}"; fi
        continue 2
      fi
    done
    ENTRIES+=("${file}")
    folder="$(data_of "${file}")"
    if [ -n "${folder}" ] && ! has "${folder}" ${DATA_DIRS[@]+"${DATA_DIRS[@]}"}; then DATA_DIRS+=("${folder}"); fi
  done
  if [ -z "${GOODVIBES_HOME:-}" ] && [ -n "${USUAL_DIR}" ] && ! has "${USUAL_DIR}" ${DATA_DIRS[@]+"${DATA_DIRS[@]}"}; then DATA_DIRS+=("${USUAL_DIR}"); fi
  # The usual one is named here once more, so that GoodVibes can follow it when it checks this script for its agent.
  DATA_DIR="${DATA_DIRS[0]:-${HOME:+${HOME}/.goodvibes/v4}}"
}

# The program of the first of these entries that there is.
first_program() {
  local file
  for file in "$@"; do
    if [ -f "${file}" ]; then command_of "${file}" | head -n 1; return; fi
  done
}

# ---------------------------------------------------------------------------------------------------------------------
# What runs

is_running() {
  kill -0 "$1" 2>/dev/null || return 1
  # One that has ended stays in the list until whoever started it has looked.
  case "$(ps -o stat= -p "$1" 2>/dev/null)" in ''|Z*) return 1 ;; esac
}

program_of() {
  local program file
  program="$(readlink "/proc/$1/exe" 2>/dev/null || ps -ww -o comm= -p "$1" 2>/dev/null || true)"
  case "${program}" in
    /*) ;;
    *)
      # On macOS this is the word it was started with, such as `goodvibes`. Its file is the first that lsof names.
      file="$(lsof -a -p "$1" -d txt -Fn 2>/dev/null | sed -n '/^n/{s/^n//p;q;}' || true)"
      program="${file:-${program}}"
      ;;
  esac
  program="${program% (deleted)}"
  printf '%s\n' "${program%.previous}"
}

# What to call one that runs: its program, or the checkout it was started from.
name_of() {
  local checkout
  checkout="$(checkout_in "$(ps -ww -o args= -p "$1" 2>/dev/null || true)")"
  if [ -n "${checkout}" ]; then printf '%s\n' "${checkout}"; else program_of "$1"; fi
}

# `own` for a process of what is removed now, `other` for a different GoodVibes, and nothing for anything else.
kind_of() {
  local program checkout
  if ! is_running "$1"; then return 0; fi
  program="$(program_of "$1")"
  case "${program##*/}" in
    goodvibes|goodvibes-agent|goodvibes-daemon) if is_own_program "${program}"; then echo own; else echo other; fi ;;
    *)
      checkout="$(checkout_in "$(ps -ww -o args= -p "$1" 2>/dev/null || true)")"
      if [ -z "${checkout}" ]; then return 0; fi
      if is_own_checkout "${checkout}"; then echo own; else echo other; fi
      ;;
  esac
}

# The services with these data folders. One that is only starting, or is ending, is in the second file.
services() {
  local folder
  for folder in "$@"; do
    if [ -f "${folder}/daemon.json" ]; then number_in "${folder}/daemon.json"; fi
    if [ -f "${folder}/owner.json" ] && grep -q '"service"' "${folder}/owner.json"; then number_in "${folder}/owner.json"; fi
  done | sort -u
}

number_in() {
  sed -n 's/.*"pid": *\([0-9][0-9]*\).*/\1/p' "$1" 2>/dev/null | head -n 1
}

# Another GoodVibes that has one of these data folders, such as the one the desktop app brings along. It runs on when the app is closed.
other_running() {
  local pid
  for pid in $(services "$@"); do
    if [ "$(kind_of "${pid}")" = other ]; then echo "${pid}"; return; fi
  done
}

how_to_end() {
  echo "Close the desktop app if it is open, end that GoodVibes with \"kill $1\", then run this again."
}

# Whether this script was started by that process.
runs_in() {
  local parent="$$"
  while [ "${parent:-0}" -gt 1 ]; do
    if [ "${parent}" = "$1" ]; then return 0; fi
    parent="$(ps -o ppid= -p "${parent}" 2>/dev/null | tr -d ' ' || true)"
  done
  return 1
}

# Ends here, with nothing changed, when it could not be done as a whole.
expect_that_it_works() {
  local pid folder other
  for pid in $(services ${DATA_DIRS[@]+"${DATA_DIRS[@]}"}); do
    if [ "$(kind_of "${pid}")" = own ] && runs_in "${pid}"; then
      echo "This terminal runs in GoodVibes and would end with it. Run this in a terminal of its own. Nothing was changed." >&2
      exit 1
    fi
  done
  if [ "${PURGE}" -eq 1 ]; then
    other="$(other_running "${STATE_DIR}")"
    if [ -n "${other}" ]; then
      echo "Nothing was changed, because another GoodVibes runs with your data in ${STATE_DIR}: $(name_of "${other}"). $(how_to_end "${other}")" >&2
      exit 1
    fi
  fi
  for folder in "${BIN_DIR}" ${FOLDERS[@]+"${FOLDERS[@]}"}; do
    if [ -d "${folder}" ] && [ ! -w "${folder}" ]; then
      echo "You may not change the folder ${folder}. Nothing was changed." >&2
      exit 1
    fi
  done
}

# What this process has started and that still runs, named by the last program of each: `postgres (process 123)`.
programs_of() {
  ps -A -o pid=,ppid=,comm= 2>/dev/null | awk -v root="$1" '
    { pid = $1; parent[pid] = $2; sub(/^ *[0-9]+ +[0-9]+ +/, ""); sub(/.*\//, ""); name[pid] = $0; pids[NR] = pid }
    END {
      for (i = 1; i <= NR; i++) {
        one = pids[i]
        while ((one in parent) && parent[one] != root && parent[one] != one) one = parent[one]
        if ((one in parent) && parent[one] == root && last[one] + 0 < pids[i] + 0) last[one] = pids[i]
      }
      for (one in last) if (name[last[one]] !~ /^goodvibes/) printf "%s (process %d)\n", name[last[one]], last[one]
    }'
}

# Waits until a service has ended, and says for what when that takes longer than a moment.
wait_for() {
  local looks=0 before="" now one said=""
  while is_running "$1"; do
    sleep 0.2
    looks=$((looks + 1))
    if [ $((looks % 5)) -ne 0 ]; then continue; fi
    if [ "${looks}" -eq 5 ]; then echo "Waiting until GoodVibes has stored everything and ended…"; fi
    now="$(programs_of "$1")"
    while IFS= read -r one; do
      case $'\n'"${said}" in *$'\n'"${one}"$'\n'*) continue ;; esac
      case $'\n'"${before}"$'\n' in
        *$'\n'"${one}"$'\n'*)
          if [ -n "${one}" ]; then echo "Waiting for ${one} to end…"; fi
          said="${said}${one}"$'\n'
          ;;
      esac
    done <<< "${now}"
    before="${now}"
  done
}

unit_says() {
  systemctl --user show -p "$1" --value "${UNIT}" </dev/null 2>/dev/null || true
}

not_stopped() {
  echo "The background service could not be stopped: $1. Nothing was deleted." >&2
  exit 1
}

# Ends the background service. Without a connection to systemd, as after `su`, the process itself is ended after this.
end_service() {
  local pid said
  case "$1" in
    *.service)
      if ! command -v systemctl >/dev/null 2>&1 || ! [ "$(unit_says FragmentPath)" -ef "$1" ]; then return 0; fi
      systemctl --user disable "${UNIT}" </dev/null >/dev/null 2>&1 || true
      if [ "$(unit_says ActiveState)" = inactive ]; then return 0; fi
      echo "Stopping the background service..."
      # What systemd waits for after the service itself has ended does not matter here.
      said="$(systemctl --user --no-block stop "${UNIT}" </dev/null 2>&1)" || not_stopped "${said}"
      pid="$(unit_says MainPID)"
      if [ "${pid:-0}" != 0 ]; then wait_for "${pid}"; fi
      while [ "$(unit_says SubState)" = stop-post ]; do sleep 0.2; done
      ;;
    *)
      if ! command -v launchctl >/dev/null 2>&1 || ! said="$(launchctl list "${AGENT}" </dev/null 2>/dev/null)"; then return 0; fi
      pid="$(printf '%s\n' "${said}" | sed -n 's/.*"PID" = \([0-9]*\);.*/\1/p')"
      echo "Stopping the background service..."
      said="$(launchctl unload "$1" </dev/null 2>&1 || true)"
      case "${said}" in *[Ff]ail*|*[Cc]"ould not"*|*[Ee]rror*) not_stopped "${said}" ;; esac
      if [ -n "${pid}" ]; then wait_for "${pid}"; fi
      ;;
  esac
}

# GoodVibes also runs without a background service, once the terminal app has started it.
end_running() {
  local pid
  for pid in $(services ${DATA_DIRS[@]+"${DATA_DIRS[@]}"}); do
    if [ "$(kind_of "${pid}")" != own ]; then continue; fi
    echo "Stopping GoodVibes..."
    kill -TERM "${pid}" 2>/dev/null || true
    wait_for "${pid}"
    FOUND=1
  done
}

# ---------------------------------------------------------------------------------------------------------------------
# Deleting

remove_entry() {
  # A link belongs to somebody who keeps the file elsewhere. That one stays, unless GoodVibes wrote it.
  rm -f -- "$1" ${LINKED:+"${LINKED}"}
  case "$1" in
    *.service)
      rm -f -- "${1%/*}/default.target.wants/${UNIT}"
      if command -v systemctl >/dev/null 2>&1; then
        systemctl --user daemon-reload </dev/null >/dev/null 2>&1 || true
        systemctl --user reset-failed "${UNIT}" </dev/null >/dev/null 2>&1 || true
      fi
      ;;
  esac
  FOUND=1
  echo "Removed the background service ($1)."
}

remove_commands() {
  local name removed=""
  for name in ${NAMES}; do
    if [ -e "${BIN_DIR}/${name}" ] || [ -L "${BIN_DIR}/${name}" ]; then
      rm -f -- "${BIN_DIR}/${name}"
      removed="${removed}${removed:+, }${name}"
    fi
  done
  if [ -z "${removed}" ]; then return 0; fi
  FOUND=1
  echo "Removed the commands from ${BIN_DIR}: ${removed}."
}

remove_programs() {
  local folder="$1" name kept home=""
  if [ -n "${HOME:-}" ]; then home="$(canonicalize "${HOME}")"; fi
  if [ -n "${home}" ] && [ "${folder}" = "${home}/.goodvibes/v4/runtime" ] && [ ! -L "${HOME}/.goodvibes/v4/runtime" ]; then
    rm -rf -- "${home}/.goodvibes/v4/runtime"
  else
    # Anything else in a folder that a person has chosen is theirs.
    for name in ${NAMES}; do rm -f -- "${folder}/${name}" "${folder}/${name}.previous" "${folder}/${name}.previous.version"; done
    for kept in "" .previous; do
      if grep -qi goodvibes "${folder}/web-dist${kept}/index.html" 2>/dev/null; then rm -rf -- "${folder:?}/web-dist${kept}"; fi
      if grep -q '"@goodvibes/plugin-sdk"' "${folder}/sdk${kept}/package.json" 2>/dev/null; then rm -rf -- "${folder:?}/sdk${kept}"; fi
    done
    # What an update that was cut off has left there.
    rm -rf -- "${folder:?}/.goodvibes-update.json" "${folder:?}"/.goodvibes-update-stage.*
    rmdir -- "${folder}" 2>/dev/null || true
  fi
  FOUND=1
  echo "Removed the programs from ${folder}."
}

# The copies of attached files for commands and programs lie outside the data folder (apps/daemon/src/working-copies.ts).
remove_copies() {
  local sum cache
  sum="$(printf '%s' "${DATA_DIR%/}" | { sha256sum 2>/dev/null || shasum -a 256 2>/dev/null || true; } | cut -c 1-8)"
  if [ "${#sum}" -ne 8 ]; then return 0; fi
  for cache in "${XDG_CACHE_HOME:-}" "${HOME:+${HOME}/.cache}"; do
    if [ -z "${cache}" ] || [ ! -d "${cache}/goodvibes/files/${sum}" ]; then continue; fi
    rm -rf -- "${cache}/goodvibes/files/${sum}"
    rmdir -- "${cache}/goodvibes/files" "${cache}/goodvibes" 2>/dev/null || true
  done
}

# Finds the data folder that --purge-state deletes, and ends here when that isn't safe.
find_state() {
  local why
  if [ -z "${DATA_DIR}" ]; then
    echo "Refusing to purge: both GOODVIBES_HOME and HOME are unset." >&2
    exit 2
  fi
  why="$(why_kept "${DATA_DIR}")"
  if [ -n "${why}" ] || ! STATE_DIR="$(canonical_folder "${DATA_DIR}")"; then
    echo "${why:-Refusing to purge: unable to canonicalize path safely.}" >&2
    if [ -z "${GOODVIBES_HOME:-}" ] && [ "${DATA_DIR}" != "${USUAL_DIR}" ]; then
      echo "The background service has your data there. Nothing was changed. Run this without --purge-state to remove GoodVibes and keep that folder." >&2
    fi
    exit 2
  fi
}

# Why --purge-state doesn't delete this folder, and nothing when it does.
why_kept() {
  local named="$1" folder parent home
  case "${named}" in
    /*) ;;
    *) echo "Refusing non-absolute purge target: ${named}"; return ;;
  esac
  if [ -L "${named}" ]; then echo "Refusing to purge symbolic link: ${named}"; return; fi
  parent="$(dirname -- "${named}")"
  if [ -L "${parent}" ] && [ ! -e "${parent}" ]; then
    echo "Nothing was changed: ${parent} leads to a folder that isn't there now, so your data can't be removed. Connect its disk, or run this without --purge-state."
    return
  fi
  if ! folder="$(canonical_folder "${named}")"; then echo "Refusing to purge: unable to canonicalize path safely."; return; fi
  case "${folder}/" in
    /|*/../*|*/./*) echo "Refusing unsafe purge target: ${named}"; return ;;
  esac

  home="$(canonicalize "${HOME:-/nonexistent}" 2>/dev/null || echo "/nonexistent")"

  # Hard safety invariant: NEVER delete ~/.goodvibes/v3, ~/.goodvibes, $HOME, or any system subtree.
  case "${folder}" in
    "${home}/.goodvibes/v3"|"${home}/.goodvibes/v3/"*|"${home}/.goodvibes"|"${home}")
      echo "Refusing protected purge target (legacy v3 or home root): ${folder}"
      return
      ;;
    # Not the system's, although the home folder of root and the drives of a desktop lie in folders of the system.
    "${home}/"?*|"/run/media/"?*) ;;
    "/"|"/bin"|"/bin/"*|"/boot"|"/boot/"*|"/dev"|"/dev/"*|"/etc"|"/etc/"*|"/home"|"/lib"|"/lib/"*|"/lib64"|"/lib64/"*|"/opt"|"/opt/"*|"/proc"|"/proc/"*|"/root"|"/root/"*|"/run"|"/run/"*|"/sbin"|"/sbin/"*|"/sys"|"/sys/"*|"/tmp"|"/usr"|"/usr/"*|"/var"|"/var/"*|"/Users"|"/System"|"/System/"*|"/Applications"|"/Applications/"*|"/Library"|"/Library/"*|"/private"|"/private/etc"|"/private/etc/"*|"/private/tmp"|"/private/var"|"/private/var/"*)
      echo "Refusing protected system purge target: ${folder}"
      return
      ;;
  esac

  # Strict allowlist: only permit ~/.goodvibes/v4, ~/.goodvibes/next, or an explicit custom
  # directory containing an unambiguous GoodVibes v4 state marker.
  if [ "${folder}" = "${home}/.goodvibes/v4" ] || [ "${folder}" = "${home}/.goodvibes/next" ]; then return 0; fi
  # ~/.goodvibes can be a link to another disk.
  if [ -L "${home}/.goodvibes" ] && [ "${folder}" = "$(canonicalize "${home}/.goodvibes")/v4" ]; then return 0; fi
  if [ "${named}" != "${USUAL_DIR}" ] && [ -d "${folder}" ]; then
    if [ -f "${folder}/goodvibes.db" ] || [ -f "${folder}/secrets.enc" ] || [ -f "${folder}/decisions.db" ] || [ -x "${folder}/runtime/goodvibes" ]; then
      return 0
    fi
  fi
  # The background service has never stored anything there, or the disk is away. Nothing is deleted then.
  if [ -z "${GOODVIBES_HOME:-}" ] && ! has_data "${folder}"; then return 0; fi
  echo "Refusing purge target outside GoodVibes v4 allowlist: ${folder}"
}

main "$@"
