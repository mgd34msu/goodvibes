/**
 * The other names of a file (hard links) in the folder of a project. A rule that goes by names, such as the one for files
 * with passwords, is about the file, so it holds for each of its names. A symbolic link says where it leads, but a file doesn't
 * say what else it is called: all folders have to be looked through for that. It is done when a file with several names is
 * used, and kept. `other_names` in the terminal's `ssh-files.ts` does the same on another computer.
 */
import { lstatSync, readdirSync, type Stats } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { Pace } from './cooperative-scheduling.ts';
import { realPath } from './paths.ts';

/** They hold files with several names by the thousand, and none of these is one that a person has given a file. */
const isSkipped = (folder: string, name: string): boolean => name === 'node_modules' || (name === 'objects' && /[\\/]\.git(?:$|[\\/])/.test(folder));

/** File systems note times in steps, and some of them, on another computer, by another clock. */
const UNSURE_MS = 2_000;

interface Walk {
  /** When it began, by the clock that files have, and by the one that never goes back. */
  readonly since: number;
  readonly begun: number;
  /** All names of each file with several, by its number. */
  readonly names: Promise<ReadonlyMap<number, readonly string[]>>;
}

/** By the folder and the number of its disk: no file has names on two of them. */
const walks = new Map<string, Walk>();
const KEPT_WALKS = 8;

function lookedAt(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

/** Whether it is a file that is also called something else, here or in any other folder. */
export function hasSeveralNames(path: string): boolean {
  const file = isAbsolute(path) ? lookedAt(path) : undefined;
  return file !== undefined && file.nlink > 1 && file.isFile();
}

function realFolder(folder: string): string {
  try {
    return realPath(folder);
  } catch {
    return folder;
  }
}

async function lookThrough(root: string, disk: number): Promise<ReadonlyMap<number, readonly string[]>> {
  const found = new Map<number, string[]>();
  const pace = new Pace();
  const folders = [realFolder(root)];
  for (let folder = folders.pop(); folder !== undefined; folder = folders.pop()) {
    if (lookedAt(folder)?.dev !== disk) continue;
    let entries;
    try {
      entries = readdirSync(folder, { withFileTypes: true });
    } catch {
      // Then nothing in it can be used either.
      continue;
    }
    for (const entry of entries) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) {
        if (!isSkipped(folder, entry.name)) folders.push(path);
      } else if (entry.isFile()) {
        const file = lookedAt(path);
        const known = file && found.get(file.ino);
        if (known) known.push(path);
        else if (file && file.nlink > 1) found.set(file.ino, [path]);
      }
      if (pace.isDue()) await pace.rest();
    }
  }
  return found;
}

function walkThrough(key: string, root: string, disk: number): Walk {
  const walk = { since: Date.now(), begun: performance.now(), names: lookThrough(root, disk) };
  walks.delete(key);
  walks.set(key, walk);
  for (const oldest of walks.keys()) {
    if (walks.size <= KEPT_WALKS) break;
    walks.delete(oldest);
  }
  return walk;
}

/**
 * What else a file is called below `root`: `file` is what was found at `path`. `askedAt`: when the work began that uses it.
 * Nothing older has to be known for that.
 */
export async function otherNamesOf(path: string, file: Stats, root: string, askedAt = performance.now()): Promise<readonly string[]> {
  if (!file.isFile() || file.nlink < 2) return [];
  const key = `${file.dev} ${root}`;
  let walk = walks.get(key) ?? walkThrough(key, root, file.dev);
  for (;;) {
    const names = (await walk.names).get(file.ino)?.filter((name) => {
      const now = lookedAt(name);
      return now?.ino === file.ino && now.dev === file.dev;
    }) ?? [];
    // One that it got since would have changed its time. Those outside of the folder aren't found.
    if (names.length === file.nlink || file.ctimeMs < walk.since - UNSURE_MS || walk.begun >= askedAt) {
      return names.filter((name) => name !== path);
    }
    const newest = walks.get(key);
    walk = newest && newest.begun >= askedAt ? newest : walkThrough(key, root, file.dev);
  }
}

/** The same for paths, the ones of files among them: what else each of these is called in any of the folders. */
export async function otherNamesIn(roots: readonly string[], paths: readonly string[]): Promise<ReadonlyMap<string, readonly string[]>> {
  const askedAt = performance.now();
  const others = new Map<string, readonly string[]>();
  for (const path of new Set(paths)) {
    const file = isAbsolute(path) ? lookedAt(path) : undefined;
    if (!file) continue;
    const names = new Set<string>();
    for (const root of new Set(roots)) {
      for (const name of await otherNamesOf(path, file, root, askedAt)) names.add(name);
      if (names.size + 1 >= file.nlink) break;
    }
    if (names.size > 0) others.set(path, [...names]);
  }
  return others;
}
