/**
 * Contract run lifecycle: process leases, cross-runner draining claims,
 * settlement drainage, worktree retention, run registration, terminal
 * transitions (`passed`, `failed`, `cancelled`), and runner disposal.
 */
import { setAgentProgress } from '../agents/progress-audience.js';
import { emitAgentCancelled, emitAgentCompleted, emitAgentFailed } from '../runtime/emitters/index.js';
import { WorktreeRegistry } from '../runtime/worktree/registry.js';
import { getContractActionSignal } from '../tools/agent/contract-binding.js';
import { summarizeError } from '../utils/error-display.js';
import { logger } from '../utils/logger.js';
import type { CloseReport } from '../utils/owned-work.js';
import { renderContractAnswer } from './answer.js';
import { wentOnWithout, type GroupRunner } from './group-runner.js';
import { contractInputPath } from './input-snapshot.js';
import { claimContractLease } from './lease.js';
import { ContractExecutionWork } from './owned-execution-work.js';
import type { ContractClaim } from './resume.js';
import { retainOriginalReviewDescriptors } from './review-file-observations.js';
import { ContractRun, type RunEnv } from './run-context.js';
import {
  DISPOSE_DRAIN_LIMIT_MS,
  EMPTY_CLOSE_REPORT,
  failureStatusLine,
  filesModified,
  workStatusWords,
  type RunnerState,
  type SettlementEntry,
} from './runner-types.js';
import { deserializeContract, serializeContract } from './store.js';
import { retainOriginalTreeBaselines } from './tree-baseline.js';
import { isTerminalContractStatus, type Contract, type ContractFailureKind } from './types.js';
import { contractAgentIds, ownerRecordUsage, rollUpContractUsage } from './usage.js';

/**
 * Claims a disposed runner in this process still holds while its run drains, by project root and contract id: a
 * runner rebuilt here waits for that claim before taking the contract up, instead of reading it as another
 * process's. Each entry ends when the claim is released (drained, or named still running at the deadline).
 */
const drainingClaims = new Map<string, Promise<void>>();
const drainingKey = (projectRoot: string, contractId: string): string => `${projectRoot}\u0000${contractId}`;

export interface RunnerLifecycleDeps {
  readonly state: RunnerState;
  readonly env: RunEnv;
  readonly groups: () => GroupRunner;
  readonly dequeue: () => void;
  readonly detachListeners: () => void;
}

export interface RunnerLifecycle {
  releaseProcessLease(contractId: string): void;
  claimProcessLease(contractId: string): ContractClaim;
  drainingClaimFor(contractId: string): Promise<void> | undefined;
  reserveSettlement(contractId: string): SettlementEntry;
  settleWork(run: ContractRun): void;
  newRun(contract: Contract): ContractRun;
  settleEnded(run: ContractRun): void;
  fail(run: ContractRun, kind: ContractFailureKind, reason: string, settled?: boolean): void;
  endOnHostFault(run: ContractRun, what: string, error?: unknown): void;
  cancelRun(run: ContractRun, reason: string): boolean;
  finishPassed(run: ContractRun, result: { readonly answer: string; readonly statusLine: string }): void;
  dispose(): void;
}

