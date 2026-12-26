/** What every screen says about schedules and watchers, and what it asks for a new schedule. */
import type { ProgramSwitch } from './programs.ts';
import { isTimeZone, momentOfText } from './time-zone.ts';

export const SCHEDULES_AND_WATCHERS = {
  key: 'automation.enabled',
  label: 'Let schedules and watchers start',
  description: 'Schedules start at their time, and watchers when a file changes. What comes up while this is off is left out.',
  whenOff: 'Off: no schedule and no watcher starts anything.',
  isOnByDefault: true,
} as const satisfies ProgramSwitch;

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
  readonly enabled?: boolean | undefined;
}

/** A one-time schedule that ran, or whose time passed while it was off or nothing could start: it can't be turned on any more. */
export function isScheduleOver({ kind, enabled, lastRunAt, runAt }: ListedSchedule, now = Date.now()): boolean {
  return kind === 'at' && enabled === false && (lastRunAt !== undefined || (runAt !== undefined && runAt <= now));
}

/** What `schedules.list` answers. */
export interface ScheduleList {
  readonly schedules: ReadonlyArray<ListedSchedule & {
    readonly id: string;
    readonly name: string;
    readonly projectId?: string | undefined;
    readonly prompt: string;
    readonly enabled: boolean;
  }>;
  readonly defaultTimeZone?: string | undefined;
  /** Whether schedules start at all. */
  readonly areOn?: boolean | undefined;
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
    return schedule.runAt === undefined ? 'no time set' : `once, ${timeText(schedule.runAt)}${isScheduleOver(schedule) ? ', did not run' : ''}`;
  }
  if (schedule.kind === 'every') {
    if (schedule.intervalMs === undefined || !(schedule.intervalMs > 0)) return 'no interval set';
    const next = schedule.nextRunAt === undefined ? '' : `, next ${timeText(schedule.nextRunAt, schedule.intervalMs % 60_000 ? 'medium' : 'short')}`;
    return `every ${formatEveryInterval(schedule.intervalMs)}${next}`;
  }
  const timeZone = schedule.timezone ?? defaultTimeZone;
  return timeZone ? `${schedule.cron} ${timeZone}` : schedule.cron;
}

/** A schedule that runs, has run or failed says so with a node of the fleet that has this before its id. */
export const SCHEDULE_NODE_PREFIX = 'svc_schedule_';

/** A run as `schedules.runs` gives it. */
export interface ListedScheduleRun {
  readonly id: string;
  readonly scheduleId: string;
  readonly ranAt: number;
  readonly status: string;
  /** Why it failed, was late or was left out, or on which machine it ran. */
  readonly note?: string | undefined;
}

const RUN_TEXTS: Readonly<Record<string, string>> = {
  dispatched: 'started',
  missed_catchup: 'started late',
  skipped_overlap: 'skipped',
  skipped: 'not run',
  error: 'failed',
};

export const scheduleRunText = (status: string): string => RUN_TEXTS[status] ?? status;
export const isFailedScheduleRun = ({ status }: ListedScheduleRun): boolean => status === 'error';

export const EVERY_UNITS = { minutes: 60_000, hours: 3_600_000, days: 86_400_000 } as const;
export type EveryUnit = keyof typeof EVERY_UNITS;
const MOST_DAYS_BETWEEN_RUNS = 366;

/** What a person has filled in for a new schedule. */
export interface ScheduleDraft {
  readonly name: string;
  readonly prompt: string;
  /** Missing: it runs in the project used last. */
  readonly projectId?: string | undefined;
  readonly when: 'once' | 'every' | 'cron';
  /** When it runs once, on the clock in `timeZone`, such as `2030-12-31 09:00`. */
  readonly onceAt: string;
  readonly everyCount: string;
  readonly everyUnit: EveryUnit;
  readonly cron: string;
  readonly timeZone: string;
}

export const EMPTY_SCHEDULE: ScheduleDraft = {
  name: '', prompt: '', when: 'once', onceAt: '', everyCount: '1', everyUnit: 'hours', cron: '0 9 * * *', timeZone: '',
};

export const CRON_HELP = 'Five parts: minute, hour, day of the month, month and weekday. 0 9 * * 1-5 is at 9 in the morning from Monday to Friday.';

function whenOf({ when, onceAt, everyCount, everyUnit, cron, timeZone }: ScheduleDraft, now: number): { readonly problem: string } | { readonly input: Record<string, unknown> } {
  if (when === 'every') {
    const count = Number(everyCount.trim());
    if (!/^\d+$/.test(everyCount.trim()) || count < 1) return { problem: `Write the number of ${everyUnit} as a whole number.` };
    const intervalMs = count * EVERY_UNITS[everyUnit];
    if (intervalMs > MOST_DAYS_BETWEEN_RUNS * EVERY_UNITS.days) return { problem: `No more than ${MOST_DAYS_BETWEEN_RUNS} days can be between two runs.` };
    return { input: { kind: 'every', intervalMs } };
  }
  if (!isTimeZone(timeZone.trim())) return { problem: 'Write the time zone like Europe/Berlin.' };
  if (when === 'cron') {
    if (cron.trim().split(/\s+/).length !== 5) return { problem: CRON_HELP };
    return { input: { kind: 'cron', cron: cron.trim() } };
  }
  const at = momentOfText(onceAt, timeZone.trim());
  if (Number.isNaN(at)) return { problem: 'Write the date and the time like 2030-12-31 09:00.' };
  if (at <= now) return { problem: 'This time has passed.' };
  return { input: { kind: 'at', runAt: at } };
}

/** What `schedules.create` is called with, or what is still missing or wrong. A time zone that is the user's own is left out, so that the schedule follows it when it changes. */
export function newScheduleOf(draft: ScheduleDraft, defaultTimeZone: string | undefined, now = Date.now()):
  { readonly problem: string; readonly input?: undefined } | { readonly input: Record<string, unknown>; readonly problem?: undefined } {
  const name = draft.name.trim();
  const prompt = draft.prompt.trim();
  if (!name) return { problem: 'It needs a name.' };
  if (!prompt) return { problem: 'Write what it does.' };
  const when = whenOf(draft, now);
  if ('problem' in when) return when;
  const timeZone = draft.timeZone.trim();
  return {
    input: {
      name,
      prompt,
      ...(draft.projectId ? { projectId: draft.projectId } : {}),
      ...when.input,
      ...(draft.when === 'cron' && timeZone !== defaultTimeZone ? { timezone: timeZone } : {}),
    },
  };
}
