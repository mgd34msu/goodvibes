import type { ArtifactOriginalObservation } from '../artifacts/types.js';
import { withConfiguredDecisionModelPolicy } from '../runtime/decision-policy.js';
import {
  SQLiteStore,
  type ExpectedKnowledgeRecordReadsetInput,
  type PersistedKnowledgeRecordSelector,
} from '../state/sqlite-store.js';
import { summarizeError } from '../utils/error-display.js';
import { logger } from '../utils/logger.js';
import { revisionSource, type RevisionSource } from '../utils/revision.js';
import type { NativeWorkExecutionStorage } from '../workflow/work-ledger/native-execution-types.js';
import type { NativeConversationStorage } from '../workflow/work-ledger/native-intake-types.js';
import { snapshotNodeInput } from './activation/projection.js';
import { KnowledgeNodeActivationHeldError, type KnowledgeNodeActivationOptions } from './activation/types.js';
import { cleanupKnowledgeArtifact, retireKnowledgeArtifactCleanup, type ArtifactCleanupResult } from './artifact-reference-ensemble.js';
import type { KnowledgeArtifactReferenceOwner } from './artifact-reference-owner.js';
import { projectKnowledgeSpaceId } from './spaces.js';
import { resolveKnowledgeDbPath, type KnowledgeStoreConfig, type KnowledgeStoreFamily } from './store-config.js';
import type { KnowledgeEdgeGenerationSnapshot } from './store-edge-generations.js';
import { findKnowledgeEdge } from './store-edge-writes.js';
import type { GeneratedProjectionIdentity } from './store-generated-projection-selector.js';
import * as graphWrites from './store-graph-writes.js';
import type { HomeGraphNodeSelector } from './store-homegraph-node-selector.js';
import type { HomeGraphSourceSelector } from './store-homegraph-source-selector.js';
import {
  applyKnowledgeImport,
  assertKnowledgeImportRecordSizes,
  type KnowledgeImportInput,
  type KnowledgeImportReceipt,
  type PrepareKnowledgeImportGraph,
} from './store-import.js';
import { extractionSourceKey } from './store-indexed-map.js';
import { commitGuardedKnowledgeIssueReplacement } from './store-issue-replacement.js';
import type { KnowledgeIssueOperatorMutation } from './store-lifecycle-authority.js';
import * as lifecycle from './store-native-lifecycle.js';
import type { NativeRequestChange } from './store-native-lifecycle.js';
import * as nodeActivation from './store-node-activation.js';
import type { KnowledgePreparedNodeWrites } from './store-node-activation.js';
import type { KnowledgeNodeMutationContext } from './store-node-authority.js';
import { listKnowledgeNodeRevisions, mergeKnowledgeNodes } from './store-node-history.js';
import type { KnowledgeGuardedNodeIssueWrites } from './store-node-issue-writes.js';
import * as opWrites from './store-operational-writes.js';
import type { PlanningSourceIdentity } from './store-planning-source-selector.js';
import * as readOps from './store-read.js';
import * as recordDelete from './store-record-delete.js';
import { captureKnowledgeStoreInput, copyKnowledgeRepresentation } from './store-record-representation.js';
import type { KnowledgeRecordSnapshot } from './store-record-snapshot.js';
import { upsertKnowledgeRefinementTask } from './store-refinement.js';
import { completeKnowledgeScheduleRun, deleteKnowledgeSchedule, upsertKnowledgeSchedule, type KnowledgeScheduleRunWrite } from './store-schedules.js';
import type { KnowledgeScopeVerdict } from './store-scope-verdicts.js';
import type { SemanticFactSelector } from './store-semantic-fact-selector.js';
import type { SemanticIssueSelector, SemanticNodeSelector } from './store-semantic-node-selector.js';
import * as snapshotOps from './store-snapshots.js';
import type { KnowledgeSourceSnapshot, KnowledgeSourceWriteResult } from './store-source-generation.js';
import * as sourceWrites from './store-source-writes.js';
import { deleteKnowledgeSpaceRows, planKnowledgeSpaceDeleteRows, type KnowledgeSpaceDeleteResult } from './store-space-delete.js';
import { createKnowledgeTables } from './store-table-specs.js';
import type { KnowledgeWorkLedgerStorage } from './store-work-ledger.js';
import {
  countWorkPlanTasksByPlanInSpace,
  listWorkPlanTaskRecordIds,
  type WorkPlanTaskCommit,
  type WorkPlanTaskCommitResult,
  type WorkPlanTaskView,
} from './store-work-plan-tasks.js';
import type {
  KnowledgeConsolidationCandidateRecord, KnowledgeConsolidationCandidateUpsertInput,
  KnowledgeConsolidationReportRecord, KnowledgeConsolidationReportUpsertInput,
  KnowledgeEdgeRecord, KnowledgeEdgeUpsertInput,
  KnowledgeExtractionRecord, KnowledgeExtractionUpsertInput,
  KnowledgeIssueRecord, KnowledgeIssueUpsertInput,
  KnowledgeItemView, KnowledgeJobRunRecord, KnowledgeJobRunUpsertInput,
  KnowledgeNodeRecord, KnowledgeNodeRevisionRecord, KnowledgeNodeUpsertInput,
  KnowledgeRefinementTaskFilter, KnowledgeRefinementTaskRecord, KnowledgeRefinementTaskUpsertInput,
  KnowledgeScheduleRecord, KnowledgeScheduleUpsertInput,
  KnowledgeSemanticEnrichmentStateRecord, KnowledgeSourceRecord, KnowledgeSourceUpsertInput,
  KnowledgeStatus, KnowledgeUsageRecord, KnowledgeUsageUpsertInput,
} from './types.js';

export type { KnowledgePreparedNodeWrites } from './store-node-activation.js';
export { MAX_RETAINED_CONSOLIDATION_REPORTS, MAX_RETAINED_JOB_RUNS } from './store-operational-writes.js';
export type { NativeRequestChange } from './store-native-lifecycle.js';

/** Only actual native commits populate this registry; no serialized receipt can do so. */
export function hasKnowledgeNodePublication(
  store: KnowledgeStore,
  record: KnowledgeNodeRecord,
  previous: KnowledgeNodeRecord | undefined,
): boolean {
  return lifecycle.hasNativeNodePublication(store, record, previous);
}

/** The actual native SQL publication image, including a pending batch write.
 * This is an expected row only; semantic admission still requires that exact
 * complete row to be present in the current persisted image. */
export function knowledgeNodePublicationGeneration(
  store: KnowledgeStore,
  record: KnowledgeNodeRecord,
  previous: KnowledgeNodeRecord | undefined,
): string | null {
  return lifecycle.getNativeNodePublicationGeneration(store, record, previous);
}

