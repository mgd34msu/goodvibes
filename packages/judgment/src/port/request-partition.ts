import type { EntryType, Questions } from './types.ts';

/**
 * Lossless question partitioning for one judgment request against what the
 * decision target being asked accepts.
 *
 * A request whose state and questions fit is sent whole. One that does not
 * because it carries too many questions for one request is split by question
 * alone: every batch receives the COMPLETE, unmodified `state`.
 *
 * Evidence is NEVER silently dropped or evicted from `state`: if even a single
 * question cannot fit beside the complete `state`, `partitionJudgmentInput`
 * returns `undefined` so the transport can engage long-context mode, fail over
 * to a target with sufficient capacity, or fail closed.
 */

/** One request of a split: the complete state and a subset of questions asked about it. */
export interface JudgmentPart {
  readonly state: EntryType;
  readonly questions: Questions;
}

/** What one decision target accepts. */
export interface RequestLimit {
  /** Whether this state and these questions go in one request the target accepts. */
  fits(state: EntryType, questions: Questions): boolean;
  /** About how many characters of state fit beside these questions. */
  stateChars(questions: Questions): number;
}

/**
 * Losslessly splits a judgment request by question when it does not fit whole,
 * keeping the COMPLETE, unmodified `state` in every part.
 *
 * Returns `undefined` when the request already fits whole OR when any single
 * question cannot fit beside the complete `state` (refusing silent evidence
 * eviction so the transport engages long-context mode, failover, or fails closed).
 */
export function partitionJudgmentInput(state: EntryType, questions: Questions, limit: RequestLimit): readonly JudgmentPart[] | undefined {
  if (limit.fits(state, questions)) return undefined;
  const names = Object.keys(questions);
  if (names.length <= 1) return undefined;
  const parts: JudgmentPart[] = [];
  let batch: Record<string, Questions[string]> = {};
  for (const name of names) {
    const single = { [name]: questions[name]! };
    if (!limit.fits(state, single)) {
      // Never silently evict portions of `state`; let transport handle long-context,
      // larger failover targets, or fail closed with a context/capability error.
      return undefined;
    }
    const grown = { ...batch, [name]: questions[name]! };
    if (Object.keys(batch).length === 0 || limit.fits(state, grown)) { batch = grown; continue; }
    parts.push({ state, questions: batch });
    batch = single;
  }
  if (Object.keys(batch).length > 0) parts.push({ state, questions: batch });
  return parts.length > 1 ? parts : undefined;
}