export function createRunnerLifecycle(lifecycleDeps: RunnerLifecycleDeps): RunnerLifecycle {
  const { state, env } = lifecycleDeps;
  const { deps } = state;

  function releaseProcessLease(contractId: string): void {
    const release = state.processLeases.get(contractId);
    state.processLeases.delete(contractId);
    release?.();
  }

  /**
   * Takes this process's run claim on a contract. A claim that cannot be made at all (an unwritable directory, a
   * filesystem without file locks) is reported as such: the caller does not run a stored contract it could not claim,
   * because another process may be running it.
   */
  function claimProcessLease(contractId: string): ContractClaim {
    if (state.processLeases.has(contractId)) return 'claimed';
    let release: (() => void) | null;
    try { release = claimContractLease(deps.store.projectRoot, contractId); }
    catch (error) { return { unavailable: `the run claim could not be taken: ${summarizeError(error)}` }; }
    if (release === null) return 'elsewhere';
    state.processLeases.set(contractId, release);
    return 'claimed';
  }

  function drainingClaimFor(contractId: string): Promise<void> | undefined {
    return drainingClaims.get(drainingKey(deps.store.projectRoot, contractId));
  }

  function reserveSettlement(contractId: string): SettlementEntry {
    let entry = state.settlements.get(contractId);
    if (!entry) {
      let resolve!: () => void;
      const promise = new Promise<void>((done) => { resolve = done; });
      entry = { promise, resolve };
      state.settlements.set(contractId, entry);
    }
    return entry;
  }

  /**
   * Hands the ended contract's worktree, and the captured input view made for it, to the retention rules.
   * Never throws: a tree that stays is only disk use.
   */
  function releaseEndedWorktree(run: ContractRun): void {
    const { contract } = run;
    const worktrees = deps.worktrees ?? new WorktreeRegistry(contract.projectRoot);
    // The captured input is the person's own checkout as it was, so a commit made only to capture it is no work of
    // the contract's; the work-item trees nested in the contract's tree also count the contract's branch as kept.
    const baseCommits = contract.inputSnapshot === undefined ? [] : [contract.inputSnapshot.inputCommit];
    // A step's own tree and branch (`ws-owned/<id>`) sit beside the contract's, not inside it: they end with the work
    // too. A tree holding changes or commits the contract's branch lacks is kept by the same rules as the contract's own.
    const stepBases = [...baseCommits, ...(contract.branch === undefined ? [] : [`refs/heads/${contract.branch}`])];
    const stepTrees = (run.engine?.listWorkstreams() ?? []).flatMap((workstream) => workstream.items)
      .flatMap((item) => item.worktreePath === undefined ? [] : [{ path: item.worktreePath, baseBranch: contract.baseBranch, baseCommits: stepBases }]);
    const targets = [{ path: contract.worktreePath!, baseBranch: contract.baseBranch, baseCommits, nestedBase: contract.branch },
      ...(contract.inputSnapshot === undefined ? [] : [{ path: contractInputPath(contract.inputSnapshot), baseBranch: contract.baseBranch, baseCommits }]),
      ...stepTrees];
    void worktrees.releaseEnded(targets).then((report) => {
      // What the release did is recorded. The contract's end line already said where kept work is; a tree kept for the
      // owner's decision (uncommitted changes) is told once more, with its next steps, at the next start of a terminal app.
      for (const entry of report.removed) logger.info('contract worktree released', { contractId: contract.id, path: entry.path, note: entry.note });
      for (const entry of report.kept) logger.info('contract worktree kept', { contractId: contract.id, path: entry.path, why: entry.reason.why, detail: entry.reason.detail });
      for (const entry of report.failed) logger.warn('contract worktree could not be removed', { contractId: contract.id, path: entry.path, error: entry.error });
    }).catch((error: unknown) => {
      logger.warn('contract worktree could not be released', { contractId: contract.id, error: summarizeError(error) });
    });
  }

  /**
   * After dispose: waits up to DISPOSE_DRAIN_LIMIT_MS for each run's work to drain (its settlement releases its
   * claim once the final checkpoint is written), then releases the claim of each run still going and names it.
   */
  async function closeDraining(ids: readonly string[]): Promise<CloseReport> {
    if (ids.length === 0) return EMPTY_CLOSE_REPORT;
    const pending = ids.map((id) => ({ id, key: drainingKey(deps.store.projectRoot, id), done: false, settled: state.settlements.get(id)?.promise ?? Promise.resolve() }));
    for (const entry of pending) {
      const done = entry.settled.then(() => { entry.done = true; }).finally(() => {
        if (drainingClaims.get(entry.key) === done) drainingClaims.delete(entry.key);
      });
      drainingClaims.set(entry.key, done);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => { timer = setTimeout(resolve, DISPOSE_DRAIN_LIMIT_MS); (timer as { unref?: () => void }).unref?.(); });
    await Promise.race([Promise.all(pending.map((entry) => entry.settled)), deadline]);
    clearTimeout(timer);
    const stillRunning = pending.filter((entry) => !entry.done).map((entry) => entry.id);
    // Keep leases and drainingClaims held for contracts whose settleWork is still draining so a rebuilt runner
    // cannot acquire the same contract and race checkpoint writes; settleWork releases them on completion.
    if (stillRunning.length > 0) logger.warn('contract runner: contracts still draining at shutdown; claims remain held until settlement completes', { stillRunning });
    return Object.freeze({
      stopped: Object.freeze(pending.filter((entry) => entry.done).map((entry) => `contract ${entry.id}`)),
      killed: Object.freeze([]),
      stillRunning: Object.freeze(stillRunning.map((id) => Object.freeze({ label: `contract ${id}` }))),
    });
  }

  // Separate from outward terminal events: an abort/status is never a join.
  function settleWork(run: ContractRun): void {
    if (state.settling.has(run.id)) return;
    state.settling.set(run.id, run);
    const entry = reserveSettlement(run.id);
    void (async () => {
      await run.work.join();
      await run.engine?.join?.();
      // Planning can publish its agent id while unwinding after cancellation.
      // Engine phases independently join unit executors before their cleanup.
      await Promise.all(contractAgentIds(run.contract).map((id) => deps.agentManager.join?.(id)));
      await run.work.join();
      let checkpointed = false;
      try {
        if (deps.store.get(run.id) !== run.contract) throw new Error('Contract settlement checkpoint owner changed');
        if (state.disposed) {
          const checkpoint = state.disposalCheckpoints.get(run.id);
          if (checkpoint === null || checkpoint === undefined) throw new Error('Contract disposal checkpoint is unavailable');
          const before = checkpoint.judgmentUsage;
          const after = run.contract.judgmentUsage;
          if (before.calls !== after.calls || before.inputTokens !== after.inputTokens || before.outputTokens !== after.outputTokens) {
            checkpoint.judgmentUsage = { ...after };
            deps.store.hold(checkpoint);
            if (!deps.store.write(run.id)) throw new Error('Contract disposal usage checkpoint failed');
          }
        } else {
          // Terminal events can precede the last metered response. The final
          // checkpoint includes late usage and precedes execution lease release.
          if (!deps.store.write(run.id)) throw new Error('Contract settlement checkpoint failed');
        }
        state.disposalCheckpoints.delete(run.id);
        checkpointed = true;
      } catch (error) {
        // join still reports actual executor drainage. Failed persistence must
        // not release a durable lease and make a stale checkpoint resumable.
        logger.error('contract final checkpoint failed', { contractId: run.id, executionLeaseRetained: state.durableLeases.has(run.id), error: summarizeError(error) });
      }
      for (const release of run.sharedTreeReleases.values()) release();
      run.sharedTreeReleases.clear();
      if (checkpointed) {
        state.durableLeases.get(run.id)?.();
        state.durableLeases.delete(run.id);
        releaseProcessLease(run.id);
      }
      // A worktree-mode contract's tree has nothing left to do now that its work drained. The retention rules
      // remove it only when it holds nothing unique (no uncommitted changes, no commits missing from the base).
      if (checkpointed && !state.disposed && run.contract.worktreePath !== undefined) releaseEndedWorktree(run);
      entry.resolve();
      state.settlements.delete(run.id);
      state.settling.delete(run.id);
      // An ended contract leaves memory once written; reads load it from disk (bounded cache in the store).
      if (checkpointed && !state.disposed && isTerminalContractStatus(run.contract.status)) deps.store.noteEnded(run.contract);
    })().catch((error: unknown) => {
      // A failed join cannot certify settlement. Retain the pending barrier.
      logger.warn('contract settlement could not be established', { contractId: run.id, error });
    });
  }

  /** A run of this runner for the contract, registered by id. */
  function newRun(contract: Contract): ContractRun {
    const run: ContractRun = new ContractRun(contract, env, {
      passGroup: (groupId) => lifecycleDeps.groups().passGroup(run, groupId),
      finishPassed: (result) => finishPassed(run, result),
      fail: (kind, reason) => fail(run, kind, reason),
      cancel: (reason) => cancelRun(run, reason),
    }, contract.proposedUnits, new ContractExecutionWork(reserveSettlement(contract.id).promise));
    reserveSettlement(contract.id);
    state.runs.set(contract.id, run);
    // A resumed contract already holds its claim; a new contract's id is unused, so this only records it. A new id is
    // fresh randomness no other process can be running, so a claim that cannot be made only goes unrecorded.
    const claim = claimProcessLease(contract.id);
    if (typeof claim === 'object') logger.warn('contract runner: the run claim could not be taken', { contractId: contract.id, reason: claim.unavailable });
    const sourceSignal = getContractActionSignal(contract);
    if (sourceSignal) {
      // Runner shutdown retires this signal too. Its normal disposal path
      // preserves both contract and workstream checkpoints for restart.
      const cancel = () => { if (!state.disposed) cancelRun(run, 'Original source owner cancelled'); };
      sourceSignal.addEventListener('abort', cancel, { once: true });
      run.abort.signal.addEventListener('abort', () => sourceSignal.removeEventListener('abort', cancel), { once: true });
      if (sourceSignal.aborted) cancel();
    }
    return run;
  }

  /** Settles the owner record from the contract's terminal status and frees the slot. */
  function settleEnded(run: ContractRun): void {
    if (run.contract.nativeSource !== undefined) {
      if (run.contract.nativeProgress?.state !== 'refused') run.contract.nativeProgress = undefined;
      run.contract.nativeWaiting = undefined;
      for (const key of Object.keys(run.contract.nativeDecisions?.pending ?? {})) delete run.contract.nativeDecisions!.pending[key];
    }
    const { contract } = run;
    if (!isTerminalContractStatus(contract.status) || run.ownerSettled) return;
    contract.planningPhase = undefined;
    run.ownerSettled = true;
    // settleWork writes the terminal state after all admitted work has drained,
    // before releasing the execution lease. join reports executor drainage.
    settleWork(run);
    run.abort.abort();
    lifecycleDeps.groups().stopRun(run);
    rollUpContractUsage(contract, state.getStatus, state.pricing);
    const owner = state.getStatus(contract.ownerAgentId);
    if (owner !== null) {
      const totals = ownerRecordUsage(contract, state.getStatus);
      owner.usage = totals.usage;
      owner.toolCallCount = totals.toolCallCount;
      owner.completedAt = state.now();
      const statusLine = contract.statusLine ?? `${workStatusWords(contract.status)}${contract.error ? `: ${contract.error}` : ''}`;
      contract.statusLine = statusLine;
      setAgentProgress(owner, statusLine, 'operator');
      const ctx = { sessionId: contract.sessionId, traceId: `${contract.sessionId}:contract:${contract.id}:owner`, source: 'contract-runner', agentId: owner.id };
      const durationMs = Math.max(0, owner.completedAt - owner.startedAt);
      if (contract.status === 'passed') {
        owner.status = 'completed';
        owner.fullOutput = contract.answer ?? '';
        emitAgentCompleted(deps.runtimeBus, ctx, { agentId: owner.id, durationMs, output: owner.fullOutput, toolCallsMade: owner.toolCallCount, usage: owner.usage });
      } else if (contract.status === 'failed') {
        owner.status = 'failed';
        owner.error = contract.error ?? 'the contract failed';
        const drafted = contract.answer || renderContractAnswer(contract);
        if (drafted.length > 0) owner.fullOutput = drafted;
        emitAgentFailed(deps.runtimeBus, ctx, { agentId: owner.id, durationMs, error: owner.error });
      } else {
        owner.status = 'cancelled';
        emitAgentCancelled(deps.runtimeBus, ctx, { agentId: owner.id, reason: contract.error ?? 'the contract was cancelled' });
      }
    }
    const index = state.queue.indexOf(run);
    if (index !== -1) state.queue.splice(index, 1);
    state.runs.delete(run.id);
    state.admitted.delete(run.id);
    lifecycleDeps.dequeue();
  }

  function membersSettled(contract: Contract): boolean {
    return contractAgentIds(contract).every((agentId) => {
      const status = state.getStatus(agentId)?.status;
      return status === undefined || status === 'completed' || status === 'failed' || status === 'cancelled';
    });
  }

  function closeOpenEscalations(contract: Contract, at: number): void {
    for (const escalation of contract.escalations) {
      if (escalation.resolvedAt === undefined) escalation.resolvedAt = at;
    }
    contract.statusBeforeOwner = undefined;
  }

  /** Fails the contract. `settled` states the members settled (a zombie's agents did not survive the restart); otherwise it is read from their records. */
  function fail(run: ContractRun, kind: ContractFailureKind, reason: string, settled?: boolean): void {
    if (run.terminal) return;
    const { contract } = run;
    contract.planningPhase = undefined;
    contract.failureKind = kind;
    contract.error = reason;
    contract.completedAt = state.now();
    closeOpenEscalations(contract, contract.completedAt);
    run.moveContract('failed');
    run.endOpenUnits('cancelled', reason);
    run.abort.abort();
    lifecycleDeps.groups().stopRun(run);
    contract.statusLine = failureStatusLine(contract, reason);
    run.decide('failed', contract.id, reason);
    run.emit({ type: 'CONTRACT_FAILED', contractId: contract.id, reason, failureKind: kind, membersSettled: settled ?? membersSettled(contract) });
    settleEnded(run);
  }

  /**
   * The run cannot go on for a fault of its host (what it was admitted with no longer holds, a decision it needed was
   * withdrawn, its start could not be prepared): it ends failed, saying why. "Stopped" is recorded only for a stop
   * someone made: the owner's stop or a decision's (whose abort is what reaches here as an abort), or the daemon
   * closing (it reads "interrupted" in Work, the run kept for its next start).
   */
  function endOnHostFault(run: ContractRun, what: string, error?: unknown): void {
    if (run.terminal) return;
    const aborted = state.disposed || state.hostClosing || run.abort.signal.aborted || (error instanceof Error && error.name === 'AbortError');
    if (aborted) { cancelRun(run, error === undefined ? what : `${what} (${summarizeError(error)})`); return; }
    fail(run, 'other', error === undefined ? what : `${what} (${summarizeError(error)})`);
  }

  function cancelRun(run: ContractRun, reason: string): boolean {
    if (run.terminal) return false;
    const { contract } = run;
    contract.planningPhase = undefined;
    contract.error = reason;
    contract.completedAt = state.now();
    closeOpenEscalations(contract, contract.completedAt);
    run.moveContract('cancelled');
    run.endOpenUnits('cancelled', reason);
    run.abort.abort();
    lifecycleDeps.groups().stopRun(run);
    const count = filesModified(contract);
    const files = `${count === 1 ? 'the 1 file' : `the ${count} files`} it changed`;
    // Said to a person: what became of the files, the branch they are on, and the controls in Work that act on it.
    contract.statusLine = count === 0 ? 'The work was stopped before it changed any file.'
      : contract.isolation === 'worktree' && contract.branch !== undefined
        ? `The work was stopped; ${files} ${count === 1 ? 'is kept on its own branch' : 'are kept on its own branch'} ${contract.branch}: in Work, History, merge it into the project's branch or discard it.`
        : `The work was stopped; ${files} stay as they are in the project.`;
    run.decide('cancelled', contract.id, reason);
    run.emit({ type: 'CONTRACT_CANCELLED', contractId: contract.id, reason, filesModified: count });
    settleEnded(run);
    return true;
  }

  function finishPassed(run: ContractRun, result: { readonly answer: string; readonly statusLine: string }): void {
    if (run.terminal) return;
    const { contract } = run;
    // A step the owner went on without (after it failed) is left out, not unfinished.
    const unmet = contract.units.filter((unit) => unit.status !== 'passed' && !wentOnWithout(contract, unit));
    if (unmet.length > 0) throw new Error(`the work cannot be done while steps ${unmet.map((unit) => `"${unit.title || unit.id}"`).join(', ')} are not done`);
    contract.answer = result.answer;
    contract.planningPhase = undefined;
    contract.statusLine = result.statusLine;
    contract.completedAt = state.now();
    run.moveContract('passed');
    const judged = contract.criteria.filter((criterion) => criterion.disposition === 'judged');
    run.decide('passed', contract.id, result.statusLine);
    run.emit({
      type: 'CONTRACT_PASSED',
      contractId: contract.id,
      criteriaMet: judged.filter((criterion) => criterion.status === 'met').length,
      criteriaJudged: judged.length,
      excluded: contract.criteria.filter((criterion) => criterion.disposition === 'excluded').length,
      nudges: run.allUnits().reduce((total, unit) => total + unit.nudges.length, 0),
    });
    settleEnded(run);
  }

  function dispose(): void {
    if (state.disposed) return;
    state.hostClosing = true;
    state.disposed = true;
    for (const run of new Set([...state.runs.values(), ...state.settling.values()])) {
      const json = serializeContract(run.contract, state.now());
      const copy = json === null ? null : deserializeContract(json);
      if (copy) { retainOriginalReviewDescriptors(run.contract, copy); retainOriginalTreeBaselines(run.contract, copy); }
      state.disposalCheckpoints.set(run.id, copy);
    }
    lifecycleDeps.detachListeners();
    // Admitted source signals include placementAbort. Retiring it before
    // the snapshot and writer detach would persist a user cancellation
    // instead of the resumable state above.
    state.placementAbort.abort(new Error('Contract runner is disposed'));
    for (const run of state.runs.values()) {
      run.unsubscribeEngine?.();
      run.unsubscribeEngine = null;
      run.engine?.dispose();
      run.abort.abort();
      for (const unit of run.allUnits()) {
        run.unitRuntimes.get(unit.id)?.abort.abort();
        run.releaseHold(unit);
      }
      lifecycleDeps.groups().stopRun(run);
      settleWork(run);
    }
    // A held contract runs nothing: its claim goes now. A run's claim goes only once its work drained (settleWork
    // releases it after the final checkpoint), or, for work that does not drain within the deadline (a planner that
    // does not answer), once the close report names it still running, so a rebuilt runner can resume it.
    state.heldContracts.clear();
    const draining = new Set([...state.runs.keys(), ...state.settling.keys()]);
    for (const id of [...state.processLeases.keys()]) if (!draining.has(id)) releaseProcessLease(id);
    state.closing = closeDraining([...draining]);
    state.listeners.clear();
  }

  return {
    releaseProcessLease,
    claimProcessLease,
    drainingClaimFor,
    reserveSettlement,
    settleWork,
    newRun,
    settleEnded,
    fail,
    endOnHostFault,
    cancelRun,
    finishPassed,
    dispose,
  };
}