export class KnowledgeStore {
  private readonly sqlite: SQLiteStore;
  readonly #revisionSource = revisionSource('knowledge store', () => this.sqlite.contentRevision());
  private readonly dbPath: string;
  private readonly nodeActivationScope = Object.freeze({});
  private readonly nodeActivationConfidenceFloor: number | undefined;
  private ready = false;
  private closed = false;
  private closePromise: Promise<void> | undefined;
  private readonly nativeFormats: lifecycle.NativeFormatDeclarers;
  private readonly nativeStorages = new lifecycle.NativeStorageHandles();
  private initPromise: Promise<void> | null = null;
  /** SQLite's count of other connections' commits at open or at the last refreshIfChanged(). */
  private seenDataVersion = -1;
  // The SQLite file is the one owner of every row. Each table reads it and
  // keeps only a decode memo checked against the stored row, so a row another
  // process committed or a write that rolled back reads as stored
  // (store-row-table.ts). Writers write rows; `set` only binds the written
  // record to its row so later reads return that same object.
  readonly #tables = createKnowledgeTables(() => this.sqlite);
  private readonly sources = this.#tables.sources;
  private readonly nodes = this.#tables.nodes;
  private readonly edges = this.#tables.edges;
  private readonly issues = this.#tables.issues;
  private readonly extractions = this.#tables.extractions;
  private readonly jobRuns = this.#tables.jobRuns;
  private readonly refinementTasks = this.#tables.refinementTasks;
  private readonly usageRecords = this.#tables.usageRecords;
  /** Usage rows as last counted plus what appendUsageRecords wrote since; undefined until first counted. */
  readonly #usageCount: { value: number | undefined } = { value: undefined };
  private readonly consolidationCandidates = this.#tables.consolidationCandidates;
  private readonly consolidationReports = this.#tables.consolidationReports;
  private readonly schedules = this.#tables.schedules;
  private readonly nodeRevisions = this.#tables.nodeRevisions;
  private readonly semanticEnrichmentStates = this.#tables.semanticEnrichmentStates;
  /** Stored ordinary-view readings by `kind:id`; see getScopeVerdict. */
  private readonly scopeVerdicts = this.#tables.scopeVerdicts;

  /**
   * The construction every production site uses: the family is required here, so
   * a site that forgets to declare it fails to compile instead of opening a
   * store that nothing checks against the family's database file.
   */
  static forFamily(config: KnowledgeStoreConfig & { readonly family: KnowledgeStoreFamily }): KnowledgeStore {
    return new KnowledgeStore(config);
  }

  constructor(config: KnowledgeStoreConfig) {
    this.dbPath = resolveKnowledgeDbPath(config);
    if (config.nodeAutoAcceptConfidence !== undefined && (!Number.isFinite(config.nodeAutoAcceptConfidence) || config.nodeAutoAcceptConfidence < 0 || config.nodeAutoAcceptConfidence > 100)) {
      throw new RangeError('nodeAutoAcceptConfidence must be a finite 0-100 owner restriction.');
    }
    this.nodeActivationConfidenceFloor = config.nodeAutoAcceptConfidence;
    this.nativeFormats = lifecycle.createNativeFormatDeclarers(config);
    this.sqlite = new SQLiteStore(this.dbPath, {
      beforePersist: this.nativeFormats.beforePersist,
      ...(this.nativeFormats.beforeInitialRead ? { beforeInitialRead: this.nativeFormats.beforeInitialRead } : {}),
    });
    lifecycle.registerNativeStoreCore(this, { sqlite: this.sqlite, path: this.dbPath, nodes: this.nodes, closed: () => this.closed });
    lifecycle.registerHomeGraphSnapshotGroupWriter(
      this,
      (original, groups, assertCurrent) => graphWrites.updateHomeGraphSnapshotGroupsRow(this.graphWriteHost(), original, groups, assertCurrent),
    );
    lifecycle.registerNativeNodePublicationOwner(this);
    void this.init().catch((error: unknown) => {
      logger.error('[knowledge-store] initialization failed', { path: this.dbPath, error: summarizeError(error) });
    });
  }

  get isReady(): boolean { return this.ready; }
  get storagePath(): string { return this.dbPath; }
  private asReadView(): readOps.KnowledgeStoreReadView { return this as unknown as readOps.KnowledgeStoreReadView; }
  private asRecordDeleteView(): recordDelete.KnowledgeRecordDeleteView { return this as unknown as recordDelete.KnowledgeRecordDeleteView; }

  private snapshotView(): snapshotOps.KnowledgeSnapshotView {
    return {
      sqlite: this.sqlite, isClosed: () => this.closed, sources: this.sources, nodes: this.nodes,
      issues: this.issues, refinementTasks: this.refinementTasks, semanticEnrichmentStates: this.semanticEnrichmentStates,
    };
  }

  private sourceWriteHost(): sourceWrites.KnowledgeSourceWriteHost {
    return {
      sqlite: this.sqlite, sources: this.sources, isClosed: () => this.closed, isReady: () => this.ready,
      init: () => this.init(), save: () => this.save(),
      getSourceByCanonicalUri: (uri) => this.getSourceByCanonicalUri(uri), asRecordDeleteView: () => this.asRecordDeleteView(),
    };
  }

  private graphWriteHost(): graphWrites.KnowledgeGraphWriteHost {
    return {
      owner: this, sqlite: this.sqlite, sources: this.sources, nodes: this.nodes, edges: this.edges,
      issues: this.issues, extractions: this.extractions, nodeRevisions: this.nodeRevisions,
      semanticEnrichmentStates: this.semanticEnrichmentStates, isClosed: () => this.closed,
      init: () => this.init(), save: () => this.save(), batch: (op) => this.batch(op),
      beforeSemanticNodeWrite: this.nativeFormats.beforeSemanticNodeWrite,
      beforeIssueWrite: this.nativeFormats.beforeIssueWrite,
      declareSemanticSourceFormat: this.nativeFormats.declareSemanticSourceFormat,
      getNodeByKindAndSlug: (kind, slug) => this.getNodeByKindAndSlug(kind, slug),
      getExtractionBySourceId: (sourceId) => this.getExtractionBySourceId(sourceId),
      prepareNodeWrites: (inputs, options) => this.prepareNodeWrites(inputs, options),
      prepareActivationPass: (drafts, options) => nodeActivation.prepareNodeActivationPass(
        this, drafts, options, this.nodeActivationConfidenceFloor, this.nodeActivationScope,
      ),
      resolvePreparedWrite: (prepared, index) => nodeActivation.preparedNodeWrite(this, prepared, index, this.nodeActivationScope),
      resolvePreparedWrites: (prepared) => nodeActivation.preparedNodeWrites(this, prepared, this.nodeActivationScope),
      assertPreparedWrites: (prepared) => nodeActivation.assertPreparedNodeWrites(this, prepared, this.nodeActivationScope),
      stagePreparedWrites: (prepared, indices) => nodeActivation.stagePreparedNodeWrites(prepared, indices, this.sqlite),
      restorationGuard: (record) => nodeActivation.knowledgeNodeRestorationGuard(this, record, this.nodeActivationScope),
    };
  }

