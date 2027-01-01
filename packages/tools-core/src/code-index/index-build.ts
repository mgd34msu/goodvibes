/**
 * Brings a code index up to date with the files of its project. It reads and writes much, so it is done in a thread, except
 * for an index that is only kept in memory.
 */
import { closeSync, fstatSync, type Stats } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { firstChars } from '@goodvibes/contracts';
import {
  assertLeadsWhereAdded,
  freeSpaceIn,
  isDiskFull,
  openFolder,
  openInPlace,
  Pace,
  realPath,
  resolvePathThroughSymlinks,
  sizeText,
  TO_READ,
  withSlashes,
} from '@goodvibes/sandbox';
import { ALL_OF_PROJECT, isGoneError, pathPattern, walkFiles, type LeftOut } from '../file-walk.ts';
import { Ignored, isFileIgnored } from '../ignored-files.ts';
import { isSensitiveByOtherName, isSensitiveWorkspaceFilePath } from '../sensitive-files.ts';
import { chunkedRevision, type CodeChunkDraft } from './chunking.ts';
import { embeddingSpaceKey, HASHED_EMBEDDING_PROVIDER, type EmbeddingBreak, type EmbeddingProvider } from './embeddings.ts';
import { escapesRelativePath, resolveRelativeWithinWorkspaceRoots, resolveSafeNonSymlinkFile } from './safe-file-resolve.ts';
import { readFileToCut, type CutFile } from './file-chunks.ts';
import { PIECES_AT_ONCE, type IndexTables, type KnownFile } from './index-tables.ts';
import { encodeEmbeddingBlob, type VectorBackend } from './sqlite-vec-loader.ts';

const EMBED_BATCH_SIZE = 64;
const EMBED_BATCH_MAX_BYTES = 128 * 1024;
/** After so many files in a row that the provider makes no vectors for, it is asked whether it makes any. */
const FAILURES_IN_A_ROW = 5;
/** So much stays free on the disk of the index. */
const LEFT_FREE_BYTES = 250_000_000;
const ROOM_KNOWN_MS = 1_000;
/** Some file systems tell the time of a change only to two seconds: a file could change again and look the same. */
const UNSURE_MS = 2_000;
const MAX_PROBLEM_CHARS = 300;

/** Whether a path leads into the folder of Git or of GoodVibes. */
const isInOwnFolder = (path: string): boolean => path.split('/').some((name) => ALL_OF_PROJECT.never.includes(name));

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
  /** Of how many files the text was sent to the embedding provider, which can cost money. The built-in one gets nothing sent. */
  readonly sent?: readonly { readonly files: number; readonly to: string }[] | undefined;
  readonly skipped: CodeIndexSkipReport;
  readonly durationMs: number;
  readonly aborted: boolean;
  /** What the index still lacks, and why. */
  readonly lacks?: string | undefined;
}

/** What makes the vectors: a provider, or for a thread the messages to it. */
export interface VectorSource {
  /** Which model it is, see `embeddingSpaceKey`. */
  readonly space: string;
  readonly dimensions: number;
  /** Who the texts are sent to. The built-in provider gets nothing sent. */
  readonly sentTo?: string | undefined;
  /** As the index keeps them, each with so many numbers. */
  readonly vectorsOf: (texts: readonly string[], dims: number) => Promise<readonly Uint8Array[]>;
}

/** `onBreak`: see `EmbeddingProvider`. */
export function vectorsOfProvider(provider: EmbeddingProvider, signal: AbortSignal, onBreak?: (pause: EmbeddingBreak | undefined) => void): VectorSource {
  return {
    space: embeddingSpaceKey(provider),
    dimensions: provider.dimensions,
    sentTo: provider === HASHED_EMBEDDING_PROVIDER ? undefined : `${provider.id} (${provider.model})`,
    vectorsOf: async (texts, dims) => {
      const vectors = await provider.embedBatch(texts, signal, onBreak);
      if (vectors.length !== texts.length) throw new Error(`it gave ${vectors.length} vectors for ${texts.length} texts`);
      return vectors.map((vector) => encodeEmbeddingBlob(vector, dims));
    },
  };
}

