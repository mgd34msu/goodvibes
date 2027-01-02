/** What a workflow is still needed for, for the question before it is deleted. */
export interface WorkflowUse {
  /** Runs that are not over: they go on with their own copy of the steps. */
  readonly unfinishedRuns: number;
  /** What starts it, or tells an agent to. */
  readonly namedIn: ReadonlyArray<{ readonly kind: 'workflow' | 'schedule' | 'trigger' | 'hook'; readonly name: string }>;
  /** Where its name occurs, but can mean something else. Versions up to 4.7.1 have these in `namedIn`. */
  readonly mentionedIn?: WorkflowUse['namedIn'] | undefined;
}

/** So many of a workflow's runs that are over stay in its history. */
export const RUNS_KEPT = 500;

const SHOWN = 5;

function placesText(places: WorkflowUse['namedIn']): string | undefined {
  const shown = places.slice(0, SHOWN).map(({ kind, name }) => `the ${kind} "${name}"`);
  if (places.length > SHOWN) shown.push(`${places.length - SHOWN} more`);
  const last = shown.pop();
  return shown.length > 0 ? `${shown.join(', ')} and ${last}` : last;
}

/** What deleting a workflow does, each sentence for itself. */
export function aboutDeletingWorkflow({ unfinishedRuns, namedIn, mentionedIn = [] }: WorkflowUse): readonly string[] {
  const [named, mentioned] = [placesText(namedIn), placesText(mentionedIn)];
  return [
    'The history of its runs is deleted with it.',
    ...(unfinishedRuns === 1 ? ['A run of it is not over yet. That one goes on and stays in the list.'] : []),
    ...(unfinishedRuns > 1 ? [`${unfinishedRuns} runs of it are not over yet. They go on and stay in the list.`] : []),
    ...(named === undefined ? [] : [`It is named in ${named}, and can't be started from there any more.`]),
    ...(mentioned === undefined ? [] : [`Its name occurs in the text of ${mentioned}. Look there whether this workflow is meant.`]),
  ];
}
