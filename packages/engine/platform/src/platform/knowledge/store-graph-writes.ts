import { captureSQLiteActivationPublication, type SQLiteStore } from '../state/sqlite-store.js';
import { snapshotNodeInput } from './activation/projection.js';
import { KnowledgeNodeActivationHeldError, type KnowledgeNodeActivationOptions } from './activation/types.js';
import { ensureKnowledgeSpaceMetadata, getExplicitKnowledgeSpaceId, knowledgeIssueFamily } from './spaces.js';
import { findKnowledgeEdge, prepareKnowledgeEdgeRecord, writeKnowledgeEdgeRow } from './store-edge-writes.js';
import { prepareKnowledgeExtractionRecord, writeKnowledgeExtractionRow } from './store-evidence-writes.js';
import { operatorReviewed } from './store-issue-replacement.js';
import { prepareKnowledgeIssueUpsert, type KnowledgeIssueOperatorMutation } from './store-lifecycle-authority.js';
import {
  assertKnowledgeWriteCurrent,
  isNativeNodePublicationOwner,
  recordNativeNodePublication,
} from './store-native-lifecycle.js';
import type { KnowledgePreparedNodeWrites, NodeMutationDraft } from './store-node-activation.js';
import {
  mergeKnowledgeNodeMetadata,
  prepareKnowledgeNodeReplacement,
  retainKnowledgeNodeRecord,
  type KnowledgeNodeMutationContext,
} from './store-node-authority.js';
import {
  clampConfidence,
  recordKnowledgeNodeRevisions,
  resolveNodeActivation,
  upsertKnowledgeSemanticEnrichmentState,
  writeKnowledgeNodeRow,
} from './store-node-history.js';
import {
  commitKnowledgeNodeIssueWrites,
  prepareKnowledgeIssueRecord,
  writeKnowledgeIssueRow,
  type KnowledgeGuardedNodeIssueWrites,
} from './store-node-issue-writes.js';
import {
  prepareHomeGraphSnapshotGroupAcknowledgment,
  resolveKnowledgeNodeObservation,
  retainKnowledgeNodeObservation,
  type ObservedEvidence,
} from './store-node-observation.js';
import {
  captureKnowledgeStoreInput,
  copyKnowledgeRepresentation,
  prepareKnowledgeOwnedClocks,
  sameKnowledgeRecord,
} from './store-record-representation.js';
import { knowledgeRecordSnapshotFromRows, type KnowledgeRecordSnapshot } from './store-record-snapshot.js';
import { inferRecordReferenceSpaceId, preferRelatedNonDefaultSpace } from './store-record-space.js';
import { mapNodeRow, nowMs, stableText, uniq } from './store-schema.js';
import {
  splitScopeVerdictKey,
  writeKnowledgeScopeVerdict,
  type KnowledgeScopeVerdict,
} from './store-scope-verdicts.js';
import { assertKnowledgeRecordSnapshotFrame, readKnowledgeRecordSnapshotView } from './store-snapshots.js';
import type {
  KnowledgeEdgeRecord,
  KnowledgeEdgeUpsertInput,
  KnowledgeExtractionRecord,
  KnowledgeExtractionUpsertInput,
  KnowledgeIssueRecord,
  KnowledgeIssueUpsertInput,
  KnowledgeNodeRecord,
  KnowledgeNodeRevisionRecord,
  KnowledgeNodeUpsertInput,
  KnowledgeSemanticEnrichmentStateRecord,
  KnowledgeSourceRecord,
} from './types.js';

export interface ResolvedPreparedNodeWrite {
  readonly existing: KnowledgeNodeRecord | undefined;
  readonly record: KnowledgeNodeRecord;
  readonly now: number;
  readonly observationEvidence?: ObservedEvidence | undefined;
}

export interface StagedPreparedNodeWrites {
  readonly cacheChanged: boolean;
  commit(): void;
}

