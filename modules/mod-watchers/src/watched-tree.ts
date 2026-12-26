/**
 * A watched folder with everything in it, or one watched file. Work that may take long is done in steps, so that neither
 * the service nor another watcher waits for a large folder.
 */
import { readdirSync, realpathSync, statSync, type Stats } from 'node:fs';
import { sep } from 'node:path';
import { unrefTimer } from '@goodvibes/contracts';
import { isRefused, Pace, rest } from '@goodvibes/sandbox';
import { contentOf, hashOf, LARGEST_READ, lookAt, sizeAndTime } from './file-content.ts';
import { folderId, type FolderWatches } from './folder-watches.ts';

/** They hold what programs make for themselves. */
const LEFT_OUT: ReadonlySet<string> = new Set(['.git', 'node_modules', '.goodvibes']);
const LOOK_DELAY_MS = 20;
/** The clock of some file systems goes on in steps as long as this, so a file written since then can change without another time. */
const CLOCK_STEP_MS = 2_000;
/** Of many changes the first are told before the rest is compared. */
const TOLD_AT_ONCE = 1_000;
/** So much of a new watcher's files is read beforehand. A file after that which is written again with the same counts as changed the first time. */
const READ_BEFOREHAND = 256 * 1024 * 1024;
/** Opening a file takes as long as reading so much of it. */
const AT_LEAST_PER_FILE = 64 * 1024;

export interface FileChange {
  readonly path: string;
  readonly eventKind: 'created' | 'modified' | 'deleted';
  readonly before: string | null;
  readonly now: string | null;
}

export interface NotWatched {
  readonly path: string;
  readonly why: string;
}

export interface TreeSetup {
  /** The folder, as it really is. It throws when there is none that may be watched. */
  readonly folder: () => string;
  /** Another one below it. It throws when it may not be watched. */
  readonly mayEnter: (dir: string) => void;
  /** The name of the only file that is watched in the folder. */
  readonly only?: string | undefined;
  readonly isRecursive: boolean;
  readonly matches: (path: string) => boolean;
  readonly debounceMs: number;
}

export interface TreeHost {
  /** None: nothing is told, everything is looked through again and again. */
  readonly watches: FolderWatches | undefined;
  readonly isOwnWrite: (path: string) => boolean;
  readonly onChanges: (changes: readonly FileChange[]) => void;
  /** Why there is nothing to watch, or that there is something again. */
  readonly onProblem: (problem: string | undefined) => void;
  /** Everything was looked through for the first time. */
  readonly onRead: () => void;
  /** What the only file contains now. */
  readonly onHash: (hash: string | null) => void;
}

export interface TreeState {
  readonly files: number;
  /** It is looked through for the first time. */
  readonly isReading: boolean;
  /** So many of its folders are looked through again and again, because the system has no room for more watches. */
  readonly lookedThrough: number;
  readonly notWatched: readonly NotWatched[];
}

/** What becomes of what is found. */
type How =
  /** It was there when the watching began. */
  | 'known'
  /** It is told now. */
  | 'now'
  /** It is told when nothing more has happened to the file for a moment. */
  | 'settled'
  /** It is told when somebody asks what has changed. */
  | 'quiet';

type Work<T = void> = Generator<void, T>;

interface KnownFile {
  /** Together they tell that a file was written, or that another one is in its place. */
  id: number;
  size: number;
  writtenAt: number;
  /** It was written, or got other rights. */
  touchedAt: number;
  isFresh: boolean;
  /** Its content when it was told last. Null when there was no file, undefined until it was read. */
  hash: string | null | undefined;
  /** It may contain something else than was told last. */
  isBehind: boolean;
  /** The comparison that began last. */
  comparing: object | undefined;
}

