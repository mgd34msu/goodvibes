/**
 * Ownership table for terminal prompt answers shared by interactive exec and
 * autonomous prompt admission without pulling external-request/manager into exec.
 */
import { currentExternalOperationSource } from '../../permissions/external-operation-scope.js';
import type { ExecPromptAnswer } from '../../tools/exec/interactive.js';

export interface OwnedExecPromptAnswer {
  claim(): void;
  close(): void;
}

const answers = new WeakMap<ExecPromptAnswer, OwnedExecPromptAnswer>();

export function registerExecPromptAnswer(answer: ExecPromptAnswer, owner: OwnedExecPromptAnswer): void {
  answers.set(answer, owner);
}

/** Exact object identity prevents copied/decorated responses becoming legacy answers. */
export function commitExecPromptAnswer(answer: ExecPromptAnswer, assertCurrent: () => void = () => {}): void {
  const owner = answers.get(answer);
  if (!owner && currentExternalOperationSource()) throw new Error('Autonomous terminal response has no owned admission');
  assertCurrent(); owner?.claim(); assertCurrent();
}

export function discardExecPromptAnswer(answer: ExecPromptAnswer): void {
  answers.get(answer)?.close();
}

/**
 * An answer the person typed into the `exec:prompt` ask. The person's own answer
 * is its authority, so it is owned with nothing further to claim, and is accepted
 * inside a model's run as well as outside one.
 */
export function personExecPromptAnswer(text: string): ExecPromptAnswer {
  const answer = Object.freeze({ answered: true, text });
  answers.set(answer, { claim() {}, close() {} });
  return answer;
}
