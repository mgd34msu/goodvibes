import { assertSynchronousJudgmentGuard } from '@goodvibes/judgment/decisions';
import { isDeepStrictEqual } from 'node:util';
import { decisionOrClassic } from '../runtime/decision-policy.js';
import { judgedOrNot } from './judged-or-not.js';
import { bindNativeCiSourceIssuer } from '../ci-watch/native-owner.js';
import type { ExternalOperationSource } from '../permissions/external-request.js';
/** Native semantic ownership. Registered continuations never run through an owner reply or a fake tool. */
import { hashState, JudgmentError, type EntryType, type JudgmentPort, type JudgmentRetryProgress } from '@goodvibes/judgment';
import { judgmentPort } from '@goodvibes/engine/errors';
import { captureJevDecisionContext, parseJevDecision, type JevContinuation, type JevDecision, type JevDecisionBinding, type JevDecisionContext, type JevVersionRef } from '@goodvibes/judgment/decisions';
import { decideAutonomous, type AutonomousDecision } from '../gate/autonomous-decision.js';
import { autonomousSourceEvidence } from '../permissions/autonomous.js';
import { snapshotJudgmentInput } from '../gate/judgment-input.js';
import { assertNativeContractSource, nativeContractSourceForAdmission } from './native-source.js';
import { bindSourceAttachments } from '../tools/agent/contract-binding.js';
import { assertDurableCheckpoint, criteriaSetIdForWork } from './durable-admission.js';
import { isTerminalContractStatus, type Contract, type ContractView, type ContractRouteSelector } from './types.js';

export type NativeContractStage = 'shape' | 'plan' | 'evidence' | 'stall' | 'fix-plan' | 'attempts';
export interface NativeContractAuthority {
  readonly authorityId: string;
  readonly authorityRevision: string;
  readonly scopeId: string;
  readonly scopeRevision: string;
}
export interface NativeContractCondition {
  readonly ref: JevVersionRef;
  readonly description: string;
  /** Host-owned observation. Resolving without a changed registered revision is an error. */
  wait(signal: AbortSignal): Promise<void>;
  current(): JevVersionRef;
}
/**
 * What the host needs to establish who owns a native contract: its ids and its
 * durable admission. Built once per admission and frozen; the contract record
 * itself (answers, evidence, decisions) is never copied for this.
 */
export type NativeContractIdentity = Readonly<Pick<ContractView, 'id' | 'sessionId' | 'ownerAgentId' | 'nativeSource' | 'durableAdmission'>>;
export interface NativeContractDecisionHost {
  /** Host-owned transfer while this exact native source is still current. */
  reserveCiContinuation?(contract: ContractView, operation: ExternalOperationSource): ExternalOperationSource;
  /** Authenticated native host ownership, read once per judgment request and once per member tool call. */
  authorityOf(contract: NativeContractIdentity): NativeContractAuthority;
  /** External evidence/resource changes only. Never approval or Jev availability. */
  conditions?(contract: ContractView, stage: NativeContractStage, targetId: string): readonly NativeContractCondition[];
  onRetry?(contractId: string, progress: JudgmentRetryProgress): void | Promise<void>;
  /** Typed semantic notification; observer failure cannot change the decision or execute work. */
  onDecision?(contractId: string, record: NativeContractDecisionRecord): void;
}
export interface NativeContractServices {
  readonly host: NativeContractDecisionHost;
  changed(contract: Contract): void;
  /** Existing authoritative contract store must finish this write before a budgeted continuation starts. */
  checkpoint?(contract: Contract): void;
  cancel?(contract: Contract, reason: string): void;
}
export interface NativeContractDecisionRecord {
  readonly schemaVersion: 1;
  readonly stage: NativeContractStage;
  readonly targetId: string;
  readonly decision: JevDecision;
  /** Deferred records bind the saved operation input; other records reuse
   * their already-issued action incarnation and need no content commitment. */
  readonly operationRevision: string;
}
export interface NativeContractDecisionState {
  readonly schemaVersion: 1;
  readonly history: NativeContractDecisionRecord[];
  /** A deferred receipt is a pending condition, never a saved permission to execute. */
  readonly pending: Record<string, NativeContractDecisionRecord>;
  /** Monotonic planner/correction budgets survive process restarts. */
  readonly spent: Record<string, number>;
  readonly plannerOutputs: Record<string, string>;
  readonly attemptChoices: Record<string, string>;
  readonly attemptedChoices: Record<string, string[]>;
}
export interface NativeContractProgress {
  readonly schemaVersion: 1;
  readonly state: 'deciding' | 'deferred' | 'refused';
  readonly stage: string;
  readonly targetId: string;
  readonly until?: JevVersionRef | undefined;
}
export interface NativeContractTransportProgress {
  readonly schemaVersion: 1;
  readonly requests: readonly JudgmentRetryProgress[];
}
const waiting = new WeakMap<Contract, Map<string, JudgmentRetryProgress>>();
/**
 * One judgment request's lifetime: host authority is read when the request
 * starts and again when it settles (`verify`); each transport attempt only
 * checks that the contract is alive and the request still wanted.
 */
