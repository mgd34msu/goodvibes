import { lastChars } from '@goodvibes/contracts';
import type { ContractAttemptRecord, LongText } from './types.ts';

/** How many characters of the earlier failures stand in the prompt of the next attempt, about 5,000 tokens. */
const IN_PROMPT_CHARS = 20_000;
/** How many characters one call of the tool gives. */
const PER_CALL_CHARS = 40_000;

/** What an attempt said at the end, or the error it ended with, and why it failed. The reason is last, so the end of the text has it. */
export function attemptText(attempt: ContractAttemptRecord): string {
  const { answer = '', summary } = attempt;
  // Up to version 4.4.0 the summary of a short answer had the reason behind it.
  const text = answer.length < summary.length ? summary : answer;
  return attempt.failureReason === undefined ? text : `${text}\n\nWhy it failed: ${attempt.failureReason}`;
}

/** The last `chars` characters, from the start of a line if one begins soon. */
function endOf(text: string, chars: number): string {
  const end = lastChars(text, chars);
  const line = end.indexOf('\n') + 1;
  return line > 0 && line < chars / 10 ? end.slice(line) : end;
}

/** For the agent that tries next: all of what went wrong before. Of a very long text it gets the end, and where to read the rest. */
export function earlierFailures(attempts: readonly ContractAttemptRecord[]): { readonly prompt: string; readonly longTexts: LongText[] } {
  // One that was stopped or never began has neither.
  const failed = attempts.filter((a) => a.verificationStatus === 'failed' && (a.failureReason !== undefined || a.answer !== undefined));
  const longTexts: LongText[] = [];
  const blocks = failed.map((attempt) => {
    const whole = attemptText(attempt);
    let shown = whole;
    if (whole.length > IN_PROMPT_CHARS / failed.length) {
      const name = `${attempt.id}.txt`;
      const end = endOf(whole, Math.floor(IN_PROMPT_CHARS / failed.length));
      longTexts.push({ name, text: whole, readWith: `the tool contract_list with attemptId "${attempt.id}"` });
      shown = `[This is the end. The ${whole.length - end.length} characters before it are in "${name}", see below.]\n${end}`;
    }
    return `<failed_attempt id="${attempt.id}">\n${shown}\n</failed_attempt>`;
  });
  return {
    prompt: blocks.length === 0 ? '' : `\n\nEarlier attempts at this contract failed. This is what they ended with:\n${blocks.join('\n')}`,
    longTexts,
  };
}

/** A part of what an attempt left, for an agent that reads the rest of a long one. */
export function readAttempt(attempt: ContractAttemptRecord, from = 0): string {
  const isAtWork = attempt.verificationStatus === 'pending' && attempt.sessionId !== undefined;
  const whole = `${attemptText(attempt)}${isAtWork ? `\nIts session: ${attempt.sessionId}` : ''}`;
  const part = whole.slice(from, from + PER_CALL_CHARS);
  const next = from + part.length;
  return next < whole.length ? `${part}\n[${whole.length - next} characters follow. Read on with from=${next}.]` : part;
}
