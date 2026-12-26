import { closeSync, fstatSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { Database } from 'bun:sqlite';
import { z } from 'zod';
import { firstChars } from '@goodvibes/contracts';
import type { JudgmentPort } from '@goodvibes/judgment';
import { openInPlace } from '@goodvibes/sandbox';
import { codeSearchRerankBattery, DEFAULT_TOOLS_BATTERY_TIMEOUT_MS, withBatteryAbortSignal } from '../batteries.ts';
import { contentAt } from '../file-content.ts';
import { readableFileText } from '../file-text.ts';
import { IGNORE_LISTS } from '../ignored-files.ts';
import type { CoreToolDefinition } from '../index.ts';
import {
  isSensitiveWorkspaceFilePath,
} from '../sensitive-files.ts';
import {
  EmbeddingProviderRegistry,
  embeddingSpaceKey,
  HASHED_EMBEDDING_PROVIDER,
} from './embeddings.ts';
import { resolveSafeNonSymlinkFile } from './file-in-place.ts';
import { WHOLE_FILE_BYTES } from './file-pieces.ts';
import { buildIndex, errorText, indexFile, vectorsOfProvider, type CodeIndexBuildReport } from './index-build.ts';
import { askIndex, wordsToFind, type FoundFiles, type FoundPiece, type IndexAnswer, type IndexQuestion } from './index-search.ts';
import { CODE_INDEX_SCHEMA_VERSION, IndexTables, type PieceRow } from './index-tables.ts';
import { askIndexInThread, buildInThread, indexFileInThread } from './index-thread.ts';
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
export type { CodeIndexBuildReport, CodeIndexSkipReport } from './index-build.ts';
export const MAX_EMBED_QUERY_CHARS = 4_096;
export const DEFAULT_REINDEX_DEBOUNCE_MS = 300;
/** Through more pieces than this a search goes in a thread. */
const MOST_HERE = 5_000;
const STALE_MTIME_TOLERANCE_MS = 1;
const SNIPPET_CHARS = 600;
const MAX_RERANK_CHUNK_CHARS = 24_000;
const RERANK_OVERLAP_CHARS = 1_000;
const MAX_RERANK_CANDIDATES = 20;
const MAX_RERANK_SLICES_PER_CHUNK = 4;
const MAX_RERANK_CALLS_PER_SEARCH = 32;

const NOT_MADE = 'There is no index of this project yet. `codebase_build` makes it.';
const NOT_DONE = 'This index is not complete. `codebase_build` goes on with it.';
const FORMER = 'This index is from an earlier version: it finds no names of files, few words, and nothing in files over 1 MB or beyond the first 50,000. `codebase_build` adds them.';

export class CodeSourceChangedError extends Error {
  constructor(relPath: string) {
    super(`File "${relPath}" changed during embedding; skipping stale write.`);
    this.name = 'CodeSourceChangedError';
  }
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

interface Build {
  readonly done: Promise<CodeIndexBuildReport>;
  readonly stop: AbortController;
  /** How many wait for it. When all of them have stopped, it stops too. */
  callers: number;
  /** How many files it has looked at. */
  files: number;
  readonly listeners: Set<(said: string) => void>;
}

export interface CodeIndexStoreOptions {
  readonly workspaceRoot: string;
  readonly dbPath: string;
  readonly embeddings?: EmbeddingProviderRegistry | undefined;
  readonly keepCurrent?: boolean | undefined;
}

export class CodeIndexStore {
  readonly workspaceRoot: string;
  readonly dbPath: string;
  readonly embeddings: EmbeddingProviderRegistry;
  private db: Database | undefined;
  private tables: IndexTables | undefined;
  private epoch = 0;
  private build: Build | undefined;
  /** Single files are taken one after the other. */
  private singles: Promise<unknown> = Promise.resolve();
  /** Ends the one that is being taken. */
  private single = new AbortController();
  private lastBuild?: CodeIndexBuildReport | undefined;
  private lacks: string | undefined;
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
    this.single.abort();
    this.build?.stop.abort();
    this.tables = undefined;
    this.db?.close();
    this.db = undefined;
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

  /**
   * Re-index a single workspace-relative file (with concurrent-edit verification).
   */
  indexSingleFile(relPathRaw: string, options?: { readonly forceReembed?: boolean | undefined; readonly signal?: AbortSignal | undefined }): Promise<'indexed' | 'unchanged' | 'removed' | 'skipped'> {
    const run = this.singles.then(() => this.runSingleFile(relPathRaw, options));
    this.singles = run.catch(() => undefined);
    return run;
  }

  private async runSingleFile(relPathRaw: string, options: Parameters<CodeIndexStore['indexSingleFile']>[1]): Promise<'indexed' | 'unchanged' | 'removed' | 'skipped'> {
    if (this.build) return 'skipped';
    const tables = this.requireTables();
    const stop = this.single = new AbortController();
    const signal = AbortSignal.any([stop.signal, ...(options?.signal ? [options.signal] : [])]);
    const provider = this.embeddings.getActive();
    const vectors = vectorsOfProvider(provider, signal);
    const work = {
      workspaceRoot: this.workspaceRoot,
      dbPath: this.dbPath,
      vectors: {
        ...vectors,
        vectorsOf: async (texts: readonly string[], dims: number) => {
          const made = await vectors.vectorsOf(texts, dims);
          // With another model the index is built again as a whole.
          if (embeddingSpaceKey(this.embeddings.getActive()) !== vectors.space) stop.abort();
          return made;
        },
      },
      signal,
    };
    const isAnew = options?.forceReembed === true;
    const { outcome, path, lacks } = this.dbPath === ':memory:'
      ? await indexFile({ ...work, tables }, relPathRaw, isAnew)
      : await indexFileInThread(work, relPathRaw, isAnew);
    if (this.tables !== tables) return 'skipped';
    tables.readDims();
    this.lacks ??= lacks;
    if (outcome === 'changed') throw new CodeSourceChangedError(path);
    return outcome;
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
    this.single.abort();
    void this.runBuild(build).finally(() => {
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
    const tables = this.requireTables();
    const { signal } = build.stop;
    const work = { workspaceRoot: this.workspaceRoot, dbPath: this.dbPath, vectors: vectorsOfProvider(this.embeddings.getActive(), signal), signal };
    const said = (files: number): void => {
      build.files = files;
      for (const tell of build.listeners) tell(`${files} files so far`);
    };
    try {
      const report = this.dbPath === ':memory:' ? await buildIndex({ ...work, tables }, said) : await buildInThread(work, said);
      this.lacks = report.lacks;
      if (!report.aborted) this.lastBuild = report;
      return report;
    } catch (err) {
      if (this.tables === tables) this.lacks = tables.meta('lacks');
      throw err;
    } finally {
      if (this.tables === tables) tables.readDims();
    }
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
    const isComparable = (): boolean => {
      // A build may just have begun for another model.
      tables.readDims();
      return tables.meta('embedding_space') === activeSpace && provider.dimensions === tables.dims;
    };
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
