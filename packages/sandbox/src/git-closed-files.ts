import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { FIND_COMMAND, FORGET_COPY } from './git-config-discovery.ts';
import { hashOf, keptFolder } from './git-identity.ts';
import { lastingGitFolder } from './lasting-git.ts';
import { isPathAtOrInside, remembered } from './paths.ts';

/*
 * A project can have a file in Git that is closed to commands, such as the one that KUBECONFIG names, or the settings for Git in a
 * repository with the person's own settings. Git would have to read it as soon as it doesn't look like the one it knows, and in some
 * sandboxes there isn't even a file in its place, but a link to other settings. So `git commit -a`, `git stash` and others would end
 * with an error, for all the other files as well, or take what stands there instead. A `git` that comes before the real one has it
 * pass over such files, as if nothing had changed there: it gives it a copy of the index in which they are marked with what Git has
 * for that (`skip-worktree`), and takes the marks away again before it puts the copy in the place of the index. The index of the
 * person is locked meanwhile, as Git does it, and never has such a mark: their own Git must not pass over the file.
 *
 * One that Git doesn't have yet must not come in either. While `git add` runs, the copy has an empty one with that name, which Git is
 * told not to look at. `git stash -u` is told to leave it out. Both say so.
 */

const inShell = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

/** What only looks at the files, so that the copy is all it needs. */
const READS = 'status | diff | diff-files | diff-index | difftool | describe | ls-files';
/** What changes the index or the files as well. */
const WRITES = 'add | checkout | commit | merge | pull | rebase | reset | restore | rm | stash | switch';
/** What doesn't look at the files. For anything else it is asked whether it is a name that the person has given to something. */
const PASSES = [
  'apply', 'archive', 'bisect', 'blame', 'branch', 'bundle', 'cat-file', 'check-attr', 'check-ignore', 'check-ref-format', 'cherry', 'cherry-pick', 'clean', 'clone',
  'commit-tree', 'config', 'count-objects', 'diff-tree', 'fetch', 'for-each-ref', 'format-patch', 'fsck', 'gc', 'grep', 'hash-object', 'help', 'init', 'lfs', 'log',
  'ls-remote', 'ls-tree', 'maintenance', 'merge-base', 'merge-file', 'merge-tree', 'mv', 'name-rev', 'notes', 'pack-refs', 'prune', 'push', 'range-diff', 'read-tree', 'reflog', 'remote',
  'repack', 'replace', 'rerere', 'rev-list', 'rev-parse', 'revert', 'shortlog', 'show', 'show-branch', 'show-ref', 'sparse-checkout', 'submodule', 'symbolic-ref', 'tag', 'update-ref',
  'var', 'verify-commit', 'verify-tag', 'version', 'whatchanged', 'worktree', 'write-tree',
];

/** Where the repositories lie that follow files of the home folder from beside it: in there itself, and where programs for that keep them. */
const BESIDE_HOME = ['.', '.local/share/yadm', '.config/vcsh/repo.d'];

/** Whether one of them has files. A repository that only others push to has no index. */
const followsHome = (home: string): boolean => BESIDE_HOME.some((place) => {
  try {
    return readdirSync(join(home, place), { withFileTypes: true })
      .some((entry) => entry.isDirectory() && existsSync(join(home, place, entry.name, 'index')) && existsSync(join(home, place, entry.name, 'HEAD')));
  } catch {
    return false;
  }
});

/** Whether a text makes a repository, or names one and the folder with its files. */
const namesRepository = (text: string): boolean => (/\bgit\b/.test(text) && /\binit\b/.test(text))
  || /--(?:git-dir|work-tree)\b|\bGIT_(?:DIR|WORK_TREE)\b|\bcore\.worktree\b/i.test(text);

/**
 * Those of the closed paths that are there, if the command can come upon them with Git: when one of them lies in a repository or in
 * the `folders` of the command, when a repository beside the home folder follows files in there, or when the text of the command is
 * about such a thing. Only then is a `git` of its own worth it. Which of them a repository has is found out when it is called.
 */
