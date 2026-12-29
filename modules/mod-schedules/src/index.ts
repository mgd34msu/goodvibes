import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  chatsOf,
  clockTime,
  computerTimeZone,
  defineModule,
  failureInWords,
  firstChars,
  formatEveryInterval,
  isScheduleOver,
  momentIn,
  momentOfText,
  projectAskedOrFrom,
  scheduleRunNote,
  scheduleRunText,
  SCHEDULES_AND_WATCHERS,
  StartedFromSchema,
  unrefTimer,
  userTimeZone,
  type GoodVibesModule,
  type ProjectResolver,
} from '@goodvibes/contracts';
import { onceAfterImport, runSchemaMigrations, RunPlaces, type LeavePlace, type RunGroup } from '@goodvibes/kernel';
import { MOD_SCHEDULES_MIGRATIONS } from './migrations.ts';
import { MOD_SCHEDULES_OWNED_TABLES, publishScheduleStatusEvent } from './events.ts';

export { formatEveryInterval };

export type ScheduleKind = 'cron' | 'at' | 'every';
export type ScheduleOverlapPolicy = 'skip' | 'queue' | 'allow';

export interface ScheduleRecord {
  readonly id: string;
  readonly projectId?: string | undefined;
  readonly name: string;
  readonly kind: ScheduleKind;
  readonly cron: string;
  readonly runAt?: number | undefined;
  readonly intervalMs?: number | undefined;
  readonly anchorAt?: number | undefined;
  readonly timezone?: string | undefined;
  readonly overlapPolicy: ScheduleOverlapPolicy;
  readonly prompt: string;
  readonly enabled: boolean;
  readonly lastRunAt?: number | undefined;
  readonly lastFiredUtcMs?: number | undefined;
  readonly lastFiredSlotKey?: string | undefined;
  readonly createdAt: number;
}

export interface CreateScheduleInput {
  readonly projectId?: string | undefined;
  readonly name: string;
  readonly kind?: ScheduleKind | undefined;
  readonly cron?: string | undefined;
  readonly runAt?: number | string | undefined;
  readonly intervalMs?: number | undefined;
  readonly interval?: string | undefined;
  readonly anchorAt?: number | undefined;
  readonly timezone?: string | undefined;
  readonly overlapPolicy?: ScheduleOverlapPolicy | undefined;
  readonly prompt: string;
  readonly enabled?: boolean | undefined;
}

export const MIN_EVERY_INTERVAL_MS = 1_000;
export const MIN_TICK_INTERVAL_MS = 1_000;
export const MAX_TICK_INTERVAL_MS = 30_000;
export const MAX_SCHEDULE_EPOCH_MS = 253_402_300_799_999; // 9999-12-31T23:59:59.999Z
export const MAX_EVERY_INTERVAL_MS = 366 * 86_400_000;
const EVERY_INTERVAL_PATTERN = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/;

/** Parse an interval string like `30s`, `5m`, `1h`, `1d`, or `1500ms` into positive milliseconds. */
export function parseEveryInterval(input: string): number {
  const match = input.trim().match(EVERY_INTERVAL_PATTERN);
  if (!match) {
    throw new Error(`Invalid interval: "${input}". Use values like 30s, 5m, 1h, or 1d.`);
  }
  const amount = Number.parseFloat(match[1]!);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error(`Invalid interval amount: "${input}"`);
  }
  switch (match[2]) {
    case 'ms':
      return amount;
    case 's':
      return amount * 1_000;
    case 'm':
      return amount * 60_000;
    case 'h':
      return amount * 3_600_000;
    case 'd':
      return amount * 86_400_000;
    default:
      throw new Error(`Unsupported interval unit: "${match[2]}"`);
  }
}

const MAX_TZ_FORMATTER_CACHE = 128;
const tzFormatterCache = new Map<string, Intl.DateTimeFormat>();

function getTzFormatter(timeZone: string): Intl.DateTimeFormat {
  const trimmed = timeZone.trim();
  const cached = tzFormatterCache.get(trimmed);
  if (cached) return cached;
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: trimmed,
    year: 'numeric',
    minute: 'numeric',
    hour: 'numeric',
    day: 'numeric',
    month: 'numeric',
    weekday: 'short',
    hourCycle: 'h23',
  });
  if (tzFormatterCache.size >= MAX_TZ_FORMATTER_CACHE) {
    tzFormatterCache.clear();
  }
  tzFormatterCache.set(trimmed, fmt);
  return fmt;
}

/** Validate an IANA timezone string via `Intl.DateTimeFormat`. */
export function isValidTimeZone(timeZone: string): boolean {
  const trimmed = timeZone.trim();
  if (!trimmed) return false;
  if (trimmed.toUpperCase() === 'UTC') return true;
  if (tzFormatterCache.has(trimmed)) return true;
  try {
    getTzFormatter(trimmed);
    return true;
  } catch {
    return false;
  }
}

export function validateTimeZone(timeZone: string): string {
  const trimmed = timeZone.trim();
  if (!isValidTimeZone(trimmed)) {
    throw new Error(`Invalid IANA timezone: "${timeZone}"`);
  }
  return trimmed;
}

/** Compute the first anchored interval occurrence strictly after `afterMs` (or `anchorAt` if still in the future). */
export function computeNextEveryRun(anchorAt: number, intervalMs: number, afterMs: number): number {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new Error('intervalMs must be a positive finite number');
  }
  if (anchorAt > afterMs) return anchorAt;
  const elapsed = Math.max(0, afterMs - anchorAt);
  const periodsElapsed = Math.floor(elapsed / intervalMs) + 1;
  return anchorAt + periodsElapsed * intervalMs;
}

/** The last time up to `nowMs` at which a one-time schedule or one with an interval had to run and has not since. */
function dueUpTo(s: ScheduleRecord, nowMs: number): number | undefined {
  if (s.kind === 'at') return s.runAt !== undefined && s.lastRunAt === undefined && s.runAt <= nowMs ? s.runAt : undefined;
  if (s.kind !== 'every' || s.intervalMs === undefined) return undefined;
  const anchor = s.anchorAt ?? s.createdAt;
  const nextMs = computeNextEveryRun(anchor, s.intervalMs, s.lastFiredUtcMs ?? s.lastRunAt ?? s.createdAt);
  return nextMs <= nowMs ? anchor + Math.floor((nowMs - anchor) / s.intervalMs) * s.intervalMs : undefined;
}

/** A moment as the clock in a time zone shows it, for the agent. */
function clockText(ms: number, timeZone: string): string {
  return computeCronSlotKey(new Date(ms), timeZone).replace(/@(.*)/, ' [$1]');
}

/** `userZone` is the time zone of a schedule that has none of its own. */
export function formatScheduleSpec(schedule: ScheduleRecord, userZone?: string): string {
  const zone = schedule.timezone ?? userZone;
  if (schedule.kind === 'at') {
    if (schedule.runAt === undefined) return 'at (unset)';
    const d = new Date(schedule.runAt);
    if (!Number.isFinite(d.getTime())) return `at ${String(schedule.runAt)}`;
    const past = schedule.lastRunAt !== undefined ? ', has run' : isScheduleOver(schedule) ? ', did not run' : '';
    return `at ${zone ? clockText(schedule.runAt, zone) : d.toISOString()}${past}`;
  }
  if (schedule.kind === 'every') {
    if (schedule.intervalMs === undefined) return 'every (unset)';
    return Number.isFinite(schedule.intervalMs) && schedule.intervalMs > 0
      ? `every ${formatEveryInterval(schedule.intervalMs)}`
      : `every ${String(schedule.intervalMs)}ms`;
  }
  return zone ? `${schedule.cron} [${zone}]` : schedule.cron;
}

/** The schedule with this id or name. */
function scheduleCalled(schedules: readonly ScheduleRecord[], asked: string, userZone: string): ScheduleRecord {
  const wanted = asked.trim();
  const byId = schedules.find(({ id }) => id === wanted);
  if (byId) return byId;
  const [found, ...others] = schedules.filter(({ name }) => name.trim().toLowerCase() === wanted.toLowerCase());
  if (!found) throw new Error(`There is no schedule "${wanted}".`);
  if (others.length > 0) {
    const all = [found, ...others].map((one) => `${one.id} (${one.enabled ? 'on' : 'off'}, ${formatScheduleSpec(one, userZone)})`);
    throw new Error(`More than one schedule is called "${found.name}". Name it by its id: ${all.join('; ')}.`);
  }
  return found;
}

type CronField =
  | { readonly type: 'any' }
  | { readonly type: 'list'; readonly values: ReadonlySet<number> };

export interface CronExpression {
  readonly source: string;
  readonly minute: CronField;
  readonly hour: CronField;
  readonly dayOfMonth: CronField;
  readonly month: CronField;
  readonly dayOfWeek: CronField;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const SCAN_LIMIT_MS = 8 * 366 * DAY_MS;
const MAX_CRON_EXPRESSION_LENGTH = 256;
const MAX_CRON_LIST_PARTS = 64;
const MAX_CACHED_CRON_EXPRESSIONS = 512;
const PARSED_CRON_CACHE = new Map<string, CronExpression>();
const MONTH_LENGTHS = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;
const MONTH_NAMES = ['', 'January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'] as const;
const WEEKDAYS: Readonly<Record<string, number>> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

const MONTH_ALIASES: Readonly<Record<string, string>> = {
  JAN: '1', FEB: '2', MAR: '3', APR: '4', MAY: '5', JUN: '6',
  JUL: '7', AUG: '8', SEP: '9', OCT: '10', NOV: '11', DEC: '12',
};
const DOW_ALIASES: Readonly<Record<string, string>> = {
  SUN: '0', MON: '1', TUE: '2', WED: '3', THU: '4', FRI: '5', SAT: '6',
};

function normalizeCronField(field: string, fieldIndex: number): string {
  const upper = field.trim().toUpperCase();
  if (fieldIndex === 3) {
    return upper.replace(/\b(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\b/g, (m) => MONTH_ALIASES[m] ?? m);
  }
  if (fieldIndex === 4) {
    // Allow weekday ranges ending in Sunday (e.g. FRI-SUN, MON-SUN, 5-SUN) by mapping upper-bound SUN -> 7 before standalone SUN -> 0
    const withUpperSun = upper.replace(/\b(MON|TUE|WED|THU|FRI|SAT|[1-6])-SUN\b/g, '$1-7');
    return withUpperSun.replace(/\b(SUN|MON|TUE|WED|THU|FRI|SAT)\b/g, (m) => DOW_ALIASES[m] ?? m);
  }
  return upper;
}

function intInRange(raw: string | undefined, min: number, max: number, token: string): number {
  const value = /^\d+$/.test(raw ?? '') ? Number(raw) : Number.NaN;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`Invalid cron value "${token}": use whole numbers from ${min} to ${max}.`);
  }
  return value;
}

function parseRange(part: string, min: number, max: number): { readonly from: number; readonly to: number } {
  const [fromRaw, toRaw, extra] = part.split('-');
  if (extra !== undefined) throw new Error(`Invalid cron range "${part}".`);
  const from = intInRange(fromRaw, min, max, part);
  const to = toRaw === undefined ? from : intInRange(toRaw, min, max, part);
  if (from > to) throw new Error(`Invalid cron range "${part}": ${from} is after ${to}.`);
  return { from, to };
}

