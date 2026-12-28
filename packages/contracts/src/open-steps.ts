import type { ToolActivitySummary } from './core-records.ts';

/** What the row of a step says that goes on after its reply. */
export const STEP_STILL_RUNS = 'Still running in the background';

/** The same where nobody will tell how it ends. */
export const STEP_WENT_ON = 'Went on in the background';

/** And of a step whose agent finished its reply without a word on how the step had ended. */
export const STEP_END_UNTOLD = 'The agent did not say how this ended';

/** What a row says in place of "done" when only its reply is known to have ended. */
export function openStep({ status, detail }: Pick<ToolActivitySummary, 'status' | 'detail'>): 'in the background' | 'end not known' | undefined {
  if (status !== 'done') return undefined;
  if (detail === STEP_STILL_RUNS || detail === STEP_WENT_ON) return 'in the background';
  return detail === STEP_END_UNTOLD ? 'end not known' : undefined;
}
