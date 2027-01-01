/** The errors GoodVibes goes on after although nothing in it was ready for them. Diagnostics shows them. */
import { DATE_LANGUAGE } from './date-language.ts';

export interface UnexpectedError {
  readonly message: string;
  /** The places in the program that led to it, one in each line. */
  readonly trace?: string | undefined;
  readonly count: number;
  readonly firstAt: number;
  readonly lastAt: number;
}

export const UNEXPECTED_ERRORS = {
  title: 'Unexpected errors',
  about: 'GoodVibes was not ready for these errors. It went on after each, but what it was doing just then may not be done. An update empties this list.',
  none: 'None since this version was installed.',
  trace: 'Where it happened',
} as const;

const timeText = (at: number): string => new Date(at).toLocaleString(DATE_LANGUAGE, { dateStyle: 'medium', timeStyle: 'short' });

/** How often it came, and when. */
export const unexpectedErrorTimes = ({ count, firstAt, lastAt }: UnexpectedError): string =>
  (count === 1 ? timeText(lastAt) : `${count} times, first ${timeText(firstAt)}, last ${timeText(lastAt)}`);
