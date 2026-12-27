/*
 * Browsers that keep their data somewhere else than `browser-folders.ts` knows: a Tor Browser unpacked anywhere, or a profile in a
 * folder that the person has chosen. The menu entries of the person and Firefox's lists of profiles say where that is, and a
 * running browser has its cookies open. What was found once is remembered, so that no command can hide it again.
 */
import { mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { isThere } from './browser-folders.ts';
import { writeFileAtomic } from './fs-safety.ts';
import {
  closedInHome,
  collectRelocatedSensitiveEnvPaths,
  isPathAtOrInside,
  isProtectedCoverRoot,
  listGoodVibesProductHomes,
  type RelocatedSensitiveEntry,
  resolveRealOrParent,
} from './paths.ts';

/** Whether this is a profile of Firefox and the like, or the folder with all profiles of a browser made from Chromium. */
function holdsBrowserData(folder: string): boolean {
  const has = (name: string): boolean => isThere(join(folder, name));
  // Thunderbird keeps the same files, and its address book beside them.
  if (has('cookies.sqlite') || has('logins.json')) return !has('abook.sqlite');
  // Many programs are made with parts of Chromium and have cookies too, but only a browser has passwords and a history.
  if (!has('Local State')) return false;
  return readdirSync(folder).some((name) => /^(?:Default|Profile \d+|Guest Profile)$/.test(name) && (has(`${name}/Login Data`) || has(`${name}/History`)));
}

/** The folder with the data of the browser that has this file open. Nothing when it is another program. */
function dataFolderOf(file: string): string | undefined {
  const folder = dirname(file);
  if (file.endsWith('/cookies.sqlite')) {
    return ['places.sqlite', 'ephy-history.db'].some((name) => isThere(join(folder, name))) && holdsBrowserData(folder) ? folder : undefined;
  }
  // `Default/Cookies` or `Default/Network/Cookies`.
  return [dirname(folder), dirname(dirname(folder))].find(holdsBrowserData);
}

const QUOTED_OPTION = /(["'])--?(?:user-data-dir|profile)=(.+?)\1/g;
const OPTION = /(?:^|[^"'\w-])--?(?:user-data-dir|profile)(?:=|\s+)(?:"([^"]+)"|'([^']+)'|((?:\\.|[^\s"'\\])+))/g;
/** The Tor Browser and those made from it, where they were unpacked. */
const UNPACKED = /(?:(["'])(\/[^"']+)|(?:^|[\s=])(\/(?:\\.|[^\s"'\\])+))\/Browser\/start-[\w-]+-browser\b/g;

function foldersInMenuEntry(text: string, home: string): string[] {
  return [...text.matchAll(/^Exec\s*=(.*)$/gm)].flatMap(([, line = '']) => [
    ...[...line.matchAll(QUOTED_OPTION)].map((found) => found[2]),
    ...[...line.matchAll(OPTION)].map((found) => found[1] ?? found[2] ?? found[3]),
    ...[...line.matchAll(UNPACKED)].flatMap((found) => ['TorBrowser/Data', 'Data'].map((data) => `${found[2] ?? found[3]}/Browser/${data}/Browser/profile.default`)),
  ].flatMap((path) => {
    const named = path?.replace(/\\+(.)/g, '$1').replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/)/, home);
    return named && isAbsolute(named) ? [named] : [];
  }));
}

function foldersInProfileList(text: string, folder: string): string[] {
  return text.split(/^\[/m).flatMap((section) => {
    const path = /^Path=(.+?)\r?$/m.exec(section)?.[1];
    return path === undefined ? [] : [resolve(folder, path)];
  });
}

/** The folders of browsers with a `profiles.ini`. */
const WITH_PROFILE_LIST = [
  '.mozilla/firefox', '.config/mozilla/firefox', '.librewolf', '.config/librewolf/librewolf', '.zen', '.config/zen', '.waterfox', '.floorp', '.firedragon',
  '.moonchild productions/pale moon', '.var/app/org.mozilla.firefox/.mozilla/firefox', '.var/app/org.mozilla.firefox/config/mozilla/firefox',
  'snap/firefox/common/.mozilla/firefox',
  ...['Firefox', 'LibreWolf', 'Zen', 'zen', 'Waterfox', 'Floorp'].map((name) => `Library/Application Support/${name}`),
];

const read = new Map<string, { readonly state: string; readonly folders: readonly string[] }>();

/** What a file names. It is only read again when it has changed. */
function foldersNamedIn(file: string, find: (text: string) => string[]): readonly string[] {
  try {
    const now = statSync(file, { throwIfNoEntry: false });
    if (!now?.isFile()) {
      read.delete(file);
      return [];
    }
    const state = `${now.ino} ${now.size} ${now.mtimeMs}`;
    const before = read.get(file);
    if (before?.state === state) return before.folders;
    const folders = find(readFileSync(file, 'utf8'));
    read.set(file, { state, folders });
    return folders;
  } catch {
    // Closed, or deleted meanwhile.
    return [];
  }
}

function menuEntriesIn(folder: string): string[] {
  try {
    return readdirSync(folder).filter((name) => name.endsWith('.desktop')).map((name) => join(folder, name));
  } catch {
    return [];
  }
}

const known = new Set<string>();
/** Where they are kept over restarts, one after the other with a zero byte behind each. */
let keptIn: string | undefined;

/** The service calls this at its start: from then on they are kept in this file. Running commands are told when its folder changes. */
export function keepBrowserFoldersIn(file: string): void {
  keptIn = file;
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    for (const folder of readFileSync(file, 'utf8').split('\0')) if (isAbsolute(folder)) known.add(folder);
  } catch {
    // None were found so far.
  }
}

