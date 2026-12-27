import { randomUUID } from 'node:crypto';
import {
  appendFileSync, chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync,
  statSync, symlinkSync, unlinkSync, type Dirent,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { dlopen, FFIType } from 'bun:ffi';
import { isPlaceInHomes } from './account-homes.ts';
import { LIBRARIES } from './connection-checks.ts';
import { openFolder } from './held-folder.ts';
import type { Mount } from './mounts.ts';
import { isPathAtOrInside, isProtectedCoverRoot, listStandInRoots } from './paths.ts';
import { openForOwner, OWNER } from './rights.ts';

/**
 * The folder of one session that its commands see as `/tmp`. It lies on disk beside GoodVibes' data and lasts as long as
 * the session, so that what one command leaves there is still there for the next one, also after a restart. The same
 * goes for `/dev/shm` and the folder in `/run/user`, where programs also put what is only for now.
 */
const PARTS = ['tmp', 'shm', 'run'] as const;

/** Where GoodVibes keeps its data. */
const dataFolder = (dataDir?: string): string => {
  const [standIns = ''] = dataDir ? [] : listStandInRoots();
  return dataDir ?? dirname(standIns);
};

/** Where the folders of all sessions are, and for each session a link with its name that leads to its folder. */
const allSessions = (dataDir?: string): string => join(dataFolder(dataDir), 'temp');

const nameOf = (sessionId: string): string => encodeURIComponent(sessionId).replaceAll('.', '%2E');

/**
 * No path to a socket can be longer than 107 bytes, on macOS 103, and programs that make one in their folder for
 * temporary files count on a short path there. So these folders have short names, and none that a session can have.
 */
function newFolder(all: string): string {
  for (;;) {
    const name = `.${Math.random().toString(36).slice(2, 6).padEnd(4, '0')}`;
    try {
      mkdirSync(join(all, name), { mode: 0o700 });
      return name;
    } catch (err) {
      if (!(err instanceof Error && 'code' in err && err.code === 'EEXIST')) throw err;
    }
  }
}

function linkedTo(link: string): string | null {
  try {
    return readlinkSync(link);
  } catch {
    return null;
  }
}

/** Whether it is a folder that can be used. A command can have closed the one it sees as `/tmp`. */
const isOpen = (path: string): boolean => {
  try {
    const st = lstatSync(path, { throwIfNoEntry: false });
    return st?.isDirectory() === true && (st.mode & OWNER) === OWNER;
  } catch {
    return false;
  }
};

/** Makes the folder of a session if it isn't there yet, and opens it if a command has closed it. Undefined where that isn't possible. */
export function sessionFolder(sessionId: string, dataDir?: string): string | undefined {
  if (!sessionId) return undefined;
  try {
    const all = allSessions(dataDir);
    const link = join(all, nameOf(sessionId));
    if (PARTS.every((part) => isOpen(join(link, part)))) return realpathSync(link);
    mkdirSync(all, { recursive: true, mode: 0o700 });
    let name = linkedTo(link);
    if (name === null) symlinkSync(name = newFolder(all), link);
    const folder = join(all, name);
    openForOwner(folder, OWNER);
    for (const part of PARTS) {
      mkdirSync(join(folder, part), { recursive: true, mode: 0o700 });
      // Programs expect `/tmp` to look like this. Nobody else gets through the folder above it.
      if (part !== 'run') chmodSync(join(folder, part), 0o1777);
    }
    chmodSync(folder, 0o700);
    return realpathSync(link);
  } catch {
    return undefined;
  }
}

/** Where the temporary files of a session are, if it has a folder already. */
export function temporaryFolderOf(sessionId: string, dataDir: string): string | undefined {
  const all = allSessions(dataDir);
  const name = sessionId ? linkedTo(join(all, nameOf(sessionId))) : null;
  return name === null ? undefined : join(all, name, 'tmp');
}

/** An agent works in the folder of the session that started it, so that each finds what the other says it has put there. */
export function shareSessionFolder(sessionId: string, agentSessionId: string, dataDir?: string): void {
  const folder = sessionFolder(sessionId, dataDir);
  if (!folder || !agentSessionId) return;
  try {
    symlinkSync(basename(folder), join(allSessions(dataDir), nameOf(agentSessionId)));
  } catch {
    // It has a folder already.
  }
}

/**
 * What the commands of a session have in the real `/tmp`, under Landlock: nothing can take its place there. `names` is the
 * list of what they have made in it. `pool` and `poolInTmp` are where the helper for Landlock keeps what they make next.
 * `taken` is for one command: the names it wanted to use there and couldn't, because something of another session or
 * program has them. `above` is for `showWay`. `memory` is the folder for memory that programs share, where the same goes: on
 * both lists its names have `shm/` in front. `tmux` is where the sockets of tmux go if the one of the session has too long a
 * path for them. Each command keeps `tmuxInUse` locked, and the last one that has it takes `tmux` away.
 */
export interface SharedTmp {
  readonly path: string;
  readonly memory: string | null;
  readonly names: string;
  readonly taken: string;
  readonly pool: string;
  readonly poolInTmp: string | null;
  readonly above: string;
  readonly tmux: string;
  readonly tmuxInUse: string;
}

const TMP = '/tmp';
const IN_MEMORY = 'shm/';
const NS = 1_000_000_000n;

/** Some systems have a link there. */
function memoryFolder(): string | null {
  try {
    return realpathSync('/dev/shm');
  } catch {
    return null;
  }
}

/** What tells an entry in `/tmp` from a later one with its name, as the helper's list has it. */
function idOf(path: string): string | null {
  const st = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return st ? `${st.ino}.${st.birthtimeNs / NS}.${st.birthtimeNs % NS}` : null;
}

/** Has something in `/tmp` go with the session. */
const noteInTmp = (folder: string, path: string): void => appendFileSync(listOfNames(folder), `${idOf(path)} ${basename(path)}\n`);

/** A name from one of the helper's lists. */
const unescaped = (name: string): string => name.replace(/\\(.)/g, (_, char: string) => (char === 'n' ? '\n' : char));

const diskOf = (path: string): number | null => statSync(path, { throwIfNoEntry: false })?.dev ?? null;

const FOR_TMUX = 'goodvibes-tmux-';

const listOfNames = (folder: string): string => join(folder, 'tmp-names');
const tmuxFolder = (folder: string): string => join(TMP, `${FOR_TMUX}${Bun.hash(folder).toString(36)}`);
const tmuxLock = (folder: string): string => join(folder, 'tmux');

/** `folder` as `sessionFolder` returns it. */
export const sharedTmp = (folder: string): SharedTmp => ({
  path: TMP,
  memory: memoryFolder(),
  names: listOfNames(folder),
  taken: join(folder, `taken-${randomUUID()}`),
  pool: join(folder, 'new'),
  poolInTmp: diskOf(folder) === diskOf(TMP) ? null : join(TMP, `.goodvibes-${process.getuid?.() ?? 0}`),
  above: join(folder, 'above'),
  tmux: tmuxFolder(folder),
  tmuxInUse: tmuxLock(folder),
});

/** What Linux says of all sockets that are open, with their paths at the ends of the lines. Null where it doesn't. */
export function openSockets(): string | null {
  try {
    return readFileSync('/proc/net/unix', 'utf8');
  } catch {
    return null;
  }
}

/** `LOCK_EX` and `LOCK_NB`. */
const ALONE_AND_AT_ONCE = 2 | 4;

/** Locks an open file as programs do with `flock`, if nobody else has it locked. */
function lockAlone(file: number): boolean {
  for (const library of LIBRARIES) {
    try {
      const { flock } = dlopen(library, { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } }).symbols;
      return flock(file, ALONE_AND_AT_ONCE) === 0;
    } catch {
      // Not the library of this system.
    }
  }
  return false;
}

