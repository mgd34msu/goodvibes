/** The vectors of what is kept in entries, such as memories. A long entry has one for every piece of it and is found by the closest. */
import type { Database } from 'bun:sqlite';
import { cutAt, firstChars } from '@goodvibes/contracts';
import { doAtOnce, doInSteps, Pace } from '@goodvibes/sandbox';
import { embeddingSpaceKey, HASHED_EMBEDDING_PROVIDER, type EmbeddingProvider } from './embeddings.ts';
import { ChangedEntries, KeptVectors } from './vector-cache.ts';
import { CODE_VECTOR_DIMS, encodeEmbeddingBlob, loadSqliteVecOrFallback, normalizeVector } from './sqlite-vec-loader.ts';
import { whereFound } from './match-excerpt.ts';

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
/** Once so many of the closest were asked one by one whether they are wanted, asking for all the wanted ones takes less time. */
const ASKED_ONE_BY_ONE = 500;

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
  /** The same vectors once more, which up to 4.4.0 were kept for sqlite-vec. Nothing reads them any more. */
  readonly copy: string;
  /** Keys and values. */
  readonly meta: string;
  /** What the column with the entry is called in `vectors`. */
  readonly id: string;
  /** What the column with the revision of the entry is called in `vectors`. */
  readonly revision: string;
}

export interface EntryVectorStats {
  readonly dims: number;
  readonly spaceId: string;
  readonly semanticRetrievalAvailable: boolean;
  /** How many entries have the vectors of what they say now, and how many don't. */
  readonly indexedCount: number;
  readonly awaitingReembed: number;
}

/** Does many writes, one small piece of `writes` after the other, with everything else going on in between. */
export type WriteInSteps = (writes: Iterator<void>) => Promise<void>;

/** Reads the ids of very many entries, with everything else going on meanwhile. */
type ReadIds = (sql: string, params: (string | number | null)[], signal?: AbortSignal) => Promise<Iterable<{ readonly id: string }>>;

/** For who is given no other. */
export const writeInTurn = (db: Database): WriteInSteps => async (writes) => {
  const pace = new Pace();
  for (let isDone = false; !isDone; await pace.rest()) {
    db.transaction(() => {
      do isDone = writes.next().done === true; while (!isDone && !pace.isDue());
    })();
  }
};

const keyOf = ({ id, revision }: EntryTexts): string => `${revision}:${id}`;

export class EntryVectors {
  private readonly kept: KeptVectors;
  /** The entries that have come, have another text or have lost vectors. */
  private readonly changed: ChangedEntries;
  /** Those that can be without their vectors. Undefined: any of them. */
  private unsure: Set<string> | undefined;
  /** The entries whose vectors are being made, so that nobody makes them a second time meanwhile. */
  private readonly making = new Set<string>();
  private readonly writeInSteps: WriteInSteps;
  private readonly readIds: ReadIds;
  private current: EmbeddingProvider;

  constructor(
    private readonly db: Database,
    private readonly tables: VectorTables,
    { provider = HASHED_EMBEDDING_PROVIDER, writeInSteps = writeInTurn(db), readIds = async (sql, params) => db.query<{ id: string }, (string | number | null)[]>(sql).all(...params) }: {
      readonly provider?: EmbeddingProvider | undefined;
      readonly writeInSteps?: WriteInSteps | undefined;
      readonly readIds?: ReadIds | undefined;
    } = {},
  ) {
    this.current = provider;
    this.writeInSteps = writeInSteps;
    this.readIds = readIds;
    this.dropCopy();
    this.kept = new KeptVectors(db, tables.vectors, tables.id);
    this.changed = new ChangedEntries(db, `${tables.entries}_waiting`, [
      { table: tables.entries, id: 'id', kinds: ['INSERT', 'UPDATE OF revision'] },
      { table: tables.vectors, id: tables.id, kinds: ['DELETE'] },
    ]);
    this.dropStrangers();
  }

  get provider(): EmbeddingProvider {
    return this.current;
  }

