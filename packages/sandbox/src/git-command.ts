import { accessSync, constants, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync, type Stats } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { BY_NAME, REPORTS, type GitPush, type GitReports } from './git-reports.ts';
import { GitSettingsCopy } from './git-settings.ts';
import { openFolder, type HeldFolder } from './held-folder.ts';
import { moveBetween } from './move-entry.ts';
import { isPathEqual } from './paths.ts';
import { openForOwner, OWNER } from './rights.ts';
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
 *
 * A Git that is called by its full path comes past all this. Where the text of the command names one, the shell gets a
 * function of that name. For any other, GoodVibes saves afterwards what it could not (see `git-reports.ts`). So that a
 * new branch isn't an error for it, which would leave it halfway, it is told not to have a branch follow another one on
 * its own in these repositories.
 */
export interface GitCommand {
  /** Comes first on `PATH`. */
  readonly folder: string;
  readonly readable: readonly string[];
  readonly writable: readonly string[];
  /** For every Git of the command. `GIT_CONFIG_GLOBAL` is always set, the others only where the command has none of its own. */
  readonly env: Readonly<Record<string, string>>;
  /** Where every Git says that it starts. */
  readonly socket?: string | undefined;
  /** What it has pushed. All of it is there once the command has ended. */
  readonly pushes: readonly GitPush[];
}

/** The text of a command for a shell, with a function for each Git that it names by its full path. */
export function withNamedGits(argv: readonly string[], { folder }: GitCommand): readonly string[] {
  const [shell = '', option = '', text = '', ...more] = argv;
  if (!/^(?:.*\/)?(?:ba)?sh$/.test(shell) || !/^-\w*c$/.test(option)) return argv;
  const named = [...new Set(text.match(/(?<![\w.~$}/-])(?:\/[\w.+-]+)+\/git(?![\w./-])/g) ?? [])].filter(isProgram);
  if (named.length === 0) return argv;
  // Only Bash can name one like that, and not while it follows the standard. On macOS it is what `sh` is.
  const functions = quoted(named.map((path) => `function ${path} { GV_GIT=${path} ${quoted(join(folder, 'git'))} "$@"; }`).join('; '));
  const start = `case \${BASH_VERSION+:$SHELLOPTS:} in '') ;; *:posix:*) set +o posix; eval ${functions}; set -o posix ;; *) eval ${functions} ;; esac; `;
  return [shell, option, start + text, ...more];
}

/** Where the `git` lies, beside the folders. */
export const GIT_COMMAND_FOLDER = 'bin';
/** Beside the `git`: the settings of the person, for a Git that is not called through it. */
const SETTINGS = 'settings';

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
unset GIT_COMMON_DIR GIT_TRACE2_PARENT_NAME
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
  /** Whether everything that Git has made in it is in the real folder. */
  isSaved = false;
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
    const real = openFolder(this.real);
    let names: readonly string[];
    try {
      if (!real.has('worktrees')) {
        // A new worktree notes where its own folder is, so that has to be the real one from the start.
        real.folder('worktrees', 'make').close();
        this.hasMadeWorktrees = true;
      }
      names = real.names().filter((name) => name !== 'config' && name !== 'hooks' && !name.endsWith('.lock'));
    } finally {
      real.close();
    }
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

  /**
   * Once the command has ended: moves what Git has made beside the links to the real folder. Each thing goes as it is, with
   * one step, so that something the command has left running can't make it go anywhere else. What it has set is saved by
   * `settings`.
   */
  finish(): readonly string[] {
    openForOwner(this.folder, OWNER);
    const own = openFolder(this.folder);
    try {
      const made = own.names().flatMap((name) => {
        const st = lstatOrNull(join(this.folder, name));
        return name !== 'config' && !name.endsWith('.lock') && (st?.isFile() || st?.isDirectory()) ? [[name, st] as const] : [];
      });
      // The history is complete now, so the list of where it was cut off is gone.
      const isComplete = own.has('packed-refs') && !own.has('shallow') && lstatOrNull(join(this.real, 'shallow'))?.isFile() === true;
      this.isSaved = true;
      return made.length > 0 || isComplete || this.hasMadeWorktrees ? this.save(own, made, isComplete) : [];
    } finally {
      own.close();
    }
  }

  private save(own: HeldFolder, made: readonly (readonly [name: string, st: Stats])[], isComplete: boolean): readonly string[] {
    const notes: string[] = [];
    let real: HeldFolder | undefined;
    let problem: unknown;
    try {
      real = openFolder(this.real);
      if (isComplete) real.remove('shallow');
    } catch (err) {
      problem = err;
    }
    try {
      for (const [name, st] of made) {
        const place = join(this.real, name);
        if (this.never.some((one) => isPathEqual(one, name))) {
          notes.push(`${place} is protected and was not saved.`);
          continue;
        }
        try {
          if (!real) throw problem;
          if (!real.has(name)) moveBetween(own, name, real, st);
        } catch (err) {
          this.isSaved = false;
          notes.push(`${place} could not be written (${err instanceof Error ? err.message : String(err)}). It is kept in ${join(this.folder, name)}, and moved at the next start of GoodVibes.`);
        }
      }
      if (this.hasMadeWorktrees) real?.removeEmpty('worktrees');
    } catch {
      // There is a worktree now.
    } finally {
      real?.close();
    }
    return notes;
  }

  /** The ones of these copies that a command of a GoodVibes that is no longer running had. */
  static leftIn(copies: readonly GitSettingsCopy[]): readonly GitFolderCopy[] {
    return copies.flatMap((copy) => {
      try {
        return [new GitFolderCopy(copy, dirname(copy.file), readFileSync(`${copy.folder}.never`, 'utf8').split('\n'))];
      } catch {
        // It was shown the settings alone.
        return [];
      }
    });
  }
}

