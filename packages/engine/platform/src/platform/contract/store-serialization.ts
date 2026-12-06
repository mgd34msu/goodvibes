/**
 * Contract checkpoint serialization, parsing, validation, and progress diff path helpers.
 */
import { refusal, type Refusal } from '@goodvibes/engine/errors';
import { CONTRACT_STATUSES } from '../../events/contract.js';
import { isValidProcessOrigin } from '../control-plane/origin-liveness.js';
import { summarizeError } from '../utils/error-display.js';
import { logger } from '../utils/logger.js';
import type { ContractProgressTracker } from './checkpoint-progress.js';
import { restoreCurrentFileLabels, storedCurrentFileLabels } from './current-file-observations.js';
import { DurableContractAdmissions, isStoredAdmissionReference, parseDurableAdmission, storedAdmissionReference } from './durable-admission.js';
import { recoverPendingFixIdentities, recoverRepeatedStructuralCriteria } from './fix-identity.js';
import { isContractInputSnapshot } from './input-snapshot.js';
import { validateNativeDecisionState } from './native-decisions.js';
import { bindNativeContractSource } from './native-source.js';
import { ownedContractCheckpointText, type OwnedContractCheckpointRead } from './owned-checkpoint-read.js';
import { contractWithStoredReviewObservations, hydrateStoredReviewObservations } from './review-file-observations.js';
import { hydrateTreeBaselines, storedTreeBaselineOrigins } from './tree-baseline.js';
import { CURRENT_CONTRACT_SCHEMA_VERSION, isContractId, type Contract } from './types.js';
import { isRecord, type ContractSnapshot, type ContractSnapshotRejection } from './store-paths.js';

/**
 * The field a checkpoint keeps a piece of the daemon's Work stopped at a failed step in. The release before this one
 * (3.5.0) cannot answer a stop at a failed step of the daemon's Work, so on disk such work reads as ended work that
 * failed (which that release shows, and from which the person starts the work again), and what this version holds of
 * it (its waiting status, the stop at the step, its lines) is kept here, a field that release never reads. This
 * version reads its own field back: the work is again stopped at its failed step, with run it again and go on.
 */
export const HELD_AT_FAILED_STEP_FIELD = 'heldAtFailedStep';

interface HeldAtFailedStep {
  readonly status: Contract['status'];
  readonly escalations: Contract['escalations'];
  readonly statusLine?: string | undefined;
  readonly error?: string | undefined;
  readonly failureKind?: Contract['failureKind'];
  readonly completedAt?: number | undefined;
}

function isStepStop(entry: Contract['escalations'][number]): boolean {
  return entry.resolvedAt === undefined && entry.failurePause === true && entry.scope === 'unit';
}

/** The contract as a checkpoint stores it: strips transient live phase, and the daemon's Work stopped at a failed step reads as failed to 3.5.0. */
export function storedContractForm(contract: Contract): Contract {
  const base = 'planningPhase' in contract
    ? (() => {
        const { planningPhase: _planningPhase, ...rest } = contract;
        return rest as Contract;
      })()
    : contract;
  if (base.durableAdmission === undefined || base.sessionMode === true || base.status !== 'awaiting-owner') return base;
  const stops = base.escalations.filter(isStepStop);
  if (stops.length === 0 || base.escalations.some((entry) => entry.resolvedAt === undefined && !isStepStop(entry))) return base;
  const held: HeldAtFailedStep = {
    status: base.status, escalations: base.escalations,
    ...(base.statusLine === undefined ? {} : { statusLine: base.statusLine }),
    ...(base.error === undefined ? {} : { error: base.error }),
    ...(base.failureKind === undefined ? {} : { failureKind: base.failureKind }),
    ...(base.completedAt === undefined ? {} : { completedAt: base.completedAt }),
  };
  const steps = stops.map((entry) => base.units.find((unit) => unit.id === entry.targetId)).map((unit, index) => `"${unit?.title || unit?.brief || stops[index]!.targetId}"`);
  const reason = base.units.find((unit) => unit.id === stops[0]!.targetId)?.failureReason;
  const said = `The work failed at the step ${steps.join(' and ')}${reason ? `: ${reason}` : ''}. Start it again to run it once more.`;
  return {
    ...base, status: 'failed', escalations: base.escalations.filter((entry) => !isStepStop(entry)),
    statusLine: said, error: said, completedAt: base.statusChangedAt ?? base.createdAt,
    [HELD_AT_FAILED_STEP_FIELD]: held,
  } as Contract;
}

