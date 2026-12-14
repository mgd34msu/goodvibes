import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';

export type ScheduleKind = 'cron' | 'at' | 'every';

export interface ScheduleRecord {
  readonly id: string;
  readonly name: string;
  readonly kind: ScheduleKind;
  readonly cron: string;
  readonly runAt?: number | undefined;
  readonly intervalMs?: number | undefined;
  readonly anchorAt?: number | undefined;
  readonly timezone?: string | undefined;
  readonly prompt: string;
  readonly enabled: boolean;
  readonly lastRunAt?: number | undefined;
  readonly createdAt: number;
}

export interface CreateScheduleInput {
  readonly name: string;
  readonly kind?: ScheduleKind | undefined;
  readonly cron?: string | undefined;
  readonly runAt?: number | string | undefined;
  readonly intervalMs?: number | undefined;
  readonly interval?: string | undefined;
  readonly anchorAt?: number | undefined;
  readonly timezone?: string | undefined;
  readonly prompt: string;
  readonly enabled?: boolean | undefined;
}

export const MIN_EVERY_INTERVAL_MS = 1_000;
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

/** Format a positive interval in milliseconds using its shortest clean unit (`15m`, `1h`, `2d`, `1500ms`). */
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

const MAX_TZ_FORMATTER_CACHE = 128;
const tzFormatterCache = new Map<string, Intl.DateTimeFormat>();