/** The file with them, for commands that run on while another one is found. */
export function fileWithBrowserFolders(): string | undefined {
  return keptIn;
}

function remember(named: string, home: string): void {
  if (known.has(named) || !holdsBrowserData(named)) return;
  const folder = realpathSync(named);
  if (known.has(folder) || isProtectedCoverRoot(folder) || isPathAtOrInside(home, folder)) return;
  const closedAnyway = [...closedInHome(home).map((path) => join(home, path)), ...collectRelocatedSensitiveEnvPaths(home).map(({ path }) => path), ...listGoodVibesProductHomes(home)];
  if (closedAnyway.some((path) => isPathAtOrInside(folder, path))) return;
  // Deleted in the meantime, like the profile of a browser that a test has started. On a drive that is only gone for now, it is kept.
  for (const path of known) if (!isThere(path) && isThere(dirname(path))) known.delete(path);
  known.add(folder);
  if (keptIn) writeFileAtomic(keptIn, [...known].map((path) => `${path}\0`).join(''));
}

/** Browsers of the person that are running have these files open. */
export function rememberBrowsersWith(files: readonly string[], home: string): void {
  for (const file of files) {
    try {
      const folder = dataFolderOf(file);
      if (folder) remember(folder, home);
    } catch {
      // Closed, or deleted meanwhile.
    }
  }
}

/** All that were found so far, whether they are still there or not. */
export function knownBrowserFolders(): ReadonlySet<string> {
  return known;
}

/**
 * Where a browser made from Chromium keeps its data when a command starts it on Linux: with the command's temporary files. The
 * folder of the person is closed, and such a browser doesn't even start when it can't write reports about crashes there, not
 * even with a profile of its own.
 */
export function browserHome(tmp: string): Readonly<Record<string, string>> {
  const home = join(tmp, '.config');
  return { CHROME_CONFIG_HOME: home, ...(process.env['CHROME_USER_DATA_DIR'] ? { CHROME_USER_DATA_DIR: join(home, 'chromium') } : {}) };
}

/**
 * The folders to close to a command besides the usual ones. Not one that the command works in, or that the person has given
 * it: `inUse`.
 */
export function otherBrowserFolders(home: string, inUse: readonly (string | undefined)[], env: NodeJS.ProcessEnv = process.env): RelocatedSensitiveEntry[] {
  if (!home) return [];
  const [config, data] = [env['XDG_CONFIG_HOME'], env['XDG_DATA_HOME']].map((path) => (path && isAbsolute(path) ? path : undefined));
  const lists = WITH_PROFILE_LIST.map((path) => join(home, path));
  if (config) lists.push(...WITH_PROFILE_LIST.flatMap((path) => (path.startsWith('.config/') ? [join(config, path.slice('.config/'.length))] : [])));
  const named = [
    ...lists.flatMap((folder) => foldersNamedIn(join(folder, 'profiles.ini'), (text) => foldersInProfileList(text, folder))),
    ...menuEntriesIn(join(data ?? join(home, '.local/share'), 'applications')).flatMap((file) => foldersNamedIn(file, (text) => foldersInMenuEntry(text, home))),
  ];
  for (const folder of named) {
    try {
      remember(folder, home);
    } catch {
      // Closed, or deleted meanwhile.
    }
  }
  return [...known].flatMap((path) => {
    try {
      const isInUse = inUse.some((used) => used && isPathAtOrInside(resolveRealOrParent(used), path));
      return holdsBrowserData(path) && !isInUse ? [{ path, kind: 'dir' as const }] : [];
    } catch {
      return [];
    }
  });
}
