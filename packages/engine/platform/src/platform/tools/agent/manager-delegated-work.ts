import type { RuntimeEventBus } from '../../runtime/events/index.js';
import {
  emitAgentAwaitingMessage,
  emitAgentCancelled,
  emitAgentCompleted,
  emitAgentFailed,
  emitAgentProgress,
  emitAgentRunning,
} from '../../runtime/emitters/index.js';
import { describeErrorInFull } from '../../utils/error-display.js';
import { setAgentProgress } from '../../agents/progress-audience.js';
import { classicAgentInput } from './classic-policy.js';
import { OwnedAgentExecutionUnavailableError } from './owned-execution-error.js';
import { moveAgentRun, type AgentRecord } from './record.js';
import type { AgentInput } from './schema.js';
import type { AgentWorkDelegation, DelegatedWorkUpdate } from './work-delegation.js';
import type { AgentContractRunner, OwnedAgentExecution, OwnedSpawnContext } from './manager-types.js';
import { emitManagerAgentCancelled } from './manager-events.js';

export interface StartDelegatedAgentWorkDeps {
  readonly workDelegation: AgentWorkDelegation;
  readonly runtimeBus: RuntimeEventBus | null;
  readonly otherParty: string | undefined;
}

/**
 * Hand a reserved record to the daemon as a piece of work: it runs while the work runs, says where the work stands,
 * and is settled with its result. A delegation the daemon did not take fails the record with the daemon's words.
 */
export function startDelegatedAgentWork(
  record: AgentRecord,
  signal: AbortSignal,
  deps: StartDelegatedAgentWorkDeps,
): Promise<{ readonly settled: Promise<void>; cancel(reason: string): boolean }> {
  const { workDelegation, runtimeBus, otherParty } = deps;
  record.status = 'running';
  const ctx = { sessionId: record.sessionId ?? 'agent-manager', traceId: `agent-manager:${record.id}:work`, source: 'agent-manager', agentId: record.id };
  if (runtimeBus) emitAgentRunning(runtimeBus, ctx, { agentId: record.id });
  const say = (line: string): void => {
    setAgentProgress(record, line, 'operator');
    if (runtimeBus) emitAgentProgress(runtimeBus, ctx, { agentId: record.id, progress: line, audience: 'operator' });
  };
  say('Handing it to the daemon as a piece of work');
  // The work's end settles the record as a contract's end settled its owner record (contract/runner.ts settleEnded).
  const report = (update: DelegatedWorkUpdate): void => {
    const nextContractId = update.contractId ?? update.run?.contractId;
    if (nextContractId) record.contractId = nextContractId;
    if (update.kind === 'progress') {
      if (record.status !== 'running') return;
      if (update.run !== undefined) record.delegatedRun = update.run;
      // Set before the progress is announced, so whoever reads the record on that event sees it waiting.
      record.delegatedWorkWaiting = update.waiting === true ? (update.line.trim() ? update.line : 'Waiting for you') : undefined;
      say(update.line);
      if (update.waiting === true && runtimeBus) {
        emitAgentAwaitingMessage(runtimeBus, ctx, { agentId: record.id });
      }
      return;
    }
    if (record.status !== 'running') return;
    if (update.run !== undefined) {
      record.delegatedRun = update.run;
    } else if (record.delegatedRun !== undefined) {
      record.delegatedRun = {
        ...record.delegatedRun,
        state: update.kind === 'done' ? 'done' : update.kind === 'failed' ? 'failed' : 'stopped',
        status: update.kind === 'done' ? 'passed' : update.kind === 'failed' ? 'failed' : 'cancelled',
      };
    }
    record.delegatedWorkWaiting = undefined;
    record.completedAt = Date.now();
    const durationMs = Math.max(0, record.completedAt - record.startedAt);
    if (update.kind === 'done') {
      record.status = 'completed';
      record.fullOutput = update.output;
      say('Done');
      if (runtimeBus) emitAgentCompleted(runtimeBus, ctx, { agentId: record.id, durationMs, output: update.output, toolCallsMade: record.toolCallCount, usage: record.usage });
    } else if (update.kind === 'failed') {
      record.status = 'failed';
      record.error = update.error;
      if (update.partialOutput !== undefined && update.partialOutput.trim().length > 0) {
        record.fullOutput = update.partialOutput;
      }
      say(`Failed: ${update.error}`);
      if (runtimeBus) emitAgentFailed(runtimeBus, ctx, { agentId: record.id, durationMs, error: update.error });
    } else {
      record.status = 'cancelled';
      say(`Stopped: ${update.reason}`);
      if (runtimeBus) emitAgentCancelled(runtimeBus, ctx, { agentId: record.id, reason: update.reason });
    }
  };
  // The work carries the party of the turn that asked for it (security/turn-input-party.ts).
  return workDelegation.delegate(record, { signal, report, ...(otherParty !== undefined ? { otherParty } : {}) }).then((work) => {
    record.delegatedWorkId = work.workId;
    return { settled: work.settled, cancel: (reason: string) => work.cancel(reason) };
  });
}