function getTzFormatter(timeZone: string): Intl.DateTimeFormat {
  const trimmed = timeZone.trim();
  const cached = tzFormatterCache.get(trimmed);
  if (cached) return cached;
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: trimmed,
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

export function formatScheduleSpec(schedule: ScheduleRecord): string {
  if (schedule.kind === 'at') {
    if (schedule.runAt === undefined) return 'at (unset)';
    const d = new Date(schedule.runAt);
    return `at ${Number.isFinite(d.getTime()) ? d.toISOString() : String(schedule.runAt)}`;
  }
  if (schedule.kind === 'every') {
    if (schedule.intervalMs === undefined) return 'every (unset)';
    return Number.isFinite(schedule.intervalMs) && schedule.intervalMs > 0
      ? `every ${formatEveryInterval(schedule.intervalMs)}`
      : `every ${String(schedule.intervalMs)}ms`;
  }
  return schedule.timezone ? `${schedule.cron} [${schedule.timezone}]` : schedule.cron;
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
  const rawParts = source.trim().split(/\s+/);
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

/** Validate a standard 5-field cron expression (`min hour dom mon dow`) including named months/weekdays, stepped ranges & calendar reachability. */
export function isValidCron(expr: string): boolean {
  try {
    parseCron(expr);
    return true;
  } catch {
    return false;
  }
}

function getDatePartsInTz(date: Date, timeZone?: string): { min: number; hour: number; dom: number; mon: number; dow: number } {
  const trimmed = timeZone?.trim();
  if (!trimmed || trimmed.toUpperCase() === 'UTC') {
    return {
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
    min: Number.parseInt(map.get('minute') ?? '0', 10) || 0,
    hour: (Number.parseInt(map.get('hour') ?? '0', 10) || 0) % 24,
    dom: Number.parseInt(map.get('day') ?? '1', 10) || 1,
    mon: Number.parseInt(map.get('month') ?? '1', 10) || 1,
    dow: WEEKDAYS[map.get('weekday') ?? 'Sun'] ?? 0,
  };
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

export function cronMatchesDate(expr: string, date: Date, timeZone?: string): boolean {
  if (Number.isNaN(date.getTime())) return false;
  let parsed: CronExpression;
  try {
    parsed = parseCron(expr);
  } catch {
    return false;
  }
  const p = getDatePartsInTz(date, timeZone);
  return (
    fieldMatches(parsed.minute, p.min)
    && fieldMatches(parsed.hour, p.hour)
    && fieldMatches(parsed.month, p.mon)
    && dayMatches(parsed, p.dom, p.dow)
  );
}

/** First minute strictly after `fromMs` that matches `expression`, in `timeZone` (default UTC). */
export function computeNextCronRun(expression: string | CronExpression, fromMs: number, timeZone?: string): number {
  const cron = typeof expression === 'string' ? parseCron(expression) : expression;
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
    return cur;
  }
  throw new Error(`Cron expression "${cron.source}" has no matching time in the next eight years.`);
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

export type ScheduleRunStatus = 'dispatched' | 'missed_catchup' | 'error';

export interface ScheduleRunRecord {
  readonly id: string;
  readonly scheduleId: string;
  readonly ranAt: number;
  readonly status: ScheduleRunStatus;
  readonly note?: string | undefined;
}

interface RawScheduleRow {
  readonly id: string;
  readonly name: string;
  readonly kind: string | null;
  readonly cron: string;
  readonly run_at: number | null;
  readonly interval_ms: number | null;
  readonly anchor_at: number | null;
  readonly timezone: string | null;
  readonly prompt: string;
  readonly enabled: number;
  readonly last_run_at: number | null;
  readonly created_at: number;
}

function rowToScheduleRecord(r: RawScheduleRow): ScheduleRecord {
  const kind: ScheduleKind = r.kind === 'at' || r.kind === 'every' ? r.kind : 'cron';
  return {
    id: r.id,
    name: r.name,
    kind,
    cron: r.cron,
    ...(r.run_at !== null ? { runAt: r.run_at } : {}),
    ...(r.interval_ms !== null ? { intervalMs: r.interval_ms } : {}),
    ...(r.anchor_at !== null ? { anchorAt: r.anchor_at } : {}),
    ...(r.timezone !== null && r.timezone !== '' ? { timezone: r.timezone } : {}),
    prompt: r.prompt,
    enabled: r.enabled === 1,
    ...(r.last_run_at !== null ? { lastRunAt: r.last_run_at } : {}),
    createdAt: r.created_at,
  };
}

function parseRunAtMs(raw: number | string | undefined): number {
  if (raw === undefined) {
    throw new Error('One-shot schedule ("at") requires runAt');
  }
  const rawMs = typeof raw === 'number' ? raw : Date.parse(raw);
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

const MAX_RETAINED_SCHEDULE_RUNS = 2_000;

export class ScheduleStore {
  constructor(private readonly db: Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_schedules (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'cron',
        cron TEXT NOT NULL DEFAULT '',
        run_at INTEGER,
        interval_ms INTEGER,
        anchor_at INTEGER,
        timezone TEXT,
        prompt TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_run_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mod_schedule_runs (
        id TEXT PRIMARY KEY,
        schedule_id TEXT NOT NULL,
        ran_at INTEGER NOT NULL,
        status TEXT NOT NULL,
        note TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_schedule_runs_sched ON mod_schedule_runs(schedule_id, ran_at DESC);
    `);
    const existingCols = new Set(
      this.db.query<{ name: string }, []>('PRAGMA table_info(mod_schedules)').all().map((c) => c.name),
    );
    if (!existingCols.has('kind')) {
      this.db.exec("ALTER TABLE mod_schedules ADD COLUMN kind TEXT NOT NULL DEFAULT 'cron'");
    }
    if (!existingCols.has('run_at')) {
      this.db.exec('ALTER TABLE mod_schedules ADD COLUMN run_at INTEGER');
    }
    if (!existingCols.has('interval_ms')) {
      this.db.exec('ALTER TABLE mod_schedules ADD COLUMN interval_ms INTEGER');
    }
    if (!existingCols.has('anchor_at')) {
      this.db.exec('ALTER TABLE mod_schedules ADD COLUMN anchor_at INTEGER');
    }
    if (!existingCols.has('timezone')) {
      this.db.exec('ALTER TABLE mod_schedules ADD COLUMN timezone TEXT');
    }
  }

  create(input: CreateScheduleInput): ScheduleRecord {
    const name = redactLocalText(input.name.trim());
    const prompt = redactLocalText(input.prompt.trim());
    if (!name || !prompt) throw new Error('Schedule name and prompt cannot be empty');

    const kind: ScheduleKind = input.kind ?? 'cron';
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
      runAt = parseRunAtMs(input.runAt);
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

    this.db.query(`
      INSERT INTO mod_schedules
      (id, name, kind, cron, run_at, interval_ms, anchor_at, timezone, prompt, enabled, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      name,
      kind,
      cron,
      runAt ?? null,
      intervalMs ?? null,
      anchorAt ?? null,
      timezone ?? null,
      prompt,
      enabled ? 1 : 0,
      createdAt,
    );

    return {
      id,
      name,
      kind,
      cron,
      ...(runAt !== undefined ? { runAt } : {}),
      ...(intervalMs !== undefined ? { intervalMs } : {}),
      ...(anchorAt !== undefined ? { anchorAt } : {}),
      ...(timezone !== undefined ? { timezone } : {}),
      prompt,
      enabled,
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
    ).all().map(rowToScheduleRecord);
  }

  setEnabled(id: string, enabled: boolean): boolean {
    return this.db.query('UPDATE mod_schedules SET enabled = ? WHERE id = ?').run(enabled ? 1 : 0, id).changes > 0;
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
      if (s.kind === 'at') {
        return s.runAt !== undefined && s.lastRunAt === undefined && nowMs >= s.runAt;
      }
      if (s.kind === 'every') {
        if (s.intervalMs === undefined) return false;
        const anchor = s.anchorAt ?? s.createdAt;
        const afterMs = s.lastRunAt !== undefined ? s.lastRunAt : s.createdAt;
        const nextDueMs = computeNextEveryRun(anchor, s.intervalMs, afterMs);
        return nowMs >= nextDueMs;
      }
      if (s.lastRunAt !== undefined && Math.floor(s.lastRunAt / 60_000) >= minuteBucket) return false;
      const tz = s.timezone ?? fallbackTimeZone;
      const safeTz = tz && isValidTimeZone(tz) ? tz : undefined;
      return cronMatchesDate(s.cron, now, safeTz);
    });
  }

  /** Detect schedules missed during downtime (up to `lookbackMinutes`, default 60m). */
  findMissed(now = new Date(), lookbackMinutes = 60, fallbackTimeZone?: string): ScheduleRecord[] {
    const nowMs = now.getTime();
    if (Number.isNaN(nowMs)) {
      throw new Error('Invalid date provided to schedules.findMissed');
    }
    const clampedLookback = Math.max(1, Math.min(24 * 60, lookbackMinutes));
    const windowStartMs = nowMs - clampedLookback * 60_000;
    const missed: ScheduleRecord[] = [];
    for (const s of this.list()) {
      if (!s.enabled) continue;
      if (s.kind === 'at') {
        if (s.runAt !== undefined && s.lastRunAt === undefined && s.runAt >= windowStartMs && s.runAt < nowMs) {
          missed.push(s);
        }
        continue;
      }
      if (s.kind === 'every') {
        if (s.intervalMs === undefined) continue;
        const anchor = s.anchorAt ?? s.createdAt;
        const afterMs = Math.max(s.createdAt, s.lastRunAt ?? s.createdAt);
        const nextDueMs = computeNextEveryRun(anchor, s.intervalMs, afterMs);
        if (nextDueMs < nowMs) {
          const latestBeforeNow = anchor + Math.floor((nowMs - 1 - anchor) / s.intervalMs) * s.intervalMs;
          if (latestBeforeNow >= Math.max(nextDueMs, windowStartMs)) {
            missed.push(s);
          }
        }
        continue;
      }
      const tz = s.timezone ?? fallbackTimeZone;
      const safeTz = tz && isValidTimeZone(tz) ? tz : undefined;
      const sinceMs = Math.max(s.createdAt, s.lastRunAt ?? s.createdAt, windowStartMs);
      for (let t = Math.floor(sinceMs / 60_000) * 60_000 + 60_000; t < nowMs; t += 60_000) {
        if (cronMatchesDate(s.cron, new Date(t), safeTz)) {
          missed.push(s);
          break;
        }
      }
    }
    return missed;
  }

  /**
   * Reconcile schedules missed prior to the startup lookback window without dispatching:
   * - Disables expired one-shot (`at`) schedules (`runAt < windowStartMs`).
   * - Advances overdue interval (`every`) schedules whose latest missed slot is older than
   *   `windowStartMs` to that latest missed slot (`last_run_at`), preventing stale dispatch on
   *   subsequent `findDue` ticks while preserving the next future occurrence.
   */
  reconcileExpiredMissed(now = new Date(), lookbackMinutes = 60): {
    readonly disabledAt: readonly string[];
    readonly advancedEvery: readonly string[];
  } {
    const nowMs = now.getTime();
    if (Number.isNaN(nowMs)) {
      throw new Error('Invalid date provided to schedules.reconcileExpiredMissed');
    }
    const clampedLookback = Math.max(1, Math.min(24 * 60, lookbackMinutes));
    const windowStartMs = nowMs - clampedLookback * 60_000;
    return this.db.transaction(() => {
      const disabledAt: string[] = [];
      const advancedEvery: string[] = [];
      for (const s of this.list()) {
        if (!s.enabled) continue;
        if (s.kind === 'at') {
          if (s.runAt !== undefined && s.lastRunAt === undefined && s.runAt < windowStartMs) {
            this.db.query('UPDATE mod_schedules SET enabled = 0 WHERE id = ? AND last_run_at IS NULL').run(s.id);
            disabledAt.push(s.id);
          }
          continue;
        }
        if (s.kind === 'every') {
          if (s.intervalMs === undefined) continue;
          const anchor = s.anchorAt ?? s.createdAt;
          const afterMs = s.lastRunAt !== undefined ? s.lastRunAt : s.createdAt;
          const nextDueMs = computeNextEveryRun(anchor, s.intervalMs, afterMs);
          if (nextDueMs < windowStartMs) {
            const latestBeforeNow = anchor + Math.floor((nowMs - 1 - anchor) / s.intervalMs) * s.intervalMs;
            if (latestBeforeNow >= nextDueMs && latestBeforeNow < windowStartMs) {
              this.db.query('UPDATE mod_schedules SET last_run_at = ? WHERE id = ?').run(latestBeforeNow, s.id);
              advancedEvery.push(s.id);
            }
          }
        }
      }
      return { disabledAt, advancedEvery };
    })();
  }

  /**
   * Atomically record a schedule dispatch in a single transaction, auto-disabling one-shot (`at`) schedules,
   * and return the persisted run record (or `null` if the schedule does not exist).
   */
  markRunRecord(
    id: string,
    at = Date.now(),
    status: ScheduleRunStatus = 'dispatched',
    note?: string,
  ): ScheduleRunRecord | null {
    const runTx = this.db.transaction((): ScheduleRunRecord | null => {
      const row = this.db.query<{ kind: string }, [string]>(
        'SELECT kind FROM mod_schedules WHERE id = ?',
      ).get(id);
      if (!row) return null;
      if (row.kind === 'at') {
        this.db.query('UPDATE mod_schedules SET last_run_at = ?, enabled = 0 WHERE id = ?').run(at, id);
      } else {
        this.db.query('UPDATE mod_schedules SET last_run_at = ? WHERE id = ?').run(at, id);
      }
      const runId = `srun_${randomUUID().slice(0, 10)}`;
      const safeNote = note !== undefined ? redactLocalText(note) : null;
      this.db.query('INSERT INTO mod_schedule_runs (id, schedule_id, ran_at, status, note) VALUES (?, ?, ?, ?, ?)')
        .run(runId, id, at, status, safeNote);
      this.db.query(`
        DELETE FROM mod_schedule_runs
        WHERE id NOT IN (SELECT id FROM mod_schedule_runs ORDER BY ran_at DESC, rowid DESC LIMIT ?)
      `).run(MAX_RETAINED_SCHEDULE_RUNS);
      return {
        id: runId,
        scheduleId: id,
        ranAt: at,
        status,
        ...(safeNote !== null ? { note: safeNote } : {}),
      };
    });
    return runTx.immediate();
  }

  markRun(id: string, at = Date.now(), status: ScheduleRunStatus = 'dispatched', note?: string): boolean {
    return this.markRunRecord(id, at, status, note) !== null;
  }

  /** Update status/note on an existing run record WITHOUT mutating `mod_schedules.last_run_at`. */
  updateRunStatus(runId: string, status: ScheduleRunStatus, note?: string): boolean {
    const safeNote = note !== undefined ? redactLocalText(note) : null;
    return this.db.query('UPDATE mod_schedule_runs SET status = ?, note = ? WHERE id = ?')
      .run(status, safeNote, runId).changes > 0;
  }

  listRuns(scheduleId?: string, limit = 50): ScheduleRunRecord[] {
    const clamped = Math.max(1, Math.min(200, limit));
    const rows = scheduleId
      ? this.db.query<{ id: string; schedule_id: string; ran_at: number; status: string; note: string | null }, [string, number]>(
          'SELECT * FROM mod_schedule_runs WHERE schedule_id = ? ORDER BY ran_at DESC, rowid DESC LIMIT ?',
        ).all(scheduleId, clamped)
      : this.db.query<{ id: string; schedule_id: string; ran_at: number; status: string; note: string | null }, [number]>(
          'SELECT * FROM mod_schedule_runs ORDER BY ran_at DESC, rowid DESC LIMIT ?',
        ).all(clamped);
    return rows.map((r) => ({
      id: r.id,
      scheduleId: r.schedule_id,
      ranAt: r.ran_at,
      status: r.status as ScheduleRunStatus,
      ...(r.note ? { note: r.note } : {}),
    }));
  }
}

const createScheduleInputSchema = z.object({
  name: z.string().trim().min(1),
  kind: z.enum(['cron', 'at', 'every']).optional(),
  cron: z.string().trim().min(1).optional(),
  runAt: z.union([z.number().finite().min(1).max(MAX_SCHEDULE_EPOCH_MS), z.string().trim().min(1)]).optional(),
  intervalMs: z.number().int().min(MIN_EVERY_INTERVAL_MS).max(MAX_EVERY_INTERVAL_MS).optional(),
  interval: z.string().trim().min(1).optional(),
  anchorAt: z.number().finite().min(1).max(MAX_SCHEDULE_EPOCH_MS).optional(),
  timezone: z.string().trim().min(1).optional(),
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
    } else if (!isValidCron(val.cron)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['cron'],
        message: `Invalid 5-field cron expression: "${val.cron}"`,
      });
    }
  } else if (kind === 'at') {
    if (val.runAt === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['runAt'],
        message: 'runAt is required when kind is "at"',
      });
    } else {
      const rawMs = typeof val.runAt === 'number' ? val.runAt : Date.parse(val.runAt);
      const ms = Math.floor(rawMs);
      if (
        !Number.isFinite(rawMs)
        || !Number.isSafeInteger(ms)
        || ms <= 0
        || rawMs > MAX_SCHEDULE_EPOCH_MS
        || ms > MAX_SCHEDULE_EPOCH_MS
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['runAt'],
          message: `runAt must be a positive safe epoch timestamp <= ${MAX_SCHEDULE_EPOCH_MS} or valid ISO date string`,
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

export function createSchedulesModule(
  db: Database,
  options?: {
    readonly onDue?: ((schedule: ScheduleRecord) => Promise<void> | void) | undefined;
    readonly getTimeZone?: (() => string | undefined) | undefined;
    readonly tickIntervalMs?: number | undefined;
    readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
    readonly now?: (() => Date) | undefined;
  },
): GoodVibesModule {
  let store: ScheduleStore | null = null;
  let ticker: ReturnType<typeof setInterval> | null = null;
  let disposed = false;
  let setupGeneration = 0;
  const currentNow = (): Date => (options?.now ? options.now() : new Date());
  const getStore = (): ScheduleStore => {
    if (!store) store = new ScheduleStore(db);
    return store;
  };
  return defineModule({
    manifest: {
      id: 'mod-schedules',
      name: 'Scheduled Automation',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'Cron, one-shot (at), and interval (every) scheduled agent tasks with per-schedule timezones and live background ticker dispatch',
      capabilities: ['schedules.create', 'schedules.list', 'schedules.toggle', 'schedules.delete', 'schedules.due', 'schedules.runs', 'schedules.markRun'],
    },
    setup(ctx) {
      disposed = false;
      setupGeneration += 1;
      const gen = setupGeneration;
      const activeStore = getStore();
      const assertActive = (): ScheduleStore => {
        if (disposed || gen !== setupGeneration || !store) {
          throw new Error('Schedules module disposed');
        }
        return activeStore;
      };
      if (ticker) { clearInterval(ticker); ticker = null; }
      if (options?.onDue) {
        const dispatchScheduled = (sched: ScheduleRecord, atMs: number, initialStatus: ScheduleRunStatus, note?: string): void => {
          if (disposed || gen !== setupGeneration) return;
          const run = activeStore.markRunRecord(sched.id, atMs, initialStatus, note);
          if (!run) return;
          void Promise.resolve().then(() => {
            if (disposed || gen !== setupGeneration) return;
            return options.onDue!(sched);
          }).catch((err: unknown) => {
            if (disposed || gen !== setupGeneration || !store) return;
            const msg = err instanceof Error ? err.message : String(err);
            try {
              activeStore.updateRunStatus(run.id, 'error', redactLocalText(msg).slice(0, 300));
            } catch {
              // Ignore if DB closed during shutdown
            }
          });
        };
        // Missed-run catchup on daemon startup (within 60 minutes)
        const startupTz = options.getTimeZone?.();
        const startupNow = currentNow();
        for (const missed of activeStore.findMissed(startupNow, 60, startupTz)) {
          dispatchScheduled(missed, startupNow.getTime(), 'missed_catchup', 'Caught up after daemon restart');
        }
        activeStore.reconcileExpiredMissed(startupNow, 60);
        const intervalMs = Math.max(10_000, options.tickIntervalMs ?? 30_000);
        ticker = setInterval(() => {
          if (disposed || gen !== setupGeneration) return;
          const now = currentNow();
          const nowMs = now.getTime();
          const due = activeStore.findDue(now, options.getTimeZone?.());
          for (const sched of due) {
            dispatchScheduled(sched, nowMs, 'dispatched');
          }
        }, intervalMs);
        (ticker as unknown as { unref?: () => void }).unref?.();
      }
      ctx.registerRpc({
        method: 'schedules.create',
        riskClass: 'admin',
        description: 'Create a cron, one-shot (at), or interval (every) schedule with optional IANA timezone',
        inputSchema: createScheduleInputSchema,
        handler: async (p) => assertActive().create(p),
      });
      ctx.registerRpc({
        method: 'schedules.list',
        riskClass: 'read',
        description: 'List schedules',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ schedules: assertActive().list() }),
      });
      ctx.registerRpc({
        method: 'schedules.toggle',
        riskClass: 'admin',
        description: 'Enable or disable a schedule',
        inputSchema: z.object({ id: z.string().min(1), enabled: z.boolean() }),
        handler: async (p) => ({ ok: assertActive().setEnabled(p.id, p.enabled) }),
      });
      ctx.registerRpc({
        method: 'schedules.delete',
        riskClass: 'admin',
        description: 'Delete a schedule',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ deleted: assertActive().delete(p.id) }),
      });
      ctx.registerTool?.({
        name: 'schedules_list',
        description: 'List cron, one-shot (at), and interval (every) automation schedules.',
        riskClass: 'read',
        inputSchema: z.object({}),
        activityLabel: () => 'Listing schedules',
        execute: async (_input, toolCtx) => {
          const s = assertActive();
          if (options?.isNonOwnerSession?.(toolCtx?.sessionId ?? '')) {
            return {
              output: 'Non-owner session cannot inspect owner schedules.',
              isError: true,
            };
          }
          const list = s.list();
          return {
            output: list.map((item) => `- [${item.enabled ? 'on' : 'off'}] ${item.name} (${formatScheduleSpec(item)}): ${item.prompt}`).join('\n') || '(no schedules)',
            detail: `${list.length} schedules`,
          };
        },
      });
      ctx.registerTool?.({
        name: 'schedules_create',
        description: 'Create a cron, one-shot (at), or interval (every) schedule with optional IANA timezone.',
        riskClass: 'admin',
        inputSchema: createScheduleInputSchema,
        activityLabel: (i) => `Creating schedule: ${(i as { name?: string }).name ?? ''}`,
        execute: async (i, toolCtx) => {
          const s = assertActive();
          if (options?.isNonOwnerSession?.(toolCtx?.sessionId ?? '')) {
            return {
              output: 'Non-owner session cannot create owner schedules.',
              isError: true,
            };
          }
          const created = s.create(i as CreateScheduleInput);
          return {
            output: `Created schedule ${created.id}: ${created.name} (${formatScheduleSpec(created)})`,
            detail: created.id,
          };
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
          return { due: s.findDue(d, options?.getTimeZone?.()) };
        },
      });
      ctx.registerRpc({
        method: 'schedules.runs',
        riskClass: 'read',
        description: 'List persisted execution history for scheduled jobs',
        inputSchema: z.object({ scheduleId: z.string().optional(), limit: z.number().int().min(1).max(200).optional() }).optional(),
        handler: async (p) => ({ runs: assertActive().listRuns(p?.scheduleId, p?.limit ?? 50) }),
      });
      ctx.registerRpc({
        method: 'schedules.markRun',
        riskClass: 'admin',
        description: 'Record last execution timestamp for a schedule',
        inputSchema: z.object({ id: z.string().min(1), atMs: z.number().int().positive().optional() }),
        handler: async (p) => ({ updated: assertActive().markRun(p.id, p.atMs) }),
      });
    },
    dispose() {
      disposed = true;
      setupGeneration += 1;
      if (ticker) {
        clearInterval(ticker);
        ticker = null;
      }
      store = null;
    },
  });
}
