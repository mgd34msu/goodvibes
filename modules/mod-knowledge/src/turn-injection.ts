import { createHash } from 'node:crypto';
import type { JudgmentPort } from '@goodvibes/judgment';
import { redactLocalText } from '@goodvibes/redaction';
import { contentRankBattery, scopeSelectionBattery } from './batteries.ts';
import type { KnowledgeGraphStore, KnowledgeNode } from './index.ts';

export interface InjectableMemoryRecord {
  readonly id: string;
  readonly scope: 'global' | 'project' | 'session';
  readonly scopeId?: string | undefined;
  readonly title: string;
  readonly content: string;
  readonly cls: string;
  readonly confidence: number;
  readonly reviewState: 'fresh' | 'reviewed' | 'stale' | 'contradicted';
  readonly writtenBy?: string | undefined;
  readonly validFrom?: number | undefined;
  readonly validUntil?: number | undefined;
  readonly revision?: string | undefined;
  readonly updatedAt: number;
}

export interface TurnInjectionCandidate {
  readonly id: string;
  readonly source: 'memory' | 'knowledge';
  readonly title: string;
  readonly body: string;
  readonly cls: string;
  readonly trustTier: 'owner' | 'external-agent';
  readonly reviewState: string;
  readonly versionKey: string;
  readonly score: number;
  readonly writtenBy?: string | undefined;
}

export interface TurnInjectionRecord {
  readonly sessionId: string;
  readonly turnId?: string | undefined;
  readonly timestamp: number;
  readonly scopeSelected: 'workspace' | 'global' | 'both' | 'none';
  readonly estimatedTokens: number;
  readonly budgetTokens: number;
  readonly truncated: boolean;
  readonly injectedIds: readonly string[];
  readonly memoryIds: readonly string[];
  readonly untrustedOrigins: readonly string[];
}

export interface TurnInjectionResult {
  readonly promptBlock: string;
  readonly record: TurnInjectionRecord;
}

const MAX_RELEVANCE_CACHE = 512;
const RELEVANCE_FLOOR = 0.5;
const DEFAULT_BUDGET_TOKENS = 1500;
const MAX_RING_PER_SESSION = 32;
const MAX_HISTORY_SESSIONS = 256;

export function isUntrustedKnowledgeSpace(space: string): boolean {
  const s = space.trim().toLowerCase();
  return s === 'browser-history'
    || s.startsWith('browser-history:')
    || s.startsWith('external:')
    || s.startsWith('web:')
    || s.startsWith('email:')
    || s.startsWith('channel:');
}

/**
 * Bounded per-session ring buffer of turn knowledge injection audit receipts + 512-entry LRU relevance cache.
 */
export class TurnInjectionHistory {
  private readonly bySession = new Map<string, TurnInjectionRecord[]>();
  private readonly relevanceCache = new Map<string, number>();

  record(entry: TurnInjectionRecord): void {
    const existing = this.bySession.get(entry.sessionId);
    const list = existing ? [...existing, entry] : [entry];
    while (list.length > MAX_RING_PER_SESSION) list.shift();
    this.bySession.delete(entry.sessionId);
    this.bySession.set(entry.sessionId, list);
    while (this.bySession.size > MAX_HISTORY_SESSIONS) {
      const oldest = this.bySession.keys().next().value;
      if (oldest === undefined) break;
      this.bySession.delete(oldest);
    }
  }

  deleteSession(sessionId: string): void {
    this.bySession.delete(sessionId);
  }

  list(sessionId: string): readonly TurnInjectionRecord[] {
    return this.bySession.get(sessionId) ?? [];
  }

  getCachedRelevance(key: string): number | undefined {
    const val = this.relevanceCache.get(key);
    if (val === undefined) return undefined;
    // Refresh LRU order
    this.relevanceCache.delete(key);
    this.relevanceCache.set(key, val);
    return val;
  }

  setCachedRelevance(key: string, score: number): void {
    if (this.relevanceCache.has(key)) this.relevanceCache.delete(key);
    this.relevanceCache.set(key, score);
    if (this.relevanceCache.size > MAX_RELEVANCE_CACHE) {
      const oldest = this.relevanceCache.keys().next().value;
      if (oldest !== undefined) this.relevanceCache.delete(oldest);
    }
  }
}