/**
 * Takes away the folder that a session has in `/tmp` for the sockets of tmux when nobody uses it. The last command of a session
 * does that itself (`end_tmux` in its helper), unless everything was ended by force.
 */
function removeUnusedTmux(folder: string): void {
  let lock: number | undefined;
  try {
    lock = openSync(tmuxLock(folder), 'r');
    const tmux = tmuxFolder(folder);
    // A server of tmux goes on without GoodVibes.
    if (!lockAlone(lock) || (openSockets()?.includes(` ${tmux}/`) ?? true)) return;
    for (const { name } of entriesOf(tmux)) {
      for (const entry of entriesOf(join(tmux, name))) if (entry.isSocket()) unlinkSync(join(tmux, name, entry.name));
      rmdirSync(join(tmux, name));
    }
    rmdirSync(tmux);
  } catch {
    // Something else is in it, which goes with the session.
  } finally {
    if (lock !== undefined) closeSync(lock);
  }
}

/** Browsers need the most of the path to a socket for themselves: 48 bytes after the folder for temporary files. */
const LONGEST_TMP = (process.platform === 'darwin' ? 103 : 107) - 48;

const hasShortPath = (path: string | null, tmp: string): path is string =>
  path !== null && linkedTo(path) === tmp && lstatSync(path, { throwIfNoEntry: false })?.uid === process.getuid?.();