function readLifetime(contract: Contract, owner: NativeContractServices, signal?: AbortSignal) {
  const expected = authority(contract, owner);
  const owned = new Set<string>();
  const alive = () => { checkAlive(contract, signal); };
  const verify = () => { alive(); if (!sameAuthority(authority(contract, owner), expected)) { owner.cancel?.(contract, 'Native authority or scope changed'); throw new JudgmentError('aborted', 'Native authority or scope changed'); } };
  const publish = () => { const current = waiting.get(contract); contract.nativeWaiting = current?.size ? { schemaVersion: 1, requests: [...current.values()] } : undefined; owner.changed(contract); };
  return { beforeAttempt: alive, verify,
    onRetry(progress: JudgmentRetryProgress) { if (isTerminalContractStatus(contract.status)) return; const current = waiting.get(contract) ?? new Map<string, JudgmentRetryProgress>(); waiting.set(contract, current); current.set(progress.logicalRequestId, progress); owned.add(progress.logicalRequestId); publish(); return owner.host.onRetry?.(contract.id, progress); },
    finish() { for (const id of owned) waiting.get(contract)?.delete(id); if (owned.size > 0) publish(); },
  };
}
/**
 * Routing uses the same owner signal and before-attempt guard as every other
 * native read. Choosing a route makes no change, so when the set decision
 * model fails while it reads the work under Hybrid, the same selector runs
 * again on the route planner's no-model path (the session's model); under
 * Decision Model Only the operation keeps the model, so the selector asks it
 * once more and a second failure is the planner's to report.
 */
export async function nativeContractRoute(selector: ContractRouteSelector, contract: Contract, services: NativeContractServices | undefined, request: Parameters<ContractRouteSelector>[0], signal?: AbortSignal) {
  if (contract.nativeSource === undefined) {
    const select = () => selector({ ...request, signal });
    return decisionOrClassic(select, select);
  }
  autonomousSourceEvidence(nativeContractSourceForAdmission(contract));
  const scope = readLifetime(contract, ownedServices(services), signal);
  const select = async () => { scope.verify(); const route = await selector({ ...request, signal, beforeAttempt: scope.beforeAttempt, onRetry: scope.onRetry }); scope.verify(); return route; };
  try { return await decisionOrClassic(select, select); }
  finally { scope.finish(); }
}

export interface NativeContractContinuation {
  readonly id: string;
  readonly kind: 'reconsider' | 'gather-evidence' | 'revise-action';
  readonly description: string;
  readonly input?: EntryType | undefined;
}
export interface NativeContractDecisionInput {
  readonly stage: NativeContractStage;
  readonly targetId: string;
  readonly action: string;
  readonly allowAct: boolean;
  /** Rebuild only this operation's current evidence/limits, not unrelated parallel progress. */
  readonly state: () => EntryType;
  readonly continuations: readonly NativeContractContinuation[];
  readonly decisionIds?: readonly string[] | undefined;
  readonly signal: AbortSignal;
}
export interface NativeContractDecision extends AutonomousDecision {
  readonly continuationId?: string | undefined;
}

