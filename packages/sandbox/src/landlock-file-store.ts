import { accessSync, closeSync, constants, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, writeFileSync, type Stats } from 'node:fs';
import { rm, rmdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { startForAfterEnd } from './backends.ts';
import { remembered } from './paths.ts';
import { keepsAll } from './sync-tree.ts';

/*
 * With Landlock, what a command makes beside something closed comes from a store of files, folders and pipes that have their
 * rights already: only then can a new program be started. Nothing can be moved from one disk to another, or from one mount to
 * another, so a project that lies on another one than GoodVibes' data and `/tmp` needs a store there, for as long as the command runs.
 */

/** The top folder of each mount. */
const mountedAt = (): ReadonlySet<string> => new Set(readFileSync('/proc/self/mountinfo', 'utf8').split('\n').map((line) =>
  (line.split(' ', 5)[4] ?? '').replace(/\\([0-7]{3})/g, (_, code: string) => String.fromCharCode(Number.parseInt(code, 8)))));

const isOwn = (st: Stats, notForOthers: number): boolean =>
  st.isDirectory() && st.uid === process.getuid?.() && (st.mode & 0o300) === 0o300 && (st.mode & notForOthers) === 0;

const isOwnFolder = (path: string, notForOthers: number): boolean => {
  const st = lstatSync(path, { throwIfNoEntry: false });
  return st !== undefined && isOwn(st, notForOthers);
};

/** Whether nobody but the person can change what is in it. */
export const isPlaceForFolders = (path: string): boolean => isOwnFolder(path, 0o022);

const OWN = `goodvibes-${process.getuid?.() ?? 0}`;

/** What tells which folders lie together on one disk and in one mount, and how far up from one of them the person may make something there. */
function disks() {
  const mounts = mountedAt();
  const diskOf = remembered((path: string): string | null => {
    const st = statSync(path, { throwIfNoEntry: false });
    if (!st) return null;
    let mount = path;
    while (!mounts.has(mount) && mount !== '/') mount = dirname(mount);
    return `${st.dev} ${mount}`;
  });
  const isOpen = (path: string, disk: string): boolean => diskOf(path) === disk && isOwnFolder(path, 0);
  const highestFrom = (folder: string, disk: string): string => {
    let highest = folder;
    for (let above = dirname(folder); above !== highest && isOpen(above, disk); above = dirname(above)) highest = above;
    return highest;
  };
  return { diskOf, isOpen, highestFrom };
}

/**
 * A place for a store on the disk of each of these folders, except for the disks of the ones in `ready`. It lies as far up as
 * the person may make something: there nobody sees it in the project. Otherwise it is in the Git folder.
 */
export function storesOnOtherDisks(folders: readonly string[], ready: readonly string[]): readonly string[] {
  if (folders.length === 0) return [];
  const { diskOf, isOpen, highestFrom } = disks();
  const done = new Set(ready.map(diskOf));
  const places: string[] = [];
  for (const folder of folders) {
    const disk = diskOf(folder);
    if (disk === null || done.has(disk)) continue;
    done.add(disk);
    const highest = highestFrom(folder, disk);
    const git = join(folder, '.git');
    places.push(highest === folder && isOpen(git, disk) ? join(git, OWN) : join(highest, `.${OWN}`));
  }
  return places;
}

/**
 * The same for the folders of a command's own (`disk-backed-folders.ts`): one place for all on the same disk. There is none on a drive in
 * the network, one without second names or one that can only be read, nor where nothing belongs to the person or something else has
 * the name.
 */
export function placesOnOtherDisks(): (folder: string) => string | undefined {
  let all: ReturnType<typeof disks> | undefined;
  const places = new Map<string, string>();
  return remembered((folder: string): string | undefined => {
    try {
      const { diskOf, isOpen, highestFrom } = all ??= disks();
      const disk = diskOf(folder);
      if (disk === null) return undefined;
      const known = places.get(disk);
      if (known !== undefined || !isOpen(folder, disk) || !keepsAll(folder)) return known;
      const highest = highestFrom(folder, disk);
      const place = join(highest, `.${OWN}`);
      accessSync(highest, constants.W_OK);
      if (lstatSync(place, { throwIfNoEntry: false }) && !isPlaceForFolders(place)) return undefined;
      places.set(disk, place);
      return place;
    } catch {
      return undefined;
    }
  });
}

/** `flock` of an open folder. */
export type Lock = (fd: number, how: number) => boolean;
const [ALONE, WITHOUT_WAITING] = [2, 4];

/** Whether nobody has it locked. The disk can be shared with a container, where processes have other numbers. */
function isLeft(path: string, lock: Lock): boolean {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY);
  } catch {
    // Another command has just cleared it away.
    return false;
  }
  try {
    return lock(fd, ALONE | WITHOUT_WAITING);
  } finally {
    closeSync(fd);
  }
}

function isRunning(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch (err) {
    return err instanceof Error && 'code' in err && err.code === 'EPERM';
  }
}

/** The places that are cleared as soon as GoodVibes has ended, however that happens. */
const seenTo = new Set<string>();
/** What the names of all its stores begin with. One in a container can have the same process number. */
const own = `${process.pid}-${Date.now()}`;
let made = 0;

interface OwnStore {
  readonly at: string;
  /** Takes it away, and the place with the last one. */
  readonly end: () => void;
}

/** Null if it can't be there. Throws also if the last command there takes the place away meanwhile. */
function tryToMake(place: string, lock: Lock): OwnStore | null {
  try {
    mkdirSync(place, { mode: 0o700 });
  } catch {
    // It is there, or it can't be made.
  }
  // On some disks, everything can be read by others.
  if (!isOwn(lstatSync(place), 0o022)) {
    void rmdir(place).catch(() => {});
    return null;
  }
  for (const name of readdirSync(place)) {
    const pid = /^(\d+)-\d+$/.exec(name)?.[1];
    if (pid && !isRunning(Number(pid)) && isLeft(join(place, name), lock)) void rm(join(place, name), { recursive: true, force: true }).catch(() => {});
  }
  const at = join(place, `${own}${made += 1}`);
  mkdirSync(at, { mode: 0o700 });
  const fd = openSync(at, constants.O_RDONLY | constants.O_DIRECTORY);
  lock(fd, ALONE);
  try {
    // The disk can be the one of a project.
    writeFileSync(join(at, '.gitignore'), '*\n');
  } catch {
    // The disk may be full. The command sees that itself.
  }
  if (!seenTo.has(place)) {
    seenTo.add(place);
    startForAfterEnd(['sh', '-c', 'cat > /dev/null; rm -rf "$1/$2"*; rmdir "$1"', 'sh', place, own]);
  }
  return {
    at,
    end: () => {
      closeSync(fd);
      void rm(at, { recursive: true, force: true }).then(() => rmdir(place)).catch(() => {});
    },
  };
}

/** Makes an empty store in such a place, where a helper for Landlock makes them too. Null if it can't be there. */
export function makeStore(place: string, lock: Lock): OwnStore | null {
  for (let left = 3; ; left -= 1) {
    try {
      return tryToMake(place, lock);
    } catch {
      if (left === 0) return null;
    }
  }
}
