/**
 * Contract creation and start pipelines: standard, from-plan, owner-record,
 * owned, and idempotent keyed starts, plus owner record spawning and input
 * capture.
 */
import { isDeepStrictEqual } from 'node:util';
import { RefusalError, refusal } from '@goodvibes/engine/errors';
import { assertSynchronousJudgmentGuard } from '@goodvibes/judgment/decisions';
import { emptyWorkItemUsage } from '../orchestration/types.js';
import { currentInvocationClientOrigin } from '../control-plane/origin-liveness.js';
import { captureAutonomousSource, retainAutonomousSource } from '../permissions/autonomous.js';
import {
  bindContractActionSignal,
  getContractActionSignal,
  getContractActionSource,
  startContractOwner,
} from '../tools/agent/contract-binding.js';
import type { AgentRecord } from '../tools/agent/index.js';
import { summarizeError } from '../utils/error-display.js';
import { acquireProcessLock, ProcessLockBusyError, type HeldProcessLock } from '../utils/process-lock.js';
import { contractGateProblems } from './config.js';
import { numberDraft } from './draft-plan.js';
import { DurableContractAdmissionError } from './durable-admission.js';
import { resolveContractGitPlacement } from './git-placement.js';
import { bindNativeContractSource, captureNativeContractSource, nativeSourceCriteria } from './native-source.js';
import { bindOwnedContractSource } from './owned-source.js';
import type { ContractRun, RunEnv } from './run-context.js';
import {
  AGENT_MANAGER_SESSION_ID,
  type ContractStartOptions,
  type CreateContractExtra,
  type IdempotentStartedContract,
  type IdempotentStartRequest,
  type OwnedStartedContract,
  type RunnerState,
  type SettlementEntry,
  type StartedContract,
} from './runner-types.js';
import { contractIdempotencyLockPath, type ContractCreationReservation, type ContractStore } from './store.js';
import {
  CURRENT_CONTRACT_SCHEMA_VERSION,
  newContractId,
  type Contract,
  type ContractView,
  type StartContractInput,
  type StartFromPlanInput,
} from './types.js';

/** The retry key was already used for a start with a different request: a refusal (state, reason, next step), status 409. */
function idempotencyKeyReused(contractId: string): RefusalError {
  return new RefusalError(refusal({
    code: 'IDEMPOTENCY_KEY_REUSED',
    state: `the key already started contract ${contractId}`,
    reason: 'This Idempotency-Key was already used to start a contract with a different request',
    next: ['Send a new Idempotency-Key for a different request, or repeat the first request exactly to get its contract'],
    status: 409,
  }));
}

/** The retry key could not be recorded or locked: nothing was started, because an unkeyed start could run twice. */
function idempotencyKeyUnrecorded(error: unknown): RefusalError {
  return new RefusalError(refusal({
    code: 'CONTRACT_KEY_UNRECORDED',
    state: 'no contract was started',
    reason: `The Idempotency-Key could not be recorded in the project's contract directory (${summarizeError(error)}), so a retry could not find this start`,
    next: ['Make the project\'s .goodvibes/contracts directory writable and send the same request with the same key again', 'Or send the request without an Idempotency-Key if a second start on retry is acceptable'],
    status: 503,
    retryable: false,
  }));
}

/** Another process is starting a contract with this key and has not published it within the wait. */
function idempotencyKeyInFlight(): RefusalError {
  return new RefusalError(refusal({
    code: 'IDEMPOTENCY_KEY_IN_FLIGHT',
    state: 'a start with this key is still running in another process',
    reason: 'A contract start with this Idempotency-Key is still being prepared elsewhere on this project',
    next: ['Send the same request with the same key again in a few seconds; it returns that contract once it is published'],
    status: 409,
    retryable: true,
  }));
}

/** The request a retry must repeat, in a canonical form: the same fields in any order give the same text. */
function startFingerprint(input: Pick<StartContractInput, 'ask' | 'sessionId' | 'origin' | 'projectRoot' | 'isolation'>, kind: 'start' | 'dispatch' = 'start'): string {
  const fields: Record<string, unknown> = kind === 'dispatch'
    ? { ask: input.ask, projectRoot: input.projectRoot }
    : { ask: input.ask, sessionId: input.sessionId, origin: input.origin, projectRoot: input.projectRoot, isolation: input.isolation ?? null };
  return JSON.stringify(Object.fromEntries(Object.keys(fields).sort().map((key) => [key, fields[key]])));
}

