/** What a card with questions says and accepts, for the apps and the service. Without the schemas of `core-records.ts`. */
import type { ApprovalQuestion, ApprovalRecord } from './core-records.ts';
import { isTypedAnswer, typedAnswerText } from './answer-validation.ts';

/** How many choices a question takes, or what is to be typed, when it says. */
export function answerLimitText({ minSelections: min, maxSelections: max, typed }: ApprovalQuestion): string | undefined {
  if (typed) return typedAnswerText(typed);
  if (min !== undefined && max !== undefined) return min === max ? `Choose ${min}.` : `Choose ${min} to ${max}.`;
  if (min !== undefined) return `Choose at least ${min}.`;
  return max !== undefined ? `Choose at most ${max}.` : undefined;
}

/**
 * Why an answer cannot be sent; nothing when it can. A typed answer counts as one choice. `fitsPattern` is that of the
 * sandbox package, which isn't there in the web app: a pattern is checked by the service then.
 */
export function answerProblem(
  question: ApprovalQuestion,
  answer: { readonly options: readonly number[]; readonly text?: string | undefined },
  fitsPattern: (pattern: string, text: string) => boolean = () => true,
): string | undefined {
  const count = answer.options.length + (answer.text ? 1 : 0);
  if (count === 0) return question.required === false ? undefined : 'Answer every question or decline.';
  if (question.typed && answer.text && !(isTypedAnswer(question.typed, answer.text) && fitsPattern(question.typed.pattern ?? '', answer.text))) {
    return answerLimitText(question);
  }
  return count < (question.minSelections ?? 0) || count > (question.maxSelections ?? count)
    ? answerLimitText(question)
    : undefined;
}

/** What the program says before its questions; nothing when that is the first question itself. */
export const beforeQuestions = ({ summary, questions }: Pick<ApprovalRecord, 'summary' | 'questions'>): string | undefined =>
  (questions?.length && summary !== questions[0]!.question ? summary : undefined);