interface Folder {
  readonly dir: string;
  readonly parent: Folder | undefined;
  /** Which folder it was when it was looked through. None before that, and when it is gone. */
  id: string | undefined;
  isGone: boolean;
  unwatch: (() => void) | undefined;
  readonly files: Map<string, KnownFile>;
  readonly folders: Map<string, Folder>;
  /** Names of what has changed since the last look. */
  named: Set<string> | undefined;
  look: ReturnType<typeof setTimeout> | undefined;
  /** Those of them that are looked at before the whole folder is. */
  readonly namedNow: Set<string>;
  lookAtNamed: ReturnType<typeof setTimeout> | undefined;
  isLooking: boolean;
  lookTookMs: number;
}

const folderAt = (dir: string, parent?: Folder): Folder => ({
  dir, parent, id: undefined, isGone: false, unwatch: undefined, files: new Map(), folders: new Map(),
  named: undefined, look: undefined, namedNow: new Set(), lookAtNamed: undefined, isLooking: false, lookTookMs: 0,
});

const GONE = -1;
const noFile = (hash: string | null): KnownFile => ({ id: 0, size: GONE, writtenAt: 0, touchedAt: 0, isFresh: false, hash, isBehind: true, comparing: undefined });

const isOther = (known: KnownFile, st: Stats): boolean => known.id !== st.ino || known.size !== st.size || known.writtenAt !== st.mtimeMs;

const take = (known: KnownFile, st: Stats): void => {
  known.id = st.ino;
  known.size = st.size;
  known.writtenAt = st.mtimeMs;
  known.touchedAt = st.ctimeMs;
  known.isFresh = Date.now() - st.ctimeMs < CLOCK_STEP_MS;
};

const pathOf = (folder: Folder, name: string): string => `${folder.dir}${sep}${name}`;

const reasonOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** The folder and all below it. */
function* below(top: Folder): Generator<Folder, void> {
  const left = [top];
  for (let folder = left.pop(); folder; folder = left.pop()) {
    yield folder;
    for (const child of folder.folders.values()) left.push(child);
  }
}

/** The contents of the files are read one after the other, for all watchers. */
let contents: Promise<void> = Promise.resolve();

export class WatchedTree {
  private root: Folder | undefined;
  private isOn = false;
  private wasRead = false;
  /** Goes up when the watching ends, so that what still goes on then ends too. */
  private round = 0;
  private watched = 0;
  private readonly unwatched = new Set<Folder>();
  private readonly notWatched = new Map<Folder, readonly NotWatched[]>();
  /** Where something has happened, and from when on it is compared. */
  private readonly settling = new Map<string, { readonly from: number; readonly compare: (found: FileChange[]) => Work }>();
  private settleTimer: ReturnType<typeof setTimeout> | undefined;
  private firstWork: Work | undefined;
  private firstReading: Promise<void> | undefined;
  private isLookingAgain = false;
  private lookAgainAt = 0;

  /** @param lastHash what the only file contained when it was told last, by an earlier run */
  constructor(private readonly setup: TreeSetup, private readonly host: TreeHost, private lastHash: string | null = null) {}

  /** @param steps how much of it is done at once. The rest goes on beside everything else. */
  begin(how: 'known' | 'quiet', steps: number): void {
    this.end();
    this.isOn = true;
    const work = this.readAll(this.wasRead || this.setup.only !== undefined ? how : 'known', []);
    this.firstWork = work;
    for (let step = 0; step < steps; step += 1) {
      if (!work.next().done) continue;
      this.endFirst(work);
      return;
    }
    const { round } = this;
    this.firstReading = rest().then(async () => {
      if (round === this.round && await this.goOn(work)) this.endFirst(work);
    });
  }

  private endFirst(work: Work): void {
    if (this.firstWork !== work) return;
    this.firstWork = undefined;
    this.firstReading = undefined;
    this.wasRead = true;
    this.host.onRead();
    contents = contents.then(() => this.readContents()).catch(() => {});
  }

  end(): void {
    this.round += 1;
    this.isOn = false;
    this.firstWork = undefined;
    this.firstReading = undefined;
    this.isLookingAgain = false;
    this.lookAgainAt = 0;
    clearTimeout(this.settleTimer);
    this.settleTimer = undefined;
    this.settling.clear();
    if (this.root) this.unwatchBelow(this.root);
  }