/**
 * What programs that don't see it as `/tmp` are told is their folder for temporary files: the one in the folder of the
 * session, or a link to it in `/tmp` where the home folder has too long a path. The link goes with the session.
 */
export function temporaryPath(folder: string): string {
  const tmp = join(folder, 'tmp');
  if (Buffer.byteLength(tmp) <= LONGEST_TMP) return tmp;
  const note = join(folder, 'short');
  const known = linkedTo(note);
  if (hasShortPath(known, tmp)) return known;
  try {
    const link = join(TMP, `gv-${randomUUID().slice(0, 8)}`);
    symlinkSync(tmp, link);
    noteInTmp(folder, link);
    if (known !== null) unlinkSync(note);
    symlinkSync(link, note);
    return link;
  } catch {
    return tmp;
  }
}

/** On macOS: a folder in `/tmp` for the sockets that a session's tmux makes, where the folder of the session has too long a path for them. It goes with the session too. */
export function tmuxFolderInTmp(folder: string): string {
  const path = join(TMP, `tmux-goodvibes-${Bun.hash(folder).toString(36)}`);
  try {
    mkdirSync(path, { mode: 0o700 });
    noteInTmp(folder, path);
  } catch {
    // It is there already.
  }
  return path;
}

/** What GoodVibes has made in `/tmp` for a session is deleted with it. */
function noteInTmp(folder: string, path: string): void {
  appendFileSync(sharedTmp(folder).names, `${idOf(path)} ${basename(path)}\n`);
}

/** What to say of paths that a command wanted to use and something else has. */
export function noteOnNames(paths: readonly string[], more: string): readonly string[] {
  if (paths.length === 0) return [];
  const [is, it] = paths.length === 1 ? ['belongs', 'it'] : ['belong', 'them'];
  return [`${paths.join(', ')} ${is} to another session or program, so this command could not use ${it}. ${more}`];
}

/** What a command can use in place of a name in `/tmp`. */
export const OTHERS_IN_TMP = `$TMPDIR is a folder of this session's own, and other names in ${TMP} work too.`;

/**
 * What to say with the output of a command that wanted to use names in `/tmp` which something else has. What the helper has
 * to say about the worktrees of a repository is in the same file, and begins with a whole path.
 */
export function noteOnTaken({ path, memory, taken }: SharedTmp): readonly string[] {
  let text: string;
  try {
    text = readFileSync(taken, 'utf8');
    unlinkSync(taken);
  } catch {
    return [];
  }
  const lines = text.split('\n').filter(Boolean).map(unescaped);
  const others = lines.filter((line) => line.startsWith('/'));
  const names = lines.filter((line) => !line.startsWith('/'));
  const inMemory = names.filter((name) => name.startsWith(IN_MEMORY));
  return [
    ...others,
    ...noteOnNames(names.filter((name) => !name.startsWith(IN_MEMORY)).map((name) => join(path, name)), OTHERS_IN_TMP),
    ...(memory ? noteOnNames(inMemory.map((name) => join(memory, name.slice(IN_MEMORY.length))), `Other names in ${memory} work.`) : []),
  ];
}

/**
 * For a project that lies in a closed folder: makes folders in `above` that look like the ones on the way to it, with nothing
 * else in them. Returns the one for a path, or null if there is none.
 */
export function showWay(above: string, project: string): (path: string) => string | null {
  const way = join(above, project);
  try {
    if (!lstatSync(way, { throwIfNoEntry: false })) {
      mkdirSync(dirname(way), { recursive: true, mode: 0o700 });
      symlinkSync(project, way);
    }
  } catch {
    // Another command of the session may have made it just now.
  }
  return (path) => (existsSync(join(above, path)) ? join(above, path) : null);
}

/** Deletes something that lies in a folder commands can't replace, while they may still be at work in it. */
export async function removeWithContents(path: string): Promise<void> {
  if (!lstatSync(path, { throwIfNoEntry: false })) return;
  const folder = openFolder(realpathSync(dirname(path)));
  try {
    await folder.removeAll(basename(path), 'evenLocked');
  } finally {
    folder.close();
  }
}

