/**
 * The one time the machines of a group go by, whatever their clocks say. It decides which of two changes is the later one
 * and where a message stands, and no message of another machine is taken for an old one because of a wrong clock.
 *
 * Each machine keeps it by itself while it sees none of the others: it goes on by how much time has passed, so nothing
 * happens to it when somebody sets the clock. Only after the computer was started anew does a machine have to believe its
 * clock, and then it isn't sure. When two machines meet, they say what time they have. One that isn't sure takes that of one
 * that is, and what it has noted since it wasn't sure moves with it. Two that aren't sure but whose clocks agree, though
 * neither has it from the other, are right.
 */
import type { Database } from 'bun:sqlite';
import { readFileSync } from 'node:fs';
import { uptime } from 'node:os';
import { unrefTimer } from '@goodvibes/contracts';
import { z } from 'zod';
import { runSchemaMigrations, type SchemaMigrationSpec } from './migrations.ts';

/** How much time has passed is known to two seconds. A clock that is kept right over the network goes in smaller steps, and the time goes with it. */
export const CLOCK_WAS_SET_MS = 5_000;
/** What is said on one machine and heard on another takes a moment. */
const COUNTS_MS = 1_000;
/** Two clocks that nobody has set wrong are never further apart. */
export const CLOCKS_AGREE_MS = 60_000;
const LOOKS_EVERY_MS = 2_000;

/** The computer says to the second for how long it has been on, so two such times are off by less than two. */
const UPTIME_STEP_MS = 2_000;
const upMs = (): number => uptime() * 1000;
let sleptMs = upMs() - performance.now();

/**
 * How much time has passed, whatever is done to the clock of the computer. Unlike `performance.now()` it goes on while the
 * computer sleeps, on every system.
 */
export function elapsedMs(): number {
  const passed = performance.now();
  const sleptSince = upMs() - passed - sleptMs;
  if (Math.abs(sleptSince) >= UPTIME_STEP_MS) sleptMs += sleptSince;
  return passed + sleptMs;
}

/** What the clock of this computer says, and how much time has passed. */
export interface OwnClock {
  now(): number;
  elapsed(): number;
}

const MIGRATIONS: readonly SchemaMigrationSpec[] = [{
  version: 1,
  name: 'group_time_v1',
  checksumSource: 'group_time(key,value_json)',
  up: (db) => { db.exec('CREATE TABLE IF NOT EXISTS group_time (key TEXT PRIMARY KEY, value_json TEXT NOT NULL)'); },
}];
const TIME_KEY = 'time';
const CHANGES_KEY = 'changes';
const HELD_KEY = 'held';
/** This machine itself, whatever it is called. */
const OWN = '';

const SinceSchema = z.record(z.string(), z.number().int());
type Since = Readonly<Record<string, number>>;
/** All that a machine has noted before it knew the time of its group. */
const ALWAYS: Since = { [OWN]: 0 };

/** What a machine says of its time when it is linked with another one. */
export const ToldTimeSchema = z.object({
  isSure: z.boolean(),
  /** It never had the time of its group. */
  isNew: z.boolean().optional(),
  /** The machine by whose clock it goes. Missing when that clock is known to be wrong. */
  by: z.string().min(1).optional(),
  /** Since when what these machines have noted may have a wrong time. */
  since: SinceSchema.optional(),
}).strict();
export type ToldTime = z.infer<typeof ToldTimeSchema>;

const StateSchema = z.object({
  isSure: z.boolean(),
  isNew: z.boolean(),
  by: z.string().optional(),
  since: SinceSchema,
});
type State = z.infer<typeof StateSchema>;
const SURE: State = { isSure: true, isNew: false, by: OWN, since: {} };
const NEW: State = { isSure: false, isNew: true, by: OWN, since: {} };

const KeptSchema = StateSchema.extend({
  /** The group's time minus the clock of this computer. */
  shift: z.number().int(),
  /** What the clock said when it was looked at last, how much time had passed by then, and since which start of the computer. */
  wall: z.number(),
  up: z.number(),
  boot: z.string().optional(),
  /** What time it was then. */
  last: z.number().int(),
  /** By how much the clock counts as ahead of the group's time. */
  ahead: z.number().int(),
  groupId: z.string().optional(),
});
type Kept = z.infer<typeof KeptSchema>;

/** Something has happened to the time. */
const TimeChangeSchema = z.object({
  /** By how much the clock of this computer was ahead of the group's time, and is now. */
  from: z.number().int(),
  to: z.number().int(),
  /** Times that these machines have noted since then move by so much. */
  by: z.number().int(),
  since: SinceSchema,
});
export type TimeChange = z.infer<typeof TimeChangeSchema>;

