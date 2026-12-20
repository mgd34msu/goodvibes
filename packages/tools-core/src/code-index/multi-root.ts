import { basename, join } from 'node:path';
import type { JudgmentPort } from '@goodvibes/judgment';
import { redactLocalText } from '@goodvibes/redaction';
import { assertSafeWorkspaceDir } from '@goodvibes/sandbox';
import { resolveWorkspaceRoots, type MultiWorkspaceContextLike } from '../multi-workspace.ts';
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
  readonly warnings?: readonly string[] | undefined;
}

export interface MultiRootCodeIndexSearchOptions {
  readonly limit?: number | undefined;
  readonly judgmentPort?: JudgmentPort | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly secretValues?: readonly string[] | undefined;
}

/**
 * Fan out a code-index query across primary + attached workspace roots, validating each root
 * via `assertSafeWorkspaceDir`, tagging each hit with its owning `workspaceRoot`, merging by
 * descending score, and redacting snippets/errors.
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
  const mergedHits: MultiRootCodeIndexSearchHit[] = [];

  const results = await Promise.all(
    uniqueRoots.map(async (root) => {
      const store = resolveStore(root);
      try {
        const res = await store.search(query, {
          limit,
          judgmentPort: options?.judgmentPort,
          signal: options?.signal,
          secretValues: options?.secretValues,
        });
        return { ok: true as const, root, res };
      } catch (err) {
        if (options?.signal?.aborted) {
          throw err;
        }
        const msg = redactLocalText(err instanceof Error ? err.message : String(err), options?.secretValues);
        return { ok: false as const, root, error: msg };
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
    const label = basename(item.root);
    for (const hit of item.res.hits) {
      mergedHits.push({
        ...hit,
        workspaceRoot: item.root,
        workspaceLabel: label,
        fullPath: join(item.root, hit.path),
      });
    }
  }

  mergedHits.sort((a, b) => b.score - a.score);
  const retrieval: 'semantic' | 'lexical' | 'mixed' =
    retrievalModes.size > 1 ? 'mixed' : retrievalModes.has('semantic') ? 'semantic' : 'lexical';

  return {
    hits: mergedHits.slice(0, limit),
    retrieval,
    searchedRoots: uniqueRoots,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

export async function runCodebaseSearchForContext(
  storeOrResolver: CodeIndexStore | ((workspaceRoot: string) => CodeIndexStore),
  ctx: MultiWorkspaceContextLike & {
    readonly judgmentPort?: JudgmentPort | undefined;
    readonly signal: AbortSignal;
    readonly secretValuesProvider?: (() => readonly string[]) | undefined;
  },
  query: string,
  limit?: number,
): Promise<{ readonly output: string; readonly summary: string }> {
  const secretValues = ctx.secretValuesProvider?.();
  const { allRoots } = resolveWorkspaceRoots(ctx);
  if (typeof storeOrResolver === 'function' && allRoots.length > 1) {
    const res = await searchCodeIndexAcrossRoots(allRoots, storeOrResolver, query, {
      limit,
      judgmentPort: ctx.judgmentPort,
      signal: ctx.signal,
      secretValues,
    });
    return {
      output: redactLocalText(JSON.stringify(res, null, 2), secretValues),
      summary: `${res.hits.length} ${res.retrieval} hit${res.hits.length === 1 ? '' : 's'} across ${res.searchedRoots.length} roots`,
    };
  }
  const store = typeof storeOrResolver === 'function' ? storeOrResolver(ctx.workspaceRoot) : storeOrResolver;
  const res = await store.search(query, {
    limit,
    judgmentPort: ctx.judgmentPort,
    signal: ctx.signal,
    secretValues,
  });
  return {
    output: redactLocalText(JSON.stringify(res, null, 2), secretValues),
    summary: `${res.hits.length} ${res.retrieval} hit${res.hits.length === 1 ? '' : 's'}`,
  };
}

export function getCodebaseStatusForContext(
  storeOrResolver: CodeIndexStore | ((workspaceRoot: string) => CodeIndexStore),
  ctx: MultiWorkspaceContextLike,
): { readonly status: CodeIndexStatus | (CodeIndexStatus & { readonly attachedRoots: readonly CodeIndexStatus[] }); readonly summary: string } {
  const { allRoots } = resolveWorkspaceRoots(ctx);
  const resolveStore = (root: string): CodeIndexStore =>
    typeof storeOrResolver === 'function' ? storeOrResolver(root) : storeOrResolver;
  const primary = resolveStore(ctx.workspaceRoot).status();
  if (typeof storeOrResolver === 'function' && allRoots.length > 1) {
    const attached = allRoots.slice(1).map((r) => resolveStore(r).status());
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

export async function buildCodebaseForContext(
  storeOrResolver: CodeIndexStore | ((workspaceRoot: string) => CodeIndexStore),
  ctx: MultiWorkspaceContextLike & {
    readonly signal: AbortSignal;
    readonly secretValuesProvider?: (() => readonly string[]) | undefined;
  },
): Promise<{ readonly ok: boolean; readonly report: CodeIndexBuildReport | (CodeIndexBuildReport & { readonly attachedRoots: readonly CodeIndexBuildReport[] }); readonly summary: string }> {
  const { allRoots } = resolveWorkspaceRoots(ctx);
  const resolveStore = (root: string): CodeIndexStore =>
    typeof storeOrResolver === 'function' ? storeOrResolver(root) : storeOrResolver;
  const secretValues = ctx.secretValuesProvider?.();
  const primary = await resolveStore(ctx.workspaceRoot).buildFull(ctx.signal, { secretValues });
  if (typeof storeOrResolver === 'function' && allRoots.length > 1 && !primary.aborted) {
    const attached: CodeIndexBuildReport[] = [];
    let anyAborted = false;
    for (const root of allRoots.slice(1)) {
      if (ctx.signal.aborted) {
        anyAborted = true;
        break;
      }
      const rep = await resolveStore(root).buildFull(ctx.signal, { secretValues });
      attached.push(rep);
      if (rep.aborted) anyAborted = true;
    }
    const totalIndexed = primary.indexedFiles + attached.reduce((sum, r) => sum + r.indexedFiles, 0);
    const totalUnchanged = primary.skippedUnchanged + attached.reduce((sum, r) => sum + r.skippedUnchanged, 0);
    return {
      ok: !anyAborted,
      report: { ...primary, attachedRoots: attached },
      summary: `${totalIndexed} indexed, ${totalUnchanged} unchanged across ${allRoots.length} roots (${primary.vectorBackend})`,
    };
  }
  return {
    ok: !primary.aborted,
    report: primary,
    summary: `${primary.indexedFiles} indexed, ${primary.skippedUnchanged} unchanged (${primary.vectorBackend})`,
  };
}
