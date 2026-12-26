/** The vectors of what is kept in entries, such as memories. A long entry has one for every piece of it and is found by the closest. */
import type { Database } from 'bun:sqlite';
import { cutAt, firstChars } from '@goodvibes/contracts';
import { doAtOnce, Pace } from '@goodvibes/sandbox';
import { embeddingSpaceKey, HASHED_EMBEDDING_PROVIDER, type EmbeddingProvider } from './embeddings.ts';
import {
  CODE_VECTOR_DIMS,
  distanceToSimilarity,
  encodeEmbeddingBlob,
  loadSqliteVecOrFallback,
  normalizeVector,
  topKCosineSearch,
  type VectorBackend,
} from './sqlite-vec-loader.ts';
import { whereFound } from './text-pieces.ts';

/** So much of a text goes into one vector. The more it is, the less a vector says of a single sentence in it, and the longer the part that has to be shown. */
export const PIECE_CHARS = 800;
/** What a piece repeats of the one before, for what stands at the cut. */
const OVERLAP_CHARS = 100;
/** What goes to the provider at once. */
const MOST_TEXTS = 64;
const MOST_CHARS = 128 * 1024;
/** So many vectors are written at once. More are written in steps. */
const PIECES_AT_ONCE = 32;
/** Less than this in common is nothing in common. */
const LEAST_SIMILARITY = 0.05;
/** How many pieces sqlite-vec gives at most, when only some entries are wanted. */
const MOST_NEAREST = 256;

export interface PieceOfText {
  readonly start: number;
  readonly text: string;
}

/** A text in pieces that end with a paragraph, a line or a word where one ends in the second half. A short one is one piece. */
export function piecesOf(text: string): readonly PieceOfText[] {
  if (text.length <= PIECE_CHARS) return [{ start: 0, text }];
  const pieces: PieceOfText[] = [];
  for (let start = 0; ;) {
    const room = text.slice(start, cutAt(text, start + PIECE_CHARS));
    if (start + room.length >= text.length) return [...pieces, { start, text: room }];
    const length = ['\n\n', '\n', ' '].map((gap) => room.lastIndexOf(gap)).find((at) => at > PIECE_CHARS / 2) ?? room.length;
    pieces.push({ start, text: room.slice(0, length) });
    const next = start + length - OVERLAP_CHARS;
    const word = text.slice(next, start + length).search(/\s\S/);
    start = word < 0 ? cutAt(text, next) : next + word + 1;
  }
}

/**
 * Where to begin with an entry that a search has found, when only `shownChars` of it are shown. `closestPiece` is the one of its
 * pieces that is the closest to the search. When the text is not shown as it is, the place is one in what `asShown` makes of it.
 */
export function placeInEntry(
  text: string,
  query: string,
  shownChars: number,
  closestPiece?: number,
  asShown: (text: string) => string = (as) => as,
): number {
  const shown = asShown(text);
  if (shown.length <= shownChars) return 0;
  const closest = closestPiece === undefined ? undefined : piecesOf(text)[closestPiece]?.start;
  return whereFound(shown, query, shownChars, closest && asShown(text.slice(0, closest)).length);
}

/** How much to show of an entry of which `chars` are shown otherwise: of a long one that was found by a piece further on, that piece. */
export const charsToShow = (chars: number, closestPiece: number | undefined): number => (closestPiece ? Math.max(chars, PIECE_CHARS) : chars);

/** So much of an entry as `chars` allows, from where it fits the search. */
export function partOfEntry(text: string, query: string, chars: number, closestPiece?: number): string {
  if (text.length <= chars) return text;
  const most = charsToShow(chars - 2, closestPiece);
  const start = placeInEntry(text, query, most, closestPiece);
  const part = firstChars(text.slice(start), most);
  return `${start > 0 ? '…' : ''}${start + part.length < text.length ? `${part.trimEnd()}…` : part}`;
}

/** The texts of one entry, one for each vector. */
export interface EntryTexts {
  readonly id: string;
  readonly revision: string | number;
  readonly texts: readonly string[];
}

