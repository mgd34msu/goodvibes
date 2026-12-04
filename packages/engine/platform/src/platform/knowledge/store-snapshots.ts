import { SQLiteObservationRetiredError, type SQLiteStore } from '../state/sqlite-store.js';
import { getKnowledgeSpaceId, knowledgeIssueFamily } from './spaces.js';
import type { KnowledgeEdgeGenerationSnapshot } from './store-edge-generations.js';
import {
  KnowledgeProjectionIdentityHeldError,
  projectionIdentityParams,
  savedGeneratedProjectionIdentity,
  type GeneratedProjectionIdentity,
} from './store-generated-projection-selector.js';
import { HomeGraphIdentityHeldError, type HomeGraphNodeSelector } from './store-homegraph-node-selector.js';
import type { HomeGraphSourceSelector } from './store-homegraph-source-selector.js';
import type { PlanningSourceIdentity } from './store-planning-source-selector.js';
import { sameKnowledgeRecord } from './store-record-representation.js';
import {
  KnowledgeRecordAdmissionHeldError,
  knowledgeEdgeSnapshotFromRows,
  knowledgeRecordGenerationFromRows,
  knowledgeRecordSnapshotFromRows,
  type KnowledgeRecordSnapshot,
} from './store-record-snapshot.js';
import {
  mapIssueRow,
  mapNodeRevisionRow,
  mapRefinementTaskRow,
  mapSemanticEnrichmentStateRow,
} from './store-schema.js';
import { SemanticIdentityHeldError, type SemanticFactSelector } from './store-semantic-fact-selector.js';
import type { SemanticIssueSelector, SemanticNodeSelector } from './store-semantic-node-selector.js';
import {
  knowledgeSourceSnapshotFromRows,
  planningSourceSnapshotFromRows,
  type KnowledgeSourceSnapshot,
} from './store-source-generation.js';
import type {
  KnowledgeEdgeRecord,
  KnowledgeIssueRecord,
  KnowledgeNodeRecord,
  KnowledgeNodeRevisionRecord,
  KnowledgeRefinementTaskRecord,
  KnowledgeSemanticEnrichmentStateRecord,
  KnowledgeSourceRecord,
} from './types.js';

export interface KnowledgeSnapshotView {
  readonly sqlite: SQLiteStore;
  readonly isClosed: () => boolean;
  readonly sources: ReadonlyMap<string, KnowledgeSourceRecord>;
  readonly nodes: ReadonlyMap<string, KnowledgeNodeRecord>;
  readonly issues: ReadonlyMap<string, KnowledgeIssueRecord>;
  readonly refinementTasks: ReadonlyMap<string, KnowledgeRefinementTaskRecord>;
  readonly semanticEnrichmentStates: ReadonlyMap<string, KnowledgeSemanticEnrichmentStateRecord>;
}

/** Batch only synchronous guard reads, never evidence across an await/write. */
export function assertKnowledgeRecordSnapshotFrame(sqlite: SQLiteStore, assertion: () => undefined): void {
  try {
    sqlite.assertPersistedReadFrame(assertion);
  } catch (error) {
    if (error instanceof SQLiteObservationRetiredError) throw new KnowledgeRecordAdmissionHeldError('stale');
    throw error;
  }
}

/** Call init() before reading a detached snapshot of the actual stored row. */
export function readKnowledgeSourceSnapshotView(
  sqlite: SQLiteStore,
  selector: { readonly id: string } | { readonly canonicalUri: string },
): KnowledgeSourceSnapshot {
  return knowledgeSourceSnapshotFromRows('id' in selector
    ? sqlite.readPersistedRow('knowledge_sources', 'id', selector.id)
    : sqlite.readPersistedRow('knowledge_sources', 'canonical_uri', selector.canonicalUri));
}

/** Resolve current or historical planning IDs from the actual persisted tuple.
 * Use this instead of computing a historical projectPlanningSourceId. */
export function readKnowledgePlanningSourceSnapshotView(
  sqlite: SQLiteStore,
  identity: PlanningSourceIdentity,
): KnowledgeSourceSnapshot {
  return planningSourceSnapshotFromRows(sqlite.readPersistedPlanningSource(identity));
}

/** Current native tuple/ID bookkeeping, including original pending rows.
 * This lookup cannot issue persisted support or record-admission evidence. */
