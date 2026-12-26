import { checkAnswers } from './answers.ts';
import { acceptsBackendModel, askBackend } from './backends.ts';
import { PreparedBody } from './client.ts';
import type { JudgmentFallback } from './config.ts';
import { serializeInput, wireBody } from './limits.ts';
import { interruptible } from './retry.ts';
import { choice, noul, score } from './types.ts';

/** The smallest request there is, to find out whether a model answers at all. */
export const TEST_QUESTION = serializeInput('', { ok: noul('Answer yes.') });

/** One of each kind: a server can answer one and not the others. */
const QUESTIONS = {
  ok: noul('Answer yes.'),
  pick: choice('Choose the first option.', { first: 'The first option', second: 'The second option' }),
  rate: score('Give the lowest score.', ['The lowest score', 'The highest score']),
};

export interface TargetAnswer {
  /** The name of the model as its server says it. */
  readonly model: string;
  /** Whether that is the one that was asked for. */
  readonly isAskedModel: boolean;
}

/**
 * Asks one decision model alone, once, without the ones that stand in for it. Throws what went wrong as it was
 * found, with the server's own words where it answered.
 */
export async function testDecisionTarget({ endpoint, model }: JudgmentFallback, timeoutMs: number): Promise<TargetAnswer> {
  const signal = AbortSignal.timeout(timeoutMs);
  const body = new PreparedBody(wireBody(serializeInput('', QUESTIONS), model));
  const asked = askBackend<typeof QUESTIONS>({ endpoint, model, timeoutMs, retry: {} }, body, signal);
  const answer = await interruptible(asked, signal).catch((error: unknown) => {
    throw signal.aborted ? signal.reason : error;
  });
  checkAnswers(QUESTIONS, answer.answers);
  return { model: answer.model, isAskedModel: acceptsBackendModel(endpoint, model, answer.model) };
}
