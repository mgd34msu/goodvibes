import { accessSync, constants, existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { closedGitSettings, hashOf, inBytes, keptFolder, keptIn, quoted } from './git-identity.ts';

/**
 * The person's own settings for Git are closed to commands, and Git ends when it can't read a file with settings. So a command
 * is told others by a variable. A program such as pre-commit or tox starts Git without that variable. Where nothing can stand
 * in the place of a closed file, which is on macOS and with Landlock alone, a script that is called instead of Git sets it again.
 */

/** For the hooks of a Git that GoodVibes starts itself: the folder with a `git` that has to come first for them as well. */
export const GIT_FOLDER_VARIABLE = 'GV_GIT_FOLDER';

/** Settings for a Git that can call hooks. */
export const WITH_HOOKS = 'with-hooks';

type OwnFile =readonly [path: string, content: string | Uint8Array, mode?: number];

const inShell = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

/** Lines for such a script. `settings` are the ones for the command. Nothing if the person has none. */
export function findSettings(settings: string, home = process.env['HOME']?.trim() || homedir()): string {
  const closed = [...closedGitSettings(home)].filter((file) => existsSync(file));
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
 * Has the hooks of these repositories find the `git` in the folder `own` first as well: Git calls them by way of a script.
 * `repositories` are Git folders. The files belong into `own`, and the lines into its `git`. Nothing if there are no hooks.
 */
export function hooksFindGit(own: string, settings: string, repositories: readonly string[]): { readonly files: readonly OwnFile[]; readonly lines: string } {
  const all = repositories.flatMap((repository, i) => {
    const real = join(repository, 'hooks');
    const names = hooksIn(real);
    return names.length === 0 ? [] : [{ repository, real, names, scripts: `hooks-${i}` }];
  });
  if (all.length === 0) return { files: [], lines: '' };
  return {
    files: [
      ...all.flatMap(({ real, names, scripts }): readonly OwnFile[] => [
        ...names.map((name) => [`${scripts}/${name}`, `#!/bin/sh
export GIT_CONFIG_GLOBAL=${inShell(settings)}
${putFirst(own)}[ -x ${inShell(join(real, name))} ] || exit 0
exec ${inShell(join(real, name))} "$@"
`, 0o700] as const),
        [`${scripts}.path`, Buffer.from(`[core]\n\thooksPath = ${quoted(inBytes(join(own, scripts)))}\n`, 'latin1')],
      ]),
      [WITH_HOOKS, Buffer.from([
        `[include]\n\tpath = ${quoted(inBytes(settings))}\n`,
        ...all.flatMap(({ repository, scripts }) => ['', '/'].map((end) => (
          `[includeIf ${quoted(inBytes(`gitdir:${repository.replace(/[*?[\\]/g, '\\$&')}${end}`))}]\n\tpath = ${scripts}.path\n`
        ))),
      ].join(''), 'latin1')],
    ],
    lines: `[ "\${GIT_CONFIG_GLOBAL-}" != ${inShell(join(own, WITH_HOOKS))} ] || GIT_CONFIG_GLOBAL=${inShell(settings)}
case \${GIT_CONFIG_GLOBAL-}:" $* " in
  # Nobody is to see it.
  *' config '* | *' rev-parse '* | *' var '*) ;;
  ${inShell(settings)}:*)
    GIT_CONFIG_GLOBAL=${inShell(join(own, WITH_HOOKS))}
${all.map(({ real, scripts }) => `    for gv_hook in ${inShell(real)}/*; do
      # One that has come since would be passed over.
      case $gv_hook in *.sample) ;; *) [ ! -x "$gv_hook" ] || [ -e ${inShell(join(own, scripts))}/"\${gv_hook##*/}" ] || GIT_CONFIG_GLOBAL=${inShell(settings)} ;; esac
    done
`).join('')}    ;;
esac
`,
  };
}

/**
 * A folder with a `git` that does nothing else, to come before the real one on `PATH`. `repository` is the Git folder that the
 * project would have. Null when the person has no settings, or when it can't be written.
 */
export function gitThatFindsSettings(home: string, settings: string, repository: string): string | null {
  const [find, all] = [findSettings(settings, home), keptIn(home)];
  if (find === '' || all === null) return null;
  const files = (own: string): readonly OwnFile[] => {
    const hooks = hooksFindGit(own, settings, [repository]);
    return [...hooks.files, ['git', `#!/bin/sh
# Git, for a command of GoodVibes.
${find}${hooks.lines}gv_rest=$PATH:
while [ -n "$gv_rest" ]; do
  gv_git=\${gv_rest%%:*}/git
  gv_rest=\${gv_rest#*:}
  [ "$gv_git" != ${inShell(join(own, 'git'))} ] && [ -f "$gv_git" ] && [ -x "$gv_git" ] && exec "$gv_git" "$@"
done
echo 'git: not found' >&2
exit 127
`, 0o700]];
  };
  const name = `before-${hashOf(files(all).map(([path, content]) => `${path}\0${Buffer.from(content).toString('latin1')}`).join('\0'))}`;
  return keptFolder(home, name, files(join(all, name)));
}
