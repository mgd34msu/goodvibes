import { accessSync, constants, existsSync, readdirSync, utimesSync, type Stats } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { closedGitSettings, hashOf, inBytes, keptIn, quoted, systemHooksPath } from './git-identity.ts';
import { lastingGitFolder } from './lasting-git.ts';
import { folderWith } from './sandbox-support-folders.ts';
import { hasSeparateSettings, hooksPathOf, isUnchanged, settledStats, type Submodule } from './worktree-git.ts';

/**
 * The person's own settings for Git are closed to commands, and Git ends when it can't read a file with settings. So a command
 * is told others by a variable. A program such as pre-commit or tox starts Git without that variable. Where nothing can stand
 * in the place of a closed file, which is on macOS and with Landlock alone, a script that is called instead of Git sets it again.
 */

/** For the hooks of a Git that GoodVibes starts itself: the folder with a `git` that has to come first for them as well. */
export const GIT_FOLDER_VARIABLE = 'GV_GIT_FOLDER';

/** Settings for a Git that can call hooks. */
export const WITH_HOOKS = 'with-hooks';

type OwnFile = readonly [path: string, content: string | Uint8Array, mode?: number];

export const inShell = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

/**
 * Lines for such a script. `settings` are the ones for the command, and `open` those of the person's files that it can read.
 * Nothing if there is none that it can't.
 */
export function findSettings(settings: string, open: ReadonlySet<string>, home = process.env['HOME']?.trim() || homedir()): string {
  const closed = [...closedGitSettings(home)].filter((file) => existsSync(file) && !open.has(file));
  return closed.length === 0 ? '' : `if [ -z "\${GIT_CONFIG_GLOBAL+set}" ]; then
  # It was started without the variables of the command. The person's own files are closed, and Git ends when it can't read one.
  for gv_file in "\${XDG_CONFIG_HOME:-\${HOME-}/.config}/git/config" "\${HOME-}/.gitconfig"; do
    case $gv_file in
      # macOS doesn't even let the command see that they are there.
      ${closed.map(inShell).join(' | ')}) ;;
      *) [ -e "$gv_file" ] || continue ;;
    esac
    { true < "$gv_file"; } 2>/dev/null || export GIT_CONFIG_GLOBAL=${inShell(settings)}
  done
fi
`;
}

/** Puts a folder first on `PATH`. Git puts its own one there, with a `git` that knows nothing about this. */
export const putFirst = (folder: string): string => `case $PATH in ${inShell(folder)}:*) ;; *) PATH=${inShell(folder)}:$PATH ;; esac\n`;

/**
 * For the hooks of a Git that works with a copy of the index (`git-closed-files.ts`). Git tells the hooks of a commit itself which index
 * they are for, and they know that it is not the one of other repositories. For any other hook, the `git` that is put first here
 * gives the copy to the Gits of that repository alone. In the hooks of a commit it sees to what they add.
 */
export const FORGET_COPY = `if [ -n "\${GV_INDEX-}" ]; then
  [ "\${GIT_INDEX_FILE-}" != "$GV_INDEX" ] || unset GIT_INDEX_FILE
  PATH=$GV_FIRST:$PATH
fi
`;

/**
 * Stands before Git LFS in the folder `own`, beside such a `git`, and puts that one first again: Git LFS calls Git without its
 * variables now and then. Nothing where there is no Git LFS.
 */
export const lfsThatFindsGit = (own: string): readonly OwnFile[] => (Bun.which('git-lfs') === null ? [] : [['git-lfs', `#!/bin/sh
# Git LFS, for a command of GoodVibes.
${putFirst(own)}gv_rest=$PATH:
while [ -n "$gv_rest" ]; do
  gv_lfs=\${gv_rest%%:*}/git-lfs
  gv_rest=\${gv_rest#*:}
  [ "$gv_lfs" = ${inShell(join(own, 'git-lfs'))} ] || [ ! -f "$gv_lfs" ] || [ ! -x "$gv_lfs" ] || exec "$gv_lfs" "$@"
done
echo 'git-lfs: not found' >&2
exit 127
`, 0o700]]);

