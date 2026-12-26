import { randomUUID } from 'node:crypto';
import {
  chmodSync, closeSync, copyFileSync, cpSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync,
  readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { removeTreeSync, syncDirectoryBestEffort, writeFileAtomic } from './fs-safety.ts';
import { putAside } from './session-folder.ts';

/*
 * Replaces files of a GoodVibes home folder in one step: after a crash or a power cut the folder holds either all of the
 * old files or, from the next start on, all of the new ones.
 *
 * Everything new is first written into a folder of its own inside the home folder. Renaming that folder to `READY` is
 * the one step that decides. From then on the new files only have to be put in their places, and whoever claims the
 * home folder next goes on with that where it was cut off.
 */
const PREPARING = '.import-preparing';
const READY = '.import-ready';
const PLAN = 'plan.json';
const FILES = 'files';
/** What a file from another disk is called after its name until it is whole. */
const COPY = '.goodvibes-copy';
const SQLITE_COMPANIONS = ['-wal', '-shm', '-journal'] as const;

/** Names in the home folder that belong to the replacement itself. */
export const HOME_REPLACEMENT_NAMES: readonly string[] = [PREPARING, READY];

/** Whether new files lie ready that have not all been put in their places yet. */
export function isHomeReplacementReady(homeDir: string): boolean {
  return existsSync(join(homeDir, READY));
}

/**
 * Makes the empty folder for the new files. What lies in it when `commitHomeReplacement` runs takes the place of what the
 * home folder has under the same name.
 */
export function prepareHomeReplacement(homeDir: string): string {
  dropHomeReplacement(homeDir);
  const files = join(homeDir, PREPARING, FILES);
  mkdirSync(files, { recursive: true, mode: 0o700 });
  return files;
}

/** Drops new files that were not committed. */
export function dropHomeReplacement(homeDir: string): void {
  removeTreeSync(join(homeDir, PREPARING));
}

function refuseWhatIsInTheWay(target: string, isFolderWanted: boolean): void {
  const there = lstatSync(target, { throwIfNoEntry: false });
  if (!there || (!there.isSymbolicLink() && there.isDirectory() === isFolderWanted)) return;
  const kind = there.isSymbolicLink() ? 'a link' : there.isDirectory() ? 'a folder' : 'not a folder';
  throw new Error(`"${target}" is ${kind} and in the way. Move it somewhere else first. Nothing has been changed.`);
}

function checkTree(from: string, to: string, whole: ReadonlySet<string>): void {
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = join(from, entry.name);
    const target = join(to, entry.name);
    // One link takes the place of another.
    if (entry.isSymbolicLink() && lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) continue;
    refuseWhatIsInTheWay(target, entry.isDirectory());
    if (entry.isDirectory() && !whole.has(source)) checkTree(source, target, whole);
  }
}

function syncFile(path: string): void {
  const fd = openSync(path, 'r+');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function syncTree(dir: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) syncTree(join(dir, entry.name));
    else if (entry.isFile()) syncFile(join(dir, entry.name));
  }
  syncDirectoryBestEffort(dir);
}

/**
 * Puts the prepared files in their places, and takes away the files named in `remove`. A folder in `whole`, named with the
 * ones above it, takes the place of the old one with everything in it. Other folders keep what the new files don't have.
 */
export function commitHomeReplacement(homeDir: string, remove: readonly string[], whole: readonly string[] = []): void {
  const preparing = join(homeDir, PREPARING);
  const files = join(preparing, FILES);
  checkTree(files, homeDir, new Set(whole.map((name) => join(files, name))));
  for (const name of remove) refuseWhatIsInTheWay(join(homeDir, name), false);
  writeFileAtomic(join(preparing, PLAN), JSON.stringify({ version: 1, remove, whole }));
  syncTree(preparing);
  renameSync(preparing, join(homeDir, READY));
  syncDirectoryBestEffort(homeDir);
  finishHomeReplacement(homeDir);
}

