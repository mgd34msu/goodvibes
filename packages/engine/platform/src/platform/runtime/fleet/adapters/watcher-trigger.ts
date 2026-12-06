import type { TriggerRecord } from '../../../triggers/types.js';
import type { ProcessNode, ProcessState } from '../types.js';

/** The check interval a condition trigger runs at when it names none (triggers/manager.ts, without a configured default). */
const DEFAULT_CONDITION_CHECK_INTERVAL_MS = 60_000;

/**
 * Trigger-family TriggerRecord → ProcessNode.
 *
 * Distinct from adapters/hook-action.ts, which adapts the workflow tool's hook
 * actions as 'hook-action' nodes; this family owns the 'trigger' kind, so a
 * control path routes on the kind alone.
 *
 * State mapping keeps the supervision story visible rather than flattening it:
 *   idle         → 'idle'      armed, waiting for its next check
 *   running      → 'running'-ish: a supervised child or stream is live, so
 *                  'executing-tool' is the honest fleet-shaped state
 *   firing       → 'executing-tool' the process ended and its on-exit
 *                  action is being delivered
 *   backoff      → 'retrying'  a failed check is walking the ladder
 *   circuit-open → 'stalled'   parked after its strikes ran out; NOT 'failed',
 *                  because the definition is intact and a reset resumes it
 *   fired        → 'done'      a one-shot that delivered its payload
 *   cancelled    → 'killed'
 *   failed       → 'failed'
 */
export function adaptWatcherTrigger(record: TriggerRecord, now: number): ProcessNode {
  let state: ProcessState;
  switch (record.state) {
    case 'running':
    case 'firing':
      state = 'executing-tool';
      break;
    case 'backoff':
      state = 'retrying';
      break;
    case 'circuit-open':
      state = 'stalled';
      break;
    case 'fired':
      state = 'done';
      break;
    case 'cancelled':
      state = 'killed';
      break;
    case 'failed':
      state = 'failed';
      break;
    case 'idle':
    default:
      state = 'idle';
      break;
  }

  const alive = record.state === 'idle'
    || record.state === 'running'
    || record.state === 'firing'
    || record.state === 'backoff';
  const startedAt = record.definition.createdAt;

  return {
    id: record.definition.id,
    kind: 'trigger',
    serves: 'you',
    schedule: {
      // A condition trigger checks on an interval (the manager's default when it names none); a stream or on-exit trigger waits for its event.
      ...(record.definition.spec.kind === 'condition'
        ? { cadence: { kind: 'every' as const, intervalMs: record.definition.spec.intervalMs ?? DEFAULT_CONDITION_CHECK_INTERVAL_MS } } : {}),
      firedCount: record.firedCount,
      ...(record.lastFiredAt !== undefined ? { lastFiredAt: record.lastFiredAt } : {}),
      since: startedAt,
    },
    parentId: undefined,
    // The trigger's own name; how it checks is the schedule facts' to say ("Checks every 30 min").
    label: record.definition.label,
    state,
    startedAt,
    elapsedMs: alive ? Math.max(0, now - startedAt) : Math.max(0, record.updatedAt - startedAt),
    costUsd: null,
    costState: 'unpriced',
    currentActivity: describeActivity(record),
    capabilities: {
      interruptible: false,
      // A parked trigger is still cancellable, that is how an operator
      // retires one they no longer want rather than leaving it parked forever.
      killable: record.state !== 'cancelled',
      pausable: false,
      resumable: record.state === 'circuit-open',
      steerable: false,
    },
    origin: {
      program: 'trigger',
      detached: true,
      ...(record.definition.workingDirectory ? { projectRoot: record.definition.workingDirectory } : {}),
    },
    ...(record.definition.workingDirectory ? { projectRoot: record.definition.workingDirectory } : {}),
    raw: { watcherTrigger: record },
  };
}

function describeActivity(record: TriggerRecord): ProcessNode['currentActivity'] {
  const at = record.updatedAt || record.definition.createdAt;
  if (record.state === 'circuit-open') {
    return { kind: 'phase', text: `breaker open after ${record.strikes} strikes: ${record.lastError ?? 'repeated failures'}`, at };
  }
  if (record.state === 'firing') {
    return { kind: 'phase', text: 'delivering its on-exit action', at };
  }
  if (record.state === 'backoff') {
    return { kind: 'phase', text: `retrying after failure: ${record.lastError ?? 'check failed'}`, at };
  }
  if (record.droppedLines > 0) {
    return { kind: 'phase', text: `${record.firedCount} fired; ${record.droppedLines} line(s) dropped by the bounded queue`, at };
  }
  if (record.firedCount > 0) {
    return { kind: 'phase', text: `fired ${record.firedCount} time(s)`, at };
  }
  return { kind: 'phase', text: 'armed', at };
}

