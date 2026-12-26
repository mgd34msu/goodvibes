import { closeSync, fstatSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, type Stats } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Database } from 'bun:sqlite';
import { z } from 'zod';
import { firstChars } from '@goodvibes/contracts';
import type { JudgmentPort } from '@goodvibes/judgment';
import {
  assertLeadsWhereAdded,
  assertWithinWorkspace,
  freeSpaceIn,
  isDiskFull,
  openFolder,
  openInPlace,
  Pace,
  resolvePathThroughSymlinks,
  sizeText,
  TO_READ,
} from '@goodvibes/sandbox';
import { codeSearchRerankBattery, DEFAULT_TOOLS_BATTERY_TIMEOUT_MS, withBatteryAbortSignal } from '../batteries.ts';
import { contentAt } from '../file-content.ts';
import { readableFileText } from '../file-text.ts';
import { isGoneError, pathPattern, walkFiles, type LeftOut, type WhatIsNamed } from '../file-walk.ts';
import { Ignored, IGNORE_LISTS, isFileIgnored } from '../ignored-files.ts';
import type { CoreToolDefinition } from '../index.ts';
import {
  isSensitiveWorkspaceFilePath,
} from '../sensitive-files.ts';
import { chunkedRevision, type CodeChunkDraft } from './chunking.ts';
import {
  EmbeddingProviderRegistry,
  embeddingSpaceKey,
  HASHED_EMBEDDING_PROVIDER,
  type EmbeddingProvider,
} from './embeddings.ts';
import { readFileToCut, WHOLE_FILE_BYTES, type CutFile } from './file-pieces.ts';
import { askIndex, wordsToFind, type FoundFiles, type FoundPiece, type IndexAnswer, type IndexQuestion } from './index-search.ts';
import { CODE_INDEX_SCHEMA_VERSION, IndexTables, PIECES_AT_ONCE, type IndexChange, type KnownFile, type PieceRow } from './index-tables.ts';
import { askIndexInThread, changeInThread } from './index-thread.ts';
import { encodeEmbeddingBlob, type VectorBackend } from './sqlite-vec-loader.ts';
import {
  buildCodebaseForContext,
  getCodebaseStatusForContext,
  runCodebaseSearchForContext,
} from './multi-root.ts';
import { whereFound } from './text-pieces.ts';

/**
 * Code index in SQLite: finds pieces of the files of a project by their meaning (`sqlite-vec` `vec0`, or without it vectors
 * compared here) and by the words in them, and every file by its name.
 */

export { CODE_INDEX_SCHEMA_VERSION };
export const EMBED_BATCH_SIZE = 64;
export const EMBED_BATCH_MAX_BYTES = 128 * 1024;
export const MAX_EMBED_QUERY_CHARS = 4_096;
export const MAX_CONSECUTIVE_INDEX_FAILURES = 5;
export const DEFAULT_REINDEX_DEBOUNCE_MS = 300;
/** So much stays free on the disk of the index. */
const LEFT_FREE_BYTES = 250_000_000;
const ROOM_KNOWN_MS = 1_000;
/** Some file systems tell the time of a change only to two seconds: a file could change again and look the same. */
const UNSURE_MS = 2_000;
/** Through more pieces than this a search goes in a thread. */
const MOST_HERE = 5_000;
const STALE_MTIME_TOLERANCE_MS = 1;
const SNIPPET_CHARS = 600;
const MAX_PROBLEM_CHARS = 300;
const MAX_RERANK_CHUNK_CHARS = 24_000;
const RERANK_OVERLAP_CHARS = 1_000;
const MAX_RERANK_CANDIDATES = 20;
const MAX_RERANK_SLICES_PER_CHUNK = 4;
const MAX_RERANK_CALLS_PER_SEARCH = 32;

const NOT_MADE = 'There is no index of this project yet. `codebase_build` makes it.';
const NOT_DONE = 'This index is not complete. `codebase_build` goes on with it.';
const FORMER = 'This index is from an earlier version: it finds no names of files, few words, and nothing in files over 1 MB or beyond the first 50,000. `codebase_build` adds them.';

function escapesRelativePath(rel: string): boolean {
  return rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || isAbsolute(rel);
}

/** Everywhere but on Windows a name can hold a backslash. */
const withSlashes = (path: string): string => (sep === '/' ? path : path.replaceAll(sep, '/'));

function resolveRelativeWithinWorkspaceRoots(
  root: string,
  rootReal: string,
  relPathRaw: string,
): string | null {
  if (!relPathRaw || relPathRaw.includes('\0')) return null;
  if (isAbsolute(relPathRaw)) {
    // Reject any raw `..` segments on absolute inputs so intermediate symlinks cannot be bypassed
    if (relPathRaw.replace(/\\/g, '/').split('/').includes('..')) return null;
    const absNorm = resolve(relPathRaw);
    const relFromRoot = relative(root, absNorm);
    if (relFromRoot && !escapesRelativePath(relFromRoot)) {
      return withSlashes(relFromRoot);
    }
    const relFromReal = relative(rootReal, absNorm);
    if (relFromReal && !escapesRelativePath(relFromReal)) {
      return withSlashes(relFromReal);
    }
    return null;
  }
  return withSlashes(relPathRaw);
}

/**
 * Walk every path component of the raw un-dereferenced `resolve(workspaceRoot, relPathRaw)`
 * with `lstatSync` BEFORE `assertWithinWorkspace` dereferences symlinks via `realpathSync`.
 * Prevents in-workspace symlinks (e.g. `victim.ts -> .env`) from bypassing `O_NOFOLLOW` or `.gitignore`.
 */
function resolveSafeNonSymlinkFile(
  workspaceRoot: string,
  relPathRaw: string,
):
  | { readonly kind: 'ok'; readonly fullPath: string; readonly relPath: string; readonly stat: ReturnType<typeof lstatSync> }
  | { readonly kind: 'missing' }
  | { readonly kind: 'rejected' } {
  const root = resolve(workspaceRoot);
  if (!relPathRaw || relPathRaw.includes('\0')) return { kind: 'rejected' };
  let rootReal: string;
  try {
    rootReal = realpathSync(root);
  } catch {
    return { kind: 'rejected' };
  }
  const relCandidate = resolveRelativeWithinWorkspaceRoots(root, rootReal, relPathRaw);
  if (!relCandidate) return { kind: 'rejected' };
  const walkParts = relCandidate.split('/').filter((s) => s.length > 0 && s !== '.');
  if (walkParts.length === 0) return { kind: 'rejected' };
  let cur = rootReal;
  let lastStat: ReturnType<typeof lstatSync> | undefined;
  for (const part of walkParts) {
    if (part === '..') {
      // Never traverse `..` from a non-directory component (e.g. `file.ts/..`)
      if (lastStat !== undefined && !lastStat.isDirectory()) return { kind: 'rejected' };
      cur = resolve(cur, '..');
      const relBack = relative(rootReal, cur);
      if (escapesRelativePath(relBack)) return { kind: 'rejected' };
      try {
        const backStat = lstatSync(cur);
        if (backStat.isSymbolicLink() || !backStat.isDirectory()) return { kind: 'rejected' };
        lastStat = backStat;
      } catch {
        return { kind: 'rejected' };
      }
      continue;
    }
    cur = join(cur, part);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(cur);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'missing' };
      return { kind: 'rejected' };
    }
    if (st.isSymbolicLink()) return { kind: 'rejected' };
    lastStat = st;
  }
  const finalRel = withSlashes(relative(rootReal, cur));
  if (!finalRel || escapesRelativePath(finalRel)) return { kind: 'rejected' };
  if (!lastStat || !lastStat.isFile()) return { kind: 'rejected' };
  let fullPath: string;
  try {
    fullPath = assertWithinWorkspace(workspaceRoot, finalRel);
  } catch {
    return { kind: 'rejected' };
  }
  if (resolve(fullPath) !== resolve(cur)) {
    return { kind: 'rejected' };
  }
  return { kind: 'ok', fullPath, relPath: finalRel, stat: lastStat };
}

