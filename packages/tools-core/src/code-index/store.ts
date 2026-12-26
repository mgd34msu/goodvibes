import { closeSync, fstatSync, readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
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
import { isSensitiveByOtherName, isSensitiveWorkspaceFilePath } from '../sensitive-files.ts';
import {
  breakText,
  EmbeddingProviderRegistry,
  embeddingSpaceKey,
  HASHED_EMBEDDING_PROVIDER,
  SHORT_BREAK_MS,
  type EmbeddingBreak,
} from './embeddings.ts';
import { resolveSafeNonSymlinkFile } from './file-in-place.ts';
import { WHOLE_FILE_BYTES } from './file-pieces.ts';
import { buildIndex, errorText, indexFile, someFiles, vectorsOfProvider, type CodeIndexBuildReport, type VectorSource } from './index-build.ts';
import { askIndex, countsOf, stateOf, wordsToFind, type FoundFiles, type FoundPiece, type IndexAnswer, type IndexQuestion, type IndexState, type PieceRow } from './index-search.ts';
import { CODE_INDEX_SCHEMA_VERSION, IndexTables } from './index-tables.ts';
import { askIndexInThread, buildInThread, countsInThread, indexFileInThread, openIndexInThread, stateInThread } from './index-thread.ts';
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
  /** An index that is not on the disk. All others are only touched in the threads. */
  private readonly memory: { readonly db: Database; readonly tables: IndexTables } | undefined;
  private opening: Promise<void> | undefined;
  private isClosed = false;
  private build: Build | undefined;
  /** Single files are taken one after the other. */
  private singles: Promise<unknown> = Promise.resolve();
  /** Ends the one that is being taken. */
  private single = new AbortController();
  /** The provider doesn't want to be asked just now, and a build or a file waits for it. */
  private pause: EmbeddingBreak | undefined;
  /** Changed files that couldn't be taken in, and why. */
  private readonly behind = new Map<string, string>();
  private lastBuild?: CodeIndexBuildReport | undefined;
  /** Known here before the index says it, which it can't when the disk is full. */
  private lacks: string | undefined;
  private keepCurrentFlag: boolean;

  constructor(opts: CodeIndexStoreOptions) {
    this.workspaceRoot = resolve(opts.workspaceRoot);
    this.dbPath = opts.dbPath === ':memory:' ? ':memory:' : resolve(opts.dbPath);
    this.embeddings = opts.embeddings ?? new EmbeddingProviderRegistry(HASHED_EMBEDDING_PROVIDER);
    this.keepCurrentFlag = opts.keepCurrent ?? false;
    if (this.dbPath === ':memory:') {
      const db = new Database(this.dbPath);
      this.memory = { db, tables: new IndexTables(db, this.embeddings.getActive().dimensions) };
    }
    void this.open().catch(() => {});
  }

  /** Fails when the index can't be opened. The next question tries it again. */
  private async open(): Promise<void> {
    if (!this.memory && !this.isClosed) await (this.opening ??= this.openOnDisk());
    if (this.isClosed) throw new Error('CodeIndexStore is closed.');
  }

  private async openOnDisk(): Promise<void> {
    const isOutdated = await this.answered(openIndexInThread({ dbPath: this.dbPath, dims: this.embeddings.getActive().dimensions }));
    if (isOutdated && !this.isClosed) void this.takePart().catch(() => {});
  }

  /** When something is wrong with the index, or it has been deleted, it is opened again before the next question. */
  private async answered<T>(answer: Promise<T>): Promise<T> {
    try {
      return await answer;
    } catch (err) {
      this.opening = undefined;
      throw err;
    }
  }

  private async state(): Promise<IndexState> {
    await this.open();
    return this.memory ? stateOf(this.memory.db) : this.answered(stateInThread(this.dbPath));
  }

  private async ask(state: IndexState, question: IndexQuestion): Promise<IndexAnswer> {
    await this.open();
    return this.memory ? askIndex(this.memory.db, question) : this.answered(askIndexInThread(this.dbPath, state, question));
  }

  setKeepCurrent(enabled: boolean): void {
    this.keepCurrentFlag = enabled;
  }

  isKeepCurrent(): boolean {
    return this.keepCurrentFlag;
  }

  /** True once `buildFull()` has completed at least once (or for pre-existing populated DBs). */
  async hasCompletedBuild(): Promise<boolean> {
    const { isBuilt, piecesAtMost } = await this.state();
    return isBuilt || piecesAtMost > 0;
  }

  close(): void {
    this.isClosed = true;
    this.single.abort();
    this.build?.stop.abort();
    this.memory?.db.close();
  }

  async status(): Promise<CodeIndexStatus> {
    const state = await this.state();
    const { chunks, files } = this.memory ? countsOf(this.memory.db) : await this.answered(countsInThread(this.dbPath, state));
    const provider = this.embeddings.getActive();
    const activeSpace = embeddingSpaceKey(provider);
    const storedSpace = state.space ?? null;
    const lacks = this.whatIsMissing(state);
    return {
      dbPath: this.dbPath,
      schemaVersion: CODE_INDEX_SCHEMA_VERSION,
      vectorBackend: state.backend,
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
  private whatIsMissing({ isComplete, isBuilt, piecesAtMost, lacks }: IndexState): string | undefined {
    const known = this.lacks ?? lacks;
    if (isComplete) {
      const problem = [...this.behind.values()].at(-1);
      const later = this.pause
        ? `What has changed is taken in later. ${breakText(this.pause)}`
        : problem && `${someFiles(this.behind.size)} out of date in the index: ${problem}. The next change of a file tries again, or \`codebase_build\`.`;
      return [known, later].filter(Boolean).join(' ') || undefined;
    }
    if (this.build) return `The index is still being built: ${this.build.files} files so far.${this.pause ? ` ${breakText(this.pause)}` : ''}`;
    if (isBuilt) return FORMER;
    return known ?? (piecesAtMost > 0 ? NOT_DONE : NOT_MADE);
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
    await this.open();
    if (this.build) return 'skipped';
    const stop = this.single = new AbortController();
    const signal = AbortSignal.any([stop.signal, ...(options?.signal ? [options.signal] : [])]);
    const work = { workspaceRoot: this.workspaceRoot, dbPath: this.dbPath, vectors: this.chosenVectors(signal, stop), signal };
    const isAnew = options?.forceReembed === true;
    const { outcome, path, lacks } = this.memory
      ? await indexFile({ ...work, tables: this.memory.tables }, relPathRaw, isAnew)
      : await this.answered(indexFileInThread(work, relPathRaw, isAnew));
    if (this.isClosed) return 'skipped';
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
    await this.open();
    return this.takePart(signal, said);
  }

  /** In the build that runs, or in a new one. */
  private async takePart(signal?: AbortSignal, said?: (text: string) => void): Promise<CodeIndexBuildReport> {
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
    if (this.isClosed) return;
    if ((IGNORE_LISTS as readonly string[]).includes(basename(path))) {
      await this.buildFull();
      return;
    }
    for (const one of new Set([path, ...this.behind.keys()])) {
      try {
        await this.indexSingleFile(one);
        this.behind.delete(one);
      } catch (err) {
        this.behind.set(one, errorText(err));
        if (!(err instanceof CodeSourceChangedError)) return;
      }
    }
  }

  private async runBuild(build: Build): Promise<CodeIndexBuildReport> {
    const say = (): void => {
      for (const tell of build.listeners) tell(`${build.files} files so far${this.pause ? `. ${breakText(this.pause)}` : ''}`);
    };
    const said = (files: number): void => {
      build.files = files;
      say();
    };
    this.behind.clear();
    const sent: NonNullable<CodeIndexBuildReport['sent']>[number][] = [];
    try {
      for (;;) {
        const otherModel = new AbortController();
        const signal = AbortSignal.any([build.stop.signal, otherModel.signal]);
        const work = { workspaceRoot: this.workspaceRoot, dbPath: this.dbPath, vectors: this.chosenVectors(signal, otherModel, say), signal };
        const report = this.memory ? await buildIndex({ ...work, tables: this.memory.tables }, said) : await this.answered(buildInThread(work, said));
        sent.push(...(report.sent ?? []));
        if (otherModel.signal.aborted && !build.stop.signal.aborted) continue;
        this.lacks = report.lacks;
        if (!report.aborted) this.lastBuild = report;
        return { ...report, ...(sent.length > 0 ? { sent } : {}) };
      }
    } catch (err) {
      // Only the index itself knows it now.
      this.lacks = undefined;
      throw err;
    }
  }

  /**
   * Made by the provider that is chosen when they are needed: one with another key is asked at once, also when the one before
   * wanted a break. An index holds only vectors of one model, so for another one `otherModel` ends what is done.
   */
  private chosenVectors(signal: AbortSignal, otherModel: AbortController, onBreak: () => void = () => undefined): VectorSource {
    const vectors = vectorsOfProvider(this.embeddings.getActive(), signal);
    return {
      ...vectors,
      vectorsOf: async (texts, dims) => {
        for (;;) {
          const { inUse } = this.embeddings;
          const asked = vectorsOfProvider(this.embeddings.getActive(), AbortSignal.any([signal, inUse]), (pause) => {
            this.pause = pause;
            onBreak();
          });
          let made: readonly Uint8Array[] | undefined;
          try {
            made = await asked.vectorsOf(texts, dims);
          } catch (err) {
            if (signal.aborted || !inUse.aborted) throw err;
          }
          if (embeddingSpaceKey(this.embeddings.getActive()) !== vectors.space) {
            otherModel.abort();
            signal.throwIfAborted();
          }
          if (made) return made;
        }
      },
    };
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
    const state = await this.state();
    const rawLimit = options?.limit;
    const normalizedLimit = typeof rawLimit === 'number' && Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 10;
    const limit = Math.max(1, Math.min(50, normalizedLimit));
    const provider = this.embeddings.getActive();
    const activeSpace = embeddingSpaceKey(provider);
    const byWordsOnly = (): ReturnType<CodeIndexStore['searchLexical']> => this.searchLexical(state, query, limit, options?.judgmentPort, options?.signal);
    const result = (found: Omit<CodeIndexSearchResult, 'reason'>, reason?: string): CodeIndexSearchResult => {
      const reasons = [reason, this.whatIsMissing(state)].filter((one) => one !== undefined);
      return {
        hits: found.hits,
        retrieval: found.retrieval,
        ...(found.files && found.files.total > 0 ? { files: found.files } : {}),
        ...(reasons.length > 0 ? { reason: reasons.join(' ') } : {}),
      };
    };

    if (state.space !== activeSpace || state.dims !== provider.dimensions) {
      return result(
        await byWordsOnly(),
        state.space === undefined ? undefined : `Embedding space mismatch (index=${state.space}, active=${activeSpace}); degraded to lexical search.`,
      );
    }

    // Why stands in what is missing.
    if (this.pause && this.pause.until - Date.now() > SHORT_BREAK_MS) return result(await byWordsOnly(), 'Only the words were searched.');

    const boundedQuery = firstChars(query, MAX_EMBED_QUERY_CHARS);
    let queryVec: readonly number[] | undefined;
    let problem: string | undefined;
    try {
      [queryVec] = await provider.embedBatch([boundedQuery], options?.signal);
    } catch (err) {
      problem = errorText(err);
    }
    this.expectOpen(options?.signal);
    if (problem !== undefined) {
      return result(await byWordsOnly(), `Only the words were searched, because the embedding provider failed: ${problem}.`);
    }

    const found = await this.ask(state, {
      words: wordsToFind(query),
      ...(queryVec ? { vector: { bytes: encodeEmbeddingBlob(queryVec, state.dims), space: activeSpace } } : {}),
      most: limit,
    });
    this.expectOpen(options?.signal);
    // A build for another model may have begun meanwhile.
    if (embeddingSpaceKey(this.embeddings.getActive()) !== activeSpace || (queryVec && !found.byVector)) {
      return result(await byWordsOnly(), 'Embedding space or index dimensions changed during search; degraded to lexical search.');
    }
    const knowsMeaning = provider.semanticRetrievalAvailable;
    const byMeaning = new Set(knowsMeaning ? found.byVector?.map(({ piece }) => piece.rowid) : []);
    const hits: CodeIndexSearchHit[] = [];
    const askedAt = performance.now();
    for (const { piece, score } of bestOf(found, limit, knowsMeaning)) {
      const text = await this.textOf(piece, askedAt);
      this.expectOpen();
      hits.push(hitOf(piece, text, query, score, byMeaning.has(piece.rowid) ? 'semantic' : 'lexical'));
    }
    return result({ hits, retrieval: knowsMeaning ? 'semantic' : 'lexical', files: found.files });
  }

  private expectOpen(signal?: AbortSignal): void {
    if (signal?.aborted) throw new Error('Code index search aborted.');
    if (this.isClosed) throw new Error('CodeIndexStore was closed during search.');
  }

  /** What stands in a piece now. `isAsRead`: only when its file hasn't changed since it was read. */
  private async textOf(piece: PieceRow, askedAt: number, isAsRead = false): Promise<string | undefined> {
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
      if (await isSensitiveByOtherName(this.workspaceRoot, checked.fullPath, st, askedAt)) return '';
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
    state: IndexState,
    query: string,
    limit: number,
    judgmentPort: JudgmentPort | undefined,
    signal: AbortSignal | undefined,
  ): Promise<Omit<CodeIndexSearchResult, 'reason'>> {
    this.expectOpen(signal);
    const { byWords, files } = await this.ask(state, { words: wordsToFind(query), most: judgmentPort ? limit * 5 : limit });
    this.expectOpen(signal);
    const entries: Array<{ readonly piece: PieceRow; readonly text: string; score: number }> = [];
    const askedAt = performance.now();
    for (const { piece, score } of byWords) {
      const text = await this.textOf(piece, askedAt, true) ?? `${piece.path}:${piece.symbol}`;
      this.expectOpen(signal);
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
          this.expectOpen(signal);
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
          this.expectOpen(signal);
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
function bestOf({ byWords, byVector = [] }: IndexAnswer, limit: number, knowsMeaning: boolean): readonly FoundPiece[] {
  const best = new Map<number, FoundPiece>();
  const add = (found: FoundPiece | undefined): void => {
    const known = found && best.get(found.piece.rowid);
    if (found && (known ? known.score < found.score : best.size < limit)) best.set(found.piece.rowid, found);
  };
  if (knowsMeaning) {
    for (let i = 0; i < limit; i += 1) {
      add(byWords[i]);
      add(byVector[i]);
    }
  } else {
    byWords.forEach(add);
    const least = Math.min(1, ...byWords.map(({ score }) => score));
    for (const { piece, score } of byVector) add({ piece, score: Math.min(score, least) });
  }
  return [...best.values()].sort((a, b) => b.score - a.score);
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
      this.keepCurrent(() => this.store.buildFull());
    }
  }

  /** Only an index that has been built once is kept current. */
  private keepCurrent(bringUpToDate: () => Promise<unknown>): void {
    if (!this.store.isKeepCurrent()) return;
    void this.store.hasCompletedBuild().then((isBuilt) => (isBuilt ? bringUpToDate() : undefined)).catch(() => {});
  }

  notifyToolWrite(toolInput: unknown): void {
    if (!this.store.isKeepCurrent()) return;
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
        this.keepCurrent(() => this.store.refresh(p));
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
      const { status, summary } = await getCodebaseStatusForContext(storeOrResolver, ctx);
      return { ok: true, output: JSON.stringify(status, null, 2), summary };
    },
  };

  const buildTool: CoreToolDefinition<Record<string, never>> = {
    name: 'codebase_build',
    riskClass: 'write',
    description: 'Build or incrementally refresh the workspace semantic code index (reads only what has changed; leaves out what is ignored, as grep does, and node_modules, without a Git repository also dist, target and the like; a build that was stopped goes on from there).',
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
    description: 'Search the workspace semantic code index by meaning and by the words in the code. `files` names those with all the words in their path, also when they hold no text. Plain import lines are left out: find those with `grep`.',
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
