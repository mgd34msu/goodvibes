import { isTooLongToRead, type JudgmentPort } from '@goodvibes/judgment';
import { exportPrivacyBattery } from '../batteries/redaction.ts';

const PIECE_CHARS = 39_000;
const OVERLAP_CHARS = 1_000;
/** A decision model that can't read this much at once is not asked in smaller pieces. */
const LEAST_CHARS = 4_000;

/**
 * A text in pieces that can be read one by one, so that all of a long one is looked at. Each piece begins a little
 * before the end of the one before it, and none cuts a word in two where that can be avoided, so that nothing private
 * is missed because it stands on an edge. `chars` has to be more than twice the overlap.
 */
function piecesToRead(text: string, chars = PIECE_CHARS): readonly string[] {
  const pieces: string[] = [];
  let start = 0;
  while (text.length - start > chars) {
    const end = behindSpace(text, start + chars);
    pieces.push(text.slice(start, end));
    start = behindSpace(text, end - OVERLAP_CHARS);
  }
  pieces.push(text.slice(start));
  return pieces;
}

/** The place behind the last white space before `at`, as long as that is near. */
function behindSpace(text: string, at: number): number {
  for (let place = at; place > at - OVERLAP_CHARS; place--) if (/\s/.test(text.charAt(place - 1))) return place;
  return at;
}

export interface PrivateContentQuestion {
  /** Who asks, for the log of decisions. */
  readonly site: string;
  readonly signal: AbortSignal;
  /** What becomes of the text, for the log of decisions. */
  readonly actions: { readonly held: string; readonly free: string };
}

/**
 * Whether the decision model is sure that a text from outside holds something private. An unsure answer is no. What it
 * can't read at once it gets in smaller pieces. Fails when the model doesn't answer. Known secrets have to be masked before.
 */
export async function isSurelyPrivate(
  port: JudgmentPort,
  text: string,
  question: PrivateContentQuestion,
  pieces = piecesToRead(text),
): Promise<boolean> {
  const { site, signal, actions } = question;
  for (const excerpt of pieces) {
    try {
      const run = await exportPrivacyBattery.run(port, { excerpt }, { site, signal });
      const { outcome, verdict } = run.readings.contains_private_data;
      const isPrivate = outcome === 'act' && verdict === 'yes';
      run.recordAction(isPrivate ? actions.held : actions.free);
      if (isPrivate) return true;
    } catch (err) {
      if (!isTooLongToRead(err) || excerpt.length < LEAST_CHARS) throw err;
      if (await isSurelyPrivate(port, excerpt, question, piecesToRead(excerpt, Math.ceil(excerpt.length * 0.6)))) return true;
    }
  }
  return false;
}