export function readSemanticFactIdentityCandidates(
  view: KnowledgeSnapshotView,
  selector: SemanticFactSelector,
): readonly KnowledgeNodeRecord[] {
  const check = () => { if (view.isClosed()) throw new SemanticIdentityHeldError('stale'); };
  check();
  const result = view.sqlite.readSemanticFactIdentityCandidates(selector)[0];
  const candidates: KnowledgeNodeRecord[] = [];
  for (const values of result?.values ?? []) {
    if (!result) throw new SemanticIdentityHeldError('stale');
    const snapshot = knowledgeRecordSnapshotFromRows('node', [{ columns: result.columns, values: [values] }]);
    const record = snapshot.record ? view.nodes.get(snapshot.record.id) : undefined;
    if (!record || !snapshot.record || snapshot.generation === null || !sameKnowledgeRecord(record, snapshot.record)) {
      throw new SemanticIdentityHeldError('stale');
    }
    candidates.push(record);
  }
  check();
  return Object.freeze(candidates);
}

/** Closed indexed lookup returns only original cached rows whose complete
 * persisted representation still matches this native store's read frame. */
export function readSemanticFactCandidates(
  view: KnowledgeSnapshotView,
  selector: SemanticFactSelector,
): readonly KnowledgeNodeRecord[] {
  const candidates: KnowledgeNodeRecord[] = [];
  assertKnowledgeRecordSnapshotFrame(view.sqlite, () => {
    const result = view.sqlite.readPersistedSemanticFactCandidates(selector)[0];
    for (const values of result?.values ?? []) {
      if (!result) throw new SemanticIdentityHeldError('stale');
      const snapshot = knowledgeRecordSnapshotFromRows('node', [{ columns: result.columns, values: [values] }]);
      const record = snapshot.record ? view.nodes.get(snapshot.record.id) : undefined;
      if (!record || !snapshot.record || snapshot.generation === null || !sameKnowledgeRecord(record, snapshot.record)) {
        throw new SemanticIdentityHeldError('stale');
      }
      candidates.push(record);
    }
    return undefined;
  });
  return Object.freeze(candidates);
}

/** Actual current owned tuples for mutation bookkeeping, including pending
 * native writes. It cannot issue persisted semantic evidence or permissions. */
export function readHomeGraphNodeCandidates(
  view: KnowledgeSnapshotView,
  selector: HomeGraphNodeSelector,
): readonly KnowledgeNodeRecord[] {
  const check = () => { if (view.isClosed()) throw new HomeGraphIdentityHeldError('stale'); };
  check();
  const result = view.sqlite.readHomeGraphNodeCandidates(selector)[0];
  const candidates: KnowledgeNodeRecord[] = [];
  for (const values of result?.values ?? []) {
    if (!result) throw new HomeGraphIdentityHeldError('stale');
    const snapshot = knowledgeRecordSnapshotFromRows('node', [{ columns: result.columns, values: [values] }]);
    const record = snapshot.record ? view.nodes.get(snapshot.record.id) : undefined;
    if (!record || !snapshot.record || !snapshot.generation || !sameKnowledgeRecord(record, snapshot.record)) {
      throw new HomeGraphIdentityHeldError('stale');
    }
    candidates.push(record);
  }
  check();
  return Object.freeze(candidates);
}

/** Actual owned prefix source tuples, including pending native writes.
 * This cannot mint persisted semantic/execution evidence or permissions. */
export function readHomeGraphSourceCandidates(
  view: KnowledgeSnapshotView,
  selector: HomeGraphSourceSelector,
): readonly KnowledgeSourceRecord[] {
  const check = () => { if (view.isClosed()) throw new HomeGraphIdentityHeldError('stale'); };
  check();
  const result = view.sqlite.readHomeGraphSourceCandidates(selector)[0];
  const candidates: KnowledgeSourceRecord[] = [];
  for (const values of result?.values ?? []) {
    if (!result) throw new HomeGraphIdentityHeldError('stale');
    const snapshot = knowledgeSourceSnapshotFromRows([{ columns: result.columns, values: [values] }]);
    const record = snapshot.source ? view.sources.get(snapshot.source.id) : undefined;
    if (!record || !snapshot.source || !snapshot.generation || !sameKnowledgeRecord(record, snapshot.source)) {
      throw new HomeGraphIdentityHeldError('stale');
    }
    candidates.push(record);
  }
  check();
  return Object.freeze(candidates);
}

export function readSemanticNodeCandidates(
  view: KnowledgeSnapshotView,
  selector: SemanticNodeSelector,
): readonly KnowledgeNodeRecord[] {
  const candidates: KnowledgeNodeRecord[] = [];
  assertKnowledgeRecordSnapshotFrame(view.sqlite, () => {
    const result = view.sqlite.readPersistedSemanticNodeCandidates(selector)[0];
    for (const values of result?.values ?? []) {
      if (!result) throw new SemanticIdentityHeldError('stale');
      const snapshot = knowledgeRecordSnapshotFromRows('node', [{ columns: result.columns, values: [values] }]);
      const record = snapshot.record ? view.nodes.get(snapshot.record.id) : undefined;
      if (!record || !snapshot.record || snapshot.generation === null || !sameKnowledgeRecord(record, snapshot.record)) {
        throw new SemanticIdentityHeldError('stale');
      }
      candidates.push(record);
    }
    return undefined;
  });
  return Object.freeze(candidates);
}