/** What an index is brought up to date with. */
export interface IndexWork {
  readonly workspaceRoot: string;
  readonly dbPath: string;
  readonly tables: IndexTables;
  readonly vectors: VectorSource;
  /** Ends it. What is done stays, and the next build goes on there. */
  readonly signal: AbortSignal;
}

export interface SingleFileResult {
  /** `changed`: while its vectors were made, so nothing was written. */
  readonly outcome: 'indexed' | 'unchanged' | 'removed' | 'skipped' | 'changed';
  readonly path: string;
  /** What the index lacks now, when it lacked nothing before. */
  readonly lacks?: string | undefined;
}

/** Takes in what has changed in the whole project. `said` is told of each file, how many it has looked at. */
export const buildIndex = (work: IndexWork, said: (files: number) => void): Promise<CodeIndexBuildReport> =>
  new IndexUpdate(work, { mayChange: true }).build(said);

/** Takes in these files, one after the other. `isAnew`: makes their vectors again though they haven't changed. */
export async function indexFiles(work: IndexWork, paths: readonly string[], isAnew: boolean): Promise<readonly SingleFileResult[]> {
  const update = new IndexUpdate(work, { isAnew });
  const results: SingleFileResult[] = [];
  for (const path of paths) results.push(await update.single(path));
  return results;
}

export const errorText = (err: unknown): string => firstChars(err instanceof Error ? err.message : String(err), MAX_PROBLEM_CHARS).replace(/\.$/, '');

export const someFiles = (count: number): string => (count === 1 ? '1 file is' : `${count} files are`);

/** A file for which this is the same hasn't changed. The number of its disk is no part of it: that changes with each start of the computer. */
export const identityOf = ({ ino, size, mtimeMs, ctimeMs }: Stats): string => `${ino}:${size}:${mtimeMs}:${ctimeMs}`;

interface ProjectFile {
  readonly path: string;
  /** Opens it, each time from its beginning on. */
  readonly open: () => number;
}

/** What came of a file. */
type Outcome = 'indexed' | 'unchanged' | 'empty' | 'no text' | 'unreadable' | 'gone' | 'changed' | 'no room' | 'not embedded' | 'over';

/** The files that a build has come across. */
interface SeenFiles {
  readonly ids: Set<number>;
  /** Those that couldn't be taken over from an earlier version. What it knows of them stays. */
  readonly former: Set<string>;
}

interface HowToTake {
  readonly isAnew?: boolean;
  /** Also takes a file that changes meanwhile, such as a log that is always written to. The next build reads it again. */
  readonly mayChange?: boolean;
}

class IndexUpdate {
  private readonly began = performance.now();
  private readonly pace = new Pace();
  private roomSeenAt = -Infinity;
  private sentFiles = 0;

  constructor(private readonly work: IndexWork, private readonly how: HowToTake) {}

  private isOver(): boolean {
    return this.work.signal.aborted;
  }

  /** Lets everything else have its turn, also the message that this is to end. */
  private async rest(): Promise<void> {
    if (this.pace.isDue()) await this.pace.rest();
  }

  private freeSpace(): number {
    const { dbPath } = this.work;
    return dbPath === ':memory:' ? Infinity : freeSpaceIn(dirname(dbPath)) ?? Infinity;
  }

  /** While there is enough room it asks the disk once a second: with thousands of files the answer takes longer than reading them. */
  private isDiskNearlyFull(): boolean {
    const now = performance.now();
    if (now - this.roomSeenAt < ROOM_KNOWN_MS) return false;
    if (this.freeSpace() < LEFT_FREE_BYTES) return true;
    this.roomSeenAt = now;
    return false;
  }

  private noRoomFor(files: number): string {
    return `${someFiles(files)} missing in the index, or out of date there, because its disk is nearly full: ${sizeText(this.freeSpace())} are free, and the index leaves ${sizeText(LEFT_FREE_BYTES)} for everything else. \`codebase_build\` goes on when there is more room.`;
  }