export interface KnowledgeNodeDraftHost {
  readonly sources: ReadonlyMap<string, KnowledgeSourceRecord>;
  readonly nodes: ReadonlyMap<string, KnowledgeNodeRecord>;
  readonly getNodeByKindAndSlug: (kind: KnowledgeNodeRecord['kind'], slug: string) => KnowledgeNodeRecord | null;
}

export interface KnowledgeGraphWriteHost extends KnowledgeNodeDraftHost {
  readonly owner: object;
  readonly sqlite: SQLiteStore;
  readonly nodes: Map<string, KnowledgeNodeRecord>;
  readonly edges: Map<string, KnowledgeEdgeRecord>;
  readonly issues: Map<string, KnowledgeIssueRecord>;
  readonly extractions: Map<string, KnowledgeExtractionRecord>;
  readonly nodeRevisions: Map<string, KnowledgeNodeRevisionRecord[]>;
  readonly semanticEnrichmentStates: Map<string, KnowledgeSemanticEnrichmentStateRecord>;
  readonly isClosed: () => boolean;
  readonly init: () => Promise<void>;
  readonly save: () => Promise<void>;
  readonly batch: <T>(operation: () => Promise<T>) => Promise<T>;
  readonly beforeSemanticNodeWrite: (record: KnowledgeNodeRecord) => void;
  readonly beforeIssueWrite: (record: KnowledgeIssueRecord) => void;
  readonly declareSemanticSourceFormat: (() => void) | undefined;
  readonly getExtractionBySourceId: (sourceId: string) => KnowledgeExtractionRecord | null;
  readonly prepareNodeWrites: (
    inputs: readonly KnowledgeNodeUpsertInput[],
    options?: KnowledgeNodeActivationOptions,
  ) => Promise<KnowledgePreparedNodeWrites>;
  readonly prepareActivationPass: (
    drafts: readonly NodeMutationDraft[],
    options: KnowledgeNodeActivationOptions,
  ) => Promise<KnowledgePreparedNodeWrites>;
  readonly resolvePreparedWrite: (prepared: KnowledgePreparedNodeWrites, index: number) => ResolvedPreparedNodeWrite;
  readonly resolvePreparedWrites: (prepared: KnowledgePreparedNodeWrites) => readonly ResolvedPreparedNodeWrite[];
  readonly assertPreparedWrites: (prepared: KnowledgePreparedNodeWrites) => void;
  readonly stagePreparedWrites: (prepared: KnowledgePreparedNodeWrites, indices: readonly number[]) => StagedPreparedNodeWrites;
  readonly restorationGuard: (record: KnowledgeNodeRecord) => (() => void) | undefined;
}

/** The stored issue already says what the input says (clocks and space stamps aside). */
function issueSays(existing: KnowledgeIssueRecord, input: KnowledgeIssueUpsertInput): boolean {
  if (existing.severity !== input.severity || existing.code !== input.code || existing.message !== input.message.trim()
    || existing.status !== (input.status ?? existing.status)
    || (existing.sourceId ?? undefined) !== (input.sourceId?.trim() || undefined)
    || (existing.nodeId ?? undefined) !== (input.nodeId?.trim() || undefined)) return false;
  for (const [key, value] of Object.entries(input.metadata ?? {})) {
    if (JSON.stringify(existing.metadata[key]) !== JSON.stringify(value)) return false;
  }
  return true;
}

