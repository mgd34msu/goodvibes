import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { isPathAtOrInside, isPathStrictlyInside, realPath } from './paths.ts';

/** A file or folder to show read-only: `source` is the real place, `at` where programs look for it. */
export interface ProgramPlace {
  readonly at: string;
  readonly source: string;
}

/** Seen by every command already. */
export const SYSTEM_FOLDERS: readonly string[] = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/opt', '/nix/store', '/gnu/store', '/etc'];
export const isSystemPath = (path: string): boolean => SYSTEM_FOLDERS.some((folder) => isPathAtOrInside(path, folder));

/** Where Homebrew installs on Linux: below /home, but nobody's home folder. */
export const LINUXBREW_FOLDER = '/home/linuxbrew/.linuxbrew';

/** Folders beside a `bin` folder that belong to the program. Not `etc`: npm keeps tokens there. */
const PROGRAM_PARTS = [
  'bin', 'lib', 'lib64', 'libexec', 'share', 'include', 'conf', 'jre', 'jmods', 'boot', 'ssl', 'platform', 'global',
  'gems', 'specifications', 'extensions',
];

/** Tool managers that start other programs of their own folder. `node`: where their Node.js versions are. */
const MANAGERS: ReadonlyArray<{ readonly env: string; readonly folder: string; readonly node?: string; readonly settings?: readonly string[] }> = [
  { env: 'MISE_DATA_DIR', folder: '.local/share/mise', node: 'installs/node', settings: ['.config/mise/config.toml', '.tool-versions'] },
  { env: 'ASDF_DATA_DIR', folder: '.asdf', node: 'installs/nodejs', settings: ['.tool-versions'] },
  { env: 'VOLTA_HOME', folder: '.volta', node: 'tools/image/node' },
  { env: 'PYENV_ROOT', folder: '.pyenv' },
  { env: 'RBENV_ROOT', folder: '.rbenv' },
];

const real = (path: string): string | null => {
  try {
    // Most of what is asked for isn't there, and to fail takes longer.
    return existsSync(path) ? realPath(path) : null;
  } catch {
    return null;
  }
};

const isFolder = (path: string): boolean => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

const namesIn = (folder: string): readonly string[] => {
  try {
    return readdirSync(folder);
  } catch {
    return [];
  }
};