const NumberedChangeSchema = TimeChangeSchema.extend({ no: z.number().int() });
type NumberedChange = z.infer<typeof NumberedChangeSchema>;
const ChangesSchema = z.object({ last: z.number().int(), all: z.array(NumberedChangeSchema) });
const HeldSchema = z.record(z.string(), z.number().int());
/** The last change that each holder has heard of. */
type Held = z.infer<typeof HeldSchema>;

/** Those who keep times of the group. Each of them hears of every change once, also of one from before it was there. */
const HOLDERS = ['group', 'rows', 'assistant', 'files', 'chat'] as const;
type Holder = typeof HOLDERS[number];

/**
 * What is still to be told. Two changes become one where nobody has heard of the first alone and at most one of them moves
 * anything, or the list would grow with every setting of the clock while one of the holders is switched off.
 */
function stillToTell(changes: readonly NumberedChange[], held: Held): NumberedChange[] {
  const heardLast = new Set(Object.values(held));
  const heardByAll = Math.min(...HOLDERS.map((holder) => held[holder] ?? 0));
  const all: NumberedChange[] = [];
  for (const change of changes) {
    if (change.no <= heardByAll) continue;
    const before = all.at(-1);
    if (before && !heardLast.has(before.no) && (before.by === 0 || change.by === 0)) {
      const { by, since } = before.by === 0 ? change : before;
      all[all.length - 1] = { no: change.no, from: before.from, to: change.to, by, since };
    } else {
      all.push(change);
    }
  }
  return all;
}

/** By how much a time moves that was noted by that machine. */
export const moveOf = ({ by, since }: Pick<TimeChange, 'by' | 'since'>, origin: string, at: number): number => (
  at >= (since[origin] ?? Infinity) ? by : 0);

/** By how much the clock of this computer was set forward meanwhile, whatever became of the time of the group. */
export const setForwardBy = ({ from, to, by }: TimeChange): number => to - from + by;

const movedBy = (since: Since, by: number): Since => (
  Object.fromEntries(Object.entries(since).map(([who, at]) => [who, at === 0 ? 0 : at + by])));

function earliest(...all: readonly Since[]): Record<string, number> {
  const since: Record<string, number> = {};
  for (const one of all) for (const [who, at] of Object.entries(one)) since[who] = Math.min(at, since[who] ?? Infinity);
  return since;
}

function startOfComputer(): string | undefined {
  try {
    return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  } catch {
    // Other systems don't say it. There it is taken for a new one unless the clock and the time that has passed agree.
    return undefined;
  }
}

const TIMES: ReadonlySet<string> = new Set(['createdAt', 'updatedAt', 'startedAt', 'finishedAt', 'endedAt', 'progressSince', 'suspendedAt', 'wakeAt', 'ts']);

/** What another machine says of a chat, with all times in it moved `by` as much as the clock here is ahead of the one there. */
export function withTimesMoved<T>(said: T, by: number): T {
  if (by === 0) return said;
  const move = (value: unknown, key?: string): unknown => {
    if (typeof value === 'number') return key !== undefined && TIMES.has(key) ? value + by : value;
    if (Array.isArray(value)) return value.map((one) => move(one));
    if (value === null || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([name, one]) => [name, move(one, name)]));
  };
  return move(said) as T;
}

const times = new WeakMap<Database, GroupTime>();

/** The time by which everything goes that is kept in this database, also while the machines aren't linked. */
export function groupTimeOf(db: Database, clock?: OwnClock): GroupTime {
  const known = clock ? undefined : times.get(db);
  if (known) return known;
  const time = new GroupTime(db, clock ?? { now: () => Date.now(), elapsed: elapsedMs });
  times.set(db, time);
  return time;
}

export class GroupTime {
  private readonly kept: Kept;
  private readonly names: string[] = [];
  private readonly holders = new Map<Holder, (change: TimeChange) => void>();
  private readonly listeners = new Set<(change: TimeChange) => void>();

  constructor(private readonly db: Database, private readonly clock: OwnClock) {
    runSchemaMigrations(db, 'group-time', MIGRATIONS);
    this.kept = this.begin(KeptSchema.safeParse(this.read(TIME_KEY)).data);
  }

  private begin(kept: Kept | undefined): Kept {
    const { clock } = this;
    const [wall, up, boot] = [clock.now(), clock.elapsed(), startOfComputer()];
    const seen = { wall, up, ...(boot === undefined ? {} : { boot }) };
    if (!kept) return { ...NEW, ...seen, shift: 0, last: 0, ahead: 0 };
    const isSameStart = kept.boot !== undefined && kept.boot === boot && up >= kept.up;
    // What has happened to the clock meanwhile is noticed with the next look at it.
    if (isSameStart || Math.abs(wall - kept.wall - (up - kept.up)) < CLOCK_WAS_SET_MS) return kept;
    const { boot: _boot, ...rest } = kept;
    // Something was noted at the last time before, and that one is right.
    const last = kept.last + 1;
    const isPossible = wall + kept.shift >= last;
    const now = { ...rest, ...seen, last, shift: isPossible ? kept.shift : last - Math.floor(wall) };
    return kept.isNew ? now : {
      ...now,
      isSure: false,
      by: isPossible ? OWN : undefined,
      since: { ...kept.since, [OWN]: Math.min(kept.since[OWN] ?? Infinity, last) },
    };
  }

