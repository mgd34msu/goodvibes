import { JudgmentInputError, snapshotJudgmentInput } from '../gate/judgment-input.js';
import type { SQLiteStore } from '../state/sqlite-store.js';
import { snapshotNodeInput } from './activation/projection.js';
import { prepareKnowledgeSourceRecord, writeKnowledgeSourceRow } from './store-evidence-writes.js';
import { assertKnowledgeWriteCurrent } from './store-native-lifecycle.js';
import { deleteKnowledgeSourceRecord, type KnowledgeRecordDeleteView } from './store-record-delete.js';
import { copyKnowledgeRepresentation } from './store-record-representation.js';
import { readKnowledgeSourceSnapshotView } from './store-snapshots.js';
import {
  KnowledgeSourcePublicationHeldError,
  readKnowledgeSourceSnapshot,
  readPlanningSourceSnapshot,
  type KnowledgeSourceSnapshot,
  type KnowledgeSourceWriteResult,
} from './store-source-generation.js';
import {
  readWorkPlanStatusCounts,
  readWorkPlanTaskImportRecord,
  workPlanTaskView,
  writeWorkPlanCommit,
  type WorkPlanTaskCommit,
  type WorkPlanTaskCommitResult,
  type WorkPlanTaskView,
} from './store-work-plan-tasks.js';
import type { KnowledgeSourceRecord, KnowledgeSourceUpsertInput } from './types.js';

export interface KnowledgeSourceWriteHost {
  readonly sqlite: SQLiteStore;
  readonly sources: Map<string, KnowledgeSourceRecord>;
  readonly isClosed: () => boolean;
  readonly isReady: () => boolean;
  readonly init: () => Promise<void>;
  readonly save: () => Promise<void>;
  readonly getSourceByCanonicalUri: (canonicalUri: string) => KnowledgeSourceRecord | null;
  readonly asRecordDeleteView: () => KnowledgeRecordDeleteView;
}

/** One consistent read of a work plan's rows (see store-work-plan-tasks.ts). */
export async function readKnowledgeWorkPlan<T>(
  host: KnowledgeSourceWriteHost,
  spaceId: string,
  workPlanId: string,
  read: (view: WorkPlanTaskView) => T,
): Promise<T> {
  await host.init();
  let value!: T;
  host.sqlite.assertPersistedReadFrame(() => {
    const legacy = readPlanningSourceSnapshot(host.sqlite, { spaceId, kind: 'work-plan', artifactId: workPlanId }).source;
    value = read(workPlanTaskView(host.sqlite, spaceId, workPlanId, legacy));
    return undefined;
  });
  return value;
}

/**
 * The same read without waiting: for a caller that cannot await (a modal
 * frame, a synchronous capture). Throws when the store has not opened yet.
 */
export function readKnowledgeWorkPlanNow<T>(
  host: KnowledgeSourceWriteHost,
  spaceId: string,
  workPlanId: string,
  read: (view: WorkPlanTaskView) => T,
): T {
  if (host.isClosed()) throw new Error('KnowledgeStore is closed');
  if (!host.isReady()) throw new Error('The knowledge store is still opening; the work plan can be read in a moment.');
  let value!: T;
  host.sqlite.assertPersistedReadFrame(() => {
    const legacy = readPlanningSourceSnapshot(host.sqlite, { spaceId, kind: 'work-plan', artifactId: workPlanId }).source;
    value = read(workPlanTaskView(host.sqlite, spaceId, workPlanId, legacy));
    return undefined;
  });
  return value;
}

/**
 * Read and change a work plan in one immediate transaction: `decide` sees the
 * stored rows (no other writer can commit in between) and names the rows to
 * write. A plan still stored as one knowledge source is moved out of it by the
 * first commit that writes: `decide` puts its tasks as rows, and the source row
 * and what was derived from it are deleted in the same transaction.
 */
export async function commitKnowledgeWorkPlan<T>(
  host: KnowledgeSourceWriteHost,
  spaceId: string,
  workPlanId: string,
  decide: (view: WorkPlanTaskView) => WorkPlanTaskCommit<T>,
): Promise<WorkPlanTaskCommitResult<T>> {
  await host.init();
  const result = await host.sqlite.transactPersisted<WorkPlanTaskCommitResult<T>>((db) => {
    const legacy = readPlanningSourceSnapshot(db, { spaceId, kind: 'work-plan', artifactId: workPlanId }).source;
    const view = workPlanTaskView(db, spaceId, workPlanId, legacy);
    const decision = decide(view);
    if (decision.put.length === 0 && decision.remove.length === 0) {
      return { changed: false, value: { value: decision.value, changed: false, head: view.head } };
    }
    const revision = writeWorkPlanCommit(db, spaceId, workPlanId, decision.put, decision.remove, decision.at);
    if (legacy) deleteKnowledgeSourceRecord(host.asRecordDeleteView(), legacy.id);
    // The plan as this commit left it, by status: one aggregate in the same transaction.
    const statusCounts = readWorkPlanStatusCounts(db, spaceId, workPlanId);
    return { changed: true, value: { value: decision.value, changed: true, head: { revision, updatedAt: decision.at }, statusCounts } };
  }, () => {});
  if (result.kind !== 'completed') throw new KnowledgeSourcePublicationHeldError('pending-local-changes');
  return result.value;
}

