/**
 * The places of the programs and folders of a release, and how what is in them is exchanged: for a new version, and back
 * for the version before. After a power cut at any moment the next start finds a whole program in every place and what is
 * still to be done.
 */
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { exchangePaths, isDiskFull, isMakerRunning, removeTreeSync, syncDirectoryBestEffort, writeFileAtomic } from '@goodvibes/sandbox';
import { RELEASE_PROGRAMS } from './archive-extract.ts';

/** What a release brings beside its programs. It belongs to them: the service hands out the web app it finds there. */
export const RELEASE_FOLDERS = ['web-dist', 'sdk'] as const;

const MAX_SIDECAR_VERSION_BYTES = 1_024;

export function normalizeVersion(raw: string): string {
  return raw.trim().replace(/^v/i, '');
}

export function isRealFolder(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
}

const keptOf = (place: string): string => `${place}.previous`;

/** Gives a program a second name. It has its own at every moment. */
export function giveSecondName(path: string, second: string): void {
  try {
    linkSync(path, second);
  } catch (err) {
    if (isDiskFull(err)) throw err;
    // A disk without links
    const part = `${second}.part`;
    try {
      copyFileSync(path, part, constants.COPYFILE_FICLONE);
      chmodSync(part, statSync(path).mode);
      const file = openSync(part, 'r+');
      try { fsyncSync(file); } finally { closeSync(file); }
      renameSync(part, second);
    } catch (copyErr) {
      rmSync(part, { force: true });
      throw copyErr;
    }
  }
}

export function readPreviousVersionSidecar(targetPath: string): string | undefined {
  const sidecarPath = `${targetPath}.previous.version`;
  try {
    const st = lstatSync(sidecarPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_SIDECAR_VERSION_BYTES) {
      return undefined;
    }
    const text = readFileSync(sidecarPath, 'utf8').trim();
    return text || undefined;
  } catch {
    return undefined;
  }
}

export function writePreviousVersionSidecar(targetPath: string, version: string): void {
  const sidecarPath = `${targetPath}.previous.version`;
  try {
    writeFileAtomic(sidecarPath, `${normalizeVersion(version)}\n`, { mode: 0o600, ensurePrivateParent: false });
  } catch {
    // Best-effort sidecar; lifecycle.json also records previousVersion
  }
}

export function removePreviousVersionSidecarBestEffort(targetPath: string): void {
  const sidecarPath = `${targetPath}.previous.version`;
  try {
    const st = lstatSync(sidecarPath);
    if (!st.isSymbolicLink() && st.isFile()) {
      unlinkSync(sidecarPath);
    }
  } catch {
    // Best-effort cleanup; ignore missing or unwritable sidecar
  }
}

// --- Back to the version before ---------------------------------------------------------------------------------------

export const asideOf = (path: string): string => `${path}.going-back`;

/** The desktop app on a Mac: a folder, but the service runs from inside it, so it may not be missing for a moment either. */
const isApp = (path: string): boolean => path.endsWith('.app');

/** Has two folders change places. `spare` is a name that is free. */
function exchange(one: string, other: string, spare: string): void {
  if (!exchangePaths(one, other)) {
    // A disk that can't do that in one step
    renameSync(one, spare);
    renameSync(other, one);
    renameSync(spare, other);
  }
  syncDirectoryBestEffort(dirname(one));
}

/**
 * Exchanges a program or a folder with the one that was kept of the version before. It can be repeated after a power cut
 * at any step, and a program is never missing from its place. The end looks like the beginning, so `done` writes down
 * that the one before is in place. `isBack`: the version that goes on with it is the one before.
 */
export function exchangeWithPrevious(path: string, isBack: boolean, done: () => void): void {
  if (isApp(path)) {
    // The version that runs is the one that is in place, as it runs from there.
    if (!isBack) exchange(path, keptOf(path), asideOf(path));
    done();
    return;
  }
  if (existsSync(keptOf(path))) {
    if (existsSync(path) && !existsSync(asideOf(path))) {
      if (isRealFolder(path)) renameSync(path, asideOf(path));
      else giveSecondName(path, asideOf(path));
    }
    renameSync(keptOf(path), path);
    syncDirectoryBestEffort(dirname(path));
  }
  done();
  keepAside(path);
}

