import { closeSync, constants, fchmodSync, fstatSync, futimesSync, lstatSync, readdirSync, readSync, type Dirent, type Stats } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { readStart } from './fs-safety.ts';
import { openFolder, openInPlace, writeAllSync, type HeldFolder } from './held-folder.ts';

/**
 * On macOS and before Linux 5.9, what a command does with the folder of a worktree that it can't change can't be decided call by
 * call. Most of it is closed. But `HEAD` and the history stay open, because Git changes those from another worktree as well, and
 * what is mounted on a file is gone once a program outside gives that one new content. So all files stay open here while the
 * command runs. When one is missing that Git never deletes, each one that is gone is made again.
 */

/** What Git changes in there from another worktree. */
const CHANGED = new Set(['HEAD', 'locked', 'logs', 'refs']);
/** Submodules have whole repositories in there. */
const REPOSITORIES = 'modules';
const NEVER_DELETED = ['HEAD', 'index', join('logs', 'HEAD')];
/** `HEAD` holds one line. */
const LONGEST_HEAD = 4096;
const PIECE = 1024 * 1024;
const isPassing = (name: string): boolean => name.endsWith('.lock') || name.endsWith('.goodvibes');

const entriesOf = (folder: string): readonly Dirent[] => {
  try {
    return readdirSync(folder, { withFileTypes: true });
  } catch {
    return [];
  }
};
const lookAt = (path: string): Stats | undefined => {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
};
const isFile = (path: string): boolean => lookAt(path)?.isFile() === true;
/** What tells a file from another one. */
const isOf = ({ dev, ino }: Stats): string => `${dev}:${ino}`;
/** What an open `HEAD` says, and which file it is. No text if it doesn't say where Git finds a commit. */
function headIn(fd: number): { readonly is: string; readonly text: string } {
  const st = fstatSync(fd);
  const text = st.isFile() && st.size <= LONGEST_HEAD ? readStart(fd, st.size).toString('latin1') : '';
  return { is: isOf(st), text: /^(?:ref:\s*refs\/|[0-9a-f]{40})/.test(text) ? text : '' };
}
const stampOf = (path: string): string => {
  const st = lookAt(path);
  return st ? `${st.dev}:${st.ino}:${st.size}:${st.ctimeMs}` : '';
};

/** What of the folder of such a worktree is closed by a mount. */
export const closedInWorktree = (folder: string): readonly string[] =>
  entriesOf(folder).flatMap((entry) => ((entry.isFile() || entry.isDirectory()) && !CHANGED.has(entry.name) && !isPassing(entry.name) ? [join(folder, entry.name)] : []));

/** The folder with everything in it, but not what submodules have there, or just with what stays open. */
export function placesInWorktree(folder: string, isAll: boolean): readonly string[] {
  const inside = (at: string): readonly string[] => [at, ...entriesOf(at).flatMap((entry) => {
    const path = join(at, entry.name);
    if (at === folder && (isAll ? entry.name === REPOSITORIES : !CHANGED.has(entry.name))) return [];
    return entry.isDirectory() ? inside(path) : entry.isFile() && !isPassing(entry.name) ? [path] : [];
  })];
  return inside(folder);
}

export class KeptWorktree {
  /** One for all commands that run. */
  private static readonly all = new Map<string, KeptWorktree>();

  private users = 0;
  /** By the path in the folder, with the permissions it had. `is` tells a file from another one at the same place. */
  private readonly files = new Map<string, { readonly fd: number; readonly is: string; readonly mode: number }>();
  /** The folder and those in it, each with its permissions, and what tells whether something in it was made, renamed or deleted. */
  private folders = new Map<string, { readonly mode: number; readonly stamp: string }>();
  /** `HEAD` can be written to where it is, so an open file is not enough. */
  private head = { text: '', stamp: '' };

  /** `pointer` is the `.git` of its files, which `git worktree remove` deletes first. */
  private constructor(private readonly folder: string, private readonly pointer: string) {
    this.renew();
  }

  static open(folder: string, pointer: string): KeptWorktree {
    const kept = KeptWorktree.all.get(folder) ?? new KeptWorktree(folder, pointer);
    KeptWorktree.all.set(folder, kept);
    kept.users += 1;
    return kept;
  }

  close(): void {
    this.users -= 1;
    if (this.users > 0) return;
    KeptWorktree.all.delete(this.folder);
    for (const { fd } of this.files.values()) closeSync(fd);
    this.files.clear();
  }