export interface CloseEntry {
  readonly id: string;
  /** Which of its pieces is the closest. */
  readonly piece: number;
  readonly similarity: number;
}

/** A condition in SQL on the entries, which are called `m` in it. */
export interface EntryFilter {
  readonly sql: string;
  readonly params: readonly (string | number | null)[];
}

export interface VectorTables {
  /** The entries, each with an `id`, a `revision` and when it was changed: `updated_at`. */
  readonly entries: string;
  /** One row for each piece of an entry. */
  readonly vectors: string;
  /** The same vectors once more for sqlite-vec, which finds the closest ones faster. */
  readonly nearest: string;
  /** Keys and values. */
  readonly meta: string;
  /** What the column with the entry is called in `vectors` and `nearest`. */
  readonly id: string;
  /** What the column with the revision of the entry is called in `vectors`. */
  readonly revision: string;
}

export interface EntryVectorStats {
  readonly backend: VectorBackend;
  readonly dims: number;
  readonly spaceId: string;
  readonly semanticRetrievalAvailable: boolean;
  /** How many entries have the vectors of what they say now, and how many don't. */
  readonly indexedCount: number;
  readonly awaitingReembed: number;
}

/** Does many writes, one small piece of `writes` after the other, with everything else going on in between. */
export type WriteInSteps = (writes: Iterator<void>) => Promise<void>;

const inTurn = (db: Database): WriteInSteps => async (writes) => {
  const pace = new Pace();
  for (let isDone = false; !isDone; await pace.rest()) {
    db.transaction(() => {
      do isDone = writes.next().done === true; while (!isDone && !pace.isDue());
    })();
  }
};

/** A piece and its entry in the table for sqlite-vec, which has only one column for both. */
const PIECE_KEY = 'piece || \':\' ||';

function partsOfKey(key: string): { readonly id: string; readonly piece: number } {
  const colon = key.indexOf(':');
  return { id: key.slice(colon + 1), piece: Number(key.slice(0, colon)) };
}

const keyOf = ({ id, revision }: EntryTexts): string => `${revision}:${id}`;

export class EntryVectors {
  private backend: VectorBackend;
  /** Whether the table for sqlite-vec is there for the vectors of this provider, and has to be kept in line with the other one. */
  private hasNearest = false;
  /** Whether it has all of them. */
  private isInLine = false;
  /** The latest time that the tables were to be brought in line. An earlier one ends when it sees another. */
  private settling = 0;
  /** The entries whose vectors are being made, so that nobody makes them a second time meanwhile. */
  private readonly making = new Set<string>();
  private readonly writeInSteps: WriteInSteps;
  private current: EmbeddingProvider;

  constructor(
    private readonly db: Database,
    private readonly tables: VectorTables,
    { provider = HASHED_EMBEDDING_PROVIDER, writeInSteps = inTurn(db) }: {
      readonly provider?: EmbeddingProvider | undefined;
      readonly writeInSteps?: WriteInSteps | undefined;
    } = {},
  ) {
    this.current = provider;
    this.writeInSteps = writeInSteps;
    this.backend = loadSqliteVecOrFallback(db);
    this.settle();
  }

  get provider(): EmbeddingProvider {
    return this.current;
  }

  /** The vectors of the one before go: they can't be compared with its own. */
  set provider(provider: EmbeddingProvider) {
    this.current = provider;
    this.settle();
  }

  get spaceId(): string {
    return embeddingSpaceKey(this.current);
  }

  get dims(): number {
    const { dimensions } = this.current;
    return Number.isInteger(dimensions) && dimensions > 0 ? dimensions : CODE_VECTOR_DIMS;
  }

  /** Whether the vectors know what a text means, and not only which words are in it. */
  get isSemantic(): boolean {
    return this.current.id !== HASHED_EMBEDDING_PROVIDER.id && this.current.semanticRetrievalAvailable;
  }

