import { closeSync, fstatSync, readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { Database } from 'bun:sqlite';
import { z } from 'zod';
import { firstChars } from '@goodvibes/contracts';
import type { JudgmentPort } from '@goodvibes/judgment';
import { openInPlace } from '@goodvibes/sandbox';
import { placeBehindLinks } from '../symlink-paths.ts';
import { contentAt } from '../file-content.ts';
import { readableFileText } from '../file-text.ts';
import { IGNORE_LISTS } from '../ignored-files.ts';
import type { CoreToolDefinition } from '../index.ts';
import { resolveWorkspaceRoots } from '../multi-workspace.ts';
import { isSensitiveByOtherName, isSensitiveWorkspaceFilePath } from '../sensitive-files.ts';
import {
  breakText,
  EmbeddingProviderRegistry,
  embeddingSpaceKey,
  HASHED_EMBEDDING_PROVIDER,
  SHORT_BREAK_MS,
  type EmbeddingBreak,
} from './embeddings.ts';
import { resolveSafeNonSymlinkFile } from './safe-file-resolve.ts';
import { WHOLE_FILE_BYTES } from './file-chunks.ts';
import { askedAbout, hitOf, inDecidedOrder, MAX_EMBED_QUERY_CHARS, type FoundText } from './search-hits.ts';
import { buildIndex, errorText, identityOf, indexFiles, someFiles, vectorsOfProvider, type CodeIndexBuildReport, type SingleFileResult, type VectorSource } from './index-build.ts';
import { askIndex, countsOf, stateOf, wordsToFind, type FoundFiles, type FoundPiece, type IndexAnswer, type IndexQuestion, type IndexState, type PieceRow } from './index-search.ts';
import type { OpenedIndex } from './index-build-worker-entry.ts';
import { CODE_INDEX_SCHEMA_VERSION, IndexTables } from './index-tables.ts';
import { askIndexInThread, buildInThread, countsInThread, IndexLostError, indexFilesInThread, openIndexInThread, stateInThread } from './index-thread.ts';
import { encodeEmbeddingBlob, type VectorBackend } from './sqlite-vec-loader.ts';
import {
  buildCodebaseForContext,
  getCodebaseStatusForContext,
  runCodebaseSearchForContext,
} from './multi-root.ts';

/**
 * Code index in SQLite: finds pieces of the files of a project by their meaning (`sqlite-vec` `vec0`, or without it vectors
 * compared here) and by the words in them, and every file by its name.
 */

export { CODE_INDEX_SCHEMA_VERSION };
export type { CodeIndexBuildReport, CodeIndexSkipReport } from './index-build.ts';
export const DEFAULT_REINDEX_DEBOUNCE_MS = 300;
const STALE_MTIME_TOLERANCE_MS = 1;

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
  /** Why it finds less than it could, or in a worse order. */
  readonly reason?: string | undefined;
}

export interface FoundCode extends Omit<CodeIndexSearchResult, 'hits'> {
  /** The best first. */
  readonly pieces: readonly FoundText[];
  /** Words tell less about what fits than meanings do, so a decision model is asked too. */
  readonly byWordsOnly: boolean;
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

interface HowToTakeFiles {
  readonly forceReembed?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
  /** A search waits for them, so it fails when the embedding provider wants a long break. */
  readonly isAwaited?: boolean | undefined;
}

/** What is there of a file now: what the index has of it, something else, so much else that only a build reads it, or nothing. */
type Stand = 'same' | 'changed' | 'changed and large' | 'gone';

/** What the index finds, as far as it is still there. */
interface CurrentAnswer {
  readonly found: IndexAnswer;
  readonly pieces: readonly (FoundPiece & { readonly isChanged: boolean })[];
  readonly files: FoundFiles;
  /** What of it has changed since the index was made, in a sentence. */
  readonly told: string | undefined;
}

interface Build {
  readonly done: Promise<CodeIndexBuildReport>;
  readonly stop: AbortController;
  /** Ends what is done and begins from the start: for another model, or when the index was made anew. */
  again: AbortController;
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
  /** What stands in its file can't be read any more. Another one takes its place when it is opened. */
  private isDamaged = false;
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
  /** Whether what a tool writes is taken in at once. Until the index is open it is only known when somebody has chosen it here. */
  private keepsCurrent: boolean | undefined;

