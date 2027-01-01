import { closeSync, constants, fchmodSync, fstatSync, readFileSync } from 'node:fs';
import { carryOver, carryWhole, openFolder, TO_READ, unfinishedName, type EntryName, type HeldFolder } from '@goodvibes/sandbox';
import { entryName, folderOf, placeOf } from './file-names.ts';

const lastPart = (name: string): EntryName => entryName(name.slice(name.lastIndexOf('/') + 1));

const codeOf = (err: unknown): string | undefined => (err as NodeJS.ErrnoException).code;

/** What is in an open file, which is closed then. Undefined when it is no file. */
export function readAndClose(fd: number): Buffer | undefined {
  try {
    return fstatSync(fd).isFile() ? readFileSync(fd) : undefined;
  } finally {
    closeSync(fd);
  }
}

/** An open file by its number, whatever is at its path by now. */
const byNumber = (fd: number): string => (process.platform === 'linux' ? `/proc/self/fd/${fd}` : `/dev/fd/${fd}`);

/** Opens a file to read it. Undefined when there is none, but a link or something else. */
function openFile(folder: HeldFolder, name: EntryName): number | undefined {
  let fd: number;
  try {
    fd = folder.open(name, TO_READ);
  } catch {
    return undefined;
  }
  if (fstatSync(fd).isFile()) return fd;
  closeSync(fd);
  return undefined;
}

/** An empty file that shows what each new one gets in this folder, such as its group. It has no name there any more. */
function makeNew(folder: HeldFolder): number {
  const name = unfinishedName('file');
  const fd = folder.open(name, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL, 0o666);
  try {
    folder.remove(name);
    return fd;
  } catch (err) {
    closeSync(fd);
    throw err;
  }
}

/** Copies a file or a link that lies on another disk, under a name that is free, with all that belongs to it. */
async function copyFrom(made: HeldFolder, entry: EntryName, folder: HeldFolder, to: string): Promise<void> {
  const fd = openFile(made, entry);
  if (fd === undefined) return folder.makeLink(to, made.target(entry));
  try {
    const st = fstatSync(fd, { bigint: true });
    await folder.copyIn(byNumber(fd), to);
    const copy = folder.open(to, TO_READ);
    try {
      carryWhole(fd, copy, st);
    } finally {
      closeSync(copy);
    }
  } finally {
    closeSync(fd);
  }
}

/**
 * The files of a project. A command can exchange any folder in there for a link to `~/.ssh` just now. So a folder is opened first, and
 * only where it is meant to be, and what there is to do is done in the opened one. Names are as `listGit` gives them.
 */
export class HeldFiles {
  /** Names mostly come in an order in which those of one folder are together. */
  private last: { readonly folder: string; readonly held: HeldFolder; newFile?: number } | undefined;

  /** `top` is a real path. */
  constructor(readonly top: string) {}

  close(): void {
    if (this.last?.newFile !== undefined) closeSync(this.last.newFile);
    this.last?.held.close();
    this.last = undefined;
  }

  private around(name: string): HeldFolder {
    const folder = folderOf(name);
    if (this.last?.folder !== folder) {
      this.close();
      this.last = { folder, held: openFolder(folder === '' ? this.top : placeOf(this.top, folder)) };
    }
    return this.last!.held;
  }

  private findAround(name: string): HeldFolder | undefined {
    try {
      return this.around(name);
    } catch (err) {
      if (codeOf(err) !== 'ENOENT') throw err;
      return undefined;
    }
  }

  /** The folder for a file, which is made when it isn't there. */
  private aroundNew(name: string): HeldFolder {
    return this.findAround(name) ?? this.makeFolder(folderOf(name));
  }

  /** Makes a folder and those around it, as far as they are missing. A file or a link that is in the way goes. */
  makeFolder(name: string): HeldFolder {
    this.close();
    let held = openFolder(this.top);
    for (const part of name.split('/')) {
      const above = held;
      try {
        held = above.folder(entryName(part), 'replace');
      } finally {
        above.close();
      }
    }
    this.last = { folder: name, held };
    return held;
  }

  /** What is in a file. Undefined for one that isn't there or can't be read, and for a folder or a link. */
  bytes(name: string): Buffer | undefined {
    try {
      return readAndClose(this.around(name).open(lastPart(name), TO_READ));
    } catch {
      return undefined;
    }
  }

  /** Opens a file to read it. Undefined when it isn't there or can't be read, and for a folder or a link. */
  open(name: string): number | undefined {
    try {
      return openFile(this.around(name), lastPart(name));
    } catch {
      return undefined;
    }
  }

  /** Where a link leads. Undefined when it is none, or gone. */
  target(name: string): Buffer | undefined {
    try {
      return Buffer.from(this.around(name).target(lastPart(name)));
    } catch {
      return undefined;
    }
  }