export function readSemanticIssueCandidates(
  view: KnowledgeSnapshotView,
  selector: SemanticIssueSelector,
): readonly KnowledgeIssueRecord[] {
  const candidates: KnowledgeIssueRecord[] = [];
  assertKnowledgeRecordSnapshotFrame(view.sqlite, () => {
    const result = view.sqlite.readPersistedSemanticIssueCandidates(selector)[0];
    for (const values of result?.values ?? []) {
      if (!result) throw new SemanticIdentityHeldError('stale');
      const saved = mapIssueRow(result.columns, values);
      const original = view.issues.get(saved.id);
      if (!original || !sameKnowledgeRecord(original, saved)) throw new SemanticIdentityHeldError('stale');
      if (getKnowledgeSpaceId(original) === selector.spaceId && knowledgeIssueFamily(original) === selector.namespace) {
        candidates.push(original);
      }
    }
    return undefined;
  });
  return Object.freeze(candidates);
}

export function readSemanticRefinementTaskCandidates(
  view: KnowledgeSnapshotView,
  spaceId: string,
  gapId: string,
): readonly KnowledgeRefinementTaskRecord[] {
  const candidates: KnowledgeRefinementTaskRecord[] = [];
  assertKnowledgeRecordSnapshotFrame(view.sqlite, () => {
    const result = view.sqlite.readPersistedSemanticRefinementTaskCandidates(spaceId, gapId)[0];
    for (const values of result?.values ?? []) {
      if (!result) throw new SemanticIdentityHeldError('stale');
      const saved = mapRefinementTaskRow(result.columns, values);
      const original = view.refinementTasks.get(saved.id);
      if (!original || !sameKnowledgeRecord(original, saved)) throw new SemanticIdentityHeldError('stale');
      candidates.push(original);
    }
    return undefined;
  });
  return Object.freeze(candidates);
}

export function readGeneratedProjectionSourceSnapshot(
  sqlite: SQLiteStore,
  identity: GeneratedProjectionIdentity,
): KnowledgeSourceSnapshot {
  const rows = sqlite.readPersistedGeneratedProjectionSource(identity);
  if ((rows[0]?.values.length ?? 0) > 1) throw new KnowledgeProjectionIdentityHeldError('ambiguous');
  const snapshot = knowledgeSourceSnapshotFromRows(rows);
  if (snapshot.source) {
    const saved = savedGeneratedProjectionIdentity(snapshot.source);
    const expected = projectionIdentityParams(identity);
    if (!saved || projectionIdentityParams(saved).some((value, index) => value !== expected[index])) {
      throw new KnowledgeProjectionIdentityHeldError('malformed');
    }
  }
  return snapshot;
}

/** Detached complete SQL row for semantic admission; numeric views confer no authority. */
export function readKnowledgeRecordSnapshotView(
  sqlite: SQLiteStore,
  kind: 'node' | 'extraction',
  id: string,
): KnowledgeRecordSnapshot {
  return knowledgeRecordSnapshotFromRows(
    kind,
    sqlite.readPersistedRow(kind === 'node' ? 'knowledge_nodes' : 'knowledge_extractions', 'id', id),
  );
}

export function readKnowledgeEdgeSnapshot(
  sqlite: SQLiteStore,
  id: string,
): KnowledgeRecordSnapshot<KnowledgeEdgeRecord> {
  let result: KnowledgeRecordSnapshot<KnowledgeEdgeRecord> = { record: null, raw: null, generation: null };
  assertKnowledgeRecordSnapshotFrame(sqlite, () => {
    result = knowledgeEdgeSnapshotFromRows(sqlite.readPersistedRow('knowledge_edges', 'id', id));
  });
  return result;
}

export function readKnowledgeEdgeSnapshots(
  sqlite: SQLiteStore,
): readonly KnowledgeRecordSnapshot<KnowledgeEdgeRecord>[] {
  let snapshots: readonly KnowledgeRecordSnapshot<KnowledgeEdgeRecord>[] = [];
  assertKnowledgeRecordSnapshotFrame(sqlite, () => {
    const result = sqlite.readPersistedEdgeRows()[0];
    snapshots = result ? result.values.map(values => {
      return knowledgeEdgeSnapshotFromRows([{ columns: result.columns, values: [values] }]);
    }) : [];
  });
  return snapshots;
}