export function closedForGit(
  closed: Iterable<string>, isThere: (path: string) => boolean,
  { home, folders, argv }: { readonly home: string; readonly folders: readonly string[]; readonly argv: readonly string[] },
): readonly string[] {
  const all = [...new Set(closed)].filter((path) => !/\/\.git(?:\/|$)/.test(path) && isThere(path)).sort();
  const isInRepository = remembered((folder): boolean => isThere(join(folder, '.git')) || (dirname(folder) !== folder && isInRepository(dirname(folder))));
  const isMet = all.some((path) => isInRepository(dirname(path)) || folders.some((folder) => isPathAtOrInside(path, folder)))
    || (all.length > 0 && (argv.some(namesRepository) || (home !== '' && followsHome(home))));
  return isMet ? all : [];
}

/**
 * Another `git` of GoodVibes, which this one starts instead of the real one. `isAlone`: for a command that can make nothing in the
 * folder of a repository. Only where that one has Git work is there an index that can be replaced.
 */
export interface NextGit { readonly folder: string; readonly isAlone: boolean }

interface Called { readonly tmp?: string | undefined }

const script = (closed: readonly string[], next: NextGit | null, called: Called | null): string => `#!/bin/sh
# Git, for a command of GoodVibes. Files that are closed to commands stay as they are: in Git, as if nothing had changed there, or out of it.
gv_rest=$PATH:
gv_git=
gv_path=
while [ -n "$gv_rest" ]; do
  gv_one=\${gv_rest%%:*}
  gv_rest=\${gv_rest#*:}
  # The one that comes next must not find this one again, and one that comes before it can have started this one.
  if [ "$gv_one/git" -ef "$0" ]; then
    gv_git=
    continue
  fi
  # That one only leads back to this one.
  [ "$gv_one" != ${inShell(lastingGitFolder())} ] || continue
  gv_path=$gv_path:$gv_one
  [ -n "$gv_git" ] || [ ! -f "$gv_one/git" ] || [ ! -x "$gv_one/git" ] || gv_git=$gv_one/git
done
PATH=\${gv_path#:}
${called === null ? '' : '# A Git without this starts this one again (see "starting.h").\nexport GV_STARTED=1\n'}${next === null ? 'gv_git=${GV_GIT:-$gv_git}\nunset GV_GIT\n' : `gv_git=${inShell(join(next.folder, 'git'))}\n`}if [ -z "$gv_git" ]; then
  echo 'git: not found' >&2
  exit 127
fi
gv_first=\${0%/*}
if [ -n "\${GV_PULL-}" ]; then
  # Started by a pull, whose copy is only for itself to look at.
  gv_first=$GV_PULL
  unset GV_PULL GIT_INDEX_FILE GIT_EXEC_PATH
  GV_FROM=$PWD
fi
${FIND_COMMAND}
# The index is another one already. What a hook adds to it goes into the commit all the same.
[ -z "\${GIT_INDEX_FILE-}" ] || [ "$gv_name" = add ] || exec "$gv_git" "$@"

gv_ask() {
  "$gv_git" -C "$gv_at" \${gv_dir:+"--git-dir=$gv_dir"} \${gv_tree:+"--work-tree=$gv_tree"} "$@"
}
# Whether a commit takes changed files along that are not in the index yet.
gv_takes_files() {
  shift $(($# - gv_left))
  gv_before=
  for gv_arg do
    if [ -n "$gv_before" ]; then
      gv_before=
      continue
    fi
    case $gv_arg in
      -- | --all | --include | --only | --interactive | --patch) return 0 ;;
      --message | --file | --reuse-message | --reedit-message | --template | --author | --date | --fixup | --squash | --cleanup | --trailer | --pathspec-from-file) gv_before=1 ;;
      --*) ;;
      -*)
        # Several in one, and the last one can have a text: -am "text".
        gv_arg=\${gv_arg#-}
        gv_flags=\${gv_arg%%[mFCctSu]*}
        case $gv_flags in *[aiop]*) return 0 ;; esac
        case \${gv_arg#"$gv_flags"} in [mFCct]) gv_before=1 ;; esac
        ;;
      *) return 0 ;;
    esac
  done
  return 1
}

gv_writes=1
# For a commit that takes only what is in the index: its hooks can add something.
gv_for_hooks=
if [ -z "\${GV_INDEX-}" ]; then
  case $gv_name in
    '' | ${PASSES.join(' | ')}) exec "$gv_git" "$@" ;;
    ${READS} | ${WRITES}) ;;
    *)
      gv_called=$gv_name
      gv_name=$(gv_ask config --get "alias.$gv_name" 2>/dev/null)
${next === null ? `      case $gv_name in '!'*)
        # Git puts its own folder first for the shell that it starts for this.
        export GV_FIRST="$gv_first"
        exec "$gv_git" -c "alias.$gv_called=!PATH=\\$GV_FIRST:\\$PATH; \${gv_name#!}" "$@"
        ;;
      esac