  stats(): EntryVectorStats {
    const count = (sql: string, ...params: (string | number)[]): number => this.db.query<{ n: number }, (string | number)[]>(sql).get(...params)!.n;
    const total = count(`SELECT COUNT(*) AS n FROM ${this.tables.entries}`);
    const waiting = count(`SELECT COUNT(*) AS n ${this.waitingSql()}`, this.spaceId, this.dims * 4);
    return {
      backend: this.backend,
      dims: this.dims,
      spaceId: this.spaceId,
      semanticRetrievalAvailable: this.isSemantic,
      indexedCount: total - waiting,
      awaitingReembed: waiting,
    };
  }

  /** The entries without vectors for what they say now, the newest first. */
  waiting(limit: number): string[] {
    return this.db.query<{ id: string }, [string, number, number]>(`SELECT m.id ${this.waitingSql()} ORDER BY m.updated_at DESC, m.rowid DESC LIMIT ?`)
      .all(this.spaceId, this.dims * 4, limit).map(({ id }) => id);
  }

  /** The first piece of an entry is written last, so it stands for all of them. */
  private waitingSql(): string {
    const { entries, vectors, id, revision } = this.tables;
    return `FROM ${entries} m LEFT JOIN ${vectors} v ON v.${id} = m.id AND v.piece = 0
      WHERE v.${id} IS NULL OR v.space_id != ? OR v.${revision} != m.revision OR LENGTH(v.embedding) != ?`;
  }

  /**
   * Makes the vectors of entries that wait for them, the newest first, until about `limit` pieces are done, and at least those of
   * one entry. Says how many entries have theirs now.
   */
  async catchUp(limit: number, textsOf: (id: string) => EntryTexts | undefined, signal?: AbortSignal): Promise<number> {
    const entries: EntryTexts[] = [];
    let pieces = 0;
    for (const id of this.waiting(limit)) {
      const entry = textsOf(id);
      if (!entry || this.making.has(keyOf(entry))) continue;
      if (entries.length > 0 && pieces + entry.texts.length > limit) break;
      entries.push(entry);
      pieces += entry.texts.length;
    }
    return this.keep(entries, signal);
  }

  /** Makes the vectors of these entries. One that has changed or gone in the meantime gets none. Says how many have theirs now. */
  async keep(entries: readonly EntryTexts[], signal?: AbortSignal): Promise<number> {
    if (entries.length === 0 || signal?.aborted) return 0;
    const keys = entries.map(keyOf);
    for (const key of keys) this.making.add(key);
    try {
      const { spaceId, dims } = this;
      const made = await this.vectorsOf(entries.flatMap(({ texts }) => texts), signal);
      return made ? await this.write(entries, made, () => signal?.aborted === true || this.spaceId !== spaceId || this.dims !== dims) : 0;
    } finally {
      for (const key of keys) this.making.delete(key);
    }
  }

  /** The vectors of any number of texts, in their order. `undefined` when it was stopped. */
  private async vectorsOf(texts: readonly string[], signal: AbortSignal | undefined): Promise<readonly (readonly number[])[] | undefined> {
    const provider = this.current;
    const vectors: (readonly number[])[] = [];
    const pace = new Pace();
    for (let from = 0; from < texts.length;) {
      if (pace.isDue()) await pace.rest();
      let to = from + 1;
      for (let chars = texts[from]!.length; to < texts.length && to - from < MOST_TEXTS; to += 1) {
        chars += texts[to]!.length;
        if (chars > MOST_CHARS) break;
      }
      try {
        const batch = await provider.embedBatch(texts.slice(from, to), signal);
        if (batch.length !== to - from) throw new Error(`The embedding provider gave ${batch.length} vectors for ${to - from} texts.`);
        vectors.push(...batch);
      } catch (err) {
        if (!signal?.aborted) throw err;
      }
      if (signal?.aborted) return undefined;
      from = to;
    }
    return vectors;
  }

  /** Writes the vectors, and says how many entries have theirs now. */
  private async write(texts: readonly EntryTexts[], made: readonly (readonly number[])[], isOver: () => boolean): Promise<number> {
    const kept = new Set<string>();
    const writes = this.writes(texts, made, isOver, kept);
    if (made.length <= PIECES_AT_ONCE) this.db.transaction(() => doAtOnce(writes))();
    else await this.writeInSteps(writes);
    return kept.size;
  }

