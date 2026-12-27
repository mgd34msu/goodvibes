/** Goes through the records of the programs and keeps what is new in them. */
import { KEEPS_ALL_RECORDS, type RecordingProgram, type UsageProgramState, type UsageReadingProgress } from '@goodvibes/contracts/usage';
import { antigravityRecords } from './antigravity.ts';
import { claudeCodeRecords } from './claude-code.ts';
import { codexRecords } from './codex.ts';
import { museRecords } from './muse.ts';
import { openCodeRecords } from './opencode.ts';
import type { UsagePricing } from './pricing.ts';
import { isMissing, sourceFolder, type RecordFile } from './record-files.ts';
import { lineRecords, progressOf, type RecordReader } from './readers.ts';
import type { EntryOwner, FileProgress, UsageStore } from './store.ts';

const READERS: Readonly<Record<RecordingProgram, RecordReader>> = {
  'claude-code': lineRecords(claudeCodeRecords),
  codex: lineRecords(codexRecords),
  opencode: openCodeRecords,
  muse: lineRecords(museRecords),
  antigravity: antigravityRecords,
};

export interface ProgramFolders {
  readonly program: RecordingProgram;
  readonly folders: ReadonlyArray<{
    readonly path: string;
    /** A folder of GoodVibes around it, in which the program can put links from a sandbox. */
    readonly within?: string | undefined;
    /** Whether a subscription pays for what is in there; missing while that is not known. */
    readonly isSubscription?: boolean | undefined;
  }>;
}

/** A file is written to for a while after the last request in it, and clocks differ. */
const AROUND_PERIOD_MS = 36 * 60 * 60_000;
const FILES_AT_ONCE = 4;

interface Work {
  readonly owner: EntryOwner;
  readonly reader: RecordReader;
  readonly file: RecordFile;
  readonly known: FileProgress | undefined;
}

function isChanged({ file, known, reader }: Work): boolean {
  return known === undefined || known.size !== file.size || known.changedAt !== file.changedAt || known.inode !== file.inode
    || known.reader !== reader.version;
}

async function eachOf<T>(items: readonly T[], act: (item: T) => Promise<void>): Promise<void> {
  const left = [...items].reverse();
  await Promise.all(Array.from({ length: FILES_AT_ONCE }, async () => {
    for (let item = left.pop(); item !== undefined; item = left.pop()) await act(item);
  }));
}

export class RecordReading {
  /** Settles when the files of the period this reading is for are read, and when all are. */
  readonly periodRead: Promise<void>;
  readonly ended: Promise<void>;
  isPeriodRead = false;
  private done = 0;
  private all = 0;

  constructor(
    private readonly store: UsageStore,
    private readonly pricing: UsagePricing,
    private readonly now: () => number,
    private readonly programs: readonly ProgramFolders[],
    /** Files that changed since then are read first. */
    readonly since: number,
    /** These are not all folders of the programs, so nothing is concluded from what is not in them. */
    private readonly isPart = false,
  ) {
    const period = Promise.withResolvers<void>();
    this.periodRead = period.promise;
    this.ended = this.run(() => {
      this.isPeriodRead = true;
      period.resolve();
    });
    this.ended.catch(period.reject);
  }

  progress(): UsageReadingProgress {
    return { done: this.done, all: this.all };
  }

  private async run(onPeriodRead: () => void): Promise<void> {
    const older: Work[] = [];
    for (const program of this.programs) older.push(...await this.readProgram(program));
    this.pricing.priceNew();
    onPeriodRead();
    if (older.length === 0) return;
    await eachOf(older, (work) => this.readFile(work));
    this.pricing.priceNew();
  }

  private async find({ program, folders }: ProgramFolders): Promise<ReadonlyMap<string, Work> | undefined> {
    const reader = READERS[program];
    const known = this.store.files(program);
    const found = new Map<string, Work>();
    try {
      for (const folder of folders) {
        const real = await sourceFolder(program, folder.path, folder.within);
        if (!real) continue;
        const { source } = real;
        const owner = { program, source, isSubscription: this.store.subscriptionOf(program, source, folder.isSubscription) };
        for (const file of await reader.files(real.path)) found.set(file.path, { owner, reader, file, known: known.get(file.path) });
      }
    } catch {
      if (!this.isPart) this.store.noteUnreadable(program);
      return undefined;
    }
    if (!this.isPart) this.store.forgetFiles(program, [...known.keys()].filter((path) => !found.has(path)));
    return found;
  }

  /** Reads what changed since the period began, and answers what is left to read. */
  private async readProgram(folders: ProgramFolders): Promise<readonly Work[]> {
    const { program } = folders;
    const { inOrder } = READERS[program];
    const found = await this.find(folders);
    if (!found) return [];
    const files = [...found.values()];
    const changed = files.filter(isChanged).sort((a, b) => a.file.changedAt - b.file.changedAt);
    this.all += changed.length;

    const older: Work[] = [];
    if (inOrder) {
      const known = new Set(files.filter((work) => work.known).map(({ file }) => file.path));
      for (const group of await inOrder(changed.map(({ file }) => file), known, this.store)) {
        await eachOf(group, (file) => this.readFile(found.get(file.path)!));
      }
    } else {
      const isRecent = ({ file }: Work): boolean => file.changedAt >= this.since - AROUND_PERIOD_MS;
      older.push(...changed.filter((work) => !isRecent(work)));
      await eachOf(changed.filter(isRecent), (work) => this.readFile(work));
    }
    if (this.isPart) return older;
    const oldest = files.reduce((at, { file }) => Math.min(at, file.changedAt), Number.POSITIVE_INFINITY);
    this.store.noteRead(program, this.now(), !KEEPS_ALL_RECORDS.has(program) && files.length > 0 ? oldest : undefined);
    return older;
  }

  private async readFile({ owner, reader, file, known }: Work): Promise<void> {
    try {
      await reader.read(file, known, this.store, (entries, progress) => this.store.save(owner, entries, { path: file.path, progress }));
    } catch (err) {
      if (!isMissing(err)) {
        const { offset, tail, state, unreadLines } = known ?? progressOf(file, reader.version, {});
        // No file has this size, so it is tried again the next time.
        const progress = progressOf(file, reader.version, { size: -1, offset, tail, state, unreadLines, problem: 'unreadable' });
        this.store.save(owner, [], { path: file.path, progress });
      }
    }
    this.done += 1;
  }
}

/** What the files of a program and the entries found in them say about the figures. */
export function recordsState(store: UsageStore, program: string): Omit<UsageProgramState, 'name' | 'folders'> {
  const known = store.program(program);
  const { unknownFiles, unreadableFiles, lines } = store.unreadIn(program);
  const completeSince = known?.keptSince ?? known?.firstAt;
  const status = known?.isUnreadable ? 'unreadable'
    : known?.firstAt !== undefined ? 'read'
      : unknownFiles > 0 ? 'unknownForm'
        : unreadableFiles > 0 ? 'unreadable' : 'none';
  return {
    program,
    status,
    ...(completeSince !== undefined ? { completeSince } : {}),
    ...(known?.readAt !== undefined ? { readAt: known.readAt } : {}),
    unreadFiles: unknownFiles + unreadableFiles,
    unreadLines: lines,
  };
}