  constructor(opts: CodeIndexStoreOptions) {
    this.workspaceRoot = resolve(opts.workspaceRoot);
    this.dbPath = opts.dbPath === ':memory:' ? ':memory:' : resolve(opts.dbPath);
    this.embeddings = opts.embeddings ?? new EmbeddingProviderRegistry(HASHED_EMBEDDING_PROVIDER);
    this.keepsCurrent = opts.keepCurrent;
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
    const { isDamaged } = this;
    // What a build has written until now goes with the damaged index.
    if (isDamaged) this.build?.again.abort();
    let opened: OpenedIndex;
    try {
      opened = await this.openInThread(isDamaged);
    } catch (err) {
      this.opening = undefined;
      throw err;
    }
    this.isDamaged = false;
    this.keepsCurrent ??= opened.isKeptCurrent;
    if (opened.isOutdated && !this.isClosed) void this.takePart().catch(() => {});
  }

  /** What was chosen here is also kept when the index is made anew. */
  private openInThread(isDamaged: boolean): Promise<OpenedIndex> {
    const { dbPath, workspaceRoot: folder, keepsCurrent: keepCurrent } = this;
    return openIndexInThread({ dbPath, dims: this.embeddings.getActive().dimensions, isDamaged, folder, keepCurrent });
  }

  /**
   * After a problem the index is opened again before the next question. When it was deleted or is damaged, that makes another
   * one, and `work` is done once more with it.
   */
  private async withIndex<T>(work: () => Promise<T>): Promise<T> {
    for (let isAgain = false; ; isAgain = true) {
      await this.open();
      const { opening } = this;
      try {
        return await work();
      } catch (err) {
        const loss = err instanceof IndexLostError ? err.loss : undefined;
        // Another question may have had it opened again meanwhile.
        const isOpen = this.opening === opening;
        if (isOpen) {
          this.opening = undefined;
          this.isDamaged = loss === 'damaged';
        }
        if (isAgain || (isOpen && !loss)) throw err;
      }
    }
  }

  private async state(): Promise<IndexState> {
    return this.memory ? stateOf(this.memory.db) : stateInThread(this.dbPath);
  }

  private async ask(state: IndexState, question: IndexQuestion): Promise<IndexAnswer> {
    return this.memory ? askIndex(this.memory.db, question) : askIndexInThread(this.dbPath, state, question);
  }

  /** Kept in the index, so that it holds after a restart too. When it can't be kept there, it stays as it was. */
  async setKeepCurrent(enabled: boolean): Promise<void> {
    const before = this.keepsCurrent;
    this.keepsCurrent = enabled;
    try {
      if (!this.memory) await this.withIndex(() => this.openInThread(false));
    } catch (err) {
      this.keepsCurrent = before;
      throw err;
    }
  }

  async isKeptCurrent(): Promise<boolean> {
    await this.open();
    return this.keepsCurrent ?? false;
  }

  /** True once `buildFull()` has completed at least once (or for pre-existing populated DBs). */
  async hasCompletedBuild(): Promise<boolean> {
    const { isBuilt, piecesAtMost } = await this.withIndex(() => this.state());
    return isBuilt || piecesAtMost > 0;
  }

  close(): void {
    this.isClosed = true;
    this.single.abort();
    this.build?.stop.abort();
    this.memory?.db.close();
  }