function parseCronField(token: string, min: number, max: number): CronField {
  if (token === '*') return { type: 'any' };
  const values = new Set<number>();
  const parts = token.split(',');
  if (parts.length === 0) throw new Error(`Empty cron field "${token}".`);
  if (parts.length > MAX_CRON_LIST_PARTS) {
    throw new Error(`Cron field exceeds maximum list items (${MAX_CRON_LIST_PARTS}).`);
  }
  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) throw new Error(`Empty cron list item in "${token}".`);
    if (part === '*') {
      for (let v = min; v <= max; v += 1) values.add(v);
      continue;
    }
    const [base, stepRaw, extra] = part.split('/');
    if (extra !== undefined) throw new Error(`Invalid cron step "${part}".`);
    let step = 1;
    if (stepRaw !== undefined) {
      step = /^\d+$/.test(stepRaw) ? Number(stepRaw) : 0;
      if (!Number.isInteger(step) || step < 1 || step > max - min + 1) {
        throw new Error(`Invalid cron step "${part}": step must be between 1 and ${max - min + 1}.`);
      }
    }
    // `*/n` and `a/n` run to `max`; `a-b/n` stops at `b`.
    const range = base === '*'
      ? { from: min, to: max }
      : stepRaw !== undefined && !base?.includes('-')
        ? { from: intInRange(base, min, max, part), to: max }
        : parseRange(base ?? '', min, max);
    for (let value = range.from; value <= range.to; value += step) values.add(value);
  }
  return { type: 'list', values };
}

function fieldMatches(field: CronField, value: number): boolean {
  return field.type === 'any' || field.values.has(value);
}

/** Day-of-week accepts 7 for Sunday (POSIX); store it as 0 so matching compares one number. */
function normalizeDayOfWeek(field: CronField): CronField {
  if (field.type === 'any' || !field.values.has(7)) return field;
  const values = new Set(field.values);
  values.delete(7);
  values.add(0);
  return { type: 'list', values };
}

/**
 * Refuse expressions whose day-of-month exists in none of its months (e.g. `0 0 31 2 *`).
 */
function assertDayOfMonthReachable(expression: CronExpression): void {
  if (expression.dayOfMonth.type === 'any' || expression.dayOfWeek.type !== 'any') return;
  let firstDay = 31;
  for (let day = 1; day <= 31; day += 1) {
    if (fieldMatches(expression.dayOfMonth, day)) { firstDay = day; break; }
  }
  const months: string[] = [];
  for (let month = 1; month <= 12; month += 1) {
    if (!fieldMatches(expression.month, month)) continue;
    if (firstDay <= MONTH_LENGTHS[month]!) return;
    months.push(MONTH_NAMES[month]!);
  }
  throw new Error(`Cron expression "${expression.source}" never fires: day ${firstDay} does not occur in ${months.join(', ')}.`);
}

/** Parse a five-field cron expression, supporting named months/weekdays, stepped ranges, `FRI-SUN`, and calendar reachability. */
export function parseCron(source: string): CronExpression {
  const trimmed = source.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_CRON_EXPRESSION_LENGTH) {
    throw new Error(`Cron expression must be between 1 and ${MAX_CRON_EXPRESSION_LENGTH} characters.`);
  }
  const rawParts = trimmed.split(/\s+/);
  if (rawParts.length !== 5) {
    throw new Error(`Cron expression "${source}" must have 5 fields: minute hour day-of-month month day-of-week.`);
  }
  const parts = rawParts.map((f, i) => normalizeCronField(f, i));
  const expression: CronExpression = {
    source,
    minute: parseCronField(parts[0]!, 0, 59),
    hour: parseCronField(parts[1]!, 0, 23),
    dayOfMonth: parseCronField(parts[2]!, 1, 31),
    month: parseCronField(parts[3]!, 1, 12),
    dayOfWeek: normalizeDayOfWeek(parseCronField(parts[4]!, 0, 7)),
  };
  assertDayOfMonthReachable(expression);
  return expression;
}

function parseCronCached(source: string): CronExpression {
  const key = source.trim();
  const cached = PARSED_CRON_CACHE.get(key);
  if (cached) return cached;
  const parsed = parseCron(key);
  if (PARSED_CRON_CACHE.size >= MAX_CACHED_CRON_EXPRESSIONS) {
    const oldestKey = PARSED_CRON_CACHE.keys().next().value;
    if (oldestKey !== undefined) PARSED_CRON_CACHE.delete(oldestKey);
  }
  PARSED_CRON_CACHE.set(key, parsed);
  return parsed;
}

/** Validate a standard 5-field cron expression (`min hour dom mon dow`) including named months/weekdays, stepped ranges & calendar reachability. */
export function isValidCron(expr: string): boolean {
  try {
    parseCron(expr);
    return true;
  } catch {
    return false;
  }
}

function getDatePartsInTz(
  date: Date,
  timeZone?: string,
): { year: number; min: number; hour: number; dom: number; mon: number; dow: number } {
  const trimmed = timeZone?.trim();
  if (!trimmed || trimmed.toUpperCase() === 'UTC') {
    return {
      year: date.getUTCFullYear(),
      min: date.getUTCMinutes(),
      hour: date.getUTCHours(),
      dom: date.getUTCDate(),
      mon: date.getUTCMonth() + 1,
      dow: date.getUTCDay(),
    };
  }
  const fmt = getTzFormatter(trimmed);
  const map = new Map(fmt.formatToParts(date).map((p) => [p.type, p.value]));
  return {
    year: Number.parseInt(map.get('year') ?? String(date.getUTCFullYear()), 10) || date.getUTCFullYear(),
    min: Number.parseInt(map.get('minute') ?? '0', 10) || 0,
    hour: (Number.parseInt(map.get('hour') ?? '0', 10) || 0) % 24,
    dom: Number.parseInt(map.get('day') ?? '1', 10) || 1,
    mon: Number.parseInt(map.get('month') ?? '1', 10) || 1,
    dow: WEEKDAYS[map.get('weekday') ?? 'Sun'] ?? 0,
  };
}

/**
 * Compute a DST-safe local wall-clock cron slot key (`YYYY-MM-DDTHH:MM@TZ`).
 * During a DST fall-back clock repeat (e.g. `01:30 EDT` followed by `01:30 EST` one hour later),
 * both UTC instants produce the exact same local slot key so the cron job fires once, not twice.
 */
export function computeCronSlotKey(date: Date, timeZone?: string): string {
  const trimmed = timeZone?.trim();
  const safeTz = trimmed && trimmed.toUpperCase() !== 'UTC' && isValidTimeZone(trimmed)
    ? trimmed
    : undefined;
  const p = getDatePartsInTz(date, safeTz);
  const pad2 = (n: number): string => String(n).padStart(2, '0');
  const pad4 = (n: number): string => String(n).padStart(4, '0');
  return `${pad4(p.year)}-${pad2(p.mon)}-${pad2(p.dom)}T${pad2(p.hour)}:${pad2(p.min)}@${safeTz ?? 'UTC'}`;
}

function splitCronSlotKey(slotKey: string): { readonly localIso: string; readonly tz: string } | null {
  const atIdx = slotKey.lastIndexOf('@');
  if (atIdx <= 0) return null;
  return { localIso: slotKey.slice(0, atIdx), tz: slotKey.slice(atIdx + 1) };
}

/**
 * Returns true if `candidateSlotKey` has already been covered by `lastSlotKey` in the same timezone.
 * Comparing the ISO-formatted local wall-clock timestamp (`YYYY-MM-DDTHH:MM`) prevents duplicate
 * firing across DST fall-back repeated hours even when >=2 matching slots occur in that hour
 * (e.g. `0,30 1 * * *`: after `01:00 EDT` and `01:30 EDT`, both `01:00 EST` and `01:30 EST` are `<= 01:30`).
 */
function isCronSlotAlreadyCovered(candidateSlotKey: string, lastSlotKey: string | undefined): boolean {
  if (!lastSlotKey) return false;
  if (candidateSlotKey === lastSlotKey) return true;
  const cand = splitCronSlotKey(candidateSlotKey);
  const prev = splitCronSlotKey(lastSlotKey);
  if (!cand || !prev) return false;
  return cand.tz === prev.tz && cand.localIso <= prev.localIso;
}

function laterSlotKey(a: string | null | undefined, b: string | null | undefined): string | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return isCronSlotAlreadyCovered(b, a) ? a : b;
}

function dayMatches(expression: CronExpression, dom: number, dow: number): boolean {
  const domIsAny = expression.dayOfMonth.type === 'any';
  const dowIsAny = expression.dayOfWeek.type === 'any';
  if (domIsAny && dowIsAny) return true;
  if (domIsAny) return fieldMatches(expression.dayOfWeek, dow);
  if (dowIsAny) return fieldMatches(expression.dayOfMonth, dom);
  // POSIX: when both DOM and DOW are restricted, matching EITHER one fires.
  return fieldMatches(expression.dayOfMonth, dom) || fieldMatches(expression.dayOfWeek, dow);
}

function cronMatchesParsed(parsed: CronExpression, date: Date, timeZone?: string): boolean {
  const p = getDatePartsInTz(date, timeZone);
  return (
    fieldMatches(parsed.minute, p.min)
    && fieldMatches(parsed.hour, p.hour)
    && fieldMatches(parsed.month, p.mon)
    && dayMatches(parsed, p.dom, p.dow)
  );
}

/** Closer together than any two changes of a clock that both count. */
const CLOCK_CHANGE_STEP_MS = 20 * DAY_MS;

/**
 * The first minute after the clock went forward over a time of the schedule, later than `fromMs` and up to `untilMs`.
 * The schedule runs then, as cron does it. One that runs at least once an hour has its next time soon enough.
 */
function runAfterSkippedTime(cron: CronExpression, fromMs: number, untilMs: number, timeZone: string): number | undefined {
  if (longestPauseMs(cron) <= HOUR_MS) return undefined;
  const aheadOfUtc = (at: number): number => clockTime(at, timeZone) - at;
  let start = Math.floor(fromMs / MINUTE_MS) * MINUTE_MS;
  let aheadAtStart = aheadOfUtc(start);
  while (start < untilMs) {
    const end = Math.min(start + CLOCK_CHANGE_STEP_MS, untilMs);
    const aheadAtEnd = aheadOfUtc(end);
    if (aheadAtEnd > aheadAtStart) {
      let before = start;
      let after = end;
      while (after - before > MINUTE_MS) {
        const middle = Math.floor((before + after) / 2 / MINUTE_MS) * MINUTE_MS;
        if (aheadOfUtc(middle) === aheadAtStart) before = middle;
        else after = middle;
      }
      const shownAfter = clockTime(after, timeZone);
      for (let skipped = clockTime(before, timeZone) + MINUTE_MS; skipped < shownAfter; skipped += MINUTE_MS) {
        if (cronMatchesParsed(cron, new Date(skipped))) return after;
      }
    }
    start = end;
    aheadAtStart = aheadAtEnd;
  }
  return undefined;
}

export function cronMatchesDate(expr: string, date: Date, timeZone?: string): boolean {
  if (Number.isNaN(date.getTime())) return false;
  let parsed: CronExpression;
  try {
    parsed = parseCronCached(expr);
  } catch {
    return false;
  }
  if (cronMatchesParsed(parsed, date, timeZone)) return true;
  const minute = Math.floor(date.getTime() / MINUTE_MS) * MINUTE_MS;
  return timeZone !== undefined && runAfterSkippedTime(parsed, minute - MINUTE_MS, minute, timeZone) !== undefined;
}

/**
 * First minute strictly after `fromMs` that matches `expression`, in `timeZone` (default UTC). A time that the clock
 * skips when it goes forward comes right after the change.
 */
