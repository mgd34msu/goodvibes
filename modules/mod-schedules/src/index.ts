import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';

export interface ScheduleRecord {
  readonly id: string;
  readonly name: string;
  readonly cron: string;
  readonly prompt: string;
  readonly enabled: boolean;
  readonly lastRunAt?: number | undefined;
  readonly createdAt: number;
}

const CRON_BOUNDS: ReadonlyArray<readonly [number, number]> = [
  [0, 59], // minute
  [0, 23], // hour
  [1, 31], // day of month
  [1, 12], // month
  [0, 7],  // day of week (0 or 7 = Sunday)
];

function isValidCronField(field: string, min: number, max: number): boolean {
  const parts = field.split(',');
  if (parts.length === 0) return false;
  for (const raw of parts) {
    const part = raw.trim();
    if (!part) return false;
    if (part === '*') continue;
    const stepMatch = /^\*\/(\d+)$/.exec(part);
    if (stepMatch) {
      const step = Number.parseInt(stepMatch[1]!, 10);
      if (!Number.isInteger(step) || step < 1 || step > max - min + 1) return false;
      continue;
    }
    const rangeMatch = /^(\d+)-(\d+)$/.exec(part);
    if (rangeMatch) {
      const a = Number.parseInt(rangeMatch[1]!, 10);
      const b = Number.parseInt(rangeMatch[2]!, 10);
      if (a < min || b > max || a > b) return false;
      continue;
    }
    if (/^\d+$/.test(part)) {
      const exact = Number.parseInt(part, 10);
      if (exact < min || exact > max) return false;
      continue;
    }
    return false;
  }
  return true;
}

function matchCronField(field: string, value: number, min: number, max: number): boolean {
  for (const part of field.split(',')) {
    const trimmed = part.trim();
    if (trimmed === '*') return true;
    if (trimmed.startsWith('*/')) {
      const step = Number.parseInt(trimmed.slice(2), 10);
      if (Number.isInteger(step) && step > 0 && (value - min) % step === 0) return true;
      continue;
    }
    if (trimmed.includes('-')) {
      const [a, b] = trimmed.split('-').map((s) => Number.parseInt(s, 10));
      if (a !== undefined && b !== undefined && a <= b && value >= a && value <= b && a >= min && b <= max) return true;
      continue;
    }
    const exact = Number.parseInt(trimmed, 10);
    if (Number.isInteger(exact) && exact === value && exact >= min && exact <= max) return true;
  }
  return false;
}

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
    return upper.replace(/\b(SUN|MON|TUE|WED|THU|FRI|SAT)\b/g, (m) => DOW_ALIASES[m] ?? m);
  }
  return upper;
}

/** Validate a standard 5-field cron expression (`min hour dom mon dow`) including named months/weekdays, bounds & steps. */
export function isValidCron(expr: string): boolean {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return false;
  for (let i = 0; i < 5; i += 1) {
    const [min, max] = CRON_BOUNDS[i]!;
    if (!isValidCronField(normalizeCronField(fields[i]!, i), min, max)) return false;
  }
  return true;
}

function getDatePartsInTz(date: Date, timeZone?: string): { min: number; hour: number; dom: number; mon: number; dow: number } {
  if (!timeZone || timeZone.toUpperCase() === 'UTC') {
    return {
      min: date.getUTCMinutes(),
      hour: date.getUTCHours(),
      dom: date.getUTCDate(),
      mon: date.getUTCMonth() + 1,
      dow: date.getUTCDay(),
    };
  }
  try {
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      minute: 'numeric',
      hour: 'numeric',
      day: 'numeric',
      month: 'numeric',
      weekday: 'short',
      hourCycle: 'h23',
    });
    const map = new Map(fmt.formatToParts(date).map((p) => [p.type, p.value]));
    const dowMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    return {
      min: Number.parseInt(map.get('minute') ?? '0', 10) || 0,
      hour: (Number.parseInt(map.get('hour') ?? '0', 10) || 0) % 24,
      dom: Number.parseInt(map.get('day') ?? '1', 10) || 1,
      mon: Number.parseInt(map.get('month') ?? '1', 10) || 1,
      dow: dowMap[map.get('weekday') ?? 'Sun'] ?? 0,
    };
  } catch {
    return {
      min: date.getUTCMinutes(),
      hour: date.getUTCHours(),
      dom: date.getUTCDate(),
      mon: date.getUTCMonth() + 1,
      dow: date.getUTCDay(),
    };
  }
}

