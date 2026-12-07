/**
 * Durable contract admission boundary: durable checkpoint loading and
 * inspection, boundary-guarded execution/launch, and atomic durable start,
 * resume, and join operations.
 */
import { assertNeverObserved, RefusalError } from '@goodvibes/engine/errors';
import { withUntrustedContentScope } from '../security/untrusted-content.js';
import { exitNativeAuthorityScope } from '../pairing/pairing-native-continuations.js';
import type { AgentRecord } from '../tools/agent/index.js';
import { summarizeError } from '../utils/error-display.js';
import {
  assertDurableCheckpoint,
  DurableContractAdmissionError,
  durableKeyIdentity,
  durablePayloadRevision,
  freezeDurableKey,
  freezeDurableRequest,
  nativeWorkContentScope,
  parseDurableAdmission,
  sameDurableRequest,
  type DurableContractAdmission,
  type DurableContractKey,
  type DurableContractRequest,
  type DurableStartedContract,
} from './durable-admission.js';
import { resolveContractGitPlacement } from './git-placement.js';
import { restoreContractInput } from './input-snapshot.js';
import { findZombieCause } from './resume.js';
import type { ContractRun, RunEnv } from './run-context.js';
import type { CreateContractExtra, RunnerState, StartedContract } from './runner-types.js';
import { deserializeOwnedContractCheckpoint, type ContractCreationReservation } from './store.js';
import {
  isOpaqueContractId,
  isTerminalContractStatus,
  newContractId,
  type Contract,
  type ContractFailureKind,
  type StartContractInput,
} from './types.js';

export interface RunnerDurableDeps {
  readonly state: RunnerState;
  readonly env: RunEnv;
  readonly activeCount: () => number;
  readonly assertOwnedExecution: () => void;
  readonly captureStartInput: (input: StartContractInput, captureModel?: boolean) => StartContractInput;
  readonly reserveCreation: (id: string) => ContractCreationReservation;
  readonly spawnOwner: (input: Omit<StartContractInput, 'proposedUnits'>, id: string, restoredOwnerId?: string) => AgentRecord;
  readonly create: (
    input: Omit<StartContractInput, 'proposedUnits'> & Pick<StartContractInput, 'proposedUnits'>,
    id: string,
    owner: AgentRecord,
    extra: CreateContractExtra,
    requireSettlement?: boolean,
    deferAdmission?: boolean,
  ) => StartedContract;
  readonly newRun: (contract: Contract) => ContractRun;
  readonly fail: (run: ContractRun, kind: ContractFailureKind, reason: string, settled?: boolean) => void;
  readonly endOnHostFault: (run: ContractRun, what: string, error?: unknown) => void;
  readonly activate: (run: ContractRun) => Promise<void>;
  readonly continueResumed: (run: ContractRun) => Promise<void>;
  readonly prepareNative: (run: ContractRun) => void;
}

export interface RunnerDurable {
  withCurrentDurableExecution(run: ContractRun, execute: () => Promise<void>, claimLaunch?: boolean): Promise<void>;
  launchDurable(run: ContractRun): Promise<void>;
  startDurable(request: DurableContractRequest): Promise<DurableStartedContract>;
  resumeDurable(key: DurableContractKey): Promise<DurableStartedContract>;
  inspectDurable(key: DurableContractKey): DurableStartedContract | null;
  joinDurable(key: DurableContractKey): Promise<void>;
}