  // ---------------------------------------------------------------------------
  // What time it is
  // ---------------------------------------------------------------------------

  /** The group's time. It never goes back, unless another machine knows better. */
  now(): number {
    const { kept, clock } = this;
    const [wall, up] = [clock.now(), clock.elapsed()];
    const set = Math.round(wall - kept.wall - (up - kept.up));
    if (Math.abs(set) >= CLOCK_WAS_SET_MS) {
      kept.shift -= set;
      // Nobody has, but the computer can also have stood still.
      if (kept.isSure) {
        kept.last += 1;
        Object.assign(kept, { isSure: false, by: OWN, since: { [OWN]: kept.last } });
      }
    }
    kept.wall = wall;
    kept.up = up;
    kept.last = Math.max(kept.last, Math.floor(wall) + kept.shift);
    return kept.last;
  }

  /** The same for something that is kept with it. What comes later is told from it also after the computer was started anew with a wrong clock. */
  stamp(): number {
    const at = this.now();
    this.save();
    return at;
  }

  /** Whether this machine has the group's time, or may have it from a clock that is wrong. */
  isSure(): boolean {
    this.now();
    return this.kept.isSure;
  }

  /** By how much the clock of this computer is ahead of the group's time. */
  ahead(): number {
    return this.kept.ahead;
  }

  /** A time of the group as the clock of this computer has it. */
  toHere(at: number): number {
    return at + this.kept.ahead;
  }

  /** The other way round. */
  fromHere(at: number): number {
    return at - this.kept.ahead;
  }

  // ---------------------------------------------------------------------------
  // With the other machines
  // ---------------------------------------------------------------------------

  /** This machine is called so by those that note who has done something. The first one is what the other machines call it. */
  isCalled(name: string, isFirst = false): void {
    const known = this.names.indexOf(name);
    if (known >= 0) this.names.splice(known, 1);
    if (isFirst) this.names.unshift(name);
    else this.names.push(name);
  }

  private named(since: Since): Record<string, number> {
    const { [OWN]: own, ...others } = since;
    return own === undefined ? others : earliest(others, Object.fromEntries(this.names.map((name) => [name, own])));
  }

  /** The group begins with the time of this machine. */
  found(groupId: string): void {
    this.now();
    Object.assign(this.kept, SURE, { groupId });
    this.save();
  }

  /** This machine is in that group. When it was in another one before, or in none, it doesn't know its time yet, only that it is at least `at`. */
  isIn(groupId: string, at?: number): void {
    const { kept } = this;
    const gap = at === undefined ? 0 : at - this.now();
    if (kept.groupId === undefined ? at !== undefined : kept.groupId !== groupId) Object.assign(kept, NEW);
    kept.groupId = groupId;
    const { isSure, isNew, by, since } = kept;
    this.goBy(Math.max(0, gap), { isSure, isNew, by, since });
  }

  tell(): ToldTime {
    const { isSure, isNew, by, since } = this.kept;
    if (isSure) return { isSure };
    const whose = by === OWN ? this.names[0] : by;
    return { isSure, ...(isNew ? { isNew } : {}), ...(whose === undefined ? {} : { by: whose }), since: this.named(isNew ? ALWAYS : since) };
  }

  /**
   * From now on this machine and the one it is being linked with have the same time. That one said that it is `at`. Both
   * come to the same, one after the other.
   */
  settle(at: number, { isSure, isNew = false, by: whose, since = {} }: ToldTime): void {
    const { kept, names } = this;
    const gap = Math.round(at - this.now());
    if (isSure || kept.isSure) {
      if (isSure && (!kept.isSure || gap > 0)) this.goBy(gap, SURE);
      return;
    }
    const by = whose !== undefined && names.includes(whose) ? OWN : whose;
    const isRight = kept.by !== undefined && by !== undefined && kept.by !== by && (
      (kept.isNew && isNew) || Math.abs(gap) <= CLOCKS_AGREE_MS);
    const takesTheirs = kept.isNew !== isNew ? kept.isNew
      : (kept.by === undefined) !== (by === undefined) ? kept.by === undefined
        : gap > 0;
    const move = takesTheirs ? gap : 0;
    const theirs = Object.fromEntries(Object.entries(since).filter(([who]) => !names.includes(who)));
    this.goBy(move, isRight ? SURE : {
      isSure: false,
      isNew: false,
      by: takesTheirs ? by : kept.by,
      since: earliest(movedBy(kept.isNew ? ALWAYS : kept.since, move), movedBy(theirs, move - gap)),
    });
  }

