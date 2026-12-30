/**
 * What the assistant is made of, one row for each thing. A row says which change of it this is, where that was made and
 * whether the thing is gone, so that the user's machines can give each other what they don't have yet.
 */
import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import {
  changedHere, joinedWith, movedInTime, type AssistantChange, type AssistantCopy, type ChangeMark, type InParts, type PartRules, type PartTimes,
} from '@goodvibes/contracts';

/** Its files have a list of their own: a large one doesn't keep a message waiting on its way to another machine. */
const TABLES = {
  assistant: { rows: 'mod_assistant_rows', place: 'mod_assistant_place' },
  files: { rows: 'mod_assistant_file_rows', place: 'mod_assistant_file_place' },
} as const;
export const ASSISTANT_TABLES: readonly string[] = Object.values(TABLES).flatMap(({ rows, place }) => [rows, place]);

/**
 * The kinds whose content is kept somewhere else, such as a message in its chat: what the chat consists of, under the names
 * its tables have there, the passwords an agent asks for in it, and the pieces of files. Here is only which change of it this is.
 */
const LIVE = [
  'session', 'state', 'message', 'queued', 'card', 'prompt', 'note', 'output', 'part', 'edit', 'branch', 'summary', 'memory', 'source', 'channelReply',
  'channelText', 'piece',
] as const;
export type LiveKind = typeof LIVE[number];

/** Which chats of channels wait for a reply, and what is still to be sent there. What takes a chat from the one to the other stays together. */
const IN_ONE_PART: ReadonlySet<string> = new Set<LiveKind>(['channelReply', 'channelText']);
/** What has been sent is gone for good, whatever a machine that didn't know of it did with it since. */
const GONE_FOR_GOOD: ReadonlySet<string> = new Set<LiveKind>(['channelText']);

/**
 * How much further on something that is kept somewhere else is with each change that the machine at work makes. A machine
 * that only ends what another one has left says so with a step of 1, and so what that one did after all counts more.
 */
const STEP = 1000;

/**
 * What the user changes, on any machine. The change made last counts, and where there are rules for its parts, that of each
 * part. Of everything else counts what has gone furthest.
 */
const BY_TIME: ReadonlyMap<string, PartRules | undefined> = new Map<string, PartRules | undefined>([
  ['settings', { open: { look: { together: [['kind', 'picture']] }, looksAt: {}, channels: 'byId' } }],
  ['item', { together: [['state', 'machine']] }],
  ['picture', undefined],
  ['read', undefined],
  ['file', undefined],
]);
/**
 * When GoodVibes itself has noted something, by the names this has in each kind. All machines keep that by their common
 * time, and whoever reads it here gets it as the clock here has it. A time that the user or the assistant has named stays
 * as it was written.
 */
const NOTED_AT: ReadonlyMap<string, readonly string[]> = new Map([
  ['item', ['createdAt', 'updatedAt', 'toldAt']],
  ['read', ['at']],
  ['last', ['at']],
  ['look', ['beganAt', 'endedAt']],
  ['again', ['at']],
  ['briefing', ['againAt']],
  ['told', ['at']],
  ['later', ['when']],
  ['failed', ['at']],
  ['answering', ['failedAt']],
  ['agentTold', ['at']],
]);

/** By what the rows of all machines are told apart in time, and how that is on the clock that this machine goes by. */
export interface StoreClock {
  /** The common time, for something that is stored now. */
  stamp(): number;
  /** A time on the clock here as the common one, and the other way round. */
  toCommon(at: number): number;
  toHere(at: number): number;
  /** `take` is called when times that some machines have noted turn out to be wrong, and says by how much each has to move. */
  hold(take: (moveOf: (origin: string, at: number) => number) => void): void;
}

/** For one machine alone. */
const OWN_CLOCK: StoreClock = { stamp: () => Date.now(), toCommon: (at) => at, toHere: (at) => at, hold: () => {} };

