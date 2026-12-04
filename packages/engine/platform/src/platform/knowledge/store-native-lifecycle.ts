import { assertSynchronousJudgmentGuard } from '@goodvibes/judgment/decisions';
import type { SQLiteStore } from '../state/sqlite-store.js';
import type { NativeWorkExecutionStorage } from '../workflow/work-ledger/native-execution-types.js';
import type { NativeConversationStorage } from '../workflow/work-ledger/native-intake-types.js';
import { KnowledgeNodeActivationHeldError } from './activation/types.js';
import type { KnowledgeArtifactReferenceOwner } from './artifact-reference-owner.js';
import { createArtifactReferenceIndexes } from './store-artifact-references.js';
import type { KnowledgeStoreConfig } from './store-config.js';
import {
  validateCurrentKnowledgeSchema,
  validateKnowledgeSchemaV12,
  validateKnowledgeSchemaV13,
  validateKnowledgeSchemaV14,
  validateKnowledgeSchemaV15,
  validateKnowledgeSchemaV16,
} from './store-current-schema-validation.js';
import {
  createKnowledgeEdgeChanges,
  trimKnowledgeEdgeChanges,
  validateKnowledgeEdgeChanges,
} from './store-edge-generations.js';
import { createGeneratedProjectionIdentityIndex } from './store-generated-projection-selector.js';
import { createHomeGraphNodeIdentityIndexes } from './store-homegraph-node-selector.js';
import { createHomeGraphSourceIdentityIndexes } from './store-homegraph-source-selector.js';
import { rewriteKnowledgeTextClocks } from './store-integer-clocks.js';
import {
  createNativeCiContinuationTable,
  validateNativeCiContinuationTable,
} from './store-native-ci-continuation.js';
import {
  createNativeConversationStorage,
  migrateNativeConversationCaptureTable,
  validateNativeConversationCaptureTable,
} from './store-native-intake.js';
import {
  createNativeWorkExecutionIntentTable,
  createNativeWorkExecutionStorage,
  createNativeWorkExecutionTable,
  createNativeWorkSettlementTargetIndex,
  migrateNativeWorkSettlementTable,
  validateNativeWorkExecutionIntentTable,
  validateNativeWorkExecutionTable,
  validateNativeWorkSettlementTable,
} from './store-native-work-execution.js';
import { pruneSettledNativeWork, validateNativeWorkRows } from './store-native-work-tables.js';
import { createKnowledgeNodeActivationCache } from './store-node-activation-cache.js';
import { createKnowledgeNodeContentRevisions } from './store-node-content-revisions.js';
import { sameKnowledgeRecord } from './store-record-representation.js';
import type { KnowledgeRecordSnapshot } from './store-record-snapshot.js';
import { createKnowledgeRowRevisions } from './store-row-revisions.js';
import { createSchema, KNOWLEDGE_SCHEMA_VERSION } from './store-schema.js';
import { KNOWLEDGE_SCHEMA_FORMAT } from './store-schema-version.js';
import {
  ensureKnowledgeScopeVerdictTable,
  pruneOrphanScopeVerdicts,
} from './store-scope-verdicts.js';
import { createSemanticFactIdentityIndex } from './store-semantic-fact-selector.js';
import { createSemanticNodeIdentityIndex } from './store-semantic-node-selector.js';
import {
  createKnowledgeWorkLedgerStorage,
  createWorkLedgerTable,
  migrateWorkLedgerTableToVersion2,
  validateWorkLedgerTable,
  type KnowledgeWorkLedgerStorage,
} from './store-work-ledger.js';
import type { KnowledgeIssueRecord, KnowledgeNodeRecord } from './types.js';

export function assertKnowledgeWriteCurrent(assertCurrent: (() => void) | undefined): void {
  assertSynchronousJudgmentGuard(assertCurrent, () => new KnowledgeNodeActivationHeldError('stale'));
}

