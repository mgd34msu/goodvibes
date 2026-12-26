/** What the code index keeps: the files of a project, their pieces, and the vectors and the words of those. */
import type { Database } from 'bun:sqlite';
import { runStatements } from '@goodvibes/sandbox';
import type { CodeChunkDraft } from './chunking.ts';
import { wordsToKeep } from './index-search.ts';
import { CODE_VECTOR_DIMS, loadSqliteVecOrFallback, type VectorBackend } from './sqlite-vec-loader.ts';

/**
 * 6: every file by its name, also without text, and the words of the pieces. An earlier version leaves both out when it
 * works on the same index, and sets its own number, so that they are made again.
 */
export const CODE_INDEX_SCHEMA_VERSION = 6;

/** So many pieces are deleted in one step. */
export const PIECES_AT_ONCE = 32;

const TABLES = `
  CREATE TABLE IF NOT EXISTS code_chunks (
    rowid INTEGER PRIMARY KEY AUTOINCREMENT,
    chunk_id TEXT NOT NULL UNIQUE,
    path TEXT NOT NULL,
    lang TEXT NOT NULL,
    symbol TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT '',
    start_line INTEGER NOT NULL,
    end_line INTEGER NOT NULL,
    mtime INTEGER NOT NULL,
    file_revision TEXT NOT NULL,
    start_byte INTEGER,
    end_byte INTEGER
  );
  CREATE INDEX IF NOT EXISTS code_chunks_path_idx ON code_chunks(path);
  CREATE TABLE IF NOT EXISTS code_files (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    path TEXT NOT NULL UNIQUE,
    identity TEXT NOT NULL,
    revision TEXT NOT NULL,
    chunks INTEGER NOT NULL,
    is_text INTEGER NOT NULL,
    is_whole INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS code_files_chunks_idx ON code_files(chunks) WHERE chunks > 0;
  CREATE TABLE IF NOT EXISTS code_index_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`;

export type MetaKey =
  | 'embedding_space'
  | 'vector_backend'
  | 'vector_dims'
  /** When a build got to its end. */
  | 'built_at'
  /** A build of this version got to its end. */
  | 'complete'
  /** It has pieces of an earlier version, some maybe of files that are gone. */
  | 'former'
  /** Which files are missing, and why, in a sentence. */
  | 'lacks';

/** What the index knows of a file. */
export interface FileState {
  /** What the file system said of it when it was read. Empty when it has to be read again. */
  readonly identity: string;
  readonly revision: string;
  /** How many pieces of it are in the index. */
  readonly chunks: number;
  readonly isText: boolean;
  /** Not while it is written, which takes several steps for a large one. */
  readonly isWhole: boolean;
}

export interface KnownFile extends FileState {
  readonly id: number;
}

type Piece = Omit<CodeChunkDraft, 'embedText'>;

/** One step in which the index changes: all of it is done, or nothing. */
export type IndexChange =
  /** What is known of a file. */
  | { readonly kind: 'file'; readonly path: string; readonly state: FileState }
  /** More pieces of a file, with their vectors. */
  | {
    readonly kind: 'pieces';
    readonly path: string;
    readonly state: FileState;
    readonly mtime: number;
    readonly pieces: readonly Piece[];
    readonly vectors: readonly Uint8Array[];
    /** They take the place of those it had, which are at most `PIECES_AT_ONCE`. */
    readonly isInstead: boolean;
  }
  /** The words of pieces of an earlier version, which are the same and have their vectors already. */
  | { readonly kind: 'words'; readonly pieces: readonly Piece[] }
  /** Deletes some pieces of a file. There may be more. */
  | { readonly kind: 'drop'; readonly path: string }
  /** Deletes the file itself. Its pieces have to be gone already. */
  | { readonly kind: 'forget'; readonly path: string }
  /** What is kept of the index itself. A key without a value goes. */
  | { readonly kind: 'marks'; readonly marks: Partial<Record<MetaKey, string | undefined>> }
  /** Empties the index, for vectors of another model. */
  | { readonly kind: 'reset'; readonly dims: number };

export interface PieceRow {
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
}

const inWords = ({ path, symbol, text }: Piece): string => wordsToKeep(`${path} ${symbol}\n${text}`);

export class IndexTables {
  private vectors: VectorBackend;
  private vectorDims: number;
  /** Whether the words of what is deleted can be deleted as well. */
  private forgetsWords = false;