/** The same with other times. Without a time there was none yet. */
function withTimes(kind: string, value: unknown, change: (at: number) => number): unknown {
  const names = NOTED_AT.get(kind);
  if (!names || typeof value !== 'object' || value === null) return value;
  const now: Record<string, unknown> = { ...value };
  for (const name of names) {
    const at = now[name];
    if (typeof at === 'number' && at > 0) now[name] = change(at);
  }
  return now;
}

/** Reads and writes what is kept somewhere else. */
export interface LiveRows {
  /** Undefined when it is gone. */
  read(kind: LiveKind, id: string): unknown;
  /** Puts in what another machine has, or takes it away when `value` is undefined. */
  write(changes: readonly { readonly kind: LiveKind; readonly id: string; readonly value: unknown }[]): void;
}

const LIVE_KINDS: ReadonlySet<string> = new Set<LiveKind>(LIVE);
const isLive = (kind: string): kind is LiveKind => LIVE_KINDS.has(kind);

interface Row {
  readonly kind: string;
  readonly id: string;
  readonly rev: number;
  readonly origin: string;
  readonly value_json: string | null;
  readonly parts_json: string | null;
  readonly is_deleted: number;
  readonly seq: number;
}

type KnownRow = Omit<Row, 'kind' | 'id' | 'seq'>;

const asParts = ({ rev, origin, value_json, parts_json }: KnownRow): InParts => ({
  rev, origin, value: value_json === null ? undefined : JSON.parse(value_json), ...(parts_json === null ? {} : { parts: JSON.parse(parts_json) as PartTimes }),
});
const isLater = (a: InParts, b: InParts): boolean => a.rev > b.rev || (a.rev === b.rev && a.origin > b.origin);

export interface Kept<T> {
  readonly id: string;
  readonly value: T;
}

export class AssistantStore implements AssistantCopy {
  private readonly listeners = new Set<() => void>();
  /** Of this list of rows; another one, such as one from a backup, counts anew. */
  private readonly storeId: string;
  live: LiveRows | undefined;
  /** Called with what another machine gave, by kinds. */
  onTaken: ((taken: ReadonlyMap<string, readonly string[]>) => void) | undefined;

  private depth = 0;
  private hasNews = false;

  private readonly rows: string;
  private readonly place: string;

  /** `origin` names this machine in each change. */
  constructor(private readonly db: Database, readonly origin: string, of: keyof typeof TABLES = 'assistant', private readonly clock: StoreClock = OWN_CLOCK) {
    ({ rows: this.rows, place: this.place } = TABLES[of]);
    db.exec(`
      CREATE TABLE IF NOT EXISTS ${this.rows} (
        kind TEXT NOT NULL,
        id TEXT NOT NULL,
        rev INTEGER NOT NULL,
        origin TEXT NOT NULL,
        value_json TEXT,
        parts_json TEXT,
        is_deleted INTEGER NOT NULL DEFAULT 0,
        seq INTEGER NOT NULL,
        PRIMARY KEY (kind, id)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS ${this.rows}_by_seq ON ${this.rows}(seq);
      CREATE INDEX IF NOT EXISTS ${this.rows}_there ON ${this.rows}(kind, seq) WHERE is_deleted = 0;
      CREATE TABLE IF NOT EXISTS ${this.place} (
        one INTEGER PRIMARY KEY CHECK (one = 1),
        store_id TEXT NOT NULL,
        last_seq INTEGER NOT NULL
      );
    `);
    db.query(`INSERT OR IGNORE INTO ${this.place} (one, store_id, last_seq) VALUES (1, ?, 0)`).run(randomUUID());
    this.storeId = db.query<{ store_id: string }, []>(`SELECT store_id FROM ${this.place}`).get()!.store_id;
    clock.hold((moveOf) => this.moveTimes(moveOf));
  }