/** They hold what is made or installed, also where no list of ignored files names them. */
const ALWAYS_IGNORE_DIRS = new Set(['.git', 'node_modules', 'dist', 'dist-types', 'target', '.next', '.turbo', '.goodvibes']);
/** Hidden ones too, such as the settings of a project. */
const ALL_FILES: WhatIsNamed = { isAny: false, folder: '', isHidden: true, never: [] };

export class CodeSourceChangedError extends Error {
  constructor(relPath: string) {
    super(`File "${relPath}" changed during embedding; skipping stale write.`);
    this.name = 'CodeSourceChangedError';
  }
}

/** The provider of the vectors failed, not the index or a file. */
class EmbeddingFailedError extends Error {}

export interface CodeIndexSkipReport {
  /** They hold no text and are only found by their names. */
  binary: number;
  ignoredByGitignore: number;
  readErrors: number;
  /** The embedding provider failed for them. */
  notEmbedded: number;
  /** The disk had no room for them. */
  noRoom: number;
  chunkedByWindow: number;
}

export interface CodeIndexBuildReport {
  readonly indexedFiles: number;
  readonly skippedUnchanged: number;
  readonly removedFiles: number;
  readonly totalChunks: number;
  readonly vectorBackend: VectorBackend;
  readonly embeddingSpace: string;
  readonly skipped: CodeIndexSkipReport;
  readonly durationMs: number;
  readonly aborted: boolean;
  /** What the index still lacks, and why. */
  readonly lacks?: string | undefined;
}

export interface CodeIndexSearchHit {
  readonly chunkId: string;
  readonly path: string;
  readonly lang: string;
  readonly symbol: string;
  readonly kind: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly score: number;
  readonly retrieval: 'semantic' | 'lexical';
  readonly snippet?: string | undefined;
}

export interface CodeIndexSearchResult {
  readonly hits: readonly CodeIndexSearchHit[];
  readonly retrieval: 'semantic' | 'lexical';
  /** The files with all the words in their path. */
  readonly files?: FoundFiles | undefined;
  /** Why it finds less than it could. */
  readonly reason?: string | undefined;
}

export interface CodeIndexStatus {
  readonly dbPath: string;
  readonly schemaVersion: number;
  readonly vectorBackend: VectorBackend;
  readonly storedEmbeddingSpace: string | null;
  readonly activeEmbeddingSpace: string;
  readonly semanticReady: boolean;
  readonly fileCount: number;
  readonly chunkCount: number;
  readonly keepCurrent: boolean;
  /** What the index lacks, and why. */
  readonly lacks?: string | undefined;
  readonly lastBuild?: CodeIndexBuildReport | undefined;
}

/** A file for which this is the same hasn't changed. The number of its disk is no part of it: that changes with each start of the computer. */
const identityOf = ({ ino, size, mtimeMs, ctimeMs }: Stats): string => `${ino}:${size}:${mtimeMs}:${ctimeMs}`;

interface ProjectFile {
  readonly path: string;
  /** Opens it, each time from its beginning on. */
  readonly open: () => number;
}

/** What came of a file. */
type Outcome = 'indexed' | 'unchanged' | 'empty' | 'no text' | 'unreadable' | 'gone' | 'changed' | 'no room' | 'not embedded' | 'over';

/** One go at bringing the index up to date. */
interface Run {
  readonly tables: IndexTables;
  readonly provider: EmbeddingProvider;
  readonly pace: Pace;
  readonly signal?: AbortSignal | undefined;
  /** Makes the vectors of a file again though it hasn't changed. */
  readonly isAnew?: boolean | undefined;
  /** Also takes a file that changes meanwhile, such as a log that is always written to. The next build reads it again. */
  readonly mayChange?: boolean | undefined;
  /** It was stopped, or something else has begun to change the index. */
  readonly isOver: () => boolean;
}

/** The files that a build has come across. */
interface SeenFiles {
  readonly ids: Set<number>;
  /** Those that couldn't be taken over from an earlier version. What it knows of them stays. */
  readonly former: Set<string>;
}

interface Build {
  readonly done: Promise<CodeIndexBuildReport>;
  readonly stop: AbortController;
  /** How many wait for it. When all of them have stopped, it stops too. */
  callers: number;
  /** How many files it has looked at. */
  files: number;
  readonly listeners: Set<(said: string) => void>;
}

const errorText = (err: unknown): string => firstChars(err instanceof Error ? err.message : String(err), MAX_PROBLEM_CHARS).replace(/\.$/, '');

const someFiles = (count: number): string => (count === 1 ? '1 file is' : `${count} files are`);

export interface CodeIndexStoreOptions {
  readonly workspaceRoot: string;
  readonly dbPath: string;
  readonly embeddings?: EmbeddingProviderRegistry | undefined;
  readonly keepCurrent?: boolean | undefined;
}

let stores = 0;

export class CodeIndexStore {
  private readonly number = stores += 1;
  readonly workspaceRoot: string;
  readonly dbPath: string;
  readonly embeddings: EmbeddingProviderRegistry;
  private db: Database | undefined;
  private tables: IndexTables | undefined;
  private epoch = 0;
  private mutationEpoch = 0;
  private build: Build | undefined;
  /** Single files are taken one after the other. */
  private singles: Promise<unknown> = Promise.resolve();
  /** The step that is being done, or was the last one. */
  private step: Promise<unknown> = Promise.resolve();
  private isOpenInThread = false;
  private lastBuild?: CodeIndexBuildReport | undefined;
  private lacks: string | undefined;
  private roomSeenAt = -Infinity;
  private keepCurrentFlag: boolean;

  constructor(opts: CodeIndexStoreOptions) {
    this.workspaceRoot = resolve(opts.workspaceRoot);
    this.dbPath = opts.dbPath === ':memory:' ? ':memory:' : resolve(opts.dbPath);
    this.embeddings = opts.embeddings ?? new EmbeddingProviderRegistry(HASHED_EMBEDDING_PROVIDER);
    this.keepCurrentFlag = opts.keepCurrent ?? false;
    this.open();
  }

