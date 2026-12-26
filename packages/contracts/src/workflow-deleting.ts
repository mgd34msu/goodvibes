/** What a workflow is still needed for, for the question before it is deleted. */
export interface WorkflowUse {
  /** Runs that are not over: they go on with their own copy of the steps. */
  readonly unfinishedRuns: number;
  /** What starts it, or tells an agent to: its name or short name stands there. */
  readonly namedIn: ReadonlyArray<{ readonly kind: 'workflow' | 'schedule' | 'trigger' | 'hook'; readonly name: string }>;
}

/** So many of a workflow's runs that are over stay in its history. */
export const RUNS_KEPT = 500;

const SHOWN = 5;

/** What deleting a workflow does, each sentence for itself. */
export function aboutDeletingWorkflow({ unfinishedRuns, namedIn }: WorkflowUse): readonly string[] {
  const shown = namedIn.slice(0, SHOWN).map(({ kind, name }) => `the ${kind} "${name}"`);
  if (namedIn.length > SHOWN) shown.push(`${namedIn.length - SHOWN} more`);
  const last = shown.pop();
  const places = shown.length > 0 ? `${shown.join(', ')} and ${last}` : last;
  return [
    'The history of its runs is deleted with it.',
    ...(unfinishedRuns === 1 ? ['A run of it is not over yet. That one goes on and stays in the list.'] : []),
    ...(unfinishedRuns > 1 ? [`${unfinishedRuns} runs of it are not over yet. They go on and stay in the list.`] : []),
    ...(places === undefined ? [] : [`It is named in ${places}, and can't be started from there any more.`]),
  ];
}
