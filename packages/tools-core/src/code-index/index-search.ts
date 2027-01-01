/** Finds pieces of code by their words and by their vectors, and files by their names. */
import { Database, SQLiteError } from 'bun:sqlite';
import { decodeEmbeddingBlob, distanceToSimilarity, topKCosineSearch, type VectorBackend } from './sqlite-vec-loader.ts';

/** Why there is no index where there was one: its files are gone, or hold something else than SQLite wrote there. */
export type IndexLoss = 'gone' | 'damaged';

const SQLITE_ERROR = 1;

export function lossIn(err: unknown, dbPath: string): IndexLoss | undefined {
  if (!(err instanceof SQLiteError)) return undefined;
  const { code = '', errno } = err;
  if (code.startsWith('SQLITE_CANTOPEN')) return 'gone';
  if (code.startsWith('SQLITE_CORRUPT') || code === 'SQLITE_NOTADB') return 'damaged';
  return errno === SQLITE_ERROR ? lossAt(dbPath) : undefined;
}

/** Looks through the index: when its vectors can't be read, sqlite-vec says so without a word about damage. */
function lossAt(dbPath: string): IndexLoss | undefined {
  let db: Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true });
    db.run('PRAGMA busy_timeout = 5000');
    // Something emptied the file.
    if (!db.query('SELECT 1 FROM sqlite_master WHERE name = \'code_index_meta\'').get()) return 'gone';
    return db.query<{ quick_check: string }, []>('PRAGMA quick_check(1)').get()?.quick_check === 'ok' ? undefined : 'damaged';
  } catch (err) {
    return err instanceof SQLiteError && err.errno !== SQLITE_ERROR ? lossIn(err, dbPath) : undefined;
  } finally {
    db?.close();
  }
}

const NAME = /[\p{L}\p{N}_]+/gu;
const PART = /\p{Lu}+(?!\p{Ll})|\p{Lu}?[\p{Ll}\p{Lt}\p{Lm}\p{Lo}]+|\p{N}+/gu;
/** More words than anybody writes to look for something. */
const MOST_WORDS = 64;
/** From so many letters on, longer words that begin like one are found too. */
const BEGINS_FROM = 3;
/** So many files are named at most. How many there are is said as well. */
export const MOST_NAMES = 20;
/** A word in more than a tenth of all pieces tells nothing beside rarer ones, and takes long. In a small project it doesn't. */
const COMMON_SHARE = 10;
const COMMON_FROM = 1_000;

/** `settleLedger2` as `settle`, `Ledger` and `2`, and `settle_ledger` in the same way. */
const partsOf = (name: string): readonly string[] => name.match(PART) ?? [];

/** What the index keeps the words of: a text, and after it the parts of the names in it. */
export function wordsToKeep(text: string): string {
  const parts: string[] = [];
  for (const [name] of text.matchAll(NAME)) {
    const own = partsOf(name);
    if (own.length > 1) parts.push(...own);
  }
  return parts.length > 0 ? `${text} ${parts.join(' ')}` : text;
}

/** The different words of a search, each as SQLite looks for it: the word, what begins with it, and names it is a part of. */
export function wordsToFind(query: string): readonly string[] {
  const names = [...new Map(Array.from(query.matchAll(NAME), ([name]) => [name.toLowerCase(), name])).values()];
  const long = names.filter((name) => name.length > 1);
  return (long.length > 0 ? long : names).slice(0, MOST_WORDS).map((name) => {
    const sign = name.length >= BEGINS_FROM ? ' *' : '';
    const parts = partsOf(name);
    return parts.length > 1 ? `("${name}"${sign} OR "${parts.join(' ')}"${sign})` : `"${name}"${sign}`;
  });
}

