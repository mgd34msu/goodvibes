/**
 * What programs of the person run by themselves later, outside of every sandbox: the start files of shells and of the desktop,
 * services, hooks, the files that Git takes its settings from, and the folders with their programs. A command can read what is
 * closed here, but not change it, also where there is nothing yet. What nobody but their programs may read is in `closedInHome`.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, isAbsolute, join, relative, resolve } from 'node:path';
import { namedByGitSettings } from './git-identity.ts';
import { CLOSED_HOME_SUBPATHS, collectRelocatedWriteDeniedEnvPaths, isPathAtOrInside, isPathStrictlyInside, isProtectedCoverRoot } from './paths.ts';
import { addedFolders } from './project-places.ts';

/** Files that a shell, the desktop or Git reads when it starts. Before the agent changes one, wherever it is, the person is asked. */
export const START_FILES: readonly string[] = [
  '.envrc', '.direnvrc',
  '.bashrc', '.bash_profile', '.bash_login', '.bash_logout', '.bash_aliases', '.profile',
  '.zshrc', '.zprofile', '.zshenv', '.zlogin', '.zlogout',
  '.kshrc', '.mkshrc', '.cshrc', '.tcshrc', '.login', '.logout', '.inputrc',
  '.xprofile', '.xinitrc', '.xsession', '.xsessionrc', '.pam_environment',
  '.gitconfig',
];

/** The same for what is in a folder. Each begins in the home folder. */
export const START_FOLDERS: readonly string[] = [
  '.config/git/config', '.config/direnv', '.config/fish', '.config/autostart', '.config/systemd', '.config/environment.d',
  '.config/plasma-workspace/env', '.local/share/systemd', 'Library/LaunchAgents',
];

export interface RunLaterPlace {
  readonly path: string;
  readonly kind: 'file' | 'dir';
  /** Commands start programs from there as well, so they can read it wherever they run. */
  readonly isOfTools: boolean;
  /** Folders in it that a command can write to all the same. */
  readonly open: readonly string[];
}

type InHome = readonly [path: string, kind: RunLaterPlace['kind']];

/** Programs of the person, and what tool managers start them with. */
const TOOLS_IN_HOME: readonly InHome[] = [
  ['.cargo/config.toml', 'file'], ['.cargo/config', 'file'], ['.bun', 'dir'], ['.cargo/bin', 'dir'], ['.rustup', 'dir'], ['.nvm', 'dir'],
  ['.fnm', 'dir'], ['.volta', 'dir'], ['.asdf', 'dir'], ['.local/share/mise', 'dir'], ['.local/bin', 'dir'], ['.pyenv', 'dir'],
  ['.rbenv', 'dir'], ['bin', 'dir'],
];

/** The last ones here are only closed to commands: nobody is asked about them. */
const STARTED_IN_HOME: readonly InHome[] = [
  ...START_FILES.map((path): InHome => [path, 'file']),
  ...START_FOLDERS.map((path): InHome => [path, 'dir']),
  ['.xserverrc', 'file'], ['.xonshrc', 'file'], ['.bashrc.d', 'dir'], ['.config/nushell', 'dir'], ['.config/powershell', 'dir'],
  ['.config/elvish', 'dir'], ['.config/xonsh', 'dir'], ['.config/plasma-workspace/shutdown', 'dir'], ['.local/share/dbus-1', 'dir'],
  ['Library/Application Support/nushell', 'dir'], ['go/bin', 'dir'], ['.deno/bin', 'dir'],
];

const isOn = (system: 'macos' | 'linux', path: string): boolean =>
  (system === 'macos' ? !/^\.(?:config\/plasma-workspace|local\/share\/(?:dbus-1|systemd))\b/.test(path) : !path.startsWith('Library/'));