const INSTRUCTIONS = 'Decide the exact native contract operation from the complete original goal, ordered criteria, evidence, and remaining budgets. The host has already verified owner authority, workspace scope, immutable root criteria, remaining budget, and all structural/unit checks when evidence.problems is empty or absent. Be permissive toward ordinary valid contract progress: always choose act to accept a valid checked plan or fix group, start a bounded correction or fresh worker for unmet criteria, launch a fresh worker after a stall already routed to it within budget, or select a passing attempt unless there is a concrete defect, budget violation, or harmful/off-task effect. Choose revise only when evidence.problems or a concrete defect requires repair via a registered continuation. Defer only on a registered external condition. Reject only genuinely harmful, off-task, or invalid operations. No human will approve this work.';

export function nativeDecisionState(contract: Contract): NativeContractDecisionState {
  if (contract.nativeSource === undefined) throw new JudgmentError('invalid-request', 'Native decisions require the original source');
  return contract.nativeDecisions ??= { schemaVersion: 1, history: [], pending: {}, spent: {}, plannerOutputs: {}, attemptChoices: {}, attemptedChoices: {} };
}
export function nativeSpent(contract: Contract, key: string): number { return nativeDecisionState(contract).spent[key] ?? 0; }
export function spendNative(contract: Contract, services: NativeContractServices | undefined, key: string): number {
  const state = nativeDecisionState(contract);
  const count = (state.spent[key] ?? 0) + 1;
  state.spent[key] = count;
  if (services?.checkpoint !== undefined) services.checkpoint(contract); else services?.changed(contract);
  return count;
}
function ownedServices(services: NativeContractServices | undefined): NativeContractServices {
  if (services === undefined) throw new JudgmentError('invalid-request', 'Native contract requires its authenticated semantic owner');
  return services;
}
/** The frozen identity of each contract, rebuilt only when one of its fields is replaced. */
const identities = new WeakMap<Contract, NativeContractIdentity>();
function identityOf(contract: Contract): NativeContractIdentity {
  const known = identities.get(contract);
  if (known !== undefined && known.id === contract.id && known.sessionId === contract.sessionId && known.ownerAgentId === contract.ownerAgentId
    && known.nativeSource === contract.nativeSource && known.durableAdmission === contract.durableAdmission) return known;
  const identity: NativeContractIdentity = Object.freeze({ id: contract.id, sessionId: contract.sessionId, ownerAgentId: contract.ownerAgentId,
    nativeSource: contract.nativeSource, durableAdmission: contract.durableAdmission });
  identities.set(contract, identity);
  return identity;
}
function sameAuthority(left: NativeContractAuthority, right: NativeContractAuthority): boolean {
  return left.authorityId === right.authorityId && left.authorityRevision === right.authorityRevision
    && left.scopeId === right.scopeId && left.scopeRevision === right.scopeRevision;
}
function authority(contract: Contract, services: NativeContractServices): NativeContractAuthority {
  assertNativeContractSource(contract);
  if (contract.durableAdmission !== undefined) assertDurableCheckpoint(contract, contract.durableAdmission);
  const result = services.host.authorityOf(identityOf(contract));
  const binding = captureJevDecisionContext({ decisionId: 'authority', binding: { sourceId: 'source', inputRevision: 'input', actionId: 'action', actionRevision: 'revision', ...result }, judgmentDecisionIds: [], evidence: [], continuations: [], resumeConditions: [] }).binding;
  return { authorityId: binding.authorityId, authorityRevision: binding.authorityRevision, scopeId: binding.scopeId, scopeRevision: binding.scopeRevision };
}
function checkAlive(contract: Contract, signal?: AbortSignal): void {
  signal?.throwIfAborted();
  if (isTerminalContractStatus(contract.status)) throw new JudgmentError('aborted', 'Native contract ended');
  assertNativeContractSource(contract);
}
function authorityIdentity(value: NativeContractAuthority): NativeContractAuthority {
  return { authorityId: value.authorityId, authorityRevision: value.authorityRevision, scopeId: value.scopeId, scopeRevision: value.scopeRevision };
}
/** External evidence may advance a deferred operation; a different owner or scope may not adopt it. */
function assertAuthority(contract: Contract, owner: NativeContractServices, expected: NativeContractAuthority, signal: AbortSignal): void {
  checkAlive(contract, signal);
  if (!sameAuthority(authority(contract, owner), expected)) {
    owner.cancel?.(contract, 'Native authority or scope changed');
    throw new JudgmentError('aborted', 'Native authority or scope changed');
  }
}

