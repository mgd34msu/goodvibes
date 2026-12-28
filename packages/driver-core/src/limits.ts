import { DATE_LANGUAGE } from '@goodvibes/contracts/date-language';
import type { DriverUsageWindow } from './index.ts';

/** When a reached limit frees up again, as a sentence with a space in front; empty when that is not known. */
export function limitResetText(resetsAt: string | undefined): string {
  const at = new Date(resetsAt ?? Number.NaN);
  const now = new Date();
  if (!(at.getTime() > now.getTime())) return '';
  const isToday = at.toDateString() === now.toDateString();
  const when = at.toLocaleString(DATE_LANGUAGE, {
    ...(isToday ? {} : { month: 'short', day: 'numeric' }),
    hour: 'numeric',
    minute: '2-digit',
  });
  return ` It resets ${isToday ? 'at' : 'on'} ${when}.`;
}

/** When the last of the used up windows resets: before that no request goes through. */
export function usedUpUntil(windows: readonly DriverUsageWindow[]): string | undefined {
  return windows
    .filter(({ usedPct, resetsAt }) => usedPct >= 100 && resetsAt !== undefined)
    .map(({ resetsAt }) => resetsAt!)
    .sort((a, b) => Date.parse(a) - Date.parse(b))
    .at(-1);
}
