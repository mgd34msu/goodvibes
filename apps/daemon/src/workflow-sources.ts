/**
 * What a workflow step goes on from, on whichever machine it is done: the session that started the run, and the
 * steps before it, in this run and in the runs it belongs to. What one of them has read from outside, the step has too.
 */
import { withoutMiddle } from '@goodvibes/contracts';
import type { EventSink } from '@goodvibes/kernel';

/** So much a workflow step is told of all the steps before it together. */
const MAX_PRIOR_OUTPUT_CHARS = 32_000;

/**
 * What a step gets to read of the steps before it: the beginning and the end of a long text. Done on the machine that
 * sends the step, so that the rest does not travel for nothing, and once more on the one that does it, for a sender of
 * an earlier version.
 */
export function readableOutputs(priorOutputs: Readonly<Record<string, string>>): Record<string, string> {
  const prior = Object.entries(priorOutputs);
  const maxEach = Math.min(8_000, Math.max(800, Math.floor(MAX_PRIOR_OUTPUT_CHARS / prior.length)));
  // `withoutMiddle` keeps up to an eighth more, and the line that says how much is left out. The second time changes nothing.
  return Object.fromEntries(prior.map(([id, text]) => [id, text.length <= maxEach * 1.2 ? text : withoutMiddle(text, maxEach)]));
}

export interface StepLineage {
  readonly callerSessionId?: string | undefined;
  readonly parentRunId?: string | undefined;
  readonly ancestorRunIds?: readonly string[] | undefined;
}

export interface WorkflowSources {
  /** The run itself is the last one. */
  readonly runIds: readonly string[];
  /** The sessions of the steps before it. */
  readonly stepSessionIds: readonly string[];
  /** Whether a step before it has read from outside, also when its session is gone or was on another machine. */
  readonly hasReadOutside: boolean;
}

function runIdsOf(runId: string | undefined, lineage: StepLineage | undefined): string[] {
  const all = [...(lineage?.ancestorRunIds ?? []), lineage?.parentRunId, runId];
  return [...new Set(all.map((id) => id?.trim() ?? '').filter(Boolean))];
}

export function workflowSources(sink: EventSink, runId: string | undefined, lineage: StepLineage | undefined): WorkflowSources {
  const runIds = runIdsOf(runId, lineage);
  if (sink.isClosed()) return { runIds, stepSessionIds: [], hasReadOutside: false };
  const sessions = sink.db.query<{ session_id: string }, [string]>(
    'SELECT session_id FROM daemon_workflow_run_sessions WHERE run_id = ? ORDER BY created_at ASC',
  );
  const readOutside = sink.db.query<{ exposed: number }, [string]>('SELECT exposed FROM daemon_workflow_run_taint WHERE run_id = ?');
  return {
    runIds,
    stepSessionIds: [...new Set(runIds.flatMap((id) => sessions.all(id).map((row) => row.session_id)))],
    hasReadOutside: runIds.some((id) => readOutside.get(id)?.exposed === 1),
  };
}

/** A step has read from outside: the steps after it, and those of the runs it belongs to, go on from that. */
export function noteReadOutside(sink: EventSink, runId: string | undefined, lineage: StepLineage | undefined): void {
  if (sink.isClosed()) return;
  const note = sink.db.query(
    `INSERT INTO daemon_workflow_run_taint (run_id, exposed, updated_at)
     VALUES (?, 1, ?)
     ON CONFLICT(run_id) DO UPDATE SET exposed = 1, updated_at = excluded.updated_at`,
  );
  for (const id of runIdsOf(runId, lineage)) note.run(id, Date.now());
}