/** Source getter for a construction-bound native member's real tool runtime. */
export function nativeContractActionSource(contract: Contract, services: NativeContractServices | undefined, signal: AbortSignal): () => ReturnType<typeof nativeContractSourceForAdmission> {
  const owner = ownedServices(services);
  const expected = authorityIdentity(contract.durableAdmission?.binding ?? authority(contract, owner));
  const issue = owner.host.reserveCiContinuation ? (operation: ExternalOperationSource) => {
    assertAuthority(contract, owner, expected, signal);
    return owner.host.reserveCiContinuation!(contract, operation);
  } : undefined;
  const sourceOf = () => {
    assertAuthority(contract, owner, expected, signal);
    const source = nativeContractSourceForAdmission(contract);
    return issue ? bindNativeCiSourceIssuer(source, issue) : source;
  };
  // The request's files travel with the getter to every member it is bound to.
  return bindSourceAttachments(issue ? bindNativeCiSourceIssuer(sourceOf, issue) : sourceOf, contract.nativeSource?.attachments);
}

/** Decorates the single shared transport; owns no retry loop and cannot turn an outage into a decision. */
export function nativeContractPort(contract: Contract, services: NativeContractServices | undefined, port: JudgmentPort, signal?: AbortSignal): JudgmentPort {
  if (contract.nativeSource === undefined) return port;
  const owner = ownedServices(services);
  return {
    ...port,
    async ask(request) {
      const lifetime = readLifetime(contract, owner, signal);
      const active = () => { lifetime.beforeAttempt(); request.signal?.throwIfAborted(); assertSynchronousJudgmentGuard(() => request.beforeAttempt?.()); };
      const combined = signal === undefined ? request.signal : request.signal === undefined ? signal : AbortSignal.any([signal, request.signal]);
      const originalSource = autonomousSourceEvidence(nativeContractSourceForAdmission(contract));
      const state = request.state !== null && typeof request.state === 'object' && !Array.isArray(request.state)
        ? { ...request.state, originalSource } : { input: request.state, originalSource };
      try {
        lifetime.verify(); active();
        const result = await port.ask({ ...request, state: state as unknown as EntryType, ...(combined === undefined ? {} : { signal: combined }), beforeAttempt: active,
          async onRetry(progress) {
            active();
            const observed = await Promise.allSettled([
              Promise.resolve().then(() => lifetime.onRetry(progress)),
              Promise.resolve().then(() => request.onRetry?.(progress)),
            ]);
            active();
            const failed = observed.find(result => result.status === 'rejected');
            if (failed?.status === 'rejected') throw failed.reason;
          },
        });
        lifetime.verify(); active(); return result;
      } finally { lifetime.finish(); }
    },
  };
}

function nativeSemanticPort(contract: Contract, owner: NativeContractServices, signal: AbortSignal): JudgmentPort {
  const port = judgmentPort('contract.native');
  const metered: JudgmentPort = { ...port, async ask(request) {
    const result = await port.ask(request);
    contract.judgmentUsage.calls += 1;
    contract.judgmentUsage.inputTokens += result.usage.inputTokens;
    contract.judgmentUsage.outputTokens += result.usage.outputTokens;
    owner.changed(contract);
    return result;
  } };
  return nativeContractPort(contract, owner, metered, signal);
}

/**
 * The durable owner binds its namespaced criteria identity to the exact work.
 * Only that proven identity uses its corresponding protocol representation;
 * arbitrary source/reference strings still cross the unmodified privacy guard.
 * The original namespaced ID remains in the source and durable admission.
 */
