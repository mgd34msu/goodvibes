import { dirname, join, relative } from 'node:path';
import { FIND_COMMAND, FORGET_COPY } from './git-config-discovery.ts';
import { hashOf, keptFolder } from './git-identity.ts';

/*
 * A project can have a file in Git that is closed to commands, such as the one that KUBECONFIG names. Git would have to read it as
 * soon as it doesn't look like the one it knows, and in some sandboxes there isn't even a file in its place. So `git commit -a`,
 * `git stash` and others would end with an error, for all the other files as well. A `git` that comes before the real one has it
 * pass over such files instead, as if nothing had changed there: it gives it a copy of the index in which they are marked with what
 * Git has for that (`skip-worktree`), and takes the marks away again before it puts the copy in the place of the index. The index of
 * the person is locked meanwhile, as Git does it, and never has such a mark: their own Git must not pass over the file.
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

/** Which of these paths lie among the files of a repository: for each top folder of one, their names in it. */
export function closedAmongFiles(closed: Iterable<string>, isThere: (path: string) => boolean): ReadonlyMap<string, readonly string[]> {
  const tops = new Map<string, string | null>();
  const topOf = (folder: string): string | null => {
    const known = tops.get(folder);
    if (known !== undefined) return known;
    const above = dirname(folder);
    const top = isThere(join(folder, '.git')) ? folder : above === folder ? null : topOf(above);
    tops.set(folder, top);
    return top;
  };
  const found = new Map<string, Set<string>>();
  for (const path of closed) {
    const top = topOf(dirname(path));
    if (top === null) continue;
    const name = relative(top, path);
    if (name === '.git' || name.startsWith('.git/') || !isThere(path)) continue;
    found.set(top, (found.get(top) ?? new Set()).add(name));
  }
  return new Map([...found].map(([top, names]) => [top, [...names].sort()]));
}

/**
 * Another `git` of GoodVibes, which this one starts instead of the real one. `isAlone`: for a command that can make nothing in the
 * folder of a repository. Only where that one has Git work is there an index that can be replaced.
 */
export interface NextGit { readonly folder: string; readonly isAlone: boolean }

interface Called { readonly tmp?: string | undefined }

const script = (closed: ReadonlyMap<string, readonly string[]>, next: NextGit | null, called: Called | null): string => `#!/bin/sh
# Git, for a command of GoodVibes. Files in Git that are closed to commands stay as they are, as if nothing had changed there.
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
# The index is another one already.
[ -z "\${GIT_INDEX_FILE-}" ] || exec "$gv_git" "$@"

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

if [ -z "\${GV_INDEX-}" ]; then
  case $gv_name in
    '' | ${PASSES.join(' | ')}) exec "$gv_git" "$@" ;;
    ${READS} | ${WRITES}) ;;
    *) gv_name=$(gv_ask config --get "alias.$gv_name" 2>/dev/null) ;;
  esac
  gv_writes=1
  case \${gv_name%% *} in
    ${READS}) gv_writes= ;;
    commit)
      case $gv_name in
        *' '*) ;;
        *) gv_takes_files "$@" || exec "$gv_git" "$@" ;;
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

gv_where=$(gv_ask rev-parse --show-toplevel --git-path index 2>/dev/null) || exec "$gv_git" "$@"
gv_top=\${gv_where%%
*}
gv_index=\${gv_where#*
}
case $gv_index in /*) ;; *) gv_index=$gv_at/$gv_index ;; esac
if [ -n "\${GV_INDEX-}" ]; then
  # In a hook of a Git with a copy.
  [ ! "$gv_top" -ef "$GV_TOP" ] || export GIT_INDEX_FILE="$GV_INDEX"
  exec "$gv_git" "$@"
fi

# Runs a Git for those in this repository. The first word is the index, if that is not the usual one.
gv_about() (
  [ -z "$1" ] || export GIT_INDEX_FILE="$1"
  shift
${[...closed].map(([top, names], i) => `  ${i === 0 ? 'if' : 'elif'} [ "$gv_top" -ef ${inShell(top)} ]; then
    set -- "$@" -- ${names.map((name) => inShell(`:(top,literal)${name}`)).join(' ')}`).join('\n')}
  else
    exit
  fi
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
[ -n "$gv_names" ] || exec "$gv_git" "$@"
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
# What has another date than the index has to be looked at again, so it keeps its own.
cp -p "$gv_index" "$gv_copy" || gv_as_called "$@"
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
cp -p "$gv_copy" "$gv_own/marked" || gv_as_called "$@"
${next === null ? `case $gv_name in
  add | commit | pull | reset | rm | stash) ;;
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
      cp -p "$gv_copy" "$gv_new" && mv -f "$gv_new" "$gv_index"
  } || {
    rm -f "$gv_new"
    echo "fatal: unable to write $gv_index" >&2
    exit 128
  }
fi
case $gv_code:\${gv_name%% *} in
  0:* | *:commit | *:diff* | *:pull | *:status) ;;
  *) printf 'Closed to commands, so Git leaves it as it is here: %s\\n' "$(printf '%s' "$gv_names" | tr '\\n' ' ')" >&2 ;;
esac
exit "$gv_code"
`;

/**
 * The folder with this `git`, which stays for later. Null when there is no such file, or it can't be written. `called`: that a Git
 * which is called by its full path starts this one, and the temporary folder for one without the variables of the command, if
 * that isn't `/tmp`.
 */
export function gitForClosedFiles(home: string, closed: ReadonlyMap<string, readonly string[]>, next: NextGit | null, called: Called | null): string | null {
  if (closed.size === 0) return null;
  const text = script(closed, next, called);
  return keptFolder(home, `closed-${hashOf(text)}`, [['git', text, 0o700]]);
}