  /**
   * One vector after the other, those of each entry from its last piece to its first: as long as that one isn't there, the entry
   * waits for its vectors.
   */
  private *writes(texts: readonly EntryTexts[], made: readonly (readonly number[])[], isOver: () => boolean, kept: Set<string>): Generator<void, void> {
    const { entries, vectors, nearest, id: idColumn, revision: revisionColumn } = this.tables;
    const isAsRead = this.db.query(`SELECT 1 FROM ${entries} WHERE id = ? AND revision = ?`);
    const add = this.db.query(`INSERT OR REPLACE INTO ${vectors} (${idColumn}, piece, embedding, space_id, ${revisionColumn}, updated_at) VALUES (?, ?, ?, ?, ?, ?)`);
    let from = 0;
    for (const { id, revision, texts: { length } } of texts) {
      const own = made.slice(from, from += length);
      for (let piece = length - 1; piece >= 0; piece -= 1) {
        // Something else may have happened between two pieces.
        if (isOver()) return;
        if (isAsRead.get(id, revision) === null) break;
        if (piece === length - 1) this.forget(id);
        const blob = encodeEmbeddingBlob(normalizeVector(own[piece]!, this.dims), this.dims);
        add.run(id, piece, blob, this.spaceId, revision, Date.now());
        this.withNearest(() => {
          // One can be left of an entry that was deleted somewhere else.
          this.db.query(`DELETE FROM ${nearest} WHERE ${idColumn} = ?`).run(`${piece}:${id}`);
          this.db.query(`INSERT INTO ${nearest} (${idColumn}, embedding) VALUES (?, ?)`).run(`${piece}:${id}`, blob);
        });
        if (piece === 0) kept.add(id);
        yield;
      }
    }
  }

  /** Removes the vectors of an entry. */
  forget(id: string): void {
    const { vectors, nearest, id: idColumn } = this.tables;
    this.withNearest(() => {
      // One by one: with a set of them sqlite-vec goes through its whole table.
      const remove = this.db.query(`DELETE FROM ${nearest} WHERE ${idColumn} = ?`);
      const first = this.db.query<{ key: string }, [string]>(`SELECT ${PIECE_KEY} ${idColumn} AS key FROM ${vectors} WHERE ${idColumn} = ? AND piece < ${PIECES_AT_ONCE}`);
      for (const { key } of first.all(id)) remove.run(key);
    });
    const { changes } = this.db.query(`DELETE FROM ${vectors} WHERE ${idColumn} = ?`).run(id);
    // When it doesn't get to its end, the next start does it.
    if (changes > PIECES_AT_ONCE && this.hasNearest) void this.writeInSteps(this.forgetNearest(id, changes)).catch(() => {});
  }

  /** Takes the other pieces of a long entry out of the table for sqlite-vec too. Until then nothing counts them any more. */
  private *forgetNearest(id: string, pieces: number): Generator<void, void> {
    const { vectors, nearest, id: idColumn } = this.tables;
    const isThere = this.db.query(`SELECT 1 FROM ${vectors} WHERE ${idColumn} = ? AND piece = ?`);
    for (let piece = PIECES_AT_ONCE; piece < pieces; piece += 1) {
      // The entry may have new ones already, or may have stayed after all.
      if (isThere.get(id, piece) === null) this.withNearest(() => this.db.query(`DELETE FROM ${nearest} WHERE ${idColumn} = ?`).run(`${piece}:${id}`));
      yield;
    }
  }

  /** The entries that are closest to a text, the closest first. */
  async closestTo(text: string, filter: EntryFilter, limit: number, signal?: AbortSignal): Promise<CloseEntry[]> {
    for (;;) {
      const { spaceId } = this;
      const [search] = await this.current.embedBatch([text], signal);
      if (!search || signal?.aborted) return [];
      // Another provider may have been chosen meanwhile.
      if (this.spaceId === spaceId) return this.closest(search, filter, limit);
    }
  }

  /** The entries that are closest to a search, the closest first. Without `limit`: all that have something in common with it. */
  closest(search: readonly number[], filter: EntryFilter, limit = Infinity): CloseEntry[] {
    const vector = encodeEmbeddingBlob(normalizeVector(search, this.dims), this.dims);
    return this.closestPieces(vector, filter, limit) ?? this.compareAll(search, vector, filter).slice(0, limit);
  }