/** One committed change to a native request: the project, and which part of it was written. */
export interface NativeRequestChange {
  readonly projectId: string;
  /** `intake`: its capture, admission or cancellation; `work-ledger`: its work and attempts; `execution`: its run, settlement or CI continuation. */
  readonly store: 'intake' | 'work-ledger' | 'execution';
}

/**
 * A store's SQL handle, path and node map for the module functions below that
 * act on one store. Only a constructed store has an entry, so a copied object
 * presenting the same path gets nothing.
 */
export interface NativeArtifactReferenceStore {
  readonly sqlite: SQLiteStore;
  readonly path: string;
  readonly nodes: ReadonlyMap<string, KnowledgeNodeRecord>;
  readonly closed: () => boolean;
}

export type HomeGraphSnapshotGroupWriter = (
  original: KnowledgeNodeRecord,
  groups: readonly string[],
  assertCurrent: () => void,
) => Promise<KnowledgeNodeRecord>;

interface NativeNodePublication {
  readonly store: object;
  readonly previous: WeakRef<KnowledgeNodeRecord> | undefined;
  readonly snapshot: KnowledgeRecordSnapshot;
  /** Original row writer's restriction, captured before its save await. */
  readonly current?: (() => 'pending' | 'published') | undefined;
}

const nativeArtifactReferenceStores = new WeakMap<object, NativeArtifactReferenceStore>();
const homeGraphSnapshotGroupWriters = new WeakMap<object, HomeGraphSnapshotGroupWriter>();
const nativeNodePublicationOwners = new WeakSet<object>();
const nativeNodePublications = new WeakMap<KnowledgeNodeRecord, NativeNodePublication>();

export function registerNativeStoreCore(store: object, core: NativeArtifactReferenceStore): void {
  nativeArtifactReferenceStores.set(store, Object.freeze(core));
}

export function registerHomeGraphSnapshotGroupWriter(store: object, writer: HomeGraphSnapshotGroupWriter): void {
  homeGraphSnapshotGroupWriters.set(store, writer);
}

export function registerNativeNodePublicationOwner(store: object): void {
  nativeNodePublicationOwners.add(store);
}

export function isNativeNodePublicationOwner(store: object): boolean {
  return nativeNodePublicationOwners.has(store);
}

export function recordNativeNodePublication(
  store: object,
  record: KnowledgeNodeRecord,
  previous: KnowledgeNodeRecord | undefined,
  snapshot: KnowledgeRecordSnapshot,
  current?: (() => 'pending' | 'published') | undefined,
): void {
  nativeNodePublications.set(
    record,
    Object.freeze({
      store,
      previous: previous ? new WeakRef(previous) : undefined,
      snapshot,
      ...(current !== undefined ? { current } : {}),
    }),
  );
}

/** Only actual native commits populate this registry; no serialized receipt can do so. */
export function hasNativeNodePublication(
  store: object,
  record: KnowledgeNodeRecord,
  previous: KnowledgeNodeRecord | undefined,
): boolean {
  const publication: NativeNodePublication | undefined = nativeNodePublications.get(record);
  if (!publication || publication.store !== store) return false;
  return publication.previous === undefined ? previous === undefined
    : previous !== undefined && publication.previous.deref() === previous;
}

/** The actual native SQL publication image, including a pending batch write.
 * This is an expected row only; semantic admission still requires that exact
 * complete row to be present in the current persisted image. */
export function getNativeNodePublicationGeneration(
  store: object,
  record: KnowledgeNodeRecord,
  previous: KnowledgeNodeRecord | undefined,
): string | null {
  if (!hasNativeNodePublication(store, record, previous)) return null;
  const publication: NativeNodePublication | undefined = nativeNodePublications.get(record);
  const snapshot = publication?.snapshot;
  return snapshot?.raw && snapshot.record && sameKnowledgeRecord(record, snapshot.record) ? snapshot.generation : null;
}

/** Preparing another write may consume an original pending row, but this
 * restriction never admits that row as persisted semantic evidence. */