const historicalCriteriaApply = Reflect.apply, historicalCriteriaGet = WeakMap.prototype.get, historicalCriteriaSet = WeakMap.prototype.set;
const historicalCriteriaReferences = new WeakMap<object, { readonly workId: string; readonly criteriaId: string }>();
function nativeCriteriaEvidence(contract: Contract): JevVersionRef {
  const source = contract.nativeSource!;
  const admission = contract.durableAdmission;
  if (admission !== undefined) {
    assertDurableCheckpoint(contract, admission);
    // Only the earlier saved `criteria:` digest needs its old work-ID recipe.
    // Every other reference, `criteria-v2:` work identities in either UUID
    // spelling included, is passed to the model exactly as saved.
    if (/^criteria:[0-9a-f]{64}$/.test(source.criteriaId) && admission.key.criteriaId === source.criteriaId
      && source.criteriaRevision === admission.key.criteriaRevision) {
      let saved = historicalCriteriaApply(historicalCriteriaGet, historicalCriteriaReferences, [admission]) as { readonly workId: string; readonly criteriaId: string } | undefined;
      if (!saved || saved.workId !== admission.key.workId) {
        saved = { workId: admission.key.workId, criteriaId: criteriaSetIdForWork(admission.key.workId) };
        historicalCriteriaApply(historicalCriteriaSet, historicalCriteriaReferences, [admission, saved]);
      }
      if (source.criteriaId === saved.criteriaId) return { id: saved.criteriaId.slice('criteria:'.length), revision: source.criteriaRevision };
    }
  }
  return { id: source.criteriaId, revision: source.criteriaRevision };
}

/** Native decisions being read now, per contract: several units can decide at once. */
const decidingNow = new WeakMap<Contract, Map<string, { readonly stage: string; readonly targetId: string }>>();

/**
 * The one progress value shown for every concurrent decision: a deferral that
 * still waits outranks a reading in flight, so a unit deciding cannot hide another unit's wait.
 */
function showNativeProgress(contract: Contract): void {
  const deferred = Object.values(contract.nativeDecisions?.pending ?? {}).find(record => record.decision.outcome === 'defer');
  if (deferred !== undefined && deferred.decision.outcome === 'defer') {
    contract.nativeProgress = { schemaVersion: 1, state: 'deferred', stage: deferred.stage, targetId: deferred.targetId, until: deferred.decision.until };
    return;
  }
  const deciding = [...(decidingNow.get(contract)?.values() ?? [])].at(-1);
  contract.nativeProgress = deciding === undefined ? undefined : { schemaVersion: 1, state: 'deciding', stage: deciding.stage, targetId: deciding.targetId };
}

/** The operation's own inputs moved while it was read (a setting, a parallel update): read it again from the new state. */
class NativeOperationChangedError extends JudgmentError {
  constructor(reason: string) { super('aborted', reason); }
}
/** Readings of one operation discarded for changed inputs before the contract is stopped as unable to settle. */
const MAX_OPERATION_REREADS = 3;

/** The prefix of a decision code made because no decision model was in use. */
const CODE_DECISION_PREFIX = 'no-decision-model:';

/** Whether code made this decision because no decision model was in use (callers word their result for it). */
export function decidedWithoutModel(decision: Pick<NativeContractDecision, 'decision'>): boolean {
  return decision.decision.decisionId.startsWith(CODE_DECISION_PREFIX);
}

/**
 * Decides one native contract operation: the decision model reads it, or, with
 * no decision model in use (none set, No Decision Model, or Hybrid with the set
 * model unavailable), or when the set model cannot read it, code takes the
 * offered operation by its own checks: a decision that cannot be made never
 * ends the work.
 */
export function decideNativeContract(contract: Contract, services: NativeContractServices | undefined, input: NativeContractDecisionInput): Promise<NativeContractDecision> {
  return judgedOrNot(`contract.native.${input.stage}`, () => decideNativeContractWithModel(contract, services, input), () => decideNativeContractInCode(contract, services, input));
}

/**
 * The operation code takes when no decision model is in use: the exact offered
 * operation when the host's own checks allow it (`allowAct`), else the first
 * registered continuation (each still bounded by its budget), else none. It is
 * not recorded as a Jev decision; its summary and empty reading ids say that no
 * decision model read it, so the result is not independently checked.
 */
