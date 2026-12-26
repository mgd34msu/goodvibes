/** Compares a search with the vectors of entries. They stay in memory while searches come. */
import type { Database } from 'bun:sqlite';
import { unrefTimer } from '@goodvibes/contracts';
import { hasRoom, Pace } from '@goodvibes/sandbox';

/** Reading them is most of a search. More than this is read anew each time. */
const MOST_KEPT_BYTES = 64 * 1024 * 1024;
const KEPT_MS = 5 * 60_000;
/** So much of them is read and compared at once. */
const PAGE_BYTES = 1024 * 1024;
/** So many changes are followed one by one. After more, everything is looked at again. */
const MOST_CHANGES = 1_000;
/** A similarity and the place it belongs to, in one number that can be sorted by itself. */
const PLACES = 2 ** 26;
const STEPS = 2 ** 26;

type ChangeKind = 'INSERT' | 'DELETE' | `UPDATE OF ${string}`;

interface NotedTable {
  readonly table: string;
  /** Its column with the entry. */
  readonly id: string;
  readonly kinds: readonly ChangeKind[];
}

/**
 * Tells which entries were changed, by whatever part of the program. Counts for the connection it is asked on; what it notes is in
 * the temporary part of the database and never on the disk.
 */
export class ChangedEntries {
  private version: number | undefined;
  private last: { readonly n: number; readonly mark: string } | undefined;

  constructor(private readonly db: Database, private readonly notes: string, tables: readonly NotedTable[]) {
    // The mark is there because a note that is taken back with its transaction leaves its number to the next one.
    db.run(`CREATE TEMP TABLE IF NOT EXISTS ${notes} (n INTEGER PRIMARY KEY, id TEXT NOT NULL, mark INTEGER NOT NULL)`);
    db.run(`INSERT INTO ${notes} (id, mark) SELECT '', random() WHERE NOT EXISTS (SELECT 1 FROM ${notes})`);
    for (const { table, id, kinds } of tables) {
      for (const [i, kind] of kinds.entries()) {
        db.run(`CREATE TEMP TRIGGER IF NOT EXISTS ${notes}_${table}_${i} AFTER ${kind} ON main.${table} BEGIN
          INSERT INTO ${notes} (id, mark) VALUES (${kind === 'DELETE' ? 'OLD' : 'NEW'}.${id}, random());
          DELETE FROM ${notes} WHERE n = last_insert_rowid() - ${MOST_CHANGES};
        END`);
      }
    }
  }

  /** Those since the time before. `undefined` when that can't be told: the first time, after very many, or when another program has written. */
  take(): ReadonlySet<string> | undefined {
    const version = this.db.query<{ data_version: number }, []>('PRAGMA data_version').get()?.data_version;
    const { last } = this;
    const isKnown = version === this.version && last !== undefined
      && this.db.query(`SELECT 1 FROM ${this.notes} WHERE n = ? AND mark = CAST(? AS INTEGER)`).get(last.n, last.mark) !== null;
    this.version = version;
    this.last = this.db.query<{ n: number; mark: string }, []>(`SELECT n, CAST(mark AS TEXT) AS mark FROM ${this.notes} ORDER BY n DESC LIMIT 1`).get() ?? undefined;
    if (!isKnown) return undefined;
    return new Set(this.db.query<{ id: string }, [number]>(`SELECT id FROM ${this.notes} WHERE n > ?`).all(last.n).map(({ id }) => id));
  }
}

/** A piece of an entry, and how much it has in common with a search: from 0 to 1. */
export interface ClosePiece {
  readonly id: string;
  readonly piece: number;
  readonly similarity: number;
}

/** Some of the vectors, one behind the other, with the entry and the piece that each belongs to. One that is gone belongs to none. */
interface Page {
  readonly ids: ({ readonly id: string; readonly piece: number } | undefined)[];
  readonly values: Float32Array;
}

interface VectorRow {
  readonly at: number;
  readonly id: string;
  readonly piece: number;
  readonly embedding: Uint8Array;
}

export class KeptVectors {
  private readonly changed: ChangedEntries;
  private kept: { readonly key: string; readonly pages: Page[] } | undefined;
  private reading: Promise<void> | undefined;
  private forgets: ReturnType<typeof setTimeout> | undefined;

  /** `table` has vectors of length 1 in `embedding`, and in `idColumn` and `piece` what each belongs to. */
  constructor(private readonly db: Database, private readonly table: string, private readonly idColumn: string) {
    this.changed = new ChangedEntries(db, `${table}_changed`, [{ table, id: idColumn, kinds: ['INSERT', 'DELETE'] }]);
  }

