import type { OperatorMethodInput, OperatorMethodOutput } from '@goodvibes/engine/contracts';
import {
  invokeGatewayMethod,
  invokeOperator,
  requestJson,
  withEveryProject,
  type OmitDeclared,
} from './transport';

// ─── Memory (memory.records.*, memory.review-queue, memory.consolidation.receipts) ──

/** One point-in-time copy of the memory store (memory.snapshots.list). */
export interface MemoryCopy {
  readonly name: string;
  readonly reason: string;
  readonly createdAt: number;
  readonly sizeBytes: number;
  readonly recordCount: number | null;
}

/** What a restore did (memory.snapshots.restore). */
export interface MemoryRestoreOutcome {
  readonly restored: string;
  readonly restoredReason: string;
  readonly restoredCreatedAt: number;
  readonly recordsBefore: number;
  readonly recordsAfter: number;
  readonly linksAfter: number;
  readonly undoSnapshot: string;
  readonly vectorIndex: 'updating' | 'off';
}

function readMemoryCopies(raw: unknown): readonly MemoryCopy[] {
  const list = (raw as { snapshots?: unknown } | null)?.snapshots;
  if (!Array.isArray(list)) throw new Error('The daemon returned an unreadable list of memory copies.');
  return list.map((entry): MemoryCopy => {
    const copy = entry as Partial<Record<keyof MemoryCopy, unknown>>;
    if (typeof copy.name !== 'string' || typeof copy.reason !== 'string' || typeof copy.createdAt !== 'number' || typeof copy.sizeBytes !== 'number'
      || (copy.recordCount !== null && typeof copy.recordCount !== 'number')) throw new Error('The daemon returned an unreadable memory copy.');
    return { name: copy.name, reason: copy.reason, createdAt: copy.createdAt, sizeBytes: copy.sizeBytes, recordCount: copy.recordCount ?? null };
  });
}

function readMemoryRestore(raw: unknown): MemoryRestoreOutcome {
  const r = (raw ?? {}) as Partial<Record<keyof MemoryRestoreOutcome, unknown>>;
  const numbers = [r.restoredCreatedAt, r.recordsBefore, r.recordsAfter, r.linksAfter];
  if (typeof r.restored !== 'string' || typeof r.restoredReason !== 'string' || typeof r.undoSnapshot !== 'string'
    || numbers.some((value) => typeof value !== 'number') || (r.vectorIndex !== 'updating' && r.vectorIndex !== 'off')) {
    throw new Error('The daemon returned an unreadable restore answer; list the copies to see what is there now.');
  }
  return {
    restored: r.restored, restoredReason: r.restoredReason, restoredCreatedAt: r.restoredCreatedAt as number,
    recordsBefore: r.recordsBefore as number, recordsAfter: r.recordsAfter as number, linksAfter: r.linksAfter as number,
    undoSnapshot: r.undoSnapshot, vectorIndex: r.vectorIndex,
  };
}

export type MemoryRecordEntityResult = OperatorMethodOutput<'memory.records.get'>;
export type MemoryRecord = MemoryRecordEntityResult['record'];
export type MemoryScope = MemoryRecord['scope'];
export type MemoryClass = MemoryRecord['cls'];
export type MemoryReviewState = MemoryRecord['reviewState'];
export type MemoryProvenanceLink = MemoryRecord['provenance'][number];
export type MemoryProvenanceKind = MemoryProvenanceLink['kind'];

/**
 * The search reply. `mode` is the path that actually ran ('literal' even when semantic
 * was asked for but the index could not be consulted), and `indexUnavailableReason` is
 * then shown verbatim, never swallowed into a silent empty result. The recall fields are
 * the receipt for `recall: true`; `recallFloor` is the store's confidence floor, so a
 * label states it without hardcoding a number.
 */
export type MemorySearchResult = OperatorMethodOutput<'memory.records.search'>;
/** `deleted: false` when nothing existed under that id. */
export type MemoryRecordDeleteResult = OperatorMethodOutput<'memory.records.delete'>;
/** The contract leaves the queue's items open; they are memory records, which the review views read field by field. */
export interface MemoryReviewQueueResult {
  readonly records: readonly MemoryRecord[];
}

/**
 * What each consolidation pass scanned, merged, archived, decayed and PROPOSED. A
 * proposal's records are already in the review queue, so "route to review" means finding
 * those ids there. `route` is an agent-tool invocation string, never rendered as a link.
 */
export type MemoryConsolidationReceiptsResult = OperatorMethodOutput<'memory.consolidation.receipts'>;
export type MemoryConsolidationRunReceipt = MemoryConsolidationReceiptsResult['receipts'][number];
export type MemoryConsolidationProposal = MemoryConsolidationReceiptsResult['pendingProposals'][number];

/** `recall: true` applies the recall-injection contract server-side; a browse/review caller leaves it off to see flagged records too. */
export type MemorySearchInput = OperatorMethodInput<'memory.records.search'>;
export type MemoryAddInput = OperatorMethodInput<'memory.records.add'>;
/** The record's own words and scope, edited in place (memory.records.update); omitted fields stay as they are. */
export type MemoryUpdateInput = Pick<OperatorMethodInput<'memory.records.update'>, 'summary' | 'detail' | 'tags' | 'scope'>;
export type MemoryUpdateReviewInput = OmitDeclared<OperatorMethodInput<'memory.records.update-review'>, 'id'>;
export type MemoryReviewQueueInput = OperatorMethodInput<'memory.review-queue'>;

// memory.records.* / memory.review-queue / memory.consolidation.receipts,
// REST-routed through EXTRA_METHOD_ROUTES.
export const memoryClient = {
  search: (input?: MemorySearchInput) => invokeOperator('memory.records.search', withEveryProject(input ?? {})),
  add: (input: MemoryAddInput) => invokeOperator('memory.records.add', input),
  get: (id: string) => invokeOperator('memory.records.get', { id }),
  update: (id: string, input: MemoryUpdateInput) => invokeOperator('memory.records.update', { id, ...input }),
  updateReview: (id: string, input: MemoryUpdateReviewInput) =>
    invokeOperator('memory.records.update-review', { id, ...input }),
  delete: (id: string) => invokeOperator('memory.records.delete', { id }),
  // The contract leaves the queue's items open; MemoryReviewQueueResult reads them as records.
  reviewQueue: (input?: MemoryReviewQueueInput) =>
    invokeOperator<'memory.review-queue', MemoryReviewQueueResult>('memory.review-queue', input ?? {}),
  consolidation: {
    receipts: () => invokeOperator('memory.consolidation.receipts', {}),
    // ws-only, through the control-plane invoke endpoint.
    decide: (input: OperatorMethodInput<'memory.consolidation.decide'>) =>
      invokeGatewayMethod('memory.consolidation.decide', input),
  },
  // The store's point-in-time copies, through the generic invoke endpoint.
  snapshots: {
    list: async (signal?: AbortSignal): Promise<readonly MemoryCopy[]> =>
      readMemoryCopies(await requestJson('/api/control-plane/methods/memory.snapshots.list/invoke', { method: 'POST', body: { body: {} }, ...(signal ? { signal } : {}) })),
    // The owner's act: sent only from the confirmed restore button, as an explicit request.
    restore: async (snapshot: string, signal?: AbortSignal): Promise<MemoryRestoreOutcome> =>
      readMemoryRestore(await requestJson('/api/control-plane/methods/memory.snapshots.restore/invoke', {
        method: 'POST', body: { body: { snapshot, confirm: true } }, explicitUserRequest: true, ...(signal ? { signal } : {}),
      })),
  },
};
