import { closeSync, fstatSync, lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { openFolder, Pace, readProcesses, TO_READ, type HeldFolder } from '@goodvibes/sandbox';
import { readAndClose } from './held-files.ts';

/** What is left when GoodVibes is ended by force. Before version 4.5.0 it had all its temporary files in the Git folder. */
const LEFT = /^(?:gv-git-idx-\w+|gv-hunk-[\w-]+\.patch|gv-(?:index|try)-[\w-]+)$/;
/** A file that was put aside while Git brought an older one back. As long as it has another name too, it is not the only copy. */
const PUT_ASIDE = /^gv-revert-[\w-]+$/;

const LOCK = 'index.lock';

/** Whether it is a lock of GoodVibes itself, and the process that made it is gone. */
function isLockOfNobody(folder: HeldFolder): boolean {
  try {
    const text = readAndClose(folder.open(LOCK, TO_READ))?.toString() ?? '';
    const pid = /^GoodVibes (\d+)\n$/.exec(text)?.[1];
    if (pid !== undefined) process.kill(Number(pid), 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

const looked = new Set<string>();

/** Clears up in a Git folder, once per start of GoodVibes. What a Git still works with stays until the next one. */
export function clearLeftovers(gitDir: string): void {
  if (looked.has(gitDir)) return;
  looked.add(gitDir);
  // Nothing waits for it.
  void clear(gitDir).catch(() => {});
}

async function clear(gitDir: string): Promise<void> {
  const folder = openFolder(gitDir);
  try {
    // Git itself leaves such a lock when it is killed. That one may still be in use, so it stays, and whoever is stopped by it says so.
    if (folder.has(LOCK) && isLockOfNobody(folder)) folder.remove(LOCK);
    const left = (await folder.entries()).map(({ name }) => name).filter((name) => {
      if (!LEFT.test(name) && !PUT_ASIDE.test(name)) return false;
      const { ctimeMs, nlink } = lstatSync(join(gitDir, name));
      return ctimeMs < performance.timeOrigin && (LEFT.test(name) || nlink > 1);
    });
    if (left.length === 0) return;
    // macOS doesn't show with what its own Git works.
    const isGit = /^(?:\S*\/)?git\s/;
    const running = (await readProcesses()).filter(({ startedAt }) => startedAt < performance.timeOrigin).map(({ variables }) => variables);
    for (const name of left) {
      if (!running.some((variables) => variables.includes(name) || (process.platform === 'darwin' && isGit.test(variables)))) await folder.removeAll(name);
    }
  } finally {
    folder.close();
  }
}

/** Deletes a file if there is nothing in it. */
function removeIfEmpty(folder: HeldFolder, name: string): boolean {
  const fd = folder.open(name, TO_READ);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.size > 0) return false;
  } finally {
    closeSync(fd);
  }
  folder.remove(name);
  return true;
}

const PART_OF_OBJECTS = /^[0-9a-f]{2}$/;

async function clearEmptyObjects(top: HeldFolder, gitFolder: string): Promise<ReadonlySet<string>> {
  const lost = new Set<string>();
  const pace = new Pace();
  const objects = join(gitFolder, 'objects');
  for (const part of readdirSync(objects)) {
    if (!PART_OF_OBJECTS.test(part)) continue;
    const empty = readdirSync(join(objects, part)).filter((name) => lstatSync(join(objects, part, name), { throwIfNoEntry: false })?.size === 0);
    if (empty.length > 0) {
      const all = top.folder('objects');
      const folder = all.folder(part);
      try {
        for (const name of empty) if (removeIfEmpty(folder, name)) lost.add(`${part}${name}`);
      } finally {
        folder.close();
        all.close();
      }
    }
    if (pace.isDue()) await pace.rest();
  }
  return lost;
}

async function clearEmptyRefs(folder: HeldFolder): Promise<void> {
  for (const entry of await folder.entries()) {
    if (entry.isDirectory()) {
      const below = folder.folder(entry.name);
      try {
        await clearEmptyRefs(below);
      } finally {
        below.close();
      }
    } else if (entry.isFile()) removeIfEmpty(folder, entry.name);
  }
}

async function clearEmpty(gitFolder: string): Promise<ReadonlySet<string>> {
  const top = openFolder(gitFolder);
  try {
    if (lstatSync(join(gitFolder, 'refs', 'goodvibes'), { throwIfNoEntry: false })?.isDirectory()) {
      const refs = top.folder('refs');
      const own = refs.folder('goodvibes');
      try {
        await clearEmptyRefs(own);
      } finally {
        own.close();
        refs.close();
      }
    }
    return await clearEmptyObjects(top, gitFolder);
  } finally {
    top.close();
  }
}

const cleared = new Map<string, Promise<ReadonlySet<string>>>();

/**
 * Deletes what a power cut has emptied in a Git folder, once per start of GoodVibes: stored files, and the refs of GoodVibes
 * itself. Git takes an empty object for one that is stored already, so each checkpoint and each commit with the same
 * content would lack it, and an empty ref keeps `git gc` and `git fetch` from working. Returns the names of the objects.
 */
export function clearEmptyFiles(gitFolder: string): Promise<ReadonlySet<string>> {
  let lost = cleared.get(gitFolder);
  if (!lost) {
    lost = clearEmpty(gitFolder).catch(() => new Set<string>());
    cleared.set(gitFolder, lost);
  }
  return lost;
}