  /** What has changed since it was told last. When `signal` ends the look, what was found until then. */
  async look(signal?: AbortSignal): Promise<FileChange[]> {
    const found: FileChange[] = [];
    if (signal?.aborted) return found;
    await Promise.race([this.firstReading, ...(signal ? [new Promise((resolve) => { signal.addEventListener('abort', resolve, { once: true }); })] : [])]);
    if (this.isOn && !signal?.aborted) await this.goOn(this.readAll('now', found), signal);
    return found;
  }

  /** The same without letting anything else go on. */
  lookAtOnce(): FileChange[] {
    const found: FileChange[] = [];
    if (!this.isOn) return found;
    const { firstWork } = this;
    if (firstWork) {
      while (!firstWork.next().done);
      this.endFirst(firstWork);
    }
    const work = this.readAll('now', found);
    while (!work.next().done);
    return found;
  }

  /** Whether something in it can change without a word from the system. */
  needsLook(): boolean {
    return this.isOn && (this.unwatched.size > 0 || !this.root || this.root.id !== folderId(this.root.dir));
  }

  /** Looks through what the system tells nothing about. It spends no more than a tenth of the time with that. */
  async lookAgain(): Promise<void> {
    if (this.isLookingAgain || this.firstWork || performance.now() < this.lookAgainAt || !this.needsLook()) return;
    const { round } = this;
    this.isLookingAgain = true;
    const since = performance.now();
    const found: FileChange[] = [];
    await this.goOn(this.readUnwatched(found));
    if (round === this.round) {
      this.isLookingAgain = false;
      this.lookAgainAt = performance.now() + (performance.now() - since) * 9;
    }
    this.tell(found);
  }

  describe(): TreeState {
    let files = 0;
    if (this.root) for (const folder of below(this.root)) files += folder.files.size;
    return {
      files,
      isReading: this.firstWork !== undefined,
      lookedThrough: this.host.watches ? [...this.unwatched].filter((folder) => !this.isShut(folder)).length : 0,
      notWatched: [...this.notWatched.values()].flat(),
    };
  }

  covers(path: string): boolean {
    let dir = this.root?.dir;
    try {
      dir ??= this.setup.folder();
    } catch {
      return false;
    }
    const { only } = this.setup;
    return only === undefined ? path.startsWith(`${dir}${sep}`) : path === `${dir}${sep}${only}`;
  }

  /** Whether the state that this file is in now was already compared. */
  hasSeen(path: string): boolean {
    let folder = this.root;
    if (!folder) return false;
    const names = path.slice(folder.dir.length + 1).split(sep);
    const name = names.pop() ?? '';
    for (const next of names) folder = folder?.folders.get(next);
    const known = folder?.files.get(name);
    const st = lookAt(path);
    if (!known) return !st?.isFile() || !this.setup.matches(path);
    return st !== undefined && !known.isBehind && !isOther(known, st);
  }

  /** Whether it came to its end. */
  private async goOn(work: Work, signal?: AbortSignal): Promise<boolean> {
    const { round } = this;
    const pace = new Pace();
    try {
      while (!work.next().done) {
        if (!pace.isDue()) continue;
        await pace.rest();
        if (round === this.round && !signal?.aborted) continue;
        work.return();
        return false;
      }
      return true;
    } catch (err) {
      if (round === this.round) this.host.onProblem(reasonOf(err));
      return false;
    }
  }

  private tell(found: readonly FileChange[]): void {
    if (found.length > 0) this.host.onChanges(found);
  }

  private *readAll(how: How, found: FileChange[]): Work {
    const { only } = this.setup;
    let dir: string | undefined;
    let problem = 'There is no such folder.';
    try {
      dir = this.setup.folder();
    } catch (err) {
      problem = reasonOf(err);
    }
    const isThere = dir !== undefined && folderId(dir) !== undefined;
    this.host.onProblem(isThere ? undefined : problem);
    const { root } = this;
    if (root && (!isThere || root.dir !== dir)) {
      if (only !== undefined && isThere) {
        // The link to its folder leads somewhere else now
        this.lastHash = root.files.get(only)?.hash ?? null;
        this.unwatchBelow(root);
      } else {
        yield* this.missFolder(root, how, found);
      }
      if (isThere) this.root = undefined;
    }
    if (dir === undefined || !isThere) return;
    if (!this.root) {
      this.root = folderAt(dir);
      if (only !== undefined && this.lastHash !== null) this.root.files.set(only, noFile(this.lastHash));
    }
    yield* this.readBelow(this.root, how, found);
  }

