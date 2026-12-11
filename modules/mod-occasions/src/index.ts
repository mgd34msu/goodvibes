import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';

export interface OccasionRecord {
  readonly id: string;
  readonly title: string;
  readonly kind: 'birthday' | 'anniversary' | 'holiday' | 'other';
  readonly month: number; // 1-12
  readonly day: number;   // 1-31
  readonly year?: number | undefined;
  readonly notes?: string | undefined;
}

const MAX_DAYS_PER_MONTH = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function occasionUtcForYear(year: number, month: number, day: number): number {
  const effectiveDay = month === 2 && day === 29 && !isLeapYear(year) ? 28 : day;
  return Date.UTC(year, month - 1, effectiveDay);
}

export class OccasionStore {
  constructor(private readonly db: Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_occasions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        kind TEXT NOT NULL,
        month INTEGER NOT NULL,
        day INTEGER NOT NULL,
        year INTEGER,
        notes TEXT
      );
    `);
  }

  save(input: {
    readonly title: string;
    readonly kind?: OccasionRecord['kind'] | undefined;
    readonly month: number;
    readonly day: number;
    readonly year?: number | undefined;
    readonly notes?: string | undefined;
  }): OccasionRecord {
    if (!Number.isInteger(input.month) || !Number.isInteger(input.day)) {
      throw new Error(`Invalid month/day: ${input.month}/${input.day}`);
    }
    const maxDay = MAX_DAYS_PER_MONTH[input.month];
    if (!maxDay || input.day < 1 || input.day > maxDay) {
      throw new Error(`Invalid month/day: ${input.month}/${input.day}`);
    }
    if (input.year !== undefined) {
      if (!Number.isInteger(input.year) || input.year < 1900 || input.year > 2100) {
        throw new Error(`Invalid year: ${input.year}`);
      }
      if (input.month === 2 && input.day === 29 && !isLeapYear(input.year)) {
        throw new Error(`February 29 does not exist in non-leap year ${input.year}`);
      }
    }
    const title = redactLocalText(input.title.trim());
    if (!title) throw new Error('Occasion title cannot be empty');
    const id = `occ_${randomUUID().slice(0, 10)}`;
    const kind = input.kind ?? 'other';
    const notes = input.notes !== undefined ? redactLocalText(input.notes) : undefined;
    this.db.query('INSERT INTO mod_occasions (id, title, kind, month, day, year, notes) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, title, kind, input.month, input.day, input.year ?? null, notes ?? null);
    return {
      id,
      title,
      kind,
      month: input.month,
      day: input.day,
      ...(input.year !== undefined ? { year: input.year } : {}),
      ...(notes !== undefined ? { notes } : {}),
    };
  }

  list(): OccasionRecord[] {
    return this.db.query<
      { id: string; title: string; kind: string; month: number; day: number; year: number | null; notes: string | null },
      []
    >('SELECT * FROM mod_occasions ORDER BY month ASC, day ASC').all().map((r) => ({
      id: r.id,
      title: r.title,
      kind: r.kind as OccasionRecord['kind'],
      month: r.month,
      day: r.day,
      ...(r.year !== null ? { year: r.year } : {}),
      ...(r.notes !== null ? { notes: r.notes } : {}),
    }));
  }

  upcoming(withinDays = 30, fromDate = new Date()): Array<OccasionRecord & { readonly daysUntil: number }> {
    if (Number.isNaN(fromDate.getTime())) throw new Error('Invalid date');
    if (!Number.isFinite(withinDays) || withinDays < 0) throw new Error('withinDays must be a non-negative finite number');
    const cappedDays = Math.min(366, Math.floor(withinDays));
    const baseUtc = Date.UTC(fromDate.getUTCFullYear(), fromDate.getUTCMonth(), fromDate.getUTCDate());
    const year = fromDate.getUTCFullYear();
    return this.list()
      .map((o) => {
        let target = occasionUtcForYear(year, o.month, o.day);
        if (target < baseUtc) target = occasionUtcForYear(year + 1, o.month, o.day);
        const daysUntil = Math.round((target - baseUtc) / 86_400_000);
        return { ...o, daysUntil };
      })
      .filter((o) => o.daysUntil >= 0 && o.daysUntil <= cappedDays)
      .sort((a, b) => a.daysUntil - b.daysUntil);
  }

  delete(id: string): boolean {
    return this.db.query('DELETE FROM mod_occasions WHERE id = ?').run(id).changes > 0;
  }
}

export function createOccasionsModule(db: Database): GoodVibesModule {
  let store: OccasionStore | null = null;
  const getStore = (): OccasionStore => {
    if (!store) store = new OccasionStore(db);
    return store;
  };
  return defineModule({
    manifest: {
      id: 'mod-occasions',
      name: 'Important Dates & Occasions',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'Track birthdays, anniversaries, and upcoming personal reminders',
      capabilities: ['occasions.save', 'occasions.list', 'occasions.upcoming', 'occasions.delete'],
    },
    setup(ctx) {
      getStore();
      ctx.registerRpc({
        method: 'occasions.save',
        riskClass: 'write',
        description: 'Save a recurring date or occasion',
        inputSchema: z.object({
          title: z.string().trim().min(1),
          kind: z.enum(['birthday', 'anniversary', 'holiday', 'other']).optional(),
          month: z.number().int().min(1).max(12),
          day: z.number().int().min(1).max(31),
          year: z.number().int().min(1900).max(2100).optional(),
          notes: z.string().optional(),
        }),
        handler: async (p) => getStore().save(p),
      });
      ctx.registerRpc({
        method: 'occasions.list',
        riskClass: 'read',
        description: 'List all occasions',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ occasions: getStore().list() }),
      });
      ctx.registerRpc({
        method: 'occasions.upcoming',
        riskClass: 'read',
        description: 'List upcoming occasions within N days',
        inputSchema: z.object({
          withinDays: z.number().int().min(0).max(366).optional(),
          fromIso: z.string().refine((s) => !Number.isNaN(Date.parse(s)), 'Invalid ISO date').optional(),
        }).optional(),
        handler: async (p) => ({
          upcoming: getStore().upcoming(p?.withinDays ?? 30, p?.fromIso ? new Date(p.fromIso) : new Date()),
        }),
      });
      ctx.registerRpc({
        method: 'occasions.delete',
        riskClass: 'write',
        description: 'Delete an occasion',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ deleted: getStore().delete(p.id) }),
      });
    },
  });
}
