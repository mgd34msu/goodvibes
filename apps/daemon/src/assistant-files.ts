/**
 * The files of the assistant on all of the user's machines: those in its folder, and those that belong to messages of its
 * chat. Each goes in pieces to the machines that don't have it. One that was changed, or deleted, only on another machine
 * is changed or deleted here. One that was changed on both is on all of them as it was changed last. Before another machine
 * changes or deletes one here, it is looked at whether that was changed here meanwhile.
 */
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, createReadStream, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { appendFile, chmod, constants, copyFile, lstat, mkdir, readdir, readFile, rename, rm, rmdir, utimes } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import {
  ASSISTANT_CHAT_ID, eventWithFiles, type AssistantCopy, type AttachmentRecord, type EventEnvelope, type SessionEvent,
} from '@goodvibes/contracts';
import { unfinishedPath } from '@goodvibes/documents/atomic-files';
import { CLOCK_WAS_SET_MS, groupTimeOf, moveOf, setForwardBy, type GroupTime } from '@goodvibes/kernel';
import type { AssistantStore, LiveKind, LiveRows, StoreClock } from '@goodvibes/mod-assistant';
import { assistantFolder, escapesRelative, hasUnfinishedName, realPath, removeIfUnfinished, removeTree, unfinishedName } from '@goodvibes/sandbox';
import { filesOf } from './assistant-chat-copy.ts';
import { attachmentFilesDir } from './attachment-files.ts';
import type { DaemonContext } from './daemon-context.ts';
import { heldFilePath, keepWholeFile, letGoOfFile, SEEN_PREFIX } from './tool-output-files.ts';

const FILE = 'file';
const PIECE = 'piece';
const PIECE_BYTES = 256 * 1024;
/** Before the name of a file in its folder, and before the hash of one that is kept beside its chat. */
const IN_FOLDER = 'folder/';
const BESIDE = 'beside/';
/** What programs put there by themselves and can get again, often for this machine only. */
const LEFT_OUT: ReadonlySet<string> = new Set(['node_modules', '__pycache__']);
/** Python marks a folder with its packages with this file. */
const PYTHON_TAG = 'pyvenv.cfg';
const HASH_RE = /^[0-9a-f]{64}$/;
/** After these something in the folder can be different. */
const CHANGES_FILES: ReadonlySet<SessionEvent['type']> = new Set<SessionEvent['type']>(['turn.completed', 'turn.failed', 'turn.cancelled']);

/** A file on this disk as it was when it was last looked at. */
interface KnownFile {
  readonly name: string;
  readonly hash: string;
  readonly size: number;
  readonly mode: number;
  /** When it was changed last. */
  readonly at: number;
}

/** A file as all machines know it. */
interface SharedFile extends Omit<KnownFile, 'name'> {
  /** Stands in the names of its pieces. Each time it is given to the others it comes in new ones, which they don't take for those they had. */
  readonly given: string;
}

/** A file on this disk. */
interface FileHere {
  readonly path: string;
  readonly size: number;
  readonly mode: number;
  readonly at: number;
}

const pieceId = ({ hash, given }: Pick<SharedFile, 'hash' | 'given'>, piece: number): string => `${hash}:${piece}:${given}`;
const piecesOf = (size: number): number => Math.max(1, Math.ceil(size / PIECE_BYTES));

function inPieceId(id: string): { readonly hash: string; readonly piece: number; readonly given: string } | undefined {
  const [hash = '', piece = '', given = ''] = id.split(':');
  return HASH_RE.test(hash) && /^\d+$/.test(piece) ? { hash, piece: Number(piece), given } : undefined;
}

async function hashOf(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 })) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

async function fileAt(path: string | undefined): Promise<FileHere | undefined> {
  const file = path === undefined ? undefined : await lstat(path).catch(() => undefined);
  return path !== undefined && file?.isFile() ? { path, size: file.size, mode: file.mode & 0o777, at: file.mtimeMs } : undefined;
}

const isSameFile = (a: Pick<FileHere, 'size' | 'at'> | undefined, b: Pick<FileHere, 'size' | 'at'> | undefined): boolean =>
  a?.size === b?.size && a?.at === b?.at;

/** By how much the clock of this computer was set forward since the files were looked through last. */
const CLOCK_SET = 'assistant.filesClockSet';
const clockSetSince = (sink: Pick<DaemonContext['sink'], 'getSetting'>): number => sink.getSetting<number>(CLOCK_SET, 0);
const noteClockSet = (sink: DaemonContext['sink'], by: number): void => sink.setSetting(CLOCK_SET, clockSetSince(sink) + by);