export function captureNativePendingNode(store: object, record: KnowledgeNodeRecord): {
  readonly generation: string; readonly state: () => 'pending' | 'published';
} | undefined {
  const core = nativeArtifactReferenceStores.get(store);
  const publication: NativeNodePublication | undefined = nativeNodePublications.get(record);
  if (!core || !publication?.current || publication.store !== store || !publication.snapshot.generation
    || !publication.snapshot.record || !sameKnowledgeRecord(record, publication.snapshot.record)) return undefined;
  const check = () => {
    if (core.closed() || core.nodes.get(record.id) !== record
      || !sameKnowledgeRecord(record, publication.snapshot.record)) throw new KnowledgeNodeActivationHeldError('stale');
    return publication.current!();
  };
  if (check() !== 'pending') return undefined;
  return Object.freeze({ generation: publication.snapshot.generation, state: check });
}

/** A constructed store only: a copied object cannot acquire a reference-reader
 * capability by presenting an equal filesystem path. */
export function captureNativeArtifactReferenceOwner(
  store: { init(): Promise<void> },
): KnowledgeArtifactReferenceOwner {
  const core = nativeArtifactReferenceStores.get(store);
  if (!core) throw new Error('Knowledge artifact reference owner is unavailable.');
  const current = () => {
    if (core.closed()) throw new Error('Knowledge artifact reference owner is closed.');
  };
  current();
  return Object.freeze({
    path: core.path,
    subscribeClean(listener: () => void): () => void {
      current();
      return core.sqlite.subscribeArtifactReferenceClean(listener);
    },
    async withReads<T>(ids: readonly string[], operation: (referenced: readonly string[], assertCurrent: () => void) => Promise<T>) {
      current(); await store.init(); current();
      const result = await core.sqlite.withArtifactReferenceReads(ids, async (referenced: readonly string[], sqliteCurrent: () => void) => {
        const assertCurrent = () => { current(); sqliteCurrent(); };
        assertCurrent(); const value = await operation(referenced, assertCurrent); assertCurrent(); return value;
      });
      current(); return result;
    },
  });
}

/** Internal native collector seam; deliberately absent from public knowledge
 * exports and operator methods. Caller-built store objects cannot issue it. */
export function invokeHomeGraphSnapshotGroupWriter(
  store: object,
  original: KnowledgeNodeRecord,
  groups: readonly string[],
  assertCurrent: () => void,
): Promise<KnowledgeNodeRecord> {
  const write = homeGraphSnapshotGroupWriters.get(store);
  if (!write) throw new KnowledgeNodeActivationHeldError('stale');
  return write(original, groups, assertCurrent);
}

export interface NativeFormatDeclarers {
  readonly beforePersist: () => void;
  readonly beforeInitialRead: (() => void) | undefined;
  readonly declareNativeConversationFormat: (() => void) | undefined;
  readonly declareNativeSettledFormat: (() => void) | undefined;
  readonly declareNativeExplicitSourceFormat: ((version?: 3 | 4) => void) | undefined;
  readonly declareHistoricalImportFormat: ((version?: 2 | 3) => void) | undefined;
  readonly declareNativeExecutionFormat: (() => void) | undefined;
  readonly declareNativeCiFormat: (() => void) | undefined;
  readonly declareNativeSettlementFormat: (() => void) | undefined;
  readonly beforeIssueWrite: (record: KnowledgeIssueRecord) => void;
  readonly beforeSemanticNodeWrite: (record: KnowledgeNodeRecord) => void;
  readonly declareSemanticSourceFormat: (() => void) | undefined;
}