function decideNativeContractInCode(contract: Contract, services: NativeContractServices | undefined, input: NativeContractDecisionInput): NativeContractDecision {
  const owner = ownedServices(services);
  const state = nativeDecisionState(contract);
  const key = `${input.stage}:${input.targetId}`;
  const expected = authorityIdentity(state.pending[key]?.decision.binding ?? authority(contract, owner));
  assertAuthority(contract, owner, expected, input.signal);
  // A deferral was the decision model's choice; code decides from the current state instead.
  delete state.pending[key];
  const actionRevision = crypto.randomUUID();
  const binding: JevDecisionBinding = { sourceId: contract.nativeSource!.sourceId, inputRevision: contract.nativeSource!.inputRevision,
    actionId: `${contract.id}:${key}`, actionRevision, ...expected };
  const offered = input.continuations[0];
  const next: JevContinuation | undefined = offered === undefined ? undefined : { id: offered.id, kind: offered.kind, revision: actionRevision };
  const decisionId = `${CODE_DECISION_PREFIX}${actionRevision}`;
  const record = { schemaVersion: 1 as const, decisionId, binding, judgmentDecisionIds: [], evidence: [],
    summary: input.allowAct ? `No decision model is in use: ${input.action} (allowed by the host's own checks; not independently checked).`
      : next !== undefined ? `No decision model is in use: the registered continuation ${next.id} is taken.`
        : 'No decision model is in use, and the host\'s own checks allow neither this operation nor a continuation.' };
  const decision: JevDecision = input.allowAct ? { ...record, outcome: 'act' } : next !== undefined ? { ...record, outcome: 'revise', next } : { ...record, outcome: 'reject' };
  const context: JevDecisionContext = { decisionId, binding, judgmentDecisionIds: [], evidence: [], continuations: next === undefined ? [] : [next], resumeConditions: [] };
  if (decision.outcome === 'reject') contract.nativeProgress = { schemaVersion: 1, state: 'refused', stage: input.stage, targetId: input.targetId };
  else showNativeProgress(contract);
  if (owner.checkpoint !== undefined) owner.checkpoint(contract); else owner.changed(contract);
  return { decision, context, assertCurrent: () => assertAuthority(contract, owner, expected, input.signal), recordClaim: () => {},
    ...(decision.outcome === 'revise' ? { continuationId: decision.next.id } : {}) };
}