  async status(): Promise<CodeIndexStatus> {
    const { state, chunks, files } = await this.withIndex(async () => {
      const now = await this.state();
      return { state: now, ...(this.memory ? countsOf(this.memory.db) : await countsInThread(this.dbPath, now)) };
    });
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
      keepCurrent: this.keepsCurrent ?? false,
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
  async indexSingleFile(relPathRaw: string, options?: HowToTakeFiles): Promise<'indexed' | 'unchanged' | 'removed' | 'skipped'> {
    const [done] = await this.takeFiles([relPathRaw], options);
    if (!done) return 'skipped';
    if (done.outcome === 'changed') throw new CodeSourceChangedError(done.path);
    return done.outcome;
  }

  /** Without a result while a build runs, which takes them in. */
  private takeFiles(paths: readonly string[], options: HowToTakeFiles | undefined): Promise<readonly SingleFileResult[]> {
    const run = this.singles.then(() => this.takeFilesNow(paths, options));
    this.singles = run.catch(() => undefined);
    return run;
  }

  private async takeFilesNow(paths: readonly string[], options: HowToTakeFiles | undefined): Promise<readonly SingleFileResult[]> {
    const isAnew = options?.forceReembed === true;
    const results = await this.withIndex(async () => {
      if (this.build) return [];
      const stop = this.single = new AbortController();
      const signal = AbortSignal.any([stop.signal, ...(options?.signal ? [options.signal] : [])]);
      const work = { workspaceRoot: this.workspaceRoot, dbPath: this.dbPath, vectors: this.chosenVectors(signal, stop, options?.isAwaited ? 'no break' : undefined), signal };
      return this.memory
        ? indexFiles({ ...work, tables: this.memory.tables }, paths, isAnew)
        : indexFilesInThread(work, paths, isAnew);
    });
    if (this.isClosed) return [];
    for (const { lacks } of results) this.lacks ??= lacks;
    return results;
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
    const build: Build = { done: promise, stop: new AbortController(), again: new AbortController(), callers: 0, files: 0, listeners: new Set() };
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
        const again = build.again = new AbortController();
        const signal = AbortSignal.any([build.stop.signal, again.signal]);
        const work = { workspaceRoot: this.workspaceRoot, dbPath: this.dbPath, vectors: this.chosenVectors(signal, again, say), signal };
        const report = await this.withIndex(async () => (this.memory ? buildIndex({ ...work, tables: this.memory.tables }, said) : buildInThread(work, said)));
        sent.push(...(report.sent ?? []));
        if (again.signal.aborted && !build.stop.signal.aborted) continue;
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
   * wanted a break. An index holds only vectors of one model, so for another one `otherModel` ends what is done. With `no break`
   * it fails when the provider wants a long one.
   */
  private chosenVectors(signal: AbortSignal, otherModel: AbortController, onBreak: (() => void) | 'no break' = () => undefined): VectorSource {
    const vectors = vectorsOfProvider(this.embeddings.getActive(), signal);
    return {
      ...vectors,
      vectorsOf: async (texts, dims) => {
        for (;;) {
          const { inUse } = this.embeddings;
          const asked = vectorsOfProvider(this.embeddings.getActive(), AbortSignal.any([signal, inUse]), onBreak === 'no break' ? undefined : (pause) => {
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
   * Honors provider-space mismatch honesty: if stored `embedding_space !== activeSpace`, only words are searched, and a
   * decision model puts the hits in order. Hits that a word or the built-in provider (`hashed`) found are labelled `'lexical'`.
   */
  async search(
    query: string,
    options?: {
      readonly limit?: number | undefined;
      readonly judgmentPort?: JudgmentPort | undefined;
      readonly signal?: AbortSignal | undefined;
    },
  ): Promise<CodeIndexSearchResult> {
    const rawLimit = options?.limit;
    const normalizedLimit = typeof rawLimit === 'number' && Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 10;
    const limit = Math.max(1, Math.min(50, normalizedLimit));
    const { pieces: found, byWordsOnly, retrieval, files, reason } = await this.find(query, limit, options?.judgmentPort !== undefined, options?.signal);
    const { pieces, problem } = await inDecidedOrder(byWordsOnly ? options?.judgmentPort : undefined, query, found, limit, options?.signal);
    this.expectOpen(options?.signal);
    const reasons = [reason, problem].filter((one) => one !== undefined);
    return {
      hits: pieces.slice(0, limit).map((one) => hitOf(one, query)),
      retrieval,
      ...(files ? { files } : {}),
      ...(reasons.length > 0 ? { reason: reasons.join(' ') } : {}),
    };
  }

  /** The best pieces before a decision model puts them in order. `forModel`: with some more than `limit` for it to choose from. */
  async find(query: string, limit: number, forModel: boolean, signal: AbortSignal | undefined): Promise<FoundCode> {
    return this.withIndex(() => this.findNow(query, limit, forModel, signal));
  }

  private async findNow(query: string, limit: number, forModel: boolean, signal: AbortSignal | undefined): Promise<FoundCode> {
    const state = await this.state();
    const provider = this.embeddings.getActive();
    const activeSpace = embeddingSpaceKey(provider);
    const byWordsOnly = (): ReturnType<CodeIndexStore['searchLexical']> => this.searchLexical(state, query, forModel ? Math.max(limit, askedAbout(limit)) : limit, signal);
    const result = ({ files, reason: told, ...found }: FoundCode, reason?: string): FoundCode => {
      const reasons = [reason, told, this.whatIsMissing(state)].filter((one) => one !== undefined);
      return {
        ...found,
        ...(files && files.total > 0 ? { files } : {}),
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
      [queryVec] = await provider.embedBatch([boundedQuery], signal);
    } catch (err) {
      problem = errorText(err);
    }
    this.expectOpen(signal);
    if (problem !== undefined) {
      return result(await byWordsOnly(), `Only the words were searched, because the embedding provider failed: ${problem}.`);
    }

    const knowsMeaning = provider.semanticRetrievalAvailable;
    const { found, pieces: best, files, told } = await this.askForNow(state, {
      words: wordsToFind(query),
      ...(queryVec ? { vector: { bytes: encodeEmbeddingBlob(queryVec, state.dims), space: activeSpace } } : {}),
      most: limit,
    }, { best: (all) => bestOf(all, limit, knowsMeaning), makesVectors: true, signal });
    // A build for another model may have begun meanwhile.
    if (embeddingSpaceKey(this.embeddings.getActive()) !== activeSpace || (queryVec && !found.byVector)) {
      return result(await byWordsOnly(), 'Embedding space or index dimensions changed during search; degraded to lexical search.');
    }
    const byMeaning = new Set(knowsMeaning ? found.byVector?.map(({ piece }) => piece.rowid) : []);
    const pieces: FoundText[] = [];
    const askedAt = performance.now();
    for (const { piece, score, isChanged } of best) {
      const text = await this.textOf(piece, askedAt, isChanged);
      this.expectOpen();
      pieces.push({ piece, text, score, retrieval: byMeaning.has(piece.rowid) ? 'semantic' : 'lexical' });
    }
    return result({ pieces, byWordsOnly: false, retrieval: knowsMeaning ? 'semantic' : 'lexical', files, reason: told });
  }

  /** `piece`: what the index has of it. Without, only whether it is there is looked at. */
  private standOf(path: string, piece: PieceRow | undefined): Stand {
    const checked = resolveSafeNonSymlinkFile(this.workspaceRoot, path);
    if (checked.kind !== 'ok') return 'gone';
    const { stat } = checked;
    if (!piece || identityOf(stat) === piece.identity || (!piece.identity && Math.abs(Math.floor(stat.mtimeMs) - piece.mtime) <= STALE_MTIME_TOLERANCE_MS)) return 'same';
    return stat.size > WHOLE_FILE_BYTES ? 'changed and large' : 'changed';
  }

  /**
   * Asks the index, and again after the files in the answer that have changed since it was made were read anew: what is found is
   * where it is now. Each file is read once at most. `best`: what is taken of an answer. `makesVectors`: the embedding provider
   * works, without which only files that are gone can be put right.
   */
  private async askForNow(
    state: IndexState,
    question: IndexQuestion,
    { best, makesVectors, signal }: { readonly best: (found: IndexAnswer) => readonly FoundPiece[]; readonly makesVectors: boolean; readonly signal: AbortSignal | undefined },
  ): Promise<CurrentAnswer> {
    const tried = new Set<string>();
    /** Only the time of their last change is another one. */
    const same = new Set<string>();
    let problem: string | undefined;
    for (;;) {
      const found = await this.ask(state, question);
      this.expectOpen(signal);
      const pieces = best(found);
      const stands = new Map<string, Stand>(found.files.paths.map((path) => [path, this.standOf(path, undefined)]));
      for (const { piece } of new Map(pieces.map((one) => [one.piece.path, one])).values()) {
        stands.set(piece.path, same.has(piece.path) ? 'same' : this.standOf(piece.path, piece));
      }
      const wrong = [...stands].filter(([path, stand]) => !tried.has(path) && (stand === 'gone' || (stand === 'changed' && makesVectors))).map(([path]) => path);
      if (wrong.length > 0) {
        for (const path of wrong) tried.add(path);
        try {
          for (const { outcome, path } of await this.takeFiles(wrong, { signal, isAwaited: true })) {
            if (outcome === 'unchanged') same.add(path);
            if (outcome !== 'changed' && outcome !== 'skipped') this.behind.delete(path);
          }
        } catch (err) {
          problem = errorText(err);
        }
        this.expectOpen(signal);
        continue;
      }
      const isThere = (path: string): boolean => stands.get(path) !== 'gone';
      const there = pieces.filter(({ piece }) => isThere(piece.path)).map((one) => ({ ...one, isChanged: stands.get(one.piece.path) !== 'same' }));
      const paths = found.files.paths.filter(isThere);
      const left = new Set(there.filter(({ isChanged }) => isChanged).map(({ piece }) => piece.path));
      return {
        found,
        pieces: there,
        files: { total: found.files.total - (found.files.paths.length - paths.length), paths },
        told: changesText([...tried].filter((path) => !same.has(path) && !left.has(path)).length, left.size, problem),
      };
    }
  }

  private expectOpen(signal?: AbortSignal): void {
    if (signal?.aborted) throw new Error('Code index search aborted.');
    if (this.isClosed) throw new Error('CodeIndexStore was closed during search.');
  }

  /** What stands in a piece. Nothing when its file has changed since it was read, as its lines may be other ones now. */
  private async textOf(piece: PieceRow, askedAt: number, isChanged: boolean): Promise<string | undefined> {
    if (isSensitiveWorkspaceFilePath(piece.path)) {
      return '';
    }
    if (isChanged) return undefined;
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
      if (piece.start_byte !== null && piece.end_byte !== null) {
        // Its place in a large file is known in bytes.
        return readableFileText(await contentAt(fd)(piece.start_byte, piece.end_byte - piece.start_byte));
      }
      if (st.size > WHOLE_FILE_BYTES) return undefined;
      return readableFileText(readFileSync(fd)).split('\n').slice(Math.max(0, piece.start_line - 1), piece.end_line).join('\n');
    } catch {
      return undefined;
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* ignore */ }
      }
    }
  }

  private async searchLexical(state: IndexState, query: string, most: number, signal: AbortSignal | undefined): Promise<FoundCode> {
    this.expectOpen(signal);
    const { pieces: best, files, told } = await this.askForNow(state, { words: wordsToFind(query), most }, { best: ({ byWords }) => byWords, makesVectors: false, signal });
    const pieces: FoundText[] = [];
    const askedAt = performance.now();
    for (const { piece, score, isChanged } of best) {
      const text = await this.textOf(piece, askedAt, isChanged);
      this.expectOpen(signal);
      pieces.push({ piece, text, score, retrieval: 'lexical' });
    }
    return { pieces, byWordsOnly: true, retrieval: 'lexical', files, reason: told };
  }
}

/** `readAnew`: so many files were. `left`: so many are found as they were before. */
function changesText(readAnew: number, left: number, problem: string | undefined): string | undefined {
  const told: string[] = [];
  const some = (count: number): string => `${count} of the files found`;
  if (readAnew > 0) {
    told.push(`${some(readAnew)} had changed or ${readAnew === 1 ? 'was' : 'were'} gone since the index was made, and ${readAnew === 1 ? 'was' : 'were'} looked at again. Others may have changed too: \`codebase_build\` looks at all of them.`);
  }
  if (left > 0) {
    told.push(`${some(left)} ${left === 1 ? 'has' : 'have'} changed since the index read ${left === 1 ? 'it' : 'them'}. What was found there may be on other lines now, so its text is left out${problem ? `: ${problem}` : ''}. \`codebase_build\` reads ${left === 1 ? 'it' : 'them'} again.`);
  }
  return told.length > 0 ? told.join(' ') : undefined;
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
    const { store } = this;
    const bring = async (): Promise<void> => {
      if (await store.isKeptCurrent() && await store.hasCompletedBuild()) await bringUpToDate();
    };
    void bring().catch(() => {});
  }

  notifyToolWrite(toolInput: unknown): void {
    const { workspaceRoot } = this.store;
    // The index has a file only under its own path, which one that goes through a link stands for.
    const paths = extractReindexPaths(toolInput).map((path) => placeBehindLinks({ workspaceRoot }, path) ?? path);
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
    description: 'Search the workspace semantic code index by meaning and by the words in the code. `files` names those with all the words in their path, also when they hold no text. What was written since the last `codebase_build` can be missing, unless `codebase_keep_current` is on. Plain import lines are left out: find those with `grep`.',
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
    description: 'Enable or disable automatic incremental semantic code re-indexing on file writes/edits, for every folder of the project. It stays so until it is changed.',
    inputSchema: z.object({ enabled: z.boolean() }),
    describeActivity: (input) => ({ label: `Setting codebase keep-current=${input.enabled}` }),
    async execute({ enabled }, ctx) {
      const roots = typeof storeOrResolver === 'function' ? resolveWorkspaceRoots(ctx).allRoots : [ctx.workspaceRoot];
      await Promise.all(roots.map((root) => resolveStore(root).setKeepCurrent(enabled)));
      return { ok: true, output: JSON.stringify({ keepCurrent: enabled, ...(roots.length > 1 ? { roots } : {}) }) };
    },
  };

  return [
    statusTool as CoreToolDefinition,
    buildTool as CoreToolDefinition,
    searchTool as CoreToolDefinition,
    keepCurrentTool as CoreToolDefinition,
  ];
}