export function createNativeFormatDeclarers(config: KnowledgeStoreConfig): NativeFormatDeclarers {
  // Every writer, including ordinary saves and batches, shares this boundary.
  // Configuration supplied by a caller cannot turn coordination off.
  const nativeDataWriter = config.nativeDataWriter ?? config.configManager?.getNativeDataWriter?.();
  const declareNativeData = nativeDataWriter?.declare.bind(nativeDataWriter);
  const beforeInitialRead = config.beforeInitialRead?.bind(config);
  return {
    beforePersist: () => declareNativeData?.(KNOWLEDGE_SCHEMA_FORMAT),
    beforeInitialRead,
    declareNativeConversationFormat: declareNativeData ? () => declareNativeData('native-conversation-captures-v2') : undefined,
    declareNativeSettledFormat: declareNativeData ? () => declareNativeData('native-conversation-settled-v1') : undefined,
    declareNativeExplicitSourceFormat: declareNativeData
      ? version => declareNativeData(version === 4 ? 'native-explicit-source-revisions-v4' : 'native-explicit-sources-v3')
      : undefined,
    declareHistoricalImportFormat: declareNativeData
      ? version => declareNativeData(version === 3 ? 'native-historical-import-revisions-v3' : 'native-historical-import-manifests-v2')
      : undefined,
    declareNativeExecutionFormat: declareNativeData ? () => declareNativeData('native-execution-bindings-v2') : undefined,
    declareNativeCiFormat: declareNativeData ? () => declareNativeData('native-ci-continuations-v2') : undefined,
    declareNativeSettlementFormat: declareNativeData ? () => declareNativeData('native-settlements-v2') : undefined,
    beforeIssueWrite: record => {
      if (record.metadata.homeGraphQualityIdentityVersion === 1) assertKnowledgeWriteCurrent(() => declareNativeData?.('homegraph-quality-identities-v1'));
      if (record.metadata.homeGraphQualityRevisionVersion === 1) assertKnowledgeWriteCurrent(() => declareNativeData?.('homegraph-quality-revisions-v1'));
    },
    beforeSemanticNodeWrite: record => {
      if (record.metadata.semanticIdentityVersion === 1) assertKnowledgeWriteCurrent(() => declareNativeData?.('knowledge-semantic-identities-v1'));
      if (record.metadata.homeGraphIdentityVersion === 1) assertKnowledgeWriteCurrent(() => declareNativeData?.('homegraph-object-identities-v1'));
    },
    declareSemanticSourceFormat: declareNativeData ? () => declareNativeData('knowledge-semantic-source-revisions-v2') : undefined,
  };
}

/** The storages' commit callback: never throws (a throw would fence the commit). */
export function createNativeRequestNotifier(
  listeners: ReadonlySet<(change: NativeRequestChange) => void>,
  projectId: string,
  store: NativeRequestChange['store'],
): () => void {
  return () => {
    if (listeners.size === 0) return;
    queueMicrotask(() => {
      for (const listener of [...listeners]) {
        try { listener({ projectId, store }); } catch { /* A listener cannot fail a native write. */ }
      }
    });
  };
}

/**
 * A project's storage, kept for the next open until it is closed: a project's Work let go when idle closes its storages
 * (the daemon's project-work-set.ts), and the Work made again for it opens fresh ones, never the closed ones.
 */
export function keepStorageUntilClosed<T extends { close(): Promise<void> }>(
  cache: Map<string, T>,
  projectId: string,
  storage: T,
): T {
  const close = storage.close.bind(storage);
  storage.close = () => {
    if (cache.get(projectId) === storage) cache.delete(projectId);
    return close();
  };
  cache.set(projectId, storage);
  return storage;
}

/** Per-project native storage cache and request-change fanout for one KnowledgeStore. */
export class NativeStorageHandles {
  private readonly nativeConversationStorage = new Map<string, NativeConversationStorage>();
  private readonly ledgerStorage = new Map<string, KnowledgeWorkLedgerStorage>();
  private readonly nativeExecutionStorage = new Map<string, NativeWorkExecutionStorage>();
  private readonly nativeRequestListeners = new Set<(change: NativeRequestChange) => void>();

