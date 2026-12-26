import { accessSync, constants, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { GitSettingsCopy } from './git-settings.ts';
import { coreSetting } from './worktree-git.ts';

/**
 * Git for a command on macOS, where nothing can be mounted in the place of a repository's settings, and nobody can do for
 * the command what it isn't allowed to. The same goes for Landlock on a computer where its helper doesn't run.
 *
 * The settings are closed there, and Git saves which remote branch belongs to a branch in no other place than the folder
 * a repository has its settings in. So for each repository there is a second one of these folders: links to everything in
 * the real one, and the copy of the settings that `GitSettingsCopy` saves from. A small `git` stands before the real one
 * on `PATH` and names that folder in `GIT_COMMON_DIR`, but only where Git reads or saves what belongs to a branch, and
 * only for these repositories: Git takes the variable for whatever repository it works in, so what it starts itself must
 * not get it. That is why hooks are called without it too.
 */
export interface GitCommand {
  /** Comes first on `PATH`. */
  readonly folder: string;
  readonly readable: readonly string[];
  readonly writable: readonly string[];
}

/** Where the `git` lies, beside the folders. */
export const GIT_COMMAND_FOLDER = 'bin';

/** What Git may make anew in the folder, or put something else in the place of. It follows a link for that. */
const MAY_COME = ['packed-refs', 'shallow', 'gc.pid'];

const quoted = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

const lstatOrNull = (path: string) => lstatSync(path, { throwIfNoEntry: false }) ?? null;

const isProgram = (path: string): boolean => {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

/** Calls the repository's own hook as Git would without us. `isElsewhere`: Git was told to look here for it. */
const hookScript = (hook: string, isElsewhere: boolean): string => `#!/bin/sh
unset GIT_COMMON_DIR
${isElsewhere ? 'GIT_CONFIG_COUNT=$((GIT_CONFIG_COUNT - 1))\n[ "$GIT_CONFIG_COUNT" -gt 0 ] || unset GIT_CONFIG_COUNT\n' : ''}[ -x ${quoted(hook)} ] || exit 0
exec ${quoted(hook)} "$@"
`;

/** The second folder of one repository. */
export class GitFolderCopy {
  readonly folder: string;
  /** The hooks lie beside it, where the command can't write. */
  readonly hooks: string;
  /** Whether there are hooks in another folder, which the settings name. */
  hasHooksElsewhere = false;
  private hasMadeWorktrees = false;

  /** `never`: names in the real folder that a command must not make or change. */
  constructor(readonly settings: GitSettingsCopy, readonly real: string, private readonly never: readonly string[]) {
    this.folder = settings.folder;
    this.hooks = `${this.folder}.hooks`;
  }

  /** `top` is a folder of the repository's own files: its hooks can lie there. */
  begin(top: string): boolean {
    if (!this.settings.prepare()) return false;
    writeFileSync(`${this.folder}.never`, this.never.join('\n'), { mode: 0o600 });
    const worktrees = join(this.real, 'worktrees');
    if (!existsSync(worktrees)) {
      // A new worktree notes where its own folder is, so that has to be the real one from the start.
      mkdirSync(worktrees);
      this.hasMadeWorktrees = true;
    }
    const names = readdirSync(this.real).filter((name) => name !== 'config' && name !== 'hooks' && !name.endsWith('.lock'));
    for (const name of new Set([...names, ...MAY_COME])) symlinkSync(join(this.real, name), join(this.folder, name));
    symlinkSync(this.writeHooks(top) ? this.hooks : join(this.real, 'hooks'), join(this.folder, 'hooks'));
    return true;
  }

  private writeHooks(top: string): boolean {
    const elsewhere = coreSetting(this.real, 'hookspath');
    const from = elsewhere ? elsewhere.replace(/^~(?=\/)/, process.env['HOME'] ?? '~') : join(this.real, 'hooks');
    let names: string[] = [];
    try {
      names = readdirSync(resolve(top, from)).filter((name) => !name.endsWith('.sample') && isProgram(resolve(top, from, name)));
    } catch {
      // There are none.
    }
    if (names.length === 0) return false;
    this.hasHooksElsewhere = Boolean(elsewhere);
    mkdirSync(this.hooks, { mode: 0o700 });
    for (const name of names) {
      // Git runs a hook in the top folder of the worktree, whichever that is.
      const hook = join(isAbsolute(from) ? from : `./${from}`, name);
      writeFileSync(join(this.hooks, name), hookScript(isAbsolute(from) ? hook : `./${hook}`, this.hasHooksElsewhere), { mode: 0o700 });
    }
    return true;
  }

  /** Once the command has ended. What it has set is saved by `settings`. */
  finish(): readonly string[] {
    const notes = carryOver(this.folder, this.real, this.never);
    if (this.hasMadeWorktrees) {
      try {
        rmdirSync(join(this.real, 'worktrees'));
      } catch {
        // There is one now.
      }
    }
    return notes;
  }

  /** Before `GitSettingsCopy.finishAbandoned`, which removes the folders. */
  static carryOverAbandoned(dir: string): readonly string[] {
    return readdirSync(dir).flatMap((name) => {
      const [, folder] = /^(git-\d+)\.never$/.exec(name) ?? [];
      if (!folder) return [];
      try {
        const settings = readFileSync(join(dir, `${folder}.of`), 'utf8');
        return carryOver(join(dir, folder), resolve(settings, '..'), readFileSync(join(dir, name), 'utf8').split('\n'));
      } catch {
        return [];
      }
    });
  }
}

/**
 * Moves what Git has made beside the links to the real folder. Each thing goes as it is, with one step: something the
 * command has left running can't make it go anywhere else, because it can't take that folder away.
 */
function carryOver(folder: string, real: string, never: readonly string[]): readonly string[] {
  const notes: string[] = [];
  let names: string[] = [];
  try {
    names = readdirSync(folder);
  } catch {
    return [];
  }
  // The history is complete now, so the list of where it was cut off is gone.
  if (names.includes('packed-refs') && !names.includes('shallow') && lstatOrNull(join(real, 'shallow'))?.isFile()) rmSync(join(real, 'shallow'), { force: true });
  for (const name of names) {
    const path = join(folder, name);
    if (name === 'config' || name.endsWith('.lock') || lstatOrNull(path)?.isSymbolicLink() !== false) continue;
    const place = join(real, name);
    if (never.includes(name)) {
      notes.push(`${place} is protected and was not saved.`);
      continue;
    }
    if (lstatOrNull(place)) continue;
    try {
      renameSync(path, place);
    } catch (err) {
      notes.push(`${place} could not be written (${err instanceof Error ? err.message : String(err)}).`);
    }
  }
  return notes;
}

/**
 * The `git` that stands before the real one. It starts no other program, except for one more process where it has to know
 * the real path of the folder it is in.
 */
function gitScript(own: string, dir: string, copies: readonly GitFolderCopy[]): string {
  const uses = copies.map(({ real, folder, hooks, hasHooksElsewhere }) => `gv_use ${quoted(real)} ${quoted(folder)} ${hasHooksElsewhere ? quoted(hooks) : "''"}`);
  return `#!/bin/sh
# Git, for a command of GoodVibes: the settings of its repositories are protected, and which remote branch belongs to a
# branch is saved by way of a copy. Everything else about Git is as always.
gv_rest=$PATH:
gv_git=
while [ -n "$gv_rest" ]; do
  gv_git=\${gv_rest%%:*}/git
  gv_rest=\${gv_rest#*:}
  [ "$gv_git" != ${quoted(join(own, 'git'))} ] && [ -f "$gv_git" ] && [ -x "$gv_git" ] && break
  gv_git=
done
if [ -z "$gv_git" ]; then
  echo 'git: not found' >&2
  exit 127
fi
case \${GIT_COMMON_DIR-} in
  ${quoted(`${dir}/git-`)}*) unset GIT_COMMON_DIR ;;
  ?*) exec "$gv_git" "$@" ;;
esac

gv_at=.
gv_dir=\${GIT_DIR-}
gv_name=
gv_before=
gv_left=$#
for gv_arg do
  gv_left=$((gv_left - 1))
  case $gv_before in
    -C)
      case $gv_arg in
        /*) gv_at=$gv_arg ;;
        ?*) gv_at=$gv_at/$gv_arg ;;
      esac
      ;;
    --git-dir) gv_dir=$gv_arg ;;
  esac
  if [ -n "$gv_before" ]; then
    gv_before=
    continue
  fi
  case $gv_arg in
    -C | -c | --git-dir | --work-tree | --namespace | --config-env | --attr-source | --super-prefix) gv_before=$gv_arg ;;
    --git-dir=*) gv_dir=\${gv_arg#*=} ;;
    -*) ;;
    *)
      gv_name=$gv_arg
      break
      ;;
  esac
done
case $gv_name in
  push | fetch | pull | branch | switch | checkout | status | log | show | diff | merge | cherry | rev-list | for-each-ref) ;;
  rev-parse) case " $* " in *' --git-common-dir '* | *' --git-path'*) exec "$gv_git" "$@" ;; esac ;;
  config) case "$*" in *branch.*) ;; *) exec "$gv_git" "$@" ;; esac ;;
  worktree) case " $* " in *' add '*) ;; *) exec "$gv_git" "$@" ;; esac ;;
  rebase) [ "$gv_left" -eq 0 ] || exec "$gv_git" "$@" ;;
  *) exec "$gv_git" "$@" ;;
esac

if [ -n "$gv_dir" ]; then
  case $gv_dir in
    /*) gv_own=$gv_dir ;;
    *) gv_own=$gv_at/$gv_dir ;;
  esac
else
  gv_top=$(CDPATH= cd -P -- "$gv_at" 2>/dev/null && pwd -P) || exec "$gv_git" "$@"
  while :; do
    if [ -d "$gv_top/.git" ]; then
      gv_own=$gv_top/.git
      break
    fi
    if [ -f "$gv_top/.git" ]; then
      IFS= read -r gv_own < "$gv_top/.git"
      gv_own=\${gv_own#gitdir: }
      case $gv_own in
        /*) ;;
        *) gv_own=$gv_top/$gv_own ;;
      esac
      break
    fi
    if [ -f "$gv_top/HEAD" ] && { [ -d "$gv_top/objects" ] || [ -f "$gv_top/commondir" ]; }; then
      gv_own=$gv_top
      break
    fi
    case $gv_top in
      '' | /) exec "$gv_git" "$@" ;;
    esac
    gv_top=\${gv_top%/*}
  done
fi
gv_common=$gv_own
if [ -f "$gv_own/commondir" ]; then
  IFS= read -r gv_common < "$gv_own/commondir"
  case $gv_common in
    /*) ;;
    *) gv_common=$gv_own/$gv_common ;;
  esac
fi

gv_use() {
  [ "$gv_common" -ef "$1" ] || return 0
  export GIT_COMMON_DIR="$2"
  [ -n "$3" ] || return 0
  gv_count=\${GIT_CONFIG_COUNT:-0}
  export "GIT_CONFIG_KEY_$gv_count=core.hooksPath" "GIT_CONFIG_VALUE_$gv_count=$3" GIT_CONFIG_COUNT=$((gv_count + 1))
}
${uses.join('\n')}
exec "$gv_git" "$@"
`;
}

/** Writes the `git` for these repositories into `dir`. */
export function writeGitCommand(dir: string, copies: readonly GitFolderCopy[]): GitCommand {
  const folder = join(dir, GIT_COMMAND_FOLDER);
  mkdirSync(folder, { mode: 0o700 });
  writeFileSync(join(folder, 'git'), gitScript(folder, dir, copies), { mode: 0o700 });
  return {
    folder,
    readable: [folder, ...copies.map(({ hooks }) => hooks).filter((hooks) => existsSync(hooks))],
    writable: copies.map((copy) => copy.folder),
  };
}
