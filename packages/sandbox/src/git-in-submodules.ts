import { inShell, putFirst } from './git-config-discovery.ts';

/**
 * What a Git does in the submodules of its repository, for a command on macOS and where Landlock is alone (see `git-command.ts`).
 * Such a Git starts others there, and finds them in the folder with its own programs. So it is told a folder in which the `git`
 * of the command stands in the place of the real one, beside links to all the other programs.
 *
 * But before a Git updates a submodule, it sets `core.worktree` in the settings there itself, to what that is already. These are
 * closed, so it would end. `git submodule update` leaves that out where the settings don't have it. So it works in a folder that
 * stands for the top one, with nothing in it but a Git folder for each submodule, in which that setting is missing. What it starts
 * goes on in the real ones. `git checkout --recurse-submodules` and the like are done without the submodules, which are updated
 * after that.
 */

/** Beside the `git` of the command: a folder with the programs for each Git, named after the path of that one. */
export const PROGRAMS = 'programs';

/** Beside the `git` as well: what is only read when it is needed. */
const [UPDATE, CLONE, CHECKOUT] = ['update', 'clone', 'checkout'];

/** These change nothing, and Git calls them in each submodule. */
const ASKING = 'status | rev-parse | rev-list | describe | name-rev | for-each-ref | show-ref | ls-files | diff | diff-index | diff-files | diff-tree | merge-base | cat-file | log';

const NO_REPORTS = 'unset GIT_TRACE2 GIT_TRACE2_PERF GIT_TRACE2_EVENT';

/** `gv_ask` asks the real Git. `gv_links` lists the submodules of the repository, or those that are named, each with its commit. */
const ASK = `gv_ask() { (${NO_REPORTS}; exec "$gv_git" "$@"); }
gv_links() { "$gv_lists" -c core.quotePath=false ls-files -s --full-name -- "$@" | sed -n 's/^160000 \\([0-9a-f]*\\) 0\t/\\1 /p'; }
gv_lists=$gv_git
`;

/** `gv_show` makes the Git folder of the submodule `$1` in the folder that stands for the top one. */
const SHOW = `gv_show() {
  gv_in=$gv_shown/$1/.git
  gv_real=$gv_top/$1/.git
  if [ -f "$gv_real" ]; then
    IFS= read -r gv_line < "$gv_real"
    case \${gv_line#gitdir: } in
      /*) gv_real=\${gv_line#gitdir: } ;;
      *) gv_real=$gv_top/$1/\${gv_line#gitdir: } ;;
    esac
  fi
  mkdir -p "$gv_in" && IFS= read -r gv_line < "$gv_real/HEAD" && printf '%s\\n' "$gv_line" > "$gv_in/HEAD" || return
  while IFS= read -r gv_line || [ -n "$gv_line" ]; do
    case $gv_line in *[Ww][Oo][Rr][Kk][Tt][Rr][Ee][Ee]*=*) ;; *) printf '%s\\n' "$gv_line" ;; esac
  done < "$gv_real/config" > "$gv_in/config" || return
  set --
  for gv_line in "$gv_real"/*; do
    case \${gv_line##*/} in HEAD | config | config.worktree | commondir | gitdir | index | *.lock) ;; *) set -- "$@" "$gv_line" ;; esac
  done
  ln -s "$@" "$gv_in"
}
`;

/** Runs `git submodule--helper update`. Where the person has a command of their own for a submodule, that is called as it is. */
const updateScript = (programs: string): string => `${ASK}${SHOW}case $(gv_ask config --get-regexp '^submodule\\..*\\.update$') in *' !'*) exec "$gv_git" "$@" ;; esac
gv_top=$(gv_ask rev-parse --show-toplevel) && gv_own=$(gv_ask rev-parse --absolute-git-dir) || exec "$gv_git" "$@"
gv_at=
[ "$1" != -C ] || gv_at=$2
gv_found=$(
  while [ $# -gt 0 ] && [ "$1" != -- ]; do shift; done
  [ $# -eq 0 ] || shift
  cd "$gv_top/$gv_at" && gv_links "$@"
) || exec "$gv_git" "$@"
gv_shown=${inShell(programs)}/.shown-$$
mkdir -p "$gv_shown/$gv_at" && gv_shown=$(CDPATH= cd -P -- "$gv_shown" && pwd -P) || exec "$gv_git" "$@"
gv_as_called() {
  rm -rf "$gv_shown"
  exec "$gv_git" "$@"
}
while IFS= read -r gv_path; do
  gv_path=\${gv_path#* }
  # Git puts a name with special letters into quotes.
  case $gv_path in '') continue ;; '"'*) gv_as_called "$@" ;; esac
  [ ! -e "$gv_top/$gv_path/.git" ] || gv_show "$gv_path" || gv_as_called "$@"
done <<END
$gv_found
END
[ ! -f "$gv_top/.gitmodules" ] || ln -s "$gv_top/.gitmodules" "$gv_shown/.gitmodules"
gv_paths=
for gv_arg do
  shift
  case $gv_paths:$gv_arg in
    :--) gv_paths=1 ;;
    1:"$gv_top" | 1:"$gv_top"/*) gv_arg=$gv_shown\${gv_arg#"$gv_top"} ;;
  esac
  set -- "$@" "$gv_arg"
done
(cd "$gv_shown" && GIT_DIR="$gv_own" GIT_WORK_TREE="$gv_shown" GV_SHOWN="$gv_shown" GV_TOP="$gv_top" exec "$gv_git" "$@")
gv_code=$?
rm -rf "$gv_shown"
exit "$gv_code"
`;

