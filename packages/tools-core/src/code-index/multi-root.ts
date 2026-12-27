import { basename, join } from 'node:path';
import type { JudgmentPort } from '@goodvibes/judgment';
import { assertSafeWorkspaceDir } from '@goodvibes/sandbox';
import { paceProgress } from '../mcp/progress.ts';
import { resolveWorkspaceRoots, type MultiWorkspaceContextLike } from '../multi-workspace.ts';
import { hitOf, inDecidedOrder, type FoundText } from './found-pieces.ts';
import { MOST_NAMES, type FoundFiles } from './index-search.ts';
import type { CodeIndexBuildReport, CodeIndexSearchHit, CodeIndexStatus, CodeIndexStore } from './store.ts';

export interface MultiRootCodeIndexSearchHit extends CodeIndexSearchHit {
  readonly workspaceRoot: string;
  readonly workspaceLabel: string;
  readonly fullPath: string;
}

export interface MultiRootCodeIndexSearchResult {
  readonly hits: readonly MultiRootCodeIndexSearchHit[];
  readonly retrieval: 'semantic' | 'lexical' | 'mixed';
  readonly searchedRoots: readonly string[];
  /** The files with all the words in their path, by their full paths. */
  readonly files?: FoundFiles | undefined;
  readonly warnings?: readonly string[] | undefined;
}

export interface MultiRootCodeIndexSearchOptions {
  readonly limit?: number | undefined;
  readonly judgmentPort?: JudgmentPort | undefined;
  readonly signal?: AbortSignal | undefined;
}

/**
 * Fan out a code-index query across primary + attached workspace roots, validating each root
 * via `assertSafeWorkspaceDir`, tagging each hit with its owning `workspaceRoot`, and merging by
 * descending score.
 */