function moveTree(from: string, to: string): void {
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = join(from, entry.name);
    const target = join(to, entry.name);
    if (entry.isDirectory()) {
      mkdirSync(target, { recursive: true, mode: 0o700 });
      moveTree(source, target);
      continue;
    }
    try {
      renameSync(source, target);
    } catch (err) {
      // A folder of the home folder may lie on another disk.
      if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
      // Always the same name, so that a copy that was cut off is written over.
      const copy = `${target}${COPY}`;
      rmSync(copy, { force: true });
      if (entry.isSymbolicLink()) {
        symlinkSync(readlinkSync(source), copy);
      } else {
        copyFileSync(source, copy);
        chmodSync(copy, statSync(source).mode & 0o777);
        syncFile(copy);
      }
      renameSync(copy, target);
    }
  }
  syncDirectoryBestEffort(to);
}

/** Puts a new folder in the place of the old one as a whole. Cut off anywhere, the next call goes on with it. */
function replaceFolder(source: string, target: string, homeDir: string): void {
  if (!existsSync(source)) return;
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  try {
    if (existsSync(target)) putAside(target, homeDir);
    renameSync(source, target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
    const copy = join(dirname(target), '.new');
    const old = join(dirname(target), `.old-${randomUUID()}`);
    removeTreeSync(copy);
    cpSync(source, copy, { recursive: true, verbatimSymlinks: true });
    syncTree(copy);
    if (existsSync(target)) renameSync(target, old);
    renameSync(copy, target);
    removeTreeSync(source);
    try {
      removeTreeSync(old);
    } catch {
      // A program has taken away the right to delete something in it. It is in nobody's way.
    }
  }
  syncDirectoryBestEffort(dirname(target));
}

interface Plan {
  readonly remove: readonly string[];
  readonly whole: readonly string[];
}

const areNames = (names: unknown, isOne: (name: string) => boolean): names is readonly string[] =>
  Array.isArray(names) && names.every((name) => typeof name === 'string' && isOne(name));

/** A folder within one of the folders of the home folder. */
const isInnerFolder = (name: string): boolean => {
  const parts = name.split('/');
  return parts.length > 1 && !name.includes('\0') && parts.every((part) => part !== '' && part !== '.' && part !== '..');
};

function readPlan(ready: string): Plan {
  const plan: unknown = JSON.parse(readFileSync(join(ready, PLAN), 'utf8'));
  const { remove, whole = [] } = plan && typeof plan === 'object' ? plan as Partial<Record<keyof Plan, unknown>> : {};
  if (!areNames(remove, (name) => /^\w[\w.-]*$/.test(name)) || !areNames(whole, isInnerFolder)) throw new Error(`Malformed ${PLAN} in "${ready}"`);
  return { remove, whole };
}

/**
 * Finishes a replacement that was cut off, and drops one that never got as far as `READY`.
 * Only for a process that has claimed the home folder, before anything in it is opened.
 */
export function finishHomeReplacement(homeDir: string): void {
  dropHomeReplacement(homeDir);
  const ready = join(homeDir, READY);
  if (!existsSync(ready)) return;
  const files = join(ready, FILES);
  const { remove, whole } = readPlan(ready);
  for (const name of remove) rmSync(join(homeDir, name), { force: true });
  // The log of an old database must be gone before the new one is there. A database that is no longer among the new
  // files is in its place already, and what lies beside it is its own.
  for (const name of readdirSync(files)) {
    if (!name.endsWith('.db')) continue;
    for (const companion of SQLITE_COMPANIONS) rmSync(join(homeDir, `${name}${companion}`), { force: true });
  }
  syncDirectoryBestEffort(homeDir);
  for (const name of whole) replaceFolder(join(files, name), join(homeDir, name), homeDir);
  moveTree(files, homeDir);
  // Renamed back first, so that a cut in the middle of the deletion leaves nothing that looks ready.
  renameSync(ready, join(homeDir, PREPARING));
  syncDirectoryBestEffort(homeDir);
  dropHomeReplacement(homeDir);
}
