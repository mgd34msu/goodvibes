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
 * to a target with sufficient capacity, or fail closed without committing a
 * misleading `stateHash`.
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

export const LEFT_OUT_KEY = 'requestLimit';
export const LEFT_OUT_NOTE = 'Parts marked "left out of this request" did not fit in one request to the decision model and were the parts least related to this question. They exist; the host keeps the complete evidence. Do not read a left-out part as missing work.';

const STOP = new Set(['the', 'and', 'that', 'this', 'with', 'from', 'for', 'are', 'was', 'were', 'not', 'but', 'its', 'has', 'have', 'been',
  'any', 'all', 'each', 'which', 'what', 'when', 'where', 'does', 'did', 'into', 'than', 'then', 'them', 'they', 'their', 'there', 'these',
  'those', 'such', 'only', 'also', 'more', 'most', 'other', 'some', 'can', 'may', 'must', 'should', 'would', 'could', 'will', 'yes', 'true',
  'false', 'null', 'about', 'over', 'under', 'between', 'after', 'before', 'because', 'while', 'your', 'you', 'our', 'how', 'who', 'why',
  'both', 'either', 'same', 'very', 'just', 'like', 'one', 'two', 'answer', 'question', 'state']);

const WORD = /[a-z0-9_$][a-z0-9_$./-]*[a-z0-9_$]/g;

/** The distinct words of `text` worth matching: three characters or more, path parts too. */
export function wordsOf(text: string): Set<string> {
  const words = new Set<string>();
  for (const match of text.toLowerCase().matchAll(WORD)) {
    const word = match[0];
    if (word.length >= 3 && !STOP.has(word)) words.add(word);
    if (/[./-]/.test(word)) for (const part of word.split(/[./-]+/)) if (part.length >= 3 && !STOP.has(part)) words.add(part);
  }
  return words;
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