  /** `dims`: how long the vectors are to be when there are none yet. */
  constructor(private readonly db: Database, dims: number) {
    this.vectors = loadSqliteVecOrFallback(db);
    const version = db.query<{ user_version: number }, []>('PRAGMA user_version').get()?.user_version ?? 0;
    if (version < CODE_INDEX_SCHEMA_VERSION) {
      runStatements(db, 'DROP TABLE IF EXISTS code_files; DROP TABLE IF EXISTS code_words; DROP TABLE IF EXISTS code_names;');
    }
    runStatements(db, TABLES);
    const columns = db.query<{ name: string }, []>('SELECT name FROM pragma_table_info(\'code_chunks\')').all().map(({ name }) => name);
    if (!columns.includes('start_byte')) {
      runStatements(db, 'ALTER TABLE code_chunks ADD COLUMN start_byte INTEGER; ALTER TABLE code_chunks ADD COLUMN end_byte INTEGER;');
    }
    this.makeWords();
    if (version < CODE_INDEX_SCHEMA_VERSION) {
      this.setMeta('complete', undefined);
      if (this.holdsPieces()) this.setMeta('former', '1');
      db.run(`PRAGMA user_version = ${CODE_INDEX_SCHEMA_VERSION}`);
    }

    this.vectorDims = this.storedDims() ?? Math.max(1, Math.floor(dims || CODE_VECTOR_DIMS));
    this.makeVectors();
    // Vectors that this program can't read are made again: the pieces and the marks of the build go with them.
    const before = this.meta('vector_backend');
    if (before !== undefined && before !== this.vectors && !this.takeOverFallbackVectors()) this.reset(this.vectorDims);
    this.setMeta('vector_backend', this.vectors);
    this.setMeta('vector_dims', String(this.vectorDims));
  }

  get backend(): VectorBackend {
    return this.vectors;
  }

  get dims(): number {
    return this.vectorDims;
  }

  /** Another connection may have emptied the index for longer or shorter vectors. */
  readDims(): void {
    this.vectorDims = this.storedDims() ?? this.vectorDims;
  }

  private storedDims(): number | undefined {
    const stored = Number.parseInt(this.meta('vector_dims') ?? '', 10);
    return stored > 0 ? stored : undefined;
  }

  /** Changes the index in one step. False when pieces were to be deleted and there may be more of them. */
  change(change: IndexChange): boolean {
    return this.db.transaction(() => {
      switch (change.kind) {
        case 'file':
          this.keepFile(change.path, change.state);
          return true;
        case 'pieces':
          if (change.isInstead) this.dropPieces(change.path);
          this.addPieces(change.state.revision, change.mtime, change.pieces, change.vectors);
          this.keepFile(change.path, change.state);
          return true;
        case 'words':
          this.addWords(change.pieces);
          return true;
        case 'drop': {
          const known = this.file(change.path);
          if (known && (known.isWhole || known.revision !== '')) {
            this.keepFile(change.path, { ...known, identity: '', revision: '', chunks: 0, isWhole: false });
          }
          return this.dropPieces(change.path);
        }
        case 'forget':
          this.forgetFile(change.path);
          return true;
        case 'marks':
          for (const [key, value] of Object.entries(change.marks)) this.setMeta(key as MetaKey, value);
          return true;
        case 'reset':
          this.reset(change.dims);
          return true;
      }
    })();
  }

  private makeVectors(): void {
    if (this.vectors === 'sqlite-vec') {
      try {
        this.db.run(`CREATE VIRTUAL TABLE IF NOT EXISTS code_vectors USING vec0(embedding float[${this.vectorDims}])`);
        return;
      } catch {
        this.vectors = 'pure-ts-cosine';
      }
    }
    this.db.run('CREATE TABLE IF NOT EXISTS code_vectors_fallback (rowid INTEGER PRIMARY KEY, embedding BLOB NOT NULL)');
  }

  private makeWords(): void {
    const make = (options: string): void => {
      for (const table of ['code_words', 'code_names']) {
        this.db.run(`CREATE VIRTUAL TABLE IF NOT EXISTS ${table} USING fts5(words, content='', ${options}tokenize="unicode61 remove_diacritics 2 tokenchars '_'")`);
      }
    };
    try {
      make('contentless_delete=1, ');
    } catch {
      // The SQLite of an older macOS can't delete from them. What is left there is never found: no number is given twice.
      make('');
    }
    this.forgetsWords = this.db.query<{ sql: string }, []>('SELECT sql FROM sqlite_master WHERE name = \'code_words\'').get()?.sql.includes('contentless_delete') === true;
  }