` : ''}      ;;
  esac
  case \${gv_name%% *} in
    ${READS}) gv_writes= ;;
    commit)
      case $gv_name in
        *' '*) ;;
        *) gv_takes_files "$@" || gv_for_hooks=1 ;;
      esac
      ;;
    rebase)
      # What it starts between two commits can be about other repositories.
      case " $* " in *' -x'* | *' --exec'*) exec "$gv_git" "$@" ;; esac
      ;;
    pull)
      # It can take long to fetch something, and no other Git is to wait for that: only what it starts afterwards gets the lock.
      # Without any commit it fills the index by itself.
      if [ -z "\${GIT_EXEC_PATH-}" ] && gv_ask rev-parse -q --verify HEAD > /dev/null 2>&1; then
        gv_writes=
      fi
      ;;
    ${WRITES}) ;;
    *) exec "$gv_git" "$@" ;;
  esac
fi

gv_where=$(gv_ask rev-parse --show-toplevel --absolute-git-dir --git-path index 2>/dev/null) || exec "$gv_git" "$@"
gv_top=\${gv_where%%
*}
gv_where=\${gv_where#*
}
gv_folder=\${gv_where%%
*}
gv_index=\${gv_where#*
}
case $gv_index in /*) ;; *) gv_index=$gv_at/$gv_index ;; esac
if [ -n "\${GV_INDEX-}" ]; then
  # In a hook of a Git with a copy.
  if [ "$gv_top" -ef "$GV_TOP" ] && [ -z "\${GIT_INDEX_FILE-}" ]; then
    export GIT_INDEX_FILE="$GV_INDEX"
    gv_index=$GV_INDEX
  fi
  [ "$gv_name" = add ] || exec "$gv_git" "$@"
fi

# Those among the files of this repository, by their names from its top folder on.
gv_inside=
for gv_one in ${closed.map(inShell).join(' ')}; do
  case $gv_one in "\${gv_top%/}"/*) gv_inside="$gv_inside\${gv_one#"\${gv_top%/}/"}
" ;; esac
done
[ -n "$gv_inside" ] || exec "$gv_git" "$@"
# Runs a Git for them. The first word is the index, if that is not the usual one.
gv_about() (
  [ -z "$1" ] || export GIT_INDEX_FILE="$1"
  shift
  set -f
  IFS='
'
  set -- "$@" --
  for gv_one in $gv_inside; do set -- "$@" ":(top,literal)$gv_one"; done
  unset IFS
  gv_ask "$@"
)
# Their names, by the letter that Git shows them with: H stands for one that it has, and S for one that it passes over.
gv_list() {
  gv_about "$2" ls-files -t -z 2>/dev/null | tr '\\0' '\\n' | LC_ALL=C sed -n "s/^$1 //p"
}
# Changes the entries that it reads in the copy.
gv_change() (
  export GIT_INDEX_FILE="$gv_copy"
  gv_ask update-index -z "$@"
)
gv_names=$(gv_list H '')

# Those that Git doesn't have, but would take now. All names are from the top folder of the repository on.
gv_out=
# Whether one of them is named in the call, and not only in a folder that is.
gv_named=
# Closed folders that are named in the call. They are empty here, so Git adds nothing of them and doesn't say so.
gv_shut=
# Whether there is a "--" in the call, or else a path.
gv_has_paths=
gv_find_out() {
  shift $(($# - gv_left))
  # The words of an alias come first.
  set -f
  case $gv_name in *' '*) set -- \${gv_name#* } "$@" ;; esac
  set +f
  gv_seen=--exclude-standard
  gv_all=
  gv_rest=
  gv_before=
  gv_save=
  gv_word=\${gv_name%% *}
  case $gv_word:\${1-} in
    stash: | stash:-* | add:*) ;;
    stash:push) shift ;;
    stash:save)
      gv_save=1
      shift
      ;;
    *) return ;;
  esac
  for gv_arg do
    shift
    if [ -n "$gv_before" ]; then
      gv_before=
      continue
    fi
    case $gv_rest$gv_word:$gv_arg in
      add:-- | stash:--) gv_rest=1 gv_has_paths=1 ;;
      add:--update) return ;;
      add:--all | add:--no-ignore-removal | stash:--include-untracked) gv_all=1 ;;
      add:--force) gv_seen= ;;
      stash:--all) gv_all=1 gv_seen= ;;
      # Nobody has to read that file here, so these are all that there are.
      add:--pathspec-from-file) gv_all=1 gv_before=1 ;;
      add:--pathspec-from-file=*) gv_all=1 ;;
      add:--chmod | stash:--message | stash:--pathspec-from-file | add:--unified | add:--inter-hunk-context | stash:--unified | stash:--inter-hunk-context) gv_before=1 ;;
      add:--* | stash:--*) ;;
      add:-?*)
        gv_flags=\${gv_arg%%U*}
        case $gv_flags in *u*) return ;; esac
        case $gv_flags in *A*) gv_all=1 ;; esac
        case $gv_flags in *f*) gv_seen= ;; esac
        [ "$gv_arg" != "\${gv_flags}U" ] || gv_before=1
        ;;
      stash:-?*)
        gv_flags=\${gv_arg%%[mU]*}
        case $gv_flags in *u*) gv_all=1 ;; esac
        case $gv_flags in *a*) gv_all=1 gv_seen= ;; esac
        case \${gv_arg#"$gv_flags"} in [mU]) gv_before=1 ;; esac
        ;;
      *)
        # The rest is a text then.
        if [ -n "$gv_save" ]; then
          set --
          break
        fi
        gv_has_paths=1
        set -- "$@" "$gv_arg"
        ;;
    esac
  done
  [ "$gv_word" != add ] || gv_shut=$(CDPATH= && cd "$gv_at" && for gv_arg do
    gv_arg=\${gv_arg%/}
    # A link is added as it is.
    [ -d "$gv_arg" ] && [ ! -L "$gv_arg" ] || continue
    # By the path, as all of them can be one empty folder here.
    case $gv_arg in
      */*) gv_one=$(cd "\${gv_arg%/*}/" && pwd -P) ;;
      *) gv_one=$(pwd -P) ;;
    esac
    gv_one=\${gv_one%/}/\${gv_arg##*/}
    gv_one=\${gv_one#"\${gv_top%/}/"}
    case "
$gv_names" in *"
$gv_one/"*) continue ;; esac
    case "
$gv_inside" in *"
$gv_one
"*) printf '%s\\n' "$gv_one" ;; esac
  done)
  # Without one of these, Git adds nothing that it doesn't have, or nothing at all.
  [ -n "$gv_all" ] || [ "$gv_word$gv_has_paths" = add1 ] || return
  gv_out=$(gv_about '' ls-files --others --full-name -z $gv_seen 2>/dev/null | tr '\\0' '\\n')
  [ -n "$gv_out" ] && [ $# -gt 0 ] || return
  gv_meant=$(gv_ask ls-files --others --full-name -z $gv_seen -- "$@" 2>/dev/null | tr '\\0' '\\n')
  gv_out=$(printf '%s\\n' "$gv_out" | while IFS= read -r gv_one; do
    case "
$gv_meant
" in *"
$gv_one
"*) printf '%s\\n' "$gv_one" ;; esac
  done)
  for gv_arg do
    case "
$gv_out
" in *"
\${gv_arg##*/}
"* | *"/\${gv_arg##*/}
"*) gv_named=1 ;; esac
  done
}
case \${gv_name%% *} in
  add | stash) gv_find_out "$@" ;;
  commit)
    # A hook that adds files has to find this one for it.
    gv_hook=$(gv_ask rev-parse --git-path hooks/pre-commit)
    case $gv_hook in /*) ;; *) gv_hook=$gv_at/$gv_hook ;; esac
    [ ! -x "$gv_hook" ] || gv_out=$(gv_about '' ls-files --others --exclude-standard 2>/dev/null)
    ;;
esac
# Says it, and makes it end as Git does for a file that is to be ignored.
gv_say_not_added() {
  printf 'Closed to commands, so Git does not add it: %s\\n' "$(printf '%s' "$1" | tr '\\n' ' ')" >&2
  [ -z "$gv_named$gv_shut" ] || [ "$gv_code" != 0 ] || gv_code=1
}
[ -z "$gv_for_hooks" ] || [ -n "$gv_out" ] || exec "$gv_git" "$@"
if [ -z "$gv_names$gv_out" ]; then
  [ -n "$gv_shut" ] || exec "$gv_git" "$@"
  "$gv_git" "$@"
  gv_code=$?
  gv_say_not_added "$gv_shut"
  exit "$gv_code"
fi
${next?.isAlone ? `if [ -n "$gv_writes" ] && [ -z "\${GV_FROM-}" ]; then
  # In the place where the other one has Git work. Git names its repository to what it starts, but what is named in the command stays.
  [ "$gv_dir$gv_tree" = "\${GIT_DIR-}\${GIT_WORK_TREE-}" ] || exec "$gv_git" "$@"
  export GV_FROM="$PWD" GV_FIRST="$gv_first"
  exec "$gv_git" -C "$gv_at" -c 'alias.goodvibes-with-index=!cd "$GV_FROM" && "$GV_FIRST/git"' goodvibes-with-index "$@"
