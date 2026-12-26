import { NOT_REACHED, StoppedWaitingError, whyNotDone, whyNotLoaded } from '@goodvibes/client-runtime';
import { formatCopyReceipt, type CopyOutcome } from '../selection-clipboard.ts';
import type { TuiThemeTokens } from '../themes.ts';
import { sanitizeModalInput } from './layout.ts';

const DONE = '✓ ';
const FAILED = '✕ ';

/** The notice line of a screen for something that was done. Anything still to come is said without a mark. */
export const doneNotice = (text: string): string => DONE + text;

/** The notice line of a screen for something that failed or was refused. */
export const failedNotice = (text: string): string => FAILED + text;

/** The same for what a failed call threw. One that nobody waits for any more has not failed. */
export function failure(err: unknown, what?: string): string {
  const text = what !== undefined ? whyNotDone(what, err) : err instanceof Error ? err.message : String(err);
  return err instanceof StoppedWaitingError ? text : failedNotice(text);
}

/** The same for what became of copying something. */
export const copyNotice = (outcome: CopyOutcome, what: string): string =>
  (outcome === 'copied' || outcome === 'sent' ? doneNotice : failedNotice)(formatCopyReceipt(outcome, what));

/** What a screen asks for when it opens, or the notice that says why it isn't there. */
export const answered = <T>(
  what: string, asked: Promise<T>,
): Promise<{ readonly answer?: T | undefined; readonly problem?: string | undefined }> => asked.then(
  (answer) => ({ answer }),
  (err: unknown) => ({ problem: failure(whyNotLoaded(err), `${what} could not be loaded`) }),
);

const LIST_NOT_LOADED = failedNotice('This list could not be loaded');

/** The notice of a list that could not be loaded again. It goes on showing what it had. */
export const listNotLoaded = (err: unknown): string => `${LIST_NOT_LOADED}: ${whyNotLoaded(err)}`;

export const isListNotLoaded = (notice: string | undefined): boolean => notice?.startsWith(LIST_NOT_LOADED) ?? false;

/** Stands in a list that could not be loaded; the notice line says why. */
export const NOT_LOADED = 'Not loaded.';

export const isFailure = (notice: string | undefined): boolean => notice?.startsWith(FAILED) ?? false;

/** Whether a notice stops being true as soon as the connection is back. */
export const saysAway = (notice: string | undefined): boolean => notice?.includes(NOT_REACHED) ?? false;

/** How every screen shows its notice line. */
export function noticeLine(notice: string, tokens: TuiThemeTokens): { readonly text: string; readonly style: { readonly fg: string; readonly bold: true } } {
  const text = sanitizeModalInput(notice);
  const fg = text.startsWith(DONE) ? tokens.success : text.startsWith(FAILED) ? tokens.error : tokens.text;
  return { text, style: { fg, bold: true } };
}