  /**
   * A machine this one has settled with said something at that time. False when that is so far ahead that they have to do it
   * anew. Being a little ahead of each other is nothing: all go by the one that is furthest.
   */
  heard(at: number, isFromSure: boolean): boolean {
    const { kept } = this;
    const gap = at - this.now();
    if (gap > CLOCK_WAS_SET_MS) return false;
    if (gap > 0) {
      kept.shift += Math.ceil(gap);
      kept.last += Math.ceil(gap);
    }
    // The clock was set here, and the time has gone on as it should.
    if (isFromSure && !kept.isSure && !kept.isNew && kept.by === OWN && gap > -2 * COUNTS_MS) {
      Object.assign(kept, SURE);
      this.save();
    }
    return true;
  }

  private goBy(by: number, state: State): void {
    const { kept } = this;
    // This machine is ahead by a moment, and the other one catches up.
    const move = Math.abs(by) < COUNTS_MS ? Math.max(0, by) : by;
    const since = this.named(kept.isNew ? ALWAYS : kept.since);
    kept.shift += move;
    kept.last += move;
    Object.assign(kept, state);
    if (Math.abs(by) < COUNTS_MS) {
      this.save();
      return;
    }
    this.change({ by, since });
  }

  /** Called after the time of this machine has moved, and after its clock was set. Gives the way to stop. */
  onChange(listener: (change: TimeChange) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  // ---------------------------------------------------------------------------
  // What is kept with it
  // ---------------------------------------------------------------------------

  /** Notices also while nothing happens that the clock was set. Gives the way to stop. */
  watch(): () => void {
    this.look();
    const timer = setInterval(() => this.look(), LOOKS_EVERY_MS);
    unrefTimer(timer);
    return () => clearInterval(timer);
  }

  look(): void {
    this.now();
    if (Math.abs(this.kept.shift + this.kept.ahead) >= COUNTS_MS) this.change({ by: 0, since: {} });
  }

  /** `take` is called with each change of the time that it hasn't heard of, in the step that notes that it has. Gives the way to stop. */
  hold(name: Holder, take: (change: TimeChange) => void): () => void {
    this.holders.set(name, take);
    this.bring(name);
    return () => { if (this.holders.get(name) === take) this.holders.delete(name); };
  }

  private change(noted: Pick<TimeChange, 'by' | 'since'>): void {
    const { kept } = this;
    const change: TimeChange = { from: kept.ahead, to: -kept.shift, ...noted };
    kept.ahead = change.to;
    const { last, all } = this.changes();
    this.db.transaction(() => {
      this.write(CHANGES_KEY, { last: last + 1, all: stillToTell([...all, { no: last + 1, ...change }], this.held()) });
      this.save();
    })();
    for (const name of this.holders.keys()) this.bring(name);
    for (const listener of [...this.listeners]) listener(change);
  }

  private changes(): z.infer<typeof ChangesSchema> {
    return ChangesSchema.safeParse(this.read(CHANGES_KEY)).data ?? { last: 0, all: [] };
  }

  private held(): Held {
    return HeldSchema.safeParse(this.read(HELD_KEY)).data ?? {};
  }

  private bring(name: Holder): void {
    const take = this.holders.get(name)!;
    try {
      this.db.transaction(() => {
        const { last, all } = this.changes();
        const before = this.held();
        const from = before[name] ?? 0;
        if (from === last && before[name] !== undefined) return;
        for (const change of all) if (change.no > from) take(change);
        const held = { ...before, [name]: last };
        this.write(HELD_KEY, held);
        const left = stillToTell(all, held);
        if (left.length < all.length) this.write(CHANGES_KEY, { last, all: left });
      })();
    } catch (err) {
      // It hears of it with the next change, or the next start.
      console.error('Times that were noted by a wrong clock could not all be put right:', err instanceof Error ? err.message : err);
    }
  }

  private save(): void {
    this.write(TIME_KEY, this.kept);
  }

  private read(key: string): unknown {
    const row = this.db.query<{ value_json: string }, [string]>('SELECT value_json FROM group_time WHERE key = ?').get(key);
    return row ? JSON.parse(row.value_json) : undefined;
  }

  private write(key: string, value: unknown): void {
    this.db.query('INSERT OR REPLACE INTO group_time (key, value_json) VALUES (?, ?)').run(key, JSON.stringify(value));
  }
}
