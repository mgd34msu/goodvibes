import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, statSync, symlinkSync, unlinkSync, type Dirent } from 'node:fs';
import { chmod, readdir } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { removeTree } from './fs-safety.ts';
import type { Mount } from './mounts.ts';
import { isPathAtOrInside, isProtectedCoverRoot, listStandInRoots } from './paths.ts';

/**
 * The folder of one session that its commands see as `/tmp`. It lies on disk beside GoodVibes' data and lasts as long as
 * the session, so that what one command leaves there is still there for the next one, also after a restart. The same
 * goes for `/dev/shm` and the folder in `/run/user`, where programs also put what is only for now.
 */
const PARTS = ['tmp', 'shm', 'run'] as const;

/** Where the folders of all sessions are. `dataDir` is where GoodVibes keeps its data. */
const allSessions = (dataDir?: string): string => {
  const [standIns = ''] = dataDir ? [] : listStandInRoots();
  return join(dataDir ?? dirname(standIns), 'session-tmp');
};

const nameOf = (sessionId: string): string => encodeURIComponent(sessionId).replaceAll('.', '%2E');

/** Makes the folder of a session if it isn't there yet. Undefined where that isn't possible. */
export function sessionFolder(sessionId: string, dataDir?: string): string | undefined {
  if (!sessionId) return undefined;
  try {
    const folder = join(allSessions(dataDir), nameOf(sessionId));
    if (PARTS.every((part) => existsSync(join(folder, part)))) return realpathSync(folder);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    for (const part of PARTS) {
      mkdirSync(join(folder, part), { recursive: true, mode: 0o700 });
      // Programs expect `/tmp` to look like this. Nobody else gets through the folder above it.
      if (part !== 'run') chmodSync(join(folder, part), 0o1777);
    }
    return realpathSync(folder);
  } catch {
    return undefined;
  }
}

