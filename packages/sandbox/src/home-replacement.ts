import { randomUUID } from 'node:crypto';
import {
  chmodSync, closeSync, copyFileSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync,
  renameSync, rmSync, statSync,
} from 'node:fs';
import { join } from 'node:path';
import { syncDirectoryBestEffort, writeFileAtomic } from './fs-safety.ts';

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
  rmSync(join(homeDir, PREPARING), { recursive: true, force: true });
}

function refuseWhatIsInTheWay(target: string, isFolderWanted: boolean): void {
  const there = lstatSync(target, { throwIfNoEntry: false });
  if (!there || (!there.isSymbolicLink() && there.isDirectory() === isFolderWanted)) return;
  const kind = there.isSymbolicLink() ? 'a link' : there.isDirectory() ? 'a folder' : 'not a folder';
  throw new Error(`"${target}" is ${kind} and in the way. Move it somewhere else first. Nothing has been changed.`);
}

function checkTree(from: string, to: string): void {
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    refuseWhatIsInTheWay(join(to, entry.name), entry.isDirectory());
    if (entry.isDirectory()) checkTree(join(from, entry.name), join(to, entry.name));
  }
}

function syncFile(path: string): void {
  const fd = openSync(path, 'r+');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function syncTree(dir: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) syncTree(join(dir, entry.name));
    else syncFile(join(dir, entry.name));
  }
  syncDirectoryBestEffort(dir);
}

/** Puts the prepared files in their places, and takes away the files named in `remove`. */
export function commitHomeReplacement(homeDir: string, remove: readonly string[]): void {
  const preparing = join(homeDir, PREPARING);
  checkTree(join(preparing, FILES), homeDir);
  for (const name of remove) refuseWhatIsInTheWay(join(homeDir, name), false);
  writeFileAtomic(join(preparing, PLAN), JSON.stringify({ version: 1, remove }));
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
      const copy = `${target}.tmp.${randomUUID().slice(0, 8)}`;
      copyFileSync(source, copy);
      chmodSync(copy, statSync(source).mode & 0o777);
      syncFile(copy);
      renameSync(copy, target);
    }
  }
  syncDirectoryBestEffort(to);
}

function readPlannedRemovals(ready: string): readonly string[] {
  const plan: unknown = JSON.parse(readFileSync(join(ready, PLAN), 'utf8'));
  const names: unknown = plan && typeof plan === 'object' ? Reflect.get(plan, 'remove') : undefined;
  if (!Array.isArray(names) || !names.every((name): name is string => typeof name === 'string' && /^\w[\w.-]*$/.test(name))) {
    throw new Error(`Malformed ${PLAN} in "${ready}"`);
  }
  return names;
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
  for (const name of readPlannedRemovals(ready)) rmSync(join(homeDir, name), { force: true });
  // The log of an old database must be gone before the new one is there. A database that is no longer among the new
  // files is in its place already, and what lies beside it is its own.
  for (const name of readdirSync(files)) {
    if (!name.endsWith('.db')) continue;
    for (const companion of SQLITE_COMPANIONS) rmSync(join(homeDir, `${name}${companion}`), { force: true });
  }
  syncDirectoryBestEffort(homeDir);
  moveTree(files, homeDir);
  // Renamed back first, so that a cut in the middle of the deletion leaves nothing that looks ready.
  renameSync(ready, join(homeDir, PREPARING));
  syncDirectoryBestEffort(homeDir);
  dropHomeReplacement(homeDir);
}