  private open(): void {
    if (this.dbPath !== ':memory:') {
      mkdirSync(dirname(this.dbPath), { recursive: true, mode: 0o700 });
    }
    let db = new Database(this.dbPath, { create: true });
    let isBuiltAgain = false;
    try {
      if (db.query<{ user_version: number }, []>('PRAGMA user_version').get()!.user_version > CODE_INDEX_SCHEMA_VERSION) {
        // From a later version. Everything in it can be read from the files again, which begins at once.
        isBuiltAgain = this.wasBuilt(db);
        db.close();
        for (const file of [this.dbPath, `${this.dbPath}-wal`, `${this.dbPath}-shm`]) rmSync(file, { force: true });
        db = new Database(this.dbPath, { create: true });
      }
      db.exec('PRAGMA busy_timeout = 5000;');
      db.exec('PRAGMA journal_mode = WAL;');
      db.exec('PRAGMA synchronous = NORMAL;');
      this.tables = new IndexTables(db, this.embeddings.getActive().dimensions);
      this.lacks = this.tables.meta('lacks');
      this.db = db;
    } catch (err) {
      try { db.close(); } catch { /* ignore */ }
      throw err;
    }
    // So does an index of an earlier version, which lacks some things.
    if (isBuiltAgain || (this.tables.meta('built_at') !== undefined && this.tables.meta('complete') === undefined)) {
      void this.buildFull().catch(() => {});
    }
  }

  /** For an index of a later version, which may keep this somewhere else: then it counts as built. */
  private wasBuilt(db: Database): boolean {
    try {
      return db.query('SELECT value FROM code_index_meta WHERE key = \'built_at\'').get() !== null;
    } catch {
      return true;
    }
  }

  private requireTables(): IndexTables {
    if (!this.tables) throw new Error('CodeIndexStore is closed.');
    return this.tables;
  }

  getVectorBackend(): VectorBackend {
    return this.requireTables().backend;
  }

  setKeepCurrent(enabled: boolean): void {
    this.keepCurrentFlag = enabled;
  }

  isKeepCurrent(): boolean {
    return this.keepCurrentFlag;
  }

  /** True once `buildFull()` has completed at least once (or for pre-existing populated DBs). */
  hasCompletedBuild(): boolean {
    return this.tables !== undefined && (this.tables.meta('built_at') !== undefined || this.tables.holdsPieces());
  }

  close(): void {
    this.epoch += 1;
    this.mutationEpoch += 1;
    this.tables = undefined;
    this.db?.close();
    this.db = undefined;
    void this.endChanges();
  }

  status(): CodeIndexStatus {
    const tables = this.requireTables();
    const provider = this.embeddings.getActive();
    const activeSpace = embeddingSpaceKey(provider);
    const storedSpace = tables.meta('embedding_space') ?? null;
    const { chunks, files } = tables.counts();
    const lacks = this.whatIsMissing(tables);
    return {
      dbPath: this.dbPath,
      schemaVersion: CODE_INDEX_SCHEMA_VERSION,
      vectorBackend: tables.backend,
      storedEmbeddingSpace: storedSpace,
      activeEmbeddingSpace: activeSpace,
      semanticReady: provider.semanticRetrievalAvailable && storedSpace === activeSpace && chunks > 0,
      fileCount: files,
      chunkCount: chunks,
      keepCurrent: this.keepCurrentFlag,
      ...(lacks === undefined ? {} : { lacks }),
      ...(this.lastBuild ? { lastBuild: this.lastBuild } : {}),
    };
  }

  /** What can't be found yet, and why, in a sentence. */
  private whatIsMissing(tables: IndexTables): string | undefined {
    if (tables.meta('complete') !== undefined) return this.lacks;
    if (this.build) return `The index is still being built: ${this.build.files} files so far.`;
    if (tables.meta('built_at') !== undefined) return FORMER;
    return this.lacks ?? (tables.holdsPieces() ? NOT_DONE : NOT_MADE);
  }

  private async setLacks(tables: IndexTables, lacks: string | undefined): Promise<void> {
    this.lacks = lacks;
    await this.change(tables, { kind: 'marks', marks: { lacks } }).catch((err: unknown) => {
      // It is said as long as the service runs, and the next build finds out again.
      if (!isDiskFull(err)) throw err;
    });
  }

  private freeSpace(): number {
    return this.dbPath === ':memory:' ? Infinity : freeSpaceIn(dirname(this.dbPath)) ?? Infinity;
  }

  /** While there is enough room it asks the disk once a second: with thousands of files the answer takes longer than reading them. */
  private isDiskNearlyFull(): boolean {
    const now = performance.now();
    if (now - this.roomSeenAt < ROOM_KNOWN_MS) return false;
    if (this.freeSpace() < LEFT_FREE_BYTES) return true;
    this.roomSeenAt = now;
    return false;
  }

  /** Changes the index in one step, in a thread. Something else may have closed or begun to build it when that is done. */
  private async change(tables: IndexTables, change: IndexChange): Promise<boolean> {
    if (this.tables !== tables) throw new Error('CodeIndexStore is closed.');
    if (this.dbPath === ':memory:') return tables.change(change);
    this.isOpenInThread = true;
    const step = changeInThread({ store: this.number, dbPath: this.dbPath, dims: tables.dims, change });
    this.step = step.catch(() => undefined);
    return step;
  }

  /** For when no more changes come for now: the thread closes the index. */
  private async endChanges(): Promise<void> {
    if (!this.isOpenInThread) return;
    this.isOpenInThread = false;
    await changeInThread({ store: this.number, dbPath: this.dbPath, dims: 0 }).catch(() => undefined);
  }

  /** Empties the index for vectors of another model, or says of which one those are that come. */
  private async takeModel(tables: IndexTables, space: string, dims: number, isEmptied: boolean): Promise<void> {
    if (isEmptied) {
      await this.change(tables, { kind: 'reset', dims });
      tables.readDims();
    }
    if (tables.meta('embedding_space') !== space) await this.change(tables, { kind: 'marks', marks: { embedding_space: space } });
  }

  /** What the file system says now of a file that is in its place, with no link on the way. */
  private identityNow(path: string): string | undefined {
    const checked = resolveSafeNonSymlinkFile(this.workspaceRoot, path);
    if (checked.kind !== 'ok') return undefined;
    try {
      const fd = openInPlace(checked.fullPath);
      try {
        return identityOf(fstatSync(fd));
      } finally {
        closeSync(fd);
      }
    } catch {
      return undefined;
    }
  }

  /** Brings the index up to date with one file. Throws when the embedding provider or the database fails. */
  private async takeFile(file: ProjectFile, known: KnownFile | undefined, run: Run): Promise<Outcome> {
    const { tables, pace } = run;
    const { path } = file;
    let stat: Stats;
    try {
      const fd = file.open();
      try {
        stat = fstatSync(fd);
      } finally {
        closeSync(fd);
      }
    } catch (err) {
      return isGoneError(err) ? 'gone' : 'unreadable';
    }
    if (!stat.isFile()) return 'unreadable';
    const identity = identityOf(stat);
    if (!run.isAnew && known?.isWhole && known.identity === identity) return known.isText ? 'unchanged' : 'no text';
    const settled = Date.now() - Math.max(stat.mtimeMs, stat.ctimeMs) < UNSURE_MS ? '' : identity;
    if (!known && this.isDiskNearlyFull()) return 'no room';

    let cut: CutFile | undefined;
    try {
      cut = await readFileToCut({ path, sizeBytes: stat.size, open: file.open }, pace);
    } catch {
      return 'unreadable';
    }
    if (run.isOver()) return 'over';
    if (!cut) {
      if (!(await this.dropPieces(path, run))) return 'over';
      await this.change(tables, { kind: 'file', path, state: { identity: settled, revision: '', chunks: 0, isText: false, isWhole: true } });
      return 'no text';
    }
    const revision = chunkedRevision(path, cut.hash);
    if (!run.isAnew && known?.isWhole && known.isText && known.revision === revision) {
      await this.change(tables, { kind: 'file', path, state: { ...known, identity: settled } }).catch((err: unknown) => {
        // Then it is only read again the next time.
        if (!isDiskFull(err)) throw err;
      });
      return 'unchanged';
    }
    if (!run.isAnew && !known && await this.takeOverPieces(path, cut, revision, settled, run)) return run.isOver() ? 'over' : 'unchanged';
    return this.writePieces(file, cut, { identity, settled, revision, mtime: Math.floor(stat.mtimeMs) }, known, run);
  }