/** The files say themselves when they were changed, by the clock of this computer. */
export function clockOfFiles(sink: DaemonContext['sink']): StoreClock {
  const time = groupTimeOf(sink.db);
  return {
    stamp: () => time.stamp(),
    toCommon: (at) => time.fromHere(at),
    toHere: (at) => time.toHere(at),
    hold: (take) => void time.hold('files', (change) => {
      take((origin, at) => moveOf(change, origin, at));
      const by = setForwardBy(change);
      if (Math.abs(by) >= CLOCK_WAS_SET_MS) noteClockSet(sink, by);
    }),
  };
}

export class AssistantFiles implements AssistantCopy, LiveRows {
  private readonly folder: string;
  /** The pieces of files that aren't here whole yet. */
  private readonly incoming: string;
  private readonly endings: (() => void)[];
  private readonly time: GroupTime;
  private isOver = false;
  private last: Promise<void> = Promise.resolve();
  private next: Promise<void> | undefined;
  private runs = 0;
  /** The next run also looks what has changed on this disk. */
  private looksNext = false;
  private hasLooked = false;
  /** Pieces can be here that nothing needs. */
  private isUntidy = true;
  /** Those of which another machine asked for a piece that couldn't be read any more. */
  private readonly unread = new Set<string>();
  /** Files that messages in the chat name and that aren't here yet. */
  private readonly awaited = new Set<string>();

  constructor(
    private readonly daemon: Pick<DaemonContext, 'sink' | 'engine' | 'dataDir' | 'assistantMachines'>,
    private readonly store: AssistantStore,
  ) {
    const { sink, engine, dataDir, assistantMachines } = daemon;
    const time = groupTimeOf(sink.db);
    this.time = time;
    this.folder = assistantFolder(dataDir);
    this.incoming = join(dataDir, 'assistant-incoming');
    store.live = this;
    store.onTaken = (taken) => {
      if (!taken.has(FILE)) return;
      this.isUntidy = true;
      void this.run(false);
    };
    this.endings = [
      sink.subscribe((envelope) => {
        const { event, sessionId } = envelope;
        if (sessionId === undefined) return;
        const isEnd = CHANGES_FILES.has(event.type) && engine.userSessionOf(sessionId) === ASSISTANT_CHAT_ID;
        // Without another machine there is nobody it would go to.
        if (!isEnd && !(sessionId === ASSISTANT_CHAT_ID && this.namesNewFile(envelope)) || assistantMachines.where() === undefined) return;
        void this.lookThrough();
      }),
      assistantMachines.onMachineBack(() => { void this.lookThrough(); }),
      time.onChange((change) => {
        if (Math.abs(setForwardBy(change)) >= CLOCK_WAS_SET_MS && assistantMachines.where() !== undefined) void this.lookThrough();
      }),
    ];
  }

  /** When a file was changed last, by the clock as it is now. The disk may have that from before the clock was set. */
  private changedAt({ at }: FileHere, setBy: number): number {
    const now = this.time.toHere(this.time.now());
    if (setBy > 0) return at + setBy <= now ? at + setBy : at;
    return at > now ? at + setBy : at;
  }

  dispose(): void {
    this.isOver = true;
    for (const end of this.endings) end();
    if (this.store.live === this) this.store.live = undefined;
  }

  /** Whether a message has a file that the other machines don't know of yet. One that was only passed on here they have from the machine at work. */
  private namesNewFile(envelope: EventEnvelope): boolean {
    if (!this.daemon.assistantMachines.isChatHere()) return false;
    let isNew = false;
    eventWithFiles(envelope, (item) => {
      isNew ||= filesOf([item]).some((hash) => this.store.get(FILE, `${BESIDE}${hash}`) === undefined && this.isHere(hash));
      return item;
    });
    return isNew;
  }

  private get isStopped(): boolean {
    return this.isOver || this.daemon.sink.isClosed();
  }

  // ---------------------------------------------------------------------------
  // For the other machines
  // ---------------------------------------------------------------------------

  changesSince(cursor: string | undefined, maxBytes: number): ReturnType<AssistantCopy['changesSince']> {
    if (!this.hasLooked) {
      this.hasLooked = true;
      void this.lookThrough();
    }
    return this.store.changesSince(cursor, maxBytes);
  }