/** The folder of a session if it is there already. */
export function madeSessionFolder(sessionId: string, dataDir?: string): string | undefined {
  const folder = join(allSessions(dataDir), nameOf(sessionId));
  return sessionId && existsSync(folder) ? realpathSync(folder) : undefined;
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
 * program has them. `above` is for `showWay`.
 */
export interface SharedTmp {
  readonly path: string;
  readonly names: string;
  readonly taken: string;
  readonly pool: string;
  readonly poolInTmp: string | null;
  readonly above: string;
}

const TMP = '/tmp';
const NS = 1_000_000_000n;

/** A name from one of the helper's lists. */
const unescaped = (name: string): string => name.replace(/\\(.)/g, (_, char: string) => (char === 'n' ? '\n' : char));

const diskOf = (path: string): number | null => statSync(path, { throwIfNoEntry: false })?.dev ?? null;

export const sharedTmp = (folder: string): SharedTmp => ({
  path: TMP,
  names: join(folder, 'tmp-names'),
  taken: join(folder, `taken-${randomUUID()}`),
  pool: join(folder, 'new'),
  poolInTmp: diskOf(folder) === diskOf(TMP) ? null : join(TMP, `.goodvibes-${process.getuid?.() ?? 0}`),
  above: join(folder, 'above'),
});

/**
 * What to say with the output of a command that wanted to use names in `/tmp` which something else has. What the helper has
 * to say about the worktrees of a repository is in the same file, and begins with a whole path.
 */
export function noteOnTaken({ path, taken }: SharedTmp): readonly string[] {
  let text: string;
  try {
    text = readFileSync(taken, 'utf8');
    unlinkSync(taken);
  } catch {
    return [];
  }
  const lines = text.split('\n').filter(Boolean).map(unescaped);
  const others = lines.filter((line) => line.startsWith('/'));
  const names = lines.filter((line) => !line.startsWith('/')).map((name) => join(path, name));
  if (names.length === 0) return others;
  const [is, it] = names.length === 1 ? ['belongs', 'it'] : ['belong', 'them'];
  return [...others, `${names.join(', ')} ${is} to another session or program, so this command could not use ${it}. $TMPDIR is a folder of this session's own, and other names in ${path} work too.`];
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

/** Lets the owner change every folder in `folder`: Go, for one, takes that right away from the folders of its packages. */
async function openUp(folder: string): Promise<void> {
  await chmod(folder, 0o700);
  for (const entry of await readdir(folder, { withFileTypes: true })) if (entry.isDirectory()) await openUp(join(folder, entry.name));
}

export async function removeWithContents(path: string): Promise<void> {
  try {
    await removeTree(path);
  } catch (err) {
    if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) throw err;
    await openUp(path);
    await removeTree(path);
  }
}

/** Deletes what the commands of a session have left in `/tmp`, unless something else has its name by now. */
async function removeFromTmp(folder: string): Promise<void> {
  let lines: string[];
  try {
    if (lstatSync(folder).isSymbolicLink()) return;
    lines = readFileSync(sharedTmp(folder).names, 'utf8').split('\n');
  } catch {
    return;
  }
  for (const line of new Set(lines)) {
    const [, id, name] = /^(\S+) (.+)$/.exec(line) ?? [];
    if (!id || !name) continue;
    const path = join(TMP, unescaped(name));
    const st = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (st && dirname(path) === TMP && `${st.ino}.${st.birthtimeNs / NS}.${st.birthtimeNs % NS}` === id) await removeWithContents(path);
  }
}

/** The folders that `links` lead to. */
const sharedBy = (all: string, links: readonly Dirent[]): ReadonlySet<string> =>
  new Set(links.flatMap((link) => {
    try {
      return link.isSymbolicLink() ? [readlinkSync(join(all, link.name))] : [];
    } catch {
      return [];
    }
  }));

/** What is being deleted has a name that no session can have. */
const DISCARDED = '.old-';

/** Moves a folder in GoodVibes' data away, so that its name is free. Returns where it is now, or null if it isn't there. */
function moveAway(folder: string, all: string): string | null {
  const old = join(all, `${DISCARDED}${randomUUID()}`);
  try {
    mkdirSync(all, { recursive: true, mode: 0o700 });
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
  // A folder can only be moved to another one by who may write to it.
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
  if (!sessionId || sharedBy(all, entriesOf(all)).has(nameOf(sessionId))) return;
  const old = moveAway(join(all, nameOf(sessionId)), all);
  if (old) await deleteFolder(old);
}

/**
 * Deletes the folders that belong to none of the sessions there are. From the call on, a program that starts gets a new
 * one, also under a name that is there from the last time. Returns false when something is still there.
 */
export async function removeOldSessionFolders(sessionIds: () => ReadonlySet<string>, dataDir?: string): Promise<boolean> {
  const all = allSessions(dataDir);
  const entries = entriesOf(all);
  if (entries.length === 0) return true;
  const kept = new Set([...sessionIds()].map(nameOf));
  const old = entries.filter((entry) => !kept.has(entry.name));
  const shared = sharedBy(all, entries.filter((entry) => !old.includes(entry)));
  // All of them before the first is deleted: until then this doesn't let anything else run.
  const discarded = old.flatMap(({ name }) => {
    if (shared.has(name)) return [];
    const folder = join(all, name);
    return (name.startsWith(DISCARDED) ? folder : moveAway(folder, all)) ?? [];
  });
  let isDone = true;
  // One that can't be deleted now is tried again at the next start.
  for (const folder of discarded) await deleteFolder(folder).catch(() => { isDone = false; });
  return isDone;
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

/** The home folder and the other places for a person's files, such as `/mnt`, `/srv` and `/data`. */
export function foldersOfPerson(home: string): readonly string[] {
  // On a Mac, the top folders are the computer's.
  const others = process.platform === 'darwin'
    ? ['/Volumes', '/Users/Shared']
    : [...entriesOf('/').flatMap((entry) => (entry.isDirectory() && isOfPerson(entry.name) ? [`/${entry.name}`] : [])), '/run/media'];
  return [
    ...(home && !isProtectedCoverRoot(home) ? [home] : []),
    // A place that holds the home folder would show it as it is.
    ...[...others, '/var/tmp'].filter((path) => !(home && isPathAtOrInside(home, path)) && existsSync(path)),
  ];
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