/**
 * Runs `git submodule--helper clone`. Where only the folder of the submodule is gone, and its settings name that one, nothing has to
 * be written in these.
 */
const CLONE_SCRIPT = `${ASK}${SHOW}gv_path=
gv_name=
gv_before=
for gv_arg do
  case $gv_before in --path) gv_path=$gv_arg ;; --name) gv_name=$gv_arg ;; esac
  case $gv_arg in --path=*) gv_path=\${gv_arg#*=} ;; --name=*) gv_name=\${gv_arg#*=} ;; esac
  gv_before=$gv_arg
done
[ -n "\${gv_top-}" ] || gv_top=$(gv_ask rev-parse --show-toplevel) || exec "$gv_git" "$@"
gv_folder=$(gv_ask rev-parse --git-common-dir)/modules/$gv_name
if [ ! -e "$gv_top/$gv_path/.git" ] && gv_tree=$(gv_ask config --file "$gv_folder/config" core.worktree 2>/dev/null) &&
  mkdir -p "$gv_top/$gv_path" && [ "$gv_folder/$gv_tree" -ef "$gv_top/$gv_path" ]; then
  if [ "$gv_top/.git/modules/$gv_name" -ef "$gv_folder" ]; then
    gv_folder=$(printf '%s' "$gv_path" | sed 's,[^/][^/]*,..,g')/.git/modules/$gv_name
  else
    gv_folder=$(cd "$gv_folder" && pwd -P)
  fi
  printf 'gitdir: %s\\n' "$gv_folder" > "$gv_top/$gv_path/.git" || exit
else
  "$gv_git" "$@" || exit
fi
[ -z "\${gv_shown-}" ] || gv_show "$gv_path"
exit
`;

/**
 * Runs a \`git checkout\`, \`switch\` or \`reset\` that works in the submodules too. Those that have another commit then are updated,
 * and what is checked out of one that the repository no longer has goes. As with Git, one that takes changes away does that in all.
 */
const checkoutScript = (own: string, programs: string): string => `${ASK}# This one waits until the index of the last Git is in its place.
gv_lists=${inShell(`${own}/git`)}
if [ -z "$gv_dir" ] && gv_top=$(gv_ask -C "$gv_at" rev-parse --show-toplevel) && gv_were=$(cd "$gv_top" && gv_links); then
  gv_force=
  case " $* " in *' -f '* | *' -qf '* | *' -fq '* | *' --force '* | *' --discard-changes '* | *' --hard '*) gv_force=--force ;; esac
  gv_all=$gv_force
  gv_nth=$(($# - gv_left))
  for gv_arg do
    shift
    gv_nth=$((gv_nth - 1))
    case $gv_nth:$gv_arg in
      0:*) set -- "$@" "$gv_arg" --no-recurse-submodules ;;
      -*:--recu*) ;;
      *)
        set -- "$@" "$gv_arg"
        # Only for some of the files.
        case $gv_nth:$gv_name:$gv_all:$gv_arg in
          -*:checkout:?*:--) gv_all= ;;
          -*:checkout:?*:-*) ;;
          -*:checkout:?*) gv_ask -C "$gv_at" rev-parse -q --verify "$gv_arg^{commit}" >/dev/null 2>&1 || gv_all= ;;
        esac
        ;;
    esac
  done
  gv_said=${inShell(programs)}/.said-$$
  # What isn't updated yet is not worth a word.
  ${inShell(`${own}/git`)} -c diff.ignoreSubmodules=all "$@" 2> "$gv_said"
  gv_code=$?
  if [ "$gv_code" -ne 0 ]; then
    cat "$gv_said" >&2
    exit "$gv_code"
  fi
  cd "$gv_top" && gv_are=$(gv_links) || exit
  while IFS= read -r gv_path; do
    gv_path=\${gv_path#* }
    case "$gv_are
" in *" $gv_path
"*) continue ;; esac
    [ -n "$gv_path" ] && [ -f "$gv_path/.git" ] || continue
    (
      cd "$gv_path" || exit
      gv_none=$(gv_ask hash-object -t tree /dev/null)
      if [ -n "$gv_force" ]; then set -- --reset "$gv_none"; else set -- -m HEAD "$gv_none"; fi
      ${inShell(`${own}/git`)} read-tree -u "$@" && rm -f .git && cd "$gv_top" && rmdir "$gv_path"
    ) < /dev/null
  done <<END
$gv_were
END
  while IFS= read -r gv_line; do
    # That one is gone now.
    case $gv_line in *" rmdir '"*"'"*)
      gv_path=\${gv_line#*"'"}
      [ -d "\${gv_path%"'"*}" ] || continue
      ;;
    esac
    printf '%s\\n' "$gv_line" >&2
  done < "$gv_said"
  gv_common=$(gv_ask rev-parse --git-common-dir)
  set --
  while IFS= read -r gv_line; do
    [ -n "$gv_all" ] || case "
$gv_were
" in *"
$gv_line
"*) continue ;; esac
    gv_path=\${gv_line#* }
    [ -z "$gv_path" ] || { [ ! -e "$gv_path/.git" ] && [ ! -d "$gv_common/modules/$gv_path" ]; } || set -- "$@" "$gv_path"
  done <<END
$gv_are
END
  [ $# -gt 0 ] || exit 0
  exec ${inShell(`${own}/git`)} submodule --quiet update $gv_force --checkout --recursive --no-fetch -- "$@"
fi
`;