  /** An index of an earlier version has the pieces of the file with their vectors, which can cost money. They only lack their words. */
  private async takeOverPieces(path: string, cut: CutFile, revision: string, settled: string, run: Run): Promise<boolean> {
    const { tables, pace, isOver } = run;
    const former = tables.piecesOf(path, revision);
    if (former === 0) return false;
    const pieces: CodeChunkDraft[] = [];
    for await (const some of cut.pieces()) pieces.push(...some);
    if (pieces.length !== former) return false;
    for (let from = 0; from < pieces.length && !isOver(); from += EMBED_BATCH_SIZE) {
      await this.change(tables, { kind: 'words', pieces: pieces.slice(from, from + EMBED_BATCH_SIZE) });
      if (pace.isDue()) await pace.rest();
    }
    if (!isOver()) await this.change(tables, { kind: 'file', path, state: { identity: settled, revision, chunks: former, isText: true, isWhole: true } });
    return true;
  }

  /**
   * Puts the pieces of a file in the place of those it had. A small file changes in one step. A large one takes many, and
   * when they end in the middle, the next build goes on there.
   */
  private async writePieces(
    { path }: ProjectFile,
    cut: CutFile,
    { identity, settled, revision, mtime }: { readonly identity: string; readonly settled: string; readonly revision: string; readonly mtime: number },
    known: KnownFile | undefined,
    run: Run,
  ): Promise<Outcome> {
    const { tables, isOver } = run;
    let done = !run.isAnew && known && !known.isWhole && known.revision === revision ? known.chunks : 0;
    let isBegun = done > 0;
    let isChanged = false;
    let [batch, bytes]: [CodeChunkDraft[], number] = [[], 0];

    const write = async (isLast: boolean): Promise<Outcome | undefined> => {
      const pieces = batch;
      [batch, bytes] = [[], 0];
      // Before the vectors, which can cost money.
      if (this.isDiskNearlyFull()) return 'no room';
      const vectors = await this.embed(pieces, run);
      if (isOver()) return 'over';
      const now = this.identityNow(path);
      if (now === undefined) return 'gone';
      if (now !== identity) {
        if (!run.mayChange) return 'changed';
        isChanged = true;
      }
      const isInstead = !isBegun && isLast && tables.piecesOf(path) <= PIECES_AT_ONCE;
      if (!isBegun && !isInstead && !(await this.dropPieces(path, run))) return 'over';
      await this.change(tables, {
        kind: 'pieces',
        path,
        state: { identity: isLast && !isChanged ? settled : '', revision, chunks: done + pieces.length, isText: true, isWhole: isLast },
        mtime,
        pieces: pieces.map(({ embedText: _, ...piece }) => piece),
        vectors: vectors.map((vector) => encodeEmbeddingBlob(vector, tables.dims)),
        isInstead,
      });
      done += pieces.length;
      isBegun = true;
      return undefined;
    };

    let count = 0;
    for await (const some of cut.pieces()) {
      for (const piece of some) {
        count += 1;
        if (count <= done && batch.length === 0) continue;
        const size = Buffer.byteLength(piece.embedText);
        if (batch.length > 0 && (batch.length >= EMBED_BATCH_SIZE || bytes + size > EMBED_BATCH_MAX_BYTES)) {
          const end = await write(false);
          if (end) return end;
        }
        batch.push(piece);
        bytes += size;
      }
      if (isOver()) return 'over';
    }
    return await write(true) ?? (count > 0 ? 'indexed' : 'empty');
  }

  private async embed(pieces: readonly CodeChunkDraft[], { provider, pace, signal, isOver }: Run): Promise<readonly (readonly number[])[]> {
    if (pieces.length === 0) return [];
    if (pace.isDue()) await pace.rest();
    let vectors: readonly (readonly number[])[];
    try {
      vectors = await provider.embedBatch(pieces.map(({ embedText }) => embedText), signal);
      if (vectors.length !== pieces.length) throw new Error(`it gave ${vectors.length} vectors for ${pieces.length} texts`);
    } catch (err) {
      if (isOver()) return [];
      throw new EmbeddingFailedError(errorText(err), { cause: err });
    }
    if (pace.isDue()) await pace.rest();
    return vectors;
  }

  /** Deletes the pieces of a file, some at a time. False when the run is over. */
  private async dropPieces(path: string, run: Run): Promise<boolean> {
    const { tables, pace, isOver } = run;
    if (tables.file(path) === undefined && tables.piecesOf(path) === 0) return true;
    for (;;) {
      const isDone = await this.change(tables, { kind: 'drop', path });
      if (isOver()) return false;
      if (isDone) return true;
      if (pace.isDue()) await pace.rest();
      if (isOver()) return false;
    }
  }

  private async forgetFile(path: string, run: Run): Promise<void> {
    if (await this.dropPieces(path, run)) await this.change(run.tables, { kind: 'forget', path });
  }

  /**
   * Re-index a single workspace-relative file (with concurrent-edit verification).
   */
  indexSingleFile(relPathRaw: string, options?: { readonly forceReembed?: boolean | undefined; readonly signal?: AbortSignal | undefined }): Promise<'indexed' | 'unchanged' | 'removed' | 'skipped'> {
    const run = this.singles.then(() => this.runSingleFile(relPathRaw, options)).finally(() => (this.build ? undefined : this.endChanges()));
    this.singles = run.catch(() => undefined);
    return run;
  }