export function prepareKnowledgeNodeMutation(
  host: KnowledgeNodeDraftHost,
  input: KnowledgeNodeUpsertInput,
  mutation?: KnowledgeNodeMutationContext,
  observationInput = input,
): NodeMutationDraft {
  const existing = (input.id
    ? host.nodes.get(input.id)
    : host.getNodeByKindAndSlug(input.kind, input.slug)) ?? undefined;
  const sameSlug = host.getNodeByKindAndSlug(input.kind, input.slug);
  if (input.id && sameSlug && sameSlug.id !== input.id) throw new KnowledgeNodeActivationHeldError('stale');
  const now = nowMs();
  const _summary = stableText(input.summary);
  const _sourceId = stableText(input.sourceId);
  const mergedNodeMetadata = mergeKnowledgeNodeMetadata(existing?.metadata, input.metadata);
  const explicitNodeSpaceId = getExplicitKnowledgeSpaceId({ metadata: mergedNodeMetadata });
  const relatedNodeSpaceId = inferRecordReferenceSpaceId({
    sourceId: _sourceId ?? existing?.sourceId,
    metadata: mergedNodeMetadata,
    sources: host.sources,
    nodes: host.nodes,
  });
  const nodeSpaceId = preferRelatedNonDefaultSpace(explicitNodeSpaceId, relatedNodeSpaceId);
  const nodeMetadata = nodeSpaceId
    ? ensureKnowledgeSpaceMetadata(mergedNodeMetadata, nodeSpaceId)
    : mergedNodeMetadata;
  // Existing confidence normalization is independent of operator authority.
  const confidence = clampConfidence(input.confidence ?? existing?.confidence ?? 0);
  const candidate: KnowledgeNodeRecord = {
    id: existing?.id ?? input.id ?? `node-${crypto.randomUUID()}`,
    kind: input.kind,
    slug: input.slug,
    title: input.title.trim(),
    ...(_summary !== null ? { summary: _summary } : existing?.summary ? { summary: existing.summary } : {}),
    aliases: uniq(input.aliases ?? existing?.aliases),
    status: input.status ?? existing?.status ?? 'draft',
    confidence,
    ...(_sourceId !== null ? { sourceId: _sourceId } : existing?.sourceId ? { sourceId: existing.sourceId } : {}),
    metadata: nodeMetadata,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  prepareKnowledgeOwnedClocks(candidate, existing, now);
  // Authority is resolved before automatic activation or any persistence.
  const gated = resolveNodeActivation({ input, candidate, existing, mutation, now });
  const record = retainKnowledgeNodeRecord({ ...candidate, ...gated }, candidate);
  return {
    input,
    existing,
    record,
    now,
    authority: gated !== undefined,
    observation: resolveKnowledgeNodeObservation(observationInput, existing),
  };
}

export async function commitPreparedKnowledgeNode(
  host: KnowledgeGraphWriteHost,
  prepared: KnowledgePreparedNodeWrites,
  index: number,
): Promise<KnowledgeNodeRecord> {
  if (!isNativeNodePublicationOwner(host.owner)) throw new KnowledgeNodeActivationHeldError('stale');
  await host.init();
  const { existing, record, now, observationEvidence } = host.resolvePreparedWrite(prepared, index);
  if (record === existing) {
    let staged: StagedPreparedNodeWrites, snapshot: KnowledgeRecordSnapshot;
    let current: ReturnType<typeof captureSQLiteActivationPublication>;
    host.sqlite.run('SAVEPOINT knowledge_unchanged_node_activation');
    try {
      snapshot = knowledgeRecordSnapshotFromRows('node', host.sqlite.exec('SELECT * FROM knowledge_nodes WHERE id = ? LIMIT 1', [record.id]));
      if (!snapshot.generation) throw new KnowledgeNodeActivationHeldError('stale');
      current = captureSQLiteActivationPublication(host.sqlite, record.id, snapshot.generation);
      staged = host.stagePreparedWrites(prepared, [index]);
      host.sqlite.run('RELEASE SAVEPOINT knowledge_unchanged_node_activation');
    } catch (error) {
      host.sqlite.run('ROLLBACK TO SAVEPOINT knowledge_unchanged_node_activation');
      host.sqlite.run('RELEASE SAVEPOINT knowledge_unchanged_node_activation');
      throw error;
    }
    retainKnowledgeNodeObservation(existing, record, observationEvidence);
    staged.commit();
    if (staged.cacheChanged) await host.save();
    recordNativeNodePublication(host.owner, record, existing, snapshot, current);
    return record;
  }
  // Everything after the final guard and before save is synchronous.
  host.beforeSemanticNodeWrite(record);
  const revisions = new Map([[record.id, [...(host.nodeRevisions.get(record.id) ?? [])]]]);
  let snapshot: KnowledgeRecordSnapshot, staged: StagedPreparedNodeWrites;
  let current: ReturnType<typeof captureSQLiteActivationPublication>;
  // A refused history append must not leave the candidate node in the live
  // SQL image for a later, unrelated save to persist.
  host.sqlite.run('SAVEPOINT knowledge_node_with_history');
  try {
    snapshot = knowledgeRecordSnapshotFromRows('node', writeKnowledgeNodeRow(host.sqlite, record));
    recordKnowledgeNodeRevisions(host.sqlite, revisions, record, existing, now);
    if (!snapshot.generation) throw new KnowledgeNodeActivationHeldError('stale');
    current = captureSQLiteActivationPublication(host.sqlite, record.id, snapshot.generation);
    staged = host.stagePreparedWrites(prepared, [index]);
    host.sqlite.run('RELEASE SAVEPOINT knowledge_node_with_history');
  } catch (error) {
    host.sqlite.run('ROLLBACK TO SAVEPOINT knowledge_node_with_history');
    host.sqlite.run('RELEASE SAVEPOINT knowledge_node_with_history');
    throw error;
  }
  host.nodeRevisions.set(record.id, revisions.get(record.id)!);
  retainKnowledgeNodeObservation(existing, record, observationEvidence);
  host.nodes.set(record.id, record);
  staged.commit();
  await host.save();
  recordNativeNodePublication(host.owner, record, existing, snapshot, current);
  return record;
}

export async function replaceKnowledgeNodeRecordOwned(
  host: KnowledgeGraphWriteHost,
  record: KnowledgeNodeRecord,
  mutation?: KnowledgeNodeMutationContext,
): Promise<void> {
  const restoration = mutation === undefined ? host.restorationGuard(record) : undefined;
  record = snapshotNodeInput(record);
  await host.init();
  const existing = host.nodes.get(record.id);
  const sameSlug = host.getNodeByKindAndSlug(record.kind, record.slug);
  if (sameSlug && sameSlug.id !== record.id) throw new KnowledgeNodeActivationHeldError('stale');
  const now = nowMs();
  const replacement = prepareKnowledgeNodeReplacement(record, existing, mutation, now, restoration !== undefined);
  const authority = mutation !== undefined || replacement === existing;
  const prepared = await host.prepareActivationPass(
    [{ input: record, existing, record: replacement, now, authority, restoration }],
    {},
  );
  const guarded = host.resolvePreparedWrite(prepared, 0).record;
  host.beforeSemanticNodeWrite(guarded);
  const revisions = new Map([[guarded.id, [...(host.nodeRevisions.get(guarded.id) ?? [])]]]);
  let staged: StagedPreparedNodeWrites;
  host.sqlite.run('SAVEPOINT knowledge_node_replacement_with_history');
  try {
    writeKnowledgeNodeRow(host.sqlite, guarded);
    if (mutation) recordKnowledgeNodeRevisions(host.sqlite, revisions, guarded, existing, now);
    staged = host.stagePreparedWrites(prepared, [0]);
    host.sqlite.run('RELEASE SAVEPOINT knowledge_node_replacement_with_history');
  } catch (error) {
    host.sqlite.run('ROLLBACK TO SAVEPOINT knowledge_node_replacement_with_history');
    host.sqlite.run('RELEASE SAVEPOINT knowledge_node_replacement_with_history');
    throw error;
  }
  if (mutation) host.nodeRevisions.set(guarded.id, revisions.get(guarded.id)!);
  retainKnowledgeNodeObservation(existing, guarded);
  host.nodes.set(guarded.id, guarded);
  staged.commit();
  await host.save();
}

/** Native snapshot bookkeeping only. No source/body/status is observed anew. */
export async function updateHomeGraphSnapshotGroupsRow(
  host: KnowledgeGraphWriteHost,
  original: KnowledgeNodeRecord,
  groups: readonly string[],
  assertMembershipCurrent: () => void,
): Promise<KnowledgeNodeRecord> {
  const assertOwner = () => {
    if (host.isClosed()) throw new KnowledgeNodeActivationHeldError('stale');
  };
  assertOwner(); assertKnowledgeWriteCurrent(assertMembershipCurrent); assertOwner();
  await host.init();
  assertOwner();
  const captured = captureKnowledgeStoreInput(groups);
  if (!Array.isArray(captured) || captured.length < 1 || captured.length > 2
    || captured.some(group => group !== 'entities' && group !== 'helpers') || new Set(captured).size !== captured.length
    || original.kind !== 'ha_entity') throw new KnowledgeNodeActivationHeldError('malformed');
  const selectedGroups = Object.freeze([...captured].sort());
  let before: KnowledgeRecordSnapshot | undefined;
  assertKnowledgeRecordSnapshotFrame(host.sqlite, () => {
    if (host.isClosed() || host.nodes.get(original.id) !== original) throw new KnowledgeNodeActivationHeldError('stale');
    before = readKnowledgeRecordSnapshotView(host.sqlite, 'node', original.id);
    if (!before.raw || !before.generation || !sameKnowledgeRecord(original, before.record)) throw new KnowledgeNodeActivationHeldError('stale');
    return undefined;
  });
  if (!before?.raw || !before.generation || typeof before.raw.metadata !== 'string' || typeof before.raw.gv_revision !== 'string') {
    throw new KnowledgeNodeActivationHeldError('stale');
  }
  const snapshot = before, raw = before.raw;
  const home = original.metadata.homeAssistant;
  if (!home || typeof home !== 'object' || Array.isArray(home)) throw new KnowledgeNodeActivationHeldError('malformed');
  const oldGroups = (home as Record<string, unknown>).snapshotGroups;
  if (oldGroups !== undefined && (!Array.isArray(oldGroups) || oldGroups.some(group => group !== 'entities' && group !== 'helpers')
    || new Set(oldGroups).size !== oldGroups.length)) throw new KnowledgeNodeActivationHeldError('malformed');
  const assertOriginal = () => assertKnowledgeRecordSnapshotFrame(host.sqlite, () => {
    assertKnowledgeWriteCurrent(assertMembershipCurrent); assertOwner();
    const actual = readKnowledgeRecordSnapshotView(host.sqlite, 'node', original.id);
    if (host.isClosed() || host.nodes.get(original.id) !== original || actual.generation !== snapshot.generation
      || !sameKnowledgeRecord(original, actual.record)) throw new KnowledgeNodeActivationHeldError('stale');
    return undefined;
  });
  assertOriginal();
  if (Array.isArray(oldGroups) && oldGroups.length === selectedGroups.length && oldGroups.every((group, index) => group === selectedGroups[index])) {
    return original;
  }
  let candidate: KnowledgeNodeRecord | undefined, publication: KnowledgeRecordSnapshot | undefined;
  let acknowledgment: ReturnType<typeof prepareHomeGraphSnapshotGroupAcknowledgment> | undefined;
  const check = () => { assertOriginal(); acknowledgment?.assertCurrent(); };
  let publish: () => void = () => { throw new KnowledgeNodeActivationHeldError('stale'); };
  await host.sqlite.publishPrepared(db => {
    // JSON1 updates only this administrative field. A JS parse/stringify of
    // all metadata could round unrelated native JSON integers or decimals.
    db.run("UPDATE knowledge_nodes SET metadata = json_set(metadata, '$.homeAssistant.snapshotGroups', json(?)) WHERE id = ? AND gv_revision = ?",
      [JSON.stringify(selectedGroups), original.id, raw.gv_revision as string]);
    const rows = db.exec('SELECT * FROM knowledge_nodes WHERE id = ? LIMIT 1', [original.id]);
    publication = knowledgeRecordSnapshotFromRows('node', rows);
    const row = rows[0], values = row?.values[0];
    if (!row || !values || !publication.generation || publication.generation === snapshot.generation) {
      throw new KnowledgeNodeActivationHeldError('stale');
    }
    const mapped = mapNodeRow(row.columns, values);
    const retained = copyKnowledgeRepresentation(mapped, snapshotNodeInput(mapped));
    const preparedAcknowledgment = prepareHomeGraphSnapshotGroupAcknowledgment(original, retained);
    preparedAcknowledgment.assertCurrent();
    candidate = retained; acknowledgment = preparedAcknowledgment;
    publish = () => {
      host.nodes.set(retained.id, retained);
      preparedAcknowledgment.publish();
    };
  }, check, () => publish());
  assertKnowledgeWriteCurrent(assertMembershipCurrent); assertOwner();
  const committed = candidate;
  if (!committed) throw new KnowledgeNodeActivationHeldError('stale');
  assertKnowledgeRecordSnapshotFrame(host.sqlite, () => {
    const current = readKnowledgeRecordSnapshotView(host.sqlite, 'node', committed.id);
    if (host.isClosed() || host.nodes.get(committed.id) !== committed || current.generation !== publication?.generation
      || !sameKnowledgeRecord(committed, current.record)) throw new KnowledgeNodeActivationHeldError('stale');
    return undefined;
  });
  return committed;
}

/** Bounded ordinary writes with a synchronous guard at the all-or-none commit point. */
export async function commitGuardedKnowledgeNodeIssueWrites(
  host: KnowledgeGraphWriteHost,
  input: KnowledgeGuardedNodeIssueWrites,
  beforeWrite: () => void,
): Promise<void> {
  input = snapshotNodeInput(input);
  await host.init();
  if (input.nodes.length > 100 || input.issues.length > 100
    || new Set(input.nodes.map((node) => node.id)).size !== input.nodes.length
    || new Set(input.issues.map((issue) => issue.id)).size !== input.issues.length
    || input.nodes.some((node) => !node.id || !host.nodes.has(node.id))
    || input.issues.some((issue) => !issue.id || !host.issues.has(issue.id))) {
    throw new Error('Guarded knowledge writes require at most 100 distinct existing nodes and issues.');
  }
  const prepared = await host.prepareNodeWrites(input.nodes);
  const nodes = host.resolvePreparedWrites(prepared);
  const nodeView = new Map(host.nodes);
  for (const { record } of nodes) nodeView.set(record.id, record);
  const issues = input.issues.map((issue) => prepareKnowledgeIssueRecord({ issues: host.issues, sources: host.sources, nodes: nodeView }, issue));
  for (const issue of issues) if (!issue.preserve) host.beforeIssueWrite(issue.record);
  beforeWrite();
  host.assertPreparedWrites(prepared);
  let staged: StagedPreparedNodeWrites | undefined;
  commitKnowledgeNodeIssueWrites({
    sqlite: host.sqlite,
    nodes: host.nodes,
    issues: host.issues,
    nodeRevisions: host.nodeRevisions,
    beforeNodeWrite: host.beforeSemanticNodeWrite,
    beforePublication: () => { staged = host.stagePreparedWrites(prepared, nodes.map((_, index) => index)); },
  }, nodes, issues.filter((issue) => !issue.preserve).map((issue) => issue.record));
  nodes.forEach(({ existing, record, observationEvidence }) => { retainKnowledgeNodeObservation(existing, record, observationEvidence); });
  staged!.commit();
  await host.save();
}

export async function upsertKnowledgeSemanticEnrichmentStateRecord(
  host: KnowledgeGraphWriteHost,
  input: {
    readonly sourceId: string;
    readonly textHash?: string | undefined;
    readonly enrichedAt?: number | undefined;
    readonly metadata?: Record<string, unknown> | undefined;
  },
): Promise<KnowledgeSemanticEnrichmentStateRecord> {
  await host.init();
  if (input.metadata?.semanticSourceVersion === 2) assertKnowledgeWriteCurrent(host.declareSemanticSourceFormat);
  const record = upsertKnowledgeSemanticEnrichmentState(host.sqlite, host.semanticEnrichmentStates, input);
  await host.save();
  return record;
}

/** Stores ordinary-view readings in one save; a reading of a record that is gone is dropped. */
export async function recordKnowledgeScopeVerdicts(
  host: KnowledgeGraphWriteHost,
  verdicts: readonly KnowledgeScopeVerdict[],
): Promise<void> {
  await host.init();
  const live = verdicts.filter((verdict) => {
    const [kind, id] = splitScopeVerdictKey(verdict.key);
    return kind === 'source' ? host.sources.has(id) : kind === 'node' ? host.nodes.has(id) : kind === 'issue' ? host.issues.has(id) : false;
  });
  if (live.length === 0) return;
  // Each write moves the read epoch, so a later read takes the row as stored;
  // binding each written reading would cost one read per row for nothing.
  for (const verdict of live) writeKnowledgeScopeVerdict(host.sqlite, verdict);
  await host.save();
}

export async function upsertKnowledgeEdge(
  host: KnowledgeGraphWriteHost,
  input: KnowledgeEdgeUpsertInput,
  assertCurrent?: () => void,
): Promise<KnowledgeEdgeRecord> {
  assertKnowledgeWriteCurrent(assertCurrent);
  await host.init();
  assertKnowledgeWriteCurrent(assertCurrent);
  const existing = findKnowledgeEdge(host.edges, input);
  const record = prepareKnowledgeEdgeRecord(input, existing);
  // An edge that already says this writes nothing: no row, no change-journal entry, no save.
  if (existing && existing.weight === record.weight && JSON.stringify(existing.metadata) === JSON.stringify(record.metadata)) return existing;
  assertKnowledgeWriteCurrent(assertCurrent);
  writeKnowledgeEdgeRow(host.sqlite, record);
  host.edges.set(record.id, record);
  await host.save();
  return record;
}

export async function deleteKnowledgeEdge(host: KnowledgeGraphWriteHost, id: string): Promise<boolean> {
  await host.init();
  if (!host.edges.has(id)) return false;
  host.sqlite.run('DELETE FROM knowledge_edges WHERE id = ?', [id]);
  host.edges.delete(id);
  await host.save();
  return true;
}

export async function replaceKnowledgeEdgeRecord(
  host: KnowledgeGraphWriteHost,
  record: KnowledgeEdgeRecord,
): Promise<void> {
  await host.init();
  host.sqlite.run(`
    INSERT OR REPLACE INTO knowledge_edges (
      id, from_kind, from_id, to_kind, to_id, relation, weight, metadata, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `, [
    record.id,
    record.fromKind,
    record.fromId,
    record.toKind,
    record.toId,
    record.relation,
    record.weight,
    JSON.stringify(record.metadata),
    record.createdAt,
    record.updatedAt,
  ]);
  // The unique endpoint-tuple index makes SQL replace any other row for these endpoints.
  host.edges.set(record.id, record);
  await host.save();
}

export async function upsertKnowledgeIssue(
  host: KnowledgeGraphWriteHost,
  input: KnowledgeIssueUpsertInput,
  mutation?: KnowledgeIssueOperatorMutation,
): Promise<KnowledgeIssueRecord> {
  await host.init();
  const { record, preserve } = prepareKnowledgeIssueRecord({ issues: host.issues, sources: host.sources, nodes: host.nodes }, input, mutation);
  if (preserve) return record;
  host.beforeIssueWrite(record);
  writeKnowledgeIssueRow(host.sqlite, record);
  host.issues.set(record.id, record);
  await host.save();
  return record;
}

/**
 * Replaces one producer family's issues with `inputs`. An issue whose content is
 * what the input says is not rewritten, and the family's other issues are removed
 * (only those about `scope.sourceIds` when given, so a pass over one source leaves
 * the rest alone). Resolved and operator-reviewed issues stay. All of it is one
 * save, and none when nothing changed.
 */
export async function replaceKnowledgeIssues(
  host: KnowledgeGraphWriteHost,
  inputs: readonly KnowledgeIssueUpsertInput[],
  family?: string,
  scope?: { readonly sourceIds: ReadonlySet<string> },
): Promise<KnowledgeIssueRecord[]> {
  return host.batch(async () => {
    const current: KnowledgeIssueRecord[] = [];
    const activeIds = new Set<string>();
    for (const input of inputs) {
      const existing = input.id ? host.issues.get(input.id) : undefined;
      if (existing && issueSays(existing, input)) {
        activeIds.add(existing.id);
        current.push(existing);
        continue;
      }
      const record = await upsertKnowledgeIssue(host, input);
      activeIds.add(record.id);
      current.push(record);
    }
    if (family) {
      let removed = false;
      for (const issue of [...host.issues.values()]) {
        if (knowledgeIssueFamily(issue) !== family) continue;
        if (scope && !(issue.sourceId !== undefined && scope.sourceIds.has(issue.sourceId))) continue;
        if (activeIds.has(issue.id) || issue.status === 'resolved' || operatorReviewed(issue)) continue;
        host.sqlite.run('DELETE FROM knowledge_issues WHERE id = ?', [issue.id]);
        host.issues.delete(issue.id);
        removed = true;
      }
      if (removed) await host.save();
    }
    return current;
  });
}

export async function replaceKnowledgeIssueRecord(
  host: KnowledgeGraphWriteHost,
  record: KnowledgeIssueRecord,
): Promise<void> {
  await host.init();
  const lifecycle = prepareKnowledgeIssueUpsert(host.issues.get(record.id), record, undefined, true);
  if (lifecycle.preserve) return;
  record = { ...record, status: lifecycle.status, metadata: lifecycle.metadata };
  host.beforeIssueWrite(record);
  host.sqlite.run(`
    INSERT OR REPLACE INTO knowledge_issues (
      id, severity, code, message, status, source_id, node_id, metadata, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `, [
    record.id,
    record.severity,
    record.code,
    record.message,
    record.status,
    record.sourceId ?? null,
    record.nodeId ?? null,
    JSON.stringify(record.metadata),
    record.createdAt,
    record.updatedAt,
  ]);
  host.issues.set(record.id, record);
  await host.save();
}

export async function upsertKnowledgeExtraction(
  host: KnowledgeGraphWriteHost,
  input: KnowledgeExtractionUpsertInput,
  assertCurrent?: () => void,
): Promise<KnowledgeExtractionRecord> {
  assertKnowledgeWriteCurrent(assertCurrent);
  await host.init();
  assertKnowledgeWriteCurrent(assertCurrent);
  const existing = input.id
    ? host.extractions.get(input.id)
    : host.getExtractionBySourceId(input.sourceId);
  const record = prepareKnowledgeExtractionRecord(input, existing, host.sources.get(input.sourceId));
  assertKnowledgeWriteCurrent(assertCurrent);
  writeKnowledgeExtractionRow(host.sqlite, record);
  // The unique source_id index makes SQL replace any other row for this source.
  host.extractions.set(record.id, record);
  await host.save();
  return record;
}
