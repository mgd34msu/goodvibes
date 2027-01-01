/** What stands in for an answer of the decision model, when none is set or the one that is set gives none. */
import { isJudgmentFailureReason, isTooLongToRead, JUDGMENT_FAILURE_REASONS, JudgmentError } from '@goodvibes/judgment';

export interface NoAnswer {
  /** In a sentence. */
  readonly why: string;
  /** A decision model is set, so the person is told that something is wrong with it. */
  readonly modelFailed: boolean;
}

/** `cannotBeAsked`: why the decision model that is set can't be asked, one of `JUDGMENT_FAILURE_REASONS`; undefined when none is set. */
export const withoutModel = (cannotBeAsked: string | undefined): NoAnswer => (cannotBeAsked === undefined
  ? { why: 'No decision model is set up.', modelFailed: false }
  : { why: JUDGMENT_FAILURE_REASONS[isJudgmentFailureReason(cannotBeAsked) ? cannotBeAsked : 'target-configuration'], modelFailed: true });

/** What the decision model that was asked failed with. Anything else that went wrong is thrown again. */
export function noAnswerFrom(error: unknown): NoAnswer {
  if (error instanceof DOMException && error.name === 'TimeoutError') return { why: JUDGMENT_FAILURE_REASONS['deadline-missed'], modelFailed: true };
  if (!(error instanceof JudgmentError) || error.kind === 'aborted') throw error;
  const reason = error.reason ?? (isTooLongToRead(error) ? 'input-too-long' : undefined);
  return { why: reason === undefined ? error.message : JUDGMENT_FAILURE_REASONS[reason], modelFailed: true };
}

/** What to do without the answer, such as `look at this one yourself`. */
export const doItYourself = ({ why, modelFailed }: NoAnswer, what: string): string =>
  (modelFailed ? `${why} Meanwhile, ${what}.` : `${why.replace(/\.$/, '')}, so ${what}.`);