/** This version's own reading of a checkpoint written by {@link storedContractForm}: back at its failed step, in place. */
function restoreContractForm(contract: Contract): void {
  const record = contract as unknown as Record<string, unknown>;
  const held = record[HELD_AT_FAILED_STEP_FIELD];
  if (held === undefined) return;
  delete record[HELD_AT_FAILED_STEP_FIELD];
  if (!isRecord(held) || typeof held['status'] !== 'string' || !Array.isArray(held['escalations'])) return;
  // Written only for a contract whose status was failed for 3.5.0's sake: any other status means 3.5.0 moved it on.
  if (contract.status !== 'failed') return;
  for (const field of ['status', 'escalations', 'statusLine', 'error', 'failureKind', 'completedAt'] as const) {
    if (held[field] === undefined) delete record[field];
    else record[field] = held[field];
  }
}

/**
 * The envelope as JSON; null when the contract cannot be serialized. A native
 * contract's admission is stored as a reference to its receipt file.
 */
export function serializeContract(contract: Contract, writtenAt: number): string | null {
  contract = storedContractForm(contract);
  try {
    const labels = storedCurrentFileLabels(contract);
    const stored = contractWithStoredReviewObservations(contract);
    const body = stored.durableAdmission === undefined ? stored : { ...stored, durableAdmission: storedAdmissionReference(stored.durableAdmission) };
    const snapshot = { schemaVersion: CURRENT_CONTRACT_SCHEMA_VERSION, writtenAt, contract: body,
      ...(labels === undefined ? {} : { nativeFileLabels: labels }), treeBaselineOrigins: storedTreeBaselineOrigins(contract) };
    return JSON.stringify(snapshot);
  } catch (error) {
    logger.error('contract store: JSON serialization failed', { contractId: contract.id, error: summarizeError(error) });
    return null;
  }
}

/** The fields a resume or a view reads without checking; anything else is optional or checked where used. */
function isContractShape(value: unknown): value is Contract {
  if (!isRecord(value)) return false;
  if (value['durableAdmission'] !== undefined) {
    try {
      const stored = value['durableAdmission'];
      // A reference is resolved from the receipt file of this contract id, which must carry the same payload.
      const admission = isStoredAdmissionReference(stored)
        ? new DurableContractAdmissions(String(value['projectRoot'])).findByContractId(String(value['id']))
        : parseDurableAdmission(stored);
      if (admission === null || (isStoredAdmissionReference(stored) && admission.payloadRevision !== stored.payloadRevision)) return false;
      if (admission.contractId !== value['id'] || admission.ownerAgentId !== value['ownerAgentId']
        || (value['durableLaunchState'] !== 'prepared' && value['durableLaunchState'] !== 'launch-claimed')) return false;
      value['durableAdmission'] = admission;
    } catch { return false; }
  }
  return isContractId(value['id'])
    && (value['isolation'] === 'worktree' || value['isolation'] === 'shared')
    && (value['requestedIsolation'] === undefined || value['requestedIsolation'] === 'auto' || value['requestedIsolation'] === 'worktree' || value['requestedIsolation'] === 'shared')
    && typeof value['status'] === 'string' && (CONTRACT_STATUSES as readonly string[]).includes(value['status'])
    && typeof value['sessionId'] === 'string'
    && (value['ownerPrincipalId'] === undefined || typeof value['ownerPrincipalId'] === 'string')
    && (value['clientOrigin'] === undefined || isValidProcessOrigin(value['clientOrigin']))
    && typeof value['ownerAgentId'] === 'string'
    && typeof value['ask'] === 'string'
    && typeof value['projectRoot'] === 'string'
    && (value['inputSnapshot'] === undefined || isContractInputSnapshot(value['inputSnapshot']))
    && typeof value['createdAt'] === 'number'
    && Array.isArray(value['criteria'])
    && Array.isArray(value['groups'])
    && Array.isArray(value['units'])
    && Array.isArray(value['checks'])
    && Array.isArray(value['escalations'])
    && Array.isArray(value['decisions']);
}

/** A contract whose admission record could not be read: not evidence that its checkpoint is safe to use. */
export function unreadableAdmission(contractId: string, error: unknown): Refusal {
  return refusal({
    code: 'CONTRACT_CHECKPOINT_REFUSED',
    state: `the admission record of contract ${contractId} could not be read`,
    reason: `Contract ${contractId}'s admission record could not be read (${summarizeError(error)}), so its checkpoint is not used.`,
    next: ['Inspect the contract admissions under .goodvibes, then resume again.', `Or cancel the contract: goodvibes-contract cancel ${contractId}.`],
    retryable: false,
  });
}