/** Lines that find out what a Git was called for: its command in `gv_name`, and in `gv_left` how many words follow that. */
export const FIND_COMMAND = `gv_at=.
gv_dir=\${GIT_DIR-}
gv_tree=\${GIT_WORK_TREE-}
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
    --work-tree) gv_tree=$gv_arg ;;
  esac
  if [ -n "$gv_before" ]; then
    gv_before=
    continue
  fi
  case $gv_arg in
    -C | -c | --git-dir | --work-tree | --namespace | --config-env | --attr-source | --super-prefix) gv_before=$gv_arg ;;
    --git-dir=*) gv_dir=\${gv_arg#*=} ;;
    --work-tree=*) gv_tree=\${gv_arg#*=} ;;
    -*) ;;
    *)
      gv_name=$gv_arg
      break
      ;;
  esac
done
`;

/** Takes back what `gv_tell` has told a Git, for what that one has started. */
export const TAKE_BACK = `if [ -n "\${GV_TOLD-}" ]; then
  GIT_CONFIG_COUNT=$((GIT_CONFIG_COUNT - GV_TOLD))
  [ "$GIT_CONFIG_COUNT" -gt 0 ] || unset GIT_CONFIG_COUNT
  unset GV_TOLD
fi
`;

/**
 * `gv_tell` tells Git a setting that wins over the ones of the repository. `gv_says` is about where the hooks are: whether the
 * repository `$1` still says `$3`, and the command nothing else. If its settings are newer than the file `$2`, or each worktree
 * can say something else (`$4`), Git is asked.
 */
export const TELL = `gv_tell() {
  gv_count=\${GIT_CONFIG_COUNT:-0}
  export "GIT_CONFIG_KEY_$gv_count=$1" "GIT_CONFIG_VALUE_$gv_count=$2" GIT_CONFIG_COUNT=$((gv_count + 1)) GV_TOLD=$((\${GV_TOLD:-0} + 1))
}
gv_says() {
  case \${GIT_CONFIG_COUNT-} in *[!0-9]*) return 1 ;; esac
  gv_i=0
  while [ "$gv_i" -lt "\${GIT_CONFIG_COUNT:-0}" ]; do
    eval "gv_key=\\\${GIT_CONFIG_KEY_$gv_i-}"
    case $gv_key in [Cc][Oo][Rr][Ee].[Hh][Oo][Oo][Kk][Ss][Pp][Aa][Tt][Hh]) return 1 ;; esac
    gv_i=$((gv_i + 1))
  done
  [ -n "$4" ] || [ "$1/config" -nt "$2" ] || return 0
  gv_said=$(
    unset GIT_TRACE2 GIT_TRACE2_PERF GIT_TRACE2_EVENT
    ${TAKE_BACK.trimEnd().replaceAll('\n', '\n    ')}
    "$gv_git" -C "$gv_at" \${gv_dir:+"--git-dir=$gv_dir"} config --get core.hooksPath 2>/dev/null
  )
  [ "$gv_said" = "$3" ]
}
`;

/** A repository by its Git folder, and a folder with its files. */
export interface Repository {
  readonly real: string;
  readonly top: string;
}

/** The hooks that Git would run in there. */
function hooksIn(folder: string): readonly string[] {
  try {
    return readdirSync(folder).filter((name) => {
      if (name.endsWith('.sample')) return false;
      try {
        accessSync(join(folder, name), constants.X_OK);
        return true;
      } catch {
        return false;
      }
    });
  } catch {
    return [];
  }
}

/**
 * Where a repository has its hooks: as it says itself (`named`), or as the settings of the computer do. `isApart`: each of its
 * worktrees can say something else. Null if it can't be known.
 */