fi
unset GV_FROM GV_FIRST
` : ''}
gv_passed=$(gv_list S '')
gv_lock=
if [ -n "$gv_writes" ]; then
  # While another Git has it, that is what this one says.
  (set -C && : > "$gv_index.lock") 2>/dev/null || exec "$gv_git" "$@"
  gv_lock=$gv_index.lock
fi
gv_own=
gv_end() {
  [ -z "$gv_own" ] || rm -rf "$gv_own"
  [ -z "$gv_lock" ] || rm -f "$gv_lock"
}
trap gv_end EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
gv_as_called() {
  gv_end
  exec "$gv_git" "$@"
}
${called?.tmp === undefined ? '' : `# The programs that start this can have taken the variable away, and /tmp is closed.
[ -n "\${TMPDIR-}" ] || export TMPDIR=${inShell(called.tmp)}
`}gv_own=$(mktemp -d "\${TMPDIR:-/tmp}/gv-git.XXXXXX") || gv_as_called "$@"
gv_copy=$gv_own/index
# What has another date than the index has to be looked at again, so it keeps its own. A new repository has none yet.
[ ! -e "$gv_index" ] || cp -p "$gv_index" "$gv_copy" || gv_as_called "$@"
# What the person has staged of them stays staged, and isn't put aside with the rest: Git would have to change the files for that.
gv_staged=
case \${gv_name%% *} in
  stash) gv_staged=$gv_own/staged ;;
  reset) case " $* " in *' --hard '* | *' --merge '* | *' --keep '*) gv_staged=$gv_own/staged ;; esac ;;
esac
if [ -n "$gv_staged" ] && ! gv_about "$gv_copy" diff-index --cached --quiet HEAD 2>/dev/null; then
  gv_about "$gv_copy" ls-files -s -z --full-name > "$gv_staged" && gv_about "$gv_copy" reset -q > /dev/null 2>&1 || gv_as_called "$@"
  gv_now=$(gv_list H "$gv_copy")
else
  gv_staged=
  gv_now=$gv_names
fi
[ -z "$gv_now" ] || printf '%s\\n' "$gv_now" | tr '\\n' '\\0' | gv_change --skip-worktree --stdin 2>/dev/null || gv_as_called "$@"
# Puts all in "gv_out" into the copy, or takes it out again with a 0.
gv_enter() (
  export GIT_INDEX_FILE="$gv_copy"
  gv_empty=$(gv_ask hash-object -t blob --stdin < /dev/null) &&
    printf '%s\\n' "$gv_out" | while IFS= read -r gv_one; do printf '%s %s\\t%s\\0' "$1" "$gv_empty" "$gv_one"; done |
    "$gv_git" -C "$gv_top" --git-dir="$gv_folder" --work-tree="$gv_top" update-index -z --index-info
)
gv_entered=
if [ -n "$gv_out" ]; then
  case \${gv_name%% *} in
    add)
      # Git doesn't look at a file with this mark either, and says nothing about sparse checkouts when it is named.
      gv_enter 100644 && printf '%s\\n' "$gv_out" | tr '\\n' '\\0' | (
        export GIT_INDEX_FILE="$gv_copy"
        "$gv_git" -C "$gv_top" --git-dir="$gv_folder" --work-tree="$gv_top" update-index -z --assume-unchanged --stdin
      ) || gv_as_called "$@"
      gv_entered=1
      ;;
    stash)
      if [ -n "$gv_save" ]; then
        # That way it takes no paths.
        gv_left=$(($# - gv_left))
        gv_text=
        for gv_arg do
          shift
          gv_left=$((gv_left - 1))
          if [ "$gv_left" -ge 0 ]; then
            set -- "$@" "$gv_arg"
          elif [ "$gv_left" = -1 ]; then
            set -- "$@" push
          else
            case $gv_text:$gv_arg in
              :-*) set -- "$@" "$gv_arg" ;;
              *) gv_text="\${gv_text:+$gv_text }$gv_arg" ;;
            esac
          fi
        done
        [ -z "$gv_text" ] || set -- "$@" -m "$gv_text"
      fi
      [ -n "$gv_has_paths" ] || set -- "$@" --
      gv_usual=$IFS
      IFS='
'
      set -f
      for gv_one in $gv_out; do set -- "$@" ":(top,exclude,literal)$gv_one"; done
      set +f
      IFS=$gv_usual
      ;;
  esac
fi
[ ! -e "$gv_copy" ] || cp -p "$gv_copy" "$gv_own/marked" || gv_as_called "$@"
${next === null ? `case $gv_name\${gv_out:+:} in
  add | add: | commit | pull | reset | rm | stash | stash:) ;;
  *)
    gv_hooks=$(gv_ask rev-parse --git-path hooks)
    case $gv_hooks in /*) ;; *) gv_hooks=$(cd "$gv_at" && pwd)/$gv_hooks ;; esac
    for gv_hook in "$gv_hooks"/*; do
      case $gv_hook in *.sample) continue ;; esac
      [ -f "$gv_hook" ] && [ -x "$gv_hook" ] || continue
      [ -d "$gv_own/hooks" ] || mkdir "$gv_own/hooks"
      cat > "$gv_own/hooks/\${gv_hook##*/}" <<'END'