/** What an index says of itself. */
export interface IndexState {
  readonly backend: VectorBackend;
  /** How many numbers its vectors have. */
  readonly dims: number;
  /** What made its vectors. */
  readonly space?: string | undefined;
  /** A build got to its end, maybe one of an earlier version. */
  readonly isBuilt: boolean;
  /** So did a build of this version. */
  readonly isComplete: boolean;
  /** At least as many as there are pieces, told without counting them. */
  readonly piecesAtMost: number;
  /** Which files are missing, and why, in a sentence. */
  readonly lacks?: string | undefined;
  /** The folder of its project. Missing until it is opened once by this version. */
  readonly folder?: string | undefined;
  /** Where the disk begins that the folder is on. */
  readonly disk?: string | undefined;
  /** When the folder was last there as the index was opened, 0 when that isn't known. */
  readonly seenAt: number;
}

export function stateOf(db: Database): IndexState {
  const marks = new Map(db.query<{ key: string; value: string }, []>('SELECT key, value FROM code_index_meta').all().map(({ key, value }) => [key, value]));
  return {
    backend: marks.get('vector_backend') === 'sqlite-vec' ? 'sqlite-vec' : 'pure-ts-cosine',
    dims: Number(marks.get('vector_dims')),
    space: marks.get('embedding_space'),
    isBuilt: marks.has('built_at'),
    isComplete: marks.has('complete'),
    piecesAtMost: db.query<{ n: number | null }, []>('SELECT max(rowid) AS n FROM code_chunks').get()?.n ?? 0,
    lacks: marks.get('lacks'),
    folder: marks.get('folder'),
    disk: marks.get('disk'),
    seenAt: Number(marks.get('seen_at') ?? 0),
  };
}

export interface IndexCounts {
  readonly chunks: number;
  readonly files: number;
}

/** How many pieces there are, and of how many files. For the pieces of an earlier version it has to look at all of them. */
export function countsOf(db: Database): IndexCounts {
  const isFormer = db.query('SELECT 1 FROM code_index_meta WHERE key = \'former\'').get() !== null;
  return db.query<IndexCounts, []>(isFormer
    ? 'SELECT count(*) AS chunks, count(DISTINCT path) AS files FROM code_chunks'
    : 'SELECT coalesce(sum(chunks), 0) AS chunks, count(*) AS files FROM code_files WHERE chunks > 0').get()!;
}

export interface PieceRow {
  readonly rowid: number;
  readonly chunk_id: string;
  readonly path: string;
  readonly lang: string;
  readonly symbol: string;
  readonly kind: string;
  readonly start_line: number;
  readonly end_line: number;
  readonly start_byte: number | null;
  readonly end_byte: number | null;
  readonly mtime: number;
  /** What the file system said of its file when that was read last. Empty or missing when it has to be read again. */
  readonly identity: string | null;
}

export interface IndexQuestion {
  /** From `wordsToFind`. */
  readonly words: readonly string[];
  /** `space`: what made it. */
  readonly vector?: { readonly bytes: Uint8Array; readonly space: string } | undefined;
  /** How many pieces to give at most. */
  readonly most: number;
}

/** A piece of a file, the closest first. The score goes from 0 to 1. */
export interface FoundPiece {
  readonly piece: PieceRow;
  readonly score: number;
}

export interface FoundFiles {
  readonly total: number;
  readonly paths: readonly string[];
}

export interface IndexAnswer {
  readonly byWords: readonly FoundPiece[];
  /** Missing when the vectors of the index come from something else, or are longer or shorter. */
  readonly byVector?: readonly FoundPiece[] | undefined;
  /** Those with all the words in their path, also when there is no text in them. */
  readonly files: FoundFiles;
}

export function askIndex(db: Database, { words, vector, most }: IndexQuestion): IndexAnswer {
  return db.transaction((): IndexAnswer => {
    const { backend, dims, space } = stateOf(db);
    const isComparable = vector !== undefined && vector.space === space && vector.bytes.byteLength === dims * Float32Array.BYTES_PER_ELEMENT;
    const pieces = (found: readonly FoundRow[]): readonly FoundPiece[] => found.flatMap(({ rowid, score }) => {
      const piece = db
        .query<PieceRow, [number]>(`
          SELECT rowid, chunk_id, path, lang, symbol, kind, start_line, end_line, start_byte, end_byte, mtime,
            (SELECT identity FROM code_files WHERE code_files.path = code_chunks.path) AS identity
          FROM code_chunks WHERE rowid = ?
        `)
        .get(rowid);
      return piece ? [{ piece, score }] : [];
    });
    return {
      byWords: words.length > 0 ? pieces(piecesWithWords(db, words, most)) : [],
      byVector: isComparable ? pieces(piecesLikeVector(db, vector.bytes, backend, most)) : undefined,
      files: words.length > 0 ? filesNamed(db, words) : { total: 0, paths: [] },
    };
  })();
}

