import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import type { JudgmentPort } from '@goodvibes/judgment';
import { redactLocalText } from '@goodvibes/redaction';
import { occasionInterestBattery, occasionSubjectBattery } from './batteries.ts';

export * from './batteries.ts';

export type OccasionActionKind = 'gift-giving' | 'remember-only' | 'neither';
export type OccasionSubjectAttribution = 'owner' | 'other' | 'unattributed';

export interface OccasionRecord {
  readonly id: string;
  readonly title: string;
  readonly kind: 'birthday' | 'anniversary' | 'holiday' | 'other';
  readonly month: number; // 1-12
  readonly day: number;   // 1-31
  readonly year?: number | undefined;
  readonly notes?: string | undefined;
  readonly actionKind: OccasionActionKind;
  readonly subjectAttribution: OccasionSubjectAttribution;
  readonly recipientName?: string | undefined;
}

export interface AmbientPlanRecord {
  readonly id: string;
  readonly title: string;
  readonly startIso: string;
  readonly endIso?: string | undefined;
  readonly destination?: string | undefined;
  readonly notes?: string | undefined;
  readonly createdAt: number;
}

export interface OccasionGiftRecord {
  readonly id: string;
  readonly occasionId: string;
  readonly year: number;
  readonly item: string;
  readonly priceUsd?: number | undefined;
  readonly notes?: string | undefined;
  readonly createdAt: number;
}

const MAX_DAYS_PER_MONTH = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function occasionUtcForYear(year: number, month: number, day: number): number {
  const effectiveDay = month === 2 && day === 29 && !isLeapYear(year) ? 28 : day;
  return Date.UTC(year, month - 1, effectiveDay);
}

