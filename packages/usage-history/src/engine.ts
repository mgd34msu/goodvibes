/** Everything the usage history does with its database. Runs in a thread of its own. */
import { randomUUID } from 'node:crypto';
import type { PriceList } from '@goodvibes/driver-core/price-list';
import {
  RECORDING_PROGRAMS,
  type OwnPrice, type SentFigures, type UsageDay, type UsagePrices, type UsageProgramState, type UsageReadingProgress, type UsageRequest,
} from '@goodvibes/contracts/usage';
import type { UsageEntry } from './entry.ts';
import { readConversationUsage, readDays, readHistory, type UsageFigureRows } from './history.ts';
import { UsagePricing } from './pricing.ts';
import { RecordReading, recordsState, type ProgramFolders } from './reading.ts';
import { UsageStore } from './store.ts';

export interface NotedEntry extends UsageEntry {
  readonly program: string;
}

export interface HistoryQuestion {
  readonly request: UsageRequest;
  readonly leftOutModels: readonly string[];
  readonly leftOutPrograms: readonly string[];
  /** The mark of the answer the asker has already. */
  readonly known?: string | undefined;
}

export interface StoredHistory {
  readonly mark: string;
  readonly programs: ReadonlyArray<Omit<UsageProgramState, 'name' | 'folders'>>;
  readonly reading?: UsageReadingProgress | undefined;
  readonly isPeriodRead: boolean;
  /** Missing when the asker has them already. */
  readonly figures?: UsageFigureRows | undefined;
}

export interface DaysQuestion extends Omit<HistoryQuestion, 'request'> {
  readonly timeZone: string;
}

export interface StoredDays extends Omit<StoredHistory, 'figures'> {
  /** Missing when the asker has them already. */
  readonly days?: readonly UsageDay[] | undefined;
}

/** Under this name stands how far GoodVibes' own notes were taken over. */
const OWN_NOTES = 'goodvibes';

export class UsageEngine {
  private readonly store: UsageStore;
  private readonly pricing: UsagePricing;
  private reading: RecordReading | undefined;
  /** Of some folders of a program, the reading that runs and the one behind it. */
  private readonly short = new Map<string, Promise<void>>();
  private readonly next = new Map<string, Promise<void>>();
  private readonly launch = randomUUID();

  constructor(path: string, private readonly now: () => number = Date.now) {
    this.store = new UsageStore(path);
    this.pricing = new UsagePricing(this.store, now);
  }

  usePrices(own: readonly OwnPrice[], list: PriceList | undefined): void {
    this.pricing.use(own, list);
  }

  prices(): UsagePrices {
    return this.pricing.prices();
  }

  /** The place in GoodVibes' own notes up to which `addNoted` has them. */
  notedUpTo(): number {
    return this.store.files(OWN_NOTES).get('')?.offset ?? 0;
  }

  addNoted(entries: readonly NotedEntry[], upTo: number): void {
    const groups = new Map<string, UsageEntry[]>();
    for (const entry of entries) {
      const group = groups.get(entry.program) ?? [];
      group.push(entry);
      groups.set(entry.program, group);
    }
    for (const [program, group] of groups) {
      this.store.save({ program, source: '', isByHand: RECORDING_PROGRAMS.some((recording) => recording === program) }, group);
    }
    const progress = { size: 0, changedAt: 0, inode: 0, reader: 1, offset: upTo, tail: new Uint8Array(), state: '', unreadLines: 0 };
    this.store.save({ program: OWN_NOTES, source: '' }, [], { path: '', progress });
    this.pricing.priceNew();
  }

  /** Begins to go through the records, unless that is being done already. */
  startReading(programs: readonly ProgramFolders[], since: number): void {
    if (this.reading) return;
    const reading = new RecordReading(this.store, this.pricing, this.now, programs, since);
    this.reading = reading;
    const end = (): void => { this.reading = undefined; };
    reading.ended.then(end, end);
  }

  /** Settles when no records are being gone through. */
  async readingEnded(): Promise<void> {
    await this.reading?.ended;
  }

  history({ request, leftOutModels, leftOutPrograms, known }: HistoryQuestion): StoredHistory {
    const read = this.howFar([request, leftOutModels, leftOutPrograms], request.from);
    return {
      ...read,
      ...(known === read.mark ? {} : { figures: readHistory(this.store, request, { models: leftOutModels, programs: leftOutPrograms }) }),
    };
  }

  /** What was used on every day since the first record. */
  days({ timeZone, leftOutModels, leftOutPrograms, known }: DaysQuestion): StoredDays {
    const read = this.howFar(['days', timeZone, leftOutModels, leftOutPrograms], 0);
    return {
      ...read,
      ...(known === read.mark ? {} : { days: readDays(this.store, timeZone, { models: leftOutModels, programs: leftOutPrograms }) }),
    };
  }

  /** How far the records from `from` on have been gone through, with the mark of the answer to a question. */
  private howFar(question: readonly unknown[], from: number): Omit<StoredHistory, 'figures'> {
    const { reading } = this;
    return {
      mark: Bun.hash(JSON.stringify([this.launch, this.store.revision, ...question])).toString(36),
      programs: this.store.programs().map((program) => recordsState(this.store, program)),
      ...(reading ? { reading: reading.progress() } : {}),
      isPeriodRead: !reading || (reading.isPeriodRead && reading.since <= from),
    };
  }

  /** What a conversation used, by its ids in a program; first reads what its program wrote since the last time. */
  async conversation(program: string, ids: readonly string[], folders: ProgramFolders | undefined): Promise<SentFigures | undefined> {
    if (folders) await this.readNow(folders);
    return readConversationUsage(this.store, program, ids);
  }

  /** Reads what is new in some folders of a program. Everybody who asks while that runs shares the reading after it. */
  readNow(folders: ProgramFolders): Promise<void> {
    const key = JSON.stringify([folders.program, ...folders.folders.map(({ path }) => path)]);
    const running = this.short.get(key);
    if (!running) {
      const reading = new RecordReading(this.store, this.pricing, this.now, [folders], this.now(), true).ended
        .finally(() => this.short.delete(key));
      this.short.set(key, reading);
      return reading;
    }
    const known = this.next.get(key);
    if (known) return known;
    const next = running.catch(() => {}).then(() => {
      this.next.delete(key);
      return this.readNow(folders);
    });
    this.next.set(key, next);
    return next;
  }

  close(): void {
    this.store.close();
  }
}