  private setLacks(lacks: string | undefined): void {
    try {
      this.work.tables.change({ kind: 'marks', marks: { lacks } });
    } catch (err) {
      // It is said as long as the service runs, and the next build finds out again.
      if (!isDiskFull(err)) throw err;
    }
  }

  /** Empties the index for vectors of another model, or says of which one those are that come. */
  private takeModel(isEmptied: boolean): void {
    const { tables, vectors } = this.work;
    if (isEmptied) tables.change({ kind: 'reset', dims: vectors.dimensions });
    if (tables.meta('embedding_space') !== vectors.space) tables.change({ kind: 'marks', marks: { embedding_space: vectors.space } });
  }

  /** What the file system says now of a file that is in its place, with no link on the way. */
  private identityNow(path: string): string | undefined {
    const checked = resolveSafeNonSymlinkFile(this.work.workspaceRoot, path);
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
  private async takeFile(file: ProjectFile, known: KnownFile | undefined): Promise<Outcome> {
    const { tables } = this.work;
    const { isAnew } = this.how;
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
    const isSecret = await isSensitiveByOtherName(this.work.workspaceRoot, join(this.work.workspaceRoot, path), stat, this.began);
    if (!isAnew && known?.isWhole && known.identity === identity && !(isSecret && known.isText)) return known.isText ? 'unchanged' : 'no text';
    const settled = Date.now() - Math.max(stat.mtimeMs, stat.ctimeMs) < UNSURE_MS ? '' : identity;
    if (!known && this.isDiskNearlyFull()) return 'no room';

    let cut: CutFile | undefined;
    try {
      cut = isSecret ? undefined : await readFileToCut({ path, sizeBytes: stat.size, open: file.open }, this.pace);
    } catch {
      return 'unreadable';
    }
    if (this.isOver()) return 'over';
    if (!cut) {
      if (!(await this.dropPieces(path))) return 'over';
      tables.change({ kind: 'file', path, state: { identity: settled, revision: '', chunks: 0, isText: false, isWhole: true } });
      return 'no text';
    }
    const revision = chunkedRevision(path, cut.hash);
    if (!isAnew && known?.isWhole && known.isText && known.revision === revision) {
      try {
        tables.change({ kind: 'file', path, state: { ...known, identity: settled } });
      } catch (err) {
        // Then it is only read again the next time.
        if (!isDiskFull(err)) throw err;
      }
      return 'unchanged';
    }
    if (!isAnew && !known && await this.takeOverPieces(path, cut, revision, settled)) return this.isOver() ? 'over' : 'unchanged';
    return this.writePieces(path, cut, { identity, settled, revision, mtime: Math.floor(stat.mtimeMs) }, known);
  }

  /** An index of an earlier version has the pieces of the file with their vectors, which can cost money. They only lack their words. */
  private async takeOverPieces(path: string, cut: CutFile, revision: string, settled: string): Promise<boolean> {
    const { tables } = this.work;
    const former = tables.piecesOf(path, revision);
    if (former === 0) return false;
    const pieces: CodeChunkDraft[] = [];
    for await (const some of cut.pieces()) pieces.push(...some);
    if (pieces.length !== former || !tables.holds(pieces)) return false;
    for (let from = 0; from < pieces.length && !this.isOver(); from += EMBED_BATCH_SIZE) {
      tables.change({ kind: 'words', pieces: pieces.slice(from, from + EMBED_BATCH_SIZE) });
      await this.rest();
    }
    if (!this.isOver()) tables.change({ kind: 'file', path, state: { identity: settled, revision, chunks: former, isText: true, isWhole: true } });
    return true;
  }

  /**
   * Puts the pieces of a file in the place of those it had. A small file changes in one step. A large one takes many, and
   * when they end in the middle, the next build goes on there.
   */
  private async writePieces(
    path: string,
    cut: CutFile,
    { identity, settled, revision, mtime }: { readonly identity: string; readonly settled: string; readonly revision: string; readonly mtime: number },
    known: KnownFile | undefined,
  ): Promise<Outcome> {
    const { tables, vectors } = this.work;
    let done = !this.how.isAnew && known && !known.isWhole && known.revision === revision ? known.chunks : 0;
    let isBegun = done > 0;
    let isChanged = false;
    let isSent = false;
    let [batch, bytes]: [CodeChunkDraft[], number] = [[], 0];

    const write = async (isLast: boolean): Promise<Outcome | undefined> => {
      if (this.isOver()) return 'over';
      const pieces = batch;
      [batch, bytes] = [[], 0];
      // Before the vectors, which can cost money.
      if (this.isDiskNearlyFull()) return 'no room';
      if (!isSent && vectors.sentTo !== undefined && pieces.length > 0) {
        isSent = true;
        this.sentFiles += 1;
      }
      const made = await this.vectorsOf(pieces);
      if (this.isOver()) return 'over';
      const now = this.identityNow(path);
      if (now === undefined) return 'gone';
      if (now !== identity) {
        if (!this.how.mayChange) return 'changed';
        isChanged = true;
      }
      const isInstead = !isBegun && isLast && tables.piecesOf(path) <= PIECES_AT_ONCE;
      if (!isBegun && !isInstead && !(await this.dropPieces(path))) return 'over';
      tables.change({
        kind: 'pieces',
        path,
        state: { identity: isLast && !isChanged ? settled : '', revision, chunks: done + pieces.length, isText: true, isWhole: isLast },
        mtime,
        pieces,
        vectors: made,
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
      if (this.isOver()) return 'over';
    }
    return await write(true) ?? (count > 0 ? 'indexed' : 'empty');
  }

  private async vectorsOf(pieces: readonly CodeChunkDraft[]): Promise<readonly Uint8Array[]> {
    if (pieces.length === 0) return [];
    const { tables, vectors } = this.work;
    await this.rest();
    try {
      return await vectors.vectorsOf(pieces.map(({ embedText }) => embedText), tables.dims);
    } catch (err) {
      if (this.isOver()) return [];
      throw new EmbeddingFailedError(errorText(err), { cause: err });
    } finally {
      await this.rest();
    }
  }

  /** Whether the provider makes any at all. */
  private async makesVectors(): Promise<boolean> {
    const { tables, vectors } = this.work;
    try {
      return (await vectors.vectorsOf(['text'], tables.dims)).length === 1;
    } catch {
      return false;
    }
  }

  /** Deletes the pieces of a file, some at a time. False when this is over. */
  private async dropPieces(path: string): Promise<boolean> {
    const { tables } = this.work;
    if (this.isOver()) return false;
    if (tables.file(path) === undefined && tables.piecesOf(path) === 0) return true;
    while (!tables.change({ kind: 'drop', path })) {
      await this.rest();
      if (this.isOver()) return false;
    }
    return true;
  }

  private async forgetFile(path: string): Promise<void> {
    if (await this.dropPieces(path)) this.work.tables.change({ kind: 'forget', path });
  }

  async single(relPathRaw: string): Promise<SingleFileResult> {
    const { workspaceRoot, tables, vectors } = this.work;
    const result = (outcome: SingleFileResult['outcome'], lacks?: string): SingleFileResult => ({ outcome, path: relPathRaw, ...(lacks === undefined ? {} : { lacks }) });
    if (this.isOver() || !relPathRaw || relPathRaw.includes('\0')) return result('skipped');
    const absRoot = resolve(workspaceRoot);
    let rootReal: string;
    try {
      rootReal = realPath(absRoot);
    } catch {
      return result('skipped');
    }
    const relCandidate = resolveRelativeWithinWorkspaceRoots(absRoot, rootReal, relPathRaw);
    if (!relCandidate) return result('skipped');
    const hasParentTraversal = relCandidate.split('/').includes('..');
    const lexRelPath = withSlashes(relative(rootReal, resolve(rootReal, relCandidate)));
    if (!lexRelPath || escapesRelativePath(lexRelPath)) return result('skipped');
    if (isInOwnFolder(lexRelPath)) {
      if (!hasParentTraversal) await this.forgetFile(lexRelPath);
      return result('skipped');
    }
    const checked = resolveSafeNonSymlinkFile(workspaceRoot, relPathRaw);
    if (checked.kind === 'missing') {
      if (hasParentTraversal && resolveSafeNonSymlinkFile(workspaceRoot, lexRelPath).kind === 'ok') return result('skipped');
      await this.forgetFile(lexRelPath);
      return result('removed');
    }
    if (checked.kind !== 'ok') {
      if (!hasParentTraversal) await this.forgetFile(lexRelPath);
      return result('skipped');
    }
    const { relPath, fullPath } = checked;
    if (isInOwnFolder(relPath) || isSensitiveWorkspaceFilePath(relPath) || await isFileIgnored(rootReal, relPath, this.pace, ALL_OF_PROJECT.isMade)) {
      await this.forgetFile(relPath);
      return result('skipped');
    }
    if (this.isOver()) return result('skipped');

    // Vectors of different models never get into one index: for another model it is built again as a whole.
    const storedSpace = tables.meta('embedding_space');
    if (storedSpace === undefined ? tables.holdsPieces() : storedSpace !== vectors.space) return result('skipped');
    const isOtherSize = vectors.dimensions !== tables.dims;
    if (isOtherSize && tables.holdsPieces()) return result('skipped');
    this.takeModel(isOtherSize);

    let outcome: Outcome;
    try {
      outcome = await this.takeFile({ path: relPath, open: () => openInPlace(fullPath) }, tables.file(relPath));
    } catch (err) {
      if (!isDiskFull(err)) throw err;
      outcome = 'no room';
    }
    switch (outcome) {
      case 'indexed':
      case 'unchanged':
      case 'changed':
        return { outcome, path: relPath };
      case 'empty':
        return result('removed');
      case 'gone':
        await this.forgetFile(relPath);
        return result('removed');
      case 'no room': {
        if (tables.meta('lacks') !== undefined || this.isOver()) return result('skipped');
        const lacks = this.noRoomFor(1);
        this.setLacks(lacks);
        return result('skipped', lacks);
      }
      default:
        return result('skipped');
    }
  }

  async build(said: (files: number) => void): Promise<CodeIndexBuildReport> {
    const { workspaceRoot, tables, vectors, signal } = this.work;
    const root = resolvePathThroughSymlinks(workspaceRoot);
    assertLeadsWhereAdded(workspaceRoot, root);
    const startedAt = Date.now();
    // Vectors of different models never get into one index.
    if (!this.isOver()) this.takeModel(vectors.dimensions !== tables.dims || (tables.holdsPieces() && tables.meta('embedding_space') !== vectors.space));

    const skipped: CodeIndexSkipReport = { binary: 0, ignoredByGitignore: 0, readErrors: 0, notEmbedded: 0, noRoom: 0, chunkedByWindow: 0 };
    const seen: SeenFiles = { ids: new Set(), former: new Set() };
    let [files, indexedFiles, skippedUnchanged, removedFiles, failuresInARow, problem] = [0, 0, 0, 0, 0, ''];
    const left: LeftOut = { unreadable: [], unnamed: [], onIgnored: () => { skipped.ignoredByGitignore += 1; } };
    const top = openFolder(root);
    try {
      const rules = { named: ALL_OF_PROJECT, above: await Ignored.above(root, root, this.pace) };
      for await (const { path, name, folder } of walkFiles(top, pathPattern('**'), left, signal, undefined, rules)) {
        if (this.isOver()) break;
        if (isSensitiveWorkspaceFilePath(path)) {
          skipped.ignoredByGitignore += 1;
          continue;
        }
        const known = tables.file(path);
        let outcome: Outcome;
        try {
          outcome = await this.takeFile({ path, open: () => folder.open(name, TO_READ) }, known);
        } catch (err) {
          if (this.isOver()) break;
          if (err instanceof EmbeddingFailedError) [outcome, problem] = ['not embedded', err.message];
          else if (isDiskFull(err)) outcome = 'no room';
          else throw err;
        }
        if (outcome === 'over') break;
        files += 1;
        said(files);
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
          // It may only refuse these files.
          if (failuresInARow === FAILURES_IN_A_ROW && await this.makesVectors()) failuresInARow = 0;
          if (failuresInARow === FAILURES_IN_A_ROW) break;
        }
      }
    } catch (err) {
      if (!this.isOver()) throw err;
    } finally {
      top.close();
    }
    skipped.readErrors += left.unreadable.length;
    const hasFailed = failuresInARow === FAILURES_IN_A_ROW;
    if (!hasFailed && !this.isOver()) removedFiles += await this.forgetMissing(seen);
    const aborted = hasFailed || this.isOver();

    const lacks = this.lacksAfter(files, skipped, { hasFailed, aborted, problem });
    let totalChunks = 0;
    try {
      this.setLacks(lacks);
      if (!aborted) tables.change({ kind: 'marks', marks: { built_at: String(Date.now()), complete: '1' } });
      totalChunks = tables.counts().chunks;
    } catch (err) {
      // Whoever has closed the index has stopped this too.
      if (!this.isOver()) throw err;
    }
    return {
      indexedFiles,
      skippedUnchanged,
      removedFiles,
      totalChunks,
      vectorBackend: tables.backend,
      embeddingSpace: vectors.space,
      ...(vectors.sentTo !== undefined && this.sentFiles > 0 ? { sent: [{ files: this.sentFiles, to: vectors.sentTo }] } : {}),
      skipped,
      durationMs: Date.now() - startedAt,
      aborted,
      ...(lacks === undefined ? {} : { lacks }),
    };
  }

  private lacksAfter(
    files: number,
    { notEmbedded, noRoom }: CodeIndexSkipReport,
    { hasFailed, aborted, problem }: { readonly hasFailed: boolean; readonly aborted: boolean; readonly problem: string },
  ): string | undefined {
    const said: string[] = [];
    if (hasFailed) {
      said.push(`The build ended after ${files} files, because the embedding provider failed ${FAILURES_IN_A_ROW} times in a row: ${problem}. \`codebase_build\` goes on from there.`);
    } else if (aborted) said.push(`The build was stopped after ${files} files. \`codebase_build\` goes on from there.`);
    else if (notEmbedded > 0) {
      said.push(`${someFiles(notEmbedded)} missing in the index, or out of date there, because the embedding provider failed: ${problem}. \`codebase_build\` tries again.`);
    }
    if (noRoom > 0) said.push(this.noRoomFor(noRoom));
    return said.length > 0 ? said.join(' ') : undefined;
  }

  /** Forgets the files that a build hasn't come across any more, and says how many of them had pieces. */
  private async forgetMissing(seen: SeenFiles): Promise<number> {
    const { tables } = this.work;
    let count = 0;
    try {
      for (let files = tables.filesAfter(0, 1_000); files.length > 0; files = tables.filesAfter(files.at(-1)!.id, 1_000)) {
        for (const { id, path, chunks } of files) {
          if (seen.ids.has(id)) continue;
          await this.forgetFile(path);
          if (chunks > 0) count += 1;
          await this.rest();
          if (this.isOver()) return count;
        }
        await this.rest();
        if (this.isOver()) return count;
      }
      if (tables.meta('former') === undefined) return count;
      for (let path = tables.pathAfter(''); path !== undefined; path = tables.pathAfter(path)) {
        if (!seen.former.has(path) && tables.file(path) === undefined) {
          await this.forgetFile(path);
          count += 1;
        }
        await this.rest();
        if (this.isOver()) return count;
      }
      if (seen.former.size === 0) tables.change({ kind: 'marks', marks: { former: undefined } });
    } catch (err) {
      // To delete takes room too. The next build does it.
      if (!isDiskFull(err)) throw err;
    }
    return count;
  }
}