export function keepAside(path: string): void {
  if (existsSync(asideOf(path))) renameSync(asideOf(path), keptOf(path));
}

/** Undoes an exchange, however far it got. */
export function takeExchangeBack(path: string, isDone: boolean): void {
  if (isApp(path)) {
    if (isDone) exchange(path, keptOf(path), asideOf(path));
    return;
  }
  if (isDone && existsSync(keptOf(path))) renameSync(keptOf(path), asideOf(path));
  if (!existsSync(keptOf(path))) renameSync(path, keptOf(path));
  if (existsSync(asideOf(path))) renameSync(asideOf(path), path);
  rmSync(asideOf(path), { force: true }); // Still there when it was a link to the same file
}

// --- A new version ----------------------------------------------------------------------------------------------------

/**
 * Stands beside the programs from before the first of them changes until all of them have. The next start of either
 * version goes on with what it says. `scripts/install.sh` writes it too.
 */
const NOTE_FILE = '.goodvibes-update.json';
/** The desktop app has a note of its own: the programs of a release can be in the same folder. */
const ANY_NOTE_FILE = /^\.goodvibes-update(?:\..+)?\.json$/;
const WORK_FOLDER = /^\.goodvibes-update-stage\.(\d+)\.[\da-f]{12}$/;
/** In the work folder: what comes, and what was kept of the version before the one that goes. */
const STAGE = 'stage';
const BEFORE = 'before';
const VERSION_ENDING = '.version';

/** Where a version is installed. */
export interface Place {
  readonly folder: string;
  /** What of it runs as the service, or holds that. */
  readonly name: string;
  /** For the desktop app, which is one file or, on a Mac, one folder. Whatever is beside it is not of it. */
  readonly isAlone?: boolean | undefined;
}

export interface Installation {
  readonly from: string;
  readonly to: string;
  readonly at: number;
  /** The name of the work folder. It is beside the programs, so that they only have to be renamed. */
  readonly work: string;
  /** Written by `scripts/install.sh`, which removes the note when it is done. That of the service stays for its next start. */
  readonly by?: 'installer' | undefined;
}

export interface FinishedInstallation extends Installation {
  /** Why it could not be finished. */
  readonly failure?: string | undefined;
  /** What was in place before is in place again. */
  readonly isTakenBack?: boolean | undefined;
}

export function newWorkFolder(): string {
  return `.goodvibes-update-stage.${process.pid}.${randomBytes(6).toString('hex')}`;
}

export const stageOf = (folder: string, work: string): string => join(folder, work, STAGE);

/** What an update that was cut off has left beside the programs. One that another service makes right now stays, and one that is still to be finished. */
export function removeLeftovers(folder: string): void {
  const files = readdirSync(folder);
  const unfinished = files.filter((file) => ANY_NOTE_FILE.test(file)).map((file) => readNote(join(folder, file))?.work);
  for (const file of files) {
    const pid = Number((WORK_FOLDER.exec(file) ?? /^.+\.staged\.(\d+)\.[\da-f]{12}$/.exec(file))?.[1]);
    if (!pid || unfinished.includes(file) || (pid !== process.pid && isMakerRunning(pid, join(folder, file)))) continue;
    putKeptBack(folder, file);
    removeTreeSync(join(folder, file));
  }
}

const noteFile = ({ folder, name, isAlone }: Place): string => join(folder, isAlone ? `.goodvibes-update.${name}.json` : NOTE_FILE);
const noteOf = (place: Place): Installation | undefined => readNote(noteFile(place));

function readNote(file: string): Installation | undefined {
  try {
    const { from, to, at, work, by } = JSON.parse(readFileSync(file, 'utf8')) as Partial<Installation>;
    return typeof from === 'string' && typeof to === 'string' && typeof at === 'number' && typeof work === 'string' && WORK_FOLDER.test(work)
      ? { from, to, at, work, by }
      : undefined;
  } catch {
    return undefined;
  }
}

/** What the installer is putting in place at this moment. */
export function installingNow(place: Place): Installation | undefined {
  const note = noteOf(place);
  if (note?.by !== 'installer') return undefined;
  try {
    return isMakerRunning(Number(WORK_FOLDER.exec(note.work)?.[1]), join(place.folder, note.work)) ? note : undefined;
  } catch {
    return undefined; // Its folder is gone, so it is done
  }
}