  take(changes: Parameters<AssistantCopy['take']>[0]): void {
    this.store.take(changes);
  }

  onChange(listener: () => void): () => void {
    return this.store.onChange(listener);
  }

  /** Settles once the other machines can be given all that is there now, and what came from them is in its place. */
  lookThrough(): Promise<void> {
    return this.run(true);
  }

  /** What came from another machine is being put in its place; undefined when all of it is. */
  atWork(): Promise<void> | undefined {
    return this.runs > 0 ? this.last : undefined;
  }

  /** One run after the other. What is asked for while one is at work is done in the next one. */
  private run(looks: boolean): Promise<void> {
    this.looksNext ||= looks;
    if (!this.next) {
      this.runs += 1;
      this.next = this.last.then(async () => {
        const isLooking = this.looksNext;
        this.looksNext = false;
        this.next = undefined;
        if (this.isStopped) return;
        if (isLooking) await this.noteChanges();
        await this.putInPlace();
      }).catch((err: unknown) => {
        if (!this.isStopped) console.warn(`[goodvibes-daemon] The files of the assistant could not all be brought up to date: ${err instanceof Error ? err.message : String(err)}`);
      }).finally(() => { this.runs -= 1; });
      this.last = this.next;
    }
    return this.next;
  }

  // ---------------------------------------------------------------------------
  // What is on this disk
  // ---------------------------------------------------------------------------

  private known(): Map<string, KnownFile> {
    const rows = this.daemon.sink.db.query<KnownFile, []>('SELECT name, hash, size, mode, changed_at AS at FROM daemon_assistant_files').all();
    return new Map(rows.map((row) => [row.name, row]));
  }

  private note(name: string, hash: string, { size, mode, at }: FileHere): void {
    this.daemon.sink.db.query('INSERT OR REPLACE INTO daemon_assistant_files (name, hash, size, mode, changed_at) VALUES (?, ?, ?, ?, ?)')
      .run(name, hash, size, mode, at);
  }

  private forget(name: string): void {
    this.daemon.sink.db.query('DELETE FROM daemon_assistant_files WHERE name = ?').run(name);
  }

  private besideFolder(): string {
    return attachmentFilesDir(this.daemon.dataDir, ASSISTANT_CHAT_ID);
  }

  private pathOf(name: string): string | undefined {
    if (name.startsWith(BESIDE)) {
      const hash = name.slice(BESIDE.length);
      return HASH_RE.test(hash) ? join(this.besideFolder(), `${SEEN_PREFIX}${hash}`) : undefined;
    }
    if (!name.startsWith(IN_FOLDER)) return undefined;
    const parts = name.slice(IN_FOLDER.length).split('/');
    if (parts.some((part) => part === '' || part === '.' || part === '..' || part.includes('\0') || part.includes('\\'))) return undefined;
    return join(this.folder, ...parts);
  }

  /** The files that are there, by name. Without its folder nothing is known of those in it. */
  private async filesThere(): Promise<{ readonly inFolder: Map<string, FileHere> | undefined; readonly beside: Map<string, FileHere> }> {
    const beside = new Map<string, FileHere>();
    const besideFolder = this.besideFolder();
    for (const name of await readdir(besideFolder)) {
      const hash = name.startsWith(SEEN_PREFIX) ? name.slice(SEEN_PREFIX.length) : '';
      const file = HASH_RE.test(hash) ? await fileAt(join(besideFolder, name)) : undefined;
      if (file) beside.set(`${BESIDE}${hash}`, file);
    }
    if (!(await lstat(this.folder).catch(() => undefined))?.isDirectory()) return { inFolder: undefined, beside };
    const inFolder = new Map<string, FileHere>();
    const left = [''];
    for (let inside = left.pop(); inside !== undefined; inside = left.pop()) {
      const entries = await readdir(join(this.folder, inside), { withFileTypes: true }).catch(() => []);
      if (entries.some(({ name }) => name === PYTHON_TAG)) continue;
      for (const entry of entries) {
        const path = join(this.folder, inside, entry.name);
        if (entry.isDirectory()) {
          if (!LEFT_OUT.has(entry.name)) left.push(`${inside}${entry.name}/`);
        } else if (hasUnfinishedName(entry.name)) {
          removeIfUnfinished(path);
        } else if (entry.isFile()) {
          const file = await fileAt(path);
          if (file) inFolder.set(`${IN_FOLDER}${inside}${entry.name}`, file);
        }
      }
    }
    return { inFolder, beside };
  }