export function createRunnerDurable(durableDeps: RunnerDurableDeps): RunnerDurable {
  const { state, env } = durableDeps;
  const { deps } = state;

  /**
   * A native contract's latest saved state: its own checkpoint file. The copy
   * in the admission receipt is the first checkpoint, read only when that file
   * was never published (a crash between the two writes at creation). Only an
   * absent file falls back to it: a checkpoint that was refused (quarantined,
   * unreadable) throws its refusal, so the contract is never started again
   * from its first checkpoint.
   */
  function durableCheckpoint(admission: DurableContractAdmission): Contract | null {
    const read = deps.store.load(admission.contractId);
    switch (read.kind) {
      case 'present': return read.value;
      case 'absent': return deserializeOwnedContractCheckpoint(state.durableAdmissions.checkpointRead(admission.key));
      case 'failed': throw new RefusalError(read.refusal);
      default: return assertNeverObserved(read);
    }
  }

  function durableResult(admission: DurableContractAdmission): DurableStartedContract {
    const contract = state.runs.get(admission.contractId)?.contract ?? durableCheckpoint(admission);
    if (contract === null || contract.durableAdmission?.payloadRevision !== admission.payloadRevision
      || contract.ownerAgentId !== admission.ownerAgentId) throw new DurableContractAdmissionError('checkpoint');
    assertDurableCheckpoint(contract, admission);
    const { input: _input, ...receipt } = admission;
    return { admission: Object.freeze(receipt), contract: structuredClone(contract), state: isTerminalContractStatus(contract.status)
      ? 'terminal' : contract.durableLaunchState ?? 'prepared' };
  }

  async function withCurrentDurableExecution(run: ContractRun, execute: () => Promise<void>, claimLaunch = false): Promise<void> {
    const admission = run.contract.durableAdmission;
    const boundary = deps.durableAdmission;
    if (admission === undefined || boundary === undefined) throw new DurableContractAdmissionError('boundary');
    let open = true;
    let invoked = false;
    let execution: Promise<void> | undefined;
    let boundaryFailed = false;
    let boundaryError: unknown;
    try {
      const boundaryResult = boundary.withCurrent(admission, (assertCurrent) => {
        if (!open || invoked || typeof assertCurrent !== 'function') throw new DurableContractAdmissionError('boundary');
        invoked = true;
        if (state.disposed || run.terminal || run.abort.signal.aborted) throw new DurableContractAdmissionError('boundary');
        if (claimLaunch) {
          run.contract.durableLaunchState = 'launch-claimed';
          if (!deps.store.write(run.id)) throw new DurableContractAdmissionError('checkpoint');
        }
        // Every borrowed/reentrant hook, including persistence and AgentManager's spawning events,
        // precedes this synchronous check. The host holds its ledger lock through invocation.
        assertDurableCheckpoint(run.contract, admission);
        const validity: unknown = assertCurrent();
        if (validity !== undefined) {
          void Promise.resolve(validity).catch(() => undefined);
          throw new DurableContractAdmissionError('boundary');
        }
        assertDurableCheckpoint(run.contract, admission);
        if (state.disposed || run.terminal || run.abort.signal.aborted) throw new DurableContractAdmissionError('boundary');
        // The work runs in a window of untrusted content of its own, never in the window of the request that started,
        // resumed or answered it: a later request from the person's program (the Work place reading its lists is a
        // fresh request of the person's) starts a new turn in that request's window, and a step's call admitted before
        // it would be refused as "evidence changed" (permissions/manager.ts `assertOwners`).
        execution = exitNativeAuthorityScope(() => withUntrustedContentScope(nativeWorkContentScope(admission.key), execute));
        // Observe rejection immediately even when the host's lock-release promise is still pending.
        void execution.catch(() => undefined);
      });
      if (boundaryResult === undefined) open = false;
      await boundaryResult;
      if (!invoked) throw new DurableContractAdmissionError('boundary');
    } catch (error) {
      boundaryFailed = true;
      boundaryError = error;
      durableDeps.endOnHostFault(run, claimLaunch ? 'it could not start: what it was admitted with no longer holds' : 'a step could not be started: what the work was admitted with no longer holds', error);
    } finally { open = false; }
    if (boundaryFailed) {
      // Launch may already have entered an executor. Failed lock release/commit is not drainage.
      try { await execution; } catch { /* Preserve the boundary failure after actual executor cleanup. */ }
      throw boundaryError;
    }
    // Do not hold the ledger lock for an executor's entire lifetime.
    await execution;
  }

  async function launchDurable(run: ContractRun): Promise<void> {
    let releaseBackground!: () => void;
    const launchSettled = new Promise<void>((resolve) => { releaseBackground = resolve; });
    try {
      return await withCurrentDurableExecution(run, () => {
        void run.work.run('contract work', async () => {
          await launchSettled;
          if (run.terminal || run.abort.signal.aborted) return;
          return run.contract.resumeFrom === undefined ? durableDeps.activate(run) : durableDeps.continueResumed(run);
        });
        return Promise.resolve();
      }, true);
    } finally {
      releaseBackground();
    }
  }

  async function startDurable(request: DurableContractRequest): Promise<DurableStartedContract> {
    // The caller has already bound this payload; defaults must not change its revision.
    const frozen = freezeDurableRequest({ ...request, input: durableDeps.captureStartInput(request.input, false) });
    durableDeps.assertOwnedExecution();
    if (state.disposed) throw new Error('Contract runner is disposed');
    if (deps.durableAdmission === undefined) throw new DurableContractAdmissionError('boundary');
    // An immutable binding is already committed before the host boundary runs. Exact delivery
    // replay must remain readable even while that boundary waits for its ledger transaction.
    const committed = state.durableAdmissions.read(frozen.key);
    if (committed !== null) {
      if (!sameDurableRequest(committed, frozen)) throw new DurableContractAdmissionError('conflict');
      return durableResult(committed);
    }
    const release = await state.durableAdmissions.lock(frozen.key);
    try {
      if (state.disposed) throw new Error('Contract runner is disposed');
      const existing = state.durableAdmissions.read(frozen.key);
      if (existing !== null) {
        if (!sameDurableRequest(existing, frozen)) throw new DurableContractAdmissionError('conflict');
        return durableResult(existing);
      }
      // Never mint another binding if a surviving contract proves the receipt went missing. The
      // contract-id index names every bound key in small files; no checkpoint is read for it.
      for (const { key } of state.durableAdmissions.indexedKeys()) {
        if (durableKeyIdentity(key) === durableKeyIdentity(frozen.key)
          || (frozen.input.nativeSource !== undefined && key.workId === frozen.key.workId && key.attemptId === frozen.key.attemptId)) {
          throw new DurableContractAdmissionError('checkpoint');
        }
      }
      // Ids from before the index existed have no entry in it; only their checkpoints are read.
      for (const storedId of deps.store.listStoredIds().filter((id) => !isOpaqueContractId(id))) {
        const read = deps.store.load(storedId);
        // A refused checkpoint is quarantined and proves nothing either way; the index and receipts still fence.
        const stored = read.kind === 'present' ? read.value : null;
        const admission = stored?.durableAdmission;
        if (admission !== undefined && (durableKeyIdentity(admission.key) === durableKeyIdentity(frozen.key)
          // A surviving native checkpoint also fences a lost intent/receipt
          // whose older criteria label cannot be reconstructed. A fresh label
          // must never turn the same ledger attempt into a second execution.
          || (stored?.nativeSource !== undefined && frozen.input.nativeSource !== undefined
            && admission.key.workId === frozen.key.workId && admission.key.attemptId === frozen.key.attemptId))) {
          throw new DurableContractAdmissionError('checkpoint');
        }
      }
      const lease = await state.durableAdmissions.lease(frozen.key);
      const id = newContractId();
      let creation: ContractCreationReservation;
      try { creation = durableDeps.reserveCreation(id); }
      catch (error) { lease(); throw error; }
      state.durableLeases.set(id, lease);
      let owner: AgentRecord | undefined;
      let created: StartedContract | undefined;
      try {
        const execution = await resolveContractGitPlacement(frozen.input.isolation ?? env.config().isolation,
          frozen.input.projectRoot, id, state.placementAbort.signal);
        if (state.disposed) throw new Error('Contract runner is disposed');
        creation.assertCurrent();
        owner = durableDeps.spawnOwner(frozen.input, id);
        creation.assertCurrent();
        const admission = parseDurableAdmission({ ...frozen, schemaVersion: 2, execution, contractId: id,
          ownerAgentId: owner.id, payloadRevision: durablePayloadRevision(frozen) });
        // The plan a person approved before it ran is the contract's drafted plan: the planner keeps its steps.
        created = durableDeps.create(frozen.input, id, owner, { durableAdmission: admission, execution, creation,
          ...(frozen.input.draftPlan === undefined ? {} : { draftPlan: frozen.input.draftPlan }) }, true, true);
        if (isTerminalContractStatus(created.contract.status)) {
          // A reentrant creation listener may cancel before launch admission.
          // The live run has already retired, but its final checkpoint still
          // belongs to executor drainage; never acknowledge the old prepared
          // disk image while that original settlement is pending.
          await created.settled;
          const result = durableResult(admission);
          if (result.state !== 'terminal') throw new DurableContractAdmissionError('checkpoint');
          return result;
        }
        const run = state.runs.get(id);
        if (run !== undefined && !run.terminal && !state.disposed) {
          if (durableDeps.activeCount() < env.config().maxActiveContracts) {
            state.admitted.add(id);
            try { await launchDurable(run); }
            catch (error) { durableDeps.endOnHostFault(run, 'it could not start: what it was admitted with no longer holds', error); throw error; }
          } else {
            state.queue.push(run);
            run.decide('queued', id, 'waiting for an active-contract slot');
          }
        }
        return durableResult(admission);
      } catch (error) {
        const run = state.runs.get(id);
        if (run !== undefined && creation.owns(run.contract)) durableDeps.endOnHostFault(run, 'it could not start', error);
        // Once creation succeeded, terminal settlement alone releases the
        // execution lease. A failed final checkpoint must keep it fenced even
        // after its real drainage barrier has resolved and retired the run.
        else if (created === undefined && !state.settling.has(id)) {
          try { if (owner) deps.agentManager.cancel(owner.id); const pending = state.settlements.get(id); pending?.resolve(); if (state.runs.get(id) === undefined && state.settlements.get(id) === pending) state.settlements.delete(id); }
          finally { state.durableLeases.delete(id); lease(); }
        }
        throw error;
      } finally { creation.release(); }
    } finally { release(); }
  }

  async function resumeDurable(key: DurableContractKey): Promise<DurableStartedContract> {
    durableDeps.assertOwnedExecution();
    if (state.disposed) throw new Error('Contract runner is disposed');
    if (deps.durableAdmission === undefined) throw new DurableContractAdmissionError('boundary');
    // Detach the key before lock acquisition can yield to caller code.
    const frozenKey = freezeDurableKey(key);
    const release = await state.durableAdmissions.lock(frozenKey);
    try {
      if (state.disposed) throw new Error('Contract runner is disposed');
      const admission = state.durableAdmissions.read(frozenKey);
      if (admission === null) throw new DurableContractAdmissionError('missing');
      durableDeps.captureStartInput(admission.input);
      const result = durableResult(admission);
      if (state.runs.has(admission.contractId) || result.state === 'terminal') return result;
      // Old receipts remain inspectable/replayable, but their mutable checkpoint is
      // not evidence of the isolation/configuration originally selected at admission.
      if (admission.execution === undefined) throw new DurableContractAdmissionError('checkpoint');
      const lease = await state.durableAdmissions.lease(frozenKey);
      state.durableLeases.set(admission.contractId, lease);
      let contract: Contract;
      try {
        const restored = durableCheckpoint(admission);
        if (restored === null) throw new DurableContractAdmissionError('checkpoint');
        contract = restored;
        assertDurableCheckpoint(contract, admission);
        if (contract.inputSnapshot !== undefined) contract.inputSnapshot = await restoreContractInput(contract.inputSnapshot);
        deps.store.hold(contract);
      }
      catch (error) { state.durableLeases.delete(admission.contractId); lease(); throw error; }
      const run = durableDeps.newRun(contract);
      run.requireSettlement = true;
      try { durableDeps.prepareNative(run); }
      catch (error) { durableDeps.fail(run, 'zombie', `native contract checkpoint cannot resume: ${summarizeError(error)}`, true); return durableResult(admission); }
      const zombie = findZombieCause(contract);
      if (zombie !== null) { durableDeps.fail(run, 'zombie', 'native contract checkpoint cannot resume', true); return durableResult(admission); }
      // Preserve the restart step even while queued. The persisted native binding never grants launch.
      contract.resumeFrom = contract.resumeFrom ?? contract.status;
      if (durableDeps.activeCount() < env.config().maxActiveContracts) {
        state.admitted.add(run.id);
        try { await launchDurable(run); }
        catch (error) { durableDeps.endOnHostFault(run, 'it could not go on after the restart: what it was admitted with no longer holds', error); throw error; }
      } else {
        if (contract.status !== 'queued') run.moveContract('queued');
        state.queue.push(run);
        run.decide('queued', run.id, 'waiting to resume a native contract');
      }
      return durableResult(admission);
    } finally { release(); }
  }

  function inspectDurable(key: DurableContractKey): DurableStartedContract | null {
    const admission = state.durableAdmissions.read(key);
    return admission === null ? null : durableResult(admission);
  }

  async function joinDurable(key: DurableContractKey): Promise<void> {
    const admission = state.durableAdmissions.read(key);
    if (!admission) throw new DurableContractAdmissionError('missing');
    await (state.settlements.get(admission.contractId)?.promise ?? Promise.resolve());
    // No status bit certifies drainage while another process still owns effects.
    const release = await state.durableAdmissions.lease(key);
    try { if (!isTerminalContractStatus(durableResult(admission).contract.status)) throw new DurableContractAdmissionError('checkpoint'); }
    finally { release(); }
  }

  return {
    withCurrentDurableExecution,
    launchDurable,
    startDurable,
    resumeDurable,
    inspectDurable,
    joinDurable,
  };
}