/**
 * A record the work-ledger legacy import captures by id: a knowledge source,
 * or a work-plan task row under the kind `work-plan-task`.
 */
export function readLegacyImportRecord(
  sqlite: SQLiteStore,
  id: string,
): { readonly source: unknown; readonly generation: string | null } {
  const source = readKnowledgeSourceSnapshotView(sqlite, { id });
  if (source.source) return source;
  return readWorkPlanTaskImportRecord(sqlite, id);
}

/** Compare and write synchronously after init; a hold has no durable effects. */
export async function upsertKnowledgeSourceIfCurrent(
  host: KnowledgeSourceWriteHost,
  input: KnowledgeSourceUpsertInput,
  expectedGeneration: string | null,
): Promise<KnowledgeSourceWriteResult> {
  if (expectedGeneration !== null && (typeof expectedGeneration !== 'string' || !expectedGeneration || expectedGeneration.length > 256)) {
    throw new TypeError('Invalid source generation precondition');
  }
  let capturedInput: KnowledgeSourceUpsertInput;
  try { capturedInput = structuredClone(input); } catch { throw new TypeError('Source mutation input must be structured data'); }
  await host.init();
  const selector = capturedInput.id ? { id: capturedInput.id }
    : capturedInput.canonicalUri ? { canonicalUri: capturedInput.canonicalUri } : null;
  const result = await host.sqlite.transactPersisted<KnowledgeSourceWriteResult>((db) => {
    const snapshot = selector ? readKnowledgeSourceSnapshot(db, selector) : { source: null, generation: null };
    if (snapshot.generation !== expectedGeneration) {
      return { changed: false, value: { kind: 'held', reason: 'source-changed', current: snapshot.source, generation: snapshot.generation } };
    }
    const record = prepareKnowledgeSourceRecord(capturedInput, snapshot.source);
    // No await between the persisted comparison, mutation, and publication.
    writeKnowledgeSourceRow(db, record);
    const written = readKnowledgeSourceSnapshot(db, { id: record.id });
    return { changed: true, value: { kind: 'written', source: written.source!, generation: written.generation! } };
  }, () => {});
  if (result.kind === 'completed') {
    if (result.value.kind === 'written') host.sources.set(result.value.source.id, result.value.source);
    return result.value;
  }
  const current = selector ? readKnowledgeSourceSnapshotView(host.sqlite, selector) : { source: null, generation: null };
  return {
    kind: 'held',
    reason: current.generation === expectedGeneration ? 'pending-local-changes' : 'source-changed',
    current: current.source,
    generation: current.generation,
  };
}

/**
 * Publish a bounded owner-selected source set in one existing coordinated
 * transaction. Every row and the reader remain current at the commit boundary.
 * The caller admits its input once, where it enters; rows already stored were
 * admitted when they were written, so a write is not a second admission of
 * either (a work-plan mark no longer re-scans the whole plan three times).
 */
