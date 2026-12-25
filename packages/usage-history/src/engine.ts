/** Everything the usage history does with its database. Runs in a thread of its own. */
import { randomUUID } from 'node:crypto';
import type { PriceList } from '@goodvibes/driver-core/price-list';
import type {
  ConversationUsage, OwnPrice, UsagePrices, UsageProgramState, UsageReadingProgress, UsageRequest,
} from '@goodvibes/contracts/usage';
import type { UsageEntry } from './entry.ts';
import { readConversationUsage, readHistory, type UsageFigureRows } from './history.ts';
import { UsagePricing } from './pricing.ts';
import { RecordReading, recordsState, type ProgramFolders } from './reading.ts';
import { UsageStore, type EntryOwner } from './store.ts';

export interface NotedEntry extends UsageEntry {
  readonly program: string;
  readonly isSubscription: boolean;
}

export interface HistoryQuestion {
  readonly request: UsageRequest;
  readonly leftOutModels: readonly string[];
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

/** Under this name stands how far GoodVibes' own notes were taken over. */
const OWN_NOTES = 'goodvibes';

export class UsageEngine {
  private readonly store: UsageStore;
  private readonly pricing: UsagePricing;
  private reading: RecordReading | undefined;
  /** By program, the readings for the total of a conversation: the one that runs and the one behind it. */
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
    const groups = new Map<string, { readonly owner: EntryOwner; readonly entries: UsageEntry[] }>();
    for (const entry of entries) {
      const { program, isSubscription } = entry;
      const key = `${isSubscription} ${program}`;
      const group = groups.get(key) ?? { owner: { program, source: '', isSubscription }, entries: [] };
      group.entries.push(entry);
      groups.set(key, group);
    }
    for (const group of groups.values()) this.store.save(group.owner, group.entries);
    const progress = { size: 0, changedAt: 0, inode: 0, reader: 1, offset: upTo, tail: new Uint8Array(), state: '', unreadLines: 0 };
    this.store.save({ program: OWN_NOTES, source: '', isSubscription: false }, [], { path: '', progress });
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

  history({ request, leftOutModels, known }: HistoryQuestion): StoredHistory {
    const { reading } = this;
    const mark = Bun.hash(JSON.stringify([this.launch, this.store.revision, request, leftOutModels])).toString(36);
    return {
      mark,
      programs: this.store.programs().map((program) => recordsState(this.store, program)),
      ...(reading ? { reading: reading.progress() } : {}),
      isPeriodRead: !reading || (reading.isPeriodRead && reading.since <= request.from),
      ...(known === mark ? {} : { figures: readHistory(this.store, request, leftOutModels) }),
    };
  }

  /** What a conversation used, by its ids in a program; first reads what its program wrote since the last time. */
  async conversation(program: string, ids: readonly string[], folders: ProgramFolders | undefined): Promise<ConversationUsage | undefined> {
    if (folders) await this.readNow(folders);
    return readConversationUsage(this.store, program, ids);
  }

  /** Everybody who asks while such a reading runs shares the one after it. */
  private readNow(folders: ProgramFolders): Promise<void> {
    const { program } = folders;
    const running = this.short.get(program);
    if (!running) {
      const reading = new RecordReading(this.store, this.pricing, this.now, [folders], this.now()).ended
        .finally(() => this.short.delete(program));
      this.short.set(program, reading);
      return reading;
    }
    const known = this.next.get(program);
    if (known) return known;
    const next = running.catch(() => {}).then(() => {
      this.next.delete(program);
      return this.readNow(folders);
    });
    this.next.set(program, next);
    return next;
  }

  close(): void {
    this.store.close();
  }
}