  private moveTimes(moveOf: (origin: string, at: number) => number): void {
    this.together(() => {
      for (const kind of new Set([...BY_TIME.keys(), ...NOTED_AT.keys()])) {
        for (const row of this.db.query<Row, [string]>(`SELECT * FROM ${this.rows} WHERE kind = ?`).all(kind)) {
          const { id, origin } = row;
          const before = asParts(row);
          const value = withTimes(kind, before.value, (at) => at + moveOf(origin, at));
          const moved = BY_TIME.has(kind) ? movedInTime(before, moveOf) : undefined;
          if (moved) this.write(kind, id, { ...moved, value });
          // The machines that have it already do the same with it.
          else if (value !== undefined && JSON.stringify(value) !== row.value_json) {
            this.db.query(`UPDATE ${this.rows} SET value_json = ? WHERE kind = ? AND id = ?`).run(JSON.stringify(value), kind, id);
          }
        }
      }
    });
  }

  private read<T>(kind: string, valueJson: string): T {
    return withTimes(kind, JSON.parse(valueJson), (at) => this.clock.toHere(at)) as T;
  }

  get<T>(kind: string, id: string): T | undefined {
    const row = this.db.query<{ value_json: string | null }, [string, string]>(
      `SELECT value_json FROM ${this.rows} WHERE kind = ? AND id = ? AND is_deleted = 0`,
    ).get(kind, id);
    return row?.value_json ? this.read<T>(kind, row.value_json) : undefined;
  }

  /** Whether there ever was one with this id, also one that is gone. */
  knows(kind: string, id: string): boolean {
    return this.db.query(`SELECT 1 FROM ${this.rows} WHERE kind = ? AND id = ?`).get(kind, id) !== null;
  }

  /** All of a kind, those changed last at the end. */
  list<T>(kind: string): Kept<T>[] {
    return this.db.query<{ id: string; value_json: string }, [string]>(
      `SELECT id, value_json FROM ${this.rows} WHERE kind = ? AND is_deleted = 0 AND value_json IS NOT NULL ORDER BY seq`,
    ).all(kind).map(({ id, value_json }) => ({ id, value: this.read<T>(kind, value_json) }));
  }

  /** Those of a kind whose ids begin with this. What follows it are letters and digits. */
  under<T>(kind: string, start: string): Kept<T>[] {
    return this.db.query<{ id: string; value_json: string }, [string, string]>(
      `SELECT id, value_json FROM ${this.rows} WHERE kind = ?1 AND id > ?2 AND id < ?2 || '~' AND is_deleted = 0 AND value_json IS NOT NULL ORDER BY id`,
    ).all(kind, start).map(({ id, value_json }) => ({ id, value: this.read<T>(kind, value_json) }));
  }

  private known(kind: string, id: string): KnownRow | undefined {
    return this.db.query<KnownRow, [string, string]>(
      `SELECT rev, origin, value_json, parts_json, is_deleted FROM ${this.rows} WHERE kind = ? AND id = ?`,
    ).get(kind, id) ?? undefined;
  }

  /** The machine that has changed it last. */
  originOf(kind: string, id: string): string | undefined {
    return this.known(kind, id)?.origin;
  }

  /** When something of which the last change counts was changed, on the clock here. */
  changedAt(kind: string, id: string): number | undefined {
    const known = this.known(kind, id);
    return known && this.clock.toHere(known.rev);
  }

  /** `madeAt` is when it became so on the clock here, if that was before now. */
  put(kind: string, id: string, given: unknown, madeAt?: number): void {
    const { clock, origin } = this;
    const value = withTimes(kind, given, (at) => clock.toCommon(at));
    const before = this.known(kind, id);
    if (before && !before.is_deleted && before.value_json === JSON.stringify(value)) return;
    const rules = BY_TIME.get(kind);
    const changed = rules && typeof value === 'object' && value !== null
      ? changedHere(before && asParts(before), value, { at: clock.stamp(), origin, rules })
      : { rev: this.nextRev(kind, before, madeAt), origin, value };
    if (changed) this.write(kind, id, changed);
  }