  private *readUnwatched(found: FileChange[]): Work {
    if (!this.root || this.root.id !== folderId(this.root.dir)) {
      yield* this.readAll('now', found);
      return;
    }
    this.host.watches?.tryAgain();
    for (const folder of [...this.unwatched]) {
      if (!this.unwatched.has(folder)) continue;
      const { others } = yield* this.readFolder(folder, 'now', found);
      for (const child of others) yield* this.readBelow(child, 'now', found);
    }
  }

  private *readBelow(top: Folder, how: How, found: FileChange[]): Work {
    for (const folder of below(top)) yield* this.readFolder(folder, how, found);
  }

  /** Compares a folder with what is known of it. Whether there is news, and the folders in it that weren't there before. */
  private *readFolder(folder: Folder, how: How, found: FileChange[]): Work<{ readonly isNews: boolean; readonly others: readonly Folder[] }> {
    const others: Folder[] = [];
    const id = folderId(folder.dir);
    // What becomes of it is up to the folder that it was in
    if (id === undefined) return { isNews: false, others };
    if (folder.id !== id) this.unwatchBelow(folder);
    folder.id = id;
    folder.isGone = false;
    // First the watch, so that nothing gets lost in between
    this.watch(folder);
    const missing: NotWatched[] = [];
    let isNews = false;
    let isWhole = false;
    const { named } = folder;
    folder.named = undefined;
    folder.isLooking = true;
    try {
      const listed = this.listed(folder);
      if (typeof listed === 'string') {
        missing.push({ path: folder.dir, why: listed });
        isWhole = true;
        return { isNews, others };
      }
      const files = new Set<string>();
      const folders = new Set<string>();
      for (const { name, isFolder, isLink } of listed) {
        yield;
        const path = pathOf(folder, name);
        const isMatch = !isFolder && this.setup.matches(path);
        if (isFolder) {
          if (!this.setup.isRecursive) continue;
          folders.add(name);
          const known = folder.folders.get(name);
          // One without an id is still to be read by whoever found it
          if (known && !known.isGone && (known.id === undefined || known.id === folderId(path)) && !(named?.has(name) && this.isShut(known))) continue;
          try {
            this.setup.mayEnter(path);
          } catch (err) {
            missing.push({ path, why: reasonOf(err) });
            continue;
          }
          const child = known ?? folderAt(path, folder);
          folder.folders.set(name, child);
          others.push(child);
        } else if (isLink) {
          if (this.leadsSomewhere(path, isMatch)) missing.push({ path, why: 'a link, and links are not followed' });
        } else if (isMatch) {
          const st = lookAt(path);
          if (st?.isFile()) {
            files.add(name);
            if (yield* this.meetFile(folder, name, st, how, found, named?.has(name) === true)) isNews = true;
          } else if (st) {
            missing.push({ path, why: 'neither a file nor a folder' });
          }
        }
      }
      for (const name of folder.files.keys()) {
        if (files.has(name)) continue;
        yield;
        if (how === 'now') yield* this.compareInto(folder, name, found);
        else if (this.missFile(folder, name, how)) isNews = true;
      }
      for (const [name, child] of folder.folders) {
        if (!folders.has(name) && (yield* this.missFolder(child, how, found))) isNews = true;
      }
      isWhole = true;
      return { isNews: isNews || others.length > 0, others };
    } finally {
      folder.isLooking = false;
      if (missing.length > 0) this.notWatched.set(folder, missing);
      else if (isWhole) this.notWatched.delete(folder);
    }
  }

