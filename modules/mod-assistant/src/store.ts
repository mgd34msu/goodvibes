/**
 * What the assistant is made of, one row for each thing. A row says which change of it this is, where that was made and
 * whether the thing is gone, so that the user's machines can give each other what they don't have yet.
 */
import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import type { AssistantChange, AssistantCopy } from '@goodvibes/contracts';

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
  'session', 'state', 'message', 'queued', 'card', 'prompt', 'note', 'output', 'part', 'edit', 'branch', 'summary', 'memory', 'source', 'channelReply', 'piece',
] as const;
export type LiveKind = typeof LIVE[number];

/**
 * How much further on something that is kept somewhere else is with each change that the machine at work makes. A machine
 * that only ends what another one has left says so with a step of 1, and so what that one did after all counts more.
 */
const STEP = 1000;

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
  readonly is_deleted: number;
  readonly seq: number;
}

export interface Kept<T> {
  readonly id: string;
  readonly value: T;
}

export class AssistantStore implements AssistantCopy {
  private readonly listeners = new Set<() => void>();
  /** Of this list of rows; another one, such as one from a backup, counts anew. */
  private readonly storeId: string;
  live: LiveRows | undefined;
  /** Called with the kinds of what another machine gave. */
  onTaken: ((kinds: ReadonlySet<string>) => void) | undefined;

  private depth = 0;
  private hasNews = false;

  private readonly rows: string;
  private readonly place: string;

  /** `origin` names this machine in each change. */
  constructor(private readonly db: Database, readonly origin: string, of: keyof typeof TABLES = 'assistant') {
    ({ rows: this.rows, place: this.place } = TABLES[of]);
    db.exec(`
      CREATE TABLE IF NOT EXISTS ${this.rows} (
        kind TEXT NOT NULL,
        id TEXT NOT NULL,
        rev INTEGER NOT NULL,
        origin TEXT NOT NULL,
        value_json TEXT,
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
  }

  get<T>(kind: string, id: string): T | undefined {
    const row = this.db.query<{ value_json: string | null }, [string, string]>(
      `SELECT value_json FROM ${this.rows} WHERE kind = ? AND id = ? AND is_deleted = 0`,
    ).get(kind, id);
    return row?.value_json ? JSON.parse(row.value_json) as T : undefined;
  }

  /** Whether there ever was one with this id, also one that is gone. */
  knows(kind: string, id: string): boolean {
    return this.db.query(`SELECT 1 FROM ${this.rows} WHERE kind = ? AND id = ?`).get(kind, id) !== null;
  }

  /** All of a kind, those changed last at the end. */
  list<T>(kind: string): Kept<T>[] {
    return this.db.query<{ id: string; value_json: string }, [string]>(
      `SELECT id, value_json FROM ${this.rows} WHERE kind = ? AND is_deleted = 0 AND value_json IS NOT NULL ORDER BY seq`,
    ).all(kind).map(({ id, value_json }) => ({ id, value: JSON.parse(value_json) as T }));
  }

  put(kind: string, id: string, value: unknown): void {
    const json = JSON.stringify(value);
    const before = this.db.query<{ value_json: string | null; is_deleted: number }, [string, string]>(
      `SELECT value_json, is_deleted FROM ${this.rows} WHERE kind = ? AND id = ?`,
    ).get(kind, id);
    if (before && !before.is_deleted && before.value_json === json) return;
    this.write(kind, id, json, false);
  }

  /** Something that is kept somewhere else is new or different now, or gone. `isLeft`: another machine has left it so. */
  touch(kind: LiveKind, id: string, { isGone = false, isLeft = false }: { readonly isGone?: boolean; readonly isLeft?: boolean } = {}): void {
    if (isGone && !this.knows(kind, id)) return;
    this.write(kind, id, null, isGone, isLeft ? 1 : STEP);
  }

  /** Those of a kind whose last change was made here. */
  own(kind: LiveKind): readonly string[] {
    return this.db.query<{ id: string }, [string, string]>(
      `SELECT id FROM ${this.rows} WHERE kind = ? AND origin = ? AND is_deleted = 0`,
    ).all(kind, this.origin).map(({ id }) => id);
  }

  drop(kind: string, id: string): void {
    if (this.db.query(`SELECT 1 FROM ${this.rows} WHERE kind = ? AND id = ? AND is_deleted = 0`).get(kind, id) !== null) this.write(kind, id, null, true);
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
    this.depth += 1;
    try {
      this.db.transaction(work)();
    } finally {
      this.depth -= 1;
    }
    if (this.hasNews) this.tell();
  }

  private write(kind: string, id: string, json: string | null, isDeleted: boolean, step = 1): void {
    this.together(() => {
      this.db.query(`
        INSERT INTO ${this.rows} (kind, id, rev, origin, value_json, is_deleted, seq) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (kind, id) DO UPDATE SET
          rev = rev + excluded.rev, origin = excluded.origin, value_json = excluded.value_json, is_deleted = excluded.is_deleted, seq = excluded.seq
      `).run(kind, id, step, this.origin, json, isDeleted ? 1 : 0, this.nextSeq());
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

  changesSince(cursor: string | undefined, maxBytes: number): ReturnType<AssistantCopy['changesSince']> {
    let last = this.placeOf(cursor);
    const changes: AssistantChange[] = [];
    let bytes = 0;
    let isAll = true;
    // Left before its end, it would keep everything from being written once another thread has written.
    using rows = this.db.prepare<Row, [number]>(`SELECT * FROM ${this.rows} WHERE seq > ? ORDER BY seq`);
    for (const row of rows.iterate(last)) {
      if (bytes >= maxBytes) {
        isAll = false;
        break;
      }
      const { kind, id, rev, origin } = row;
      const value: unknown = row.is_deleted ? undefined : isLive(kind) ? this.live?.read(kind, id) : JSON.parse(row.value_json ?? 'null');
      changes.push({ kind, id, rev, origin, ...(value === undefined || value === null ? {} : { value }) });
      bytes += isLive(kind) ? JSON.stringify(value ?? null).length : (row.value_json?.length ?? 0) + id.length;
      last = row.seq;
    }
    return { changes, cursor: `${this.storeId}:${last}`, isAll };
  }

  take(changes: readonly AssistantChange[]): void {
    const kinds = new Set<string>();
    this.together(() => {
      const forOthers: { readonly kind: LiveKind; readonly id: string; readonly value: unknown }[] = [];
      for (const { kind, id, rev, origin, value } of changes) {
        const known = this.db.query<{ rev: number; origin: string }, [string, string]>(
          `SELECT rev, origin FROM ${this.rows} WHERE kind = ? AND id = ?`,
        ).get(kind, id);
        if (known && (known.rev > rev || (known.rev === rev && known.origin >= origin))) continue;
        this.db.query(`
          INSERT INTO ${this.rows} (kind, id, rev, origin, value_json, is_deleted, seq) VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (kind, id) DO UPDATE SET
            rev = excluded.rev, origin = excluded.origin, value_json = excluded.value_json, is_deleted = excluded.is_deleted, seq = excluded.seq
        `).run(kind, id, rev, origin, value === undefined || isLive(kind) ? null : JSON.stringify(value), value === undefined ? 1 : 0, this.nextSeq());
        if (isLive(kind)) forOthers.push({ kind, id, value });
        kinds.add(kind);
      }
      if (forOthers.length > 0) this.live?.write(forOthers);
    });
    if (kinds.size === 0) return;
    this.onTaken?.(kinds);
    // A third machine may get it from here.
    this.tell();
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
}
