/** What every screen says about schedules and watchers. */
import type { ProgramSwitch } from './programs.ts';

export const SCHEDULES_AND_WATCHERS: ProgramSwitch = {
  key: 'automation.enabled',
  label: 'Let schedules and watchers start',
  description: 'Schedules start at their time, and watchers when a file changes. What comes up while this is off is left out.',
  whenOff: 'Off: no schedule and no watcher starts anything.',
  isOnByDefault: true,
};

/** A schedule as `schedules.list` gives it. */
export interface ListedSchedule {
  readonly kind?: 'cron' | 'at' | 'every' | undefined;
  readonly cron: string;
  readonly runAt?: number | undefined;
  readonly intervalMs?: number | undefined;
  readonly timezone?: string | undefined;
  readonly lastRunAt?: number | undefined;
  /** When a one-time or interval schedule that is on starts next. */
  readonly nextRunAt?: number | undefined;
}

/** An interval in its shortest clean unit (`15m`, `1h`, `2d`, `1500ms`). */
export function formatEveryInterval(intervalMs: number): string {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new Error('intervalMs must be a positive finite number');
  }
  const units: ReadonlyArray<readonly [number, string]> = [
    [86_400_000, 'd'],
    [3_600_000, 'h'],
    [60_000, 'm'],
    [1_000, 's'],
  ];
  for (const [size, unit] of units) {
    if (intervalMs >= size && intervalMs % size === 0) {
      return `${intervalMs / size}${unit}`;
    }
  }
  return `${intervalMs}ms`;
}

/** When a schedule runs, in the time zone of whoever reads it. A cron line goes by its own. */
export function scheduleTimeText(schedule: ListedSchedule, defaultTimeZone?: string): string {
  const timeText = (at: number, timeStyle: 'short' | 'medium' = 'short'): string => new Date(at).toLocaleString(undefined, { dateStyle: 'short', timeStyle });
  if (schedule.kind === 'at') {
    if (schedule.lastRunAt !== undefined) return `once, ran ${timeText(schedule.lastRunAt)}`;
    return schedule.runAt === undefined ? 'no time set' : `once, ${timeText(schedule.runAt)}`;
  }
  if (schedule.kind === 'every') {
    if (schedule.intervalMs === undefined || !(schedule.intervalMs > 0)) return 'no interval set';
    const next = schedule.nextRunAt === undefined ? '' : `, next ${timeText(schedule.nextRunAt, schedule.intervalMs % 60_000 ? 'medium' : 'short')}`;
    return `every ${formatEveryInterval(schedule.intervalMs)}${next}`;
  }
  const timeZone = schedule.timezone ?? defaultTimeZone;
  return timeZone ? `${schedule.cron} ${timeZone}` : schedule.cron;
}
