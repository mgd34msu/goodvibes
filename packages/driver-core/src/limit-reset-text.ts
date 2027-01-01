import { DATE_LANGUAGE } from '@goodvibes/contracts/date-language';
import type { DriverUsageWindow } from './index.ts';

type Limit = Pick<DriverUsageWindow, 'label' | 'resetsAt'>;

/**
 * When a reached limit frees up again, as a sentence with a space in front; empty when that is not known. The sentence
 * stays in the chat and is read on devices in other places too, so it says which time zone it means.
 */
export function limitResetText(resetsAt: string | undefined, limit = 'It'): string {
  const at = new Date(resetsAt ?? Number.NaN);
  const now = new Date();
  if (!(at.getTime() > now.getTime())) return '';
  const isToday = at.toDateString() === now.toDateString();
  const when = at.toLocaleString(DATE_LANGUAGE, {
    ...(isToday ? {} : { month: 'short', day: 'numeric' }),
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  });
  return ` ${limit} resets ${isToday ? 'at' : 'on'} ${when}.`;
}

/** Of the limits that are used up, the one that resets last: before that no request goes through. */
export function usedUpLimit(windows: readonly DriverUsageWindow[]): DriverUsageWindow | undefined {
  const resetOf = ({ resetsAt }: DriverUsageWindow): number => Date.parse(resetsAt ?? '') || 0;
  return windows
    .filter((window) => window.usedPct >= 100 && (window.resetsAt === undefined || resetOf(window) > Date.now()))
    .sort((a, b) => resetOf(a) - resetOf(b))
    .at(-1);
}

/** What a program says of a reached limit, with which one that is and when it resets. */
export function limitReachedText(reason: string, limit: Limit | undefined): string {
  if (!limit) return reason;
  const name = `Your ${limit.label} limit`;
  return `${reason.replace(/\.$/u, '')}.${limitResetText(limit.resetsAt, name) || ` ${name} is used up.`}`;
}