  /** Has the other machines know what has changed here since this was last looked at. */
  private async noteChanges(): Promise<void> {
    const { store, daemon: { sink } } = this;
    const setBy = clockSetSince(sink);
    const { inFolder, beside } = await this.filesThere();
    const known = this.known();
    const unread = new Set(this.unread);
    this.unread.clear();
    for (const [name, file] of [...inFolder ?? [], ...beside]) {
      const before = known.get(name);
      const isKnown = before !== undefined && isSameFile(before, file) && !unread.has(before.hash);
      if (isKnown && before.mode === file.mode) continue;
      const hash = isKnown ? before.hash : await this.hashNow(name, file, before !== undefined && unread.has(before.hash));
      if (this.isStopped) return;
      // It is being written right now, and is looked at again after the next reply.
      if (hash === undefined) continue;
      store.together(() => {
        this.note(name, hash, file);
        const row = store.get<SharedFile>(FILE, name);
        // What another machine has made of it, or that it is gone there, still has to be done here.
        if (before?.hash === hash && row?.hash !== hash) return;
        const mode = before?.mode === file.mode ? row?.mode ?? file.mode : file.mode;
        if (row?.hash === hash && row.mode === mode && !unread.has(hash)) return;
        const changedAt = this.changedAt(file, setBy);
        // Another machine has changed it too, and after that: what it has takes the place of this one.
        if (row && row.hash !== before?.hash && (store.changedAt(FILE, name) ?? 0) > changedAt) return;
        const shared: SharedFile = { hash, size: file.size, mode, at: file.at, given: randomUUID() };
        store.put(FILE, name, shared, changedAt);
        for (let piece = 0; piece < piecesOf(file.size); piece += 1) store.touch(PIECE, pieceId(shared, piece));
        this.isUntidy = true;
      });
    }
    for (const [name, before] of known) {
      const there = name.startsWith(BESIDE) ? beside : inFolder;
      // A drive that takes two names for the same has it under the other one.
      if (!there || there.has(name) || await fileAt(this.pathOf(name))) continue;
      if (this.isStopped) return;
      store.together(() => {
        this.forget(name);
        if (store.get<SharedFile>(FILE, name)?.hash !== before.hash) return;
        store.drop(FILE, name);
        this.isUntidy = true;
      });
    }
    if (setBy !== 0) noteClockSet(sink, -setBy);
  }

  private async hashNow(name: string, file: FileHere, wasUnread: boolean): Promise<string | undefined> {
    const named = name.startsWith(BESIDE) ? name.slice(BESIDE.length) : undefined;
    // The power failed while it was written.
    if (named !== undefined && file.size === 0) return undefined;
    if (named !== undefined && !wasUnread) return named;
    const hash = await hashOf(file.path).catch(() => undefined);
    return isSameFile(await fileAt(file.path), file) && (named ?? hash) === hash ? hash : undefined;
  }

  // ---------------------------------------------------------------------------
  // What came from another machine
  // ---------------------------------------------------------------------------

  private shared(): Map<string, SharedFile> {
    return new Map(this.store.list<SharedFile>(FILE).map(({ id, value }) => [id, value]));
  }

  private async putInPlace(): Promise<void> {
    const shared = this.shared();
    const known = this.known();
    let hasArrived = false;
    for (const [name, file] of shared) {
      if (this.isStopped) return;
      const here = known.get(name);
      if (here?.hash !== file.hash) {
        const isThere = await this.build(name, file, here);
        if (!name.startsWith(BESIDE)) continue;
        if (!isThere) this.awaited.add(file.hash);
        else if (this.awaited.delete(file.hash)) hasArrived = true;
      } else if (here.mode !== file.mode) {
        const before = await fileAt(this.pathOf(name));
        if (!before || !isSameFile(before, here) || before.mode !== here.mode) continue;
        await chmod(before.path, file.mode);
        const there = await fileAt(before.path);
        if (there && isSameFile(there, here)) this.note(name, file.hash, there);
      }
    }
    // After what is new, as that can be one of these under another name.
    for (const [name, here] of known) if (!shared.has(name) && !this.isStopped) await this.takeAway(name, here);
    if (!this.isStopped) await this.tidy();
    if (hasArrived && !this.isStopped) this.showAnew();
  }