  /** Whether nobody could tell what is in it, as without permission. */
  private isShut(folder: Folder): boolean {
    return this.notWatched.get(folder)?.some(({ path }) => path === folder.dir) === true;
  }

  /** What is in a folder, or why nobody can tell. */
  private listed(folder: Folder): string | readonly { readonly name: string; readonly isFolder: boolean; readonly isLink: boolean }[] {
    const { only } = this.setup;
    if (only !== undefined) {
      const st = lookAt(pathOf(folder, only));
      return st ? [{ name: only, isFolder: false, isLink: st.isSymbolicLink() }] : [];
    }
    try {
      return readdirSync(folder.dir, { withFileTypes: true }).filter(({ name }) => !LEFT_OUT.has(name)).map((entry) => {
        const isLink = entry.isSymbolicLink();
        // Some file systems don't tell in the list what it is
        const isFolder = entry.isDirectory() || (!isLink && !entry.isFile() && lookAt(pathOf(folder, entry.name))?.isDirectory() === true);
        return { name: entry.name, isFolder, isLink };
      });
    } catch (err) {
      return isRefused(err) ? 'no permission to read it' : reasonOf(err);
    }
  }

  /** Whether something that belongs to the watched files is behind a link, and is not watched where it is. */
  private leadsSomewhere(path: string, isMatch: boolean): boolean {
    try {
      const target = statSync(path);
      if (this.setup.only === undefined && this.root && realpathSync(path).startsWith(`${this.root.dir}${sep}`)) return false;
      return isMatch || (this.setup.isRecursive && target.isDirectory());
    } catch {
      return false;
    }
  }

  /** Whether there is news about the file. */
  private *meetFile(folder: Folder, name: string, st: Stats, how: How, found: FileChange[], isNamed: boolean): Work<boolean> {
    const known = folder.files.get(name);
    if (how === 'now') {
      if (!known || known.isBehind || known.isFresh || known.touchedAt !== st.ctimeMs || isOther(known, st)) yield* this.compareInto(folder, name, found);
      return false;
    }
    if (!known) {
      const isLarge = st.size > LARGEST_READ;
      const isOnly = this.setup.only !== undefined;
      // Up to 4.4.0 nothing was kept of a large one
      const wasThere = how === 'known' || (how === 'quiet' && isLarge && isOnly);
      const file = noFile(null);
      take(file, st);
      folder.files.set(name, file);
      if (wasThere) {
        file.hash = undefined;
        file.isBehind = false;
        if (isLarge || isOnly || file.isFresh) yield* this.learn(folder, name, file, st);
      } else if (how === 'settled') {
        this.settleFile(folder, name);
      }
      return true;
    }
    if (isOther(known, st)) {
      take(known, st);
      known.isBehind = true;
    } else {
      // Other rights don't come with another content. Only for one that was written a moment before it was looked at last the time says nothing.
      if (how === 'quiet' || known.hash === undefined) return false;
      if (known.touchedAt === st.ctimeMs && !(known.isFresh && isNamed)) return false;
      take(known, st);
    }
    if (how === 'settled') this.settleFile(folder, name);
    return true;
  }

  /** Reads what the file contained when the watching began. */
  private *learn(folder: Folder, name: string, known: KnownFile, st: Stats): Work {
    const hash = st.size > LARGEST_READ ? sizeAndTime(st) : (yield* contentOf(pathOf(folder, name))) ?? sizeAndTime(st);
    if (known.hash !== undefined || known.isBehind || known.comparing) return;
    known.hash = hash;
    if (this.setup.only !== undefined) this.host.onHash(hash);
  }