export function cronMatchesDate(expr: string, date: Date, timeZone?: string): boolean {
  if (Number.isNaN(date.getTime()) || !isValidCron(expr)) return false;
  const fields = expr.trim().split(/\s+/).map((f, i) => normalizeCronField(f, i));
  const p = getDatePartsInTz(date, timeZone);
  const dowMatches = matchCronField(fields[4]!, p.dow, 0, 7)
    || (p.dow === 0 && matchCronField(fields[4]!, 7, 0, 7));
  return (
    matchCronField(fields[0]!, p.min, 0, 59)
    && matchCronField(fields[1]!, p.hour, 0, 23)
    && matchCronField(fields[2]!, p.dom, 1, 31)
    && matchCronField(fields[3]!, p.mon, 1, 12)
    && dowMatches
  );
}

export interface ScheduleRunRecord {
  readonly id: string;
  readonly scheduleId: string;
  readonly ranAt: number;
  readonly status: 'dispatched' | 'missed_catchup' | 'error';
  readonly note?: string | undefined;
}

export class ScheduleStore {
  constructor(private readonly db: Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_schedules (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        cron TEXT NOT NULL,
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
  }

  create(input: { readonly name: string; readonly cron: string; readonly prompt: string; readonly enabled?: boolean | undefined }): ScheduleRecord {
    const name = input.name.trim();
    const prompt = input.prompt.trim();
    if (!name || !prompt) throw new Error('Schedule name and prompt cannot be empty');
    if (!isValidCron(input.cron)) {
      throw new Error(`Invalid 5-field cron expression: "${input.cron}"`);
    }
    const id = `sched_${randomUUID().slice(0, 10)}`;
    const enabled = input.enabled ?? true;
    const createdAt = Date.now();
    this.db.query('INSERT INTO mod_schedules (id, name, cron, prompt, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, name, input.cron.trim(), prompt, enabled ? 1 : 0, createdAt);
    return { id, name, cron: input.cron.trim(), prompt, enabled, createdAt };
  }

  list(): ScheduleRecord[] {
    return this.db.query<
      { id: string; name: string; cron: string; prompt: string; enabled: number; last_run_at: number | null; created_at: number },
      []
    >('SELECT * FROM mod_schedules ORDER BY created_at DESC').all().map((r) => ({
      id: r.id,
      name: r.name,
      cron: r.cron,
      prompt: r.prompt,
      enabled: r.enabled === 1,
      ...(r.last_run_at !== null ? { lastRunAt: r.last_run_at } : {}),
      createdAt: r.created_at,
    }));
  }

  setEnabled(id: string, enabled: boolean): boolean {
    return this.db.query('UPDATE mod_schedules SET enabled = ? WHERE id = ?').run(enabled ? 1 : 0, id).changes > 0;
  }

  delete(id: string): boolean {
    return this.db.query('DELETE FROM mod_schedules WHERE id = ?').run(id).changes > 0;
  }

  findDue(now = new Date(), timeZone?: string): ScheduleRecord[] {
    if (Number.isNaN(now.getTime())) {
      throw new Error('Invalid date provided to schedules.due');
    }
    const minuteBucket = Math.floor(now.getTime() / 60_000);
    return this.list().filter((s) => {
      if (!s.enabled) return false;
      if (s.lastRunAt !== undefined && Math.floor(s.lastRunAt / 60_000) >= minuteBucket) return false;
      return cronMatchesDate(s.cron, now, timeZone);
    });
  }

  /** Detect schedules missed during downtime (up to `lookbackMinutes`, default 60m). */
  findMissed(now = new Date(), lookbackMinutes = 60, timeZone?: string): ScheduleRecord[] {
    const nowMs = now.getTime();
    const clampedLookback = Math.max(1, Math.min(24 * 60, lookbackMinutes));
    const missed: ScheduleRecord[] = [];
    for (const s of this.list()) {
      if (!s.enabled) continue;
      const sinceMs = Math.max(s.createdAt, s.lastRunAt ?? s.createdAt, nowMs - clampedLookback * 60_000);
      for (let t = Math.floor(sinceMs / 60_000) * 60_000 + 60_000; t < nowMs; t += 60_000) {
        if (cronMatchesDate(s.cron, new Date(t), timeZone)) {
          missed.push(s);
          break;
        }
      }
    }
    return missed;
  }

  markRun(id: string, at = Date.now(), status: ScheduleRunRecord['status'] = 'dispatched', note?: string): boolean {
    const changed = this.db.query('UPDATE mod_schedules SET last_run_at = ? WHERE id = ?').run(at, id).changes > 0;
    if (changed) {
      this.db.query('INSERT INTO mod_schedule_runs (id, schedule_id, ran_at, status, note) VALUES (?, ?, ?, ?, ?)')
        .run(`srun_${randomUUID().slice(0, 10)}`, id, at, status, note ?? null);
    }
    return changed;
  }

  listRuns(scheduleId?: string, limit = 50): ScheduleRunRecord[] {
    const clamped = Math.max(1, Math.min(200, limit));
    const rows = scheduleId
      ? this.db.query<{ id: string; schedule_id: string; ran_at: number; status: string; note: string | null }, [string, number]>(
          'SELECT * FROM mod_schedule_runs WHERE schedule_id = ? ORDER BY ran_at DESC LIMIT ?',
        ).all(scheduleId, clamped)
      : this.db.query<{ id: string; schedule_id: string; ran_at: number; status: string; note: string | null }, [number]>(
          'SELECT * FROM mod_schedule_runs ORDER BY ran_at DESC LIMIT ?',
        ).all(clamped);
    return rows.map((r) => ({
      id: r.id,
      scheduleId: r.schedule_id,
      ranAt: r.ran_at,
      status: r.status as ScheduleRunRecord['status'],
      ...(r.note ? { note: r.note } : {}),
    }));
  }
}

export function createSchedulesModule(
  db: Database,
  options?: {
    readonly onDue?: ((schedule: ScheduleRecord) => Promise<void> | void) | undefined;
    readonly getTimeZone?: (() => string | undefined) | undefined;
    readonly tickIntervalMs?: number | undefined;
  },
): GoodVibesModule {
  let store: ScheduleStore | null = null;
  let ticker: ReturnType<typeof setInterval> | null = null;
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
      description: 'Cron-based scheduled agent tasks with live background ticker dispatch',
      capabilities: ['schedules.create', 'schedules.list', 'schedules.toggle', 'schedules.delete', 'schedules.due', 'schedules.markRun'],
    },
    setup(ctx) {
      getStore();
      if (ticker) { clearInterval(ticker); ticker = null; }
      if (options?.onDue) {
        const dispatchScheduled = (sched: ScheduleRecord, atMs: number, initialStatus: ScheduleRunRecord['status'], note?: string): void => {
          getStore().markRun(sched.id, atMs, initialStatus, note);
          void Promise.resolve().then(() => options.onDue!(sched)).catch((err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err);
            getStore().markRun(sched.id, Date.now(), 'error', msg.slice(0, 300));
          });
        };
        // Missed-run catchup on daemon startup (within 60 minutes)
        const startupTz = options.getTimeZone?.();
        const startupNow = new Date();
        for (const missed of getStore().findMissed(startupNow, 60, startupTz)) {
          dispatchScheduled(missed, startupNow.getTime(), 'missed_catchup', 'Caught up after daemon restart');
        }
        const intervalMs = Math.max(10_000, options.tickIntervalMs ?? 30_000);
        ticker = setInterval(() => {
          const now = new Date();
          const nowMs = now.getTime();
          const due = getStore().findDue(now, options.getTimeZone?.());
          for (const sched of due) {
            dispatchScheduled(sched, nowMs, 'dispatched');
          }
        }, intervalMs);
        (ticker as unknown as { unref?: () => void }).unref?.();
      }
      ctx.registerRpc({
        method: 'schedules.create',
        riskClass: 'admin',
        description: 'Create a recurring cron schedule',
        inputSchema: z.object({ name: z.string().trim().min(1), cron: z.string().trim().min(1), prompt: z.string().trim().min(1), enabled: z.boolean().optional() }),
        handler: async (p) => getStore().create(p),
      });
      ctx.registerRpc({
        method: 'schedules.list',
        riskClass: 'read',
        description: 'List schedules',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ schedules: getStore().list() }),
      });
      ctx.registerRpc({
        method: 'schedules.toggle',
        riskClass: 'admin',
        description: 'Enable or disable a schedule',
        inputSchema: z.object({ id: z.string().min(1), enabled: z.boolean() }),
        handler: async (p) => ({ ok: getStore().setEnabled(p.id, p.enabled) }),
      });
      ctx.registerRpc({
        method: 'schedules.delete',
        riskClass: 'admin',
        description: 'Delete a schedule',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ deleted: getStore().delete(p.id) }),
      });
      ctx.registerTool?.({
        name: 'schedules_list',
        description: 'List recurring cron automation schedules.',
        riskClass: 'read',
        inputSchema: z.object({}),
        activityLabel: () => 'Listing cron schedules',
        execute: async () => {
          const list = getStore().list();
          return { output: list.map((s) => `- [${s.enabled ? 'on' : 'off'}] ${s.name} (${s.cron}): ${s.prompt}`).join('\n') || '(no schedules)', detail: `${list.length} schedules` };
        },
      });
      ctx.registerTool?.({
        name: 'schedules_create',
        description: 'Create a recurring 5-field cron schedule.',
        riskClass: 'admin',
        inputSchema: z.object({ name: z.string().min(1), cron: z.string().min(1), prompt: z.string().min(1) }),
        activityLabel: (i) => `Creating schedule: ${(i as { name?: string }).name ?? ''}`,
        execute: async (i) => {
          const created = getStore().create(i as { name: string; cron: string; prompt: string });
          return { output: `Created schedule ${created.id}: ${created.name} (${created.cron})`, detail: created.id };
        },
      });
      ctx.registerRpc({
        method: 'schedules.due',
        riskClass: 'read',
        description: 'List schedules due at a given ISO timestamp (defaults to now)',
        inputSchema: z.object({ atIso: z.string().optional() }).optional(),
        handler: async (p) => {
          const d = p?.atIso !== undefined ? new Date(p.atIso) : new Date();
          return { due: getStore().findDue(d, options?.getTimeZone?.()) };
        },
      });
      ctx.registerRpc({
        method: 'schedules.runs',
        riskClass: 'read',
        description: 'List persisted execution history for scheduled jobs',
        inputSchema: z.object({ scheduleId: z.string().optional(), limit: z.number().int().min(1).max(200).optional() }).optional(),
        handler: async (p) => ({ runs: getStore().listRuns(p?.scheduleId, p?.limit ?? 50) }),
      });
      ctx.registerRpc({
        method: 'schedules.markRun',
        riskClass: 'admin',
        description: 'Record last execution timestamp for a schedule',
        inputSchema: z.object({ id: z.string().min(1), atMs: z.number().int().positive().optional() }),
        handler: async (p) => ({ updated: getStore().markRun(p.id, p.atMs) }),
      });
    },
    dispose() {
      if (ticker) {
        clearInterval(ticker);
        ticker = null;
      }
    },
  });
}