  private operationalWriteHost(): opWrites.KnowledgeOperationalWriteHost {
    return {
      sqlite: this.sqlite, jobRuns: this.jobRuns, usageRecords: this.usageRecords, usageCount: this.#usageCount,
      consolidationCandidates: this.consolidationCandidates, consolidationReports: this.consolidationReports,
      init: () => this.init(), save: () => this.save(),
      getConsolidationCandidateBySubject: (subjectKind, subjectId, candidateType) => (
        this.getConsolidationCandidateBySubject(subjectKind, subjectId, candidateType)
      ),
    };
  }

  async init(): Promise<void> {
    if (this.closed) throw new Error('KnowledgeStore is closed');
    if (this.ready) return;
    if (this.initPromise) return this.initPromise;
    this.initPromise = this.initialize();
    try { await this.initPromise; } finally { this.initPromise = null; }
  }

  /** Told after every committed write to a native request, off the commit stack. Returns the unsubscribe. */
  onNativeRequestChange(listener: (change: NativeRequestChange) => void): () => void {
    return this.nativeStorages.onNativeRequestChange(listener);
  }

  /** Trusted native host only. The runtime must not expose this storage capability. */
  async openNativeWorkExecutionStorage(projectId: string): Promise<NativeWorkExecutionStorage> {
    await this.init();
    if (this.closed) throw new Error('KnowledgeStore is closed');
    return this.nativeStorages.openNativeWorkExecutionStorage(this.sqlite, projectId, this.nativeFormats);
  }

  /** Host-owned conversation capture shares the ledger's coordinated database. */
  async openNativeConversationStorage(projectId: string): Promise<NativeConversationStorage> {
    await this.init();
    if (this.closed) throw new Error('KnowledgeStore is closed');
    return this.nativeStorages.openNativeConversationStorage(this.sqlite, projectId, this.nativeFormats);
  }

  /** Trusted host seam: reuses this owner's coordinated database. */
  async openWorkLedgerStorage(projectId: string): Promise<KnowledgeWorkLedgerStorage> {
    await this.init();
    if (this.closed) throw new Error('KnowledgeStore is closed');
    return this.nativeStorages.openWorkLedgerStorage(this.sqlite, projectId, this.nativeFormats);
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    const artifactCleanup = retireKnowledgeArtifactCleanup(this);
    const drains = this.nativeStorages.closeAll();
    this.closePromise = (async () => {
      await this.initPromise?.catch(() => {});
      await Promise.all(drains);
      await this.sqlite.settled();
      await artifactCleanup;
      // Work that passed init() before the close and touches SQL afterwards
      // is told what actually happened, not "not initialized".
      this.sqlite.close('KnowledgeStore is closed');
      this.ready = false;
    })();
    return this.closePromise;
  }

  /** Cleanup reads every configured native reference family under its original owner. */
  cleanupUnreferencedArtifact(observation: ArtifactOriginalObservation): Promise<ArtifactCleanupResult> {
    return cleanupKnowledgeArtifact(this, observation);
  }

  /** Resolves true when another process committed to the knowledge file since open or the previous call. */
  refreshIfChanged(): Promise<boolean> {
    if (!this.ready || this.closed) return Promise.resolve(false);
    const version = this.sqlite.dataVersion();
    const changed = version !== this.seenDataVersion;
    this.seenDataVersion = version;
    return Promise.resolve(changed);
  }