  /** Makes again what was deleted, and keeps what is new. Whether anything was made. */
  look(): boolean {
    if (stampOf(this.at('HEAD')) === this.head.stamp && [...this.folders].every(([path, { stamp }]) => stampOf(this.at(path)) === stamp)) return false;
    let isMade = false;
    if (isFile(this.pointer) && NEVER_DELETED.some((path) => this.isGone(path))) {
      const top = openFolder(this.folder);
      try {
        // Those with nothing in them as well.
        for (const path of this.folders.keys()) if (!lookAt(this.at(path))?.isDirectory()) this.inFolder(top, path, () => {});
        for (const [path, file] of this.files) {
          if (!this.isGone(path)) continue;
          this.inFolder(top, dirname(path), (folder) => this.make(folder, path, file));
          isMade = true;
        }
      } finally {
        top.close();
      }
    }
    this.renew();
    return isMade;
  }

  private at(path: string): string {
    return join(this.folder, path);
  }

  private isGone(path: string): boolean {
    const file = this.files.get(path);
    if (!file) return false;
    const now = lookAt(this.at(path));
    if (!now?.isFile()) return true;
    if (path !== 'HEAD' || this.head.text === '') return false;
    // Git puts another file in its place, and never changes the one that is there. It can do so at any moment, so the text and
    // which file it is come from the same open file.
    let fd: number | undefined;
    try {
      fd = openInPlace(this.at(path));
      const { is, text } = headIn(fd);
      return text === '' || (text !== this.head.text && is === file.is);
    } catch {
      return true;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  private renew(): void {
    const folders: typeof this.folders = new Map();
    const found = new Set<string>();
    const walk = (inside: string): void => {
      // First, so that what changes meanwhile is seen the next time.
      const mode = this.folders.get(inside)?.mode ?? (lookAt(this.at(inside))?.mode ?? 0o777) & 0o777;
      folders.set(inside, { mode, stamp: stampOf(this.at(inside)) });
      for (const entry of entriesOf(this.at(inside))) {
        const path = join(inside, entry.name);
        if (entry.isDirectory() && path !== REPOSITORIES) walk(path);
        else if (entry.isFile() && !isPassing(entry.name) && this.keep(path)) found.add(path);
      }
    };
    const stamp = stampOf(this.at('HEAD'));
    walk('');
    this.folders = folders;
    for (const [path, { fd }] of this.files) {
      if (found.has(path)) continue;
      closeSync(fd);
      this.files.delete(path);
    }
    const head = this.files.get('HEAD');
    this.head = { text: (head && headIn(head.fd).text) || this.head.text, stamp };
  }

  private keep(path: string): boolean {
    const known = this.files.get(path);
    const now = lookAt(this.at(path));
    if (now && known?.is === isOf(now)) return true;
    let fd: number | undefined;
    try {
      fd = openInPlace(this.at(path));
      const file = fstatSync(fd);
      if (!file.isFile()) throw new Error('it is no file');
      this.files.set(path, { fd, is: isOf(file), mode: file.mode & 0o777 });
      if (known) closeSync(known.fd);
      return true;
    } catch {
      if (fd !== undefined) closeSync(fd);
      return false;
    }
  }

  /** Does something in one of the folders, which is made with those above it if it isn't there. */
  private inFolder(top: HeldFolder, path: string, act: (folder: HeldFolder) => void): void {
    const open: HeldFolder[] = [];
    try {
      let folder = top;
      const parts = path === '.' || path === '' ? [] : path.split('/');
      for (const [i, part] of parts.entries()) {
        folder = folder.folder(part, 'replace', this.folders.get(parts.slice(0, i + 1).join('/'))?.mode);
        open.push(folder);
      }
      act(folder);
    } finally {
      for (const folder of open) folder.close();
    }
  }

  private make(folder: HeldFolder, path: string, { fd: from, mode }: { readonly fd: number; readonly mode: number }): void {
    const name = basename(path);
    const next = `${name}.goodvibes`;
    folder.removeNow(next);
    const fd = folder.open(next, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
      const { atime, mtime } = fstatSync(from);
      if (path === 'HEAD' && this.head.text) writeAllSync(fd, Buffer.from(this.head.text, 'latin1'));
      else {
        const piece = Buffer.alloc(PIECE);
        for (let at = 0, length = 1; length > 0; at += length) {
          length = readSync(from, piece, 0, piece.length, at);
          writeAllSync(fd, piece.subarray(0, length));
        }
      }
      // Not the ones it has now: the command can have changed those before it deleted the file.
      fchmodSync(fd, mode);
      // Git compares the time of the index with those of the files.
      futimesSync(fd, atime, mtime);
    } finally {
      closeSync(fd);
    }
    // Another Git may have written it meanwhile.
    if (!this.isGone(path)) return folder.removeNow(next);
    if (!isFile(this.at(path))) folder.removeNow(name);
    folder.rename(next, name);
  }
}