export interface BuildTurnInjectionOptions {
  readonly sessionId: string;
  readonly turnId?: string | undefined;
  readonly query: string;
  readonly projectId?: string | undefined;
  readonly budgetTokens?: number | undefined;
  readonly confidenceFloor?: number | undefined;
  readonly now?: number | undefined;
  readonly searchMemories?: ((query: string, opts: {
    readonly scope?: 'global' | 'project' | undefined;
    readonly scopeId?: string | undefined;
    readonly limit: number;
  }) => Promise<readonly { readonly record: InjectableMemoryRecord; readonly score: number }[]>) | undefined;
  readonly knowledgeStore?: KnowledgeGraphStore | null | undefined;
  readonly includeBrowserHistory?: boolean | undefined;
  readonly ownerPrivateAllowed?: boolean | undefined;
  readonly judgmentPort?: JudgmentPort | undefined;
  readonly history?: TurnInjectionHistory | undefined;
}

/**
 * Builds a provenance-tagged, token-budgeted per-turn memory & knowledge injection block.
 * - Filters temporally inactive, contradicted, or below-confidence-floor memories.
 * - Uses `scopeSelectionBattery` and `contentRankBattery` when a System One port is available.
 * - Flags any non-owner `writtenBy` memories in `record.untrustedOrigins` so the daemon taint ledger records exposure.
 */