/**
 * Lines for the `git` of a command that a Git has started from such a folder. In the repository of that one it goes on with its
 * work, so the real one is called as it is. `dir` is the folder with the second folders of the repositories.
 */
export const calledByGit = (own: string, dir: string, programs: string): string => `case $0 in
  ${inShell(`${programs}/`)}*)
    gv_git=\${0%/git}
    gv_git=\${gv_git#${inShell(programs)}}
    if [ -n "\${GV_SHOWN-}" ]; then
      gv_shown=$GV_SHOWN
      gv_top=$GV_TOP
      gv_here=$(pwd -P)
      case $gv_here/ in "$gv_shown"/*) cd "$gv_top\${gv_here#"$gv_shown"}" || exit ;; esac
      [ "\${GIT_WORK_TREE-}" != "$gv_shown" ] || export GIT_WORK_TREE="$gv_top"
      unset GV_SHOWN GV_TOP
    fi
    case " $* " in
      *' submodule--helper update '*) . ${inShell(`${own}/${UPDATE}`)} ;;
      *' submodule--helper clone '*) . ${inShell(`${own}/${CLONE}`)} ;;
      # An older Git sets it with one of its own.
      *' submodule--helper ensure-core-worktree '*) exit 0 ;;
    esac
    case \${1-} in ${ASKING} | submodule | submodule--helper) exec "$gv_git" "$@" ;; esac
    case \${GIT_DIR-}:\${GIT_COMMON_DIR-} in ${inShell(`${dir}/git-`)}* | *:${inShell(`${dir}/git-`)}*) exec "$gv_git" "$@" ;; esac
    export GV_GIT="$gv_git"
    ;;
esac
`;

/**
 * Lines that give a Git such a folder if it works in the submodules too. `isDeep`: the settings can say that each one does. It
 * comes into being with the first of them.
 */
export const worksInSubmodules = (own: string, programs: string, isDeep: boolean): string => `case $gv_name in
  submodule | fetch | pull) gv_deep=1 ;;
  checkout | switch | reset | restore | read-tree)
    case " $* " in
      *' --no-recu'*) gv_deep= ;;
      *' --recu'* | *ecurse=*) gv_deep=1 ;;
      *) gv_deep=${isDeep ? '1' : ''} ;;
    esac
    ;;
  *) gv_deep= ;;
esac
if [ -n "$gv_deep" ] && [ -z "\${GIT_EXEC_PATH-}" ]; then
  gv_programs=${inShell(programs)}$gv_git
  [ -h "$gv_programs/git" ] || (
    ${NO_REPORTS}
    gv_theirs=$("$gv_git" --exec-path) || exit
    set --
    for gv_one in "$gv_theirs"/*; do
      [ "\${gv_one##*/}" = git ] || set -- "$@" "$gv_one"
    done
    # Another one may be at it as well.
    mkdir -p "\${gv_programs%/*}" "$gv_programs.$$" && ln -s "$@" "$gv_programs.$$" && ln -s ${inShell(`${own}/git`)} "$gv_programs.$$/git" &&
      mv "$gv_programs.$$" "$gv_programs"
  ) 2>/dev/null
  if [ -h "$gv_programs/git" ]; then
    export GIT_EXEC_PATH="$gv_programs"
    ${putFirst(own)}  fi
fi
case $gv_deep$gv_name in 1checkout | 1switch | 1reset) . ${inShell(`${own}/${CHECKOUT}`)} ;; esac
`;

/** What has to lie beside the `git` for these lines. */
export const filesForSubmodules = (own: string, programs: string): readonly (readonly [name: string, text: string])[] =>
  [[UPDATE, updateScript(programs)], [CLONE, CLONE_SCRIPT], [CHECKOUT, checkoutScript(own, programs)]];