  private async runSingleFile(relPathRaw: string, options: Parameters<CodeIndexStore['indexSingleFile']>[1]): Promise<'indexed' | 'unchanged' | 'removed' | 'skipped'> {
    if (this.build) return 'skipped';
    const startEpoch = this.epoch;
    const startMutationEpoch = this.mutationEpoch;
    const tables = this.requireTables();
    const provider = this.embeddings.getActive();
    const activeSpace = embeddingSpaceKey(provider);
    const run: Run = {
      tables,
      provider,
      pace: new Pace(),
      signal: options?.signal,
      isAnew: options?.forceReembed,
      isOver: () => options?.signal?.aborted === true
        || this.epoch !== startEpoch
        || this.mutationEpoch !== startMutationEpoch
        || this.build !== undefined
        || embeddingSpaceKey(this.embeddings.getActive()) !== activeSpace,
    };
    if (!relPathRaw || relPathRaw.includes('\0')) return 'skipped';
    const absRoot = resolve(this.workspaceRoot);
    let rootReal: string;
    try {
      rootReal = realpathSync(absRoot);
    } catch {
      return 'skipped';
    }
    const relCandidate = resolveRelativeWithinWorkspaceRoots(absRoot, rootReal, relPathRaw);
    if (!relCandidate) {
      return 'skipped';
    }
    const hasParentTraversal = relCandidate.split('/').includes('..');
    const lexRelPath = withSlashes(relative(rootReal, resolve(rootReal, relCandidate)));
    if (!lexRelPath || escapesRelativePath(lexRelPath)) {
      return 'skipped';
    }
    const lexSegments = lexRelPath.split('/').filter(Boolean);
    if (lexSegments.some((seg) => ALWAYS_IGNORE_DIRS.has(seg))) {
      if (!hasParentTraversal) {
        await this.forgetFile(lexRelPath, run);
      }
      return 'skipped';
    }
    const checked = resolveSafeNonSymlinkFile(this.workspaceRoot, relPathRaw);
    if (checked.kind === 'missing') {
      if (hasParentTraversal && resolveSafeNonSymlinkFile(this.workspaceRoot, lexRelPath).kind === 'ok') {
        return 'skipped';
      }
      await this.forgetFile(lexRelPath, run);
      return 'removed';
    }
    if (checked.kind !== 'ok') {
      if (hasParentTraversal) {
        return 'skipped';
      }
      await this.forgetFile(lexRelPath, run);
      return 'skipped';
    }
    const relPath = checked.relPath;
    const fullPath = checked.fullPath;
    const segments = relPath.split('/').filter(Boolean);
    if (segments.some((seg) => ALWAYS_IGNORE_DIRS.has(seg)) || isSensitiveWorkspaceFilePath(relPath)) {
      await this.forgetFile(relPath, run);
      return 'skipped';
    }

    const isIgnored = await isFileIgnored(rootReal, relPath, run.pace);
    if (run.isOver()) return 'skipped';
    if (isIgnored) {
      await this.forgetFile(relPath, run);
      return 'skipped';
    }

    // Vectors of different models never get into one index: for another model it is built again as a whole.
    const storedSpace = tables.meta('embedding_space');
    if (storedSpace === undefined ? tables.holdsPieces() : storedSpace !== activeSpace) return 'skipped';
    const isOtherSize = provider.dimensions !== tables.dims;
    if (isOtherSize && tables.holdsPieces()) return 'skipped';
    await this.takeModel(tables, activeSpace, provider.dimensions, isOtherSize);
    if (run.isOver()) return 'skipped';

    let outcome: Outcome;
    try {
      outcome = await this.takeFile({ path: relPath, open: () => openInPlace(fullPath) }, tables.file(relPath), run);
    } catch (err) {
      if (!isDiskFull(err)) throw err;
      outcome = 'no room';
    }
    if (this.epoch !== startEpoch) return 'skipped';
    switch (outcome) {
      case 'indexed':
      case 'unchanged':
        return outcome;
      case 'empty':
        return 'removed';
      case 'gone':
        await this.forgetFile(relPath, run);
        return 'removed';
      case 'changed':
        throw new CodeSourceChangedError(relPath);
      case 'no room':
        if (this.lacks === undefined && !run.isOver()) await this.setLacks(tables, this.noRoomFor(1));
        return 'skipped';
      default:
        return 'skipped';
    }
  }

  private noRoomFor(files: number): string {
    return `${someFiles(files)} missing in the index, or out of date there, because its disk is nearly full: ${sizeText(this.freeSpace())} are free, and the index leaves ${sizeText(LEFT_FREE_BYTES)} for everything else. \`codebase_build\` goes on when there is more room.`;
  }

  /**
   * Brings the index up to date with all files that a search for text doesn't ignore either, step by step: everything else
   * goes on meanwhile. What hasn't changed isn't read again, and a build that was stopped goes on where it was. Whoever
   * calls it while one runs waits for that one. It ends early when all who wait for it have stopped. `said` is told how
   * far it is.
   */
  async buildFull(signal?: AbortSignal, said?: (text: string) => void): Promise<CodeIndexBuildReport> {
    while (this.build?.stop.signal.aborted) await this.build.done.catch(() => undefined);
    const build = this.build ?? this.beginBuild();
    build.callers += 1;
    if (said) build.listeners.add(said);
    const left = Promise.withResolvers<never>();
    const leave = (): void => {
      build.callers -= 1;
      if (build.callers === 0) build.stop.abort(signal?.reason);
      else left.reject(signal?.reason);
    };
    if (signal?.aborted) leave();
    else signal?.addEventListener('abort', leave, { once: true });
    try {
      return await Promise.race([build.done, left.promise]);
    } finally {
      signal?.removeEventListener('abort', leave);
      if (said) build.listeners.delete(said);
    }
  }

  private beginBuild(): Build {
    const { promise, resolve: end, reject: fail } = Promise.withResolvers<CodeIndexBuildReport>();
    const build: Build = { done: promise, stop: new AbortController(), callers: 0, files: 0, listeners: new Set() };
    this.build = build;
    void this.runBuild(build).finally(() => this.endChanges()).finally(() => {
      this.build = undefined;
    }).then(end, fail);
    return build;
  }

  /** After a tool has written a file. A build that runs just then may have read it before. */
  async refresh(path: string): Promise<void> {
    while (this.build) await this.build.done.catch(() => undefined);
    if (!this.tables) return;
    if ((IGNORE_LISTS as readonly string[]).includes(basename(path))) await this.buildFull();
    else await this.indexSingleFile(path);
  }