export async function buildTurnKnowledgeInjection(
  opts: BuildTurnInjectionOptions,
): Promise<TurnInjectionResult> {
  const now = opts.now ?? Date.now();
  const budgetTokens = Math.max(200, Math.min(8000, opts.budgetTokens ?? DEFAULT_BUDGET_TOKENS));
  const confidenceFloor = opts.confidenceFloor ?? 55;
  const trimmedQuery = opts.query.trim();

  const emptyRecord = (scopeSelected: 'workspace' | 'global' | 'both' | 'none'): TurnInjectionRecord => ({
    sessionId: opts.sessionId,
    ...(opts.turnId ? { turnId: opts.turnId } : {}),
    timestamp: now,
    scopeSelected,
    estimatedTokens: 0,
    budgetTokens,
    truncated: false,
    injectedIds: [],
    memoryIds: [],
    untrustedOrigins: [],
  });

  if (trimmedQuery.length < 3) {
    return { promptBlock: '', record: emptyRecord('none') };
  }

  const ownerPrivateAllowed = opts.ownerPrivateAllowed !== false;
  const projectId = opts.projectId?.trim() || undefined;

  if (!ownerPrivateAllowed && !projectId) {
    const rec = emptyRecord('none');
    opts.history?.record(rec);
    return { promptBlock: '', record: rec };
  }

  let scopeSelected: 'workspace' | 'global' | 'both' | 'none' = ownerPrivateAllowed ? 'both' : 'workspace';
  if (opts.judgmentPort) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Scope selection timed out')), 4_000);
    (timer as unknown as { unref?: () => void }).unref?.();
    try {
      const run = await scopeSelectionBattery.run(
        opts.judgmentPort,
        { prompt: redactLocalText(trimmedQuery).slice(0, 800) },
        { site: 'daemon.turn-injection.scope', signal: controller.signal },
      );
      if (run.readings.scope.outcome === 'act') {
        scopeSelected = run.readings.scope.choice;
      }
      const effectiveScope = !ownerPrivateAllowed && scopeSelected !== 'none' ? 'workspace' : scopeSelected;
      run.recordAction(`turn-injection:scope:${effectiveScope}`);
    } catch {
      scopeSelected = ownerPrivateAllowed ? 'both' : 'workspace';
    } finally {
      clearTimeout(timer);
    }
  }

  if (scopeSelected === 'none') {
    const rec = emptyRecord('none');
    opts.history?.record(rec);
    return { promptBlock: '', record: rec };
  }
  if (!ownerPrivateAllowed) {
    scopeSelected = 'workspace';
  }

  const candidates: TurnInjectionCandidate[] = [];

  // 1. Gather eligible memories
  if (opts.searchMemories) {
    const memScopes: Array<{ scope: 'global' | 'project'; scopeId?: string }> = !ownerPrivateAllowed
      ? (projectId ? [{ scope: 'project', scopeId: projectId }] : [])
      : scopeSelected === 'workspace'
        ? (projectId ? [{ scope: 'project', scopeId: projectId }] : [])
        : scopeSelected === 'global'
          ? [{ scope: 'global' }]
          : projectId
            ? [{ scope: 'project', scopeId: projectId }, { scope: 'global' }]
            : [{ scope: 'global' }];

    const seenMem = new Set<string>();
    for (const sc of memScopes) {
      try {
        const hits = await opts.searchMemories(trimmedQuery, { ...sc, limit: 8 });
        for (const h of hits) {
          const rec = h.record;
          if (seenMem.has(rec.id)) continue;
          if (rec.scope !== sc.scope || (sc.scopeId !== undefined && rec.scopeId !== sc.scopeId)) continue;
          seenMem.add(rec.id);
          if (rec.reviewState === 'contradicted') continue;
          if (rec.confidence < confidenceFloor) continue;
          if (rec.validFrom !== undefined && now < rec.validFrom) continue;
          if (rec.validUntil !== undefined && now >= rec.validUntil) continue;
          const isUntrusted = Boolean(rec.writtenBy && rec.writtenBy !== 'owner');
          const contentHash = rec.revision
            ?? createHash('sha256').update(`${rec.title}\0${rec.content}`).digest('hex').slice(0, 12);
          candidates.push({
            id: rec.id,
            source: 'memory',
            title: rec.title,
            body: rec.content,
            cls: rec.cls,
            trustTier: isUntrusted ? 'external-agent' : 'owner',
            reviewState: rec.reviewState,
            versionKey: `${rec.updatedAt}:${contentHash}`,
            score: h.score,
            ...(isUntrusted && rec.writtenBy ? { writtenBy: rec.writtenBy } : {}),
          });
        }
      } catch { /* ignore */ }
    }
  }

  // 2. Gather eligible knowledge nodes respecting scopeSelected + untrusted-space taint boundaries
  if (opts.knowledgeStore) {
    const spacesToQuery: string[] = [];
    if (!ownerPrivateAllowed) {
      if (projectId) spacesToQuery.push(`project:${projectId}`);
    } else {
      if (scopeSelected === 'workspace') {
        if (projectId) spacesToQuery.push(`project:${projectId}`);
        spacesToQuery.push('default');
      } else if (scopeSelected === 'global') {
        spacesToQuery.push('global', 'default');
      } else {
        if (projectId) spacesToQuery.push(`project:${projectId}`);
        spacesToQuery.push('global', 'default');
      }
      const wantsHistory = opts.includeBrowserHistory === true
        || /\b(browser|history|bookmark|visited|website|url)\b/i.test(trimmedQuery);
      if (wantsHistory && scopeSelected !== 'workspace') {
        spacesToQuery.push('browser-history');
        for (const sub of opts.knowledgeStore.listSpaces('browser-history:')) {
          spacesToQuery.push(sub);
        }
      }
    }

    const seenNodes = new Set<string>();
    for (const sp of new Set(spacesToQuery)) {
      try {
        const kHits = await opts.knowledgeStore.hybridSearch(trimmedQuery, { space: sp, limit: 6 });
        for (const h of kHits) {
          const node: KnowledgeNode = h.node;
          if (node.space !== sp) continue;
          if (seenNodes.has(node.id)) continue;
          seenNodes.add(node.id);
          const nonOwnerWriter = node.writtenBy && node.writtenBy !== 'owner' ? node.writtenBy : undefined;
          const isUntrusted = isUntrustedKnowledgeSpace(node.space) || Boolean(nonOwnerWriter);
          candidates.push({
            id: node.id,
            source: 'knowledge',
            title: node.title,
            body: node.body,
            cls: `knowledge:${node.space}`,
            trustTier: isUntrusted ? 'external-agent' : 'owner',
            reviewState: `rev-${node.revision}`,
            versionKey: `${node.revision}:${node.updatedAt}`,
            score: h.score,
            ...(isUntrusted ? { writtenBy: `knowledge:${nonOwnerWriter ?? node.space}` } : {}),
          });
        }
      } catch { /* ignore */ }
    }
  }

  if (candidates.length === 0) {
    const rec = emptyRecord(scopeSelected);
    opts.history?.record(rec);
    return { promptBlock: '', record: rec };
  }

  // 3. Rerank with `contentRankBattery` (with 512-entry LRU cache) when System One port is available
  candidates.sort((a, b) => b.score - a.score);
  const shortlisted = candidates.slice(0, 10);
  const scored: Array<{ candidate: TurnInjectionCandidate; relevance: number }> = [];

  if (opts.judgmentPort) {
    const qNorm = trimmedQuery.slice(0, 200).toLowerCase();
    for (const cand of shortlisted) {
      const cacheKey = `${qNorm}::${cand.id}::${cand.reviewState}::${cand.versionKey}`;
      const cached = opts.history?.getCachedRelevance(cacheKey);
      if (cached !== undefined) {
        if (cached >= RELEVANCE_FLOOR) scored.push({ candidate: cand, relevance: cached });
        continue;
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error('Relevance rank timed out')), 3_500);
      (timer as unknown as { unref?: () => void }).unref?.();
      try {
        const run = await contentRankBattery.run(
          opts.judgmentPort,
          {
            query: redactLocalText(trimmedQuery).slice(0, 600),
            candidate: `${redactLocalText(cand.title)}: ${redactLocalText(cand.body).slice(0, 360)}`,
          },
          { site: 'daemon.turn-injection.rank', signal: controller.signal },
        );
        const rel = run.readings.relevance.level / 3;
        opts.history?.setCachedRelevance(cacheKey, rel);
        const kept = rel >= RELEVANCE_FLOOR;
        run.recordAction(`turn-injection:rank:${kept ? 'keep' : 'drop'}:${run.readings.relevance.level}`);
        if (kept) scored.push({ candidate: cand, relevance: rel });
      } catch {
        // On timeout, keep high-scoring hybrid candidates rather than blocking turn
        if (cand.score >= 0.25) scored.push({ candidate: cand, relevance: Math.min(1, cand.score) });
      } finally {
        clearTimeout(timer);
      }
    }
  } else {
    for (const cand of shortlisted) {
      if (cand.score > 0.05) scored.push({ candidate: cand, relevance: cand.score });
    }
  }

  scored.sort((a, b) => b.relevance - a.relevance);

  // 4. Greedy token-budget packing with provenance header
  const lines: string[] = [];
  const injectedIds: string[] = [];
  const memoryIds: string[] = [];
  const untrustedOrigins: string[] = [];
  let usedTokens = 0;
  let truncated = false;

  for (const { candidate } of scored) {
    const safeTitle = redactLocalText(candidate.title);
    const excerpt = redactLocalText(candidate.body).slice(0, 420);
    const line = `- [${candidate.id} | ${candidate.cls} | ${candidate.trustTier} | ${candidate.reviewState}] ${safeTitle}: ${excerpt}`;
    const est = Math.max(1, Math.ceil(line.length / 4));
    if (usedTokens + est > budgetTokens) {
      truncated = true;
      continue;
    }
    usedTokens += est;
    lines.push(line);
    injectedIds.push(candidate.id);
    if (candidate.source === 'memory') memoryIds.push(candidate.id);
    if (candidate.writtenBy) {
      untrustedOrigins.push(
        candidate.writtenBy.startsWith('knowledge:')
          ? candidate.writtenBy
          : `memory:${candidate.writtenBy}`,
      );
    }
  }

  const record: TurnInjectionRecord = {
    sessionId: opts.sessionId,
    ...(opts.turnId ? { turnId: opts.turnId } : {}),
    timestamp: now,
    scopeSelected,
    estimatedTokens: usedTokens,
    budgetTokens,
    truncated,
    injectedIds,
    memoryIds,
    untrustedOrigins: [...new Set(untrustedOrigins)],
  };
  opts.history?.record(record);

  const promptBlock = lines.length > 0
    ? `Relevant Memory & Knowledge (provenance-tagged; cite IDs when applied):\n${lines.join('\n')}`
    : '';

  return { promptBlock, record };
}