  /** Every change of the knowledge content as a revision source, whole store. */
  get revisionSource(): RevisionSource { return this.#revisionSource; }

  status(): KnowledgeStatus { return readOps.getKnowledgeStoreStatus(this.asReadView()); }

  /** Decoded records this process holds for reuse, for MemoryGovernor cache visibility. */
  retainedEntryCount(): number {
    let total = 0;
    for (const table of Object.values(this.#tables)) total += table.retainedCount;
    return total;
  }

  /** Hands memory back under pressure without losing a row. Nothing in the file is touched. */
  releaseMemory(level: 'floor' | 'flush'): void {
    for (const table of Object.values(this.#tables)) table.releaseDerived();
    if (level === 'flush' && this.sqlite.isReady) this.sqlite.exec('PRAGMA shrink_memory');
  }

  async batch<T>(operation: () => Promise<T>): Promise<T> {
    await this.init();
    return this.sqlite.batch(operation);
  }

  /** Commits what the calling operation wrote (it is committed at the end of the turn in any case). */
  private async save(): Promise<void> { await this.sqlite.save(); }

  listSources(limit = 100): KnowledgeSourceRecord[] { return readOps.listKnowledgeSources(this.asReadView(), limit); }
  listSourcesInSpace(spaceId: string): KnowledgeSourceRecord[] { return readOps.listKnowledgeSourcesInSpace(this.asReadView(), spaceId); }
  listNodes(limit = 100): KnowledgeNodeRecord[] { return readOps.listKnowledgeNodes(this.asReadView(), limit); }
  /** One bounded page of sources (insertion order, no full materialization). */
  listSourcesPage(offset: number, limit: number): KnowledgeSourceRecord[] { return readOps.pageKnowledgeSources(this.asReadView(), offset, limit); }
  /** One bounded page of nodes (insertion order, no full materialization). */
  listNodesPage(offset: number, limit: number): KnowledgeNodeRecord[] { return readOps.pageKnowledgeNodes(this.asReadView(), offset, limit); }
  /** Single-pass cursor over stored sources in stored order; writes made while it runs do not disturb it. */
  iterateSources(): IterableIterator<KnowledgeSourceRecord> { return this.sources.values(); }
  /** Single-pass cursor over nodes. See {@link iterateSources}. */
  iterateNodes(): IterableIterator<KnowledgeNodeRecord> { return this.nodes.values(); }
  listNodesInSpace(spaceId: string): KnowledgeNodeRecord[] { return readOps.listKnowledgeNodesInSpace(this.asReadView(), spaceId); }
  listEdges(): KnowledgeEdgeRecord[] { return readOps.listKnowledgeEdges(this.asReadView()); }
  /** The edge with these endpoints and relation, if one is held (an indexed in-memory lookup). */
  findEdge(endpoints: Pick<KnowledgeEdgeUpsertInput, 'fromKind' | 'fromId' | 'toKind' | 'toId' | 'relation'>): KnowledgeEdgeRecord | undefined {
    return findKnowledgeEdge(this.edges, endpoints);
  }
  listIssues(limit = 100): KnowledgeIssueRecord[] { return readOps.listKnowledgeIssues(this.asReadView(), limit); }
  listIssuesInSpace(spaceId: string): KnowledgeIssueRecord[] { return readOps.listKnowledgeIssuesInSpace(this.asReadView(), spaceId); }
  listExtractions(limit = 100): KnowledgeExtractionRecord[] { return readOps.listKnowledgeExtractions(this.asReadView(), limit); }
  listExtractionsInSpace(spaceId: string): KnowledgeExtractionRecord[] { return readOps.listKnowledgeExtractionsInSpace(this.asReadView(), spaceId); }
  listExtractionsForSources(sourceIds: ReadonlySet<string>): KnowledgeExtractionRecord[] { return readOps.listKnowledgeExtractionsForSources(this.asReadView(), sourceIds); }
  listJobRuns(limit = 100, jobId?: string): KnowledgeJobRunRecord[] { return readOps.listKnowledgeJobRuns(this.asReadView(), limit, jobId); }
  listRefinementTasks(limit = 100, input: KnowledgeRefinementTaskFilter = {}): KnowledgeRefinementTaskRecord[] { return readOps.listKnowledgeRefinementTasks(this.asReadView(), limit, input); }
  listUsageRecords(limit = 100, input: {
    readonly targetKind?: KnowledgeUsageRecord['targetKind'] | undefined;
    readonly targetId?: string | undefined;
    readonly usageKind?: KnowledgeUsageRecord['usageKind'] | undefined;
  } = {}): KnowledgeUsageRecord[] { return readOps.listKnowledgeUsageRecords(this.asReadView(), limit, input); }
  listConsolidationCandidates(limit = 100, input: {
    readonly status?: KnowledgeConsolidationCandidateRecord['status'] | undefined;
    readonly subjectKind?: KnowledgeConsolidationCandidateRecord['subjectKind'] | undefined;
    readonly subjectId?: string | undefined;
  } = {}): KnowledgeConsolidationCandidateRecord[] { return readOps.listKnowledgeConsolidationCandidates(this.asReadView(), limit, input); }
  listConsolidationReports(limit = 100): KnowledgeConsolidationReportRecord[] { return readOps.listKnowledgeConsolidationReports(this.asReadView(), limit); }
  listSchedules(limit = 100): KnowledgeScheduleRecord[] { return readOps.listKnowledgeSchedules(this.asReadView(), limit); }

  getSource(id: string): KnowledgeSourceRecord | null { return readOps.getKnowledgeSource(this.asReadView(), id); }
  getNode(id: string): KnowledgeNodeRecord | null { return readOps.getKnowledgeNode(this.asReadView(), id); }
  getIssue(id: string): KnowledgeIssueRecord | null { return readOps.getKnowledgeIssue(this.asReadView(), id); }
  getExtraction(id: string): KnowledgeExtractionRecord | null { return readOps.getKnowledgeExtraction(this.asReadView(), id); }
  getExtractionBySourceId(sourceId: string): KnowledgeExtractionRecord | null { return readOps.getKnowledgeExtractionBySourceId(this.asReadView(), sourceId); }
  getJobRun(id: string): KnowledgeJobRunRecord | null { return readOps.getKnowledgeJobRun(this.asReadView(), id); }
  getRefinementTask(id: string): KnowledgeRefinementTaskRecord | null { return readOps.getKnowledgeRefinementTask(this.asReadView(), id); }
  getUsageRecord(id: string): KnowledgeUsageRecord | null { return readOps.getKnowledgeUsageRecord(this.asReadView(), id); }
  getConsolidationCandidate(id: string): KnowledgeConsolidationCandidateRecord | null { return readOps.getKnowledgeConsolidationCandidate(this.asReadView(), id); }
  getConsolidationCandidateBySubject(
    subjectKind: KnowledgeConsolidationCandidateRecord['subjectKind'],
    subjectId: string,
    candidateType: KnowledgeConsolidationCandidateRecord['candidateType'],
  ): KnowledgeConsolidationCandidateRecord | null {
    return readOps.getKnowledgeConsolidationCandidateBySubject(this.asReadView(), subjectKind, subjectId, candidateType);
  }
  getConsolidationReport(id: string): KnowledgeConsolidationReportRecord | null { return readOps.getKnowledgeConsolidationReport(this.asReadView(), id); }
  getSchedule(id: string): KnowledgeScheduleRecord | null { return readOps.getKnowledgeSchedule(this.asReadView(), id); }
  getSourceByCanonicalUri(canonicalUri: string): KnowledgeSourceRecord | null { return readOps.getKnowledgeSourceByCanonicalUri(this.asReadView(), canonicalUri); }
  getNodeByKindAndSlug(kind: KnowledgeNodeRecord['kind'], slug: string): KnowledgeNodeRecord | null { return readOps.getKnowledgeNodeByKindAndSlug(this.asReadView(), kind, slug); }
  edgesFor(kind: KnowledgeEdgeRecord['fromKind'] | KnowledgeEdgeRecord['toKind'], id: string): KnowledgeEdgeRecord[] { return readOps.edgesForKnowledgeStore(this.asReadView(), kind, id); }
  getItem(id: string): KnowledgeItemView | null { return readOps.getKnowledgeItem(this.asReadView(), id); }

  /** Call init() before reading a detached snapshot of the actual stored row. */
  getSourceSnapshot(selector: { readonly id: string } | { readonly canonicalUri: string }): KnowledgeSourceSnapshot { return snapshotOps.readKnowledgeSourceSnapshotView(this.sqlite, selector); }
  /** Resolve current or historical planning IDs from the actual persisted tuple. */
  getPlanningSourceSnapshot(identity: PlanningSourceIdentity): KnowledgeSourceSnapshot { return snapshotOps.readKnowledgePlanningSourceSnapshotView(this.sqlite, identity); }

  /** One consistent read of a work plan's rows (see store-work-plan-tasks.ts). */
  readWorkPlan<T>(spaceId: string, workPlanId: string, read: (view: WorkPlanTaskView) => T): Promise<T> { return sourceWrites.readKnowledgeWorkPlan(this.sourceWriteHost(), spaceId, workPlanId, read); }
  /** The same read without waiting: for a caller that cannot await. Throws when the store has not opened yet. */
  readWorkPlanNow<T>(spaceId: string, workPlanId: string, read: (view: WorkPlanTaskView) => T): T { return sourceWrites.readKnowledgeWorkPlanNow(this.sourceWriteHost(), spaceId, workPlanId, read); }
  /** Read and change a work plan in one immediate transaction. */
  commitWorkPlan<T>(spaceId: string, workPlanId: string, decide: (view: WorkPlanTaskView) => WorkPlanTaskCommit<T>): Promise<WorkPlanTaskCommitResult<T>> { return sourceWrites.commitKnowledgeWorkPlan(this.sourceWriteHost(), spaceId, workPlanId, decide); }
  /** Live work-plan task rows in one space, counted per plan and keyed by work plan id. */
  async countWorkPlanTasks(spaceId: string): Promise<ReadonlyMap<string, number>> { await this.init(); return countWorkPlanTasksByPlanInSpace(this.sqlite, spaceId); }
  /** The legacy-import record ids of a project's work-plan tasks. */
  listWorkPlanTaskImportIds(projectId: string): readonly string[] { return listWorkPlanTaskRecordIds(this.sqlite, projectKnowledgeSpaceId(projectId)); }
  /** A record the work-ledger legacy import captures by id: a knowledge source or work-plan task row. */
  getLegacyImportRecord(id: string): { readonly source: unknown; readonly generation: string | null } { return sourceWrites.readLegacyImportRecord(this.sqlite, id); }

  getSemanticFactIdentityCandidates(selector: SemanticFactSelector): readonly KnowledgeNodeRecord[] { return snapshotOps.readSemanticFactIdentityCandidates(this.snapshotView(), selector); }
  getSemanticFactCandidates(selector: SemanticFactSelector): readonly KnowledgeNodeRecord[] { return snapshotOps.readSemanticFactCandidates(this.snapshotView(), selector); }
  getHomeGraphNodeCandidates(selector: HomeGraphNodeSelector): readonly KnowledgeNodeRecord[] { return snapshotOps.readHomeGraphNodeCandidates(this.snapshotView(), selector); }
  getHomeGraphSourceCandidates(selector: HomeGraphSourceSelector): readonly KnowledgeSourceRecord[] { return snapshotOps.readHomeGraphSourceCandidates(this.snapshotView(), selector); }
  getSemanticNodeCandidates(selector: SemanticNodeSelector): readonly KnowledgeNodeRecord[] { return snapshotOps.readSemanticNodeCandidates(this.snapshotView(), selector); }
  getSemanticIssueCandidates(selector: SemanticIssueSelector): readonly KnowledgeIssueRecord[] { return snapshotOps.readSemanticIssueCandidates(this.snapshotView(), selector); }
  getSemanticRefinementTaskCandidates(spaceId: string, gapId: string): readonly KnowledgeRefinementTaskRecord[] { return snapshotOps.readSemanticRefinementTaskCandidates(this.snapshotView(), spaceId, gapId); }
  getGeneratedProjectionSourceSnapshot(identity: GeneratedProjectionIdentity): KnowledgeSourceSnapshot { return snapshotOps.readGeneratedProjectionSourceSnapshot(this.sqlite, identity); }
  /** Batch only synchronous guard reads, never evidence across an await/write. */
  assertRecordSnapshotFrame(assertion: () => undefined): void { snapshotOps.assertKnowledgeRecordSnapshotFrame(this.sqlite, assertion); }
  /** Detached complete SQL row for semantic admission; numeric views confer no authority. */
  getRecordSnapshot(kind: 'node' | 'extraction', id: string): KnowledgeRecordSnapshot { return snapshotOps.readKnowledgeRecordSnapshotView(this.sqlite, kind, id); }
  getEdgeSnapshot(id: string): KnowledgeRecordSnapshot<KnowledgeEdgeRecord> { return snapshotOps.readKnowledgeEdgeSnapshot(this.sqlite, id); }
  getEdgeSnapshots(): readonly KnowledgeRecordSnapshot<KnowledgeEdgeRecord>[] { return snapshotOps.readKnowledgeEdgeSnapshots(this.sqlite); }
  /** All physical endpoints and complete raw generations, without semantic views. */
  getEdgeGenerationSnapshots(): readonly KnowledgeEdgeGenerationSnapshot[] { return snapshotOps.readKnowledgeEdgeGenerationSnapshots(this.sqlite); }
  getEdgeWindowGeneration(keys: readonly string[], incidentKeys?: readonly string[], includeUnselectedEndpoints = false): string { return snapshotOps.readKnowledgeEdgeWindowGeneration(this.sqlite, keys, incidentKeys, includeUnselectedEndpoints); }
  /** Opaque full-row entity fingerprint. Possessing it does not grant authority. */
  getSourceGeneration(id: string): string | null { return this.sqlite.readPersistedRowGeneration('knowledge_sources', 'id', id); }
  getRecordGeneration(kind: 'node' | 'extraction', id: string): string | null { return this.sqlite.readPersistedRowGeneration(kind === 'node' ? 'knowledge_nodes' : 'knowledge_extractions', 'id', id); }
  getRecordGenerations(selectors: readonly PersistedKnowledgeRecordSelector[]): readonly (string | null)[] { return this.sqlite.readPersistedRecordGenerations(selectors); }
  getEdgeGenerations(ids: readonly string[]): readonly (string | null)[] { return this.sqlite.readPersistedEdgeGenerations(ids); }
  getNodeActivationCache(nodeId: string) { return this.sqlite.readPersistedNodeActivationCache(nodeId); }
  /** Native activation reuse compares only actual persisted row versions. */
  getNodeActivationState(nodeId: string, selectors: readonly PersistedKnowledgeRecordSelector[], observation: string | null) { return this.sqlite.readPersistedNodeActivationState(nodeId, selectors, observation); }
  captureExpectedRecordReadset(selectors: readonly PersistedKnowledgeRecordSelector[]) { return this.sqlite.captureExpectedRecordReadset(selectors); }
  captureExpectedRecordReadsets(groups: readonly (readonly PersistedKnowledgeRecordSelector[])[]) { return this.sqlite.captureExpectedRecordReadsets(groups); }
  matchesExpectedRecordReadsets(inputs: readonly ExpectedKnowledgeRecordReadsetInput[]): readonly boolean[] { return this.sqlite.matchesExpectedRecordReadsets(inputs); }

  /** Compare and write synchronously after init; a hold has no durable effects. */
  upsertSourceIfCurrent(input: KnowledgeSourceUpsertInput, expectedGeneration: string | null): Promise<KnowledgeSourceWriteResult> {
    return sourceWrites.upsertKnowledgeSourceIfCurrent(this.sourceWriteHost(), input, expectedGeneration);
  }
  /** Internal semantic-publication restriction; not an execution permission. */
  captureSourcePublication(): () => void { return this.sqlite.captureObservation(); }
  /** Publish a bounded owner-selected source set in one existing coordinated transaction. */
  upsertOwnedCanonicalSources(
    writes: readonly { readonly input: KnowledgeSourceUpsertInput; readonly generation: string | null }[],
    assertCurrent: () => void,
    published: (sources: readonly KnowledgeSourceSnapshot[], successor: () => void) => void,
  ): Promise<readonly KnowledgeSourceSnapshot[]> {
    return sourceWrites.upsertOwnedCanonicalKnowledgeSources(this.sourceWriteHost(), writes, assertCurrent, published);
  }
  /** Canonical source-clock storage for planning artifacts, with numeric read compatibility. */
  upsertCanonicalSource(input: KnowledgeSourceUpsertInput): Promise<KnowledgeSourceRecord> { return sourceWrites.upsertCanonicalKnowledgeSource(this.sourceWriteHost(), input); }
  upsertSource(input: KnowledgeSourceUpsertInput, assertCurrent?: () => void): Promise<KnowledgeSourceRecord> { return sourceWrites.upsertKnowledgeSource(this.sourceWriteHost(), input, assertCurrent); }
  async deleteSource(id: string): Promise<boolean> {
    await this.init();
    const deleted = recordDelete.deleteKnowledgeSourceRecord(this.asRecordDeleteView(), id);
    if (deleted) await this.save();
    return deleted;
  }
  replaceSourceRecord(record: KnowledgeSourceRecord): Promise<void> { return sourceWrites.replaceKnowledgeSourceRecord(this.sourceWriteHost(), record); }

  /** Read-only preflight; upsertNode independently rechecks at the final write. */
  async assertNodeMutation(input: KnowledgeNodeUpsertInput): Promise<void> {
    await this.init();
    graphWrites.prepareKnowledgeNodeMutation(this.graphWriteHost(), input);
  }

  /** Prepare a complete semantic write pass before any affected persistence. */
  async prepareNodeWrites(inputs: readonly KnowledgeNodeUpsertInput[], options: KnowledgeNodeActivationOptions = {}): Promise<KnowledgePreparedNodeWrites> {
    return withConfiguredDecisionModelPolicy(() => this.prepareNodeWritesOwned(inputs, options));
  }

  private async prepareNodeWritesOwned(inputs: readonly KnowledgeNodeUpsertInput[], options: KnowledgeNodeActivationOptions = {}): Promise<KnowledgePreparedNodeWrites> {
    const snapshots = inputs.map((input) => snapshotNodeInput(input));
    await this.init();
    const host = this.graphWriteHost();
    const drafts = snapshots.map((input, index) => graphWrites.prepareKnowledgeNodeMutation(host, input, undefined, inputs[index]));
    return nodeActivation.prepareNodeActivationPass(this, drafts, options, this.nodeActivationConfidenceFloor, this.nodeActivationScope);
  }

  /** Stage imported evidence and judgments before a guarded all-or-none SQL/cache commit. */
  async applyImport(input: KnowledgeImportInput, options: KnowledgeNodeActivationOptions = {}): Promise<void> {
    return withConfiguredDecisionModelPolicy(() => this.applyImportOwned(input, options));
  }

  private async applyImportOwned(input: KnowledgeImportInput, options: KnowledgeNodeActivationOptions = {}): Promise<void> {
    assertKnowledgeImportRecordSizes(input);
    input = captureKnowledgeStoreInput(input);
    await this.init();
    const host = this.graphWriteHost();
    await applyKnowledgeImport(this, {
      sqlite: this.sqlite, sources: this.sources, extractions: this.extractions, nodes: this.nodes,
      nodeRevisions: this.nodeRevisions, edges: this.edges, issues: this.issues,
      beforeNodeWrite: this.nativeFormats.beforeSemanticNodeWrite, beforeIssueWrite: this.nativeFormats.beforeIssueWrite,
    }, input, (node) => graphWrites.prepareKnowledgeNodeMutation(host, node), this.nodeActivationConfidenceFloor, this.nodeActivationScope, options);
  }

  /** Prepare a source-backed graph before committing evidence and nodes together. */
  async applyPreparedIngest(input: KnowledgeImportInput, prepareGraph: PrepareKnowledgeImportGraph, options: KnowledgeNodeActivationOptions = {}, onCommitted?: () => void): Promise<KnowledgeImportReceipt> {
    return withConfiguredDecisionModelPolicy(() => this.applyPreparedIngestOwned(input, prepareGraph, options, onCommitted));
  }

  private async applyPreparedIngestOwned(
    input: KnowledgeImportInput,
    prepareGraph: PrepareKnowledgeImportGraph,
    options: KnowledgeNodeActivationOptions = {},
    onCommitted?: () => void,
  ): Promise<KnowledgeImportReceipt> {
    if (!lifecycle.isNativeNodePublicationOwner(this)) throw new KnowledgeNodeActivationHeldError('stale');
    input = copyKnowledgeRepresentation(input, captureKnowledgeStoreInput(input));
    await this.init();
    const host = this.graphWriteHost();
    return applyKnowledgeImport(this, {
      sqlite: this.sqlite, sources: this.sources, extractions: this.extractions, nodes: this.nodes,
      nodeRevisions: this.nodeRevisions, edges: this.edges, issues: this.issues,
      beforeNodeWrite: this.nativeFormats.beforeSemanticNodeWrite, beforeIssueWrite: this.nativeFormats.beforeIssueWrite,
      nodePublished: (record, previous, snapshot) => { lifecycle.recordNativeNodePublication(this, record, previous, snapshot); },
    }, input, (node, original) => graphWrites.prepareKnowledgeNodeMutation(host, node, undefined, original),
    this.nodeActivationConfidenceFloor, this.nodeActivationScope, options, prepareGraph, onCommitted);
  }

  assertPreparedNodeWrites(prepared: KnowledgePreparedNodeWrites): void { nodeActivation.assertPreparedNodeWrites(this, prepared, this.nodeActivationScope); }
  upsertPreparedNode(prepared: KnowledgePreparedNodeWrites, index: number): Promise<KnowledgeNodeRecord> { return graphWrites.commitPreparedKnowledgeNode(this.graphWriteHost(), prepared, index); }
  async upsertNode(input: KnowledgeNodeUpsertInput, mutation?: KnowledgeNodeMutationContext): Promise<KnowledgeNodeRecord> {
    return withConfiguredDecisionModelPolicy(() => this.upsertNodeOwned(input, mutation));
  }

  private async upsertNodeOwned(input: KnowledgeNodeUpsertInput, mutation?: KnowledgeNodeMutationContext): Promise<KnowledgeNodeRecord> {
    const snapshot = snapshotNodeInput(input);
    await this.init();
    const prepared = await nodeActivation.prepareNodeActivationPass(
      this, [graphWrites.prepareKnowledgeNodeMutation(this.graphWriteHost(), snapshot, mutation, input)],
      {}, this.nodeActivationConfidenceFloor, this.nodeActivationScope,
    );
    return this.upsertPreparedNode(prepared, 0);
  }

  /** Read append-only node revisions, oldest first. */
  listNodeRevisions(nodeId: string): KnowledgeNodeRevisionRecord[] { return listKnowledgeNodeRevisions(this.nodeRevisions, nodeId); }
  /** Closed native history selectors share the original SQL snapshot frame. */
  getNodeHistorySnapshot(nodeId: string, revisionId: string | null = null): {
    readonly firstId: string | null; readonly latestId: string | null; readonly selected: KnowledgeNodeRevisionRecord | null;
  } { return snapshotOps.readKnowledgeNodeHistorySnapshot(this.sqlite, nodeId, revisionId); }

  async deleteNode(id: string): Promise<boolean> {
    await this.init();
    const deleted = recordDelete.deleteKnowledgeNodeRecord(this.asRecordDeleteView(), id);
    if (deleted) await this.save();
    return deleted;
  }

  async replaceNodeRecord(record: KnowledgeNodeRecord, mutation?: KnowledgeNodeMutationContext): Promise<void> {
    return withConfiguredDecisionModelPolicy(() => graphWrites.replaceKnowledgeNodeRecordOwned(this.graphWriteHost(), record, mutation));
  }

  /** Merge one node into another, re-pointing cross-reference edges. (Invariant 7.) */
  async mergeNodes(loserId: string, winnerId: string): Promise<{ merged: boolean; repointedEdges: number }> {
    await this.init();
    return mergeKnowledgeNodes(this, loserId, winnerId, {
      sqlite: this.sqlite, nodes: this.nodes, edges: this.edges,
      nodeRevisions: this.nodeRevisions, nodeActivationScope: this.nodeActivationScope,
      beforeNodeWrite: this.nativeFormats.beforeSemanticNodeWrite,
    });
  }

  getSemanticEnrichmentState(sourceId: string): KnowledgeSemanticEnrichmentStateRecord | null { return this.semanticEnrichmentStates.get(sourceId) ?? null; }
  /** Saved enrichment metadata can skip work only when its complete native SQL row still matches the cached record. */
  getSemanticEnrichmentStateSnapshot(sourceId: string): KnowledgeSemanticEnrichmentStateRecord | null { return snapshotOps.readKnowledgeSemanticEnrichmentStateSnapshot(this.snapshotView(), sourceId); }
  upsertSemanticEnrichmentState(input: {
    readonly sourceId: string; readonly textHash?: string | undefined;
    readonly enrichedAt?: number | undefined; readonly metadata?: Record<string, unknown> | undefined;
  }): Promise<KnowledgeSemanticEnrichmentStateRecord> { return graphWrites.upsertKnowledgeSemanticEnrichmentStateRecord(this.graphWriteHost(), input); }

  /** The stored ordinary-view reading for a record (`source:<id>`, `node:<id>`, `issue:<id>`), or undefined. */
  getScopeVerdict(key: string): KnowledgeScopeVerdict | undefined { return this.scopeVerdicts.get(key); }
  /** Reads stored readings ahead in one statement so getScopeVerdict is a map lookup until the next write. */
  readAheadScopeVerdicts(keys?: Iterable<string>): void { this.scopeVerdicts.prime(keys); }
  /** Reads extractions ahead in at most three statements so getExtractionBySourceId is a map lookup until the next write. */
  readAheadExtractions(sourceIds?: Iterable<string>): void {
    if (!sourceIds) { this.extractions.primeLookups(); return; }
    const keys: string[] = [];
    for (const id of sourceIds) keys.push(extractionSourceKey(id));
    this.extractions.primeLookups(keys);
  }
  /** Stores ordinary-view readings in one save; a reading of a record that is gone is dropped. */
  recordScopeVerdicts(verdicts: readonly KnowledgeScopeVerdict[]): Promise<void> { return graphWrites.recordKnowledgeScopeVerdicts(this.graphWriteHost(), verdicts); }

  upsertEdge(input: KnowledgeEdgeUpsertInput, assertCurrent?: () => void): Promise<KnowledgeEdgeRecord> { return graphWrites.upsertKnowledgeEdge(this.graphWriteHost(), input, assertCurrent); }
  deleteEdge(id: string): Promise<boolean> { return graphWrites.deleteKnowledgeEdge(this.graphWriteHost(), id); }
  replaceEdgeRecord(record: KnowledgeEdgeRecord): Promise<void> { return graphWrites.replaceKnowledgeEdgeRecord(this.graphWriteHost(), record); }

  /** Replaces one producer family's issues with `inputs`, preserving resolved and operator-reviewed issues. */
  replaceIssues(inputs: readonly KnowledgeIssueUpsertInput[], family?: string, scope?: { readonly sourceIds: ReadonlySet<string> }): Promise<KnowledgeIssueRecord[]> {
    return graphWrites.replaceKnowledgeIssues(this.graphWriteHost(), inputs, family, scope);
  }
  /** Whole-pass ordinary replacement; preserves terminal and operator-reviewed issues. */
  async replaceIssuesGuarded(inputs: readonly KnowledgeIssueUpsertInput[], namespace: string, beforeWrite: () => void, legacyHomeGraphIssues: readonly KnowledgeIssueRecord[] = []): Promise<KnowledgeIssueRecord[]> {
    await this.init();
    const records = commitGuardedKnowledgeIssueReplacement(
      { sqlite: this.sqlite, issues: this.issues, sources: this.sources, nodes: this.nodes, beforeIssueWrite: this.nativeFormats.beforeIssueWrite },
      inputs, namespace, beforeWrite, legacyHomeGraphIssues,
    );
    await this.save();
    return records;
  }
  upsertIssue(input: KnowledgeIssueUpsertInput, mutation?: KnowledgeIssueOperatorMutation): Promise<KnowledgeIssueRecord> { return graphWrites.upsertKnowledgeIssue(this.graphWriteHost(), input, mutation); }
  /** Bounded ordinary writes with a synchronous guard at the all-or-none commit point. */
  applyGuardedNodeIssueWrites(input: KnowledgeGuardedNodeIssueWrites, beforeWrite: () => void): Promise<void> { return graphWrites.commitGuardedKnowledgeNodeIssueWrites(this.graphWriteHost(), input, beforeWrite); }
  replaceIssueRecord(record: KnowledgeIssueRecord): Promise<void> { return graphWrites.replaceKnowledgeIssueRecord(this.graphWriteHost(), record); }
  upsertExtraction(input: KnowledgeExtractionUpsertInput, assertCurrent?: () => void): Promise<KnowledgeExtractionRecord> { return graphWrites.upsertKnowledgeExtraction(this.graphWriteHost(), input, assertCurrent); }

  upsertJobRun(input: KnowledgeJobRunUpsertInput): Promise<KnowledgeJobRunRecord> { return opWrites.upsertKnowledgeJobRun(this.operationalWriteHost(), input); }
  /** Bound the retained job-run history to `keep` records; active runs are never pruned. */
  pruneJobRuns(keep: number): number { return opWrites.pruneKnowledgeJobRuns(this.sqlite, this.jobRuns, keep); }
  /** Drops one settled run; an active run is kept. Returns whether a row was removed. */
  deleteJobRun(id: string): Promise<boolean> { return opWrites.deleteKnowledgeJobRun(this.operationalWriteHost(), id); }
  async upsertRefinementTask(input: KnowledgeRefinementTaskUpsertInput): Promise<KnowledgeRefinementTaskRecord> {
    await this.init();
    return upsertKnowledgeRefinementTask(this.sqlite, this.refinementTasks, input, () => `kref-${crypto.randomUUID()}`);
  }
  upsertUsageRecord(input: KnowledgeUsageUpsertInput, assertCurrent?: () => void): Promise<KnowledgeUsageRecord> { return opWrites.upsertKnowledgeUsageRecord(this.operationalWriteHost(), input, assertCurrent); }
  /** Appends usage records in one statement and returns how many were written. */
  appendUsageRecords(inputs: readonly KnowledgeUsageUpsertInput[]): Promise<number> { return opWrites.appendKnowledgeUsageRecords(this.operationalWriteHost(), inputs); }
  /** Delete the oldest usage records beyond `keep`. */
  pruneUsageRecords(keep: number): number { return opWrites.pruneKnowledgeUsageRecords(this.sqlite, this.usageRecords, keep); }
  upsertConsolidationCandidate(input: KnowledgeConsolidationCandidateUpsertInput): Promise<KnowledgeConsolidationCandidateRecord> { return opWrites.upsertKnowledgeConsolidationCandidate(this.operationalWriteHost(), input); }
  upsertConsolidationReport(input: KnowledgeConsolidationReportUpsertInput): Promise<KnowledgeConsolidationReportRecord> { return opWrites.upsertKnowledgeConsolidationReport(this.operationalWriteHost(), input); }
  /** Delete the oldest consolidation reports beyond `keep`. */
  pruneConsolidationReports(keep: number): number { return opWrites.pruneKnowledgeConsolidationReports(this.sqlite, this.consolidationReports, keep); }

  async upsertSchedule(input: KnowledgeScheduleUpsertInput): Promise<KnowledgeScheduleRecord> { await this.init(); return upsertKnowledgeSchedule(this.sqlite, this.schedules, input, () => `ksched-${crypto.randomUUID()}`); }
  async deleteSchedule(id: string): Promise<boolean> { await this.init(); return deleteKnowledgeSchedule(this.sqlite, this.schedules, id); }
  /** A scheduled run's end, written only onto the schedule it started from (see completeKnowledgeScheduleRun). */
  async completeScheduleRun(expected: KnowledgeScheduleRecord, write: KnowledgeScheduleRunWrite): ReturnType<typeof completeKnowledgeScheduleRun> {
    await this.init();
    return completeKnowledgeScheduleRun(this.sqlite, this.schedules, expected, write);
  }

  async planKnowledgeSpaceDelete(spaceId: string): Promise<KnowledgeSpaceDeleteResult> {
    await this.init();
    return planKnowledgeSpaceDeleteRows(this.knowledgeSpaceRowStores(), spaceId);
  }
  async deleteKnowledgeSpace(spaceId: string, input: { readonly dryRun?: boolean } = {}): Promise<KnowledgeSpaceDeleteResult> {
    await this.init();
    if (input.dryRun) return this.planKnowledgeSpaceDelete(spaceId);
    const deleted = deleteKnowledgeSpaceRows(this.sqlite, this.knowledgeSpaceRowStores(), spaceId);
    await this.save();
    return deleted;
  }

  private knowledgeSpaceRowStores(): Parameters<typeof planKnowledgeSpaceDeleteRows>[0] {
    return {
      nodeRevisions: this.nodeRevisions, semanticEnrichmentStates: this.semanticEnrichmentStates,
      sources: this.sources, nodes: this.nodes, edges: this.edges, issues: this.issues,
      extractions: this.extractions, jobRuns: this.jobRuns, refinementTasks: this.refinementTasks,
      usageRecords: this.usageRecords, consolidationCandidates: this.consolidationCandidates,
      consolidationReports: this.consolidationReports, schedules: this.schedules,
    };
  }

  private async initialize(): Promise<void> {
    this.seenDataVersion = await lifecycle.initializeKnowledgeDatabase(
      this.sqlite,
      () => this.pruneJobRuns(opWrites.MAX_RETAINED_JOB_RUNS) + this.pruneConsolidationReports(opWrites.MAX_RETAINED_CONSOLIDATION_REPORTS),
    );
    this.ready = true;
  }
}

/** Preparing another write may consume an original pending row, but this
 * restriction never admits that row as persisted semantic evidence. */
export function captureKnowledgePendingNode(store: KnowledgeStore, record: KnowledgeNodeRecord): {
  readonly generation: string; readonly state: () => 'pending' | 'published';
} | undefined {
  return lifecycle.captureNativePendingNode(store, record);
}

/** A constructed store only: a copied object cannot acquire a reference-reader
 * capability by presenting an equal filesystem path. */
export function captureKnowledgeArtifactReferenceOwner(store: KnowledgeStore): KnowledgeArtifactReferenceOwner {
  return lifecycle.captureNativeArtifactReferenceOwner(store);
}

/** Internal native collector seam; deliberately absent from public knowledge
 * exports and operator methods. Caller-built store objects cannot issue it. */
export function updateHomeGraphSnapshotGroups(
  store: KnowledgeStore,
  original: KnowledgeNodeRecord,
  groups: readonly string[],
  assertCurrent: () => void,
): Promise<KnowledgeNodeRecord> {
  return lifecycle.invokeHomeGraphSnapshotGroupWriter(store, original, groups, assertCurrent);
}