export async function upsertOwnedCanonicalKnowledgeSources(
  host: KnowledgeSourceWriteHost,
  writes: readonly { readonly input: KnowledgeSourceUpsertInput; readonly generation: string | null }[],
  assertCurrent: () => void,
  published: (sources: readonly KnowledgeSourceSnapshot[], successor: () => void) => void,
): Promise<readonly KnowledgeSourceSnapshot[]> {
  const captured = writes;
  await host.init();
  assertCurrent();
  const result = await host.sqlite.transactPersisted<readonly KnowledgeSourceSnapshot[]>((db) => {
    assertCurrent();
    const selectedIds = new Set<string>(), selectedPlanningTuples = new Set<string>();
    const prepared = captured.map((write) => {
      const { input, generation } = write;
      if (!input.id) throw new TypeError('Owned source publication requires an exact identity');
      if (selectedIds.has(input.id)) throw new KnowledgeSourcePublicationHeldError('state-changed');
      selectedIds.add(input.id);
      if (input.connectorId !== 'goodvibes-project-planning') throw new TypeError('Canonical source clocks require a planning artifact');
      const metadata = input.metadata;
      const spaceId = metadata?.['knowledgeSpaceId'], kind = metadata?.['planningArtifactKind'], artifactId = metadata?.['planningArtifactId'];
      if (typeof spaceId === 'string' && typeof artifactId === 'string'
        && (kind === 'state' || kind === 'decision' || kind === 'language' || kind === 'work-plan')) {
        // All candidates are prepared before any row is written. Two writes
        // in this same batch must not both observe an absent tuple and then
        // publish separate identities for it.
        const tuple = JSON.stringify([spaceId, kind, artifactId]);
        if (selectedPlanningTuples.has(tuple)) throw new KnowledgeSourcePublicationHeldError('state-changed');
        selectedPlanningTuples.add(tuple);
        const selected = readPlanningSourceSnapshot(db, { spaceId, kind, artifactId });
        // A competing publisher may have created this tuple with a different
        // opaque ID since our absent-row observation. Never create a duplicate
        // or replace a historical ID selected from metadata. Older generic
        // callers without an artifact tuple keep their exact-ID CAS below.
        if ((selected.source && selected.source.id !== input.id) || selected.generation !== generation) {
          throw new KnowledgeSourcePublicationHeldError('state-changed');
        }
      }
      const current = readKnowledgeSourceSnapshot(db, { id: input.id });
      if (current.generation !== generation) throw new KnowledgeSourcePublicationHeldError('state-changed');
      // Generic metadata and caller lastCrawledAt are not rewritten; a legacy
      // clock is migrated only when it reads as a valid time.
      if (current.raw) {
        for (const key of ['created_at', 'updated_at'] as const) {
          const value = current.raw[key];
          const timestamp = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
          if (!Number.isSafeInteger(timestamp) || Math.abs(timestamp) > 8.64e15
            || (typeof value === 'string' && new Date(timestamp).toISOString() !== value)) {
            throw new JudgmentInputError('unsupported-input');
          }
        }
      }
      const record = prepareKnowledgeSourceRecord(input, current.source);
      const now = new Date(Date.now()).toISOString();
      const inherited = current.raw?.created_at;
      let createdAt = now;
      if (inherited !== undefined) {
        const timestamp = typeof inherited === 'number' ? inherited : typeof inherited === 'string' ? Date.parse(inherited) : NaN;
        if (!Number.isSafeInteger(timestamp) || Math.abs(timestamp) > 8.64e15
          || (typeof inherited === 'string' && new Date(timestamp).toISOString() !== inherited)) {
          throw new JudgmentInputError('unsupported-input');
        }
        createdAt = new Date(timestamp).toISOString();
      }
      return { ...record, createdAt, updatedAt: now };
    });
    assertCurrent();
    for (const record of prepared) writeKnowledgeSourceRow(db, record);
    assertCurrent();
    return { changed: prepared.length > 0, value: prepared.map(record => readKnowledgeSourceSnapshot(db, { id: record.id })) };
  }, () => {}, (sources) => {
    for (const written of sources) if (written.source) host.sources.set(written.source.id, written.source);
    // Capture only our exact committed successor while still owning the lock.
    published(sources, host.sqlite.captureObservation());
  });
  if (result.kind !== 'completed') throw new KnowledgeSourcePublicationHeldError('pending-local-changes');
  assertCurrent();
  return result.value;
}

/** Canonical source-clock storage for planning artifacts, with numeric read
 * compatibility. This accepts no trust flag: all original input and existing
 * persisted values are admitted before any legacy clock representation change. */
export async function upsertCanonicalKnowledgeSource(
  host: KnowledgeSourceWriteHost,
  input: KnowledgeSourceUpsertInput,
): Promise<KnowledgeSourceRecord> {
  const captured = snapshotJudgmentInput(input) as KnowledgeSourceUpsertInput;
  await host.init();
  const observation = host.sqlite.captureObservation();
  const selector = captured.id ? { id: captured.id } : captured.canonicalUri ? { canonicalUri: captured.canonicalUri } : null;
  if (!selector) throw new TypeError('Canonical source publication requires an exact identity');
  const previous = readKnowledgeSourceSnapshotView(host.sqlite, selector);
  const id = previous.source?.id ?? captured.id;
  if (!id) throw new TypeError('Canonical source publication requires an exact identity');
  let current = observation;
  const written = await upsertOwnedCanonicalKnowledgeSources(
    host,
    [{ input: { ...captured, id }, generation: previous.generation }],
    () => current(),
    (_sources, successor) => { current = successor; },
  );
  return written[0]!.source!;
}

export async function upsertKnowledgeSource(
  host: KnowledgeSourceWriteHost,
  input: KnowledgeSourceUpsertInput,
  assertCurrent?: () => void,
): Promise<KnowledgeSourceRecord> {
  assertKnowledgeWriteCurrent(assertCurrent);
  await host.init();
  assertKnowledgeWriteCurrent(assertCurrent);
  const existing = input.id
    ? host.sources.get(input.id)
    : input.canonicalUri
      ? host.getSourceByCanonicalUri(input.canonicalUri)
      : null;
  const record = prepareKnowledgeSourceRecord(input, existing);
  assertKnowledgeWriteCurrent(assertCurrent);
  writeKnowledgeSourceRow(host.sqlite, record);
  host.sources.set(record.id, record);
  await host.save();
  return record;
}

export async function replaceKnowledgeSourceRecord(
  host: KnowledgeSourceWriteHost,
  record: KnowledgeSourceRecord,
): Promise<void> {
  // A restored value is a new observation; never revive an earlier row identity.
  const copied = copyKnowledgeRepresentation(record, snapshotNodeInput(record));
  await host.init();
  writeKnowledgeSourceRow(host.sqlite, copied);
  host.sources.set(copied.id, copied);
  await host.save();
}