  /** The vectors of the one before go: they can't be compared with its own. */
  set provider(provider: EmbeddingProvider) {
    this.current = provider;
    this.unsure = undefined;
    this.dropStrangers();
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
      dims: this.dims,
      spaceId: this.spaceId,
      semanticRetrievalAvailable: this.isSemantic,
      indexedCount: total - waiting,
      awaitingReembed: waiting,
    };
  }

  /** Those of these entries, or of all, that have no vectors for what they say now, the newest first. */
  private waiting(limit: number, of?: ReadonlySet<string>): string[] {
    const ofThese = of ? 'AND m.id IN (SELECT value FROM json_each(?))' : '';
    return this.db.query<{ id: string }, (string | number)[]>(`SELECT m.id ${this.waitingSql()} ${ofThese} ORDER BY m.updated_at DESC, m.rowid DESC LIMIT ?`)
      .all(this.spaceId, this.dims * 4, ...(of ? [JSON.stringify([...of])] : []), limit).map(({ id }) => id);
  }

  /** The first piece of an entry is written last, so it stands for all of them. */
  private waitingSql(): string {
    const { entries, vectors, id, revision } = this.tables;
    return `FROM ${entries} m LEFT JOIN ${vectors} v ON v.${id} = m.id AND v.piece = 0
      WHERE (v.${id} IS NULL OR v.space_id != ? OR v.${revision} != m.revision OR LENGTH(v.embedding) != ?)`;
  }

  /**
   * Makes the vectors of entries that wait for them, the newest first, until about `limit` pieces are done, and at least those of
   * one entry. Says how many entries have theirs now.
   */
  async catchUp(limit: number, textsOf: (id: string) => EntryTexts | undefined, signal?: AbortSignal): Promise<number> {
    // Every search begins with this, and going through all of them takes long.
    const changed = this.changed.take();
    if (!changed) this.unsure = undefined;
    else for (const id of changed) this.unsure?.add(id);
    if (this.unsure?.size === 0) return 0;
    const waiting = this.waiting(limit, this.unsure);
    if (waiting.length === 0) this.unsure = new Set();
    const entries: EntryTexts[] = [];
    let pieces = 0;
    for (const id of waiting) {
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
    const { entries, vectors, id: idColumn, revision: revisionColumn } = this.tables;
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
        add.run(id, piece, encodeEmbeddingBlob(normalizeVector(own[piece]!, this.dims), this.dims), this.spaceId, revision, Date.now());
        if (piece === 0) kept.add(id);
        yield;
      }
    }
  }

  /** Removes the vectors of an entry. */
  forget(id: string): void {
    this.db.query(`DELETE FROM ${this.tables.vectors} WHERE ${this.tables.id} = ?`).run(id);
  }

  /** The entries that are closest to a text, the closest first. */
  async closestTo(text: string, filter: EntryFilter, limit: number, signal?: AbortSignal): Promise<CloseEntry[]> {
    for (;;) {
      const { spaceId } = this;
      const [search] = await this.current.embedBatch([text], signal);
      if (!search || signal?.aborted) return [];
      // Another provider may have been chosen meanwhile.
      if (this.spaceId === spaceId) return this.closest(search, filter, limit, signal);
    }
  }

  /** The entries that are closest to a search, the closest first. Without `limit`: all that have something in common with it. */
  async closest(search: readonly number[], filter: EntryFilter, limit = Infinity, signal?: AbortSignal): Promise<CloseEntry[]> {
    const ids = `SELECT m.id FROM ${this.tables.entries} m WHERE (${filter.sql})`;
    const one = this.db.query<{ id: string }, (string | number | null)[]>(`${ids} AND m.id = ?`);
    let wanted: ReadonlySet<string> | undefined;
    const seen = new Set<string>();
    const found: CloseEntry[] = [];
    const pace = new Pace();
    for (const piece of await this.kept.closest(Float32Array.from(normalizeVector(search, this.dims)), this.spaceId, LEAST_SIMILARITY, signal)) {
      if (found.length >= limit || signal?.aborted) break;
      if (seen.has(piece.id)) continue;
      seen.add(piece.id);
      if (seen.size === ASKED_ONE_BY_ONE) {
        const rows = await this.readIds(ids, [...filter.params], signal);
        wanted = await doInSteps((function* () {
          const all = new Set<string>();
          for (const { id } of rows) {
            all.add(id);
            yield;
          }
          return all;
        })(), signal);
      }
      if (wanted ? wanted.has(piece.id) : one.get(...filter.params, piece.id) !== null) found.push(piece);
      if (pace.isDue()) await pace.rest();
    }
    return found;
  }

  /** The vectors of another provider can't be compared with those of the one in use. Many of them go in steps, after this. */
  private dropStrangers(): void {
    const { spaceId } = this;
    if (this.db.query<{ value: string }, []>(`SELECT value FROM ${this.tables.meta} WHERE key = 'embedding_space'`).get()?.value === spaceId) return;
    const steps = this.droppingStrangers(spaceId);
    let isDone = false;
    this.db.transaction(() => {
      for (let step = 0; step < PIECES_AT_ONCE && !isDone; step += 1) isDone = steps.next().done === true;
    })();
    // When it doesn't get to its end, the next start does it.
    if (!isDone) void this.writeInSteps(steps).catch(() => {});
  }

  private *droppingStrangers(spaceId: string): Generator<void, void> {
    const { vectors, meta } = this.tables;
    const some = this.db.query(`DELETE FROM ${vectors} WHERE rowid IN (SELECT rowid FROM ${vectors} WHERE space_id != ? LIMIT ${PIECES_AT_ONCE})`);
    while (some.run(spaceId).changes > 0) {
      yield;
      // Another one was chosen meanwhile.
      if (this.spaceId !== spaceId) return;
    }
    this.db.query(`INSERT INTO ${meta} (key, value) VALUES ('embedding_space', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(spaceId);
  }

  private dropCopy(): void {
    const { copy } = this.tables;
    if (this.db.query('SELECT 1 FROM sqlite_master WHERE name = ?').get(copy) === null) return;
    // Without the library SQLite can't take it away. Then it stays and does no harm.
    if (loadSqliteVecOrFallback(this.db) === 'sqlite-vec') this.db.run(`DROP TABLE ${copy}`);
  }
}