  /** Reads a file, and says what is different from what was told last. */
  private *compare(folder: Folder, name: string): Work<FileChange | undefined> {
    const path = pathOf(folder, name);
    const known = folder.files.get(name) ?? noFile(null);
    folder.files.set(name, known);
    const comparing = {};
    known.comparing = comparing;
    const { isBehind } = known;
    const st = lookAt(path);
    const isSame = st !== undefined && !isBehind && !isOther(known, st);
    let now: string | null = null;
    if (st?.isFile()) {
      const content = st.size > LARGEST_READ ? undefined : yield* contentOf(path);
      if (content !== undefined) now = content;
      else now = isSame && typeof known.hash === 'string' ? known.hash : sizeAndTime(st);
    }
    // Another one that began since then has seen more
    if (known.comparing !== comparing || folder.files.get(name) !== known) return undefined;
    known.comparing = undefined;
    const before = known.hash;
    if (st && now !== null) {
      take(known, st);
      known.hash = now;
      known.isBehind = false;
    } else {
      folder.files.delete(name);
    }
    if (before === now || (before === undefined && isSame)) return undefined;
    if (this.setup.only !== undefined) this.host.onHash(now);
    if (this.host.isOwnWrite(path)) return undefined;
    return { path, eventKind: now === null ? 'deleted' : before === null ? 'created' : 'modified', before: before ?? null, now };
  }

  private *compareInto(folder: Folder, name: string, found: FileChange[]): Work {
    const change = yield* this.compare(folder, name);
    if (change) found.push(change);
  }

  /** All files below a folder of which something is still to be told. */
  private *compareBelow(top: Folder, found: FileChange[]): Work {
    for (const folder of below(top)) {
      for (const [name, known] of folder.files) {
        yield;
        if (known.isBehind) yield* this.compareInto(folder, name, found);
      }
    }
    if (folderId(top.dir) !== undefined) return;
    this.unwatchBelow(top);
    const name = top.dir.slice(top.dir.lastIndexOf(sep) + 1);
    if (top.parent?.folders.get(name) === top) top.parent.folders.delete(name);
  }

  /** A folder is gone, with everything that was in it. Whether that is news. */
  private *missFolder(top: Folder, how: How, found: FileChange[]): Work<boolean> {
    const isNews = !top.isGone;
    for (const folder of below(top)) {
      yield;
      folder.id = undefined;
      folder.isGone = true;
      for (const known of folder.files.values()) {
        known.size = GONE;
        known.isBehind = true;
      }
    }
    this.unwatchBelow(top);
    if (how === 'now') yield* this.compareBelow(top, found);
    else if (how === 'settled' && isNews) this.settle(top.dir, (all) => this.compareBelow(top, all));
    return isNews;
  }

  private settleFile(folder: Folder, name: string): void {
    this.settle(pathOf(folder, name), (found) => this.compareInto(folder, name, found));
  }

  /** Compares once nothing has happened there for a moment. */
  private settle(path: string, compare: (found: FileChange[]) => Work): void {
    // The last one that something has happened to comes last
    this.settling.delete(path);
    this.settling.set(path, { from: performance.now() + this.setup.debounceMs, compare });
    this.settleSoon();
  }

  private settleSoon(): void {
    const [next] = this.settling.values();
    if (this.settleTimer || !next) return;
    const { round } = this;
    this.settleTimer = setTimeout(() => {
      const found: FileChange[] = [];
      void this.goOn(this.compareSettled(found)).then(() => {
        this.tell(found);
        if (round !== this.round) return;
        this.settleTimer = undefined;
        this.settleSoon();
      });
    }, Math.max(0, next.from - performance.now()));
    unrefTimer(this.settleTimer);
  }

  private *compareSettled(found: FileChange[]): Work {
    for (const [path, { from, compare }] of this.settling) {
      if (from > performance.now() || found.length >= TOLD_AT_ONCE) return;
      yield;
      this.settling.delete(path);
      yield* compare(found);
    }
  }

  private watch(folder: Folder): void {
    if (folder.unwatch || folder.id === undefined) return;
    folder.unwatch = this.host.watches?.add(folder.dir, folder.id, this.watched, {
      changed: (name) => this.lookSoon(folder, name),
      ended: () => {
        folder.unwatch = undefined;
        this.watched -= 1;
        this.unwatched.add(folder);
      },
    });
    if (!folder.unwatch) {
      this.unwatched.add(folder);
      return;
    }
    this.watched += 1;
    this.unwatched.delete(folder);
    // There a watch begins only a moment after it was made
    if (process.platform === 'darwin') this.lookSoon(folder, null, 60);
  }