export interface SpawnOwnedAgentDeps {
  readonly getContractRunner: () => AgentContractRunner | null;
  readonly getRuntimeBus: () => RuntimeEventBus | null;
  readonly delegatesToDaemon: () => boolean;
  readonly startDelegatedWork: (record: AgentRecord, signal: AbortSignal) => Promise<{ readonly settled: Promise<void>; cancel(reason: string): boolean }>;
  readonly spawnWithOwnedContext: (input: AgentInput, owned: OwnedSpawnContext) => AgentRecord;
}

/**
 * Captures one spawn's cancellation and genuine settlement before publishing
 * it. A legacy contract driver is refused before any record/event/work exists.
 */
export function spawnOwnedAgent(
  rawInput: AgentInput,
  rawOptions: { readonly signal?: AbortSignal | undefined },
  deps: SpawnOwnedAgentDeps,
): OwnedAgentExecution {
  const options = { ...rawOptions };
  const input = classicAgentInput(rawInput);
  options.signal?.throwIfAborted();
  const runner = deps.getContractRunner();
  const startOwned = runner?.startOwnedForOwner;
  // A terminal program hands it to the daemon as a piece of work; its settlement is the record's, followed there.
  const delegated = !input.outsideContract && deps.delegatesToDaemon();
  if (!input.outsideContract && !delegated) {
    if (typeof startOwned !== 'function' || typeof runner?.assertOwnedExecution !== 'function') {
      throw new OwnedAgentExecutionUnavailableError('Owned agent spawn requires a contract runner with owned execution settlement');
    }
    try {
      runner.assertOwnedExecution();
    } catch (error) {
      throw new OwnedAgentExecutionUnavailableError(describeErrorInFull(error));
    }
  }
  let handle: OwnedAgentExecution | undefined;
  let abortRequested = false;
  let cancelContract: ((reason: string) => boolean) | undefined;
  const onAbort = (): void => { abortRequested = true; handle?.cancel(); };
  options.signal?.addEventListener('abort', onAbort, { once: true });
  if (options.signal?.aborted) onAbort();
  try {
    if (abortRequested) options.signal!.throwIfAborted();
    deps.spawnWithOwnedContext(input, {
      reserved: (record, slot) => {
        // Attach this snapshot before a re-entrant observer can queue a wake.
        const settled = slot.settled.then(() => structuredClone(record));
        handle = {
          record,
          settled,
          cancel: () => {
            if (!slot.active) return;
            const cancelRecord = moveAgentRun(record, 'cancelled');
            if (cancelRecord) {
              record.terminationKind = 'kill';
              record.completedAt = Date.now();
            }
            slot.controller.abort();
            cancelContract?.('the owning hook was cancelled');
            if (cancelRecord) emitManagerAgentCancelled(deps.getRuntimeBus(), record.id, 'owning hook cancellation');
          },
        };
        void settled.then(
          () => options.signal?.removeEventListener('abort', onAbort),
          () => options.signal?.removeEventListener('abort', onAbort),
        );
        if (abortRequested) handle.cancel();
      },
      startContract: async (record, signal) => {
        if (delegated) {
          const work = await deps.startDelegatedWork(record, signal);
          cancelContract = (reason) => work.cancel(reason);
          if (abortRequested || signal.aborted) cancelContract('the owning hook was cancelled');
          return work;
        }
        const current = () => {
          const currentRunner = deps.getContractRunner();
          if (currentRunner !== runner || runner?.startOwnedForOwner !== startOwned)
            throw new OwnedAgentExecutionUnavailableError('The original owned contract driver changed');
        };
        current();
        const started = await startOwned!.call(runner, record, { signal, assertCurrent: current });
        cancelContract = (reason) => started.cancel(reason);
        if (abortRequested || signal.aborted) cancelContract('the owning hook was cancelled');
        try { current(); } catch (error) { started.cancel('the owned contract driver changed'); await started.settled; throw error; }
        return started;
      },
    });
    return handle!;
  } catch (error) {
    options.signal?.removeEventListener('abort', onAbort);
    throw error;
  }
}