  /**
   * Asks sqlite-vec for the closest pieces. `undefined` when there may be more entries than those that came with them. Only
   * those count that the other table has too: it is the one that whoever deletes an entry keeps right.
   */
  private closestPieces(vector: Uint8Array, filter: EntryFilter, limit: number): CloseEntry[] | undefined {
    if (limit > MOST_NEAREST || !this.isInLine) return undefined;
    const { entries, vectors, nearest, id: idColumn } = this.tables;
    const most = Math.min(MOST_NEAREST, limit * 4);
    return this.withNearest(() => {
      const pieces = this.db.query<{ key: string; distance: number }, [Uint8Array, number]>(
        `SELECT ${idColumn} AS key, distance FROM ${nearest} WHERE embedding MATCH ? AND k = ? ORDER BY distance`,
      ).all(vector, most).map(({ key, distance }) => ({ ...partsOfKey(key), similarity: distanceToSimilarity(distance) }));
      const near = pieces.filter(({ similarity }) => similarity > LEAST_SIMILARITY);
      const isThere = this.db.query<unknown, (string | number | null)[]>(
        `SELECT 1 FROM ${vectors} v JOIN ${entries} m ON m.id = v.${idColumn} WHERE v.${idColumn} = ? AND v.piece = ? AND (${filter.sql})`,
      );
      const seen = new Set<string>();
      const found = near.filter(({ id, piece }) => {
        if (seen.has(id) || !isThere.get(id, piece, ...filter.params)) return false;
        seen.add(id);
        return true;
      });
      return found.length < limit && near.length === most ? undefined : found.slice(0, limit);
    });
  }

  private compareAll(search: readonly number[], vector: Uint8Array, filter: EntryFilter): CloseEntry[] {
    const { entries, vectors, id: idColumn } = this.tables;
    const from = `FROM ${vectors} v JOIN ${entries} m ON m.id = v.${idColumn} WHERE v.space_id = ? AND LENGTH(v.embedding) = ? AND (${filter.sql})`;
    const params = [this.spaceId, this.dims * 4, ...filter.params];
    if (this.backend === 'sqlite-vec') {
      return this.db.query<{ id: string; piece: number; distance: number }, [Uint8Array, ...(string | number | null)[]]>(
        `SELECT m.id, v.piece, MIN(vec_distance_L2(v.embedding, ?)) AS distance ${from} GROUP BY m.id ORDER BY distance`,
      ).all(vector, ...params)
        .map(({ distance, ...entry }) => ({ ...entry, similarity: distanceToSimilarity(distance) }))
        .filter(({ similarity }) => similarity > LEAST_SIMILARITY);
    }
    const rows = this.db.query<{ id: string; piece: number; embedding: Uint8Array }, (string | number | null)[]>(
      `SELECT m.id, v.piece, v.embedding ${from}`,
    ).all(...params);
    const seen = new Set<string>();
    return topKCosineSearch(search, rows.map(({ embedding }, rowid) => ({ rowid, embedding })), rows.length).flatMap(({ rowid, similarity }) => {
      const { id, piece } = rows[rowid]!;
      if (seen.has(id) || similarity <= LEAST_SIMILARITY) return [];
      seen.add(id);
      return [{ id, piece, similarity }];
    });
  }

  /** Does something with the table for sqlite-vec. Where that can't be used, or fails, the table with the vectors does alone. */
  private withNearest<T>(use: () => T): T | undefined {
    if (!this.hasNearest) return undefined;
    try {
      return use();
    } catch {
      return undefined;
    }
  }

  /**
   * Leaves only the vectors of the provider in use, and brings the table for sqlite-vec in line with them. What takes long goes on
   * in steps after this, and a search looks through the other table until then.
   */
  private settle(): void {
    this.settling += 1;
    this.hasNearest = false;
    this.isInLine = false;
    const steps = this.putInLine(this.settling);
    let isDone = false;
    this.db.transaction(() => {
      this.makeNearest();
      this.setMeta('embedding_space', this.spaceId);
      for (let step = 0; step < PIECES_AT_ONCE && !isDone; step += 1) isDone = steps.next().done === true;
    })();
    // When it doesn't get to its end, the next start does it.
    if (!isDone) void this.writeInSteps(steps).catch(() => {});
  }