  private unwatchBelow(top: Folder): void {
    for (const folder of below(top)) {
      if (folder.unwatch) this.watched -= 1;
      folder.unwatch?.();
      folder.unwatch = undefined;
      clearTimeout(folder.look);
      clearTimeout(folder.lookAtNamed);
      folder.look = undefined;
      folder.lookAtNamed = undefined;
      this.unwatched.delete(folder);
      this.notWatched.delete(folder);
    }
  }

  /** Of several changes at the same moment only the first is named, so the folder is looked through a moment later, once for all of them. */
  private lookSoon(folder: Folder, name: string | null, delayMs = LOOK_DELAY_MS): void {
    if (!this.isOn) return;
    // The larger the folder, the less often
    const wait = Math.max(delayMs, folder.lookTookMs * 10);
    if (name !== null) {
      (folder.named ??= new Set()).add(name);
      if (wait > LOOK_DELAY_MS) this.lookAtNamedSoon(folder, name);
    }
    if (folder.look) return;
    folder.look = setTimeout(() => {
      folder.look = undefined;
      if (folder.isLooking) this.lookSoon(folder, null);
      else void this.goOn(this.lookInto(folder));
    }, wait);
    unrefTimer(folder.look);
  }

  /** What the system has named doesn't wait until its large folder is looked through. */
  private lookAtNamedSoon(folder: Folder, name: string): void {
    folder.namedNow.add(name);
    if (folder.lookAtNamed) return;
    folder.lookAtNamed = setTimeout(() => {
      folder.lookAtNamed = undefined;
      const names = [...folder.namedNow];
      folder.namedNow.clear();
      void this.goOn(this.lookAtNamed(folder, names));
    }, LOOK_DELAY_MS);
    unrefTimer(folder.lookAtNamed);
  }

  private *lookAtNamed(folder: Folder, names: readonly string[]): Work {
    for (const name of names) {
      const path = pathOf(folder, name);
      const st = lookAt(path);
      if (!st) this.missFile(folder, name, 'settled');
      else if (st.isFile() && this.setup.matches(path)) yield* this.meetFile(folder, name, st, 'settled', [], true);
      yield;
    }
  }

  /** A file is gone. Whether that is news. */
  private missFile(folder: Folder, name: string, how: How): boolean {
    const known = folder.files.get(name);
    if (!known || known.size === GONE) return false;
    known.size = GONE;
    known.isBehind = true;
    if (how === 'settled') this.settleFile(folder, name);
    return true;
  }

  private *lookInto(folder: Folder): Work {
    if (folder === this.root && folderId(folder.dir) !== folder.id) {
      yield* this.readAll('settled', []);
      return;
    }
    const since = performance.now();
    const { isNews, others } = yield* this.readFolder(folder, 'settled', []);
    folder.lookTookMs = performance.now() - since;
    // What happened just now may not have been told at all, so after a change comes one more look
    if (isNews) this.lookSoon(folder, null);
    for (const child of others) {
      yield* this.readBelow(child, 'quiet', []);
      this.settle(child.dir, (found) => this.compareBelow(child, found));
    }
  }

  /** Reads what the files contain that were there from the beginning, so that one that is written again with the same isn't told as changed. */
  private async readContents(): Promise<void> {
    const { round, root } = this;
    if (!root || !this.isOn) return;
    const pace = new Pace();
    let size = 0;
    for (const folder of below(root)) {
      for (const [name, known] of folder.files) {
        if (pace.isDue()) await pace.rest();
        if (round !== this.round || size >= READ_BEFOREHAND) return;
        if (known.hash !== undefined || known.isBehind) continue;
        size += Math.max(known.size, AT_LEAST_PER_FILE);
        const path = pathOf(folder, name);
        const hash = await hashOf(path);
        const st = lookAt(path);
        if (st && !isOther(known, st) && known.hash === undefined && !known.isBehind && !known.comparing) known.hash = hash ?? sizeAndTime(st);
      }
    }
  }
}
