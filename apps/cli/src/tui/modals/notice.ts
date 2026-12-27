import { isOnlyNotWaited, NOT_REACHED, whyNotDone, whyNotLoaded } from '@goodvibes/client-runtime';
import { formatCopyReceipt, type CopyOutcome } from '../selection-clipboard.ts';
import { firstLines, type InsetLine, type ModalFrame } from '../surface-kit.ts';
import type { TuiThemeTokens } from '../themes.ts';
import { sanitizeModalInput } from './layout.ts';

const DONE = '✓ ';
const FAILED = '✕ ';

/** The notice line of a screen for something that was done. Anything still to come is said without a mark. */
export const doneNotice = (text: string): string => DONE + text;

/** The notice line of a screen for something that failed or was refused. */
export const failedNotice = (text: string): string => FAILED + text;

/** How a notice about what a call threw is marked. One that nobody waits for any more has not failed. */
export const markFor = (err: unknown): ((text: string) => string) => (isOnlyNotWaited(err) ? (text) => text : failedNotice);

/** The notice line for what a call threw. */
export function failure(err: unknown, what?: string): string {
  return markFor(err)(what !== undefined ? whyNotDone(what, err) : err instanceof Error ? err.message : String(err));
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
export const listNotLoaded = (err: unknown): string => whyNotDone(LIST_NOT_LOADED, whyNotLoaded(err));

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

/** The rows of a notice above the list of a narrow window. The list keeps most of the `room`. */
export const narrowNoticeRows = (notice: string, width: number, room: number): readonly string[] =>
  (room < 1 ? [] : firstLines(sanitizeModalInput(notice), width, Math.max(1, Math.min(4, Math.floor(room / 3)))));

/** Draws it, and says where the list begins. */
export function putNarrowNotice(frame: ModalFrame, top: number, { text, style }: InsetLine): number {
  const rows = narrowNoticeRows(text, Math.max(1, frame.r - frame.l + 1), frame.bottom - top + 1);
  rows.forEach((row, at) => frame.canvas.put(frame.l, top + at, row, style));
  return top + rows.length;
}