  onNativeRequestChange(listener: (change: NativeRequestChange) => void): () => void {
    this.nativeRequestListeners.add(listener);
    return () => { this.nativeRequestListeners.delete(listener); };
  }

  openNativeWorkExecutionStorage(
    sqlite: SQLiteStore,
    projectId: string,
    formats: NativeFormatDeclarers,
  ): NativeWorkExecutionStorage {
    return this.nativeExecutionStorage.get(projectId) ?? keepStorageUntilClosed(
      this.nativeExecutionStorage,
      projectId,
      createNativeWorkExecutionStorage(
        sqlite,
        projectId,
        createNativeRequestNotifier(this.nativeRequestListeners, projectId, 'execution'),
        formats.declareNativeExecutionFormat,
        formats.declareNativeCiFormat,
        formats.declareNativeSettlementFormat,
      ),
    );
  }

  openNativeConversationStorage(
    sqlite: SQLiteStore,
    projectId: string,
    formats: NativeFormatDeclarers,
  ): NativeConversationStorage {
    return this.nativeConversationStorage.get(projectId) ?? keepStorageUntilClosed(
      this.nativeConversationStorage,
      projectId,
      createNativeConversationStorage(
        sqlite,
        projectId,
        createNativeRequestNotifier(this.nativeRequestListeners, projectId, 'intake'),
        formats.declareNativeConversationFormat,
        formats.declareNativeSettledFormat,
      ),
    );
  }

  openWorkLedgerStorage(
    sqlite: SQLiteStore,
    projectId: string,
    formats: NativeFormatDeclarers,
  ): KnowledgeWorkLedgerStorage {
    return this.ledgerStorage.get(projectId) ?? keepStorageUntilClosed(
      this.ledgerStorage,
      projectId,
      createKnowledgeWorkLedgerStorage(
        sqlite,
        projectId,
        createNativeRequestNotifier(this.nativeRequestListeners, projectId, 'work-ledger'),
        undefined,
        formats.declareNativeExplicitSourceFormat,
        formats.declareHistoricalImportFormat,
      ),
    );
  }

  closeAll(): Promise<void>[] {
    return [
      ...this.ledgerStorage.values(),
      ...this.nativeExecutionStorage.values(),
      ...this.nativeConversationStorage.values(),
    ].map(storage => storage.close());
  }
}