/** Where zsh looks for its start files, as far as what it reads before those says it in words that can be read here. */
function zshFolders(home: string, env: NodeJS.ProcessEnv): readonly string[] {
  const config = env['XDG_CONFIG_HOME']?.trim() || join(home, '.config');
  const texts = ['/etc/zshenv', '/etc/zsh/zshenv', join(home, '.zshenv')].map((file) => {
    try {
      return readFileSync(file, 'utf8');
    } catch {
      return '';
    }
  });
  const named = texts.flatMap((text) => [
    ...text.matchAll(/^[^#\n]*?\bZDOTDIR(?::?=|:-)((?:"[^"\n]*"|'[^'\n]*'|\$\{[^{}\n]*\}|[^\s;&|"'`(){}])+)/gm),
  ].map(([, value = '']) => value));
  return [...named, env['ZDOTDIR'] ?? ''].map((value) => value
    .replace(/["']/g, '')
    .replace(/\$(?:XDG_CONFIG_HOME\b|\{XDG_CONFIG_HOME(?::?-[^{}]*)?\})/g, () => config)
    .replace(/\$(?:HOME\b|\{HOME\})|^~(?=\/|$)/g, () => home)).filter((path) => !path.includes('$'));
}

const foldersIn = (folder: string): readonly string[] => {
  try {
    return readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map(({ name }) => join(folder, name));
  } catch {
    return [];
  }
};

/**
 * Everything that is closed like that, by its full path: the usual places in this home folder, which is given by its real path,
 * and those that the person's own settings name. A place that is a project of theirs, or has one in it, stays open.
 */
export function runLaterPlaces(home: string, system: 'macos' | 'linux', env: NodeJS.ProcessEnv = process.env): readonly RunLaterPlace[] {
  if (home === '') return [];
  const projects = addedFolders();
  const called = resolve(env['HOME']?.trim() || homedir());
  const byRealHome = (path: string): string => (called !== home && isPathAtOrInside(path, called) ? join(home, relative(called, path)) : resolve(path));
  const foldersOf = (paths: readonly (string | undefined)[]): readonly string[] => paths.flatMap((path) => (path && isAbsolute(path) ? [byRealHome(path)] : []));

  const tools = [...TOOLS_IN_HOME.map(([path, kind]) => ({ path: join(home, path), kind })), ...collectRelocatedWriteDeniedEnvPaths(home, env)];
  const started = [
    ...STARTED_IN_HOME.filter(([path]) => isOn(system, path) && !CLOSED_HOME_SUBPATHS.includes(path)).map(([path, kind]) => ({ path: join(home, path), kind })),
    ...namedByGitSettings(home).map(({ path, kind }) => ({ path: byRealHome(path), kind })),
    ...foldersOf(zshFolders(home, env)).map((path) => ({ path, kind: 'dir' as const })),
  ];
  // A shell of the person looks there for programs by their names. The projects have folders like that for themselves, as has
  // the environment that the person works in.
  const own = [...foldersOf([env['VIRTUAL_ENV'], env['CONDA_PREFIX']]), ...projects.filter((folder) => !isPathAtOrInside(home, folder))];
  const searched = foldersOf((env['PATH'] ?? '').split(delimiter))
    .filter((path) => isPathStrictlyInside(path, home) && !path.includes('/node_modules/') && !own.some((folder) => isPathAtOrInside(path, folder)))
    // pnpm keeps the packages of all projects beside its programs, and has to be able to make that folder.
    .filter((path) => basename(path) !== 'pnpm' || foldersIn(path).includes(join(path, 'store')));

  const isLeftOpen = (path: string): boolean =>
    isProtectedCoverRoot(path) || isPathAtOrInside(home, path) || projects.some((folder) => isPathAtOrInside(folder, path));
  const all = [
    ...tools.map((place) => ({ ...place, isOfTools: true, isSearched: false })),
    ...started.filter(({ path }) => !isLeftOpen(path)).map((place) => ({ ...place, isOfTools: false, isSearched: false })),
    ...searched.filter((path) => !isLeftOpen(path)).map((path) => ({ path, kind: 'dir' as const, isOfTools: false, isSearched: true })),
  ].sort((a, b) => a.path.length - b.path.length);
  const places: RunLaterPlace[] = [];
  for (const { path, kind, isOfTools, isSearched } of all) {
    if (places.some((other) => other.path === path || (other.kind === 'dir' && isPathAtOrInside(path, other.path)))) continue;
    // By its name, nothing is found deeper in there. Besides pnpm, flutter has a folder there that it writes to.
    const open = isSearched ? foldersIn(path).filter((folder) => !all.some((other) => isPathAtOrInside(other.path, folder))) : [];
    places.push({ path, kind, isOfTools, open });
  }
  return places;
}