/** The canonical request a dispatch retry key is recorded with (ask and workspace), for a lookup before anything is created. */
export function dispatchStartFingerprint(ask: string, projectRoot: string): string {
  return startFingerprint({ ask, sessionId: '', origin: 'hosted', projectRoot }, 'dispatch');
}

export interface RunnerStartDeps {
  readonly state: RunnerState;
  readonly env: RunEnv;
  readonly activeCount: () => number;
  readonly admit: (run: ContractRun) => void;
  readonly reserveSettlement: (contractId: string) => SettlementEntry;
  readonly newRun: (contract: Contract) => ContractRun;
  readonly cancelRun: (run: ContractRun, reason: string) => boolean;
  readonly endOnHostFault: (run: ContractRun, what: string, error?: unknown) => void;
  readonly withCheckpointWarning: <T extends Pick<ContractView, 'id' | 'status' | 'statusLine'>>(view: T) => T;
}

export interface RunnerStart {
  captureStartInput(input: StartContractInput, captureModel?: boolean): StartContractInput;
  reserveCreation(id: string): ContractCreationReservation;
  spawnOwner(input: Omit<StartContractInput, 'proposedUnits'>, id: string, restoredOwnerId?: string): AgentRecord;
  create(
    input: Omit<StartContractInput, 'proposedUnits'> & Pick<StartContractInput, 'proposedUnits'>,
    id: string,
    owner: AgentRecord,
    extra: CreateContractExtra,
    requireSettlement?: boolean,
    deferAdmission?: boolean,
  ): StartedContract;
  start(input: StartContractInput, options?: ContractStartOptions, reserved?: (contractId: string) => void): Promise<StartedContract>;
  startIdempotent(input: StartContractInput, request: IdempotentStartRequest, options?: ContractStartOptions): Promise<IdempotentStartedContract>;
  startFromPlanIdempotent(input: StartFromPlanInput, request: IdempotentStartRequest, options?: ContractStartOptions): Promise<IdempotentStartedContract>;
  startFromPlan(input: StartFromPlanInput, options?: ContractStartOptions, reserved?: (contractId: string) => void): Promise<StartedContract>;
  startForOwner(record: AgentRecord, options?: ContractStartOptions, requireSettlement?: boolean): Promise<StartedContract>;
  assertOwnedExecution(): void;
  startOwnedForOwner(record: AgentRecord, options?: ContractStartOptions): Promise<OwnedStartedContract>;
}