export function computeNextCronRun(expression: string | CronExpression, fromMs: number, timeZone?: string): number {
  const cron = typeof expression === 'string' ? parseCronCached(expression) : expression;
  const normalizedTz = timeZone !== undefined && timeZone.trim().toUpperCase() !== 'UTC'
    ? validateTimeZone(timeZone)
    : undefined;
  let cur = Math.floor(fromMs / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
  const limit = cur + SCAN_LIMIT_MS;
  while (cur < limit) {
    const p = getDatePartsInTz(new Date(cur), normalizedTz);
    const toNextHour = normalizedTz !== undefined
      ? (15 - (p.min % 15)) * MINUTE_MS
      : (60 - p.min) * MINUTE_MS;
    const toLateInDay = Math.max(0, 21 - p.hour) * HOUR_MS + toNextHour;
    if (!fieldMatches(cron.month, p.mon)) {
      cur += Math.max(0, 26 - p.dom) * DAY_MS + toLateInDay;
      continue;
    }
    if (!dayMatches(cron, p.dom, p.dow)) {
      cur += toLateInDay;
      continue;
    }
    if (!fieldMatches(cron.hour, p.hour)) {
      cur += toNextHour;
      continue;
    }
    if (!fieldMatches(cron.minute, p.min)) {
      let next = p.min + 1;
      while (next < 60 && !fieldMatches(cron.minute, next)) next += 1;
      cur += (next - p.min) * MINUTE_MS;
      continue;
    }
    return (normalizedTz !== undefined ? runAfterSkippedTime(cron, fromMs, cur, normalizedTz) : undefined) ?? cur;
  }
  throw new Error(`Cron expression "${cron.source}" has no matching time in the next eight years.`);
}

/** The longest time between two runs on days on which a cron schedule runs. */
function longestPauseMs(cron: CronExpression): number {
  const valuesOf = (field: CronField, count: number): readonly number[] => (
    field.type === 'any' ? Array.from({ length: count }, (_, i) => i) : [...field.values].sort((a, b) => a - b)
  );
  const longestStep = (values: readonly number[]): number => values.reduce((most, value, i) => Math.max(most, value - (values[i - 1] ?? value)), 0);
  const minutes = valuesOf(cron.minute, 60);
  const hours = valuesOf(cron.hour, 24);
  const hoursApart = Math.max(longestStep(hours), hours[0]! + 24 - hours.at(-1)!);
  return Math.max(longestStep(minutes), hoursApart * 60 - (minutes.at(-1)! - minutes[0]!)) * MINUTE_MS;
}

/**
 * The slot key of the last run, said on the clock of another time zone. A daily 09:00 that ran at 09:00 on the old
 * clock has run for that day, whenever 09:00 comes on the new one. Of a schedule whose runs come faster than the two
 * clocks are apart that would leave out hours, so there only a time too close to the last run is taken as run.
 */
function carrySlotKeyOver(cron: CronExpression, slotKey: string, timeZone: string): string {
  const last = splitCronSlotKey(slotKey);
  if (!last || !isValidTimeZone(last.tz)) return computeCronSlotKey(new Date(0), timeZone);
  const clock = Date.parse(`${last.localIso}Z`);
  const lastMs = momentIn(last.tz, clock);
  const pauseMs = longestPauseMs(cron);
  const runsAllTheTime = pauseMs <= Math.abs(clockTime(lastMs, timeZone) - clock)
    && computeNextCronRun(cron, lastMs - pauseMs, timeZone) <= lastMs;
  return runsAllTheTime
    ? computeCronSlotKey(new Date(Math.max(lastMs, lastMs + pauseMs / 2 - MINUTE_MS)), timeZone)
    : `${last.localIso}@${timeZone}`;
}

/** Compute the next scheduled execution timestamp strictly after `fromMs` for any schedule kind. */
export function computeNextScheduleRun(
  schedule: ScheduleRecord,
  fromMs = Date.now(),
  fallbackTimeZone?: string,
): number | undefined {
  switch (schedule.kind) {
    case 'at':
      if (schedule.runAt === undefined || schedule.lastRunAt !== undefined) return undefined;
      return schedule.runAt > fromMs ? schedule.runAt : undefined;
    case 'every':
      if (schedule.intervalMs === undefined) return undefined;
      return computeNextEveryRun(schedule.anchorAt ?? schedule.createdAt, schedule.intervalMs, fromMs);
    case 'cron':
      return computeNextCronRun(schedule.cron, fromMs, schedule.timezone ?? fallbackTimeZone);
  }
}

/**
 * Compute dynamic ticker delay clamped to `[MIN_TICK_INTERVAL_MS, maxDelayMs]` (default `[1_000ms, 30_000ms]`)
 * based on the earliest next due schedule so sub-30s `every` intervals fire accurately.
 */
export function computeNextTickDelayMs(
  schedules: readonly ScheduleRecord[],
  nowMs: number,
  fallbackTimeZone?: string,
  maxDelayMs = MAX_TICK_INTERVAL_MS,
): number {
  const upperBound = Math.max(MIN_TICK_INTERVAL_MS, Math.min(MAX_TICK_INTERVAL_MS, Math.floor(maxDelayMs)));
  let earliestNextMs = Number.POSITIVE_INFINITY;
  for (const s of schedules) {
    if (!s.enabled) continue;
    let nextMs: number | undefined;
    try {
      if (s.kind === 'at') {
        if (s.runAt !== undefined && s.lastRunAt === undefined) {
          nextMs = s.runAt;
        }
      } else if (s.kind === 'every') {
        if (s.intervalMs !== undefined) {
          const anchor = s.anchorAt ?? s.createdAt;
          const afterMs = s.lastFiredUtcMs ?? s.lastRunAt ?? s.createdAt;
          nextMs = computeNextEveryRun(anchor, s.intervalMs, afterMs);
        }
      } else {
        const tz = s.timezone ?? fallbackTimeZone;
        const safeTz = tz && isValidTimeZone(tz) ? tz : undefined;
        nextMs = computeNextCronRun(s.cron, nowMs, safeTz);
      }
    } catch {
      continue;
    }
    if (nextMs !== undefined && Number.isFinite(nextMs) && nextMs < earliestNextMs) {
      earliestNextMs = nextMs;
    }
  }
  if (!Number.isFinite(earliestNextMs)) return upperBound;
  const delta = Math.ceil(earliestNextMs - nowMs);
  return Math.max(MIN_TICK_INTERVAL_MS, Math.min(upperBound, delta));
}

export type ScheduleRunStatus = 'waiting' | 'dispatched' | 'missed_catchup' | 'skipped_overlap' | 'skipped' | 'error';

export interface ScheduleRunRecord {
  readonly id: string;
  readonly scheduleId: string;
  /** While it waits, when it was due. */
  readonly ranAt: number;
  readonly status: ScheduleRunStatus;
  readonly dueAt?: number | undefined;
  readonly note?: string | undefined;
}

/** A time of a schedule that came and at which it did not run. */
export interface MissedRun {
  readonly schedule: ScheduleRecord;
  readonly dueAt: number;
  /** The same on the clock, of a cron schedule. */
  readonly slotKey?: string | undefined;
}

interface RawScheduleRow {
  readonly id: string;
  readonly project_id: string | null;
  readonly name: string;
  readonly kind: string | null;
  readonly cron: string;
  readonly run_at: number | null;
  readonly interval_ms: number | null;
  readonly anchor_at: number | null;
  readonly timezone: string | null;
  readonly overlap_policy: string | null;
  readonly prompt: string;
  readonly enabled: number;
  readonly last_run_at: number | null;
  readonly last_fired_utc_ms: number | null;
  readonly last_fired_slot_key: string | null;
  readonly created_at: number;
}

interface RawRunRow {
  readonly id: string;
  readonly schedule_id: string;
  readonly ran_at: number;
  readonly status: string;
  readonly note: string | null;
  readonly due_at: number | null;
}

function parseOverlapPolicy(raw: string | null | undefined): ScheduleOverlapPolicy {
  if (raw === 'queue' || raw === 'allow') return raw;
  return 'skip';
}

function rowToScheduleRecord(r: RawScheduleRow): ScheduleRecord {
  const kind: ScheduleKind = r.kind === 'at' || r.kind === 'every' ? r.kind : 'cron';
  return {
    id: r.id,
    ...(r.project_id !== null && r.project_id !== '' ? { projectId: r.project_id } : {}),
    name: r.name,
    kind,
    cron: r.cron,
    ...(r.run_at !== null ? { runAt: r.run_at } : {}),
    ...(r.interval_ms !== null ? { intervalMs: r.interval_ms } : {}),
    ...(r.anchor_at !== null ? { anchorAt: r.anchor_at } : {}),
    ...(r.timezone !== null && r.timezone !== '' ? { timezone: r.timezone } : {}),
    overlapPolicy: parseOverlapPolicy(r.overlap_policy),
    prompt: r.prompt,
    enabled: r.enabled === 1,
    ...(r.last_run_at !== null ? { lastRunAt: r.last_run_at } : {}),
    ...(r.last_fired_utc_ms !== null ? { lastFiredUtcMs: r.last_fired_utc_ms } : {}),
    ...(r.last_fired_slot_key !== null && r.last_fired_slot_key !== '' ? { lastFiredSlotKey: r.last_fired_slot_key } : {}),
    createdAt: r.created_at,
  };
}

/** A date and time without an offset are those on the clock in `timeZone`. */
function parseRunAtMs(raw: number | string | undefined, timeZone: string): number {
  if (raw === undefined) {
    throw new Error('One-shot schedule ("at") requires runAt');
  }
  const rawMs = typeof raw === 'number' ? raw : momentOfText(raw, timeZone);
  const ms = Math.floor(rawMs);
  if (
    !Number.isFinite(rawMs)
    || !Number.isSafeInteger(ms)
    || ms <= 0
    || rawMs > MAX_SCHEDULE_EPOCH_MS
    || ms > MAX_SCHEDULE_EPOCH_MS
  ) {
    throw new Error(`runAt must be a positive safe epoch timestamp <= ${MAX_SCHEDULE_EPOCH_MS} or valid ISO date string`);
  }
  return ms;
}

function parseIntervalMsInput(intervalMs: number | undefined, interval: string | undefined): number {
  let resolved: number | undefined;
  if (interval !== undefined) {
    const parsed = parseEveryInterval(interval);
    if (!Number.isSafeInteger(parsed)) {
      throw new Error(`Interval "${interval}" must resolve to a safe whole number of milliseconds`);
    }
    resolved = parsed;
  }
  if (intervalMs !== undefined) {
    if (!Number.isSafeInteger(intervalMs)) {
      throw new Error('intervalMs must be a positive safe integer');
    }
    if (resolved !== undefined && resolved !== intervalMs) {
      throw new Error(`Conflicting interval ("${interval}" = ${resolved}ms) and intervalMs (${intervalMs}ms)`);
    }
    resolved = intervalMs;
  }
  if (resolved === undefined) {
    throw new Error('Interval schedule ("every") requires intervalMs or interval (e.g. "30s", "5m", "1h")');
  }
  if (!Number.isSafeInteger(resolved) || resolved < MIN_EVERY_INTERVAL_MS || resolved > MAX_EVERY_INTERVAL_MS) {
    throw new Error(`intervalMs must be between ${MIN_EVERY_INTERVAL_MS}ms and ${MAX_EVERY_INTERVAL_MS}ms`);
  }
  return resolved;
}

/**
 * The minute a cron schedule ran for last. Until it runs for the first time, its slot key only names the clock it goes
 * by: "@Europe/Berlin".
 */
function lastSlotKeyOf(s: ScheduleRecord, timeZone: string | undefined): string | undefined {
  if (s.lastFiredSlotKey && splitCronSlotKey(s.lastFiredSlotKey)) return s.lastFiredSlotKey;
  const lastUtcMs = s.lastFiredUtcMs ?? s.lastRunAt;
  return lastUtcMs === undefined ? undefined : computeCronSlotKey(new Date(lastUtcMs), timeZone);
}

/** Of each schedule. */
const MAX_RETAINED_SCHEDULE_RUNS = 2_000;
const MAX_SCHEDULE_RUNS_PER_CALL = 1_000;
/** Runs the agent gets at a time. */
const AGENT_RUNS = 20;

export class ScheduleStore {
  constructor(private readonly db: Database) {
    runSchemaMigrations(this.db, 'mod-schedules', MOD_SCHEDULES_MIGRATIONS, {
      allowBaselineChecksumAdoption: true,
    });
  }

  /** `userZone` is the time zone of a schedule that has none of its own. */
  create(input: CreateScheduleInput, userZone = computerTimeZone()): ScheduleRecord {
    const name = input.name.trim();
    const prompt = input.prompt.trim();
    if (!name || !prompt) throw new Error('Schedule name and prompt cannot be empty');

    const projectId = input.projectId?.trim() || undefined;
    const kind: ScheduleKind = input.kind ?? 'cron';
    const overlapPolicy: ScheduleOverlapPolicy = parseOverlapPolicy(input.overlapPolicy);
    const timezone = input.timezone !== undefined ? validateTimeZone(input.timezone) : undefined;
    const id = `sched_${randomUUID().slice(0, 10)}`;
    const enabled = input.enabled ?? true;
    const createdAt = Date.now();

    let cron = '';
    let runAt: number | undefined;
    let intervalMs: number | undefined;
    let anchorAt: number | undefined;

    if (kind === 'cron') {
      const expr = input.cron?.trim() ?? '';
      if (!expr || !isValidCron(expr)) {
        throw new Error(`Invalid 5-field cron expression: "${input.cron ?? ''}"`);
      }
      cron = expr;
    } else if (kind === 'at') {
      runAt = parseRunAtMs(input.runAt, timezone ?? userZone);
    } else if (kind === 'every') {
      intervalMs = parseIntervalMsInput(input.intervalMs, input.interval);
      if (input.anchorAt !== undefined) {
        const floored = Math.floor(input.anchorAt);
        if (
          !Number.isFinite(input.anchorAt)
          || !Number.isSafeInteger(floored)
          || floored <= 0
          || input.anchorAt > MAX_SCHEDULE_EPOCH_MS
          || floored > MAX_SCHEDULE_EPOCH_MS
        ) {
          throw new Error(`anchorAt must be a positive safe epoch timestamp <= ${MAX_SCHEDULE_EPOCH_MS}`);
        }
        anchorAt = floored;
      } else {
        anchorAt = createdAt;
      }
    } else {
      throw new Error(`Unsupported schedule kind: ${String(kind)}`);
    }

    // Nothing else says which clock it goes by until its first run.
    const lastFiredSlotKey = kind === 'cron' && timezone === undefined ? `@${userZone}` : undefined;
    this.db.query(`
      INSERT INTO mod_schedules
      (id, project_id, name, kind, cron, run_at, interval_ms, anchor_at, timezone, overlap_policy, prompt, enabled, last_fired_slot_key, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      projectId ?? null,
      name,
      kind,
      cron,
      runAt ?? null,
      intervalMs ?? null,
      anchorAt ?? null,
      timezone ?? null,
      overlapPolicy,
      prompt,
      enabled ? 1 : 0,
      lastFiredSlotKey ?? null,
      createdAt,
    );

    return {
      id,
      ...(projectId !== undefined ? { projectId } : {}),
      name,
      kind,
      cron,
      ...(runAt !== undefined ? { runAt } : {}),
      ...(intervalMs !== undefined ? { intervalMs } : {}),
      ...(anchorAt !== undefined ? { anchorAt } : {}),
      ...(timezone !== undefined ? { timezone } : {}),
      overlapPolicy,
      prompt,
      enabled,
      ...(lastFiredSlotKey !== undefined ? { lastFiredSlotKey } : {}),
      createdAt,
    };
  }

  get(id: string): ScheduleRecord | undefined {
    const row = this.db.query<RawScheduleRow, [string]>('SELECT * FROM mod_schedules WHERE id = ?').get(id);
    return row ? rowToScheduleRecord(row) : undefined;
  }

  list(): ScheduleRecord[] {
    return this.db.query<RawScheduleRow, []>(
      'SELECT * FROM mod_schedules ORDER BY created_at DESC, rowid DESC',
    ).all().map((row) => rowToScheduleRecord(row));
  }

  /** A schedule that is turned on goes on with its next time. What came while it was off is left out. */
  setEnabled(id: string, enabled: boolean, now = new Date(), fallbackTimeZone?: string): boolean {
    return this.db.transaction(() => {
      const schedule = this.get(id);
      if (!schedule) return false;
      if (schedule.enabled === enabled) return true;
      if (enabled) {
        if (schedule.kind === 'at' && schedule.lastRunAt !== undefined) {
          throw new Error(`"${schedule.name}" was to run once and has run. Create a new schedule to run it again.`);
        }
        if (schedule.kind === 'at' && schedule.runAt !== undefined && schedule.runAt <= now.getTime()) {
          throw new Error(`"${schedule.name}" was to run once and its time is over. Create a new schedule with a new time.`);
        }
        this.leaveOutUntil(schedule, now, fallbackTimeZone);
      }
      return this.db.query('UPDATE mod_schedules SET enabled = ? WHERE id = ?').run(enabled ? 1 : 0, id).changes > 0;
    }).immediate();
  }

  delete(id: string): boolean {
    return this.db.transaction(() => {
      this.db.query('DELETE FROM mod_schedule_runs WHERE schedule_id = ?').run(id);
      return this.db.query('DELETE FROM mod_schedules WHERE id = ?').run(id).changes > 0;
    })();
  }

  findDue(now = new Date(), fallbackTimeZone?: string): ScheduleRecord[] {
    const nowMs = now.getTime();
    if (Number.isNaN(nowMs)) {
      throw new Error('Invalid date provided to schedules.due');
    }
    const minuteBucket = Math.floor(nowMs / 60_000);
    return this.list().filter((s) => {
      if (!s.enabled) return false;
      if (s.kind !== 'cron') return dueUpTo(s, nowMs) !== undefined;
      const lastUtcMs = s.lastFiredUtcMs ?? s.lastRunAt;
      if (lastUtcMs !== undefined && Math.floor(lastUtcMs / 60_000) >= minuteBucket) return false;
      const tz = s.timezone ?? fallbackTimeZone;
      const safeTz = tz && isValidTimeZone(tz) ? tz : undefined;
      if (!cronMatchesDate(s.cron, now, safeTz)) return false;
      const slotKey = computeCronSlotKey(now, safeTz);
      if (isCronSlotAlreadyCovered(slotKey, lastSlotKeyOf(s, safeTz))) {
        return false;
      }
      return true;
    });
  }

  /** The schedules whose time came before `now` without a run since, each once, with the last of its times. */
  findMissed(now = new Date(), fallbackTimeZone?: string): readonly MissedRun[] {
    const nowMs = now.getTime();
    if (Number.isNaN(nowMs)) {
      throw new Error('Invalid date provided to schedules.findMissed');
    }
    return this.list().flatMap((schedule): readonly MissedRun[] => {
      if (!schedule.enabled) return [];
      if (schedule.kind === 'cron') return this.missedCronRun(schedule, 0, nowMs, fallbackTimeZone);
      const dueAt = dueUpTo(schedule, nowMs - 1);
      return dueAt === undefined ? [] : [{ schedule, dueAt }];
    });
  }

  private missedCronRun(schedule: ScheduleRecord, fromMs: number, untilMs: number, fallbackTimeZone?: string): readonly MissedRun[] {
    const latest = this.latestMissedCronSlot(schedule, fromMs, untilMs, fallbackTimeZone);
    return latest ? [{ schedule, ...latest }] : [];
  }

  /** The last time of a cron schedule from `fromMs` until before `untilMs` at which it has not run. */
  private latestMissedCronSlot(
    s: ScheduleRecord, fromMs: number, untilMs: number, fallbackTimeZone?: string,
  ): Pick<MissedRun, 'dueAt' | 'slotKey'> & { readonly slotKey: string } | undefined {
    const tz = s.timezone ?? fallbackTimeZone;
    const safeTz = tz && isValidTimeZone(tz) ? tz : undefined;
    let parsedCron: CronExpression;
    try {
      parsedCron = parseCronCached(s.cron);
    } catch {
      return undefined;
    }
    const lastUtcMs = s.lastFiredUtcMs ?? s.lastRunAt;
    const lastSlotKey = lastSlotKeyOf(s, safeTz);
    const priorMs = Math.max(s.createdAt, lastUtcMs ?? s.createdAt);
    const firstAfterPrior = Math.floor(priorMs / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
    const start = Math.max(firstAfterPrior, Math.ceil(fromMs / MINUTE_MS) * MINUTE_MS);
    const next = (afterMs: number): number => {
      try {
        return computeNextCronRun(parsedCron, afterMs, safeTz);
      } catch {
        return Number.POSITIVE_INFINITY;
      }
    };
    if (next(start - 1) >= untilMs) return undefined;
    // From the end backwards, so that a schedule of every minute is not gone through for weeks.
    for (let backMs = HOUR_MS; ; backMs *= 8) {
      const windowStart = Math.max(start, untilMs - backMs);
      let latest: { readonly slotKey: string; readonly dueAt: number } | undefined;
      for (let t = next(windowStart - 1); t < untilMs; t = next(t)) {
        const slotKey = computeCronSlotKey(new Date(t), safeTz);
        if (isCronSlotAlreadyCovered(slotKey, lastSlotKey)) continue;
        if (!latest || !isCronSlotAlreadyCovered(slotKey, latest.slotKey)) latest = { slotKey, dueAt: t };
      }
      if (latest !== undefined || windowStart <= start) return latest;
    }
  }

  /**
   * Cron schedules whose time came in a minute after the one of `lastLookMs` and before the one of `now`,
   * so in a minute at which nobody looked. Each is named once, however many of its times passed.
   */
  findPassedOver(lastLookMs: number, now: Date, fallbackTimeZone?: string): readonly MissedRun[] {
    const fromMs = Math.floor(lastLookMs / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
    const untilMs = Math.floor(now.getTime() / MINUTE_MS) * MINUTE_MS;
    if (!(fromMs < untilMs)) return [];
    return this.list().flatMap((schedule) => (
      schedule.enabled && schedule.kind === 'cron' ? this.missedCronRun(schedule, fromMs, untilMs, fallbackTimeZone) : []
    ));
  }

  /**
   * Schedules that versions up to 4.4.0 made and never ran don't say which clock they went by. It was the one of the
   * profile (`profileZone`), and UTC as long as the profile gave none. Asked at the start of the module, before the first
   * look for times that came: from then on a later change of the profile is one.
   */
  settleClocks(profileZone: string | undefined): void {
    this.db.query(`
      UPDATE mod_schedules SET last_fired_slot_key = '@' || ?
      WHERE kind = 'cron' AND COALESCE(timezone, '') = '' AND COALESCE(last_fired_slot_key, '') = ''
    `).run(profileZone && isValidTimeZone(profileZone) ? profileZone.trim() : 'UTC');
  }

  /**
   * A cron schedule without a time zone of its own goes by the user's. Where that is no longer the one of its last run,
   * this carries the last run over, so that no time comes a second time. It gives those whose next time was still to
   * come on the old clock and has passed on the new one: they have to run now.
   */
  followTimeZone(userZone: string, now: Date): readonly MissedRun[] {
    const timeZone = splitCronSlotKey(computeCronSlotKey(now, userZone))!.tz;
    const untilMs = Math.floor(now.getTime() / MINUTE_MS) * MINUTE_MS;
    const skipped: MissedRun[] = [];
    const ofAnotherZone = this.db.query<RawScheduleRow, [string]>(`
      SELECT * FROM mod_schedules
      WHERE kind = 'cron' AND COALESCE(timezone, '') = ''
        AND last_fired_slot_key <> '' AND substr(last_fired_slot_key, instr(last_fired_slot_key, '@') + 1) <> ?
    `).all(timeZone).map(rowToScheduleRecord);
    for (const schedule of ofAnotherZone) {
      const key = schedule.lastFiredSlotKey ?? '';
      const namedZone = key.slice(key.lastIndexOf('@') + 1);
      const formerZone = isValidTimeZone(namedZone) ? namedZone : 'UTC';
      // One that has not run yet counts as run up to when it was made.
      const lastSlotKey = lastSlotKeyOf(schedule, formerZone) ?? computeCronSlotKey(new Date(schedule.createdAt - MINUTE_MS), formerZone);
      let lastFiredSlotKey: string;
      try {
        lastFiredSlotKey = carrySlotKeyOver(parseCronCached(schedule.cron), lastSlotKey, timeZone);
      } catch {
        continue; // Its cron line cannot be read, so it does not run either.
      }
      const apartMs = Math.abs(clockTime(untilMs, timeZone) - clockTime(untilMs, formerZone));
      // The new clock may have passed a time before the schedule was made or ran last. Only its clock time counts here.
      const byClock = { ...schedule, lastFiredSlotKey, createdAt: 0, lastFiredUtcMs: undefined, lastRunAt: undefined };
      const latest = schedule.enabled && apartMs > 0
        ? this.latestMissedCronSlot(byClock, untilMs - apartMs, untilMs, timeZone)
        : undefined;
      if (latest) skipped.push({ schedule, ...latest });
      else this.db.query('UPDATE mod_schedules SET last_fired_slot_key = ? WHERE id = ?').run(lastFiredSlotKey, schedule.id);
    }
    return skipped;
  }

  /**
   * Leaves out every time that came until `now`, and each schedule goes on with its next one.
   * A one-time schedule has none, so it is disabled, and the history says why it did not run.
   */
  passOver(now: Date, fallbackTimeZone?: string, note = 'Not run: schedules were turned off then'): void {
    const nowMs = now.getTime();
    this.db.transaction(() => {
      if (fallbackTimeZone) this.followTimeZone(fallbackTimeZone, now);
      for (const s of this.list()) {
        if (!s.enabled) continue;
        if (s.kind === 'at') {
          if (s.runAt === undefined || s.lastRunAt !== undefined || s.runAt > nowMs) continue;
          this.db.query('UPDATE mod_schedules SET enabled = 0 WHERE id = ?').run(s.id);
          // Where it waited for a free place then, the history says so already.
          const isTold = this.db.query("SELECT 1 FROM mod_schedule_runs WHERE schedule_id = ? AND status = 'skipped' AND COALESCE(due_at, ran_at) >= ?").get(s.id, s.runAt);
          if (!isTold) this.addRun(s.id, nowMs, 'skipped', note, s.runAt);
          continue;
        }
        this.leaveOutUntil(s, now, fallbackTimeZone);
      }
    }).immediate();
  }

  /** The next time of a schedule that repeats is the first one after `now`. */
  private leaveOutUntil(s: ScheduleRecord, now: Date, fallbackTimeZone: string | undefined): void {
    const nowMs = now.getTime();
    if (s.kind === 'at' || (s.lastFiredUtcMs ?? s.lastRunAt ?? s.createdAt) >= nowMs) return;
    const tz = s.timezone ?? fallbackTimeZone;
    const slotKey = s.kind === 'cron'
      ? laterSlotKey(s.lastFiredSlotKey, computeCronSlotKey(now, tz && isValidTimeZone(tz) ? tz : undefined))
      : null;
    this.db.query(
      'UPDATE mod_schedules SET last_fired_utc_ms = ?, last_fired_slot_key = COALESCE(?, last_fired_slot_key) WHERE id = ?',
    ).run(nowMs, slotKey, s.id);
  }

  /** In a home that came here in a backup: what came due before that may have run since where it comes from. */
  passOverThoseOfBackup(fallbackTimeZone?: string): void {
    onceAfterImport(this.db, 'schedules', ({ at }) => {
      const note = 'Not run: its time was before the backup came here, and it may have run since';
      const until = new Date(at);
      this.leaveOutWaiting(note);
      for (const { schedule, dueAt } of this.findMissed(until, fallbackTimeZone)) {
        if (schedule.kind !== 'at') this.addRun(schedule.id, at, 'skipped', note, dueAt);
      }
      this.passOver(until, fallbackTimeZone, note);
    });
  }

  private addRun(scheduleId: string, ranAt: number, status: ScheduleRunStatus, note?: string, dueAt?: number): string {
    const runId = `srun_${randomUUID().slice(0, 10)}`;
    this.db.query('INSERT INTO mod_schedule_runs (id, schedule_id, ran_at, status, note, due_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(runId, scheduleId, ranAt, status, note ?? null, dueAt ?? null);
    // Counted for each schedule, so that one that runs every minute does not push out the runs of the others
    this.db.query(`
      DELETE FROM mod_schedule_runs
      WHERE id IN (SELECT id FROM mod_schedule_runs WHERE schedule_id = ? ORDER BY ran_at DESC, rowid DESC LIMIT -1 OFFSET ?) AND status <> 'waiting'
    `).run(scheduleId, MAX_RETAINED_SCHEDULE_RUNS);
    return runId;
  }

  /**
   * Atomically record a schedule dispatch in a single transaction, auto-disabling one-shot (`at`) schedules,
   * and return the persisted run record (or `null` if the schedule does not exist). A one-time schedule stays on while
   * its run waits.
   */
  markRunRecord(
    id: string,
    at = Date.now(),
    status: ScheduleRunStatus = 'dispatched',
    note?: string,
    fallbackTimeZone?: string,
    overrideSlotKey?: string,
    dueAt?: number,
  ): ScheduleRunRecord | null {
    if (!Number.isFinite(at) || at <= 0 || at > MAX_SCHEDULE_EPOCH_MS || Number.isNaN(new Date(at).getTime())) {
      throw new Error(`Invalid schedule run timestamp: ${String(at)}`);
    }
    const runTx = this.db.transaction((): ScheduleRunRecord | null => {
      const row = this.db.query<{ kind: string; timezone: string | null; last_fired_slot_key: string | null }, [string]>(
        'SELECT kind, timezone, last_fired_slot_key FROM mod_schedules WHERE id = ?',
      ).get(id);
      if (!row) return null;
      let slotKey: string | null = null;
      if (row.kind === 'cron') {
        const candidateSlotKey = computeCronSlotKey(new Date(at), row.timezone ?? fallbackTimeZone);
        slotKey = laterSlotKey(row.last_fired_slot_key, candidateSlotKey);
        if (overrideSlotKey) {
          slotKey = laterSlotKey(slotKey, overrideSlotKey);
        }
      }
      if (row.kind === 'at') {
        if (status !== 'waiting') this.endOneTime(id, at);
      } else {
        this.db.query(
          'UPDATE mod_schedules SET last_run_at = ?, last_fired_utc_ms = ?, last_fired_slot_key = COALESCE(?, last_fired_slot_key) WHERE id = ?',
        ).run(at, at, slotKey, id);
      }
      return {
        id: this.addRun(id, at, status, note, dueAt),
        scheduleId: id,
        ranAt: at,
        status,
        ...(dueAt !== undefined ? { dueAt } : {}),
        ...(note !== undefined ? { note } : {}),
      };
    });
    return runTx.immediate();
  }

  private endOneTime(id: string, ranAt: number): void {
    this.db.query("UPDATE mod_schedules SET last_run_at = ?, last_fired_utc_ms = ?, enabled = 0 WHERE id = ? AND kind = 'at'").run(ranAt, ranAt, id);
  }

  /** A run that waited starts now. */
  beginWaiting({ id, scheduleId }: Pick<ScheduleRunRecord, 'id' | 'scheduleId'>, at: number, note: string): void {
    this.db.transaction(() => {
      this.db.query("UPDATE mod_schedule_runs SET status = 'missed_catchup', note = ?, due_at = COALESCE(due_at, ran_at), ran_at = ? WHERE id = ?")
        .run(note, at, id);
      this.endOneTime(scheduleId, at);
    }).immediate();
  }

  /** A run that was to start waits again, for the next start of GoodVibes. */
  putOff({ id, scheduleId }: Pick<ScheduleRunRecord, 'id' | 'scheduleId'>): void {
    this.db.transaction(() => {
      const isThere = this.db.query("UPDATE mod_schedule_runs SET status = 'waiting', due_at = COALESCE(due_at, ran_at) WHERE id = ?").run(id).changes > 0;
      if (isThere) this.db.query("UPDATE mod_schedules SET last_run_at = NULL, last_fired_utc_ms = NULL, enabled = 1 WHERE id = ? AND kind = 'at'").run(scheduleId);
    }).immediate();
  }

  /** Those that wait don't run any more. The answer has when the last one of each schedule was due. */
  leaveOutWaiting(note: string): ReadonlyMap<string, number> {
    const waiting = this.db.query<{ schedule_id: string; due: number }, []>(
      "SELECT schedule_id, MAX(COALESCE(due_at, ran_at)) AS due FROM mod_schedule_runs WHERE status = 'waiting' GROUP BY schedule_id",
    ).all();
    if (waiting.length > 0) this.db.query("UPDATE mod_schedule_runs SET status = 'skipped', note = ? WHERE status = 'waiting'").run(note);
    return new Map(waiting.map(({ schedule_id: id, due }) => [id, due]));
  }

  markRun(
    id: string,
    at = Date.now(),
    status: ScheduleRunStatus = 'dispatched',
    note?: string,
    fallbackTimeZone?: string,
  ): boolean {
    return this.markRunRecord(id, at, status, note, fallbackTimeZone) !== null;
  }

  /** Update status/note on an existing run record WITHOUT mutating `mod_schedules.last_run_at`. */
  updateRunStatus(runId: string, status: ScheduleRunStatus, note?: string): boolean {
    return this.db.query('UPDATE mod_schedule_runs SET status = ?, note = ? WHERE id = ?')
      .run(status, note ?? null, runId).changes > 0;
  }

  addRunNote(runId: string, note: string): void {
    this.db.query("UPDATE mod_schedule_runs SET note = CASE WHEN note IS NULL THEN ?1 ELSE note || '. ' || ?1 END WHERE id = ?2").run(note, runId);
  }

  countRuns(scheduleId?: string): number {
    const row = scheduleId
      ? this.db.query<{ count: number }, [string]>('SELECT COUNT(*) AS count FROM mod_schedule_runs WHERE schedule_id = ?').get(scheduleId)
      : this.db.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM mod_schedule_runs').get();
    return row?.count ?? 0;
  }

  listRuns(scheduleId?: string, limit = 50, offset = 0): ScheduleRunRecord[] {
    const clamped = Math.max(1, Math.min(MAX_SCHEDULE_RUNS_PER_CALL, limit));
    const rows = scheduleId
      ? this.db.query<RawRunRow, [string, number, number]>(
          'SELECT * FROM mod_schedule_runs WHERE schedule_id = ? ORDER BY ran_at DESC, rowid DESC LIMIT ? OFFSET ?',
        ).all(scheduleId, clamped, offset)
      : this.db.query<RawRunRow, [number, number]>(
          'SELECT * FROM mod_schedule_runs ORDER BY ran_at DESC, rowid DESC LIMIT ? OFFSET ?',
        ).all(clamped, offset);
    return rows.map((r) => ({
      id: r.id,
      scheduleId: r.schedule_id,
      ranAt: r.ran_at,
      status: r.status as ScheduleRunStatus,
      ...(r.due_at !== null ? { dueAt: r.due_at } : {}),
      ...(r.note ? { note: failureInWords(r.note) } : {}),
    }));
  }
}

export interface ScheduleRunContext {
  readonly runId: string;
  readonly signal: AbortSignal;
  /** Adds something to what the history says about the run. */
  readonly addNote: (note: string) => void;
  /** To be called when its chat is there. When GoodVibes ends before that, the run starts after the next start. */
  readonly hasBegun: () => void;
}

const DEFAULT_MAX_CONCURRENT_RUNS = 16;
const MAX_CONCURRENT_RUNS_LIMIT = 64;
const DEFAULT_MAX_CONCURRENT_PER_SCHEDULE = 8;

export interface ScheduleTickerOptions {
  readonly onDue: (schedule: ScheduleRecord, ctx?: ScheduleRunContext) => Promise<void> | void;
  readonly getTimeZone?: (() => string | undefined) | undefined;
  /** The switch for all schedules. While it is off none starts, and those that run go on to their end. */
  readonly isOn?: (() => boolean) | undefined;
  /** GoodVibes ends: what is due or waits now runs after the next start. */
  readonly isEnding?: (() => boolean) | undefined;
  /** A run of it began to wait or no longer waits, and it did not start. */
  readonly onWaitingChanged?: ((schedule: ScheduleRecord, isRunning: boolean) => void) | undefined;
  readonly maxTickIntervalMs?: number | undefined;
  readonly maxConcurrentRuns?: number | undefined;
  readonly maxConcurrentPerSchedule?: number | undefined;
  readonly now?: (() => Date) | undefined;
  readonly setTimeoutFn?: ((fn: () => void, ms: number) => ReturnType<typeof setTimeout>) | undefined;
  readonly clearTimeoutFn?: ((handle: ReturnType<typeof setTimeout>) => void) | undefined;
}

/** Why a run begins now, and when it should have if it is late. */
export interface ScheduleStart {
  readonly status?: ScheduleRunStatus | undefined;
  readonly note?: string | undefined;
  /** The clock time it runs for, when that has passed. */
  readonly slotKey?: string | undefined;
  readonly dueAt?: number | undefined;
}

const WAITS_FOR_ITS_OWN = 'Waits for a run before it to end';
const TURNED_OFF_MEANWHILE = 'Not run: schedules were turned off before its turn came';
const TURNED_OFF_ITSELF = 'Not run: the schedule was turned off before its turn came';
const ENDED_MEANWHILE = 'Not run: GoodVibes ended before its turn came';
const ENDED_WHILE_IT_WAITED = 'GoodVibes ended while it waited';

/**
 * Dynamic, overlap-aware background scheduler:
 * - Dynamically computes the next wake delay clamped to `[1_000ms, 30_000ms]` from earliest next due schedule.
 * - Enforces per-schedule `overlapPolicy` (`'skip' | 'queue' | 'allow'`): a schedule runs until the Promise returned
 *   by `onDue` settles.
 * - A run for which there is no place, of all schedules or of its own, waits for one. After a restart it is caught up.
 */
export class ScheduleTicker {
  private readonly activeRunControllers = new Set<AbortController>();
  private readonly maxConcurrentRuns: number;
  private readonly maxConcurrentPerSchedule: number;
  private places: RunPlaces;
  /** The runs that wait, by their id. */
  private readonly waiting = new Map<string, { readonly schedule: ScheduleRecord; readonly leaveLine: () => void }>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private nextDelayMs: number | null = null;
  private started = false;
  private generation = 0;
  private lastLookMs = 0;
  /** The switch was off when it was last looked at. */
  private wasOff = false;

  constructor(
    private readonly store: ScheduleStore,
    private readonly options: ScheduleTickerOptions,
  ) {
    const rawGlobal = options.maxConcurrentRuns ?? DEFAULT_MAX_CONCURRENT_RUNS;
    this.maxConcurrentRuns = Math.max(
      1,
      Math.min(MAX_CONCURRENT_RUNS_LIMIT, Math.floor(Number.isFinite(rawGlobal) ? rawGlobal : DEFAULT_MAX_CONCURRENT_RUNS)),
    );
    const rawPerSchedule = options.maxConcurrentPerSchedule ?? DEFAULT_MAX_CONCURRENT_PER_SCHEDULE;
    this.maxConcurrentPerSchedule = Math.max(
      1,
      Math.min(this.maxConcurrentRuns, Math.floor(Number.isFinite(rawPerSchedule) ? rawPerSchedule : DEFAULT_MAX_CONCURRENT_PER_SCHEDULE)),
    );
    this.places = new RunPlaces(this.maxConcurrentRuns);
  }

  private get waitsForAll(): string {
    return `Waits for a free place: ${this.maxConcurrentRuns} runs of schedules are going, which is as many as can run at once`;
  }

  private currentNow(): Date {
    return this.options.now ? this.options.now() : new Date();
  }

  getRunningScheduleIds(): readonly string[] {
    return this.places.runningGroups;
  }

  isScheduleRunning(scheduleId: string): boolean {
    return this.places.running(scheduleId) > 0;
  }

  getActiveRunCount(scheduleId: string): number {
    return this.places.running(scheduleId);
  }

  private waitingRunOf(scheduleId: string): string | undefined {
    for (const [runId, { schedule }] of this.waiting) if (schedule.id === scheduleId) return runId;
    return undefined;
  }

  /** Takes the runs that `isOver` names out of the line. */
  private leaveOutWaiting(note: string, isOver: (schedule: ScheduleRecord) => boolean = () => true): void {
    for (const [runId, { schedule, leaveLine }] of [...this.waiting]) {
      if (!isOver(schedule)) continue;
      this.waiting.delete(runId);
      leaveLine();
      this.store.updateRunStatus(runId, 'skipped', note);
      this.options.onWaitingChanged?.(schedule, this.isScheduleRunning(schedule.id));
    }
  }

  getNextDelayMs(): number | null {
    return this.nextDelayMs;
  }

  /** Whether schedules may start. What came due while they could not is left out, not made up for. */
  private maySchedulesStart(): boolean {
    if (this.options.isOn?.() === false) {
      this.wasOff = true;
      this.leaveOutWaiting(TURNED_OFF_MEANWHILE);
      return false;
    }
    if (this.wasOff) {
      const now = this.currentNow();
      this.store.passOver(now, this.options.getTimeZone?.());
      this.lastLookMs = now.getTime();
      this.wasOff = false;
    }
    return true;
  }

  /** To be called when the switch was changed. */
  followSwitch(): void {
    if (!this.started) return;
    try {
      this.maySchedulesStart();
    } finally {
      this.reschedule();
    }
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      if (this.options.clearTimeoutFn) {
        this.options.clearTimeoutFn(this.timer);
      } else {
        clearTimeout(this.timer);
      }
      this.timer = null;
    }
    this.nextDelayMs = null;
  }

  private scheduleNextWake(gen: number): void {
    if (!this.started || gen !== this.generation) return;
    this.clearTimer();
    let delayMs: number;
    try {
      const schedules = this.wasOff ? [] : this.store.list().filter((s) => s.kind !== 'at' || this.waitingRunOf(s.id) === undefined);
      delayMs = computeNextTickDelayMs(
        schedules,
        this.currentNow().getTime(),
        this.options.getTimeZone?.(),
        this.options.maxTickIntervalMs ?? MAX_TICK_INTERVAL_MS,
      );
    } catch (err) {
      if (err instanceof Error && /database.*closed|closed database/i.test(err.message)) {
        return;
      }
      const maxInterval = this.options.maxTickIntervalMs ?? MAX_TICK_INTERVAL_MS;
      delayMs = Math.max(MIN_TICK_INTERVAL_MS, Math.min(5_000, maxInterval));
    }
    this.nextDelayMs = delayMs;
    const cb = (): void => {
      if (!this.started || gen !== this.generation) return;
      this.timer = null;
      this.nextDelayMs = null;
      try {
        this.tickOnce();
      } catch {
        // Isolate transient errors (e.g. SQLITE_BUSY) so background ticker never permanently halts
      } finally {
        this.scheduleNextWake(gen);
      }
    };
    const handle = this.options.setTimeoutFn
      ? this.options.setTimeoutFn(cb, delayMs)
      : setTimeout(cb, delayMs);
    unrefTimer(handle);
    this.timer = handle;
  }

  dispatchScheduled(sched: ScheduleRecord, atMs: number, { status = 'dispatched', note, slotKey, dueAt }: ScheduleStart = {}): void {
    if (!this.started) return;
    const gen = this.generation;
    const tz = this.options.getTimeZone?.();
    const running = this.places.running(sched.id);
    const isOneWaiting = this.waitingRunOf(sched.id) !== undefined;
    // A one-time schedule stays due until it starts.
    if (isOneWaiting && sched.kind === 'at') return;
    const mayOverlap = sched.overlapPolicy === 'allow';
    const whyLeftOut = mayOverlap ? undefined
      : isOneWaiting ? 'Another run of it was already waiting'
      : running > 0 && sched.overlapPolicy === 'skip' ? 'The run before it was still going'
      : undefined;
    if (whyLeftOut !== undefined) {
      this.store.markRunRecord(sched.id, atMs, 'skipped_overlap', whyLeftOut, tz, slotKey, dueAt);
      return;
    }

    const group: RunGroup = { name: sched.id, most: mayOverlap ? this.maxConcurrentPerSchedule : 1 };
    const waitsFor = running >= group.most ? WAITS_FOR_ITS_OWN : this.places.mustWait() ? this.waitsForAll : undefined;
    const run = this.store.markRunRecord(sched.id, atMs, waitsFor === undefined ? status : 'waiting', waitsFor ?? note, tz, slotKey, dueAt);
    if (!run) return;
    const leaveLine = this.places.enter((leave) => {
      const begun = waitsFor === undefined ? sched : this.beginWaiting(run, note);
      if (begun) this.executeRun(begun, run, gen, leave);
      else leave();
    }, group);
    if (waitsFor === undefined) return;
    this.waiting.set(run.id, { schedule: sched, leaveLine });
    this.options.onWaitingChanged?.(sched, running > 0);
  }

  private get isEnding(): boolean {
    return this.options.isEnding?.() === true;
  }

  /** The schedule as it is when the turn of its run comes, unless it no longer runs. */
  private beginWaiting(run: ScheduleRunRecord, note: string | undefined): ScheduleRecord | undefined {
    this.waiting.delete(run.id);
    if (this.isEnding) return undefined;
    try {
      const schedule = this.store.get(run.scheduleId);
      if (schedule?.enabled) {
        this.store.beginWaiting(run, this.currentNow().getTime(), note ?? 'Waited for other runs to end');
        return schedule;
      }
      this.store.updateRunStatus(run.id, 'skipped', TURNED_OFF_ITSELF);
    } catch {
      // The database is closed, because GoodVibes ends. The run is caught up after the next start.
    }
    return undefined;
  }

  private executeRun(sched: ScheduleRecord, run: ScheduleRunRecord, gen: number, leave: LeavePlace): void {
    const runId = run.id;
    const controller = new AbortController();
    this.activeRunControllers.add(controller);
    let isBegun = false;
    void Promise.resolve()
      .then(async () => {
        if (!this.started || gen !== this.generation) return;
        await this.options.onDue(sched, {
          runId,
          signal: controller.signal,
          addNote: (note) => this.store.addRunNote(runId, note),
          hasBegun: () => { isBegun = true; },
        });
      })
      .catch((err: unknown) => {
        if (!this.started || gen !== this.generation) return;
        try {
          this.store.updateRunStatus(runId, 'error', err instanceof Error ? err.message : String(err));
        } catch {
          // Ignore if DB closed during shutdown
        }
      })
      .finally(() => {
        this.activeRunControllers.delete(controller);
        if (!isBegun && (gen !== this.generation || this.isEnding)) {
          try {
            if (this.isEnding) this.store.putOff(run);
            else this.store.updateRunStatus(runId, 'skipped', TURNED_OFF_MEANWHILE);
          } catch {
            // Ignore if DB closed during shutdown
          }
        }
        leave();
        if (gen !== this.generation || !this.places.mustWait()) return;
        const next = this.waitingRunOf(sched.id);
        if (next === undefined) return;
        try {
          this.store.updateRunStatus(next, 'waiting', this.waitsForAll);
        } catch {
          // Ignore if DB closed during shutdown
        }
      });
  }

  private runSkippedByZoneChange(now: Date, timeZone: string | undefined): void {
    if (!timeZone) return;
    for (const { schedule, dueAt, slotKey } of this.store.followTimeZone(timeZone, now)) {
      this.dispatchScheduled(schedule, now.getTime(), { status: 'missed_catchup', note: 'The time zone it goes by changed', dueAt, slotKey });
    }
  }

  tickOnce(): void {
    if (!this.started || this.isEnding || !this.maySchedulesStart()) return;
    const now = this.currentNow();
    const nowMs = now.getTime();
    const tz = this.options.getTimeZone?.();
    this.runSkippedByZoneChange(now, tz);
    if (!this.started) return;
    const due = this.store.findDue(now, tz);
    const dueIds = new Set(due.map((s) => s.id));
    // Nobody looks while the computer sleeps. What came due then runs now, once.
    const passedOver = new Map(this.store.findPassedOver(this.lastLookMs, now, tz).map((missed) => [missed.schedule.id, missed]));
    const whyOf = (schedule: ScheduleRecord): ScheduleStart => {
      const missed = passedOver.get(schedule.id);
      if (schedule.kind === 'cron' && dueIds.has(schedule.id)) return { slotKey: missed?.slotKey };
      const dueAt = missed?.dueAt ?? dueUpTo(schedule, nowMs);
      const isLate = dueAt !== undefined && dueAt > this.lastLookMs && nowMs - dueAt >= MINUTE_MS;
      return isLate ? { status: 'missed_catchup', note: 'The computer was asleep then', dueAt, slotKey: missed?.slotKey } : {};
    };
    let isAllDispatched = true;
    for (const sched of [...due, ...[...passedOver.values()].map((p) => p.schedule).filter((s) => !dueIds.has(s.id))]) {
      if (!this.started) return;
      try {
        this.dispatchScheduled(sched, nowMs, whyOf(sched));
      } catch (err) {
        if (err instanceof Error && /database.*closed|closed database/i.test(err.message)) {
          throw err;
        }
        // Isolate per-schedule transient errors so remaining due schedules still dispatch
        isAllDispatched = false;
      }
    }
    if (isAllDispatched) this.lastLookMs = nowMs;
  }

  /**
   * What came due since the last run, however long ago, runs now, once. When the user had turned schedules off in the
   * meantime (`wasTurnedOff`), it is left out.
   */
  start({ wasTurnedOff = false }: { readonly wasTurnedOff?: boolean | undefined } = {}): void {
    this.stop();
    this.started = true;
    this.generation += 1;
    this.lastLookMs = this.currentNow().getTime();
    if (wasTurnedOff) this.wasOff = true;
    const gen = this.generation;
    let dbClosed = false;
    try {
      // Before what came due since is left out, so that the history says it only once.
      if (wasTurnedOff) this.store.leaveOutWaiting(TURNED_OFF_MEANWHILE);
      if (this.maySchedulesStart()) {
        const startupTz = this.options.getTimeZone?.();
        const startupNow = this.currentNow();
        try {
          this.store.passOverThoseOfBackup(startupTz);
          const waited = this.store.leaveOutWaiting(ENDED_MEANWHILE);
          this.runSkippedByZoneChange(startupNow, startupTz);
          const missed = this.store.findMissed(startupNow, startupTz);
          const toCatchUp: Array<readonly [ScheduleRecord, ScheduleStart]> = missed.map(({ schedule, dueAt, slotKey }) => [
            schedule,
            // One for a single time that waited is still open, so it is found here too.
            { status: 'missed_catchup', note: (waited.get(schedule.id) ?? 0) >= dueAt ? ENDED_WHILE_IT_WAITED : 'GoodVibes was not running then', dueAt, slotKey },
          ]);
          const missedIds = new Set(missed.map(({ schedule }) => schedule.id));
          for (const [scheduleId, dueAt] of waited) {
            const schedule = missedIds.has(scheduleId) ? undefined : this.store.get(scheduleId);
            if (schedule?.enabled) toCatchUp.push([schedule, { status: 'missed_catchup', note: ENDED_WHILE_IT_WAITED, dueAt }]);
          }
          for (const [schedule, start] of toCatchUp) {
            if (!this.started || gen !== this.generation) return;
            try {
              this.dispatchScheduled(schedule, startupNow.getTime(), start);
            } catch (err) {
              if (err instanceof Error && /database.*closed|closed database/i.test(err.message)) {
                dbClosed = true;
                break;
              }
              // Isolate per-schedule transient dispatch error so remaining catchups and wake timer proceed
            }
          }
        } catch (err) {
          if (err instanceof Error && /database.*closed|closed database/i.test(err.message)) {
            dbClosed = true;
          }
          // Isolate transient DB errors (e.g. SQLITE_BUSY) during startup catchup so wake timer still arms
        }
      } else {
        try {
          this.store.leaveOutWaiting(TURNED_OFF_MEANWHILE);
        } catch {
          // Isolate transient DB errors, so that the wake timer still arms
        }
      }
    } finally {
      if (dbClosed) {
        if (gen === this.generation) {
          this.started = false;
          this.clearTimer();
        }
      } else if (this.started && gen === this.generation) {
        this.scheduleNextWake(gen);
      }
    }
  }

  /** To be called when a schedule was made, turned on or off, or deleted. */
  reschedule(): void {
    if (!this.started) return;
    this.leaveOutWaiting(TURNED_OFF_ITSELF, ({ id }) => !this.store.get(id)?.enabled);
    this.scheduleNextWake(this.generation);
  }

  stop(): void {
    this.started = false;
    this.generation += 1;
    this.clearTimer();
    // In the history they go on waiting, and the next start catches them up.
    for (const { leaveLine } of this.waiting.values()) leaveLine();
    this.waiting.clear();
    this.places = new RunPlaces(this.maxConcurrentRuns);
    for (const ctrl of [...this.activeRunControllers]) {
      try { ctrl.abort(); } catch { /* ignore */ }
    }
    this.activeRunControllers.clear();
  }
}

const createScheduleInputSchema = z.object({
  projectId: z.string().trim().min(1).optional(),
  name: z.string().trim().min(1),
  kind: z.enum(['cron', 'at', 'every']).optional(),
  cron: z.string().trim().min(1).optional(),
  runAt: z.union([z.number().finite().min(1).max(MAX_SCHEDULE_EPOCH_MS), z.string().trim().min(1)]).optional(),
  intervalMs: z.number().int().min(MIN_EVERY_INTERVAL_MS).max(MAX_EVERY_INTERVAL_MS).optional(),
  interval: z.string().trim().min(1).optional(),
  anchorAt: z.number().finite().min(1).max(MAX_SCHEDULE_EPOCH_MS).optional(),
  timezone: z.string().trim().min(1).optional(),
  overlapPolicy: z.enum(['skip', 'queue', 'allow']).optional(),
  prompt: z.string().trim().min(1),
  enabled: z.boolean().optional(),
}).superRefine((val, ctx) => {
  const kind = val.kind ?? 'cron';
  if (val.timezone !== undefined && !isValidTimeZone(val.timezone)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['timezone'],
      message: `Invalid IANA timezone: "${val.timezone}"`,
    });
  }
  if (kind === 'cron') {
    if (!val.cron) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['cron'],
        message: 'cron expression is required when kind is "cron"',
      });
    } else {
      try {
        parseCron(val.cron);
      } catch (err) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['cron'], message: err instanceof Error ? err.message : `"${val.cron}" is not a cron line` });
      }
    }
  } else if (kind === 'at') {
    if (val.runAt === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['runAt'],
        message: 'runAt is required when kind is "at"',
      });
    } else {
      try {
        parseRunAtMs(val.runAt, 'UTC');
      } catch (err) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['runAt'],
          message: err instanceof Error ? err.message : 'Invalid runAt',
        });
      }
    }
  } else if (kind === 'every') {
    if (val.intervalMs === undefined && val.interval === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['intervalMs'],
        message: 'intervalMs or interval (e.g. "30s", "5m", "1h") is required when kind is "every"',
      });
    } else if (val.interval !== undefined) {
      try {
        const parsed = parseEveryInterval(val.interval);
        if (!Number.isSafeInteger(parsed) || parsed < MIN_EVERY_INTERVAL_MS || parsed > MAX_EVERY_INTERVAL_MS) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['interval'],
            message: `interval must resolve to a safe whole number of milliseconds between ${MIN_EVERY_INTERVAL_MS} and ${MAX_EVERY_INTERVAL_MS}`,
          });
        } else if (val.intervalMs !== undefined && val.intervalMs !== parsed) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['interval'],
            message: 'interval and intervalMs disagree',
          });
        }
      } catch (err) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['interval'],
          message: err instanceof Error ? err.message : 'Invalid interval',
        });
      }
    }
  }
});

/** What the service itself does with the schedules. */
export interface ScheduleSwitches {
  list(): readonly ScheduleRecord[];
  turn(id: string, isOn: boolean): void;
}

export function createSchedulesModule(
  db: Database,
  options?: {
    readonly onReady?: ((schedules: ScheduleSwitches | null) => void) | undefined;
    /** A schedule was made, turned on or off, or deleted, or has run. */
    readonly onChanged?: (() => void) | undefined;
    readonly onDue?: ((schedule: ScheduleRecord, ctx?: ScheduleRunContext) => Promise<void> | void) | undefined;
    readonly getTimeZone?: (() => string | undefined) | undefined;
    readonly tickIntervalMs?: number | undefined;
    readonly maxConcurrentRuns?: number | undefined;
    readonly maxConcurrentPerSchedule?: number | undefined;
    readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
    readonly now?: (() => Date) | undefined;
    readonly onTickerReady?: ((ticker: ScheduleTicker | null) => void) | undefined;
    readonly resolveProject?: ProjectResolver | undefined;
    /** The switch for schedules and watchers, and how to hear that it was changed. */
    readonly isOn?: (() => boolean) | undefined;
    readonly onSwitch?: ((listener: () => void) => () => void) | undefined;
    /** Whether the module begins with GoodVibes itself, and was not turned on by the user. */
    readonly isServiceStarting?: (() => boolean) | undefined;
    readonly isEnding?: (() => boolean) | undefined;
  },
): GoodVibesModule {
  const isOn = (): boolean => options?.isOn?.() ?? true;
  let store: ScheduleStore | null = null;
  let ticker: ScheduleTicker | null = null;
  let stopListening: (() => void) | undefined;
  let disposed = false;
  let setupGeneration = 0;
  const currentNow = (): Date => (options?.now ? options.now() : new Date());
  const chats = chatsOf({ isNonOwnerSession: options?.isNonOwnerSession }, 'your schedules');
  /** What a cron schedule without a time zone of its own goes by. */
  const userZone = (): string => userTimeZone(options?.getTimeZone?.());
  const getStore = (): ScheduleStore => {
    if (!store) store = new ScheduleStore(db);
    return store;
  };
  return defineModule({
    manifest: {
      id: 'mod-schedules',
      name: 'Scheduled Automation',
      version: '4.4.0',
      kind: 'tool-pack',
      description: 'Cron, one-shot (at), and interval (every) scheduled agent tasks with per-schedule timezones, overlap policies, DST-safe tracking, and dynamic sub-30s ticker dispatch',
      capabilities: ['schedules.create', 'schedules.list', 'schedules.toggle', 'schedules.delete', 'schedules.due', 'schedules.runs', 'schedules.markRun'],
    },
    setup(ctx) {
      disposed = false;
      setupGeneration += 1;
      const gen = setupGeneration;
      ctx.getStorageNamespace?.()?.registerOwnedTables(MOD_SCHEDULES_OWNED_TABLES);
      const activeStore = getStore();
      activeStore.settleClocks(options?.getTimeZone?.());
      const assertActive = (): ScheduleStore => {
        if (disposed || gen !== setupGeneration || !store) {
          throw new Error('The schedules were switched off meanwhile, or GoodVibes stopped.');
        }
        return activeStore;
      };
      if (ticker) { ticker.stop(); ticker = null; }
      /** One that was deleted while it ran or waited stays gone. */
      const tellStatus = (schedule: ScheduleRecord, status: 'running' | 'idle' | 'done' | 'error'): void => {
        if (!disposed && gen === setupGeneration && activeStore.get(schedule.id)) publishScheduleStatusEvent(ctx, schedule, status);
      };
      if (options?.onDue) {
        const onDueCb = options.onDue;
        ticker = new ScheduleTicker(activeStore, {
          onDue: async (schedule, runCtx) => {
            tellStatus(schedule, 'running');
            // A one-time schedule is over with it.
            options?.onChanged?.();
            try {
              await onDueCb(schedule, runCtx);
              tellStatus(schedule, 'done');
            } catch (err) {
              tellStatus(schedule, 'error');
              throw err;
            }
          },
          getTimeZone: userZone,
          isOn,
          isEnding: options.isEnding,
          onWaitingChanged: (schedule, isRunning) => tellStatus(schedule, isRunning ? 'running' : 'idle'),
          maxTickIntervalMs: options.tickIntervalMs,
          maxConcurrentRuns: options.maxConcurrentRuns,
          maxConcurrentPerSchedule: options.maxConcurrentPerSchedule,
          now: options.now,
        });
        ticker.start({ wasTurnedOff: options.isServiceStarting?.() === false });
        stopListening?.();
        stopListening = options.onSwitch?.(() => {
          ticker?.followSwitch();
          ctx.listChanged?.('schedules');
        });
        options.onTickerReady?.(ticker);
      }
      const changed = (): void => {
        ticker?.reschedule();
        options?.onChanged?.();
        ctx.listChanged?.('schedules');
      };
      options?.onReady?.({
        list: () => assertActive().list(),
        turn: (id, isEnabled) => {
          assertActive().setEnabled(id, isEnabled, currentNow(), userZone());
          changed();
        },
      });
      ctx.registerRpc({
        method: 'schedules.create',
        riskClass: 'admin',
        description: 'Create a cron, one-shot (at), or interval (every) schedule with optional IANA timezone, overlap policy, and projectId',
        inputSchema: createScheduleInputSchema.and(z.object({ from: StartedFromSchema.optional() })),
        handler: async ({ from, ...input }) => {
          const created = assertActive().create({
            ...input,
            projectId: projectAskedOrFrom(options?.resolveProject, input.projectId, from),
          }, userZone());
          changed();
          return created;
        },
      });
      ctx.registerRpc({
        method: 'schedules.list',
        riskClass: 'read',
        description: 'List schedules',
        inputSchema: z.object({}).optional(),
        handler: async () => {
          const areOn = isOn();
          const nowMs = currentNow().getTime();
          return {
            schedules: assertActive().list().map((s) => (
              areOn && s.enabled && (s.kind === 'at' || (s.kind === 'every' && (s.intervalMs ?? 0) > 0))
                ? { ...s, nextRunAt: computeNextScheduleRun(s, nowMs) }
                : s
            )),
            defaultTimeZone: userZone(),
            areOn,
          };
        },
      });
      ctx.registerRpc({
        method: 'schedules.toggle',
        riskClass: 'admin',
        description: 'Enable or disable a schedule',
        inputSchema: z.object({ id: z.string().min(1), enabled: z.boolean() }),
        handler: async (p) => {
          const ok = assertActive().setEnabled(p.id, p.enabled, currentNow(), userZone());
          changed();
          return { ok };
        },
      });
      ctx.registerRpc({
        method: 'schedules.delete',
        riskClass: 'admin',
        description: 'Delete a schedule',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => {
          const deleted = assertActive().delete(p.id);
          changed();
          return { deleted };
        },
      });
      ctx.registerTool?.({
        name: 'schedules_list',
        description: 'List cron, one-shot (at), and interval (every) automation schedules. With runsOf (the name or id of one), its past runs instead, and why one failed.',
        riskClass: 'read',
        inputSchema: z.object({ runsOf: z.string().optional(), offset: z.number().int().min(0).optional() }),
        activityLabel: (i) => ((i as { runsOf?: string }).runsOf ? 'Reading the runs of a schedule' : 'Listing schedules'),
        execute: async (i, toolCtx) => {
          const s = assertActive();
          const { refusal } = chats.ofTool(toolCtx?.sessionId);
          if (refusal !== undefined) return { output: refusal, isError: true };
          const list = s.list();
          const zone = userZone();
          const { runsOf, offset = 0 } = i as { runsOf?: string; offset?: number };
          if (runsOf?.trim()) {
            const found = scheduleCalled(list, runsOf, zone);
            const total = s.countRuns(found.id);
            const runs = s.listRuns(found.id, AGENT_RUNS, offset);
            const last = offset + runs.length;
            const head = runs.length === 0
              ? `"${found.name}" has ${total === 0 ? 'not run yet' : `only ${total === 1 ? '1 run' : `${total} runs`}`}.`
              : `Runs ${offset + 1}-${last} of ${total} of "${found.name}", newest first.${last < total ? ` The next ones: offset ${last}.` : ''} Times are in ${zone}.`;
            return {
              output: [head, ...runs.map((run) => `- ${clockText(run.ranAt, zone)} ${[scheduleRunText(run.status), scheduleRunNote(run, (at) => clockText(at, zone))].filter(Boolean).join(': ')}`)].join('\n'),
              detail: `${total} runs`,
            };
          }
          const nowMs = currentNow().getTime();
          const nextText = (item: ScheduleRecord): string => {
            const next = isOn() && item.enabled && item.kind === 'every' && (item.intervalMs ?? 0) > 0 ? computeNextScheduleRun(item, nowMs) : undefined;
            return next === undefined ? '' : `, next ${clockText(next, zone)}`;
          };
          return {
            output: [
              ...(isOn() || list.length === 0 ? [] : [`The user turned schedules and watchers off (${SCHEDULES_AND_WATCHERS.key}), so none of these runs:`]),
              ...list.map((item) => `- [${item.enabled ? 'on' : 'off'}] ${item.name} (${formatScheduleSpec(item, zone)}${nextText(item)}): ${item.prompt}`),
            ].join('\n') || '(no schedules)',
            detail: `${list.length} schedules`,
          };
        },
      });
      ctx.registerTool?.({
        name: 'schedules_create',
        description: 'Create a cron, one-shot (at), or interval (every) schedule. Cron times and a runAt without an offset (2026-05-01T09:00) are in the user\'s time zone; pass an IANA timezone only for another one.',
        riskClass: 'admin',
        inputSchema: createScheduleInputSchema,
        activityLabel: (i) => firstChars(`Creating schedule: ${(i as { name?: string }).name ?? ''}`, 120),
        execute: async (i, toolCtx) => {
          const s = assertActive();
          const { refusal } = chats.ofTool(toolCtx?.sessionId);
          if (refusal !== undefined) return { output: refusal, isError: true };
          const input = i as CreateScheduleInput;
          const created = s.create({
            ...input,
            projectId: projectAskedOrFrom(
              options?.resolveProject,
              input.projectId,
              toolCtx?.sessionId ? { sessionId: toolCtx.sessionId } : undefined,
            ),
          }, userZone());
          changed();
          return {
            output: `Created schedule ${created.id}: ${created.name} (${formatScheduleSpec(created, userZone())})${isOn() ? '' : `. It does not run yet: the user turned schedules and watchers off (${SCHEDULES_AND_WATCHERS.key})`}`,
            detail: created.id,
          };
        },
      });
      ctx.registerTool?.({
        name: 'schedules_toggle',
        description: 'Turn a schedule on or off, by its name or id. One that is off stays in the list and does not run.',
        riskClass: 'admin',
        inputSchema: z.object({ schedule: z.string().trim().min(1), enabled: z.boolean() }),
        activityLabel: (i) => {
          const { schedule = '', enabled } = i as { schedule?: string; enabled?: boolean };
          return firstChars(`Turning ${enabled ? 'on' : 'off'} schedule: ${schedule}`, 120);
        },
        execute: async (i, toolCtx) => {
          const s = assertActive();
          const { refusal } = chats.ofTool(toolCtx?.sessionId);
          if (refusal !== undefined) return { output: refusal, isError: true };
          const { schedule, enabled } = i as { schedule: string; enabled: boolean };
          const found = scheduleCalled(s.list(), schedule, userZone());
          s.setEnabled(found.id, enabled, currentNow(), userZone());
          changed();
          const stillOff = enabled && !isOn() ? ` It does not run yet: the user turned schedules and watchers off (${SCHEDULES_AND_WATCHERS.key}).` : '';
          return { output: `The schedule "${found.name}" is ${enabled ? 'on' : 'off'} now.${stillOff}`, detail: found.id };
        },
      });
      ctx.registerTool?.({
        name: 'schedules_delete',
        description: 'Delete a schedule, by its name or id, with the history of its runs.',
        riskClass: 'admin',
        inputSchema: z.object({ schedule: z.string().trim().min(1) }),
        activityLabel: (i) => firstChars(`Deleting schedule: ${(i as { schedule?: string }).schedule ?? ''}`, 120),
        execute: async (i, toolCtx) => {
          const s = assertActive();
          const { refusal } = chats.ofTool(toolCtx?.sessionId);
          if (refusal !== undefined) return { output: refusal, isError: true };
          const found = scheduleCalled(s.list(), (i as { schedule: string }).schedule, userZone());
          s.delete(found.id);
          changed();
          return { output: `Deleted the schedule "${found.name}".`, detail: found.id };
        },
      });
      ctx.registerRpc({
        method: 'schedules.due',
        riskClass: 'read',
        description: 'List schedules due at a given ISO timestamp (defaults to now)',
        inputSchema: z.object({ atIso: z.string().optional() }).optional(),
        handler: async (p) => {
          const s = assertActive();
          const d = p?.atIso !== undefined ? new Date(p.atIso) : currentNow();
          return { due: s.findDue(d, userZone()) };
        },
      });
      ctx.registerRpc({
        method: 'schedules.runs',
        riskClass: 'read',
        description: 'List the runs of a schedule, or of all of them, newest first, and how many there are',
        inputSchema: z.object({
          scheduleId: z.string().optional(),
          limit: z.number().int().min(1).max(MAX_SCHEDULE_RUNS_PER_CALL).optional(),
          offset: z.number().int().min(0).optional(),
        }).optional(),
        handler: async (p) => {
          const s = assertActive();
          return { runs: s.listRuns(p?.scheduleId, p?.limit, p?.offset), total: s.countRuns(p?.scheduleId) };
        },
      });
      ctx.registerRpc({
        method: 'schedules.markRun',
        riskClass: 'admin',
        description: 'Record last execution timestamp for a schedule',
        inputSchema: z.object({ id: z.string().min(1), atMs: z.number().int().positive().max(MAX_SCHEDULE_EPOCH_MS).optional() }),
        handler: async (p) => {
          const s = assertActive();
          const updated = s.markRun(p.id, p.atMs, 'dispatched', undefined, userZone());
          const ran = s.get(p.id);
          if (updated && ran) tellStatus(ran, 'done');
          return { updated };
        },
      });
    },
    dispose() {
      disposed = true;
      setupGeneration += 1;
      if (ticker) {
        ticker.stop();
        ticker = null;
      }
      stopListening?.();
      stopListening = undefined;
      options?.onTickerReady?.(null);
      options?.onReady?.(null);
      store = null;
    },
  });
}
