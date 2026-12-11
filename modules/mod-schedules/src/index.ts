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
  [0, 6],  // day of week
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

/** Validate a standard 5-field UTC cron expression (`min hour dom mon dow`) including numeric bounds & steps. */
export function isValidCron(expr: string): boolean {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return false;
  for (let i = 0; i < 5; i += 1) {
    const [min, max] = CRON_BOUNDS[i]!;
    if (!isValidCronField(fields[i]!, min, max)) return false;
  }
  return true;
}

export function cronMatchesDate(expr: string, date: Date): boolean {
  if (Number.isNaN(date.getTime()) || !isValidCron(expr)) return false;
  const fields = expr.trim().split(/\s+/);
  return (
    matchCronField(fields[0]!, date.getUTCMinutes(), 0, 59)
    && matchCronField(fields[1]!, date.getUTCHours(), 0, 23)
    && matchCronField(fields[2]!, date.getUTCDate(), 1, 31)
    && matchCronField(fields[3]!, date.getUTCMonth() + 1, 1, 12)
    && matchCronField(fields[4]!, date.getUTCDay(), 0, 6)
  );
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

  findDue(now = new Date()): ScheduleRecord[] {
    if (Number.isNaN(now.getTime())) {
      throw new Error('Invalid date provided to schedules.due');
    }
    const minuteBucket = Math.floor(now.getTime() / 60_000);
    return this.list().filter((s) => {
      if (!s.enabled) return false;
      if (s.lastRunAt !== undefined && Math.floor(s.lastRunAt / 60_000) >= minuteBucket) return false;
      return cronMatchesDate(s.cron, now);
    });
  }

  markRun(id: string, at = Date.now()): boolean {
    return this.db.query('UPDATE mod_schedules SET last_run_at = ? WHERE id = ?').run(at, id).changes > 0;
  }
}

export function createSchedulesModule(
  db: Database,
  options?: {
    readonly onDue?: ((schedule: ScheduleRecord) => Promise<void> | void) | undefined;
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
      if (options?.onDue) {
        const intervalMs = Math.max(10_000, options.tickIntervalMs ?? 30_000);
        ticker = setInterval(() => {
          const now = new Date();
          const nowMs = now.getTime();
          const due = getStore().findDue(now);
          for (const sched of due) {
            getStore().markRun(sched.id, nowMs);
            void Promise.resolve().then(() => options.onDue!(sched)).catch(() => {});
          }
        }, intervalMs);
        (ticker as unknown as { unref?: () => void }).unref?.();
      }
      ctx.registerRpc({
        method: 'schedules.create',
        riskClass: 'write',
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
        riskClass: 'write',
        description: 'Enable or disable a schedule',
        inputSchema: z.object({ id: z.string().min(1), enabled: z.boolean() }),
        handler: async (p) => ({ ok: getStore().setEnabled(p.id, p.enabled) }),
      });
      ctx.registerRpc({
        method: 'schedules.delete',
        riskClass: 'write',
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
        riskClass: 'write',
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
          return { due: getStore().findDue(d) };
        },
      });
      ctx.registerRpc({
        method: 'schedules.markRun',
        riskClass: 'write',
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