/** The program that runs as the service comes first: when the power is cut then, it is the new version that goes on, also when the old one does not know how. */
const namesOf = ({ name, isAlone }: Place): string[] => (isAlone ? [name] : [...new Set([name, ...RELEASE_PROGRAMS, ...RELEASE_FOLDERS])]);
/** They have no version of their own: they belong to the programs beside them. */
const isBesidePrograms = (name: string): boolean => (RELEASE_FOLDERS as readonly string[]).includes(name);
const isFolderName = (name: string): boolean => isBesidePrograms(name) || isApp(name);

/** Whatever is no plain program or folder was put there by somebody else. */
function expectPlain(path: string, isFolder: boolean): void {
  const found = lstatSync(path, { throwIfNoEntry: false });
  if (!found || (isFolder ? found.isDirectory() : found.isFile())) return;
  throw new Error(`${path} is ${isFolder ? 'not a folder' : 'not a program'}, so it is not from GoodVibes`);
}

/** Whether the version that was there is installed once more. What is kept of the one before it stays then. */
export function isSameAgain({ from, to }: Pick<Installation, 'from' | 'to'>): boolean {
  return normalizeVersion(from) === normalizeVersion(to);
}

/**
 * Puts everything that is still in the stage in its place. What was there is kept, to go back to. It can be repeated after
 * a power cut at any step. `isNew`: the version that goes on with it is the new one.
 */
function goOn(where: Place, note: Installation, isNew: boolean, beforeEach?: (place: string) => void): void {
  const { folder } = where;
  const { from, work } = note;
  const stage = stageOf(folder, work);
  const isKept = !isSameAgain(note);
  for (const name of namesOf(where)) {
    const staged = join(stage, name);
    if (!existsSync(staged)) continue;
    const place = join(folder, name);
    const isToKeep = isKept && !existsSync(keptOf(place));
    if (isApp(name) && existsSync(place)) {
      beforeEach?.(place);
      // The version that runs is the one that is in place, as it runs from there. The other one is in the stage.
      if (!isNew) exchange(staged, place, join(folder, work, name));
      try {
        renameSync(staged, isToKeep ? keptOf(place) : join(folder, work, name));
      } catch (err) {
        if (!isNew) exchange(staged, place, join(folder, work, name));
        throw err;
      }
      syncDirectoryBestEffort(folder);
      continue;
    }
    if (isRealFolder(place)) renameSync(place, isToKeep ? keptOf(place) : join(folder, work, name));
    else if (isToKeep && existsSync(place)) giveSecondName(place, keptOf(place));
    syncDirectoryBestEffort(folder);
    beforeEach?.(place);
    renameSync(staged, place);
    syncDirectoryBestEffort(folder);
  }
  if (!isKept) return;
  for (const name of namesOf(where)) {
    if (!isBesidePrograms(name) && existsSync(keptOf(join(folder, name)))) writePreviousVersionSidecar(join(folder, name), from);
  }
}

/** Puts back what was in place before. Says whether that has worked everywhere; what is left of it is for the next start. */
function takeBack(where: Place, { work }: Installation, names: readonly string[]): boolean {
  const { folder } = where;
  const stage = stageOf(folder, work);
  let isWhole = true;
  for (const name of names) {
    const place = join(folder, name);
    const staged = join(stage, name);
    try {
      const isIn = !existsSync(staged);
      if (!existsSync(keptOf(place))) {
        if (isIn && existsSync(place)) renameSync(place, staged); // There was none before
        continue;
      }
      if (isRealFolder(place)) renameSync(place, isIn ? staged : join(folder, work, name));
      else if (isIn && existsSync(place)) giveSecondName(place, staged);
      renameSync(keptOf(place), place);
      rmSync(keptOf(place), { force: true }); // Still there when it was only a second name
    } catch {
      isWhole = false;
    }
  }
  syncDirectoryBestEffort(folder);
  if (!isWhole) return false;
  try {
    rmSync(noteFile(where), { force: true });
    putKeptBack(folder, work);
    removeTreeSync(join(folder, work));
  } catch {
    // Everything is in its place
  }
  return true;
}