#!/bin/sh
${FORGET_COPY}exec "$GV_HOOKS/\${0##*/}" "$@"
END
      chmod +x "$gv_own/hooks/\${gv_hook##*/}"
    done
    if [ -d "$gv_own/hooks" ]; then
      export GV_HOOKS="$gv_hooks"
      set -- -c "core.hooksPath=$gv_own/hooks" "$@"
    fi
    ;;
esac
` : ''}gv_run() {
  export GIT_INDEX_FILE="$gv_copy"
  if [ "$gv_name$gv_writes" = pull ]; then
    mkdir "$gv_own/programs" && ln -s "$gv_first/git" "$gv_own/programs/git" || exit
    export GV_PULL="$gv_first" GIT_EXEC_PATH="$gv_own/programs"
  else
    export GV_INDEX="$gv_copy" GV_TOP="$gv_top" GV_FIRST="$gv_first"
  fi
  # In a sparse checkout, Git takes such a mark away from a file that is there.
  exec "$gv_git" -c sparse.expectFilesOutsideOfPatterns=true -c advice.updateSparsePath=false "$@"
}
(gv_run "$@")
gv_code=$?
if [ -n "$gv_writes" ] && ! cmp -s "$gv_copy" "$gv_own/marked"; then
  # GoodVibes knows what is left with such a name. The lock can't be written to again in every sandbox.
  gv_new=\${gv_index%/*}/gv-index-closed-$$
  # A mark that was there before isn't from here.
  gv_list S "$gv_copy" | while IFS= read -r gv_one; do
    case "
$gv_passed
" in *"
$gv_one
"*) ;; *) printf '%s\\0' "$gv_one" ;; esac
  done > "$gv_own/names"
  {
    { [ ! -s "$gv_own/names" ] || gv_change --no-skip-worktree --stdin < "$gv_own/names"; } &&
      { [ -z "$gv_staged" ] || gv_change --index-info < "$gv_staged"; } &&
      { [ -z "$gv_entered" ] || gv_enter 0; } &&
      cp -p "$gv_copy" "$gv_new" && mv -f "$gv_new" "$gv_index"
  } || {
    rm -f "$gv_new"
    echo "fatal: unable to write $gv_index" >&2
    exit 128
  }
fi
case $gv_code:\${gv_name%% *} in
  0:* | *:commit | *:diff* | *:pull | *:status) ;;
  *) [ -z "$gv_names" ] || printf 'Closed to commands, so Git leaves it as it is here: %s\\n' "$(printf '%s' "$gv_names" | tr '\\n' ' ')" >&2 ;;
esac
case \${gv_name%% *}:$gv_out$gv_shut in
  add: | stash:) ;;
  add:*) gv_say_not_added "$gv_shut\${gv_shut:+\${gv_out:+ }}$gv_out" ;;
  stash:*)
    printf 'Closed to commands, so Git does not put it aside: %s\\n' "$(printf '%s' "$gv_out" | tr '\\n' ' ')" >&2
    [ -z "$gv_named" ] || [ "$gv_code" != 0 ] || gv_code=1
    ;;
esac
exit "$gv_code"
`;

/**
 * The folder with this `git`, which stays for later. Null when there is no such path (`closedForGit`), or it can't be written.
 * `called`: that a Git which is called by its full path starts this one, and the temporary folder for one without the variables of
 * the command, if that isn't `/tmp`.
 */
export function gitForClosedFiles(home: string, closed: readonly string[], next: NextGit | null, called: Called | null): string | null {
  if (closed.length === 0) return null;
  const text = script(closed, next, called);
  return keptFolder(home, `closed-${hashOf(text)}`, [['git', text, 0o700]]);
}
