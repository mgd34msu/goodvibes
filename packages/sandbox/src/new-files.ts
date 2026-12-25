import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  cpSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { isPathStrictlyInside, isStandInContentPath, listStandInRoots } from './paths.ts';

/**
 * New files a contained command makes directly in a folder that holds protected entries.
 *
 * Such a folder (the home folder with `~/.ssh` and `~/.bashrc`, `~/.config` with `gh`) can't be mounted as it is: an entry
 * that doesn't exist yet can only be kept from the command by a mount on top of it, and that would first create it for
 * real. So the command sees a folder of its own in its place, with the real entries mounted into it one by one.
 *
 * That folder lies on disk, and what the command makes in it is carried over to the real one: while the command runs, a
 * file as a second name of the same data and a folder as a link; when it ends, for good. What a crash leaves behind is
 * carried over at the next start.
 *
 * Other commands may rename things in the same places at that moment, so the real folders are only ever reached through
 * an open handle and never through a link. Otherwise a link put there in time could lead a file into `~/.ssh`.
 */

interface StandInFolder {
  /** The folder on disk that the command sees. */
  readonly path: string;
  /** The real folder. It may not exist yet. */
  readonly target: string;
  /** Names of real entries that are mounted into the folder; they are no new files. */
  readonly bound: readonly string[];
  /** Names with a protection mounted on them. Nothing of that name is ever carried over. */
  readonly covered: readonly string[];
  /** Links of the real folder that were put into this one, with where they lead. */
  readonly links: Readonly<Record<string, string>>;
  /** Protected paths below the folder that nothing is mounted on. They are never carried over either. */
  readonly hidden: readonly string[];
}

type CarriedOver =
  | { readonly kind: 'file'; readonly id: string }
  | { readonly kind: 'folder' }
  | { readonly kind: 'link'; readonly to: string };

/** An open folder: the path to use for it, and the one to call it by. */
interface OpenFolder {
  readonly at: string;
  readonly name: string;
}

const LIST_NAME = 'folders.json';
const LOOK_EVERY_MS = 500;

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

function namesIn(path: string): string[] {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}

/** The number alone isn't enough: some file systems give the number of a deleted file to the next one at once. */
function fileId(st: Stats): string {
  return `${st.dev}:${st.ino}:${st.birthtimeMs}`;
}

function errorCode(err: unknown): string | undefined {
  return err instanceof Error && 'code' in err && typeof err.code === 'string' ? err.code : undefined;
}

function linkTargetOrNull(path: string): string | null {
  try {
    return readlinkSync(path);
  } catch {
    return null;
  }
}

/** Start time of a process, so that a reused process number isn't taken for the old one. */
function processStart(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null;
  } catch {
    return null;
  }
}

/** Opens a folder, but not through a link, and calls `use` with a path that stays this folder whatever is renamed. */
function withFolder<T>(path: string, use: (at: string) => T): T {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    return use(`/proc/self/fd/${fd}`);
  } finally {
    closeSync(fd);
  }
}

/** The same for a folder known by its real path. It is made if it doesn't exist, and refused if it is no longer there. */
function withRealFolder<T>(path: string, use: (at: string) => T): T {
  if (!lstatOrNull(path)) mkdirSync(path, { recursive: true });
  return withFolder(path, (at) => {
    if (readlinkSync(at) !== path) throw new Error(`${path} is not the same folder any more`);
    return use(at);
  });
}

function freeNameBeside(folder: string, name: string): string {
  for (let n = 1; ; n += 1) {
    const candidate = `${name}.from-command${n > 1 ? `-${n}` : ''}`;
    if (!lstatOrNull(join(folder, candidate))) return candidate;
  }
}