export function createRunnerStart(startDeps: RunnerStartDeps): RunnerStart {
  const { state, env } = startDeps;
  const { deps } = state;

  function captureStartInput(input: StartContractInput, captureModel = true): StartContractInput {
    if (input.nativeSource === undefined && deps.nativeDecisions !== undefined) throw new Error('Native admission requires the complete original source snapshot');
    if (input.nativeSource !== undefined && deps.nativeDecisions === undefined) throw new Error('Native contract requires its authenticated semantic owner');
    const selectedModel = input.selectedModel ?? (captureModel ? deps.getSelectedModel?.() : undefined);
    return { ...input,
      ...(input.budget === undefined ? {} : { budget: { ...input.budget } }),
      ...(input.proposedUnits === undefined ? {} : { proposedUnits: input.proposedUnits.map(unit => ({ ...unit })) }),
      ...(selectedModel === undefined ? {} : { selectedModel: { id: selectedModel.id, provider: selectedModel.provider, registryKey: selectedModel.registryKey, displayName: selectedModel.displayName } }),
      ...(input.nativeSource === undefined ? {} : { nativeSource: captureNativeContractSource(input.nativeSource) }),
    };
  }

  function reserveCreation(id: string): ContractCreationReservation {
    if (state.runs.has(id) || state.settlements.has(id) || state.durableLeases.has(id) || deps.store.get(id) !== null) throw new DurableContractAdmissionError('conflict');
    return deps.store.reserveCreation(id);
  }

  async function prepareStart(input: StartContractInput, id: string, options: ContractStartOptions, creation: ContractCreationReservation,
    extraCurrent: () => void = () => {}, ownerSignal?: AbortSignal) {
    const originalSignal = options.signal, assertion = options.assertCurrent;
    const signal = AbortSignal.any([state.placementAbort.signal, ...(originalSignal ? [originalSignal] : []), ...(ownerSignal ? [ownerSignal] : [])]);
    const current = (): void => {
      signal.throwIfAborted();
      if (state.disposed) throw new Error('Contract runner is disposed');
      assertSynchronousJudgmentGuard(assertion, () => new Error('Contract start requires a synchronous current owner'));
      extraCurrent(); creation.assertCurrent();
      signal.throwIfAborted();
    };
    current();
    const execution = await resolveContractGitPlacement(input.isolation ?? env.config().isolation, input.projectRoot, id, signal);
    current();
    return { execution, signal, current };
  }

  function failedStart(id: string, owner: AgentRecord | undefined, creation: ContractCreationReservation, error: unknown): void {
    const run = state.runs.get(id);
    if (run !== undefined && creation.owns(run.contract)) { startDeps.endOnHostFault(run, 'it could not be prepared to start', error); return; }
    try { if (owner !== undefined) deps.agentManager.cancel(owner.id); }
    finally {
      if (run === undefined) { const pending = state.settlements.get(id); pending?.resolve(); if (state.runs.get(id) === undefined && state.settlements.get(id) === pending) state.settlements.delete(id); }
    }
  }

  /** The owner record parents and surfaces wait on; it runs no executor. */
  function spawnOwner(input: Omit<StartContractInput, 'proposedUnits'>, id: string, restoredOwnerId?: string): AgentRecord {
    const clientOrigin = input.clientOrigin ?? currentInvocationClientOrigin();
    return deps.agentManager.spawn(
      {
        mode: 'spawn',
        task: input.ask,
        template: 'orchestrator',
        outsideContract: true,
        sessionId: input.sessionId,
        ...(input.selectedModel === undefined ? {} : { model: input.selectedModel.registryKey, provider: input.selectedModel.provider }),
        ...(input.parentAgentId === undefined ? {} : { parentAgentId: input.parentAgentId }),
      },
      { contractId: id, contractRole: 'owner', progress: `Contract ${id}: queued`, settled: startDeps.reserveSettlement(id).promise,
        ...(restoredOwnerId === undefined ? {} : { restoredOwnerId }),
        ...(clientOrigin === undefined ? {} : { clientOrigin }) },
    );
  }

  function create(
    input: Omit<StartContractInput, 'proposedUnits'> & Pick<StartContractInput, 'proposedUnits'>,
    id: string,
    owner: AgentRecord,
    extra: CreateContractExtra,
    requireSettlement = false,
    deferAdmission = false,
  ): StartedContract {
    const config = env.config();
    extra.current?.();
    const execution = extra.execution;
    const isolation = execution.isolation;
    const sourceOf = getContractActionSource(owner);
    const originalSource = input.nativeSource === undefined && sourceOf ? captureAutonomousSource(sourceOf()) : undefined;
    const clientOrigin = input.clientOrigin ?? owner.clientOrigin ?? currentInvocationClientOrigin();
    const contract: Contract = {
      id,
      ...(input.selectedModel === undefined ? {} : { selectedModel: input.selectedModel }),
      ...(extra.durableAdmission === undefined ? {} : { durableAdmission: extra.durableAdmission, durableLaunchState: 'prepared' as const }),
      schemaVersion: CURRENT_CONTRACT_SCHEMA_VERSION,
      sessionId: input.sessionId,
      origin: input.origin,
      ...(clientOrigin === undefined ? {} : { clientOrigin }),
      ...(input.ownerPrincipalId === undefined ? {} : { ownerPrincipalId: input.ownerPrincipalId }),
      ...(input.sessionCreatedForDispatch === true ? { sessionCreatedForDispatch: true as const } : {}),
      ask: input.ask,
      ...(originalSource ? { originalSource, taskEvidence: [owner.task, input.taskEvidence].filter(Boolean).join('\n\n') } : input.taskEvidence === undefined ? {} : { taskEvidence: input.taskEvidence }),
      ownerAgentId: owner.id,
      ...(input.parentAgentId === undefined ? {} : { parentAgentId: input.parentAgentId }),
      projectRoot: input.projectRoot,
      ...execution,
      ...(input.isolation !== undefined ? { requestedIsolation: input.isolation } : {}),
      ...(input.budget === undefined ? {} : { budget: input.budget }),
      ...(input.nativeSource === undefined ? {} : { nativeSource: input.nativeSource }),
      goal: input.nativeSource?.goal ?? originalSource?.goal ?? '',
      criteria: input.nativeSource === undefined ? [] : nativeSourceCriteria(input.nativeSource),
      groups: [],
      units: [],
      status: 'queued',
      checks: [],
      fixRounds: 0,
      escalations: [],
      decisions: [],
      usage: emptyWorkItemUsage(),
      judgmentUsage: { calls: 0, inputTokens: 0, outputTokens: 0 },
      plannerAgentIds: [],
      ...(input.proposedUnits === undefined ? {} : { proposedUnits: input.proposedUnits }),
      ...(extra.draftPlan === undefined ? {} : { draftPlan: extra.draftPlan }),
      createdAt: state.now(),
    };
    bindNativeContractSource(contract);
    bindOwnedContractSource(contract, owner);
    if (extra.signal) {
      const originalSignal = getContractActionSignal(contract);
      bindContractActionSignal(contract, originalSignal ? AbortSignal.any([originalSignal, extra.signal]) : extra.signal);
    }
    extra.current?.();
    // Complete exclusive first publication precedes run registration. A
    // competing/history ID survives every placement/spawn/persistence hook.
    extra.creation.assertCurrent();
    deps.store.publishCreation(extra.creation, contract);
    const run = startDeps.newRun(contract);
    run.requireSettlement = requireSettlement;
    deps.store.put(contract);
    extra.current?.();
    extra.creation.assertCurrent();
    // No executor or creation event is admitted until actual claim cleanup
    // succeeds. Future creators now see the durable initial checkpoint.
    extra.creation.release();
    // A gate that cannot run is said once here, to the owner, before any check
    // reports it as a failure to a worker.
    const gateProblems = contractGateProblems(deps.configManager);
    run.decide('created', id, `origin ${input.origin}; ${isolation} isolation${extra.draftPlan === undefined ? '' : `; ${extra.draftPlan.units.length} drafted units`}`
      + (gateProblems.length === 0 ? '' : `; gate settings: ${gateProblems.join(' ')}`));
    run.emit({ type: 'CONTRACT_CREATED', contractId: id, sessionId: input.sessionId, origin: input.origin, ask: input.ask, ownerAgentId: owner.id,
      ...(gateProblems.length === 0 ? {} : { gateProblems }) });
    if (owner.status === 'cancelled') startDeps.cancelRun(run, 'the owner was cancelled during spawn');
    if (run.terminal || deferAdmission) {
      // Re-entrant creation/spawn listeners can stop the owner before admission.
    } else if (startDeps.activeCount() < config.maxActiveContracts) {
      startDeps.admit(run);
    } else {
      state.queue.push(run);
      run.decide('queued', id, `${config.maxActiveContracts} contracts are active; waiting for a slot`);
    }
    return { contract: run.view(), owner, settled: startDeps.reserveSettlement(id).promise };
  }

  /** `reserved` hears the new contract's id before anything is prepared or published (the retry key is recorded there). */
  function start(input: StartContractInput, options: ContractStartOptions = {}, reserved?: (contractId: string) => void): Promise<StartedContract> {
    if (state.disposed) throw new Error('Contract runner is disposed');
    const captured = captureStartInput(input);
    const id = newContractId(), creation = reserveCreation(id);
    return (async () => {
      let owner: AgentRecord | undefined;
      try {
        // Inside the try: a key that cannot be recorded refuses the start and gives the reserved id back.
        reserved?.(id);
        const prepared = await prepareStart(captured, id, options, creation);
        prepared.current();
        owner = spawnOwner(captured, id); prepared.current();
        return create(captured, id, owner, { ...prepared, creation });
      } catch (error) { failedStart(id, owner, creation, error); throw error; }
      finally { creation.release(); }
    })();
  }

  async function startKeyed(
    fingerprint: string,
    request: IdempotentStartRequest,
    options: ContractStartOptions,
    runStart: (record: (contractId: string) => void) => Promise<StartedContract>,
  ): Promise<IdempotentStartedContract> {
    const scope = `${request.principalId}\u0000${request.key}`;
    // A second call with the key while the first is still starting waits for it rather than starting again.
    const inFlight = state.idempotentStarts.get(scope);
    if (inFlight !== undefined) {
      const first = await inFlight;
      if (first.fingerprint !== fingerprint) throw idempotencyKeyReused(first.started.contract.id);
      return { ...first.started, replayed: true };
    }
    const operation = (async () => {
      // One starter per key across every process on this project: the key's lock is held from the read of its
      // record until the started contract's first checkpoint is published (start resolves after publication). A
      // second runner with the key waits, then finds that contract and replays it; it never starts a second one.
      let lock: HeldProcessLock;
      try { lock = await acquireProcessLock(contractIdempotencyLockPath(deps.store.projectRoot, scope), { signal: options.signal }); }
      catch (error) {
        if (error instanceof ProcessLockBusyError) throw idempotencyKeyInFlight();
        if (options.signal?.aborted) throw error;
        throw idempotencyKeyUnrecorded(error);
      }
      try {
        let known: ReturnType<ContractStore['readIdempotentStart']>;
        try { known = deps.store.readIdempotentStart(scope); }
        catch (error) {
          // A record that cannot be read for an I/O reason cannot be relied on to find this start again either.
          if (typeof (error as NodeJS.ErrnoException).code === 'string') throw idempotencyKeyUnrecorded(error);
          throw error;
        }
        if (known !== undefined) {
          if (known.fingerprint !== fingerprint) throw idempotencyKeyReused(known.contractId);
          let contract = deps.store.get(known.contractId) ?? deps.store.ended(known.contractId);
          if (contract === null) {
            const read = deps.store.load(known.contractId);
            // The key's contract was refused on read (quarantined): it is not replayed and not started again.
            if (read.kind === 'failed') throw new RefusalError(read.refusal);
            contract = read.kind === 'present' ? read.value : null;
          }
          if (contract !== null) return { fingerprint, started: { contract: startDeps.withCheckpointWarning(structuredClone(contract)), ownerAgentId: contract.ownerAgentId, replayed: true } };
          // Under the key's lock nobody is starting it: the start that recorded it ended before publishing, or its
          // contract was removed by hand. The key starts a new one.
          try { deps.store.forgetIdempotentStart(scope); } catch (error) { throw idempotencyKeyUnrecorded(error); }
        }
        // The key is recorded with the reserved id before anything is prepared or published, so a daemon that stops
        // after creating the contract finds it on the retry. A key that cannot be recorded refuses the start: an
        // unkeyed start would run again on the caller's retry.
        let recorded = false;
        const record = (contractId: string): void => {
          try { deps.store.recordIdempotentStart(scope, { contractId, fingerprint }); recorded = true; }
          catch (error) { throw idempotencyKeyUnrecorded(error); }
        };
        let started: StartedContract;
        try { started = await runStart(record); }
        catch (error) {
          // Nothing started: the key is free for the retry.
          if (recorded) { try { deps.store.forgetIdempotentStart(scope); } catch { /* the next start under the lock finds no contract and forgets it */ } }
          throw error;
        }
        return { fingerprint, started: { contract: started.contract, ownerAgentId: started.owner.id, replayed: false } };
      } finally { lock.release(); }
    })();
    state.idempotentStarts.set(scope, operation);
    try { return (await operation).started; }
    finally { if (state.idempotentStarts.get(scope) === operation) state.idempotentStarts.delete(scope); }
  }

  function startIdempotent(input: StartContractInput, request: IdempotentStartRequest, options: ContractStartOptions = {}): Promise<IdempotentStartedContract> {
    return startKeyed(startFingerprint(input, request.fingerprint), request, options, (record) => start(input, options, record));
  }

  /** A drafted plan started by retry key: the same key replays the first contract, after a restart too. */
  function startFromPlanIdempotent(input: StartFromPlanInput, request: IdempotentStartRequest, options: ContractStartOptions = {}): Promise<IdempotentStartedContract> {
    const fingerprint = `${startFingerprint(input)}\u0000${JSON.stringify(input.draft)}`;
    return startKeyed(fingerprint, request, options, (record) => startFromPlan(input, options, record));
  }

  function startFromPlan(input: StartFromPlanInput, options: ContractStartOptions = {}, reserved?: (contractId: string) => void): Promise<StartedContract> {
    if (state.disposed) throw new Error('Contract runner is disposed');
    const { draft, ...rest } = { ...input, ...captureStartInput(input) };
    const draftPlan = numberDraft(draft);
    const id = newContractId(), creation = reserveCreation(id);
    return (async () => {
      let owner: AgentRecord | undefined;
      try {
        // Inside the try: a key that cannot be recorded refuses the start and gives the reserved id back.
        reserved?.(id);
        const prepared = await prepareStart(rest, id, options, creation);
        prepared.current();
        owner = spawnOwner(rest, id); prepared.current();
        return create(rest, id, owner, { ...prepared, draftPlan, creation });
      } catch (error) { failedStart(id, owner, creation, error); throw error; }
      finally { creation.release(); }
    })();
  }

  function startForOwner(record: AgentRecord, options: ContractStartOptions = {}, requireSettlement = false): Promise<StartedContract> {
    if (deps.nativeDecisions !== undefined) throw new Error('Native agent starts require source-bearing host admission');
    if (state.disposed) throw new Error('Contract runner is disposed');
    if (record.contractId !== undefined) throw new Error(`agent ${record.id} already belongs to contract ${record.contractId}`);
    const id = newContractId();
    const sourceOf = getContractActionSource(record), ownerSignal = getContractActionSignal(record);
    const source = sourceOf === undefined ? undefined : captureAutonomousSource(sourceOf());
    const sourceIsCurrent = source === undefined ? undefined : retainAutonomousSource(source);
    const original = { id: record.id, task: record.task, directory: record.workingDirectory, parent: record.parentAgentId,
      proposed: record.proposedUnits?.map(unit => ({ ...unit })) };
    const input = captureStartInput({
      ask: source?.goal ?? original.task,
      // The contract belongs to the session that started its owner agent.
      sessionId: record.sessionId ?? AGENT_MANAGER_SESSION_ID,
      origin: 'agent-tool',
      projectRoot: record.workingDirectory ?? deps.projectRoot,
      ...(record.clientOrigin === undefined ? {} : { clientOrigin: record.clientOrigin }),
      ...(record.parentAgentId === undefined ? {} : { parentAgentId: record.parentAgentId }),
      ...(record.proposedUnits === undefined ? {} : { proposedUnits: record.proposedUnits }),
    });
    let bound = false;
    const recordCurrent = (): void => {
      if (record.id !== original.id || record.task !== original.task || record.workingDirectory !== original.directory
        || record.parentAgentId !== original.parent || !isDeepStrictEqual(record.proposedUnits, original.proposed)
        || record.contractId !== (bound ? id : undefined) || record.status === 'cancelled' || record.status === 'failed'
        || record.status === 'completed' || getContractActionSource(record) !== sourceOf || getContractActionSignal(record) !== ownerSignal
        || (bound && (record.contractRole !== 'owner' || record.reviewMode !== 'contract'))
        || (sourceOf && sourceIsCurrent && !sourceIsCurrent(sourceOf()))) throw new Error('The original contract owner changed during preparation');
    };
    const creation = reserveCreation(id);
    return (async () => {
      try {
        const prepared = await prepareStart(input, id, options, creation, recordCurrent, ownerSignal);
        prepared.current();
        record.contractId = id; record.contractRole = 'owner'; record.reviewMode = 'contract'; bound = true;
        startContractOwner(record, { contractId: id, contractRole: 'owner', progress: `Contract ${id}: queued`, settled: startDeps.reserveSettlement(id).promise }, deps.runtimeBus);
        prepared.current();
        return create(input, id, record, { ...prepared, creation }, requireSettlement);
      } catch (error) { if (bound) failedStart(id, record, creation, error); throw error; }
      finally { creation.release(); }
    })();
  }

  function assertOwnedExecution(): void {
    if (state.disposed) throw new Error('Contract runner is disposed');
    if (typeof deps.agentManager.join !== 'function') throw new Error('Owned contract requires agent execution settlement');
  }

  function startOwnedForOwner(record: AgentRecord, options: ContractStartOptions = {}): Promise<OwnedStartedContract> {
    assertOwnedExecution();
    return startForOwner(record, options, true).then(started => ({
      ...started,
      settled: started.settled!,
      cancel: (reason) => {
        const run = state.runs.get(started.contract.id);
        return run === undefined ? false : startDeps.cancelRun(run, reason);
      },
    }));
  }

  return {
    captureStartInput,
    reserveCreation,
    spawnOwner,
    create,
    start,
    startIdempotent,
    startFromPlanIdempotent,
    startFromPlan,
    startForOwner,
    assertOwnedExecution,
    startOwnedForOwner,
  };
}