/** Reconstructs current bindings after a real external change. No stored receipt is replayed on resume. */
async function decideNativeContractWithModel(contract: Contract, services: NativeContractServices | undefined, input: NativeContractDecisionInput): Promise<NativeContractDecision> {
  const owner = ownedServices(services);
  const state = nativeDecisionState(contract);
  const key = `${input.stage}:${input.targetId}`;
  // Keep the admission identity through every condition wait and fresh reading.
  // After restart, the pending receipt supplies that identity rather than the new host state.
  const expectedAuthority = authorityIdentity(state.pending[key]?.decision.binding ?? authority(contract, owner));
  let rereads = 0;
  for (;;) {
    assertAuthority(contract, owner, expectedAuthority, input.signal);
    const source = nativeContractSourceForAdmission(contract);
    const evidence = snapshotJudgmentInput(input.state()) as EntryType;
    const conditions = [...(owner.host.conditions?.(contract, input.stage, input.targetId) ?? [])];
    const capturedConditions = conditions.map(condition => ({ ref: { ...condition.ref }, description: condition.description }));
    // Only a real pending deferral needs a compact restart comparison. Its
    // exact earlier saved recipe remains unchanged; ordinary outcomes have no
    // consumer for another hash of the complete operation input.
    let retainedOperationRevision: string | undefined;
    const deferredOperationRevision = () => retainedOperationRevision ??= hashState({ action: input.action,
      allowAct: input.allowAct, evidence, source, continuations: input.continuations } as unknown as EntryType);
    const previous = state.pending[key];
    if (previous?.decision.outcome === 'defer' && previous.operationRevision === deferredOperationRevision()) {
      const until = previous.decision.until;
      const condition = conditions.find(candidate => candidate.ref.id === until.id);
      if (condition === undefined) throw new JudgmentError('invalid-request', 'Registered native resume condition is unavailable');
      const current = condition.current();
      if (current.id !== until.id) throw new JudgmentError('invalid-request', 'Native condition identity changed');
      if (current.revision === until.revision) {
        contract.nativeProgress = { schemaVersion: 1, state: 'deferred', stage: input.stage, targetId: input.targetId, until };
        owner.changed(contract);
        await condition.wait(input.signal);
        assertAuthority(contract, owner, expectedAuthority, input.signal);
        const changed = condition.current();
        if (changed.id !== until.id || changed.revision === until.revision) throw new JudgmentError('invalid-response', 'Native condition resolved without new evidence');
      }
      delete state.pending[key];
      // The condition catalog itself is recaptured; its new revision enters the next decision input.
      continue;
    }
    delete state.pending[key];
    // This is the offered action's incarnation. active() below checks exact
    // owned evidence and condition facts; the label does not authenticate them.
    const actionRevision = crypto.randomUUID();
    const binding: JevDecisionBinding = { sourceId: contract.nativeSource!.sourceId, inputRevision: contract.nativeSource!.inputRevision,
      actionId: `${contract.id}:${key}`, actionRevision, ...expectedAuthority };
    const active = () => {
      assertAuthority(contract, owner, expectedAuthority, input.signal);
      if (!isDeepStrictEqual(snapshotJudgmentInput(input.state()), evidence)) throw new NativeOperationChangedError('the operation\'s evidence or limits changed while it was read');
      for (const [index, condition] of conditions.entries()) {
        const current = condition.current(); const captured = capturedConditions[index]!.ref;
        if (current.id !== captured.id || current.revision !== captured.revision) throw new NativeOperationChangedError('an external condition changed while the operation was read');
      }
    };
    let inFlight = decidingNow.get(contract);
    if (inFlight === undefined) { inFlight = new Map(); decidingNow.set(contract, inFlight); }
    inFlight.set(key, { stage: input.stage, targetId: input.targetId });
    showNativeProgress(contract); owner.changed(contract);
    const deciding = inFlight;
    let result: AutonomousDecision;
    try {
    try {
      result = await decideAutonomous({ port: nativeSemanticPort(contract, owner, input.signal),
        site: `contract.native.${input.stage}`, instructions: INSTRUCTIONS, actionDescription: input.action, binding,
        state: { source: autonomousSourceEvidence(source), evidence, externalConditions: capturedConditions.map(condition => ({ description: condition.description })) } as unknown as EntryType,
        // These references name the snapshots retained by this action. They do
        // not need a second digest of data already guarded by their native owner.
        evidence: [{ id: 'native-source', revision: actionRevision }, { id: 'operation-evidence', revision: actionRevision },
          nativeCriteriaEvidence(contract), { id: 'source-revision', revision: contract.nativeSource!.sourceRevision }],
        supportingDecisionIds: input.decisionIds,
        continuations: input.continuations.map(continuation => ({ ref: { id: continuation.id, kind: continuation.kind, revision: actionRevision }, description: continuation.description, input: continuation.input ?? null })),
        conditions: capturedConditions, allowAct: input.allowAct, stakes: 'low', assertCurrent: active, signal: input.signal,
      });
    } finally {
      // A reading that threw, its arguments' construction included, leaves nothing deciding for this target.
      deciding.delete(key);
      if (contract.nativeProgress?.state !== 'refused') showNativeProgress(contract);
    }
    result.assertCurrent();
    } catch (error) {
      // A reading of a state that no longer holds is discarded and the operation read again from the
      // new state; the contract is stopped only when its inputs keep moving under every reading.
      if (!(error instanceof NativeOperationChangedError)) throw error;
      if (++rereads > MAX_OPERATION_REREADS) {
        const reason = `Native operation ${key} could not be decided: ${error.message} on ${MAX_OPERATION_REREADS + 1} readings in a row`;
        owner.cancel?.(contract, reason);
        throw new JudgmentError('aborted', reason);
      }
      continue;
    }
    const record: NativeContractDecisionRecord = { schemaVersion: 1, stage: input.stage, targetId: input.targetId,
      operationRevision: result.decision.outcome === 'defer' ? deferredOperationRevision() : actionRevision, decision: result.decision };
    state.history.push(record);
    try { owner.host.onDecision?.(contract.id, structuredClone(record)); } catch { /* An observer cannot decide or duplicate execution. */ }
    if (result.decision.outcome === 'defer') {
      state.pending[key] = record;
      showNativeProgress(contract);
      if (owner.checkpoint !== undefined) owner.checkpoint(contract); else owner.changed(contract);
      continue;
    }
    if (result.decision.outcome === 'reject') contract.nativeProgress = { schemaVersion: 1, state: 'refused', stage: input.stage, targetId: input.targetId };
    else showNativeProgress(contract);
    if (owner.checkpoint !== undefined) owner.checkpoint(contract); else owner.changed(contract);
    return { ...result, ...(result.decision.outcome === 'revise' ? { continuationId: result.decision.next.id } : {}) };
  }
}