  private async runBuild(build: Build): Promise<CodeIndexBuildReport> {
    const root = resolvePathThroughSymlinks(this.workspaceRoot);
    assertLeadsWhereAdded(this.workspaceRoot, root);
    const startedAt = Date.now();
    const startEpoch = this.epoch;
    const tables = this.requireTables();
    const provider = this.embeddings.getActive();
    const activeSpace = embeddingSpaceKey(provider);
    const buildMutationEpoch = ++this.mutationEpoch;
    const { signal } = build.stop;
    const isOpen = (): boolean => this.epoch === startEpoch;
    const isOver = (): boolean => signal.aborted || !isOpen() || this.mutationEpoch !== buildMutationEpoch;
    const run: Run = { tables, provider, pace: new Pace(), signal, mayChange: true, isOver };
    try {
      // What a single file has begun is seen here only when it is done.
      await this.step;
      // Vectors of different models never get into one index.
      const isEmptied = provider.dimensions !== tables.dims || (tables.holdsPieces() && tables.meta('embedding_space') !== activeSpace);
      if (isEmptied) this.lacks = undefined;
      await this.takeModel(tables, activeSpace, provider.dimensions, isEmptied);
    } catch (err) {
      if (isOpen()) throw err;
    }

    const skipped: CodeIndexSkipReport = { binary: 0, ignoredByGitignore: 0, readErrors: 0, notEmbedded: 0, noRoom: 0, chunkedByWindow: 0 };
    const seen: SeenFiles = { ids: new Set(), former: new Set() };
    let [indexedFiles, skippedUnchanged, removedFiles, failuresInARow, problem] = [0, 0, 0, 0, ''];
    const left: LeftOut = { unreadable: [], unnamed: [], onIgnored: () => { skipped.ignoredByGitignore += 1; } };
    const top = openFolder(root);
    try {
      const rules = { named: ALL_FILES, above: await Ignored.above(root, root, run.pace) };
      const isMade = (path: string): boolean => path.endsWith('/') && ALWAYS_IGNORE_DIRS.has(basename(path));
      for await (const { path, name, folder } of walkFiles(top, pathPattern('**'), left, signal, isMade, rules)) {
        if (isOver()) break;
        if (isSensitiveWorkspaceFilePath(path)) {
          skipped.ignoredByGitignore += 1;
          continue;
        }
        const known = tables.file(path);
        let outcome: Outcome;
        try {
          outcome = await this.takeFile({ path, open: () => folder.open(name, TO_READ) }, known, run);
        } catch (err) {
          if (isOver()) break;
          if (err instanceof EmbeddingFailedError) [outcome, problem] = ['not embedded', err.message];
          else if (isDiskFull(err)) outcome = 'no room';
          else throw err;
        }
        if (outcome === 'over') break;
        build.files += 1;
        for (const tell of build.listeners) tell(`${build.files} files so far`);
        if (outcome === 'gone') continue;
        const id = known?.id ?? tables.file(path)?.id;
        if (id !== undefined) seen.ids.add(id);
        else if (tables.piecesOf(path) > 0) seen.former.add(path);
        if ((outcome === 'no text' || outcome === 'empty') && known && known.chunks > 0) removedFiles += 1;
        if (outcome === 'indexed') {
          indexedFiles += 1;
          failuresInARow = 0;
          if (tables.isCutByLines(path)) skipped.chunkedByWindow += 1;
        } else if (outcome === 'unchanged') skippedUnchanged += 1;
        else if (outcome === 'no text') skipped.binary += 1;
        else if (outcome === 'unreadable') skipped.readErrors += 1;
        else if (outcome === 'no room') skipped.noRoom += 1;
        else if (outcome === 'not embedded') {
          skipped.notEmbedded += 1;
          failuresInARow += 1;
          if (failuresInARow === MAX_CONSECUTIVE_INDEX_FAILURES) break;
        }
      }
    } catch (err) {
      if (!isOver()) throw err;
    } finally {
      top.close();
    }
    skipped.readErrors += left.unreadable.length;
    const hasFailed = failuresInARow === MAX_CONSECUTIVE_INDEX_FAILURES;
    if (!hasFailed && !isOver()) removedFiles += await this.forgetMissing(seen, run);
    const aborted = hasFailed || isOver();

    const lacks = this.lacksAfter(build, skipped, { hasFailed, aborted, problem });
    try {
      if (isOpen()) await this.setLacks(tables, lacks);
      if (!aborted) await this.change(tables, { kind: 'marks', marks: { built_at: String(Date.now()), complete: '1' } });
    } catch (err) {
      if (isOpen()) throw err;
    }
    const report: CodeIndexBuildReport = {
      indexedFiles,
      skippedUnchanged,
      removedFiles,
      totalChunks: isOpen() ? tables.counts().chunks : 0,
      vectorBackend: tables.backend,
      embeddingSpace: activeSpace,
      skipped,
      durationMs: Date.now() - startedAt,
      aborted,
      ...(lacks === undefined ? {} : { lacks }),
    };
    if (!aborted) this.lastBuild = report;
    return report;
  }

  private lacksAfter(
    { files }: Build,
    { notEmbedded, noRoom }: CodeIndexSkipReport,
    { hasFailed, aborted, problem }: { readonly hasFailed: boolean; readonly aborted: boolean; readonly problem: string },
  ): string | undefined {
    const said: string[] = [];
    if (hasFailed) {
      said.push(`The build ended after ${files} files, because the embedding provider failed ${MAX_CONSECUTIVE_INDEX_FAILURES} times in a row: ${problem}. \`codebase_build\` goes on from there.`);
    } else if (aborted) said.push(`The build was stopped after ${files} files. \`codebase_build\` goes on from there.`);
    else if (notEmbedded > 0) {
      said.push(`${someFiles(notEmbedded)} missing in the index, or out of date there, because the embedding provider failed: ${problem}. \`codebase_build\` tries again.`);
    }
    if (noRoom > 0) said.push(this.noRoomFor(noRoom));
    return said.length > 0 ? said.join(' ') : undefined;
  }

  /** Forgets the files that a build hasn't come across any more, and says how many of them had pieces. */
  private async forgetMissing(seen: SeenFiles, run: Run): Promise<number> {
    const { tables, pace, isOver } = run;
    let count = 0;
    try {
      for (let files = tables.filesAfter(0, 1_000); files.length > 0; files = tables.filesAfter(files.at(-1)!.id, 1_000)) {
        for (const { id, path, chunks } of files) {
          if (seen.ids.has(id)) continue;
          await this.forgetFile(path, run);
          if (chunks > 0) count += 1;
          if (pace.isDue()) await pace.rest();
          if (isOver()) return count;
        }
        if (pace.isDue()) await pace.rest();
        if (isOver()) return count;
      }
      if (tables.meta('former') === undefined) return count;
      for (let path = tables.pathAfter(''); path !== undefined; path = tables.pathAfter(path)) {
        if (!seen.former.has(path) && tables.file(path) === undefined) {
          await this.forgetFile(path, run);
          count += 1;
        }
        if (pace.isDue()) await pace.rest();
        if (isOver()) return count;
      }
      if (seen.former.size === 0) await this.change(tables, { kind: 'marks', marks: { former: undefined } });
    } catch (err) {
      // To delete takes room too. The next build does it.
      if (!isDiskFull(err)) throw err;
    }
    return count;
  }

  private async ask(tables: IndexTables, question: IndexQuestion): Promise<IndexAnswer> {
    return this.dbPath === ':memory:' || !this.db || tables.piecesAtMost() <= MOST_HERE
      ? askIndex(this.requireDb(), question)
      : askIndexInThread(this.dbPath, question);
  }

  private requireDb(): Database {
    if (!this.db) throw new Error('CodeIndexStore is closed.');
    return this.db;
  }

