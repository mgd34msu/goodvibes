import type { TuiThemeTokens } from '../themes.ts';
import { sanitizeModalInput } from './layout.ts';

const DONE = '✓ ';
const FAILED = '✕ ';

/** The notice line of a screen for something that was done. Anything still to come is said without a mark. */
export const doneNotice = (text: string): string => DONE + text;

/** The notice line of a screen for something that failed or was refused. */
export const failedNotice = (text: string): string => FAILED + text;

/** The same for what a failed call threw. */
export function failure(err: unknown, what?: string): string {
  const reason = err instanceof Error ? err.message : String(err);
  return failedNotice(what === undefined ? reason : `${what}: ${reason}`);
}

export const isFailure = (notice: string | undefined): boolean => notice?.startsWith(FAILED) ?? false;

/** How every screen shows its notice line. */
export function noticeLine(notice: string, tokens: TuiThemeTokens): { readonly text: string; readonly style: { readonly fg: string; readonly bold: true } } {
  const text = sanitizeModalInput(notice);
  const fg = text.startsWith(DONE) ? tokens.success : text.startsWith(FAILED) ? tokens.error : tokens.text;
  return { text, style: { fg, bold: true } };
}
