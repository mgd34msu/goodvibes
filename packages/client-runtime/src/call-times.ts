import type { ToolActivitySummary } from '@goodvibes/contracts';
import { DATE_LANGUAGE } from '@goodvibes/contracts/date-language';

const twoDigits = (n: number): string => String(n).padStart(2, '0');

/** `48ms`, `0.2s`, `41s`, `2m 04s`, `1h 03m`. */
export function formatElapsed(ms: number): string {
  const safe = Math.max(0, ms);
  if (safe < 100) return `${Math.round(safe)}ms`;
  const seconds = safe / 1000;
  if (seconds < 9.95) return `${seconds.toFixed(1)}s`;
  const whole = Math.round(seconds);
  if (whole < 60) return `${whole}s`;
  if (whole < 3600) return `${Math.floor(whole / 60)}m ${twoDigits(whole % 60)}s`;
  return `${Math.floor(whole / 3600)}h ${twoDigits(Math.floor((whole % 3600) / 60))}m`;
}

/** The same for a time that is counted while it runs: `0s`, `7s`, `2m 04s`. */
export function formatRunning(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds < 10 ? `${seconds}s` : formatElapsed(seconds * 1000);
}

/** What a call that runs says of itself, with the time since when, if that matters. */
export function progressText({ progress, progressSince }: Pick<ToolActivitySummary, 'progress' | 'progressSince'>, now = new Date()): string {
  if (!progress || progressSince === undefined) return progress ?? '';
  const since = new Date(progressSince);
  const isToday = since.toDateString() === now.toDateString();
  const time = since.toLocaleString(DATE_LANGUAGE, { ...(isToday ? {} : { month: 'short', day: 'numeric' }), hour: '2-digit', minute: '2-digit' });
  return `${progress} since ${time}`;
}