function hooksOf({ real, top }: Repository): { readonly named: string | null; readonly folder: string; readonly names: readonly string[]; readonly isApart: boolean } | null {
  try {
    const [named, isApart] = [hooksPathOf(real, top), hasSeparateSettings(real)];
    const path = named ?? systemHooksPath() ?? join(real, 'hooks');
    if (/^(?:~[^/]|%\()/.test(path)) return null;
    const folder = path.replace(/^~(?=\/|$)/, process.env['HOME']?.trim() || homedir());
    return { named, folder, names: hooksIn(resolve(top, folder)), isApart };
  } catch {
    // There is no repository.
    return null;
  }
}

/** For each submodule in which there were no hooks: what was known about that folder then. */
const without = new WeakMap<Submodule, Stats>();

/** Those submodules in which Git runs hooks. A repository can have thousands, so one without any isn't read again as long as nothing has changed there. */
export function withHooks(submodules: readonly Submodule[]): readonly Submodule[] {
  if (submodules.length === 0 || systemHooksPath() !== null) return submodules;
  return submodules.filter((git) => {
    const hooks = `${git.path}/hooks`;
    try {
      const [now, then] = [settledStats(hooks), without.get(git)];
      if (now && then && isUnchanged(now, then)) return false;
      if (hooksPathOf(git.path, git.top) !== null || !readdirSync(hooks).every((name) => name.endsWith('.sample'))) return true;
      if (now && !hasSeparateSettings(git.path)) without.set(git, now);
      return false;
    } catch {
      return true;
    }
  });
}

export interface HooksThatFindGit {
  /** They belong into the folder of the `git`. */
  readonly files: readonly OwnFile[];
  /** Lines for the beginning of that `git`: what a Git before it was told isn't for this one. */
  readonly first: string;
  /** Lines for later on, once it is known what it does (`FIND_COMMAND`), and which Git is the real one (`gv_git`). They need `TELL`. */
  readonly lines: string;
  /** To call when the files are there. */
  readonly date: () => void;
}

/**
 * Has the hooks of these repositories find the `git` in the folder `own` first as well: Git calls them by way of a script.
 * A repository that says itself where its hooks are, as husky has it do, wins over the settings of the person. So Git is told
 * those scripts by its variables there.
 */
export function hooksFindGit(own: string, settings: string, repositories: readonly Repository[]): HooksThatFindGit {
  // Shells can go by whole seconds.
  const began = Math.floor(Date.now() / 1000) - 1;
  // Those that go by the settings of the computer have the same hooks.
  const scriptsFor = new Map<string, string>();
  const all = repositories.flatMap(({ real, top }, i) => {
    const hooks = hooksOf({ real, top });
    if (hooks === null || hooks.names.length === 0) return [];
    const scripts = (hooks.folder.startsWith('/') ? scriptsFor.get(hooks.folder) : undefined) ?? `hooks-${i}`;
    const isFirst = scripts === `hooks-${i}`;
    if (isFirst) scriptsFor.set(hooks.folder, scripts);
    return [{ real, ...hooks, scripts, isFirst }];
  });
  if (all.length === 0) return { files: [], first: TAKE_BACK, lines: '', date: () => {} };
  /** Not the submodules of the repository, whose folders lie in the same one. */
  const conditions = (real: string): readonly string[] => ['', '/worktrees/'].map((end) => `gitdir:${real.replace(/[*?[\\]/g, '\\$&')}${end}`);
  const [byFile, byVariable] = [all.filter(({ named }) => named === null), all.filter(({ named }) => named !== null)];
  const withHooks = join(own, WITH_HOOKS);
  const knows = ({ folder, scripts }: (typeof all)[number]): string => `gv_knows ${inShell(folder)} ${inShell(join(own, scripts))}`;
  return {
    files: [
      ...all.filter(({ isFirst }) => isFirst).flatMap(({ folder, names, scripts }): readonly OwnFile[] => [
        ...names.map((name) => {
          // Git runs a hook in the top folder of the worktree, whichever that is.
          const hook = inShell(folder.startsWith('/') ? join(folder, name) : `./${join(folder, name)}`);
          return [`${scripts}/${name}`, `#!/bin/sh
export GIT_CONFIG_GLOBAL=${inShell(settings)}
${TAKE_BACK}${putFirst(own)}${FORGET_COPY}[ -x ${hook} ] || exit 0
exec ${hook} "$@"
`, 0o700] as const;
        }),
        [`${scripts}.path`, Buffer.from(`[core]\n\thooksPath = ${quoted(inBytes(join(own, scripts)))}\n`, 'latin1')],
      ]),
      ...(byFile.length === 0 ? [] : [[WITH_HOOKS, Buffer.from([
        `[include]\n\tpath = ${quoted(inBytes(settings))}\n`,
        ...byFile.flatMap(({ real, scripts }) => conditions(real).map((condition) => `[includeIf ${quoted(inBytes(condition))}]\n\tpath = ${scripts}.path\n`)),
      ].join(''), 'latin1')] as const]),
    ],
    first: `[ "\${GIT_CONFIG_GLOBAL-}" != ${inShell(withHooks)} ] || GIT_CONFIG_GLOBAL=${inShell(settings)}\n${TAKE_BACK}`,
    lines: `# Whether there is a script for each hook in a folder. One that has come since would be passed over.
gv_knows() {
  gv_from=
  case $1 in
    /*) ;;
    *)
      if [ -n "$gv_dir" ]; then
        gv_from=\${gv_tree:-.}
        case $gv_from in /*) ;; *) gv_from=$gv_at/$gv_from ;; esac
      else
        gv_from=$gv_at
        until [ -e "$gv_from/.git" ] || [ ! -d "$gv_from" ] || [ "$gv_from" -ef / ]; do gv_from=$gv_from/..; done
      fi
      gv_from=$gv_from/
      ;;
  esac
  for gv_hook in "$gv_from$1"/*; do
    case $gv_hook in *.sample) ;; *) [ ! -x "$gv_hook" ] || [ -e "$2/\${gv_hook##*/}" ] || return 1 ;; esac
  done
}
case $gv_name:\${GIT_CONFIG_GLOBAL-} in
  # Nobody is to see it.
  config:* | rev-parse:* | var:*) ;;
  *:${inShell(settings)})
${byFile.length === 0 ? '' : `    ! { ${[...new Set(byFile.map(knows))].join(' && ')}; } || GIT_CONFIG_GLOBAL=${inShell(withHooks)}\n`}${byVariable.map((each) => {
      const path = join(own, `${each.scripts}.path`);
      return `    if ${knows(each)} && gv_says ${[each.real, path, each.named ?? '', each.isApart ? '1' : ''].map(inShell).join(' ')}; then
${conditions(each.real).map((condition) => `      gv_tell ${inShell(`includeIf.${condition}.path`)} ${inShell(path)}\n`).join('')}    fi
`;
    }).join('')}    ;;
esac
`,
    date: () => {
      for (const { scripts } of byVariable) utimesSync(join(own, `${scripts}.path`), began, began);
    },
  };
}

/**
 * A folder with a `git` that does nothing else, to come before the real one on `PATH`. `repository` is the one that the
 * project would have, and `open` is what `findSettings` needs. Null when no settings are closed, or when it can't be written.
 */
export function gitThatFindsSettings(home: string, settings: string, repository: Repository, open: ReadonlySet<string>, all = keptIn(home)): string | null {
  const find = findSettings(settings, open, home);
  if (find === '' || all === null) return null;
  const filesIn = (own: string, hooks: HooksThatFindGit): readonly OwnFile[] => [...hooks.files, ...lfsThatFindsGit(own), ['git', `#!/bin/sh
# Git, for a command of GoodVibes.
${hooks.first}${find}gv_rest=$PATH:
gv_git=\${GV_GIT-}
unset GV_GIT
while [ -z "$gv_git" ] && [ -n "$gv_rest" ]; do
  gv_git=\${gv_rest%%:*}/git
  gv_rest=\${gv_rest#*:}
  [ "$gv_git" != ${inShell(join(own, 'git'))} ] && [ "$gv_git" != ${inShell(join(lastingGitFolder(home), 'git'))} ] && [ -f "$gv_git" ] && [ -x "$gv_git" ] && break
  gv_git=
done
if [ -z "$gv_git" ]; then
  echo 'git: not found' >&2
  exit 127
fi
${hooks.lines === '' ? '' : `${FIND_COMMAND}${TELL}${hooks.lines}`}exec "$gv_git" "$@"
`, 0o700]];
  // The name goes by what is in it, and that names the folder.
  const text = filesIn(all, hooksFindGit(all, settings, [repository])).map(([path, content]) => `${path}\0${Buffer.from(content).toString('latin1')}`).join('\0');
  const own = join(all, `before-${hashOf(text)}`);
  const hooks = hooksFindGit(own, settings, [repository]);
  const folder = folderWith(all, `before-${hashOf(text)}`, filesIn(own, hooks));
  if (folder !== null) hooks.date();
  return folder;
}

/**
 * What to tell about the output of a command in which a Git has ended because `closed` can't be read: it names the file, in
 * whatever language.
 */
export function explainClosedSettings(closed: readonly string[], said: string): readonly string[] {
  const named = closed.filter((file) => said.includes(`'${file}'`));
  return named.length === 0 ? [] : [`${named.join(' and ')} ${named.length === 1 ? 'is' : 'are'} closed to commands, so a Git that looks there ends: `
    + 'called by its name, `git`, and with the `PATH` of the command it finds other settings instead (from version 2.32 on).'];
}