/** Moves one entry to a name that was free a moment ago. Never replaces a file that came up there meanwhile. */
function moveToFreeName(from: string, folder: string, name: string, st: Stats): void {
  const target = join(folder, name);
  if (st.isSymbolicLink()) {
    symlinkSync(readlinkSync(from), target);
    unlinkSync(from);
    return;
  }
  if (!st.isDirectory() && !st.isFile()) {
    // A socket or pipe is of no use once its command has ended.
    unlinkSync(from);
    return;
  }
  try {
    if (st.isDirectory()) {
      renameSync(from, target);
      return;
    }
    try {
      linkSync(from, target);
      unlinkSync(from);
    } catch (err) {
      const code = errorCode(err);
      if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EOPNOTSUPP' && code !== 'EMLINK') throw err;
      renameSync(from, target);
    }
  } catch (err) {
    if (errorCode(err) !== 'EXDEV') throw err;
    // Another disk: the original goes only once the copy stands complete under its name.
    const part = join(folder, freeNameBeside(folder, `.${name}`));
    cpSync(from, part, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true, errorOnExist: true, force: false });
    renameSync(part, target);
    rmSync(from, { recursive: true });
  }
}

/** Carries one entry over for good. Nothing of the person's is replaced: with a name taken twice, both are kept. */
function settle(from: OpenFolder, to: OpenFolder, name: string, notes: string[]): void {
  const source = join(from.at, name);
  const target = join(to.at, name);
  const st = lstatOrNull(source);
  if (!st) return;
  const there = lstatOrNull(target);
  if (!there) {
    moveToFreeName(source, to.at, name, st);
    return;
  }
  if (st.isDirectory()) {
    if (there.isSymbolicLink() && linkTargetOrNull(target) === join(from.name, name)) {
      unlinkSync(target);
      moveToFreeName(source, to.at, name, st);
      return;
    }
    if (there.isDirectory()) {
      withFolder(source, (sourceAt) => withFolder(target, (targetAt) => {
        const inner = { at: sourceAt, name: join(from.name, name) };
        for (const child of readdirSync(sourceAt)) settle(inner, { at: targetAt, name: join(to.name, name) }, child, notes);
      }));
      rmdirSync(source);
      return;
    }
  } else if (st.isFile() && there.isFile() && fileId(st) === fileId(there)) {
    unlinkSync(source);
    return;
  } else if (st.isSymbolicLink() && linkTargetOrNull(source) === linkTargetOrNull(target)) {
    unlinkSync(source);
    return;
  } else if (!st.isFile() && !st.isSymbolicLink()) {
    unlinkSync(source);
    return;
  }
  const free = freeNameBeside(to.at, name);
  moveToFreeName(source, to.at, free, st);
  notes.push(`${join(to.name, name)} already existed, so the new one was saved as ${join(to.name, free)}.`);
}

/** The entry at a protected path below `folder`, if there is one and no link leads to it. */
function protectedEntry(folder: string, rel: string): string | null {
  let at = folder;
  for (const part of rel.split('/').slice(0, -1)) {
    at = join(at, part);
    if (lstatOrNull(at)?.isDirectory() !== true) return null;
  }
  const path = join(folder, rel);
  return lstatOrNull(path) ? path : null;
}

const firstPart = (rel: string): string => rel.split('/')[0] ?? rel;

export class StandInFolders {
  private readonly carried = new Map<string, CarriedOver>();
  private readonly lastLook = new Map<string, { readonly mtimeMs: number; readonly at: number }>();
  /** Where the command sees each folder. */
  private readonly seenAt = new Map<string, string>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private folders: StandInFolder[];

  private constructor(private readonly dir: string, folders: readonly StandInFolder[] = []) {
    this.folders = [...folders];
  }