function inferSubjectAttribution(title: string, ownerNames: readonly string[]): OccasionSubjectAttribution {
  const lower = title.toLowerCase();
  if (/\bmy\s+(birthday|anniversary)\b/.test(lower)) return 'owner';
  for (const name of ownerNames) {
    const clean = name.trim().toLowerCase();
    if (clean.length < 2) continue;
    const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const possessiveRe = new RegExp(`(?:^|[^a-z0-9])${escaped}['’]s(?:$|[^a-z0-9])`);
    const wordRe = new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`);
    if (possessiveRe.test(lower)) return 'owner';
    if (wordRe.test(lower) && /\b(birthday|bday|anniversary)\b/.test(lower)) return 'owner';
    if (lower === clean) return 'owner';
  }
  return 'unattributed';
}

export class OccasionStore {
  constructor(
    private readonly db: Database,
    private readonly options?: {
      readonly getOwnerNames?: (() => readonly string[]) | undefined;
      readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined;
    },
  ) {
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
      CREATE TABLE IF NOT EXISTS mod_occasion_plans (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        start_iso TEXT NOT NULL,
        end_iso TEXT,
        destination TEXT,
        notes TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mod_occasion_acks (
        occasion_id TEXT NOT NULL,
        year INTEGER NOT NULL,
        acked_at INTEGER NOT NULL,
        note TEXT,
        PRIMARY KEY (occasion_id, year)
      );
      CREATE TABLE IF NOT EXISTS mod_occasion_gifts (
        id TEXT PRIMARY KEY,
        occasion_id TEXT NOT NULL,
        year INTEGER NOT NULL,
        item TEXT NOT NULL,
        price_usd REAL,
        notes TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_occasion_gifts_occ ON mod_occasion_gifts(occasion_id, year DESC);
    `);
    this.ensureAdditiveColumns();
  }

  private ensureAdditiveColumns(): void {
    const cols = new Set(
      this.db.query<{ name: string }, []>('PRAGMA table_info(mod_occasions)').all().map((c) => c.name),
    );
    if (!cols.has('action_kind')) this.db.exec("ALTER TABLE mod_occasions ADD COLUMN action_kind TEXT NOT NULL DEFAULT 'remember-only'");
    if (!cols.has('subject_attribution')) this.db.exec("ALTER TABLE mod_occasions ADD COLUMN subject_attribution TEXT NOT NULL DEFAULT 'unattributed'");
    if (!cols.has('recipient_name')) this.db.exec('ALTER TABLE mod_occasions ADD COLUMN recipient_name TEXT');
  }

  save(input: {
    readonly title: string;
    readonly kind?: OccasionRecord['kind'] | undefined;
    readonly month: number;
    readonly day: number;
    readonly year?: number | undefined;
    readonly notes?: string | undefined;
    readonly actionKind?: OccasionActionKind | undefined;
    readonly subjectAttribution?: OccasionSubjectAttribution | undefined;
    readonly recipientName?: string | undefined;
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
    const ownerNames = this.options?.getOwnerNames?.() ?? [];
    const subjectAttribution = input.subjectAttribution ?? inferSubjectAttribution(title, ownerNames);
    const actionKind: OccasionActionKind = input.actionKind
      ?? (kind === 'birthday' || kind === 'anniversary' ? 'gift-giving' : kind === 'holiday' ? 'neither' : 'remember-only');
    const recipientName = input.recipientName?.trim() ? redactLocalText(input.recipientName.trim()) : undefined;

    this.db.query(
      'INSERT INTO mod_occasions (id, title, kind, month, day, year, notes, action_kind, subject_attribution, recipient_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(id, title, kind, input.month, input.day, input.year ?? null, notes ?? null, actionKind, subjectAttribution, recipientName ?? null);

    return {
      id,
      title,
      kind,
      month: input.month,
      day: input.day,
      ...(input.year !== undefined ? { year: input.year } : {}),
      ...(notes !== undefined ? { notes } : {}),
      actionKind,
      subjectAttribution,
      ...(recipientName ? { recipientName } : {}),
    };
  }

  list(): OccasionRecord[] {
    return this.db.query<
      {
        id: string; title: string; kind: string; month: number; day: number; year: number | null; notes: string | null;
        action_kind: string | null; subject_attribution: string | null; recipient_name: string | null;
      },
      []
    >('SELECT * FROM mod_occasions ORDER BY month ASC, day ASC').all().map((r) => ({
      id: r.id,
      title: r.title,
      kind: r.kind as OccasionRecord['kind'],
      month: r.month,
      day: r.day,
      ...(r.year !== null ? { year: r.year } : {}),
      ...(r.notes !== null ? { notes: r.notes } : {}),
      actionKind: (r.action_kind as OccasionActionKind | null) ?? 'remember-only',
      subjectAttribution: (r.subject_attribution as OccasionSubjectAttribution | null) ?? 'unattributed',
      ...(r.recipient_name ? { recipientName: r.recipient_name } : {}),
    }));
  }

  upcoming(withinDays = 30, fromDate = new Date()): Array<OccasionRecord & { readonly daysUntil: number; readonly targetYear: number }> {
    if (Number.isNaN(fromDate.getTime())) throw new Error('Invalid date');
    if (!Number.isFinite(withinDays) || withinDays < 0) throw new Error('withinDays must be a non-negative finite number');
    const cappedDays = Math.min(366, Math.floor(withinDays));
    const baseUtc = Date.UTC(fromDate.getUTCFullYear(), fromDate.getUTCMonth(), fromDate.getUTCDate());
    const year = fromDate.getUTCFullYear();
    return this.list()
      .map((o) => {
        let targetYear = year;
        let target = occasionUtcForYear(year, o.month, o.day);
        if (target < baseUtc) {
          targetYear = year + 1;
          target = occasionUtcForYear(targetYear, o.month, o.day);
        }
        const daysUntil = Math.round((target - baseUtc) / 86_400_000);
        return { ...o, daysUntil, targetYear };
      })
      .filter((o) => o.daysUntil >= 0 && o.daysUntil <= cappedDays)
      .sort((a, b) => a.daysUntil - b.daysUntil);
  }

  acknowledge(occasionId: string, year: number, note?: string): { readonly ok: boolean } {
    this.db.query(
      'INSERT OR REPLACE INTO mod_occasion_acks (occasion_id, year, acked_at, note) VALUES (?, ?, ?, ?)',
    ).run(occasionId, year, Date.now(), note ? redactLocalText(note) : null);
    return { ok: true };
  }

  isAcknowledged(occasionId: string, year: number): boolean {
    return Boolean(
      this.db.query<{ occasion_id: string }, [string, number]>(
        'SELECT occasion_id FROM mod_occasion_acks WHERE occasion_id = ? AND year = ?',
      ).get(occasionId, year),
    );
  }

  /**
   * Sweep actionable upcoming occasions, suppressing:
   * - Owner's own milestones (`subjectAttribution === 'owner'` or matching `ownerNames`)
   * - Informational `actionKind === 'neither'` dates
   * - Already acknowledged occurrences for `targetYear`
   */
  sweepDue(withinDays = 14, fromDate = new Date()): Array<OccasionRecord & { readonly daysUntil: number; readonly targetYear: number }> {
    const ownerNames = this.options?.getOwnerNames?.() ?? [];
    return this.upcoming(withinDays, fromDate).filter((occ) => {
      if (occ.actionKind === 'neither') return false;
      if (occ.subjectAttribution === 'owner') return false;
      if (occ.subjectAttribution === 'unattributed' && inferSubjectAttribution(occ.title, ownerNames) === 'owner') return false;
      if (this.isAcknowledged(occ.id, occ.targetYear)) return false;
      return true;
    });
  }

  recordGift(input: {
    readonly occasionId: string;
    readonly year: number;
    readonly item: string;
    readonly priceUsd?: number | undefined;
    readonly notes?: string | undefined;
  }): OccasionGiftRecord {
    const id = `gift_${randomUUID().slice(0, 10)}`;
    const item = redactLocalText(input.item.trim());
    const notes = input.notes ? redactLocalText(input.notes) : undefined;
    const createdAt = Date.now();
    this.db.query(
      'INSERT INTO mod_occasion_gifts (id, occasion_id, year, item, price_usd, notes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(id, input.occasionId, input.year, item, input.priceUsd ?? null, notes ?? null, createdAt);
    return {
      id,
      occasionId: input.occasionId,
      year: input.year,
      item,
      ...(input.priceUsd !== undefined ? { priceUsd: input.priceUsd } : {}),
      ...(notes ? { notes } : {}),
      createdAt,
    };
  }

  listGifts(occasionId: string): OccasionGiftRecord[] {
    return this.db.query<
      { id: string; occasion_id: string; year: number; item: string; price_usd: number | null; notes: string | null; created_at: number },
      [string]
    >('SELECT * FROM mod_occasion_gifts WHERE occasion_id = ? ORDER BY year DESC, created_at DESC').all(occasionId).map((r) => ({
      id: r.id,
      occasionId: r.occasion_id,
      year: r.year,
      item: r.item,
      ...(r.price_usd !== null ? { priceUsd: r.price_usd } : {}),
      ...(r.notes ? { notes: r.notes } : {}),
      createdAt: r.created_at,
    }));
  }

  savePlan(input: {
    readonly title: string;
    readonly startIso: string;
    readonly endIso?: string | undefined;
    readonly destination?: string | undefined;
    readonly notes?: string | undefined;
  }): AmbientPlanRecord {
    const id = `plan_${randomUUID().slice(0, 10)}`;
    const title = redactLocalText(input.title.trim());
    const destination = input.destination ? redactLocalText(input.destination.trim()) : undefined;
    const notes = input.notes ? redactLocalText(input.notes) : undefined;
    const createdAt = Date.now();
    this.db.query(
      'INSERT INTO mod_occasion_plans (id, title, start_iso, end_iso, destination, notes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(id, title, input.startIso, input.endIso ?? null, destination ?? null, notes ?? null, createdAt);
    return {
      id,
      title,
      startIso: input.startIso,
      ...(input.endIso ? { endIso: input.endIso } : {}),
      ...(destination ? { destination } : {}),
      ...(notes ? { notes } : {}),
      createdAt,
    };
  }

  listPlans(): AmbientPlanRecord[] {
    return this.db.query<
      { id: string; title: string; start_iso: string; end_iso: string | null; destination: string | null; notes: string | null; created_at: number },
      []
    >('SELECT * FROM mod_occasion_plans ORDER BY start_iso ASC').all().map((r) => ({
      id: r.id,
      title: r.title,
      startIso: r.start_iso,
      ...(r.end_iso ? { endIso: r.end_iso } : {}),
      ...(r.destination ? { destination: r.destination } : {}),
      ...(r.notes ? { notes: r.notes } : {}),
      createdAt: r.created_at,
    }));
  }

  async classifyOccasion(title: string, notes = ''): Promise<{
    readonly subjectAttribution: OccasionSubjectAttribution;
    readonly actionKind: OccasionActionKind;
  }> {
    const ownerNames = this.options?.getOwnerNames?.() ?? [];
    let subjectAttribution = inferSubjectAttribution(title, ownerNames);
    let actionKind: OccasionActionKind = 'remember-only';
    const port = this.options?.judgmentPort?.();
    if (port) {
      try {
        const s = await occasionSubjectBattery.run(port, { ownerNames: [...ownerNames], title, notes }, { site: 'mod-occasions.subject' });
        if (s.readings.subject.outcome === 'act') subjectAttribution = s.readings.subject.choice;
        const i = await occasionInterestBattery.run(port, { title, notes }, { site: 'mod-occasions.interest' });
        if (i.readings.action_kind.outcome === 'act') actionKind = i.readings.action_kind.choice;
      } catch { /* fallback to deterministic */ }
    }
    return { subjectAttribution, actionKind };
  }

  delete(id: string): boolean {
    const deleted = this.db.query('DELETE FROM mod_occasions WHERE id = ?').run(id).changes > 0;
    if (deleted) {
      this.db.query('DELETE FROM mod_occasion_acks WHERE occasion_id = ?').run(id);
      this.db.query('DELETE FROM mod_occasion_gifts WHERE occasion_id = ?').run(id);
    }
    return deleted;
  }
}

export function createOccasionsModule(
  db: Database,
  options?: {
    readonly getOwnerNames?: (() => readonly string[]) | undefined;
    readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined;
  },
): GoodVibesModule {
  let store: OccasionStore | null = null;
  const getStore = (): OccasionStore => {
    if (!store) store = new OccasionStore(db, options);
    return store;
  };
  return defineModule({
    manifest: {
      id: 'mod-occasions',
      name: 'Important Dates & Occasions',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'Track birthdays, anniversaries, gift history, ambient travel plans, owner-subject attribution, and per-year acks',
      capabilities: [
        'occasions.save', 'occasions.list', 'occasions.upcoming', 'occasions.sweepDue',
        'occasions.ack', 'occasions.gifts.add', 'occasions.gifts.list',
        'occasions.plans.save', 'occasions.plans.list', 'occasions.delete',
      ],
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
          actionKind: z.enum(['gift-giving', 'remember-only', 'neither']).optional(),
          subjectAttribution: z.enum(['owner', 'other', 'unattributed']).optional(),
          recipientName: z.string().optional(),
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
        method: 'occasions.sweepDue',
        riskClass: 'read',
        description: 'Return actionable upcoming occasions (excludes owner own milestones and already acknowledged years)',
        inputSchema: z.object({
          withinDays: z.number().int().min(0).max(366).optional(),
          fromIso: z.string().refine((s) => !Number.isNaN(Date.parse(s)), 'Invalid ISO date').optional(),
        }).optional(),
        handler: async (p) => ({
          due: getStore().sweepDue(p?.withinDays ?? 14, p?.fromIso ? new Date(p.fromIso) : new Date()),
        }),
      });
      ctx.registerRpc({
        method: 'occasions.ack',
        riskClass: 'write',
        description: 'Acknowledge an occasion for a given calendar year',
        inputSchema: z.object({ occasionId: z.string().min(1), year: z.number().int().min(2000).max(2200), note: z.string().optional() }),
        handler: async (p) => getStore().acknowledge(p.occasionId, p.year, p.note),
      });
      ctx.registerRpc({
        method: 'occasions.gifts.add',
        riskClass: 'write',
        description: 'Record a gift given for an occasion',
        inputSchema: z.object({
          occasionId: z.string().min(1),
          year: z.number().int().min(2000).max(2200),
          item: z.string().min(1),
          priceUsd: z.number().nonnegative().optional(),
          notes: z.string().optional(),
        }),
        handler: async (p) => getStore().recordGift(p),
      });
      ctx.registerRpc({
        method: 'occasions.gifts.list',
        riskClass: 'read',
        description: 'List past gifts recorded for an occasion',
        inputSchema: z.object({ occasionId: z.string().min(1) }),
        handler: async (p) => ({ gifts: getStore().listGifts(p.occasionId) }),
      });
      ctx.registerRpc({
        method: 'occasions.plans.save',
        riskClass: 'write',
        description: 'Save an ambient travel or personal event plan',
        inputSchema: z.object({
          title: z.string().min(1),
          startIso: z.string().min(1),
          endIso: z.string().optional(),
          destination: z.string().optional(),
          notes: z.string().optional(),
        }),
        handler: async (p) => getStore().savePlan(p),
      });
      ctx.registerRpc({
        method: 'occasions.plans.list',
        riskClass: 'read',
        description: 'List saved travel and personal plans',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ plans: getStore().listPlans() }),
      });
      ctx.registerRpc({
        method: 'occasions.delete',
        riskClass: 'write',
        description: 'Delete an occasion',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ deleted: getStore().delete(p.id) }),
      });
    },
    dispose() {
      store = null;
    },
  });
}