/**
 * The `git` that stands before the real one. It starts no other program, except for one more process where it has to know
 * the real path of the folder it is in.
 */
function gitScript(own: string, dir: string, copies: readonly GitFolderCopy[], gitSettings: string, vars: Readonly<Record<string, string>>): string {
  const uses = copies.map(({ real, folder, hooks, hasHooksElsewhere }) => `gv_use ${quoted(real)} ${quoted(folder)} ${hasHooksElsewhere ? quoted(hooks) : "''"}`);
  return `#!/bin/sh
# Git, for a command of GoodVibes: the settings of its repositories are protected, and which remote branch belongs to a
# branch is saved by way of a copy. Everything else about Git is as always.
[ "\${GIT_CONFIG_GLOBAL-}" != ${quoted(join(own, SETTINGS))} ] || export GIT_CONFIG_GLOBAL=${quoted(gitSettings)}
gv_rest=$PATH:
gv_git=\${GV_GIT-}
unset GV_GIT
while [ -z "$gv_git" ] && [ -n "$gv_rest" ]; do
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
  # These start no hook that could call another Git, so nothing has to be known about them.
  status | log | show | diff | rev-parse | rev-list | config | branch | for-each-ref | ls-files | ls-tree | cat-file | describe | remote | tag | add | blame | \\
  grep | show-ref | symbolic-ref | merge-base | name-rev | reflog | check-ignore | diff-index | diff-tree | diff-files | hash-object | shortlog | var | version)
    gv_waits=
    # Unless they have to wait for what another one could not save.
    for gv_report in ${quoted(join(dir, REPORTS))}/*; do
      [ ! -e "$gv_report" ] || gv_waits=1
      break
    done
    if [ -z "$gv_waits" ]; then
${Object.entries(vars).map(([name, value]) => `      [ "\${${name}-}" != ${quoted(value)} ] || unset ${name}`).join('\n')}
    fi
    ;;
esac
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
    if [ -e "$gv_top/.git/HEAD" ] || [ -h "$gv_top/.git/HEAD" ]; then
      # Git passes over one that has no more than that, but not with GIT_COMMON_DIR.
      [ -d "$gv_top/.git/objects" ] || exec "$gv_git" "$@"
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
  export GIT_COMMON_DIR="$2" GIT_TRACE2_PARENT_NAME=${BY_NAME}
  [ -n "$3" ] || return 0
  gv_count=\${GIT_CONFIG_COUNT:-0}
  export "GIT_CONFIG_KEY_$gv_count=core.hooksPath" "GIT_CONFIG_VALUE_$gv_count=$3" GIT_CONFIG_COUNT=$((gv_count + 1))
}
${uses.join('\n')}
exec "$gv_git" "$@"
`;
}

/** Stands for `*` and the like in a condition of Git's settings, and for the quotes around it. */
const inCondition = (path: string): string => `"gitdir:${path.replace(/[*?[\\]/g, '\\$&').replace(/[\\"]/g, '\\$&')}`;

/** Writes the `git` for these repositories into `dir`. `gitSettings` are the settings of the person for the command. */
export function writeGitCommand(dir: string, copies: readonly GitFolderCopy[], reports: GitReports, gitSettings: string): GitCommand {
  const folder = join(dir, GIT_COMMAND_FOLDER);
  mkdirSync(folder, { mode: 0o700 });
  const { env, writable, socket } = reports.begin();
  writeFileSync(join(folder, 'git'), gitScript(folder, dir, copies, gitSettings, env), { mode: 0o700 });
  writeFileSync(join(folder, 'alone'), '[branch]\n\tautoSetupMerge = false\n', { mode: 0o600 });
  writeFileSync(join(folder, SETTINGS), [
    `[include]\n\tpath = "${gitSettings.replace(/[\\"]/g, '\\$&')}"\n`,
    ...copies.flatMap(({ real }) => [`[includeIf ${inCondition(real)}"]\n\tpath = alone\n`, `[includeIf ${inCondition(real)}/"]\n\tpath = alone\n`]),
  ].join(''), { mode: 0o600 });
  return {
    folder,
    readable: [folder, ...copies.map(({ hooks }) => hooks).filter((hooks) => existsSync(hooks))],
    writable: [...copies.map((copy) => copy.folder), ...writable],
    env: { ...env, GIT_CONFIG_GLOBAL: join(folder, SETTINGS) },
    socket,
    pushes: reports.pushes,
  };
}
