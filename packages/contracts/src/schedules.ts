/** What every screen says about schedules and watchers, and what it asks for a new schedule. */
import { DATE_LANGUAGE } from './date-language.ts';
import type { ProgramSwitch } from './programs.ts';
import { computerTimeZone, isTimeZone, momentOfText } from './time-zone.ts';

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

/** From Monday on, as the numbers that a cron line has for them. */
export const WEEKDAYS: ReadonlyArray<{ readonly day: number; readonly name: string }> = [
  { day: 1, name: 'Monday' },
  { day: 2, name: 'Tuesday' },
  { day: 3, name: 'Wednesday' },
  { day: 4, name: 'Thursday' },
  { day: 5, name: 'Friday' },
  { day: 6, name: 'Saturday' },
  { day: 0, name: 'Sunday' },
];

const listed = (words: readonly string[]): string => new Intl.ListFormat('en').format(words);

/** Days of the week in words, such as `every day` or `Monday to Friday`. */
export function daysText(days: readonly number[]): string {
  const places = WEEKDAYS.flatMap(({ day }, place) => (days.includes(day) ? [place] : []));
  const names = places.map((place) => WEEKDAYS[place]!.name);
  if (places.length === WEEKDAYS.length) return 'every day';
  if (places.length === 1) return `every ${names[0]}`;
  const isInARow = places.at(-1)! - places[0]! === places.length - 1;
  return isInARow && places.length > 2 ? `${names[0]} to ${names.at(-1)}` : listed(names);
}

/** A clock time as the reader's country writes it. */
const hourText = (hour: number, minute: number): string => new Date(2000, 0, 1, hour, minute).toLocaleTimeString(DATE_LANGUAGE, { timeStyle: 'short' });

/** The numbers of a part of a cron line that is a list of them; none for any other part. */
function numbersIn(part: string, least: number, most: number): readonly number[] | undefined {
  const numbers = part.split(',').flatMap((piece) => {
    const [, from, to = from] = /^(\d{1,2})(?:-(\d{1,2}))?$/.exec(piece) ?? [];
    if (from === undefined) return [Number.NaN];
    return Array.from({ length: Math.max(1, Number(to) - Number(from) + 1) }, (_, step) => (Number(to) < Number(from) ? Number.NaN : Number(from) + step));
  });
  return numbers.every((number) => number >= least && number <= most) ? numbers : undefined;
}

const DAY_NAMES = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];

/** The usual cron lines in words. Any other line, which words would only make longer, has none. */
function cronText(cron: string): string | undefined {
  const parts = cron.trim().split(/\s+/);
  const [minutePart = '', hourPart = '', dayPart = '', monthPart = ''] = parts;
  if (parts.length !== 5 || monthPart !== '*') return undefined;
  const weekPart = parts[4]!.toUpperCase().replace(/-SUN\b/g, '-7').replace(/[A-Z]+/g, (name) => String(DAY_NAMES.indexOf(name)));
  const isDaily = dayPart === '*' && weekPart === '*';

  const [, minutes] = /^\*\/(\d+)$/.exec(minutePart) ?? [];
  if (minutes !== undefined) return isDaily && hourPart === '*' && Number(minutes) > 1 && Number(minutes) < 60 && 60 % Number(minutes) === 0 ? `every ${minutes} minutes` : undefined;
  if (minutePart === '*') return isDaily && hourPart === '*' ? 'every minute' : undefined;
  const [minute, ...otherMinutes] = numbersIn(minutePart, 0, 59) ?? [];
  if (minute === undefined || otherMinutes.length > 0) return undefined;

  const past = minute === 0 ? '' : `, at minute ${minute}`;
  if (hourPart === '*') return isDaily ? `every hour${past}` : undefined;
  const [, hours] = /^\*\/(\d+)$/.exec(hourPart) ?? [];
  if (hours !== undefined) return isDaily && Number(hours) > 1 && Number(hours) < 24 && 24 % Number(hours) === 0 ? `every ${hours} hours${past}` : undefined;
  const at = numbersIn(hourPart, 0, 23);
  if (!at) return undefined;
  const times = listed(at.map((hour) => hourText(hour, minute)));

  if (isDaily) return `every day at ${times}`;
  if (dayPart === '*') {
    const days = numbersIn(weekPart, 0, 7)?.map((day) => day % 7);
    return days && `${daysText(days)} at ${times}`;
  }
  const days = weekPart === '*' ? numbersIn(dayPart, 1, 31) : undefined;
  return days && `every month on day ${listed(days.map(String))} at ${times}`;
}