  /** Moves the vectors that were kept without `sqlite-vec`, which are the same bytes. False when they aren't all there. */
  private takeOverFallbackVectors(): boolean {
    if (this.vectors !== 'sqlite-vec') return false;
    const { db } = this;
    const countOf = (table: 'code_chunks' | 'code_vectors'): number => db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table}`).get()?.n ?? 0;
    try {
      return db.transaction(() => {
        db.run('DELETE FROM code_vectors');
        db.run(`
          INSERT INTO code_vectors (rowid, embedding)
          SELECT kept.rowid, kept.embedding FROM code_vectors_fallback AS kept JOIN code_chunks ON code_chunks.rowid = kept.rowid
        `);
        if (countOf('code_vectors') !== countOf('code_chunks')) return false;
        db.run('DROP TABLE code_vectors_fallback');
        this.setMeta('vector_backend', this.vectors);
        return true;
      })();
    } catch {
      return false;
    }
  }

  private reset(dims: number): void {
    this.vectorDims = Math.max(1, Math.floor(dims || CODE_VECTOR_DIMS));
    this.db.transaction(() => {
      runStatements(this.db, `
        DELETE FROM code_chunks;
        DELETE FROM code_files;
        DROP TABLE code_words;
        DROP TABLE code_names;
        ${this.vectors === 'sqlite-vec' ? 'DROP TABLE IF EXISTS code_vectors;' : ''}
        DROP TABLE IF EXISTS code_vectors_fallback;
        DELETE FROM code_index_meta WHERE key IN ('embedding_space', 'built_at', 'complete', 'former', 'lacks');
      `);
      this.makeWords();
      this.makeVectors();
      this.setMeta('vector_backend', this.vectors);
      this.setMeta('vector_dims', String(this.vectorDims));
    })();
  }

  meta(key: MetaKey): string | undefined {
    return this.db.query<{ value: string }, [string]>('SELECT value FROM code_index_meta WHERE key = ?').get(key)?.value;
  }

  private setMeta(key: MetaKey, value: string | undefined): void {
    if (value === undefined) this.db.query('DELETE FROM code_index_meta WHERE key = ?').run(key);
    else this.db.query('INSERT INTO code_index_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE value <> excluded.value').run(key, value);
  }

  file(path: string): KnownFile | undefined {
    const row = this.db
      .query<{ id: number; identity: string; revision: string; chunks: number; is_text: number; is_whole: number }, [string]>(
        'SELECT id, identity, revision, chunks, is_text, is_whole FROM code_files WHERE path = ?',
      ).get(path);
    if (!row) return undefined;
    const { is_text: isText, is_whole: isWhole, ...rest } = row;
    return { ...rest, isText: isText === 1, isWhole: isWhole === 1 };
  }

  private keepFile(path: string, { identity, revision, chunks, isText, isWhole }: FileState): void {
    const state = [identity, revision, chunks, isText ? 1 : 0, isWhole ? 1 : 0] as const;
    const { changes } = this.db.query('UPDATE code_files SET identity = ?, revision = ?, chunks = ?, is_text = ?, is_whole = ? WHERE path = ?').run(...state, path);
    if (changes > 0) return;
    const { lastInsertRowid } = this.db.query('INSERT INTO code_files (identity, revision, chunks, is_text, is_whole, path) VALUES (?, ?, ?, ?, ?, ?)').run(...state, path);
    this.db.query('INSERT INTO code_names (rowid, words) VALUES (?, ?)').run(lastInsertRowid, wordsToKeep(path));
  }

  private forgetFile(path: string): void {
    const known = this.file(path);
    if (!known) return;
    this.db.query('DELETE FROM code_files WHERE id = ?').run(known.id);
    if (this.forgetsWords) this.db.query('DELETE FROM code_names WHERE rowid = ?').run(known.id);
  }

  /** Some of the files that are known, in the order of their numbers. */
  filesAfter(id: number, most: number): readonly { readonly id: number; readonly path: string; readonly chunks: number }[] {
    return this.db.query<{ id: number; path: string; chunks: number }, [number, number]>('SELECT id, path, chunks FROM code_files WHERE id > ? ORDER BY id LIMIT ?').all(id, most);
  }

  /** The next file with pieces, in the order of the paths. */
  pathAfter(path: string): string | undefined {
    return this.db.query<{ path: string | null }, [string]>('SELECT min(path) AS path FROM code_chunks WHERE path > ?').get(path)?.path ?? undefined;
  }

  /** How many pieces of a file there are, with a revision only when they all are of that one. */
  piecesOf(path: string, revision?: string): number {
    const { n, same } = this.db
      .query<{ n: number; same: number }, [string, string]>('SELECT count(*) AS n, count(*) FILTER (WHERE file_revision = ?) AS same FROM code_chunks WHERE path = ?')
      .get(revision ?? '', path) ?? { n: 0, same: 0 };
    return revision === undefined || n === same ? n : 0;
  }

  /** Whether a file is cut into pieces of so many lines each, because no functions or classes were found in it. */
  isCutByLines(path: string): boolean {
    return this.db.query('SELECT 1 FROM code_chunks WHERE path = ? AND symbol <> \'\' LIMIT 1').get(path) === null;
  }

  holdsPieces(): boolean {
    return this.db.query('SELECT 1 FROM code_chunks LIMIT 1').get() !== null;
  }

  /** At least as many as there are pieces, told without counting them. */
  piecesAtMost(): number {
    return this.db.query<{ n: number | null }, []>('SELECT max(rowid) AS n FROM code_chunks').get()?.n ?? 0;
  }

  /** How many pieces there are, and of how many files. For the pieces of an earlier version it has to look at all of them. */
  counts(): { readonly chunks: number; readonly files: number } {
    return this.db.query<{ chunks: number; files: number }, []>(this.meta('former') === undefined
      ? 'SELECT coalesce(sum(chunks), 0) AS chunks, count(*) AS files FROM code_files WHERE chunks > 0'
      : 'SELECT count(*) AS chunks, count(DISTINCT path) AS files FROM code_chunks').get()!;
  }

  piece(rowid: number): PieceRow | undefined {
    return this.db
      .query<PieceRow, [number]>('SELECT chunk_id, path, lang, symbol, kind, start_line, end_line, start_byte, end_byte, mtime FROM code_chunks WHERE rowid = ?')
      .get(rowid) ?? undefined;
  }

  private addPieces(revision: string, mtime: number, pieces: readonly Piece[], vectors: readonly Uint8Array[]): void {
    const addPiece = this.db.query(`
      INSERT INTO code_chunks (chunk_id, path, lang, symbol, kind, start_line, end_line, start_byte, end_byte, mtime, file_revision)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const addVector = this.db.query(`INSERT INTO ${this.vectors === 'sqlite-vec' ? 'code_vectors' : 'code_vectors_fallback'} (rowid, embedding) VALUES (?, ?)`);
    for (const [i, piece] of pieces.entries()) {
      const { chunkId, path, lang, symbol, kind, startLine, endLine, startByte = null, endByte = null } = piece;
      const rowid = Number(addPiece.run(chunkId, path, lang, symbol, kind, startLine, endLine, startByte, endByte, mtime, revision).lastInsertRowid);
      addVector.run(rowid, vectors[i]!);
      this.db.query('INSERT INTO code_words (rowid, words) VALUES (?, ?)').run(rowid, inWords(piece));
    }
  }

  private addWords(pieces: readonly Piece[]): void {
    const find = this.db.query<{ rowid: number }, [string]>('SELECT rowid FROM code_chunks WHERE chunk_id = ?');
    const add = this.db.query(`INSERT ${this.forgetsWords ? 'OR REPLACE ' : ''}INTO code_words (rowid, words) VALUES (?, ?)`);
    for (const piece of pieces) {
      const row = find.get(piece.chunkId);
      if (row) add.run(row.rowid, inWords(piece));
    }
  }

  /** Deletes some pieces of a file. False when there may be more. */
  private dropPieces(path: string): boolean {
    const rows = this.db.query<{ rowid: number }, [string]>(`SELECT rowid FROM code_chunks WHERE path = ? LIMIT ${PIECES_AT_ONCE}`).all(path);
    if (rows.length === 0) return true;
    const from = [this.vectors === 'sqlite-vec' ? 'code_vectors' : 'code_vectors_fallback', ...(this.forgetsWords ? ['code_words'] : []), 'code_chunks'];
    for (const table of from) {
      const drop = this.db.query(`DELETE FROM ${table} WHERE rowid = ?`);
      for (const { rowid } of rows) drop.run(rowid);
    }
    return rows.length < PIECES_AT_ONCE;
  }
}