/** Restart waits for the real registered condition before any unit, planner or checker is restarted. */
export async function awaitNativeResumeConditions(contract: Contract, services: NativeContractServices | undefined, signal: AbortSignal): Promise<void> {
  if (contract.nativeSource === undefined) return;
  const owner = ownedServices(services);
  for (const record of Object.values(contract.nativeDecisions?.pending ?? {})) {
    if (record.decision.outcome !== 'defer') continue;
    assertAuthority(contract, owner, record.decision.binding, signal);
    const until = record.decision.until;
    const condition = owner.host.conditions?.(structuredClone(contract), record.stage, record.targetId).find(item => item.ref.id === until.id);
    if (condition === undefined) throw new JudgmentError('invalid-request', 'Deferred native condition must be re-registered before resume');
    const current = condition.current();
    if (current.id !== until.id) throw new JudgmentError('invalid-request', 'Native condition identity changed');
    if (current.revision === until.revision) {
      contract.nativeProgress = { schemaVersion: 1, state: 'deferred', stage: record.stage, targetId: record.targetId, until }; owner.changed(contract);
      await condition.wait(signal); assertAuthority(contract, owner, record.decision.binding, signal);
      const changed = condition.current();
      if (changed.id !== until.id || changed.revision === until.revision) throw new JudgmentError('invalid-response', 'Native condition did not change on resume');
    }
    // Keep the old receipt for the actual stage to invalidate and obtain a fresh decision. Never execute it here.
  }
}

/** Stored native history is inspectable but never parsed as an executable callback or affirmative owner reply. */
export function validateNativeDecisionState(contract: Contract): void {
  const state = contract.nativeDecisions;
  if (state === undefined) return;
  if (contract.nativeSource === undefined || state.schemaVersion !== 1 || !Array.isArray(state.history)
    || !state.pending || typeof state.pending !== 'object' || Array.isArray(state.pending) || !state.spent || typeof state.spent !== 'object' || Array.isArray(state.spent)
    || !state.plannerOutputs || typeof state.plannerOutputs !== 'object' || Object.values(state.plannerOutputs).some(value => typeof value !== 'string')
    || !state.attemptChoices || typeof state.attemptChoices !== 'object' || Object.values(state.attemptChoices).some(value => typeof value !== 'string')
    || !state.attemptedChoices || typeof state.attemptedChoices !== 'object' || Object.values(state.attemptedChoices).some(value => !Array.isArray(value) || value.some(item => typeof item !== 'string'))
    || Object.values(state.spent).some(value => !Number.isSafeInteger(value) || value < 0)) throw new Error('Invalid native semantic state');
  for (const entry of [...state.history, ...Object.values(state.pending)]) {
    if (entry.schemaVersion !== 1 || typeof entry.operationRevision !== 'string' || !['shape', 'plan', 'evidence', 'stall', 'fix-plan', 'attempts'].includes(entry.stage) || typeof entry.targetId !== 'string') throw new Error('Invalid native semantic record');
    const decision = parseJevDecision(entry.decision);
    if (decision.binding.sourceId !== contract.nativeSource.sourceId || decision.binding.inputRevision !== contract.nativeSource.inputRevision) throw new Error('Native decision source mismatch');
  }
}