/**
 * Parses an envelope. A snapshot written by a newer schema is refused, never
 * partially trusted; so is one whose contract fails the shape check.
 */
export function parseContractSnapshot(json: string, receipt?: OwnedContractCheckpointRead, maximumVersion = CURRENT_CONTRACT_SCHEMA_VERSION): { readonly snapshot: ContractSnapshot } | { readonly rejected: ContractSnapshotRejection } {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return { rejected: 'unparseable' };
  }
  if (!isRecord(raw) || typeof raw['schemaVersion'] !== 'number' || !Number.isFinite(raw['schemaVersion'])) {
    return { rejected: 'not-an-envelope' };
  }
  if (raw['schemaVersion'] > maximumVersion) return { rejected: 'future-version' };
  if (!isContractShape(raw['contract'])) return { rejected: 'invalid-contract' };
  restoreContractForm(raw['contract']);
  if (raw['contract'].nativeDecisions !== undefined && raw['schemaVersion'] < 4) return { rejected: 'invalid-contract' };
  if (raw['contract'].nativeSource !== undefined && raw['schemaVersion'] < 3) return { rejected: 'invalid-contract' };
  try { bindNativeContractSource(raw['contract']); validateNativeDecisionState(raw['contract']); recoverRepeatedStructuralCriteria(raw['contract']); recoverPendingFixIdentities(raw['contract']); } catch { return { rejected: 'invalid-contract' }; }
  if (raw['contract'].durableAdmission !== undefined && raw['schemaVersion'] < 2) return { rejected: 'invalid-contract' };
  try {
    hydrateStoredReviewObservations(raw['contract'], raw['schemaVersion'], json, receipt);
    hydrateTreeBaselines(raw['contract'], json, receipt);
    if (receipt !== undefined && raw['schemaVersion'] >= 6) restoreCurrentFileLabels(raw['contract'], receipt);
  }
  catch { return { rejected: 'invalid-contract' }; }
  const writtenAt = typeof raw['writtenAt'] === 'number' && Number.isFinite(raw['writtenAt']) ? raw['writtenAt'] : 0;
  return { snapshot: { schemaVersion: raw['schemaVersion'], writtenAt, contract: raw['contract'] } };
}

/** Public parsing retains metadata without creating native review provenance. */
export function readContractSnapshot(json: string): { readonly snapshot: ContractSnapshot } | { readonly rejected: ContractSnapshotRejection } {
  return parseContractSnapshot(json);
}

/** Internal restore seam: the receipt can only come from actual native file I/O. */
export function deserializeOwnedContractCheckpoint(receipt: OwnedContractCheckpointRead): Contract | null {
  const read = parseContractSnapshot(ownedContractCheckpointText(receipt), receipt);
  return 'snapshot' in read ? read.snapshot.contract : null;
}

/** The contract in an envelope, or null when the envelope is refused. */
export function deserializeContract(json: string): Contract | null {
  const read = readContractSnapshot(json);
  if ('rejected' in read) {
    logger.warn('contract store: snapshot refused', { reason: read.rejected });
    return null;
  }
  return read.snapshot.contract;
}

export type ProgressPath = readonly (string | number)[];

/** The paths a save from `base` to `contract` would write, or null when they cannot be read. Writes nothing. */
export function changedPaths(base: ContractProgressTracker, contract: Contract): ProgressPath[] | null {
  const change = base.diff(storedContractForm(contract), 0, () => 'unwritten');
  if (change.line === null) return [];
  try {
    const ops = (JSON.parse(change.line) as { readonly ops?: readonly { readonly p?: unknown }[] }).ops ?? [];
    const paths: ProgressPath[] = [];
    for (const op of ops) {
      if (!Array.isArray(op.p) || !op.p.every(key => typeof key === 'string' || typeof key === 'number')) return null;
      paths.push(op.p as ProgressPath);
    }
    return paths;
  } catch { return null; }
}

export function valueAt(root: unknown, path: ProgressPath): unknown {
  let node = root;
  for (const key of path) {
    if (node === null || typeof node !== 'object') return undefined;
    node = (node as Record<string | number, unknown>)[key];
  }
  return node;
}

/** One path is the other or contains it. */
export function overlaps(left: ProgressPath, right: ProgressPath): boolean {
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index++) if (left[index] !== right[index]) return false;
  return true;
}