/** A key that names a secret, a table or value of environment variables, or a name and password in an address. */
const MAY_BE_SECRET =
  /^[^#\n=]*(?:token|secret|passw|credential|api[_-]?key)[^=\n]*=|^\s*\[[^\]\n]*\benv\b|^\s*(?:[\w.-]+\.)?env\s*[.=]|\benv\s*=\s*\{|:[^\s/@"']+@[a-z0-9.-]+\.[a-z]/im;

/** Settings of a tool are shown only if they are nothing but settings. */
const holdsNoSecret = (file: string): boolean => {
  try {
    return statSync(file).size <= 256 * 1024 && !MAY_BE_SECRET.test(readFileSync(file, 'utf8'));
  } catch {
    return false;
  }
};

/** Where a link leads that is there to start a program outside the system folders. */
const linkedProgram = (entry: string): string | null => {
  try {
    if (!lstatSync(entry).isSymbolicLink()) return null;
    const program = realPath(entry);
    return !isSystemPath(program) && statSync(program).isFile() ? program : null;
  } catch {
    return null;
  }
};

/**
 * The programs of the folders on `searchPath` that lie outside the system folders, with what belongs to them: the
 * folders beside their `bin`, the packages their links lead to, and the folder of the tool manager they belong to.
 * The caller still leaves out what is protected. Shallower places come first.
 */
export function programPlaces(searchPath: string | undefined, home: string): readonly ProgramPlace[] {
  const places = new Map<string, string>();
  const isShown = (path: string): boolean => {
    if (isSystemPath(path)) return true;
    for (const at of places.keys()) if (isPathAtOrInside(path, at)) return true;
    return false;
  };
  const isTooWide = (path: string): boolean => path === '/' || (home !== '' && isPathAtOrInside(home, path));
  const add = (path: string): void => {
    const source = real(path);
    if (source === null || isTooWide(source) || isTooWide(path)) return;
    if (!isShown(source)) places.set(source, source);
    if (!isShown(path)) places.set(path, source);
  };
  /** `folder` without the files in `hidden` (real paths), also where a link inside it leads to them. */
  const addWithout = (at: string, hidden: readonly string[], parents: readonly string[] = []): void => {
    const source = real(at);
    if (source === null || hidden.includes(source) || parents.includes(source)) return;
    if (!hidden.some((file) => isPathStrictlyInside(file, source))) {
      add(at);
      return;
    }
    for (const name of namesIn(source)) addWithout(join(at, name), hidden, [...parents, source]);
  };

  const managers = MANAGERS.flatMap((manager) => {
    const own = process.env[manager.env]?.trim();
    const at = own && isAbsolute(own) ? resolve(own) : home ? join(home, manager.folder) : '';
    const source = at ? real(at) : null;
    return source === null ? [] : [{ ...manager, at, source }];
  });
  const addedManagers = new Set<string>();
  /** Whether the path belongs to a tool manager, whose folder is then shown whole. */
  const addManagerOf = (path: string): boolean => {
    const manager = managers.find((m) => isPathAtOrInside(path, m.at) || isPathAtOrInside(path, m.source));
    if (!manager) return false;
    if (addedManagers.has(manager.at)) return true;
    addedManagers.add(manager.at);
    const nodeVersions = manager.node ? join(manager.source, manager.node) : '';
    const hidden = nodeVersions ? namesIn(nodeVersions).flatMap((name) => real(join(nodeVersions, name, 'etc/npmrc')) ?? []) : [];
    for (const folder of new Set([manager.source, manager.at])) addWithout(folder, hidden);
    for (const file of manager.settings ?? []) if (holdsNoSecret(join(home, file))) add(join(home, file));
    return true;
  };

  /** What belongs to the programs in a folder such as `<prefix>/bin`. */
  const addPrefix = (prefix: string): void => {
    if (isTooWide(prefix) || isSystemPath(prefix)) return;
    if (
      ['node_modules', 'vendor'].includes(basename(prefix))
      || existsSync(join(prefix, 'pyvenv.cfg'))
      || (existsSync(join(prefix, 'VERSION')) && isFolder(join(prefix, 'pkg/tool')))
    ) {
      add(prefix);
      // The Python a virtual environment was made with lies somewhere else.
      const python = real(join(prefix, 'bin/python'));
      if (python && !isShown(python) && !addManagerOf(python)) addFolder(dirname(python));
      return;
    }
    // `~/.local/share` is where every program keeps its data.
    const parts = home && real(join(home, '.local')) === real(prefix) ? ['lib', 'lib64', 'libexec'] : PROGRAM_PARTS;
    for (const part of parts) if (isFolder(join(prefix, part))) add(join(prefix, part));
  };

  const addFolder = (folder: string): void => {
    // pnpm keeps the packages of all projects beside its programs and has to write there.
    if (basename(folder) === 'pnpm') for (const name of namesIn(folder)) {
      if (name !== 'store' && name !== 'state') add(join(folder, name));
    }
    else add(folder);
    const source = real(folder);
    for (const path of new Set([folder, source ?? folder])) if (/^(?:s?bin|\.bin|condabin)$/.test(basename(path))) addPrefix(dirname(path));
  };

  /** What a link to a program needs to be of use. */
  const addLinked = (program: string): void => {
    if (isShown(program) || addManagerOf(program)) return;
    const packages = /^(.*?\/node_modules)\//.exec(program)?.[1];
    if (packages) {
      add(packages);
      return;
    }
    const folder = dirname(program);
    if (/^s?bin$/.test(basename(folder))) {
      addFolder(folder);
      return;
    }
    // Its folder only where that can be nothing but the program: elsewhere there may be settings and secrets beside it.
    const [first = '', second = '', ...more] = home ? relative(home, folder).split('/') : [];
    const isProgramFolder = first === '.local'
      ? more.length >= (second === 'share' ? 2 : 1) && ['share', 'lib', 'libexec', 'opt'].includes(second)
      : first.startsWith('.') && !['..', '.config', '.cache'].includes(first) && second !== '';
    add(isProgramFolder ? folder : program);
  };

  const folders = [...new Set((searchPath ?? '').split(delimiter).filter((entry) => isAbsolute(entry)).map((entry) => resolve(entry)))];
  for (const folder of folders) {
    if (isSystemPath(folder) || !isFolder(folder)) continue;
    if (isPathAtOrInside(folder, LINUXBREW_FOLDER)) {
      add(LINUXBREW_FOLDER);
      continue;
    }
    if (isTooWide(folder) || isTooWide(real(folder) ?? '/')) continue;
    if (!addManagerOf(folder)) addFolder(folder);
    for (const name of namesIn(folder)) {
      const program = linkedProgram(join(folder, name));
      if (program !== null) addLinked(program);
    }
    if (home && isPathAtOrInside(folder, join(home, '.cargo/bin'))) {
      // `cargo` and `rustc` there only start the ones of the chosen version.
      add(process.env['RUSTUP_HOME']?.trim() || join(home, '.rustup'));
      for (const file of ['.cargo/config.toml', '.cargo/config']) if (holdsNoSecret(join(home, file))) add(join(home, file));
    }
    if (home && existsSync(join(folder, 'uv'))) add(join(home, '.local/share/uv/python'));
  }

  const all = [...places].map(([at, source]) => ({ at, source }));
  return all
    .filter(({ at }) => !all.some((other) => other.at !== at && isPathAtOrInside(at, other.at)))
    .sort((a, b) => a.at.split('/').length - b.at.split('/').length || a.at.localeCompare(b.at));
}