export async function searchCodeIndexAcrossRoots(
  rootsInput: readonly string[],
  resolveStore: (workspaceRoot: string) => CodeIndexStore,
  query: string,
  options?: MultiRootCodeIndexSearchOptions,
): Promise<MultiRootCodeIndexSearchResult> {
  const uniqueRoots: string[] = [];
  const seen = new Set<string>();
  for (const raw of rootsInput) {
    if (!raw || !raw.trim()) continue;
    const safe = assertSafeWorkspaceDir(raw, 'workspace root');
    if (seen.has(safe)) continue;
    seen.add(safe);
    uniqueRoots.push(safe);
  }
  if (uniqueRoots.length === 0) {
    throw new Error('searchCodeIndexAcrossRoots requires at least one valid workspace root');
  }

  const limit = Math.max(1, Math.min(50, Math.floor(options?.limit ?? 10)));
  const warnings: string[] = [];
  const retrievalModes = new Set<'semantic' | 'lexical'>();
  const merged: (FoundText & { readonly root: string; readonly place: number })[] = [];
  const named: { readonly place: number; readonly path: string }[] = [];
  let namedInAll = 0;

  const results = await Promise.all(
    uniqueRoots.map(async (root) => {
      const store = resolveStore(root);
      try {
        const res = await store.find(query, limit, options?.judgmentPort !== undefined, options?.signal);
        return { ok: true as const, root, res };
      } catch (err) {
        if (options?.signal?.aborted) {
          throw err;
        }
        return { ok: false as const, root, error: err instanceof Error ? err.message : String(err) };
      }
    }),
  );

  for (const item of results) {
    if (!item.ok) {
      warnings.push(`Root "${basename(item.root)}": ${item.error}`);
      continue;
    }
    retrievalModes.add(item.res.retrieval);
    if (item.res.reason) {
      warnings.push(`Root "${basename(item.root)}": ${item.res.reason}`);
    }
    namedInAll += item.res.files?.total ?? 0;
    item.res.files?.paths.forEach((path, place) => named.push({ place, path: join(item.root, path) }));
    item.res.pieces.forEach((piece, place) => merged.push({ ...piece, root: item.root, place }));
  }

  merged.sort((a, b) => b.score - a.score);
  // The decision model is asked once about all roots, since only what it was asked together can be compared: the best of each
  // root before the second best of any.
  const isAsked = results.some((item) => item.ok && item.res.byWordsOnly);
  const { pieces, problem } = await inDecidedOrder(
    isAsked ? options?.judgmentPort : undefined, query, merged, limit, options?.signal, merged.toSorted((a, b) => a.place - b.place),
  );
  if (problem) warnings.push(problem);
  const retrieval: 'semantic' | 'lexical' | 'mixed' =
    retrievalModes.size > 1 ? 'mixed' : retrievalModes.has('semantic') ? 'semantic' : 'lexical';

  return {
    hits: pieces.slice(0, limit).map((piece) => {
      const hit = hitOf(piece, query);
      return { ...hit, workspaceRoot: piece.root, workspaceLabel: basename(piece.root), fullPath: join(piece.root, hit.path) };
    }),
    retrieval,
    searchedRoots: uniqueRoots,
    // The best of each root before the second best of any.
    ...(namedInAll > 0 ? { files: { total: namedInAll, paths: named.sort((a, b) => a.place - b.place).slice(0, MOST_NAMES).map(({ path }) => path) } } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

export async function runCodebaseSearchForContext(
  storeOrResolver: CodeIndexStore | ((workspaceRoot: string) => CodeIndexStore),
  ctx: MultiWorkspaceContextLike & {
    readonly judgmentPort?: JudgmentPort | undefined;
    readonly signal: AbortSignal;
  },
  query: string,
  limit?: number,
): Promise<{ readonly output: string; readonly summary: string }> {
  const { allRoots } = resolveWorkspaceRoots(ctx);
  if (typeof storeOrResolver === 'function' && allRoots.length > 1) {
    const res = await searchCodeIndexAcrossRoots(allRoots, storeOrResolver, query, {
      limit,
      judgmentPort: ctx.judgmentPort,
      signal: ctx.signal,
    });
    return {
      output: JSON.stringify(res, null, 2),
      summary: `${res.hits.length} ${res.retrieval} hit${res.hits.length === 1 ? '' : 's'} across ${res.searchedRoots.length} roots`,
    };
  }
  const store = typeof storeOrResolver === 'function' ? storeOrResolver(ctx.workspaceRoot) : storeOrResolver;
  const res = await store.search(query, {
    limit,
    judgmentPort: ctx.judgmentPort,
    signal: ctx.signal,
  });
  return {
    output: JSON.stringify(res, null, 2),
    summary: `${res.hits.length} ${res.retrieval} hit${res.hits.length === 1 ? '' : 's'}`,
  };
}

export async function getCodebaseStatusForContext(
  storeOrResolver: CodeIndexStore | ((workspaceRoot: string) => CodeIndexStore),
  ctx: MultiWorkspaceContextLike,
): Promise<{ readonly status: CodeIndexStatus | (CodeIndexStatus & { readonly attachedRoots: readonly CodeIndexStatus[] }); readonly summary: string }> {
  const { allRoots } = resolveWorkspaceRoots(ctx);
  const resolveStore = (root: string): CodeIndexStore =>
    typeof storeOrResolver === 'function' ? storeOrResolver(root) : storeOrResolver;
  const primary = await resolveStore(ctx.workspaceRoot).status();
  if (typeof storeOrResolver === 'function' && allRoots.length > 1) {
    const attached = await Promise.all(allRoots.slice(1).map((r) => resolveStore(r).status()));
    const totalFiles = primary.fileCount + attached.reduce((sum, s) => sum + s.fileCount, 0);
    const totalChunks = primary.chunkCount + attached.reduce((sum, s) => sum + s.chunkCount, 0);
    return {
      status: { ...primary, attachedRoots: attached },
      summary: `${totalFiles} files / ${totalChunks} chunks across ${allRoots.length} roots (${primary.vectorBackend})`,
    };
  }
  return {
    status: primary,
    summary: `${primary.fileCount} files / ${primary.chunkCount} chunks (${primary.vectorBackend})`,
  };
}

export interface CodebaseBuildOutcome {
  readonly ok: boolean;
  readonly report: CodeIndexBuildReport | (CodeIndexBuildReport & { readonly attachedRoots: readonly CodeIndexBuildReport[] });
  readonly summary: string;
  /** What is still missing in the index of any root, and why. */
  readonly lacks?: string | undefined;
}

export async function buildCodebaseForContext(
  storeOrResolver: CodeIndexStore | ((workspaceRoot: string) => CodeIndexStore),
  ctx: MultiWorkspaceContextLike & {
    readonly signal: AbortSignal;
    readonly onProgress?: ((said: string, since?: number) => void) | undefined;
  },
): Promise<CodebaseBuildOutcome> {
  const { allRoots } = resolveWorkspaceRoots(ctx);
  const hasMore = typeof storeOrResolver === 'function' && allRoots.length > 1;
  const progress = ctx.onProgress && paceProgress(ctx.onProgress);
  const lacks: string[] = [];
  const build = async (root: string): Promise<CodeIndexBuildReport> => {
    const store = typeof storeOrResolver === 'function' ? storeOrResolver(root) : storeOrResolver;
    const report = await store.buildFull(ctx.signal, (said) => progress?.said(hasMore ? `${basename(root)}: ${said}` : said));
    if (report.lacks) lacks.push(hasMore ? `Root "${basename(root)}": ${report.lacks}` : report.lacks);
    return report;
  };
  try {
    const primary = await build(ctx.workspaceRoot);
    const attached: CodeIndexBuildReport[] = [];
    let isStopped = primary.aborted;
    if (hasMore && !isStopped) {
      for (const root of allRoots.slice(1)) {
        if (ctx.signal.aborted) {
          isStopped = true;
          break;
        }
        const report = await build(root);
        attached.push(report);
        if (report.aborted) isStopped = true;
      }
    }
    const sum = (count: (report: CodeIndexBuildReport) => number): number => [primary, ...attached].reduce((all, report) => all + count(report), 0);
    const where = attached.length > 0 ? ` across ${allRoots.length} roots` : '';
    const sent = new Map<string, number>();
    for (const { files, to } of [primary, ...attached].flatMap((report) => report.sent ?? [])) sent.set(to, (sent.get(to) ?? 0) + files);
    const sentText = [...sent].map(([to, files]) => `. The text of ${files === 1 ? '1 file' : `${files} files`} was sent to ${to}`).join('');
    return {
      ok: !isStopped,
      report: attached.length > 0 ? { ...primary, attachedRoots: attached } : primary,
      summary: `${sum(({ indexedFiles }) => indexedFiles)} indexed, ${sum(({ skippedUnchanged }) => skippedUnchanged)} unchanged${where} (${primary.vectorBackend})${sentText}`,
      ...(lacks.length > 0 ? { lacks: lacks.join(' ') } : {}),
    };
  } finally {
    progress?.end();
  }
}
