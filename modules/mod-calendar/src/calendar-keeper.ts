/**
 * Keeps the calendar in step with the calendars and feeds its events come from, without anybody asking for it: after the
 * start, every quarter of an hour, and at once when one was added or the network is back.
 */
import { networkInterfaces } from 'node:os';
import { unrefTimer } from '@goodvibes/contracts';
import { asSyncError, NotWantedError, type CalendarSyncError } from './sync-errors.ts';

const MINUTE_MS = 60_000;
export const SYNC_EVERY_MS = 15 * MINUTE_MS;
/** How often it looks what is due. The clock is asked each time, so that after a sleep everything is due soon. */
const LOOK_EVERY_MS = MINUTE_MS / 2;
/** So many begin together, and the next when one of them is done. One that does not answer leaves room for the others. */
const ASKED_AT_ONCE = 3;
/** How long it waits after each failure in a row. */
const WAITS_MS: Readonly<Record<CalendarSyncError['kind'], readonly number[]>> = {
  unreachable: [1, 2, 4, 8, 15].map((minutes) => minutes * MINUTE_MS),
  refused: [15, 30, 60, 120, 240].map((minutes) => minutes * MINUTE_MS),
  other: [SYNC_EVERY_MS],
};

/** Another calendar, or a feed, whose events are taken over, or the list of an account that says which calendars it has. */
export interface SyncSource {
  /** Of a further calendar of an account, and of its list, it is the account's id, a `\0` and more. */
  readonly id: string;
  /** When it was last seen to be in step. */
  readonly lastSyncedAt?: number | undefined;
  readonly sync: () => Promise<unknown>;
}

interface Failure {
  readonly kind: CalendarSyncError['kind'];
  readonly problem: string;
  readonly times: number;
  readonly at: number;
}

function networkAddresses(): string {
  return Object.values(networkInterfaces())
    .flatMap((addresses) => addresses ?? [])
    .filter(({ internal }) => !internal)
    .map(({ address }) => address)
    .sort()
    .join(' ');
}

/** Whether so much time has passed since then. A clock that was set back counts as well. */
export const hasPassed = (since: number, ms: number, now: number): boolean => now - since >= ms || now < since;

export class CalendarKeeper {
  private readonly failures = new Map<string, Failure>();
  private readonly underWay = new Map<string, Promise<unknown>>();
  /** Those that were due at the last look and have not begun yet. */
  private due: Iterator<SyncSource> = [].values();
  private looking: ReturnType<typeof setInterval> | undefined;
  private isAsking = false;
  private isOver = false;
  private addresses = '';

  constructor(
    private readonly getSources: () => Promise<readonly SyncSource[]>,
    /** A calendar was synced for the first time, or another reason stands beside one now, or none any more. */
    private readonly onState: () => void,
  ) {}

  start(): void {
    if (this.looking || this.isOver) return;
    this.addresses = networkAddresses();
    this.looking = setInterval(() => void this.look(), LOOK_EVERY_MS);
    unrefTimer(this.looking);
    void this.look();
  }

  stop(): void {
    this.isOver = true;
    clearInterval(this.looking);
    this.looking = undefined;
  }

  /** Why the last sync of a calendar, a list of calendars or a feed failed. */
  problemOf(id: string): string | undefined {
    return this.failures.get(id)?.problem;
  }

  /** Whether something of an account or a feed could not be synced. */
  hasProblem(id: string): boolean {
    return [...this.failures.keys()].some((key) => key === id || key.startsWith(`${id}\0`));
  }

  /** Syncs an account or a feed now that was just added or changed. What went wrong with it before does not count any more. */
  begin(id: string): Promise<void> {
    return this.syncNow((key) => key === id || key.startsWith(`${id}\0`));
  }

  /** The same for one calendar of an account. */
  beginOne(id: string): Promise<void> {
    return this.syncNow((key) => key === id);
  }

  private async syncNow(isMeant: (id: string) => boolean): Promise<void> {
    for (const key of [...this.failures.keys()].filter(isMeant)) this.failures.delete(key);
    const begun = new Set<string>();
    // The list of an account brings its calendars to light, which are synced as well.
    while (this.looking) {
      const next = (await this.getSources()).filter(({ id }) => isMeant(id) && !begun.has(id));
      if (next.length === 0) return;
      for (const { id } of next) begun.add(id);
      await Promise.all(next.map((source) => this.syncByItself(source)));
    }
  }

  /** Syncs all that are due, a few at a time. Each look lets some more begin, so that slow ones hold up nothing else. */
  async look(now = Date.now()): Promise<void> {
    if (this.isAsking || this.isOver) return;
    this.isAsking = true;
    try {
      const before = this.addresses;
      this.addresses = networkAddresses();
      const isNetworkNew = this.addresses !== before;
      const sources = await this.getSources();
      const ids = new Set(sources.map(({ id }) => id));
      for (const id of [...this.failures.keys()].filter((key) => !ids.has(key))) this.failures.delete(id);
      this.due = sources.filter((source) => !this.underWay.has(source.id) && this.isDue(source, isNetworkNew, now)).values();
      for (let begun = 0; begun < ASKED_AT_ONCE; begun += 1) void this.syncDue();
    } catch {
      // The store can be busy or closing: it is asked again the next time.
    } finally {
      this.isAsking = false;
    }
  }

  /** Does something with one calendar once nothing else is under way with it. How it ends says how it stands with this calendar. */
  async run<T>(id: string, work: () => Promise<T>, isByItself = false): Promise<T> {
    const before = this.underWay.get(id);
    const mine = before ? before.then(work) : work();
    const ended = mine.then(() => undefined, () => undefined);
    this.underWay.set(id, ended);
    try {
      const result = await mine;
      if (this.failures.delete(id)) this.onState();
      return result;
    } catch (err) {
      if (err instanceof NotWantedError) this.failures.delete(id);
      else if (!this.isOver) this.failed(id, asSyncError(err), isByItself);
      throw err;
    } finally {
      if (this.underWay.get(id) === ended) this.underWay.delete(id);
    }
  }

  /** Syncs one after the other of those that are due, until none is left. */
  private async syncDue(): Promise<void> {
    for (let next = this.due.next(); !next.done && !this.isOver; next = this.due.next()) {
      if (!this.underWay.has(next.value.id)) await this.syncByItself(next.value);
    }
  }

  private async syncByItself(source: SyncSource): Promise<void> {
    try {
      await this.run(source.id, async () => {
        if (!this.isOver) await source.sync();
      }, true);
      if (source.lastSyncedAt === undefined && !this.isOver) this.onState();
    } catch {
      // The reason stands beside the calendar.
    }
  }

  private isDue({ id, lastSyncedAt }: SyncSource, isNetworkNew: boolean, now: number): boolean {
    const failure = this.failures.get(id);
    if (!failure) return lastSyncedAt === undefined || hasPassed(lastSyncedAt, SYNC_EVERY_MS, now);
    if (failure.kind === 'unreachable' && isNetworkNew) return true;
    const waits = WAITS_MS[failure.kind];
    return hasPassed(failure.at, waits[Math.min(failure.times, waits.length) - 1]!, now);
  }

  private failed(id: string, { kind, message }: CalendarSyncError, isByItself: boolean): void {
    const before = this.failures.get(id);
    const timesBefore = before?.kind === kind ? before.times : 0;
    this.failures.set(id, { kind, problem: message, times: Math.max(1, isByItself ? timesBefore + 1 : timesBefore), at: Date.now() });
    if (before?.problem !== message) this.onState();
  }
}