  /** Something that is kept somewhere else is new or different now, or gone. `isLeft`: another machine has left it so. */
  touch(kind: LiveKind, id: string, { isGone = false, isLeft = false }: { readonly isGone?: boolean; readonly isLeft?: boolean } = {}): void {
    const before = this.known(kind, id);
    if (isGone && !before) return;
    this.write(kind, id, { rev: (before?.rev ?? 0) + (isLeft ? 1 : STEP), origin: this.origin, value: isGone ? undefined : null });
  }

  /** Those of a kind whose last change was made here. */
  own(kind: LiveKind): readonly string[] {
    return this.db.query<{ id: string }, [string, string]>(
      `SELECT id FROM ${this.rows} WHERE kind = ? AND origin = ? AND is_deleted = 0`,
    ).all(kind, this.origin).map(({ id }) => id);
  }

  drop(kind: string, id: string): void {
    const before = this.known(kind, id);
    if (before && !before.is_deleted) this.write(kind, id, { rev: this.nextRev(kind, before), origin: this.origin, value: undefined });
  }

  private nextRev(kind: string, before: KnownRow | undefined, madeAt?: number): number {
    const next = (before?.rev ?? 0) + 1;
    if (!BY_TIME.has(kind)) return next;
    const now = this.clock.stamp();
    return Math.max(madeAt === undefined ? now : Math.min(Math.floor(this.clock.toCommon(madeAt)), now), next);
  }

  /** Those of a kind that nothing needs any more, without a word to the other machines: each of them does the same. */
  forget(kind: string, isGone: (id: string) => boolean): void {
    const gone = this.db.query<{ id: string }, [string]>(`SELECT id FROM ${this.rows} WHERE kind = ?`).all(kind).filter(({ id }) => isGone(id));
    if (gone.length === 0) return;
    const remove = this.db.query(`DELETE FROM ${this.rows} WHERE kind = ? AND id = ?`);
    this.db.transaction(() => { for (const { id } of gone) remove.run(kind, id); })();
  }

  /** Several changes at once, all or none. */
  together(work: () => void): void {
    this.quietly(work);
    if (this.hasNews) this.tell();
  }

  private quietly(work: () => void): void {
    this.depth += 1;
    try {
      this.db.transaction(work)();
    } finally {
      this.depth -= 1;
    }
  }

  /** Without a value it is gone. That of something kept somewhere else is null. */
  private write(kind: string, id: string, { rev, origin, value, parts }: InParts): void {
    this.together(() => {
      this.db.query(`
        INSERT INTO ${this.rows} (kind, id, rev, origin, value_json, parts_json, is_deleted, seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (kind, id) DO UPDATE SET rev = excluded.rev, origin = excluded.origin, value_json = excluded.value_json,
          parts_json = excluded.parts_json, is_deleted = excluded.is_deleted, seq = excluded.seq
      `).run(
        kind, id, rev, origin, value === undefined || isLive(kind) ? null : JSON.stringify(value), parts ? JSON.stringify(parts) : null,
        value === undefined ? 1 : 0, this.nextSeq(),
      );
      this.hasNews = true;
    });
  }

  private nextSeq(): number {
    return this.db.query<{ last_seq: number }, []>(`UPDATE ${this.place} SET last_seq = last_seq + 1 RETURNING last_seq`).get()!.last_seq;
  }

  /** Only when all of it is stored, as the others read it then. */
  private tell(): void {
    if (this.depth > 0) return;
    this.hasNews = false;
    for (const listener of this.listeners) listener();
  }

  // ---------------------------------------------------------------------------
  // For the user's other machines
  // ---------------------------------------------------------------------------

  /** Where the cursor of another machine stands in these rows: at the beginning when it is of other ones, such as those from before a backup was put back. */
  private placeOf(cursor: string | undefined): number {
    const at = cursor?.lastIndexOf(':') ?? -1;
    if (cursor === undefined || cursor.slice(0, at) !== this.storeId) return 0;
    const seq = Number(cursor.slice(at + 1)) || 0;
    const last = this.db.query<{ last_seq: number }, []>(`SELECT last_seq FROM ${this.place}`).get()!.last_seq;
    return seq > last ? 0 : seq;
  }