  /** As in a `HeldFolder`. In a folder that isn't there yet, everything is new. */
  isAsNew(name: string, mode: number): boolean {
    try {
      return this.findAround(name)?.isAsNew(lastPart(name), mode) !== false;
    } catch {
      return false;
    }
  }

  chmod(name: string, mode: number): void {
    this.around(name).chmod(lastPart(name), mode);
  }

  /** Deletes a file or a link. One that is gone already is no error. */
  remove(name: string): void {
    try {
      this.around(name).remove(lastPart(name));
    } catch (err) {
      if (codeOf(err) !== 'ENOENT') throw err;
    }
  }

  /** Deletes a folder with all that is in it. */
  removeAll(name: string): Promise<void> {
    return this.around(name).removeAll(lastPart(name));
  }

  /** Deletes a folder that has nothing in it. Any other stays, and that is said. */
  removeEmpty(name: string): boolean {
    try {
      this.around(name).removeEmpty(lastPart(name));
      return true;
    } catch {
      return false;
    }
  }

  /** Deletes the folders that a file was in and that are empty now. The one at the top stays, and those that `staying` has. */
  removeEmptyAround(name: string, staying: ReadonlySet<string>): void {
    for (let folder = folderOf(name); folder !== '' && !staying.has(folder); folder = folderOf(folder)) if (!this.removeEmpty(folder)) return;
  }

  /** Gives a file a second name in `other`. False when that can't be, because it is no file or on another disk. */
  alsoAs(name: string, other: HeldFolder, to: string): boolean {
    const fd = this.open(name);
    if (fd === undefined) return false;
    closeSync(fd);
    try {
      this.around(name).alsoAs(lastPart(name), other, to);
      return true;
    } catch {
      return false;
    }
  }

  /** Moves a file or a link out of the project. */
  async moveOut(name: string, other: HeldFolder, to: string): Promise<void> {
    const folder = this.around(name);
    try {
      folder.rename(lastPart(name), to, other);
    } catch (err) {
      if (codeOf(err) !== 'EXDEV') throw err;
      await copyFrom(folder, lastPart(name), other, to);
      folder.remove(lastPart(name));
    }
  }

  /** The other way round. What is there is replaced. */
  async moveIn(name: string, other: HeldFolder, from: EntryName): Promise<void> {
    const folder = this.aroundNew(name);
    try {
      other.rename(from, lastPart(name), folder);
    } catch (err) {
      if (codeOf(err) !== 'EXDEV') throw err;
      await this.copyIn(folder, lastPart(name), other, from);
    }
  }

  /**
   * Gives a file what the one has whose place it takes in the folder that is open now, or what a new one gets there. Then it has the
   * mode that `modeFor` makes of that.
   */
  private dress(made: HeldFolder, entry: EntryName, name: EntryName, modeFor: (mode: number) => number): void {
    const { last } = this;
    const fd = openFile(made, entry);
    // A link has no rights.
    if (fd === undefined || !last) return;
    try {
      let old: number | undefined;
      let isForOthers = true;
      try {
        old = last.held.open(name, TO_READ);
      } catch (err) {
        // What can't be read may well be closed to others.
        isForOthers = ['ENOENT', 'ELOOP'].includes(codeOf(err) ?? '');
      }
      try {
        carryOver(old !== undefined && fstatSync(old).isFile() ? old : (last.newFile ??= makeNew(last.held)), fd);
      } finally {
        if (old !== undefined) closeSync(old);
      }
      const mode = fstatSync(fd).mode & 0o777;
      const right = modeFor(isForOthers ? mode : mode & 0o700);
      if (right !== mode) fchmodSync(fd, right);
    } finally {
      closeSync(fd);
    }
  }

  private async copyIn(folder: HeldFolder, name: EntryName, other: HeldFolder, from: EntryName, modeFor?: (mode: number) => number): Promise<void> {
    const unfinished = unfinishedName('file');
    try {
      await copyFrom(other, from, folder, unfinished);
      if (modeFor) this.dress(folder, unfinished, name, modeFor);
      folder.rename(unfinished, name);
    } catch (err) {
      if (folder.has(unfinished)) folder.remove(unfinished);
      throw err;
    }
    other.remove(from);
  }

  /**
   * Puts what has the same name in `made`, where nothing else changes it, into its place here. It is whole and has its rights before
   * it is there. False when there is nothing with that name in `made`.
   */
  async putIn(name: string, made: HeldFiles, modeFor: (mode: number) => number): Promise<boolean> {
    const own = lastPart(name);
    const from = made.findAround(name);
    if (!from?.has(own)) return false;
    const folder = this.aroundNew(name);
    this.dress(from, own, own, modeFor);
    try {
      from.rename(own, own, folder);
    } catch (err) {
      if (codeOf(err) !== 'EXDEV') throw err;
      await this.copyIn(folder, own, from, own, modeFor);
    }
    return true;
  }
}