/** All physical endpoints and complete raw generations, without semantic views. */
export function readKnowledgeEdgeGenerationSnapshots(
  sqlite: SQLiteStore,
): readonly KnowledgeEdgeGenerationSnapshot[] {
  let snapshots: readonly KnowledgeEdgeGenerationSnapshot[] = [];
  assertKnowledgeRecordSnapshotFrame(sqlite, () => {
    const result = sqlite.readPersistedEdgeRows()[0];
    if (!result) return;
    const positions = ['id', 'from_kind', 'from_id', 'to_kind', 'to_id'].map(column => result.columns.indexOf(column));
    snapshots = result.values.map(values => {
      const [id, fromKind, fromId, toKind, toId] = positions.map(position => values[position]);
      if (typeof id !== 'string' || typeof fromKind !== 'string' || typeof fromId !== 'string'
        || typeof toKind !== 'string' || typeof toId !== 'string') throw new KnowledgeRecordAdmissionHeldError('malformed');
      const generation = knowledgeRecordGenerationFromRows([{ columns: result.columns, values: [values] }]);
      if (generation === null) throw new KnowledgeRecordAdmissionHeldError('malformed');
      return { id, fromKind, fromId, toKind, toId, generation };
    });
  });
  return snapshots;
}

export function readKnowledgeEdgeWindowGeneration(
  sqlite: SQLiteStore,
  keys: readonly string[],
  incidentKeys?: readonly string[],
  includeUnselectedEndpoints = false,
): string {
  const generation = sqlite.readPersistedEdgeWindowGeneration(keys, incidentKeys, includeUnselectedEndpoints)[0]?.values[0]?.[0];
  if (typeof generation !== 'string' || !/^(0|[1-9][0-9]*)$/.test(generation)) {
    throw new KnowledgeRecordAdmissionHeldError('malformed');
  }
  return generation;
}

/** Closed native history selectors share the original SQL snapshot frame. */
export function readKnowledgeNodeHistorySnapshot(
  sqlite: SQLiteStore,
  nodeId: string,
  revisionId: string | null = null,
): {
  readonly firstId: string | null;
  readonly latestId: string | null;
  readonly selected: KnowledgeNodeRevisionRecord | null;
} {
  let result: { firstId: string | null; latestId: string | null; selected: KnowledgeNodeRevisionRecord | null } | undefined;
  assertKnowledgeRecordSnapshotFrame(sqlite, () => {
    const rows = sqlite.readPersistedNodeHistorySelection(nodeId, revisionId);
    const label = (results: typeof rows.first): string | null => {
      const value: unknown = results[0]?.values[0]?.[0];
      if (value === undefined) return null;
      if (typeof value !== 'string' || value.length === 0) throw new KnowledgeRecordAdmissionHeldError('malformed');
      return value;
    };
    const map = (results: typeof rows.first): KnowledgeNodeRevisionRecord | null => {
      const row = results[0], values = row?.values[0];
      if (row && values) {
        for (const key of ['metadata', 'aliases']) {
          const raw: unknown = values[row.columns.indexOf(key)];
          if (typeof raw !== 'string') throw new KnowledgeRecordAdmissionHeldError('malformed');
          let value: unknown;
          try { value = JSON.parse(raw); } catch { throw new KnowledgeRecordAdmissionHeldError('malformed'); }
          if (key === 'metadata' ? !value || typeof value !== 'object' || Array.isArray(value)
            : !Array.isArray(value) || value.some(item => typeof item !== 'string')) {
            throw new KnowledgeRecordAdmissionHeldError('malformed');
          }
        }
      }
      return row && values ? mapNodeRevisionRow(row.columns, values) : null;
    };
    result = { firstId: label(rows.first), latestId: label(rows.latest), selected: map(rows.selected) };
    return undefined;
  });
  if (!result) throw new KnowledgeRecordAdmissionHeldError('stale');
  return result;
}

/** Saved enrichment metadata can skip work only when its complete native
 * SQL row still matches the original cached record. */
export function readKnowledgeSemanticEnrichmentStateSnapshot(
  view: KnowledgeSnapshotView,
  sourceId: string,
): KnowledgeSemanticEnrichmentStateRecord | null {
  let current: KnowledgeSemanticEnrichmentStateRecord | null = null;
  assertKnowledgeRecordSnapshotFrame(view.sqlite, () => {
    const result = view.sqlite.readPersistedSemanticEnrichmentState(sourceId)[0];
    const values = result?.values[0];
    const cached = view.semanticEnrichmentStates.get(sourceId) ?? null;
    const saved = result && values ? mapSemanticEnrichmentStateRow(result.columns, values) : null;
    if (!sameKnowledgeRecord(cached, saved)) throw new SemanticIdentityHeldError('stale');
    current = cached;
    return undefined;
  });
  return current;
}