  /** Where these rows stand now. */
  placeNow(): string {
    return `${this.storeId}:${this.db.query<{ last_seq: number }, []>(`SELECT last_seq FROM ${this.place}`).get()!.last_seq}`;
  }

  changedAfter(place: string): ChangeMark[] {
    return this.db.query<ChangeMark, [number]>(`SELECT kind, id, rev FROM ${this.rows} WHERE seq > ?`).all(this.placeOf(place));
  }

  has(changes: readonly ChangeMark[]): boolean {
    return changes.every(({ kind, id, rev }) => (this.known(kind, id)?.rev ?? -1) >= rev);
  }

  changesSince(cursor: string | undefined, maxBytes: number): ReturnType<AssistantCopy['changesSince']> {
    let last = this.placeOf(cursor);
    const changes: AssistantChange[] = [];
    let bytes = 0;
    let isAll = true;
    let before = '';
    // Left before its end, it would keep everything from being written once another thread has written.
    using rows = this.db.prepare<Row, [number]>(`SELECT * FROM ${this.rows} WHERE seq > ? ORDER BY seq`);
    for (const row of rows.iterate(last)) {
      const { kind, id } = row;
      if (bytes >= maxBytes && !(IN_ONE_PART.has(kind) && IN_ONE_PART.has(before))) {
        isAll = false;
        break;
      }
      before = kind;
      const change = this.changeIn(row);
      changes.push(change);
      bytes += isLive(kind) ? JSON.stringify(change.value ?? null).length : (row.value_json?.length ?? 0) + (row.parts_json?.length ?? 0) + id.length;
      last = row.seq;
    }
    return { changes, cursor: `${this.storeId}:${last}`, isAll };
  }

  private changeIn({ kind, id, rev, origin, is_deleted, value_json, parts_json }: Row): AssistantChange {
    const value: unknown = is_deleted ? undefined : isLive(kind) ? this.live?.read(kind, id) : JSON.parse(value_json ?? 'null');
    return { kind, id, rev, origin, ...(value === undefined || value === null ? {} : { value }), ...(parts_json === null ? {} : { parts: JSON.parse(parts_json) }) };
  }

  /** The last change of this one alone. */
  changeOf(kind: string, id: string): AssistantChange | undefined {
    const row = this.db.query<Row, [string, string]>(`SELECT * FROM ${this.rows} WHERE kind = ? AND id = ?`).get(kind, id);
    return row ? this.changeIn(row) : undefined;
  }

  take(changes: readonly AssistantChange[]): void {
    const taken = new Map<string, string[]>();
    this.quietly(() => {
      const forOthers: { readonly kind: LiveKind; readonly id: string; readonly value: unknown }[] = [];
      for (const { kind, id, ...change } of changes) {
        const there: InParts = { ...change, value: change.value };
        const known = this.known(kind, id);
        const here = known && asParts(known);
        const rules = BY_TIME.get(kind);
        const isGone = there.value === undefined;
        const isNewer = here !== undefined && !rules
          && (GONE_FOR_GOOD.has(kind) && isGone !== (known?.is_deleted === 1) ? isGone : isLater(there, here));
        const now = !here || isNewer ? there : rules && joinedWith(here, there, this.origin, rules);
        if (!now) continue;
        this.write(kind, id, now);
        if (isLive(kind)) forOthers.push({ kind, id, value: now.value });
        const ids = taken.get(kind) ?? [];
        ids.push(id);
        taken.set(kind, ids);
      }
      if (forOthers.length > 0) this.live?.write(forOthers);
    });
    if (taken.size === 0) return;
    this.onTaken?.(taken);
    // A third machine may get it from here.
    this.tell();
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
}