/** Puts back what was kept of the version before the one that is in place, where there is nothing kept of a later one. */
function putKeptBack(folder: string, work: string): void {
  const before = join(folder, work, BEFORE);
  if (!existsSync(before)) return;
  for (const kept of readdirSync(before).filter((file) => !file.endsWith(VERSION_ENDING))) {
    if (existsSync(join(folder, kept))) continue;
    // Its version first: it belongs to the program, and that says whether it is still to be done.
    const version = `${kept}${VERSION_ENDING}`;
    if (existsSync(join(before, version))) renameSync(join(before, version), join(folder, version));
    renameSync(join(before, kept), join(folder, kept));
  }
}

/**
 * Puts the programs and folders in the stage of the work folder in the places of those beside it. When one of them cannot
 * be put there, all places hold what they held before.
 */
export function putInPlace(where: Place, installation: Installation, beforeEach?: (place: string) => void): void {
  const { folder } = where;
  const stage = stageOf(folder, installation.work);
  const names = namesOf(where).filter((name) => existsSync(join(stage, name)));
  for (const name of names) {
    expectPlain(join(folder, name), isFolderName(name));
    expectPlain(keptOf(join(folder, name)), isFolderName(name));
  }
  // From an installation that was cut off and not finished since, `.previous` is what it goes back to.
  const found = noteOf(where);
  const unfinished = found && !isSameAgain(found) ? found : undefined;
  const before = join(folder, installation.work, BEFORE);
  if (unfinished) {
    const theirs = join(folder, unfinished.work, BEFORE);
    if (existsSync(theirs)) renameSync(theirs, before);
  } else {
    mkdirSync(before);
    try {
      // With their versions: one that says the wrong version would keep the version before from coming back.
      for (const kept of namesOf(where).flatMap((name) => [keptOf(name), `${keptOf(name)}${VERSION_ENDING}`])) {
        if (existsSync(join(folder, kept))) renameSync(join(folder, kept), join(before, kept));
      }
    } catch (err) {
      putKeptBack(folder, installation.work);
      throw err;
    }
  }
  syncDirectoryBestEffort(folder);
  try {
    const note: Installation = { ...installation, from: unfinished?.from ?? installation.from };
    writeFileAtomic(noteFile(where), JSON.stringify(note), { mode: 0o600, ensurePrivateParent: false });
    goOn(where, note, false, beforeEach);
  } catch (err) {
    takeBack(where, installation, names);
    throw err;
  }
}

/** Whether there is an installation that the next start goes on with. */
export function isUnfinished(where: Place, work: string): boolean {
  return noteOf(where)?.work === work;
}

/**
 * Clears away what an installation that has failed has left, unless the next start goes on with it. What can't be put back
 * or deleted now, as on a disk that is full, is done before the next update or by the next start.
 */
export function dropInstallation(where: Place, work: string): void {
  if (isUnfinished(where, work)) return;
  try {
    putKeptBack(where.folder, work);
    removeTreeSync(join(where.folder, work));
  } catch {
    // It is no reason to say something else than why it has failed.
  }
}

/**
 * Goes on with an installation that a power cut has stopped, for a start of either of its versions. `endInstallation`
 * is to follow once what it says is written down. One that was stopped before anything was exchanged is cleared away.
 */
export function finishInstallation(where: Place, isThisVersion: (version: string) => boolean): FinishedInstallation | undefined {
  const { folder } = where;
  const note = noteOf(where);
  if (!note) {
    try { removeLeftovers(folder); } catch { /* The next update does it */ }
    return undefined;
  }
  const isNew = isThisVersion(note.to);
  const isStaged = existsSync(stageOf(folder, note.work));
  // Another version was put here since, or nothing of it is left and nothing of it has come.
  if (!isNew && (!isStaged || !isThisVersion(note.from))) {
    try { endInstallation(where, note); } catch { /* The next start looks again */ }
    return undefined;
  }
  if (!isStaged) return note;
  try {
    goOn(where, note, isNew);
    return note;
  } catch (err) {
    const failure = err instanceof Error ? err.message : String(err);
    if (isSameAgain(note)) return { ...note, failure };
    const names = namesOf(where).filter((name) => existsSync(join(stageOf(folder, note.work), name)) || existsSync(keptOf(join(folder, name))));
    return { ...note, failure, isTakenBack: takeBack(where, note, names) };
  }
}

export function endInstallation(where: Place, { work }: Installation): void {
  removeTreeSync(join(where.folder, work));
  rmSync(noteFile(where), { force: true });
}