function intervalText(intervalMs: number): string {
  for (const [unit, ms] of Object.entries(EVERY_UNITS).toReversed()) {
    if (intervalMs % ms === 0) return intervalMs === ms ? unit.slice(0, -1) : `${intervalMs / ms} ${unit}`;
  }
  return formatEveryInterval(intervalMs);
}

/** When a schedule runs, in the time zone of whoever reads it. A cron line goes by its own, which is named when it is another one. */
export function scheduleTimeText(schedule: ListedSchedule, defaultTimeZone?: string): string {
  const timeText = (at: number, timeStyle: 'short' | 'medium' = 'short'): string => new Date(at).toLocaleString(DATE_LANGUAGE, { dateStyle: 'short', timeStyle });
  if (schedule.kind === 'at') {
    if (schedule.lastRunAt !== undefined) return `once, ran ${timeText(schedule.lastRunAt)}`;
    return schedule.runAt === undefined ? 'no time set' : `once, ${timeText(schedule.runAt)}${isScheduleOver(schedule) ? ', did not run' : ''}`;
  }
  if (schedule.kind === 'every') {
    if (schedule.intervalMs === undefined || !(schedule.intervalMs > 0)) return 'no interval set';
    const next = schedule.nextRunAt === undefined ? '' : `, next ${timeText(schedule.nextRunAt, schedule.intervalMs % 60_000 ? 'medium' : 'short')}`;
    return `every ${intervalText(schedule.intervalMs)}${next}`;
  }
  const timeZone = schedule.timezone ?? defaultTimeZone;
  const text = cronText(schedule.cron) ?? schedule.cron;
  return timeZone && timeZone !== computerTimeZone() ? `${text} (${timeZone})` : text;
}

/** A schedule that runs, has run or failed says so with a node of the fleet that has this before its id. */
export const SCHEDULE_NODE_PREFIX = 'svc_schedule_';

/** A run as `schedules.runs` gives it. */
export interface ListedScheduleRun {
  readonly id: string;
  readonly scheduleId: string;
  readonly ranAt: number;
  readonly status: string;
  /** When it should have started, if it was late. */
  readonly dueAt?: number | undefined;
  /** Why it failed, was late or was left out, or on which machine it ran. */
  readonly note?: string | undefined;
}

/** What the history says about a run besides its time and how it went. `timeText` writes a time as the reader is used to. */
export const scheduleRunNote = ({ dueAt, note }: Pick<ListedScheduleRun, 'dueAt' | 'note'>, timeText: (at: number) => string): string =>
  [dueAt === undefined ? undefined : `Its time was ${timeText(dueAt)}`, note].filter(Boolean).join('. ');

const RUN_TEXTS: Readonly<Record<string, string>> = {
  waiting: 'waiting',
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
  readonly when: 'once' | 'days' | 'every' | 'cron';
  /** When it runs once, on the clock in `timeZone`, such as `2030-12-31 09:00`. */
  readonly onceAt: string;
  /** The days of the week it runs on, as `WEEKDAYS` has them, and the time on them. */
  readonly days: readonly number[];
  readonly dayTime: string;
  readonly everyCount: string;
  readonly everyUnit: EveryUnit;
  readonly cron: string;
  readonly timeZone: string;
}

export const EMPTY_SCHEDULE: ScheduleDraft = {
  name: '', prompt: '', when: 'once', onceAt: '', days: WEEKDAYS.map(({ day }) => day), dayTime: '09:00', everyCount: '1', everyUnit: 'hours', cron: '0 9 * * *', timeZone: '',
};

export const CRON_HELP = 'Five parts: minute, hour, day of the month, month and weekday. 0 9 * * 1-5 is at 9 in the morning from Monday to Friday.';

function whenOf({ when, onceAt, days, dayTime, everyCount, everyUnit, cron, timeZone }: ScheduleDraft, now: number): { readonly problem: string } | { readonly input: Record<string, unknown> } {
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
  if (when === 'days') {
    const [, hour, minute] = /^(\d{1,2}):(\d{2})$/.exec(dayTime.trim()) ?? [];
    if (hour === undefined || Number(hour) > 23 || Number(minute) > 59) return { problem: 'Write the time like 09:00.' };
    if (days.length === 0) return { problem: 'Choose at least one day.' };
    const onDays = days.length === WEEKDAYS.length ? '*' : days.toSorted((a, b) => a - b).join();
    return { input: { kind: 'cron', cron: `${Number(minute)} ${Number(hour)} * * ${onDays}` } };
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
      ...((draft.when === 'days' || draft.when === 'cron') && timeZone !== defaultTimeZone ? { timezone: timeZone } : {}),
    },
  };
}