  /** False while not all of it is here, or when something else has its place. */
  private async build(name: string, file: SharedFile, here: KnownFile | undefined): Promise<boolean> {
    const target = this.pathOf(name);
    if (target === undefined || !HASH_RE.test(file.hash)) return false;
    if (name.startsWith(BESIDE)) {
      const there = await fileAt(heldFilePath(this.daemon.dataDir, ASSISTANT_CHAT_ID, file.hash) ?? await this.buildBeside(file));
      if (there) this.note(name, file.hash, there);
      return there !== undefined;
    }
    const from = this.contentOf(file.hash);
    if (from === undefined && !(await this.isComplete(file))) return false;
    const folder = dirname(target);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    // A link in it can lead out of the folder on this machine.
    if (escapesRelative(relative(realPath(this.folder), realPath(folder)))) return false;
    const unfinished = join(folder, unfinishedName(basename(target)));
    try {
      if (from !== undefined) await copyFile(from, unfinished, constants.COPYFILE_FICLONE);
      else await this.putTogether(file, unfinished);
      if (!(await this.isWhole(name, file, unfinished))) return false;
      await chmod(unfinished, file.mode);
      await utimes(unfinished, file.at / 1000, file.at / 1000);
      // It was changed here while this was done, or this drive takes the names of two files for the same.
      if (this.isStopped || !isSameFile(await fileAt(target), here)) return false;
      await rename(unfinished, target);
    } finally {
      await rm(unfinished, { force: true });
    }
    const there = await fileAt(target);
    if (there) this.note(name, file.hash, there);
    return there !== undefined;
  }

  private async buildBeside(file: SharedFile): Promise<string | undefined> {
    const { dataDir } = this.daemon;
    if (!(await this.isComplete(file))) return undefined;
    const unfinished = unfinishedPath(join(this.besideFolder(), file.hash));
    try {
      await this.putTogether(file, unfinished);
      if (await this.isWhole(`${BESIDE}${file.hash}`, file, unfinished)) keepWholeFile(dataDir, ASSISTANT_CHAT_ID, unfinished, file.hash);
    } finally {
      await rm(unfinished, { force: true });
    }
    return heldFilePath(dataDir, ASSISTANT_CHAT_ID, file.hash);
  }

  private async isWhole(name: string, { hash }: SharedFile, path: string): Promise<boolean> {
    if (await hashOf(path) === hash) return true;
    console.warn(`[goodvibes-daemon] The file "${name}" of the assistant is damaged as it came from the other computer. It comes again when it is changed there.`);
    await this.dropPieces([hash]);
    return false;
  }

  /** The path of a file on this disk that has this content. */
  private contentOf(hash: string): string | undefined {
    const files = this.daemon.sink.db.query<Pick<KnownFile, 'name' | 'size' | 'at'>, [string]>(
      'SELECT name, size, changed_at AS at FROM daemon_assistant_files WHERE hash = ?',
    ).all(hash);
    for (const { name, size, at } of files) {
      const path = this.pathOf(name);
      const there = path === undefined ? undefined : statSync(path, { throwIfNoEntry: false });
      if (there && isSameFile({ size: there.size, at: there.mtimeMs }, { size, at })) return path;
    }
    return undefined;
  }

  private async isComplete({ hash, size }: SharedFile): Promise<boolean> {
    const there = new Set(await readdir(join(this.incoming, hash)).catch(() => []));
    return Array.from({ length: piecesOf(size) }, (_, piece) => String(piece)).every((piece) => there.has(piece));
  }

  private async putTogether({ hash, size }: SharedFile, path: string): Promise<void> {
    await rm(path, { force: true });
    for (let piece = 0; piece < piecesOf(size); piece += 1) {
      await appendFile(path, await readFile(join(this.incoming, hash, String(piece))), { mode: 0o600 });
    }
  }

  /** It was deleted on another machine. */
  private async takeAway(name: string, here: KnownFile): Promise<void> {
    const there = await fileAt(this.pathOf(name));
    // One that was changed here meanwhile is a new one for the others when it is looked at next.
    if (there && !isSameFile(there, here)) return;
    this.forget(name);
    if (!there) return;
    if (name.startsWith(BESIDE)) {
      letGoOfFile(this.daemon.dataDir, ASSISTANT_CHAT_ID, here.hash);
      return;
    }
    await rm(there.path, { force: true });
    // The folders in which it was the last one. One that isn't empty stays.
    for (let folder = dirname(there.path); folder !== this.folder; folder = dirname(folder)) {
      if (!(await rmdir(folder).then(() => true, () => false))) return;
    }
  }