/** Deletes what the commands of a session have left in `/tmp` and in shared memory, unless something else has its name by now. */
async function removeFromTmp(folder: string): Promise<void> {
  const { names, memory } = sharedTmp(folder);
  let lines: string[];
  try {
    if (lstatSync(folder).isSymbolicLink()) return;
    lines = readFileSync(names, 'utf8').split('\n');
  } catch {
    return;
  }
  for (const line of new Set(lines)) {
    const [, id, listed] = /^(\S+) (.+)$/.exec(line) ?? [];
    if (!id || !listed) continue;
    const isInMemory = listed.startsWith(IN_MEMORY);
    const place = isInMemory ? memory : TMP;
    if (!place) continue;
    const path = join(place, unescaped(isInMemory ? listed.slice(IN_MEMORY.length) : listed));
    if (dirname(path) === place && idOf(path) === id) await removeWithContents(path);
  }
}

/** The folders that `links` lead to. */
const sharedBy = (all: string, links: readonly Dirent[]): ReadonlySet<string> =>
  new Set(links.flatMap((link) => (link.isSymbolicLink() ? linkedTo(join(all, link.name)) ?? [] : [])));

/** What is being deleted has a name that no session can have. */
const DISCARDED = '.old-';

/** Moves a folder in GoodVibes' data away, so that its name is free. Returns where it is now, or null if it isn't there. */
function moveAway(folder: string, all: string): string | null {
  const old = join(all, `${DISCARDED}${randomUUID()}`);
  try {
    mkdirSync(all, { recursive: true, mode: 0o700 });
    // It is called after the path that the folder has until now.
    const tmux = tmuxFolder(join(realpathSync(all), basename(folder)));
    if (lstatSync(tmux, { throwIfNoEntry: false })?.uid === process.getuid?.()) noteInTmp(folder, tmux);
    renameSync(folder, old);
    return old;
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return null;
    throw err;
  }
}

async function deleteFolder(folder: string): Promise<void> {
  await removeFromTmp(folder);
  await removeWithContents(folder);
}

/**
 * Moves another folder in GoodVibes' data to where the next start of GoodVibes deletes it: see `removeOldSessionFolders`.
 * Its name is free at once.
 */
export function putAside(folder: string, dataDir?: string): string {
  const old = join(allSessions(dataDir), `${DISCARDED}${randomUUID()}`);
  mkdirSync(old, { recursive: true, mode: 0o700 });
  // A folder can only be moved to another one by who may write to it, and not while a program has locked it.
  const above = openFolder(realpathSync(dirname(folder)));
  try {
    above.unlock(basename(folder));
  } finally {
    above.close();
  }
  chmodSync(folder, 0o700);
  // Not in the place of a session's folder: what a program has put in here would count as GoodVibes' list of files in `/tmp`.
  renameSync(folder, join(old, 'folder'));
  return old;
}

/** Deletes another folder in GoodVibes' data. If that is cut short, the next start of GoodVibes goes on with it. */
export async function discardFolder(folder: string, dataDir?: string): Promise<void> {
  if (existsSync(folder)) await deleteFolder(putAside(folder, dataDir));
}

/** Deletes the folder of a session that has been deleted, unless an agent it started still has it. */
export async function removeSessionFolder(sessionId: string, dataDir?: string): Promise<void> {
  const all = allSessions(dataDir);
  const link = join(all, nameOf(sessionId));
  const name = sessionId ? linkedTo(link) : null;
  if (name === null) return;
  unlinkSync(link);
  if (sharedBy(all, entriesOf(all)).has(name)) return;
  const old = moveAway(join(all, name), all);
  if (old) await deleteFolder(old);
}

/** Something else in GoodVibes' data can have such a folder too, under its own path there. It lasts as long as that. */
const isOfOther = (name: string, dataDir?: string): boolean => name.includes('%2F') && existsSync(join(dataFolder(dataDir), decodeURIComponent(name)));

/**
 * Deletes the folders that belong to none of the sessions there are, and what the others have in `/tmp` for tmux and don't use.
 * From the call on, a program that starts gets a new one, also under a name that is there from the last time.
 */