  /** Makes the place for one command's folders, or returns null where that isn't possible. */
  static open(homeDir: string): StandInFolders | null {
    const root = listStandInRoots(homeDir)[0];
    const start = processStart(process.pid);
    if (!root || start === null) return null;
    if (!checkedForAbandoned.has(root)) StandInFolders.finishAbandoned(homeDir);
    nextNumber += 1;
    const dir = join(root, `${process.pid}-${start}-${nextNumber}`);
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      return new StandInFolders(dir);
    } catch {
      return null;
    }
  }

  /**
   * Path on disk of a folder that stands in for `target` where the command sees `seenAt`, or null when nothing could be
   * written to `target` anyway.
   */
  addFolder(target: string, seenAt: string): string | null {
    try {
      const real = lstatOrNull(target);
      if (real) accessSync(target, constants.W_OK | constants.X_OK);
      const path = join(this.dir, String(this.folders.length));
      mkdirSync(path);
      if (real) chmodSync(path, real.mode & 0o7777);
      this.folders.push({ path, target, bound: [], covered: [], links: {}, hidden: [] });
      this.seenAt.set(path, seenAt);
      return path;
    } catch {
      return null;
    }
  }

  /**
   * Notes what is mounted into each folder and starts carrying new files over.
   * `mountArgs` are bubblewrap's arguments for the mounts, `protectedPaths` all paths the command must not write.
   */
  begin(mountArgs: readonly string[], protectedPaths: readonly string[]): void {
    const mounts: { readonly kind: string; readonly source: string; readonly path: string }[] = [];
    for (let i = 0; i < mountArgs.length;) {
      const kind = mountArgs[i] ?? '';
      const hasSource = kind !== '--tmpfs';
      mounts.push({ kind, source: hasSource ? mountArgs[i + 1] ?? '' : '', path: mountArgs[i + (hasSource ? 2 : 1)] ?? '' });
      i += hasSource ? 3 : 2;
    }
    this.folders = this.folders.map((f) => {
      const seenAt = this.seenAt.get(f.path) ?? f.target;
      const bound = new Set<string>();
      const covered = new Set<string>();
      const links: Record<string, string> = {};
      for (const { kind, source, path } of mounts) {
        if (!isPathStrictlyInside(path, seenAt)) continue;
        const rel = relative(seenAt, path);
        if (kind === '--symlink') links[rel] = source;
        else if (kind === '--bind-try' && !rel.includes('/')) bound.add(rel);
        else covered.add(firstPart(rel));
      }
      const hidden = new Set<string>();
      for (const path of protectedPaths) {
        for (const base of [seenAt, f.target]) {
          if (!isPathStrictlyInside(path, base)) continue;
          const rel = relative(base, path);
          if (!covered.has(firstPart(rel)) && !bound.has(firstPart(rel))) hidden.add(rel);
        }
      }
      return { ...f, bound: [...bound], covered: [...covered], links, hidden: [...hidden] };
    });
    // Written before the command starts, so that a crash leaves nothing whose place isn't known.
    writeFileSync(join(this.dir, LIST_NAME), JSON.stringify(this.folders), { mode: 0o600 });
    running.add(this);
    this.timer = setInterval(() => this.look(), LOOK_EVERY_MS);
    this.timer.unref();
  }

  private newNames(folder: StandInFolder): string[] {
    const known = new Set([...folder.bound, ...folder.covered, ...folder.hidden]);
    return readdirSync(folder.path).filter((name) => {
      if (known.has(name)) return false;
      const link = Object.hasOwn(folder.links, name) ? folder.links[name] : undefined;
      return link === undefined || linkTargetOrNull(join(folder.path, name)) !== link;
    });
  }

  /** Brings the real folders up to date with what the command has made, renamed and deleted so far. */
  look(): void {
    for (const folder of this.folders) {
      try {
        const now = Date.now();
        const { mtimeMs } = statSync(folder.path);
        const prefix = `${folder.path}/`;
        const mine = [...this.carried.keys()].filter((key) => key.startsWith(prefix));
        const last = this.lastLook.get(folder.path);
        if (mine.length === 0 && last && last.mtimeMs === mtimeMs && last.at - mtimeMs > 50) continue;
        this.lastLook.set(folder.path, { mtimeMs, at: now });
        const names = this.newNames(folder);
        if (mine.length === 0 && names.length === 0) continue;
        const present = new Set(names);
        withRealFolder(folder.target, (real) => {
          for (const key of mine) {
            const name = key.slice(prefix.length);
            if (!present.has(name)) this.takeBack(key, join(real, name));
          }
          for (const name of names) this.carryOver(folder, name, real);
        });
      } catch {
        // A folder that can't be read now is looked at again, at the latest when the command ends.
      }
    }
  }

  private carryOver(folder: StandInFolder, name: string, real: string): void {
    const from = join(folder.path, name);
    const target = join(real, name);
    const st = lstatOrNull(from);
    if (!st) return;
    let before = this.carried.get(from);
    if (
      before
      && (before.kind === 'file' ? !st.isFile()
        : before.kind === 'folder' ? !st.isDirectory()
        : linkTargetOrNull(from) !== before.to)
    ) {
      // Another kind of entry now stands under the same name.
      this.takeBack(from, target);
      before = undefined;
    }
    const there = lstatOrNull(target);
    try {
      if (st.isFile()) {
        const id = fileId(st);
        if (before?.kind === 'file' && before.id === id) {
          if (!there) {
            // Deleted or moved away by somebody else while the command runs.
            unlinkSync(from);
            this.carried.delete(from);
          } else if (there.isFile() && fileId(there) !== id) {
            // Saved anew by somebody else: the command goes on with that version.
            const fresh = join(folder.path, freeNameBeside(folder.path, `.${name}`));
            linkSync(target, fresh);
            renameSync(fresh, from);
            this.carried.set(from, { kind: 'file', id: fileId(there) });
          }
          return;
        }
        if (!there) {
          linkSync(from, target);
          this.carried.set(from, { kind: 'file', id });
        } else if (before?.kind === 'file' && there.isFile() && fileId(there) === before.id) {
          const fresh = join(real, freeNameBeside(real, `.${name}`));
          linkSync(from, fresh);
          renameSync(fresh, target);
          this.carried.set(from, { kind: 'file', id });
        }
        return;
      }
      if (there) return;
      if (st.isDirectory()) {
        if (folder.hidden.some((h) => h.startsWith(`${name}/`))) return;
        symlinkSync(from, target);
        this.carried.set(from, { kind: 'folder' });
      } else if (st.isSymbolicLink()) {
        const to = readlinkSync(from);
        symlinkSync(to, target);
        this.carried.set(from, { kind: 'link', to });
      }
    } catch {
      // Not possible while the command runs (another disk, for example). It is moved when the command ends.
    }
  }

  /** The command has deleted or renamed something it had made: so is its other name in the real folder. */
  private takeBack(from: string, target: string): void {
    const before = this.carried.get(from);
    this.carried.delete(from);
    const there = lstatOrNull(target);
    if (!before || !there) return;
    const same =
      before.kind === 'file' ? there.isFile() && fileId(there) === before.id
      : before.kind === 'folder' ? linkTargetOrNull(target) === from
      : linkTargetOrNull(target) === before.to;
    if (same) unlinkSync(target);
  }

  /**
   * Carries everything over for good. Call it once the command has ended; a second call does nothing.
   * Returns what the person or the model should know, such as a name that was taken twice.
   */
  finish(): readonly string[] {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
      this.look();
    }
    running.delete(this);
    const notes: string[] = [];
    for (const folder of this.folders) {
      if (!lstatOrNull(folder.path)) continue;
      const kept = new Set(folder.covered);
      for (const rel of folder.hidden) {
        const entry = protectedEntry(folder.path, rel);
        if (!entry) continue;
        try {
          rmSync(entry, { recursive: true });
          notes.push(`${join(folder.target, rel)} is protected and was not saved.`);
        } catch {
          kept.add(firstPart(rel));
        }
      }
      this.clearMountPoints(folder);
      const names = namesIn(folder.path).filter((name) => !kept.has(name));
      if (names.length > 0) {
        try {
          withRealFolder(folder.target, (real) => {
            for (const name of names) {
              try {
                settle({ at: folder.path, name: folder.path }, { at: real, name: folder.target }, name, notes);
              } catch (err) {
                notes.push(`${join(folder.target, name)} could not be written (${err instanceof Error ? err.message : String(err)}). It is kept in ${join(folder.path, name)}.`);
              }
            }
          });
        } catch (err) {
          notes.push(`${folder.target} could not be written to (${err instanceof Error ? err.message : String(err)}). The new files are kept in ${folder.path}.`);
        }
      }
      try {
        rmdirSync(folder.path);
      } catch {
        // Something is still in it; the next start tries again.
      }
    }
    if (!namesIn(this.dir).some((name) => name !== LIST_NAME)) {
      try {
        rmSync(join(this.dir, LIST_NAME), { force: true });
        rmdirSync(this.dir);
      } catch {
        // Left for the next start.
      }
    }
    return notes;
  }

  /** Removes the empty mount points and the copied links. What is no longer empty or the same is the command's. */
  private clearMountPoints(folder: StandInFolder): void {
    for (const name of [...folder.bound, ...folder.covered]) {
      const path = join(folder.path, name);
      const st = lstatOrNull(path);
      try {
        if (st?.isDirectory()) rmdirSync(path);
        else if (st?.isFile() && st.size === 0) unlinkSync(path);
      } catch {
        // Not empty.
      }
    }
    for (const [name, to] of Object.entries(folder.links)) {
      const path = join(folder.path, name);
      if (linkTargetOrNull(path) === to) unlinkSync(path);
    }
  }

  /** Carries over what commands of a GoodVibes that is no longer running have left behind. */
  static finishAbandoned(homeDir?: string): void {
    for (const root of listStandInRoots(homeDir)) {
      checkedForAbandoned.add(root);
      for (const id of namesIn(root)) {
        const [pid, start] = id.split('-');
        if (!pid || !start || processStart(Number(pid)) === start) continue;
        const dir = join(root, id);
        let folders: StandInFolder[] = [];
        try {
          folders = readFolderList(readFileSync(join(dir, LIST_NAME), 'utf8'), dir);
        } catch {
          // No list: the command never started, so the folders are empty.
          for (const name of namesIn(dir)) {
            try {
              rmdirSync(join(dir, name));
            } catch {
              // Not empty: leave it.
            }
          }
        }
        for (const note of new StandInFolders(dir, folders).finish()) console.warn(`[goodvibes:sandbox] ${note}`);
      }
    }
  }
}

