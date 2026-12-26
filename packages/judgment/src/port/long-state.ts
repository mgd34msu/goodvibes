import { isTooLongToRead } from './errors.ts';
import type { EntryType, JudgmentPort, JudgmentRequest, JudgmentResult, Questions } from './types.ts';

/** How a state gets shorter when a decision model reads less than all of it in one request. */
export interface ShorterState {
  /** How many characters of it can be shown at most. */
  readonly chars: number;
  /** The state with `chars` of them, saying itself what is left out. The last one made is the one that is asked about. */
  readonly state: (chars: number) => EntryType;
}

/** With less than this of a long text nothing can be decided about it. */
const LEAST_CHARS = 1_000;

/**
 * Asks with the whole state. When that is more than the decision model reads at once, it asks with as much of it as
 * the model takes: by the limits that are known beforehand, and otherwise by what the model refuses.
 */
export async function askWithinLimits<const Q extends Questions>(
  port: JudgmentPort,
  request: JudgmentRequest<Q>,
  shorter: ShorterState,
): Promise<JudgmentResult<Q>> {
  const showing = (chars: number): JudgmentRequest<Q> => ({ ...request, state: shorter.state(chars) });
  const takes = (one: JudgmentRequest<Q>): boolean => port.takes?.(one) ?? true;

  let refusal: unknown;
  if (takes(request)) {
    try { return await port.ask(request); }
    catch (error) {
      if (!isTooLongToRead(error)) throw error;
      refusal = error;
    }
  }
  let { chars } = shorter;
  if (!takes(showing(chars))) {
    let tooMany = chars;
    chars = 0;
    while (tooMany - chars > LEAST_CHARS / 10) {
      const middle = Math.floor((chars + tooMany) / 2);
      if (takes(showing(middle))) chars = middle;
      else tooMany = middle;
    }
  }
  for (; chars >= Math.min(LEAST_CHARS, shorter.chars); chars = Math.floor(chars * 0.8)) {
    try { return await port.ask(showing(chars)); }
    catch (error) {
      if (!isTooLongToRead(error)) throw error;
      refusal = error;
    }
  }
  if (refusal !== undefined) throw refusal;
  return port.ask(request);
}