  /** Lets go of the pieces that no file needs any more, or that are part of a file which is here whole. */
  private async tidy(): Promise<void> {
    if (!this.isUntidy) return;
    this.isUntidy = false;
    const folders = await readdir(this.incoming).catch(() => []);
    const shared = this.shared();
    const known = this.known();
    const given = new Set([...shared.values()].map((file) => file.given));
    const missing = new Set([...shared].flatMap(([name, { hash }]) => (known.get(name)?.hash === hash ? [] : hash)));
    this.store.forget(PIECE, (id) => !given.has(inPieceId(id)?.given ?? ''));
    await this.dropPieces(folders.filter((folder) => !missing.has(folder)));
  }

  /** At once, so that none is lost that comes meanwhile. */
  private async dropPieces(folders: readonly string[]): Promise<void> {
    const gone = folders.map((folder) => {
      const path = join(this.incoming, folder);
      if (!HASH_RE.test(folder)) return path;
      const aside = `${path}-gone`;
      try {
        renameSync(path, aside);
        return aside;
      } catch {
        // It was never there, or the one before is still being removed.
        return undefined;
      }
    });
    for (const path of gone) if (path !== undefined) await removeTree(path);
  }

  // ---------------------------------------------------------------------------
  // The pieces
  // ---------------------------------------------------------------------------

  read(_kind: LiveKind, id: string): string | undefined {
    const { hash, piece } = inPieceId(id) ?? {};
    if (hash === undefined || piece === undefined) return undefined;
    try {
      const path = this.contentOf(hash);
      if (path === undefined) return readFileSync(join(this.incoming, hash, String(piece)), 'base64');
      const file = openSync(path, 'r');
      try {
        const bytes = Buffer.alloc(PIECE_BYTES);
        return bytes.toString('base64', 0, readSync(file, bytes, 0, PIECE_BYTES, piece * PIECE_BYTES));
      } finally {
        closeSync(file);
      }
    } catch {
      // It was changed since. What it is now goes to the others too.
      this.unread.add(hash);
      void this.lookThrough();
      return undefined;
    }
  }

  write(changes: Parameters<LiveRows['write']>[0]): void {
    const wanted = new Map([...this.shared().values()].map((file) => [file.hash, file]));
    let hasNew = false;
    this.isUntidy = true;
    for (const { id, value } of changes) {
      const { hash, piece } = inPieceId(id) ?? {};
      const file = hash === undefined ? undefined : wanted.get(hash);
      if (!file || piece === undefined || piece >= piecesOf(file.size) || typeof value !== 'string' || this.contentOf(file.hash) !== undefined) continue;
      const folder = join(this.incoming, file.hash);
      const path = join(folder, String(piece));
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      try {
        writeFileSync(unfinishedPath(path), Buffer.from(value, 'base64'), { mode: 0o600 });
        renameSync(unfinishedPath(path), path);
      } catch (err) {
        rmSync(unfinishedPath(path), { force: true });
        throw err;
      }
      hasNew = true;
    }
    if (hasNew) void this.run(false);
  }

  // ---------------------------------------------------------------------------
  // In the chat
  // ---------------------------------------------------------------------------

  private isHere(hash: string): boolean {
    return heldFilePath(this.daemon.dataDir, ASSISTANT_CHAT_ID, hash) !== undefined;
  }

  /** Messages of another machine name these. */
  await(hashes: readonly string[]): void {
    for (const hash of hashes) if (!this.isHere(hash)) this.awaited.add(hash);
  }

  /** Fails when another machine has this file, and it isn't here yet. */
  assertHere({ name, storedAs }: AttachmentRecord): void {
    if (storedAs === undefined || this.isHere(storedAs)) return;
    if (!this.awaited.has(storedAs) && this.store.get(FILE, `${BESIDE}${storedAs}`) === undefined) return;
    const from = this.daemon.assistantMachines.where();
    throw new Error(from && !from.isThisOne
      ? `"${name}" is still on its way from ${from.name}. Try again in a moment.`
      : `"${name}" is on another computer of yours and hasn't come here yet. It comes when that one is on.`);
  }

  /** The apps have shown messages without their files. */
  private showAnew(): void {
    const { sink } = this.daemon;
    const session = sink.getSession(ASSISTANT_CHAT_ID);
    if (session) sink.commit([{ sessionId: session.id, event: { type: 'session.updated', session, branchSwitched: true } }]);
  }
}
