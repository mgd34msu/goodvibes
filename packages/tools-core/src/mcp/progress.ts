import { firstChars, unrefTimer } from '@goodvibes/contracts';

const MAX_SAID_CHARS = 200;

/** Updates of a call that come faster than this are left out, except the last one. */
const PROGRESS_EVERY_MS = 1_000;

const NO_ANSWER = 'No answer from the server';

const numberText = (value: number): string => String(Math.round(value * 100) / 100);

/** How far a call is, in one line, from what a server says in `notifications/progress`. */
export function describeMcpProgress(params: unknown): string | undefined {
  const { progress, total, message } = (params ?? {}) as { progress?: unknown; total?: unknown; message?: unknown };
  const said = typeof message === 'string' ? message.replace(/\s+/g, ' ').trim() : '';
  const isCounted = typeof progress === 'number' && Number.isFinite(progress);
  const hasTotal = isCounted && typeof total === 'number' && Number.isFinite(total) && total > 0;
  // Of 1 and of 100 are both ways to give a percentage.
  const count = hasTotal
    ? total === 100 || (total === 1 && !Number.isInteger(progress)) ? `${Math.round((progress / total) * 100)}%` : `${numberText(progress)} of ${numberText(total)}`
    : isCounted && !said ? numberText(progress) : '';
  const text = [count, said].filter(Boolean).join(' · ');
  return text ? firstChars(text, MAX_SAID_CHARS) : undefined;
}

export interface CallProgress {
  readonly said: (text: string) => void;
  /** The server has been silent since then, or, without a time, it says something again. */
  readonly silent: (since?: number) => void;
  readonly end: () => void;
}

/** Passes on the first update at once and then one a second at most; the newest one is never lost. */
export function paceProgress(tell: (said: string, since?: number) => void): CallProgress {
  let last: string | undefined;
  let next: string | undefined;
  let isSilent = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pass = (): void => {
    timer = undefined;
    if (next === undefined || next === last) return;
    last = next;
    next = undefined;
    timer = setTimeout(pass, PROGRESS_EVERY_MS);
    unrefTimer(timer);
    tell(last);
  };
  return {
    said: (text) => {
      next = text;
      if (timer === undefined) pass();
    },
    silent: (since) => {
      if (isSilent === (since !== undefined)) return;
      isSilent = since !== undefined;
      if (since === undefined) tell(last ?? '');
      else tell(NO_ANSWER, since);
    },
    end: () => clearTimeout(timer),
  };
}