/** Initialize the knowledge SQLite schema, apply v1-v18 migrations, and run startup retention. */
export async function initializeKnowledgeDatabase(
  sqlite: SQLiteStore,
  pruneRetention: () => number,
): Promise<number> {
  await sqlite.init(createSchema, {
    storeName: 'knowledge store', schemaVersion: KNOWLEDGE_SCHEMA_VERSION,
    initializeFreshSchema: true,
    validateCurrentSchema: validateCurrentKnowledgeSchema,
    migrations: [
      { toVersion: 1, migrate: createSchema },
      { toVersion: 2, migrate: createWorkLedgerTable },
      { toVersion: 3, migrate: db => { validateWorkLedgerTable(db); createNativeWorkExecutionTable(db); } },
      { toVersion: 4, migrate: db => { validateWorkLedgerTable(db); validateNativeWorkExecutionTable(db); createNativeWorkExecutionIntentTable(db); } },
      { toVersion: 5, migrate: db => { validateNativeWorkExecutionTable(db); validateNativeWorkExecutionIntentTable(db); migrateWorkLedgerTableToVersion2(db); } },
      { toVersion: 6, migrate: db => { validateWorkLedgerTable(db); validateNativeWorkExecutionTable(db); validateNativeWorkExecutionIntentTable(db); migrateNativeConversationCaptureTable(db); } },
      { toVersion: 7, migrate: db => { validateNativeConversationCaptureTable(db); migrateNativeWorkSettlementTable(db); } },
      { toVersion: 8, migrate: db => { validateWorkLedgerTable(db); validateNativeWorkSettlementTable(db); createNativeCiContinuationTable(db); validateNativeCiContinuationTable(db); } },
      // Format barrier: owned knowledge clocks may now be canonical ISO TEXT.
      // The existing version opener snapshots v8 before this marker and older
      // targets refuse v9. Do not rewrite or bless any legacy numeric rows.
      { toVersion: 9, migrate: db => {
        // Established v8 data must validate BEFORE the version stamp and the
        // idempotent base-schema pass, which would recreate missing tables.
        validateWorkLedgerTable(db); validateNativeWorkExecutionTable(db);
        validateNativeWorkExecutionIntentTable(db); validateNativeConversationCaptureTable(db);
        validateNativeWorkSettlementTable(db); validateNativeCiContinuationTable(db);
      } },
      { toVersion: 10, migrate: db => { createKnowledgeEdgeChanges(db); } },
      { toVersion: 11, migrate: db => { createKnowledgeRowRevisions(db); validateKnowledgeEdgeChanges(db); } },
      // Writer semantic barrier only: preserve every source ID, original row
      // and SQLite-issued revision. Old hash-ID planning writers refuse v12
      // before the version opener invokes their schema or migration callbacks.
      { toVersion: 12, migrate: db => { validateKnowledgeSchemaV12(db); } },
      // Keep every saved project/source ID. Older default-ID writers cannot
      // recreate namespaces after explicit registration, and older activation
      // writers cannot bypass the new native dependency bookkeeping.
      { toVersion: 13, migrate: db => {
        validateKnowledgeSchemaV12(db);
        createKnowledgeNodeContentRevisions(db);
        createKnowledgeNodeActivationCache(db);
        createNativeWorkSettlementTargetIndex(db);
        validateKnowledgeSchemaV13(db);
      } },
      // A separate version lets existing v13 images pass their original
      // validator before installing scoped projection identity constraints.
      // Earlier writers must not publish unscoped pages over these records.
      { toVersion: 14, migrate: db => {
        validateKnowledgeSchemaV13(db);
        createGeneratedProjectionIdentityIndex(db);
        createArtifactReferenceIndexes(db);
        createSemanticFactIdentityIndex(db);
        validateKnowledgeSchemaV14(db);
      } },
      { toVersion: 15, migrate: db => {
        validateKnowledgeSchemaV14(db);
        createSemanticNodeIdentityIndex(db);
        validateKnowledgeSchemaV15(db);
      } },
      { toVersion: 16, migrate: db => {
        validateKnowledgeSchemaV15(db);
        createHomeGraphNodeIdentityIndexes(db);
        validateKnowledgeSchemaV16(db);
      } },
      { toVersion: 17, migrate: db => {
        validateKnowledgeSchemaV16(db);
        createHomeGraphSourceIdentityIndexes(db);
        validateCurrentKnowledgeSchema(db);
      } },
      // Clocks are stored as integers again: the ISO text an earlier build
      // wrote into INTEGER clock columns becomes milliseconds, so each
      // column holds one type. The tables and indexes are unchanged.
      { toVersion: 18, migrate: db => {
        validateCurrentKnowledgeSchema(db);
        rewriteKnowledgeTextClocks(db);
      } },
    ],
  });
  try {
    const verdictTableCreated = ensureKnowledgeScopeVerdictTable(sqlite);
    // Retention is an initialization mutation, never a side effect of adopting
    // another writer's current image during a guarded source action. Publish
    // it through the same baseline check before admitting caller mutations.
    validateNativeWorkRows(sqlite);
    const pruned = pruneRetention()
      + trimKnowledgeEdgeChanges(sqlite)
      + pruneOrphanScopeVerdicts(sqlite)
      + pruneSettledNativeWork(sqlite);
    if (pruned > 0 || verdictTableCreated) await sqlite.save();
    return sqlite.dataVersion();
  } catch (error) {
    // No caller mutation can pass init yet. A failed initialization must not
    // leave its internal retention edits looking ready on the next attempt.
    sqlite.close();
    throw error;
  }
}
