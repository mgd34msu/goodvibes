/**
 * Shared data hooks for the Library tabs. The page header needs the Review count
 * while the Review tab needs the rows themselves, so both read the same query
 * keys (react-query dedupes them into one request).
 */
import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  invokeMethod,
  client as platformClient,
  type MemoryRecord,
  type MemoryUpdateInput,
  type MemoryUpdateReviewInput,
} from '../../lib/goodvibes';
import { NO_EVENT_LIST_FRESHNESS, queryKeys } from '../../lib/queries';
import { firstArray, firstString } from '../../lib/object';

/** A value that follows `value` after it has been stable for `delayMs`. */
export function useDebouncedValue<T>(value: T, delayMs = 250): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(value), delayMs);
    return () => window.clearTimeout(timer);
  }, [value, delayMs]);
  return settled;
}

/** The most rows one request for the review queue or the candidate list returns. */
export const REVIEW_PAGE_LIMIT = 50;

export function useReviewQueue() {
  return useQuery({
    queryKey: queryKeys.memoryReviewQueue,
    queryFn: () => platformClient.operator.memory.reviewQueue({ limit: REVIEW_PAGE_LIMIT }),
    ...NO_EVENT_LIST_FRESHNESS,
  });
}

export function useConsolidationReceipts() {
  return useQuery({
    queryKey: queryKeys.memoryConsolidationReceipts,
    queryFn: () => platformClient.operator.memory.consolidation.receipts(),
    ...NO_EVENT_LIST_FRESHNESS,
  });
}

/** Pending consolidation candidates (full page + exact pending `total` for the review badge and undecided list). */
export function usePendingKnowledgeCandidates() {
  return useQuery({
    queryKey: [...queryKeys.knowledgeCandidates, 'pending'] as const,
    queryFn: () => invokeMethod('knowledge.candidates.list', { status: 'pending', limit: REVIEW_PAGE_LIMIT }),
  });
}

/** Recent candidates across statuses, used for the collapsed decided-candidates disclosure. */
function useRecentKnowledgeCandidates() {
  return useQuery({
    queryKey: [...queryKeys.knowledgeCandidates, 'recent'] as const,
    queryFn: () => invokeMethod('knowledge.candidates.list', { limit: REVIEW_PAGE_LIMIT }),
  });
}

/**
 * Combined candidate view: guarantees up to `REVIEW_PAGE_LIMIT` pending candidates are always
 * present (never crowded out by historical decided candidates), while also exposing recent
 * decided candidates for the collapsed disclosure.
 */
export function useKnowledgeCandidates() {
  const pending = usePendingKnowledgeCandidates();
  const recent = useRecentKnowledgeCandidates();
  const data = useMemo(() => {
    if (pending.data === undefined && recent.data === undefined) return undefined;
    const seen = new Set<string>();
    const merged: unknown[] = [];
    for (const item of candidateItems(pending.data)) {
      const id = firstString(item, ['id']);
      if (id) seen.add(id);
      merged.push(item);
    }
    for (const item of candidateItems(recent.data)) {
      const id = firstString(item, ['id']);
      if (id && seen.has(id)) continue;
      if (id) seen.add(id);
      merged.push(item);
    }
    const pendingTotal = readTotalField(pending.data);
    return {
      candidates: merged,
      ...(pendingTotal !== undefined ? { total: pendingTotal } : {}),
    };
  }, [pending.data, recent.data]);
  return {
    data,
    isPending: pending.isPending,
    error: pending.error,
    refetch: async () => {
      await Promise.all([pending.refetch(), recent.refetch()]);
    },
  };
}

/** Candidates that still wait for a decision (anything not yet decided). */
export function isUndecidedCandidate(status: string): boolean {
  return status === 'pending' || status === 'unknown' || status === '';
}

export function candidateItems(data: unknown): unknown[] {
  return firstArray(data, ['candidates']);
}

/** Delete and review-save mutations shared by the Memory and Review tabs. */
export function useMemoryRecordMutations() {
  const queryClient = useQueryClient();
  const invalidate = async () => {
    await queryClient.invalidateQueries({ queryKey: ['memory'] });
  };
  const remove = useMutation({
    mutationFn: (record: MemoryRecord) => platformClient.operator.memory.delete(record.id),
    onSuccess: invalidate,
  });
  const saveReview = useMutation({
    mutationFn: ({ id, input }: { id: string; input: MemoryUpdateReviewInput }) =>
      platformClient.operator.memory.updateReview(id, input),
    onSuccess: invalidate,
  });
  /** Saves edited words, tags or scope in place; the record keeps its id and history. */
  const saveEdit = useMutation({
    mutationFn: ({ id, input }: { id: string; input: MemoryUpdateInput }) => platformClient.operator.memory.update(id, input),
    onSuccess: invalidate,
  });
  return { remove, saveReview, saveEdit };
}

/** "fact" -> "Fact", "cross-scope-duplicate" -> "Cross scope duplicate". */
export function sentence(value: string): string {
  const spaced = value.replace(/[-_]+/g, ' ').trim();
  return spaced ? spaced.charAt(0).toUpperCase() + spaced.slice(1) : spaced;
}

export function includesText(haystack: readonly (string | undefined)[], needle: string): boolean {
  const n = needle.trim().toLowerCase();
  if (!n) return true;
  return haystack.some((part) => part?.toLowerCase().includes(n));
}

function readTotalField(data: unknown): number | undefined {
  if (typeof data !== 'object' || data === null) return undefined;
  const total = (data as { total?: unknown }).total;
  return typeof total === 'number' && Number.isFinite(total) && total >= 0 ? total : undefined;
}

/**
 * How many rows the Review tab holds: queued records, pending consolidation
 * proposals and undecided knowledge candidates. Uses exact server `total`
 * counts when available, falling back to `capped` only for older daemons.
 */
export function useReviewTally(): { count: number; capped: boolean; queueTotal?: number; candidateTotal?: number } {
  const queue = useReviewQueue();
  const receipts = useConsolidationReceipts();
  const pendingCandidates = usePendingKnowledgeCandidates();
  const queueTotal = readTotalField(queue.data);
  const pendingTotal = readTotalField(pendingCandidates.data);
  const queued = queueTotal ?? queue.data?.records.length ?? 0;
  const proposals = receipts.data?.pendingProposals.length ?? 0;
  const pendingRows = candidateItems(pendingCandidates.data);
  const undecidedPage = pendingRows
    .filter((c) => isUndecidedCandidate(firstString(c, ['status']) || 'unknown')).length;
  const undecided = pendingTotal ?? undecidedPage;
  const queueCapped = queueTotal === undefined && (queue.data?.records.length ?? 0) >= REVIEW_PAGE_LIMIT;
  const candidateCapped = pendingTotal === undefined && pendingRows.length >= REVIEW_PAGE_LIMIT;
  return {
    count: queued + proposals + undecided,
    capped: queueCapped || candidateCapped,
    ...(queueTotal !== undefined ? { queueTotal } : {}),
    ...(pendingTotal !== undefined ? { candidateTotal: pendingTotal } : {}),
  };
}