export async function removeOldSessionFolders(sessionIds: () => ReadonlySet<string>, dataDir?: string): Promise<void> {
  const all = allSessions(dataDir);
  const entries = entriesOf(all);
  if (entries.length === 0) return;
  const forTmux = new Set(entriesOf(TMP).flatMap(({ name }) => (name.startsWith(FOR_TMUX) ? [name] : [])));
  if (forTmux.size > 0) {
    const real = realpathSync(all);
    for (const { name } of entries) if (forTmux.has(basename(tmuxFolder(join(real, name))))) removeUnusedTmux(join(real, name));
  }
  const kept = new Set([...sessionIds()].map(nameOf));
  const old = entries.filter(({ name }) => !kept.has(name) && !isOfOther(name, dataDir));
  const shared = sharedBy(all, entries.filter((entry) => !old.includes(entry)));
  // All of them before the first is deleted: until then this doesn't let anything else run.
  const discarded = old.flatMap(({ name }) => {
    if (shared.has(name)) return [];
    const folder = join(all, name);
    return (name.startsWith(DISCARDED) ? folder : moveAway(folder, all)) ?? [];
  });
  // One that can't be deleted now is tried again at the next start.
  for (const folder of discarded) await deleteFolder(folder).catch(() => {});
}

/** What the commands of a session see of its folder. */
export function sessionMounts(folder: string): readonly Mount[] {
  const runtime = process.env['XDG_RUNTIME_DIR']?.trim() ?? '';
  return [
    { kind: 'bind', source: join(folder, 'tmp'), path: '/tmp', folder: true },
    { kind: 'bind', source: join(folder, 'shm'), path: '/dev/shm', folder: true },
    ...(/^\/run\/user\/\d+$/.test(runtime) ? [{ kind: 'bind' as const, source: join(folder, 'run'), path: runtime, folder: true }] : []),
  ];
}

/**
 * Top folders that belong to the computer, or that a command gets in another way. Every other one is the person's, except
 * for hidden ones: `/.snapshots` can hold older copies of the home folder with everything that is protected in it.
 */
const SYSTEM_FOLDERS: ReadonlySet<string> = new Set([
  'bin', 'boot', 'dev', 'efi', 'etc', 'gnu', 'home', 'lib', 'lib32', 'lib64', 'libx32', 'lost+found', 'nix', 'opt', 'ostree',
  'proc', 'root', 'run', 'sbin', 'snap', 'swap', 'sys', 'sysroot', 'tmp', 'usr', 'var',
]);
const isOfPerson = (name: string): boolean => !SYSTEM_FOLDERS.has(name) && !name.startsWith('.');

function entriesOf(folder: string): Dirent[] {
  try {
    return readdirSync(folder, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** The home folder and the other places for a person's files, such as `/mnt`, `/srv`, `/data` and `/home/data`. */
export function foldersOfPerson(home: string): readonly string[] {
  // On a Mac, the top folders are the computer's.
  const others = process.platform === 'darwin'
    ? ['/Volumes', '/Users/Shared']
    : [...entriesOf('/').flatMap((entry) => (entry.isDirectory() && isOfPerson(entry.name) ? [`/${entry.name}`] : [])), '/run/media'];
  // A place that holds the home folder would show it as it is.
  const isApart = (path: string): boolean => !(home && isPathAtOrInside(home, path));
  // A drive can be there too, between the home folders.
  const homes = process.platform === 'darwin' ? '/Users' : '/home';
  const inHomes = entriesOf(homes).flatMap((entry) => {
    const path = `${homes}/${entry.name}`;
    return entry.isDirectory() && !entry.name.startsWith('.') && !others.includes(path) && isApart(path) && isPlaceInHomes(path) ? [path] : [];
  });
  return [
    ...(home && !isProtectedCoverRoot(home) ? [home] : []),
    ...[...others, '/var/tmp'].filter((path) => isApart(path) && existsSync(path)),
    ...inHomes,
  ];
}

/** Those of these paths that a program with the folder of a session doesn't see anyway. */
export function outOfSight(paths: readonly string[]): readonly string[] {
  if (paths.length === 0) return paths;
  const inSight = foldersOfPerson(realpathSync(process.env['HOME']?.trim() || homedir()));
  return paths.filter((path) => !inSight.some((folder) => isPathAtOrInside(path, folder)));
}

/** Links that lead to folders a command sees: the ones at the top of the computer, and `more`. */
export function linksToFolders(more: readonly string[], isShown: (path: string) => boolean): readonly Mount[] {
  const links = entriesOf('/').flatMap((entry) => (entry.isSymbolicLink() && isOfPerson(entry.name) ? [`/${entry.name}`] : []));
  return [...links, ...more.map((path) => resolve(path))].flatMap((path) => {
    try {
      const source = realpathSync(path);
      return source !== path && isShown(source) && !isShown(path) ? [{ kind: 'symlink' as const, source, path }] : [];
    } catch {
      return [];
    }
  });
}