function readFolderList(text: string, dir: string): StandInFolder[] {
  const parsed: unknown = JSON.parse(text);
  if (!Array.isArray(parsed)) throw new Error('not a list of folders');
  const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : []);
  return parsed.flatMap((entry: unknown) => {
    if (typeof entry !== 'object' || entry === null || !('path' in entry) || !('target' in entry)) return [];
    const { path, target } = entry;
    if (typeof path !== 'string' || typeof target !== 'string' || dirname(path) !== dir) return [];
    const links: Record<string, string> = {};
    if ('links' in entry && typeof entry.links === 'object' && entry.links !== null) {
      for (const [name, to] of Object.entries(entry.links)) if (typeof to === 'string') links[name] = to;
    }
    return [{
      path,
      target,
      bound: strings('bound' in entry ? entry.bound : undefined),
      covered: strings('covered' in entry ? entry.covered : undefined),
      links,
      hidden: strings('hidden' in entry ? entry.hidden : undefined),
    }];
  });
}

let nextNumber = 0;
const running = new Set<StandInFolders>();
const checkedForAbandoned = new Set<string>();

/** Brings the real folders up to date now, for a command or tool that is about to look at them. */
export function carryOverNewFiles(): void {
  for (const folders of running) folders.look();
}

/** Where a link in a real folder leads to when it stands for a folder a running command has made, or null. */
export function newFolderBehindLink(path: string): string | null {
  const target = linkTargetOrNull(path);
  return target !== null && isStandInContentPath(target) && basename(target) === basename(path) ? target : null;
}