  /** Makes the table for sqlite-vec. One with the vectors of another provider goes: which ones it has can't be told by their keys. */
  private makeNearest(isAnew = false): void {
    if (this.backend !== 'sqlite-vec') return;
    const { nearest, meta, id: idColumn } = this.tables;
    const { dims, spaceId } = this;
    try {
      const space = this.db.query<{ value: string }, []>(`SELECT value FROM ${meta} WHERE key = 'embedding_space'`).get()?.value;
      const made = this.db.query<{ sql: string | null }, [string]>('SELECT sql FROM sqlite_master WHERE name = ?').get(nearest);
      if (made && (isAnew || space !== spaceId || !made.sql?.includes(`float[${dims}]`))) this.db.run(`DROP TABLE ${nearest}`);
      this.db.run(`CREATE VIRTUAL TABLE IF NOT EXISTS ${nearest} USING vec0(${idColumn} TEXT PRIMARY KEY, embedding float[${dims}])`);
      this.setMeta('vec0_dims', String(dims));
      this.hasNearest = true;
    } catch {
      this.doWithoutNearest();
    }
  }

  private doWithoutNearest(): void {
    this.hasNearest = false;
    this.isInLine = false;
    this.backend = 'pure-ts-cosine';
  }

  private *putInLine(settling: number): Generator<void, void> {
    const { vectors } = this.tables;
    const { spaceId, dims } = this;
    const strangers = this.db.query(
      `DELETE FROM ${vectors} WHERE rowid IN (SELECT rowid FROM ${vectors} WHERE space_id != ? OR LENGTH(embedding) != ? LIMIT ${PIECES_AT_ONCE})`,
    );
    while (strangers.run(spaceId, dims * 4).changes > 0) {
      yield;
      if (this.settling !== settling) return;
    }
    if (!this.hasNearest) return;
    try {
      yield* this.putNearestInLine(settling);
    } catch {
      if (this.settling === settling) this.doWithoutNearest();
    }
  }

  private *putNearestInLine(settling: number): Generator<void, void> {
    const { vectors, nearest, id: idColumn } = this.tables;
    const [there, wanted] = [`SELECT ${idColumn} AS key FROM ${nearest}`, `SELECT ${PIECE_KEY} ${idColumn} AS key FROM ${vectors}`];
    const keysOf = (sql: string): string[] => this.db.query<{ key: string }, []>(sql).all().map(({ key }) => key);
    // Entries come and go meanwhile, so it looks once more at the end.
    for (;;) {
      const [tooMany, missing] = [keysOf(`${there} EXCEPT ${wanted}`), keysOf(`${wanted} EXCEPT ${there}`)];
      if (tooMany.length === 0 && missing.length === 0) break;
      if (tooMany.length > 0 && this.db.query(`${there} INTERSECT ${wanted} LIMIT 1`).get() === null) {
        // One of an earlier version, with other keys.
        this.makeNearest(true);
      } else {
        const remove = this.db.query(`DELETE FROM ${nearest} WHERE ${idColumn} = ?`);
        for (const key of tooMany) {
          remove.run(key);
          yield;
          if (this.settling !== settling) return;
        }
      }
      for (const key of missing) {
        const { id, piece } = partsOfKey(key);
        this.db.query(`DELETE FROM ${nearest} WHERE ${idColumn} = ?`).run(key);
        this.db.query(`INSERT INTO ${nearest} (${idColumn}, embedding) SELECT ?, embedding FROM ${vectors} WHERE ${idColumn} = ? AND piece = ?`).run(key, id, piece);
        yield;
        if (this.settling !== settling) return;
      }
    }
    this.isInLine = true;
  }

  private setMeta(key: string, value: string): void {
    this.db.query(`INSERT INTO ${this.tables.meta} (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE value != excluded.value`)
      .run(key, value);
  }
}