  /** The pieces that are closer to a search than `closerThan`, the closest first. Everything else goes on meanwhile. */
  async closest(search: Float32Array, spaceId: string, closerThan: number, signal?: AbortSignal): Promise<Iterable<ClosePiece>> {
    const pace = new Pace();
    const near: { readonly id: string; readonly piece: number }[] = [];
    const order: number[] = [];
    for (const { ids, values } of await this.inMemory(spaceId, search.length) ?? this.read(spaceId, search.length, false)) {
      for (const [row, similarity] of compare(search, values, ids.length, closerThan)) {
        const place = ids[row];
        if (!place) continue;
        order.push(Math.round(Math.min(1, similarity) * STEPS) * PLACES + near.length);
        near.push(place);
      }
      if (pace.isDue()) await pace.rest();
      if (signal?.aborted) return [];
    }
    return inOrder(near, Float64Array.from(order).sort());
  }

  /** All of them, or `undefined` when they are too many for that. */
  private async inMemory(spaceId: string, dims: number): Promise<readonly Page[] | undefined> {
    while (this.reading) await this.reading;
    const key = `${spaceId} ${dims}`;
    const changed = this.changed.take();
    if (this.kept?.key !== key || !changed) this.kept = undefined;
    if (!this.kept) {
      const bytes = (this.db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${this.table}`).get()?.n ?? 0) * dims * 4;
      if (bytes > MOST_KEPT_BYTES || !hasRoom(bytes)) return undefined;
      const kept = this.kept = { key, pages: [] };
      const reading = this.readInto(kept.pages, spaceId, dims);
      this.reading = reading.then(() => {}, () => { this.kept = undefined; });
      await this.reading;
      this.reading = undefined;
      await reading;
    } else if (changed && changed.size > 0) this.renew(this.kept.pages, changed, spaceId, dims);
    clearTimeout(this.forgets);
    this.forgets = setTimeout(() => { this.kept = undefined; }, KEPT_MS);
    unrefTimer(this.forgets);
    return this.kept?.pages;
  }

  /** What changes meanwhile is noted, and comes in with the next search. */
  private async readInto(pages: Page[], spaceId: string, dims: number): Promise<void> {
    const pace = new Pace();
    for (const page of this.read(spaceId, dims, true)) {
      pages.push(page);
      if (pace.isDue()) await pace.rest();
    }
  }

  /** Page by page. Those that are not kept are all read into the same memory. */
  private *read(spaceId: string, dims: number, isKept: boolean): Generator<Page, void> {
    const rowsAtOnce = Math.max(1, Math.floor(PAGE_BYTES / (dims * 4)));
    const next = this.db.query<VectorRow, [number, string, number, number]>(`
      SELECT rowid AS at, ${this.idColumn} AS id, piece, embedding FROM ${this.table}
      WHERE rowid > ? AND space_id = ? AND LENGTH(embedding) = ? ORDER BY rowid LIMIT ?
    `);
    const same = isKept ? undefined : new Float32Array(rowsAtOnce * dims);
    for (let at = 0; ;) {
      const rows = next.all(at, spaceId, dims * 4, rowsAtOnce);
      if (rows.length > 0) yield pageOf(rows, dims, same);
      if (rows.length < rowsAtOnce) return;
      at = rows.at(-1)!.at;
    }
  }

  private renew(pages: Page[], changed: ReadonlySet<string>, spaceId: string, dims: number): void {
    for (const { ids } of pages) {
      for (const [row, place] of ids.entries()) if (place && changed.has(place.id)) ids[row] = undefined;
    }
    const rows = this.db.query<VectorRow, [string, string, number]>(`
      SELECT rowid AS at, ${this.idColumn} AS id, piece, embedding FROM ${this.table}
      WHERE ${this.idColumn} IN (SELECT value FROM json_each(?)) AND space_id = ? AND LENGTH(embedding) = ?
    `).all(JSON.stringify([...changed]), spaceId, dims * 4);
    if (rows.length > 0) pages.push(pageOf(rows, dims));
  }
}

function pageOf(rows: readonly VectorRow[], dims: number, values = new Float32Array(rows.length * dims)): Page {
  const bytes = new Uint8Array(values.buffer);
  for (const [row, { embedding }] of rows.entries()) bytes.set(embedding, row * dims * 4);
  return { ids: rows.map(({ id, piece }) => ({ id, piece })), values };
}

function* compare(search: Float32Array, values: Float32Array, rows: number, closerThan: number): Generator<readonly [row: number, similarity: number], void> {
  const dims = search.length;
  for (let row = 0, at = 0; row < rows; row += 1) {
    const end = at + dims;
    let similarity = 0;
    let i = 0;
    for (; at + 3 < end; i += 4, at += 4) {
      similarity += search[i]! * values[at]! + search[i + 1]! * values[at + 1]! + search[i + 2]! * values[at + 2]! + search[i + 3]! * values[at + 3]!;
    }
    for (; at < end; i += 1, at += 1) similarity += search[i]! * values[at]!;
    if (similarity > closerThan) yield [row, similarity];
  }
}

function* inOrder(near: readonly { readonly id: string; readonly piece: number }[], order: Float64Array): Generator<ClosePiece, void> {
  for (let i = order.length - 1; i >= 0; i -= 1) {
    const steps = Math.floor(order[i]! / PLACES);
    yield { ...near[order[i]! - steps * PLACES]!, similarity: steps / STEPS };
  }
}