  /**
   * Search the code index by meaning and by words.
   * Honors provider-space mismatch honesty: if stored `embedding_space !== activeSpace`, only words are searched, with an
   * optional System One rerank. Hits that a word or the built-in provider (`hashed`) found are labelled `'lexical'`.
   */
  async search(
    query: string,
    options?: {
      readonly limit?: number | undefined;
      readonly judgmentPort?: JudgmentPort | undefined;
      readonly signal?: AbortSignal | undefined;
    },
  ): Promise<CodeIndexSearchResult> {
    const startEpoch = this.epoch;
    const tables = this.requireTables();
    const rawLimit = options?.limit;
    const normalizedLimit = typeof rawLimit === 'number' && Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 10;
    const limit = Math.max(1, Math.min(50, normalizedLimit));
    const provider = this.embeddings.getActive();
    const activeSpace = embeddingSpaceKey(provider);
    const isComparable = (): boolean => tables.meta('embedding_space') === activeSpace && provider.dimensions === tables.dims;
    const result = (found: Omit<CodeIndexSearchResult, 'reason'>, reason?: string): CodeIndexSearchResult => {
      const reasons = [reason, this.whatIsMissing(tables)].filter((one) => one !== undefined);
      return {
        hits: found.hits,
        retrieval: found.retrieval,
        ...(found.files && found.files.total > 0 ? { files: found.files } : {}),
        ...(reasons.length > 0 ? { reason: reasons.join(' ') } : {}),
      };
    };

    if (!isComparable()) {
      const storedSpace = tables.meta('embedding_space');
      return result(
        await this.searchLexical(tables, query, limit, options?.judgmentPort, options?.signal, startEpoch),
        storedSpace === undefined ? undefined : `Embedding space mismatch (index=${storedSpace}, active=${activeSpace}); degraded to lexical search.`,
      );
    }

    const boundedQuery = firstChars(query, MAX_EMBED_QUERY_CHARS);
    let queryVec: readonly number[] | undefined;
    let problem: string | undefined;
    try {
      [queryVec] = await provider.embedBatch([boundedQuery], options?.signal);
    } catch (err) {
      problem = errorText(err);
    }
    this.expectOpen(startEpoch, options?.signal);
    if (problem !== undefined) {
      return result(
        await this.searchLexical(tables, query, limit, options?.judgmentPort, options?.signal, startEpoch),
        `Only the words were searched, because the embedding provider failed: ${problem}.`,
      );
    }
    if (embeddingSpaceKey(this.embeddings.getActive()) !== activeSpace || !isComparable()) {
      return result(
        await this.searchLexical(tables, query, limit, options?.judgmentPort, options?.signal, startEpoch),
        'Embedding space or index dimensions changed during search; degraded to lexical search.',
      );
    }

    const found = await this.ask(tables, {
      words: wordsToFind(query),
      ...(queryVec ? { vector: { bytes: encodeEmbeddingBlob(queryVec, tables.dims), backend: tables.backend } } : {}),
      most: limit,
    });
    this.expectOpen(startEpoch, options?.signal);
    const knowsMeaning = provider.semanticRetrievalAvailable;
    const byMeaning = new Set(knowsMeaning ? found.byVector.map(({ rowid }) => rowid) : []);
    const hits: CodeIndexSearchHit[] = [];
    for (const { rowid, score } of bestOf(found, limit, knowsMeaning)) {
      const piece = tables.piece(rowid);
      if (!piece) continue;
      const text = await this.textOf(piece);
      this.expectOpen(startEpoch);
      hits.push(hitOf(piece, text, query, score, byMeaning.has(rowid) ? 'semantic' : 'lexical'));
    }
    return result({ hits, retrieval: knowsMeaning ? 'semantic' : 'lexical', files: found.files });
  }

  private expectOpen(startEpoch: number, signal?: AbortSignal): void {
    if (signal?.aborted) throw new Error('Code index search aborted.');
    if (this.epoch !== startEpoch || !this.tables) throw new Error('CodeIndexStore was closed during search.');
  }

  /** What stands in a piece now. `isAsRead`: only when its file hasn't changed since it was read. */
  private async textOf(piece: PieceRow, isAsRead = false): Promise<string | undefined> {
    if (isSensitiveWorkspaceFilePath(piece.path)) {
      return '';
    }
    const checked = resolveSafeNonSymlinkFile(this.workspaceRoot, piece.path);
    if (checked.kind !== 'ok') {
      return undefined;
    }
    if (isSensitiveWorkspaceFilePath(checked.relPath)) {
      return '';
    }
    let fd: number | undefined;
    try {
      fd = openInPlace(checked.fullPath);
      const st = fstatSync(fd);
      if (!st.isFile()) return undefined;
      const isChanged = Math.abs(Math.floor(st.mtimeMs) - piece.mtime) > STALE_MTIME_TOLERANCE_MS;
      if (piece.start_byte !== null && piece.end_byte !== null) {
        // Its place in a large file is known in bytes, which only holds for the file as it was.
        return isChanged ? undefined : readableFileText(await contentAt(fd)(piece.start_byte, piece.end_byte - piece.start_byte));
      }
      if ((isAsRead && isChanged) || st.size > WHOLE_FILE_BYTES) return undefined;
      return readableFileText(readFileSync(fd)).split('\n').slice(Math.max(0, piece.start_line - 1), piece.end_line).join('\n');
    } catch {
      return undefined;
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* ignore */ }
      }
    }
  }

  private async searchLexical(
    tables: IndexTables,
    query: string,
    limit: number,
    judgmentPort: JudgmentPort | undefined,
    signal: AbortSignal | undefined,
    startEpoch: number,
  ): Promise<Omit<CodeIndexSearchResult, 'reason'>> {
    this.expectOpen(startEpoch, signal);
    const { byWords, files } = await this.ask(tables, { words: wordsToFind(query), most: judgmentPort ? limit * 5 : limit });
    this.expectOpen(startEpoch, signal);
    const entries: Array<{ readonly piece: PieceRow; readonly text: string; score: number }> = [];
    for (const { rowid, score } of byWords) {
      const piece = tables.piece(rowid);
      if (!piece) continue;
      const text = await this.textOf(piece, true) ?? `${piece.path}:${piece.symbol}`;
      this.expectOpen(startEpoch, signal);
      entries.push({ piece, text, score });
    }

    if (judgmentPort) {
      const boundedQuery = firstChars(query, MAX_EMBED_QUERY_CHARS);
      const rerankCandidateCap = Math.min(entries.length, MAX_RERANK_CANDIDATES, Math.max(limit * 2, 1));
      let totalRerankCalls = 0;
      for (let idx = 0; idx < rerankCandidateCap && totalRerankCalls < MAX_RERANK_CALLS_PER_SEARCH; idx += 1) {
        const entry = entries[idx]!;
        // Split very large chunks with overlap so System One rerank sees bounded context
        const slices: string[] = [];
        for (
          let off = 0;
          off < entry.text.length && slices.length < MAX_RERANK_SLICES_PER_CHUNK;
          off += MAX_RERANK_CHUNK_CHARS - RERANK_OVERLAP_CHARS
        ) {
          slices.push(entry.text.slice(off, off + MAX_RERANK_CHUNK_CHARS));
          if (off + MAX_RERANK_CHUNK_CHARS >= entry.text.length) break;
        }
        let maxProb = 0;
        for (const snippet of slices) {
          if (totalRerankCalls >= MAX_RERANK_CALLS_PER_SEARCH) break;
          this.expectOpen(startEpoch, signal);
          totalRerankCalls += 1;
          try {
            const run = await withBatteryAbortSignal(
              signal,
              DEFAULT_TOOLS_BATTERY_TIMEOUT_MS,
              (batSignal) =>
                codeSearchRerankBattery.run(
                  judgmentPort,
                  { query: boundedQuery, path: entry.piece.path, snippet },
                  { site: 'tools-core.code-index.rerank', signal: batSignal },
                ),
            );
            if (run.readings.relevant.probability > maxProb) maxProb = run.readings.relevant.probability;
          } catch {
            // Fall back to the words on a judgment error
          }
          this.expectOpen(startEpoch, signal);
        }
        if (maxProb > 0) entry.score = maxProb;
      }
      entries.sort((a, b) => b.score - a.score);
    }

    return {
      hits: entries.slice(0, limit).map(({ piece, text, score }) => hitOf(piece, text, query, score, 'lexical')),
      retrieval: 'lexical',
      files,
    };
  }
}

/**
 * The best of both ways of searching. A provider that knows meanings and the words of the query each give their best ones.
 * The built-in vectors hardly tell pieces apart, so they only fill the places that the words leave.
 */