interface FoundRow {
  readonly rowid: number;
  readonly score: number;
}

/** The score is the share of the words that a piece holds, in which a rare word counts more. */
function piecesWithWords(db: Database, words: readonly string[], most: number): readonly FoundRow[] {
  const total = db.query<{ n: number }, []>('SELECT count(*) AS n FROM code_chunks').get()?.n ?? 0;
  const count = db.query<{ n: number }, [string]>('SELECT count(*) AS n FROM code_words WHERE code_words MATCH ?');
  const counted = words
    .map((word) => ({ word, n: count.get(word)?.n ?? 0 }))
    .map(({ word, n }) => ({ word, n, weight: Math.log(1 + (Math.max(0, total - n) + 0.5) / (n + 0.5)) }))
    .sort((a, b) => a.n - b.n);
  const missing = counted.filter(({ n }) => n === 0);
  const telling = counted.slice(missing.length).filter(({ n }, i) => i === 0 || n <= Math.max(COMMON_FROM, total / COMMON_SHARE));
  if (telling.length === 0) return [];
  const rows = db.query<{ rowid: number }, [string, number]>(`
    SELECT code_words.rowid FROM code_words JOIN code_chunks ON code_chunks.rowid = code_words.rowid
    WHERE code_words MATCH ? ORDER BY code_words.rank LIMIT ?
  `).all(telling.map(({ word }) => word).join(' OR '), most);
  const scores = new Map(rows.map(({ rowid }) => [rowid, 0]));
  const whole = [...missing, ...telling].reduce((sum, { weight }) => sum + weight, 0);
  const ids = JSON.stringify([...scores.keys()]);
  // The sign has SQLite go through the pieces with the word once, instead of looking for it again for every piece.
  const holding = db.query<{ rowid: number }, [string, string]>('SELECT rowid FROM code_words WHERE code_words MATCH ? AND +rowid IN (SELECT value FROM json_each(?))');
  for (const { word, weight } of telling) {
    for (const { rowid } of holding.all(word, ids)) scores.set(rowid, (scores.get(rowid) ?? 0) + weight / whole);
  }
  return [...scores].map(([rowid, score]) => ({ rowid, score })).sort((a, b) => b.score - a.score);
}

function piecesLikeVector(db: Database, bytes: Uint8Array, backend: VectorBackend, most: number): readonly FoundRow[] {
  if (backend === 'sqlite-vec') {
    return db
      .query<{ rowid: number; distance: number }, [Uint8Array, number]>('SELECT rowid, distance FROM code_vectors WHERE embedding MATCH ? AND k = ? ORDER BY distance')
      .all(bytes, most)
      .map(({ rowid, distance }) => ({ rowid, score: distanceToSimilarity(distance) }));
  }
  const rows = db.query<{ rowid: number; embedding: Uint8Array }, []>('SELECT rowid, embedding FROM code_vectors_fallback').iterate();
  return topKCosineSearch(Array.from(decodeEmbeddingBlob(bytes)), rows, most).map(({ rowid, similarity }) => ({ rowid, score: similarity }));
}

function filesNamed(db: Database, words: readonly string[]): FoundFiles {
  const all = words.join(' AND ');
  const named = 'FROM code_names JOIN code_files ON code_files.id = code_names.rowid WHERE code_names MATCH ?';
  return {
    total: db.query<{ n: number }, [string]>(`SELECT count(*) AS n ${named}`).get(all)?.n ?? 0,
    paths: db.query<{ path: string }, [string]>(`SELECT code_files.path ${named} ORDER BY code_names.rank LIMIT ${MOST_NAMES}`).all(all).map(({ path }) => path),
  };
}