function bestOf({ byWords, byVector }: IndexAnswer, limit: number, knowsMeaning: boolean): readonly FoundPiece[] {
  const scores = new Map<number, number>();
  const add = (found: FoundPiece | undefined): void => {
    if (found && (scores.size < limit || scores.has(found.rowid))) scores.set(found.rowid, Math.max(found.score, scores.get(found.rowid) ?? 0));
  };
  if (knowsMeaning) {
    for (let i = 0; i < limit; i += 1) {
      add(byWords[i]);
      add(byVector[i]);
    }
  } else {
    byWords.forEach(add);
    const least = Math.min(1, ...scores.values());
    for (const { rowid, score } of byVector) add({ rowid, score: Math.min(score, least) });
  }
  return [...scores].map(([rowid, score]) => ({ rowid, score })).sort((a, b) => b.score - a.score);
}

const hitOf = (piece: PieceRow, text: string | undefined, query: string, score: number, retrieval: CodeIndexSearchHit['retrieval']): CodeIndexSearchHit => ({
  chunkId: piece.chunk_id,
  path: piece.path,
  lang: piece.lang,
  symbol: piece.symbol,
  kind: piece.kind,
  startLine: piece.start_line,
  endLine: piece.end_line,
  score,
  retrieval,
  snippet: text === undefined
    ? undefined
    : firstChars(text.slice(whereFound(text, query, SNIPPET_CHARS, retrieval === 'semantic' ? 0 : undefined)), SNIPPET_CHARS),
});

/**
 * Extract modified workspace paths from `write` / `edit` / `multi_edit` tool inputs for lazy reindexing.
 */
export function extractReindexPaths(toolInput: unknown): string[] {
  if (typeof toolInput !== 'object' || toolInput === null) return [];
  const obj = toolInput as Record<string, unknown>;
  const out = new Set<string>();
  const add = (v: unknown): void => {
    if (typeof v === 'string' && v.trim().length > 0) out.add(v.trim());
  };
  add(obj['path']);
  add(obj['file_path']);
  if (Array.isArray(obj['files'])) {
    for (const f of obj['files']) {
      if (typeof f === 'object' && f !== null) add((f as Record<string, unknown>)['path']);
    }
  }
  if (Array.isArray(obj['edits'])) {
    for (const e of obj['edits']) {
      if (typeof e === 'object' && e !== null) add((e as Record<string, unknown>)['path']);
    }
  }
  if (typeof obj['notebook_operations'] === 'object' && obj['notebook_operations'] !== null) {
    add((obj['notebook_operations'] as Record<string, unknown>)['path']);
  }
  return [...out];
}

/**
 * Lazy tool-site debounced incremental reindex scheduler (`300ms` per-path debounce, `unref`'d timers,
 * tracks `missedEdits` while paused and runs incremental build on `resume()`).
 */
export class CodeIndexReindexScheduler {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly missedEdits = new Set<string>();
  private paused = false;

  constructor(
    private readonly store: CodeIndexStore,
    private readonly debounceMs = DEFAULT_REINDEX_DEBOUNCE_MS,
  ) {}

  pause(): void {
    this.paused = true;
    for (const [path, t] of this.timers.entries()) {
      clearTimeout(t);
      this.missedEdits.add(path);
    }
    this.timers.clear();
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    if (this.missedEdits.size > 0) {
      this.missedEdits.clear();
      if (this.store.isKeepCurrent() && this.store.hasCompletedBuild()) {
        void this.store.buildFull().catch(() => {});
      }
    }
  }

  notifyToolWrite(toolInput: unknown): void {
    if (!this.store.isKeepCurrent()) return;
    if (!this.store.hasCompletedBuild()) return;
    const paths = extractReindexPaths(toolInput);
    for (const p of paths) {
      if (this.paused) {
        this.missedEdits.add(p);
        continue;
      }
      const prev = this.timers.get(p);
      if (prev) clearTimeout(prev);
      const timer = setTimeout(() => {
        this.timers.delete(p);
        if (!this.store.isKeepCurrent() || !this.store.hasCompletedBuild()) return;
        void this.store.refresh(p).catch(() => {});
      }, this.debounceMs);
      if (typeof timer.unref === 'function') timer.unref();
      this.timers.set(p, timer);
    }
  }

  dispose(): void {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    this.missedEdits.clear();
  }
}

export function createCodebaseTools(
  storeOrResolver: CodeIndexStore | ((workspaceRoot: string) => CodeIndexStore),
): CoreToolDefinition[] {
  const resolveStore = (workspaceRoot: string): CodeIndexStore =>
    typeof storeOrResolver === 'function' ? storeOrResolver(workspaceRoot) : storeOrResolver;

  const statusTool: CoreToolDefinition<Record<string, never>> = {
    name: 'codebase_status',
    riskClass: 'read',
    description: 'Inspect the semantic code index status (vector backend, embedding space, indexed file/chunk counts, keep-current state).',
    inputSchema: z.object({}),
    describeActivity: () => ({ label: 'Checking codebase index status' }),
    async execute(_input, ctx) {
      const { status, summary } = getCodebaseStatusForContext(storeOrResolver, ctx);
      return { ok: true, output: JSON.stringify(status, null, 2), summary };
    },
  };

  const buildTool: CoreToolDefinition<Record<string, never>> = {
    name: 'codebase_build',
    riskClass: 'write',
    description: 'Build or incrementally refresh the workspace semantic code index (reads only what has changed; leaves out what is ignored, as grep does; a build that was stopped goes on from there).',
    inputSchema: z.object({}),
    describeActivity: () => ({ label: 'Building codebase semantic index' }),
    async execute(_input, ctx) {
      const { ok, report, summary, lacks } = await buildCodebaseForContext(storeOrResolver, ctx);
      return {
        ok,
        output: JSON.stringify(report, null, 2),
        summary: lacks === undefined ? summary : `${summary}. ${lacks}`,
        ...(ok ? {} : { error: lacks ?? 'The build was stopped.' }),
      };
    },
  };

  const searchTool: CoreToolDefinition<{ query: string; limit?: number | undefined }> = {
    name: 'codebase_search',
    riskClass: 'read',
    description: 'Search the workspace semantic code index by meaning and by the words in the code. `files` names those with all the words in their path, also when they hold no text.',
    inputSchema: z.object({
      query: z.string().min(1).describe('Natural language or symbol query'),
      limit: z.number().int().positive().max(50).optional().describe('Maximum results (default 10)'),
    }),
    describeActivity: (input) => ({ label: `Searching codebase: ${firstChars(input.query, 48)}` }),
    async execute(input, ctx) {
      const { output, summary } = await runCodebaseSearchForContext(storeOrResolver, ctx, input.query, input.limit);
      return { ok: true, output, summary };
    },
  };

  const keepCurrentTool: CoreToolDefinition<{ enabled: boolean }> = {
    name: 'codebase_keep_current',
    riskClass: 'write',
    description: 'Enable or disable automatic incremental semantic code re-indexing on file writes/edits.',
    inputSchema: z.object({ enabled: z.boolean() }),
    describeActivity: (input) => ({ label: `Setting codebase keep-current=${input.enabled}` }),
    async execute(input, ctx) {
      const st = resolveStore(ctx.workspaceRoot);
      st.setKeepCurrent(input.enabled);
      return { ok: true, output: JSON.stringify({ keepCurrent: st.isKeepCurrent() }) };
    },
  };

  return [
    statusTool as CoreToolDefinition,
    buildTool as CoreToolDefinition,
    searchTool as CoreToolDefinition,
    keepCurrentTool as CoreToolDefinition,
  ];
}
